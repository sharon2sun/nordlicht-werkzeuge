-- 001_init.sql: initial schema (7 tables).
--
-- Conventions
--  * Every imported row carries (import_run_id, source_file, source_row) so any
--    record can be traced back to the exact file and line it came from.
--  * Money is stored as INTEGER cents. Parsers convert German formats
--    ("8.269,69") to canonical numbers BEFORE anything reaches the database.
--  * Dates are stored as ISO-8601 TEXT (YYYY-MM-DD).
--  * Column names are English; the German source headers are mapped in the parsers.
--  * Natural keys (partner_no, invoice_no, ...) make re-imports idempotent via
--    INSERT ... ON CONFLICT DO UPDATE (see decision log: upsert vs REPLACE).
--  * Import steps may run in any order, so cross-table references (invoice -> partner)
--    are checked by the engine, not enforced by foreign keys.

-- 1. import_runs: one row per file import attempt (audit trail + dedupe) -----
CREATE TABLE import_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  file_name     TEXT    NOT NULL,
  file_sha256   TEXT    NOT NULL,
  kind          TEXT,
  status        TEXT    NOT NULL CHECK (status IN ('imported','skipped_duplicate','failed')),
  total_rows    INTEGER NOT NULL DEFAULT 0,
  inserted_rows INTEGER NOT NULL DEFAULT 0,
  updated_rows  INTEGER NOT NULL DEFAULT 0,
  skipped_rows  INTEGER NOT NULL DEFAULT 0,
  rejected_rows INTEGER NOT NULL DEFAULT 0,
  errors_json   TEXT    NOT NULL DEFAULT '[]',  -- [{severity,file,row,field,message,rawValue}]
  message       TEXT,
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_import_runs_hash ON import_runs(file_sha256, kind, status);

-- 2. partners: customers (K...) and suppliers (L...) ------------------------
-- Source header: partner_no | name | type | country | vat_id | iban | email | contact_person | city | created
CREATE TABLE partners (
  partner_no      TEXT PRIMARY KEY,
  partner_type    TEXT NOT NULL CHECK (partner_type IN ('customer','supplier')), -- derived from K/L prefix
  type_raw        TEXT,                    -- "type" column as exported, kept for review
  name            TEXT NOT NULL,
  country         TEXT,
  vat_id          TEXT,                    -- NULL when missing or invalid
  vat_id_raw      TEXT,                    -- original value, kept for review
  vat_status      TEXT NOT NULL DEFAULT 'missing' CHECK (vat_status IN ('valid','invalid','missing')),
  iban            TEXT,                    -- normalised (no spaces); used by the reconciliation IBAN match
  email           TEXT,
  contact_person  TEXT,
  city            TEXT,                    -- NULL when empty in source
  created_date    TEXT,                    -- ISO-8601
  import_run_id   INTEGER NOT NULL REFERENCES import_runs(id),
  source_file     TEXT    NOT NULL,
  source_row      INTEGER NOT NULL
);
CREATE INDEX idx_partners_iban ON partners(iban);

-- 3. accounts: SKR04 subset --------------------------------------------------
-- Source header: account | name | type
CREATE TABLE accounts (
  account_no    TEXT PRIMARY KEY,          -- text keeps leading zeros
  name          TEXT NOT NULL,
  account_type  TEXT,
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id),
  source_file   TEXT    NOT NULL,
  source_row    INTEGER NOT NULL
);

-- 4. invoices: invoices + credit notes (Gutschrift) --------------------------
-- Source header: Rechnungsnr | Partnernr | Datum | Faellig | Waehrung | Netto | USt-Satz | USt | Brutto | Art | Beschreibung | Status
CREATE TABLE invoices (
  invoice_no    TEXT PRIMARY KEY,          -- Rechnungsnr; idempotency key (delta overwrites by this)
  partner_no    TEXT NOT NULL,             -- Partnernr; no FK, see conventions
  doc_type      TEXT NOT NULL CHECK (doc_type IN ('invoice','credit_note')),  -- Art: Rechnung / Gutschrift
  invoice_date  TEXT NOT NULL,             -- Datum
  due_date      TEXT,                      -- Faellig
  currency      TEXT NOT NULL,             -- Waehrung
  net_cents     INTEGER NOT NULL,          -- Netto; negative for credit notes
  vat_rate      REAL,                      -- USt-Satz, in percent (e.g. 19)
  vat_cents     INTEGER NOT NULL,          -- USt
  gross_cents   INTEGER NOT NULL,          -- Brutto; the amount used for reconciliation
  description   TEXT,                      -- Beschreibung
  status        TEXT NOT NULL CHECK (status IN ('open','corrected')),
  revision      INTEGER NOT NULL DEFAULT 1, -- +1 each time a newer record overwrites the row
  -- Upload order is not trusted (see decision log). Corrected beats open; among equal
  -- statuses, the newer invoice date wins. Equal status/date conflicts are flagged for review.
  needs_review  BOOLEAN NOT NULL DEFAULT FALSE CHECK (needs_review IN (0,1)),
  review_reason TEXT,
  reconcile_status TEXT CHECK (reconcile_status IS NULL OR reconcile_status IN ('matched','unmatched','heuristic')),
  reconcile_reason TEXT,
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id), -- run that last wrote the row
  source_file   TEXT    NOT NULL,
  source_row    INTEGER NOT NULL
);
CREATE INDEX idx_invoices_partner ON invoices(partner_no);
CREATE INDEX idx_invoices_reconcile_status ON invoices(reconcile_status);
CREATE INDEX idx_invoices_reconcile_invoice_date ON invoices(invoice_date, invoice_no, reconcile_status);
CREATE INDEX idx_invoices_reconcile_due_date ON invoices(due_date, invoice_no, reconcile_status);

-- 5. bank_transactions -------------------------------------------------------
-- Source keys: id, booking_date, value_date, amount, currency, counterparty_name, counterparty_iban, reference
CREATE TABLE bank_transactions (
  tx_id             TEXT PRIMARY KEY,      -- "id" from the source, e.g. TX000410
  booking_date      TEXT NOT NULL,
  value_date        TEXT,
  amount_cents      INTEGER NOT NULL,      -- in the transaction currency, signed
  currency          TEXT NOT NULL,         -- EUR | USD
  amount_eur_cents  INTEGER,               -- filled during reconciliation (NULL until converted)
  fx_rate           REAL,                  -- USD per 1 EUR used for the conversion, kept for audit
  counterparty_name TEXT,
  counterparty_iban TEXT,                  -- NULL when empty in source
  reference         TEXT,                  -- free text, may contain several invoice numbers
  reconcile_status  TEXT CHECK (reconcile_status IS NULL OR reconcile_status IN ('matched','unmatched','heuristic')),
  reconcile_reason  TEXT,
  import_run_id     INTEGER NOT NULL REFERENCES import_runs(id),
  source_file       TEXT    NOT NULL,
  source_row        INTEGER NOT NULL       -- array index + 1 for the JSON source
);
CREATE INDEX idx_bank_iban ON bank_transactions(counterparty_iban);
CREATE INDEX idx_bank_transactions_reconcile_status ON bank_transactions(reconcile_status);
CREATE INDEX idx_bank_transactions_reconcile_booking_date
  ON bank_transactions(booking_date, tx_id, reconcile_status);

-- 6. reconciliations: bank transaction <-> invoice links (n:m) ---------------
CREATE TABLE reconciliations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id         TEXT NOT NULL REFERENCES bank_transactions(tx_id),
  invoice_no    TEXT NOT NULL REFERENCES invoices(invoice_no),
  method        TEXT NOT NULL CHECK (method IN ('reference','iban','heuristic','manual')),
  status        TEXT NOT NULL CHECK (status IN ('matched','needs_review')),
  explanation   TEXT NOT NULL,             -- human-readable: why this match was made
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (tx_id, invoice_no)
);
CREATE INDEX idx_reconciliations_status_created_at
  ON reconciliations(status, created_at, id);

-- 7. fx_rates: daily USD reference rates, quoted as USD per 1 EUR -----------
-- Source header: date | currency | rate
CREATE TABLE fx_rates (
  rate_date     TEXT NOT NULL,
  currency      TEXT NOT NULL,             -- e.g. USD
  rate          REAL NOT NULL,             -- USD per 1 EUR. EUR amount = USD amount / rate
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id),
  source_file   TEXT    NOT NULL,
  source_row    INTEGER NOT NULL,
  PRIMARY KEY (rate_date, currency)
);