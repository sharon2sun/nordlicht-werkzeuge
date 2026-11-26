# Design Document — Data Import Engine v1.0

## 1. Problem Statement

Nordlicht Werkzeuge GmbH must migrate financial data from a legacy accounting system (15+ years old, proprietary export format) into a new internal platform. Six data files of varying formats, encodings, and quality must be ingested, validated, and stored with full auditability.

| # | File | Format | Key Challenge |
|---|------|--------|---------------|
| 1 | `partners.csv` | CSV (comma) | German special characters (ä, ö, ü, ß); some `vat_id` values missing or malformed; some `city` fields empty |
| 2 | `invoices.csv` | CSV (semicolon) | Mixed date formats (`DD.MM.YYYY` and `YYYY-MM-DD`); German number format (`8.269,69` = 8269.69); negative amounts for Gutschrift (credit notes); `Status` values `open` / `corrected` |
| 3 | `invoices_delta_2026-10-31.csv` | CSV (semicolon) | Incremental updates — existing invoice numbers reappear with `corrected` status; must upsert idempotently, never duplicate |
| 4 | `bank_transactions.json` | JSON | English number format; USD transactions mixed with EUR; empty IBAN values; `reference` field is non-standard, some records embed multiple invoice numbers in a single string |
| 5 | `chart_of_accounts.csv` | CSV (comma) | SKR04 German chart of accounts subset; relatively clean reference data |
| 6 | `fx_rates.csv` | CSV (comma) | Daily USD-EUR rates covering all of 2026; used for currency conversion at transaction date |

**Non-negotiable requirements:** idempotent import, full traceability to source, reproducible results, local-only processing, actionable error reporting.

---

## 2. Architecture Overview

```
┌──────────────────────────────────────────────────────────┐
│                    Browser (Client)                       │
│  React 18 + Vite + Tailwind CSS                          │
│  Pages: Import | Reconcile | Trace                       │
└──────────────────────┬───────────────────────────────────┘
                       │ HTTP REST (Express)
┌──────────────────────▼───────────────────────────────────┐
│                  Server (Node.js 22 + TS)                 │
│                                                           │
│  Routes Layer          Service Layer         Data Layer   │
│  ┌────────────┐      ┌──────────────┐     ┌───────────┐ │
│  │ POST /import│─────▶│ import.ts   │────▶│ db.ts     │ │
│  │ GET /reconc│      │ (idempotent)│     │(better-   │ │
│  │ GET /trace │      ├──────────────┤     │ sqlite3)  │ │
│  └────────────┘      │ reconcile.ts│     │           │ │
│                      │ fx.ts       │     │ 7 tables  │ │
│                      └──────────────┘     └───────────┘ │
│                           │                              │
│                    Parser Layer                          │
│                    ┌──────────────┐                     │
│                    │ csv-de.ts   │  German DE format    │
│                    │ bank-json.ts│  JSON normalization  │
│                    └──────────────┘                     │
└──────────────────────────────────────────────────────────┘
```

**Execution model:** Single-process, synchronous pipeline. No message queues, no background workers, no external services. The dataset is small (thousands of rows, not millions), so a single-threaded pipeline wrapped in SQLite transactions provides stronger consistency and simpler debugging than an async/event-driven architecture.

---

## 3. Key Design Decisions

### 3.1 SQLite over PostgreSQL

| Criterion | SQLite (`better-sqlite3`) | PostgreSQL |
|-----------|--------------------------|------------|
| Setup friction for reviewer | Zero — ships as a native Node module | Requires local PostgreSQL install + `createdb` |
| ACID compliance | Full (WAL mode) | Full |
| Concurrent writers | Single-writer (sufficient for one user) | Multi-writer |
| Foreign key enforcement | Supported (PRAGMA) | Supported |
| Docker needed? | No | Practically yes, for reproducibility |
| **Decision** | **CHOSEN** | **REJECTED** — overkill for a single-user import tool |

**Rationale:** The reviewer runs `git clone && npm install && npm run dev`. PostgreSQL would add a mandatory environment setup step, violating the "zero configuration" principle. SQLite's single-writer limitation is irrelevant when only one person uploads files at a time.

### 3.2 Idempotency: SHA-256 File Hash + INSERT OR REPLACE

**Chosen approach:**
1. On upload, compute SHA-256 of the raw file buffer.
2. Query `import_runs` for an existing `file_hash_sha256`.
3. If found → this is a re-import. Use `INSERT OR REPLACE` against `UNIQUE(source_file, source_line)` to overwrite existing rows in place. No deletions, no duplicates.
4. Delta files (`invoices_delta_*.csv`) are treated the same way: same invoice number → overwrite; new invoice number → insert.

**Rejected alternative A — Row-level field checksums:** Compute a hash per row from all field values. Too expensive to compute and compare; doesn't handle the case where a row is removed from the source file.

**Rejected alternative B — Timestamp-based change detection:** Compare `updated_at` from the legacy export. Unreliable — the legacy system's export timestamps are not trustworthy and may change on every export regardless of content.

### 3.3 Parser Layer as the Sole Locale Boundary

All German-format normalization happens **exclusively** in `parsers/csv-de.ts`:

| Raw Input | Parsed Output | Rule |
|-----------|---------------|------|
| `8.269,69` | `8269.69` | `.` = thousands separator, `,` = decimal separator |
| `31.12.2026` | `2026-12-31` | DD.MM.YYYY → ISO 8601 |
| `2026-12-31` | `2026-12-31` | Already ISO — pass through |
| `-1.500,00` | `-1500.00` | Credit note (Gutschrift) — negative amount preserved |
| `Müller & Söhne GmbH` | `Müller & Söhne GmbH` | UTF-8 preserved, no transliteration |

The database stores **only** ISO dates and standard decimal numbers. No downstream code — not the import service, not the reconciliation engine, not the API serializers — needs any locale awareness. This is a hard architectural boundary.

### 3.4 Bank Reconciliation: Deterministic Rules Only

Matching priority (hardcoded, fully auditable, no AI/ML):

| Priority | Method | Confidence | Example |
|----------|--------|-----------|---------|
| 1 | **Reference regex** — extract invoice number from `reference` field | High | `"RE-2026-0142, RE-2026-0157"` → two matches |
| 2 | **IBAN match** — transaction IBAN matches a partner's stored IBAN | Medium | IBAN `DE89370400440532013000` → partner `K0042` |
| 3 | **Amount + date heuristic** — exact EUR amount match within ±3 calendar days | Low | 8269.69 EUR on 2026-10-15 ↔ invoice dated 2026-10-13 |
| — | **Unmatched** — flag for manual review in Reconcile UI | None | Shown with all available context |

**Why no AI matching:** Every match must be explainable to a German tax auditor. A probabilistic model that says "87% likely a match" is not defensible in a financial audit. Deterministic rules produce binary, reproducible outcomes.

### 3.5 Row-Level Error Isolation

A single malformed row must **never** abort the entire file import. Implementation:

```
for each row in file:
    try:
        parsed = parseRow(row)
        validate(parsed)
        validRows.push(parsed)
    catch (ValidationError e):
        errors.push({ file, line, field, reason })
```

After the loop: all valid rows are committed in a single SQLite transaction. Rejected rows are returned to the UI as a structured error list and persisted in `import_runs.error_details` as JSON.

---

## 4. Database Schema (7 Tables)

### 4.1 Table Definitions

**partners** — Customer/vendor master data
```
id            INTEGER PRIMARY KEY AUTOINCREMENT
partner_type  TEXT    NOT NULL CHECK(partner_type IN ('K','L'))
partner_no    TEXT    NOT NULL UNIQUE   -- e.g. K0042, L0017
name          TEXT    NOT NULL
vat_id        TEXT                      -- nullable, validated if present
city          TEXT
country       TEXT    DEFAULT 'DE'
source_file   TEXT    NOT NULL
source_line   INTEGER NOT NULL
UNIQUE(source_file, source_line)
```

**accounts** — SKR04 chart of accounts
```
id            INTEGER PRIMARY KEY AUTOINCREMENT
account_no    TEXT    NOT NULL UNIQUE   -- SKR04 account number
name          TEXT    NOT NULL
account_type  TEXT                      -- e.g. 'Revenue', 'Expense', 'Asset'
source_file   TEXT    NOT NULL
source_line   INTEGER NOT NULL
UNIQUE(source_file, source_line)
```

**invoices** — All invoices (including credit notes)
```
id            INTEGER PRIMARY KEY AUTOINCREMENT
invoice_no    TEXT    NOT NULL UNIQUE   -- business key, drives idempotency
partner_id    INTEGER REFERENCES partners(id)
account_id    INTEGER REFERENCES accounts(id)
date_iso      TEXT    NOT NULL          -- ISO 8601
amount_eur    REAL    NOT NULL          -- negative = Gutschrift
currency      TEXT    NOT NULL DEFAULT 'EUR'
status        TEXT    NOT NULL CHECK(status IN ('open','corrected','paid'))
is_credit_note INTEGER NOT NULL DEFAULT 0
source_file   TEXT    NOT NULL
source_line   INTEGER NOT NULL
UNIQUE(source_file, source_line)
```

**bank_transactions** — Bank statement lines
```
id            INTEGER PRIMARY KEY AUTOINCREMENT
txn_ref       TEXT    NOT NULL UNIQUE
iban          TEXT
reference     TEXT                      -- raw payment reference
amount_orig   REAL    NOT NULL          -- original currency amount
currency      TEXT    NOT NULL
amount_eur    REAL                      -- converted, null if FX rate missing
txn_date_iso  TEXT    NOT NULL
source_file   TEXT    NOT NULL
source_line   INTEGER NOT NULL
UNIQUE(source_file, source_line)
```

**reconciliations** — Match results
```
id            INTEGER PRIMARY KEY AUTOINCREMENT
invoice_id    INTEGER NOT NULL REFERENCES invoices(id)
bank_txn_id   INTEGER NOT NULL REFERENCES bank_transactions(id)
match_method  TEXT    NOT NULL CHECK(match_method IN ('reference','iban','heuristic'))
match_confidence TEXT NOT NULL CHECK(match_confidence IN ('high','medium','low'))
created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
UNIQUE(invoice_id, bank_txn_id)
```

**import_runs** — Audit log of every upload
```
id            INTEGER PRIMARY KEY AUTOINCREMENT
filename      TEXT    NOT NULL
file_hash_sha256 TEXT NOT NULL
total_rows    INTEGER NOT NULL
inserted      INTEGER NOT NULL DEFAULT 0
updated       INTEGER NOT NULL DEFAULT 0
rejected      INTEGER NOT NULL DEFAULT 0
errors_json   TEXT                      -- JSON array of {line, field, reason}
imported_at   TEXT    NOT NULL DEFAULT (datetime('now'))
```

**fx_rates** — Daily USD-EUR conversion rates
```
id            INTEGER PRIMARY KEY AUTOINCREMENT
rate_date     TEXT    NOT NULL          -- ISO date
usd_to_eur    REAL    NOT NULL
source_file   TEXT    NOT NULL
source_line   INTEGER NOT NULL
UNIQUE(rate_date)
UNIQUE(source_file, source_line)
```

### 4.2 Traceability Design

Every data table carries `source_file` (TEXT) and `source_line` (INTEGER). Together with `import_runs`, this creates an unbreakable chain:

```
Bank Transaction (id=42)
  → source_file = "bank_transactions.json", source_line = 17
    → import_runs WHERE file_hash_sha256 = (hash of that file)
      → imported_at, total_rows, rejected count, full error log
```

The Trace UI page queries this chain and presents it as a breadcrumb.

---

## 5. Rejected Alternatives — Summary Table

| Alternative | Why Rejected |
|-------------|-------------|
| Docker / docker-compose | Adds a mandatory dependency; reviewer should not need Docker for a `npm run dev` experience |
| PostgreSQL + Docker | Same reason; SQLite is sufficient for single-user, single-process workload |
| Auto-load `export/` on startup | Violates the explicit requirement that all data enters via UI upload; removes human oversight; makes the import pipeline untestable |
| Streaming / chunked CSV parsing | Dataset is ~5k rows total; streaming adds backpressure complexity with zero practical benefit at this scale |
| ORM (Prisma / Drizzle / TypeORM) | Raw `better-sqlite3` with hand-written SQL is simpler, has zero build-step magic, and makes the exact queries visible to the reviewer |
| Zod / Joi validation library | Custom validators co-located in parser files are easier to trace and debug; adding a validation library adds a dependency and an abstraction layer that obscures the German-specific logic |
| Background job queue (BullMQ / pg-boss) | No concurrent users, no long-running tasks; synchronous request/response is simpler and gives immediate feedback |
| AI/ML-based bank matching | Not auditable; German tax law requires explainable reconciliation; deterministic rules are a hard requirement |

---

## 6. Extensibility Considerations

The v1.0 architecture is intentionally minimal but not closed:

| Future Need | How It Fits |
|-------------|-------------|
| **New file formats** (e.g., MT940 bank files, SEPA XML) | Add a new parser in `parsers/`; register in `services/import.ts` dispatch table. `import_runs` already tracks arbitrary filenames. |
| **Additional currencies** (GBP, CHF) | `fx_rates` table gains a `currency_pair` column; `services/fx.ts` generalizes. No schema migration for existing data. |
| **Multi-user access** | SQLite WAL mode already supports concurrent readers; a write-lock queue in the service layer prevents contention. If truly needed, migration to PostgreSQL is isolated to `db.ts` + SQL dialect. |
| **Audit compliance export** | `import_runs.errors_json` + per-row `source_file/line` provides a complete provenance record. A future "Export Audit Trail" endpoint is a read-only query. |
| **Configurable reconciliation rules** | Current rules are hardcoded in `services/reconcile.ts` but follow a clean priority interface. They can be promoted to a DB-driven rules engine without changing the matching contract. |
| **Incremental sync (daily delta)** | The idempotency mechanism already handles re-imports. A scheduled UI-triggered upload of the daily delta file requires no code changes. |

---

## 7. Security & Data Sovereignty

- **Zero network egress:** The Express server binds to `127.0.0.1` only. No outbound HTTP calls are made by any part of the application.
- **No telemetry, no analytics, no cloud SDKs:** The `package.json` dependency tree contains only `express`, `better-sqlite3`, `cors`, and dev tooling (`vite`, `typescript`, `tailwindcss`).
- **File upload handling:** Files are read into memory as `Buffer`, processed, and discarded. No temporary files are written to disk.
- **SQL injection prevention:** All queries use parameterized statements (`better-sqlite3` prepared statements). No string concatenation.
- **Input validation at the boundary:** Every field is validated in the parser before it reaches the service layer. The database CHECK constraints provide a second line of defense.
