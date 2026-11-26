# Design Document — v1.1

## 1. Problem Statement

Nordlicht Werkzeuge GmbH must migrate financial data from a legacy accounting system (15+ years old, proprietary export format) into a new internal platform. Six data files of varying formats, encodings, and quality must be ingested, validated, and stored with full auditability.

| # | File | Format | Key Challenge |
|---|------|--------|---------------|
| 1 | `partners.csv` | CSV (comma) | German special characters (ä, ö, ü, ß); some `vat_id` values missing or malformed; some `city` fields empty |
| 2 | `invoices.csv` | CSV (semicolon) | Mixed date formats (`DD.MM.YYYY` and `YYYY-MM-DD`); German number format (`8.269,69` = 8269.69); negative amounts for Gutschrift (credit notes); `Status` values `open` / `corrected`; monthly files may contain historical corrections to previously exported invoices |
| 3 | `bank_transactions.json` | JSON | English number format; USD transactions mixed with EUR; empty IBAN values; `reference` field is non-standard, some records embed multiple invoice numbers in a single string |
| 4 | `chart_of_accounts.csv` | CSV (comma) | SKR04 German chart of accounts subset; relatively clean reference data |
| 5 | `fx_rates.csv` | CSV (comma) | Daily USD-EUR rates covering all of 2026; used for currency conversion at transaction date |

All invoice files — regardless of whether they contain new invoices or historical corrections — are treated uniformly. There is no separate "delta" vs "base" file distinction. The system resolves conflicts through data semantics, not file classification.

**Non-negotiable requirements:** idempotent import, full traceability to source, reproducible results, local-only processing, actionable error reporting.

## 2. Architecture Overview

The frontend exposes five explicit upload buttons, one per entity type, arranged in operational workflow order: Customers & Vendors, Chart of Accounts, FX Rates, Invoices, Bank Transactions. Each button posts to its own dedicated backend route. The Reconcile page exposes a separate "Run Reconciliation" button for manual, incremental matching.

The backend is a single-process, synchronous pipeline. No message queues, no background workers, no external services. The dataset is small (thousands of rows, not millions), so a single-threaded pipeline wrapped in SQLite transactions provides stronger consistency and simpler debugging than an async or event-driven architecture.

Each route calls exactly one parser with exactly one expected schema. CSV parsers validate required header columns; the JSON parser validates required keys. A structural mismatch produces an immediate hard reject with zero rows imported, preventing a user from uploading the wrong file type through the wrong button.

## 3. Key Design Decisions

### 3.1 SQLite over PostgreSQL

SQLite is chosen because the reviewer runs `git clone && npm install && npm run dev` with zero configuration. PostgreSQL would add a mandatory environment setup step. SQLite's single-writer limitation is irrelevant for a single-user import tool. ACID compliance, foreign key enforcement, and WAL mode are all available without any external dependency.

### 3.2 Idempotency: SHA-256 File Hash + Entity-Specific Upsert

On every upload, the system computes a SHA-256 hash of the raw file buffer and queries `import_runs` for an existing `file_hash_sha256`. If found, this is a re-import of an identical file and rows are upserted by the `UNIQUE(source_file, source_line)` constraint. No duplicates are created.

A global `batch_no` counter increments on every successful upload, establishing chronological order across all imports.

For partners, accounts, and fx_rates: simple INSERT OR REPLACE on the business key. Later write wins.

For invoices: a three-layer conflict resolution rule when an existing `invoice_no` is encountered:

- Layer 1 — Status semantics: if the existing row has `status = 'corrected'` and the incoming row has `status != 'corrected'`, the incoming row is rejected. A corrected invoice can never be overwritten by an open one. Conversely, if the incoming row has `status = 'corrected'`, it always overwrites regardless of date.
- Layer 2 — Date辅助: if both rows have `status = 'open'`, the incoming row is rejected if its `invoice_date` is earlier than the existing row's date (stale data detection).
- Layer 3 — Batch tiebreaker: if both rows have the same status and same date, the row with the higher `batch_no` wins.

For bank_transactions: INSERT OR REPLACE on `txn_ref` business key. No semantic conflict resolution needed.

### 3.3 Parser Layer as the Sole Locale Boundary

All German-format normalization happens exclusively in `parsers/csv-de.ts`. The database stores only ISO dates and standard decimal numbers. No downstream code needs any locale awareness. This is a hard architectural boundary.

| Raw Input | Parsed Output | Rule |
|-----------|---------------|------|
| `8.269,69` | `8269.69` | `.` = thousands separator, `,` = decimal separator |
| `31.12.2026` | `2026-12-31` | DD.MM.YYYY to ISO 8601 |
| `2026-12-31` | `2026-12-31` | Already ISO, pass through |
| `-1.500,00` | `-1500.00` | Credit note, negative amount preserved |
| `Müller & Söhne GmbH` | `Müller & Söhne GmbH` | UTF-8 preserved, no transliteration |

Each parser also validates file structure against the expected schema for that entity. A mismatch between the uploaded file's structure and the expected schema for that route results in an immediate hard reject with zero rows imported.

### 3.4 Bank Reconciliation: Manual Trigger, Incremental, Deterministic

Reconciliation is never triggered automatically after a file upload. The Reconcile page exposes a single "Run Reconciliation" button. The user clicks it when both data sets are ready. This prevents wasted computation and misleading partial results during incremental uploads.

Both `invoices` and `bank_transactions` carry a `reconcile_status` column with four states: `NULL` (never processed), `'pending'` (eligible for matching), `'success'` (matched), `'error'` (attempted but no confident match found). A `reconcile_reason` column stores the explanation when a record is marked `error`. On each run, only records with status `NULL`, `'pending'`, or `'error'` are candidates. Records with `'success'` are skipped entirely.

Matching priority is deterministic and fully auditable, with no AI or ML:

1. Reference regex extraction — extract invoice number from the `reference` field (high confidence)
2. IBAN match — transaction IBAN matches a partner's stored IBAN (medium confidence)
3. Amount plus date heuristic — exact EUR amount match within plus or minus 3 calendar days of the invoice due date (or invoice date when no due date exists; low confidence)
4. Unmatched — status set to `'error'`, flagged for manual review

USD transactions are converted using the USD/EUR rate for their booking date before amount/date matching. If no rate is available, reference and IBAN matching remain available, but amount/date matching cannot be used.

Every match must be explainable to a German tax auditor. A probabilistic model is not defensible in a financial audit.

Manual matching is available from both the unmatched-transaction and unpaid-invoice lists. A reviewer can select one transaction with one or more invoices, or one invoice with one or more transactions. Each pair is stored as a `manual` reconciliation with the required explanation, and all selected records are marked `success`. Invoice data conflicts are not eligible for this action.

Cascade-on-update: when an invoice is updated, the system resets the invoice's `reconcile_status` to `'pending'`, queries `reconciliations` for any linked bank transaction, resets that bank transaction's `reconcile_status` to `'pending'`, and deletes the corresponding `reconciliations` row. This releases both records back into the matching pool. The same logic applies if a bank transaction is updated.

### 3.5 Row-Level Error Isolation

A single malformed row never aborts the entire file import. Each row is parsed and validated in a try-catch. On error, the row is appended to an errors array with filename, line number, field name, and a human-readable reason. After the loop, all valid rows are committed in a single SQLite transaction. Rejected rows are returned to the UI and persisted in `import_runs.errors_json` as JSON.

## 4. Database Schema Summary

The schema consists of 7 tables: `partners`, `accounts`, `invoices`, `bank_transactions`, `reconciliations`, `import_runs`, and `fx_rates`. The full DDL is in `migrations/001_init.sql`.

Every data table carries `source_file`, `source_line`, and `batch_no` for traceability. The `invoices` and `bank_transactions` tables additionally carry `reconcile_status` (NULL, pending, success, error) and `reconcile_reason`. The `import_runs` table stores `file_hash_sha256`, `batch_no`, row counts, and `errors_json`.

This design preserves provenance in the database: records retain their source file, row number, and import run for audit purposes. The UI shows source file and row alongside reconciliation items.

## 5. Extensibility Considerations

| Future Need | How It Fits |
|-------------|-------------|
| New file formats (MT940, SEPA XML) | Add a new parser in `parsers/`; add a new route and button. `import_runs` already tracks arbitrary filenames and `batch_no`. |
| Additional currencies (GBP, CHF) | `fx_rates` table gains a `currency_pair` column; `services/fx.ts` generalizes. |
| Multi-user access | SQLite WAL mode supports concurrent readers; a write-lock queue prevents contention. Migration to PostgreSQL is isolated to `db.ts`. |
| Audit compliance export | `import_runs.errors_json` plus per-row `source_file`, `source_line`, and `batch_no` provides a complete provenance record. |
| Configurable reconciliation rules | Current rules are hardcoded in `services/reconcile.ts` but follow a clean priority interface. They can be promoted to a database-driven engine without changing the matching contract. |
| Corrected invoice re-upload | The three-layer upsert rule already handles this. Upload through the same Invoices button; the system detects `corrected` status and overwrites. Cascade logic resets `reconcile_status` so the corrected invoice is re-matched on the next manual run. |

## 6. Security and Data Sovereignty

The Express server binds to `127.0.0.1` only. No outbound HTTP calls are made by any part of the application. The dependency tree contains only `express`, `better-sqlite3`, `cors`, and dev tooling. Files are read into memory as a Buffer, processed, and discarded. No temporary files are written to disk. All queries use parameterized prepared statements. Every field is validated in the parser before reaching the service layer, and database CHECK constraints provide a second line of defense. Schema validation at the route level prevents wrong-file-type uploads from corrupting the wrong table.