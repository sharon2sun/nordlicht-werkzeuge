-- 001_init.sql: initial schema (7 tables).
--
-- Conventions
--  * Every imported row carries (import_run_id, source_file, source_row) so any
--    record can be traced back to the exact file and line it came from.
--  * Money is stored as INTEGER cents. Parsers convert German formats
--    ("8.269,69") to canonical numbers BEFORE anything reaches the database.
--  * Dates are stored as ISO-8601 TEXT (YYYY-MM-DD).
--  * Natural keys (partner_no, invoice_no, ...) make re-imports idempotent via
--    INSERT ... ON CONFLICT DO UPDATE (see decision log: upsert vs REPLACE).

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
  rejected_rows INTEGER NOT NULL DEFAULT 0,
  errors_json   TEXT    NOT NULL DEFAULT '[]',  -- [{file,row,field,message,rawValue}]
  message       TEXT,
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_import_runs_hash ON import_runs(file_sha256, status);

-- 2. partners: customers (K...) and suppliers (L...) ------------------------
CREATE TABLE partners (
  partner_no    TEXT PRIMARY KEY,
  partner_type  TEXT NOT NULL CHECK (partner_type IN ('customer','supplier')),
  name          TEXT NOT NULL,
  vat_id        TEXT,                      -- NULL when missing or invalid
  vat_id_raw    TEXT,                      -- original value, kept for review
  vat_status    TEXT NOT NULL DEFAULT 'missing' CHECK (vat_status IN ('valid','invalid','missing')),
  city          TEXT,                      -- NULL when empty in source
  country       TEXT,
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id),
  source_file   TEXT    NOT NULL,
  source_row    INTEGER NOT NULL
);

-- 3. accounts: SKR04 subset --------------------------------------------------
CREATE TABLE accounts (
  account_no    TEXT PRIMARY KEY,          -- text keeps leading zeros
  name          TEXT NOT NULL,
  account_type  TEXT,
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id),
  source_file   TEXT    NOT NULL,
  source_row    INTEGER NOT NULL
);

-- 4. invoices: invoices + credit notes (Gutschrift) --------------------------
CREATE TABLE invoices (
  invoice_no    TEXT PRIMARY KEY,          -- idempotency key (delta overwrites by this)
  partner_no    TEXT REFERENCES partners(partner_no),
  doc_type      TEXT NOT NULL CHECK (doc_type IN ('invoice','credit_note')),
  issue_date    TEXT NOT NULL,
  due_date      TEXT,
  currency      TEXT NOT NULL DEFAULT 'EUR',
  amount_cents  INTEGER NOT NULL,          -- negative for credit notes
  account_no    TEXT REFERENCES accounts(account_no),
  status        TEXT NOT NULL CHECK (status IN ('open','corrected')),
  revision      INTEGER NOT NULL DEFAULT 1, -- +1 each time a newer record overwrites the row
  -- Upload order is not trusted (see decision log). Two 'corrected' records with the same
  -- invoice date cannot be ordered: the stored row is kept and flagged for a human.
  needs_review  INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0,1)),
  review_reason TEXT,
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id), -- run that last wrote the row
  source_file   TEXT    NOT NULL,
  source_row    INTEGER NOT NULL
);
CREATE INDEX idx_invoices_partner ON invoices(partner_no);

-- 5. bank_transactions -------------------------------------------------------
CREATE TABLE bank_transactions (
  tx_key        TEXT PRIMARY KEY,          -- source id if present, else stable hash of fields
  booking_date  TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL,
  currency      TEXT NOT NULL,             -- EUR | USD
  amount_eur_cents INTEGER,                -- filled by services/fx.ts (NULL if no rate)
  fx_rate       REAL,                      -- rate used, kept for audit
  counterparty  TEXT,
  iban          TEXT,                      -- NULL when empty in source
  reference     TEXT,                      -- free text, may contain several invoice numbers
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id),
  source_file   TEXT    NOT NULL,
  source_row    INTEGER NOT NULL           -- array index + 1 for the JSON source
);
CREATE INDEX idx_bank_iban ON bank_transactions(iban);

-- 6. reconciliations: bank transaction <-> invoice links (n:m) ---------------
CREATE TABLE reconciliations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_key        TEXT NOT NULL REFERENCES bank_transactions(tx_key),
  invoice_no    TEXT NOT NULL REFERENCES invoices(invoice_no),
  method        TEXT NOT NULL CHECK (method IN ('reference','iban','heuristic')),
  status        TEXT NOT NULL CHECK (status IN ('matched','needs_review')),
  explanation   TEXT NOT NULL,             -- human-readable: why this match was made
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (tx_key, invoice_no)
);

-- 7. fx_rates: USD -> EUR daily rates ---------------------------------------
CREATE TABLE fx_rates (
  rate_date      TEXT NOT NULL,
  base_currency  TEXT NOT NULL DEFAULT 'USD',
  quote_currency TEXT NOT NULL DEFAULT 'EUR',
  rate           REAL NOT NULL,
  import_run_id  INTEGER NOT NULL REFERENCES import_runs(id),
  source_file    TEXT    NOT NULL,
  source_row     INTEGER NOT NULL,
  PRIMARY KEY (rate_date, base_currency, quote_currency)
);