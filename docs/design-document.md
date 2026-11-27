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

**Non-negotiable requirements:** idempotent import, source traceability, reproducible results, no third-party data processing, and actionable error reporting.

## 2. Architecture Overview

The frontend exposes five workflow-ordered upload buttons: Customers & Vendors, Chart of Accounts, FX Rates, Invoices, and Bank Transactions. Each submits one file and its declared `kind` to the shared `POST /api/import` endpoint. The Reconcile page has three lists—unmatched transactions, unpaid invoices, and matched records—and a separate "Run Reconciliation" button.

The backend is a single-process, synchronous pipeline with no message queue or background worker. Each file is imported in its own SQLite transaction. Reconciliation lists use server-side pagination and sorting (100 rows per page).

For the current study case, each upload accepts exactly one file; additional files are submitted separately, and the UI runs one import at a time. Multi-file and cross-entity parallel imports are deferred to v2. Reconciliation is synchronous and is never triggered by an upload.

The shared import endpoint validates the declared entity against required CSV headers or JSON keys, then dispatches to that entity's parser and import handler. A schema mismatch rejects the file before any data rows are imported.

## 3. Key Design Decisions

### 3.1 SQLite over PostgreSQL

The app uses `better-sqlite3` and creates `data/agentf.db` by default; `AGENTF_DB` can override the path. Foreign-key enforcement is enabled. The database uses SQLite's `DELETE` journal mode (not WAL), which suits the current single-user workflow without an external service.

### 3.2 Idempotency: SHA-256 File Hash + Entity-Specific Conflict Rules

Each upload is hashed with SHA-256. If `import_runs` contains the same `file_sha256` and `kind` with status `imported`, the upload is recorded as `skipped_duplicate`; its rows are not reprocessed. A different file is imported in a per-file transaction using entity-specific business keys. There is no `batch_no` or unique `(source_file, source_row)` constraint.

Partners use `partner_no`, accounts use `account_no`, FX rates use `(rate_date, currency)`, and bank transactions use `tx_id`. If a key already exists, the complete incoming normalized row replaces the stored row fields. If the key is unseen, the row is inserted.

Invoice conflicts use these rules:

- A `corrected` status wins over `open`, regardless of upload order or invoice date.
- When statuses are the same, the newer invoice date wins.
- Completely identical records are a no-op.
- Equal status and invoice date with differing fields are flagged for manual review.

Manual review is represented by `needs_review=TRUE` and `review_reason`. The import response holds the stored and incoming invoice rows in memory for the UI conflict payload. The UI displays a review action and dialog with two radio options. Confirming “keep stored” clears the review state; confirming “use incoming” sends the selected normalized incoming row back to the server, increments `revision`, clears the review state, resets reconciliation state, and removes stale reconciliation links.

### 3.3 Parser Layer as the Sole Locale Boundary

German-format parsing is handled in `parsers/csv-de.ts`; bank JSON amounts use English-format parsing in `parsers/bank-transactions.ts`. Dates are stored as ISO text and monetary amounts as integer cents (FX rates use `REAL`). Import and reconciliation logic operates on these normalized values; the UI formats values for display.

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

Both `invoices` and `bank_transactions` carry `reconcile_status`: `NULL` (unprocessed), `'pending'` (eligible), `'success'` (matched), or `'error'` (no confident match). `reconcile_reason` stores the review reason. Runs retry all non-`success` records; invoices marked `needs_review` are excluded.

Matching is deterministic and uses no AI or ML:

1. **Reference:** extract invoice numbers from `reference`; if several are present, an exact amount can disambiguate.
2. **IBAN:** match the transaction IBAN to a partner; if that partner has multiple eligible invoices, an exact amount can disambiguate.
3. **Amount/date:** exact EUR amount within three days of the due date, or invoice date if no due date exists.
4. Remaining eligible transactions and invoices are set to `'error'` with a review reason.

For USD transactions, the service looks up the USD/EUR rate for the booking date and stores the converted amount and rate. Without a rate, reference and IBAN matching remain available, but amount/date matching cannot be used.

Every match must be explainable to a German tax auditor. A probabilistic model is not defensible in a financial audit.

Manual matching is available from both the unmatched-transaction and unpaid-invoice lists. A reviewer can select one transaction with one or more invoices, or one invoice with one or more transactions. Each pair is stored as a `manual` reconciliation with the required explanation, and all selected records are marked `success`. Invoice data conflicts are not eligible for this action.

When invoice or transaction data changes, the importer resets the changed record and its linked records to `'pending'`, then deletes the stale reconciliation links.

### 3.5 Row-Level Error Isolation

Row-level validation failures are collected with file, row, field, and reason; rejected rows are skipped while valid rows are committed in one per-file SQLite transaction. Unexpected parser or database errors roll back the file and record the import as failed. Row errors are returned to the UI and stored in `import_runs.errors_json`.

## 4. Database Schema Summary

The schema consists of 7 tables: `partners`, `accounts`, `invoices`, `bank_transactions`, `reconciliations`, `import_runs`, and `fx_rates`. The DDL is in `server/migrations/001_init.sql`.

Imported entity rows carry `import_run_id`, `source_file`, and `source_row`; the schema has no `batch_no`. `invoices` and `bank_transactions` also carry `reconcile_status` and `reconcile_reason`. `import_runs` stores `file_sha256`, row counts, errors, and the import result.

Unmatched transaction and unpaid invoice lists show source file and row. The Matched list shows the linked records, method, explanation, and match time, but not source references.

## 5. Extensibility Considerations

| Future Need | How It Fits |
|-------------|-------------|
| New file formats (MT940, SEPA XML) | Add a parser and handler, then register its signature and import step; the shared endpoint dispatches by `kind`. |
| Multi-file and parallel imports (v2) | Accept multiple files per entity and process them serially in submission order; schedule different entities in parallel while preserving database transaction guarantees. |
| Large-scale asynchronous reconciliation (v2) | Create background reconciliation jobs and persist lifecycle/results in a reconciliation jobs table. The UI will need Refresh or equivalent status polling; neither is needed for the current synchronous flow. |
| Additional currencies (GBP, CHF) | Extend bank currency validation, FX-rate representation, and conversion in `server/services/reconcile.ts`. |
| Multi-user access | WAL and write coordination are not enabled; evaluate them or migrate to PostgreSQL if concurrent use is required. |
| Audit compliance export | Use `import_runs.errors_json` and imported-row provenance (`source_file`, `source_row`, `import_run_id`). |
| Configurable reconciliation rules | Matching priorities currently live in `server/services/reconcile.ts`; they could be extracted without changing the API contract. |
| Corrected invoice re-upload | Current status/date conflict rules apply. Changed invoices release linked records and matches back to the reconciliation pool. |

## 6. Security and Data Sovereignty

Uploads are held in memory and stored data remains in the local SQLite database; the app makes no outbound HTTP calls. Runtime dependencies are `express`, `better-sqlite3`, `multer`, `react`, and `react-dom`. SQL uses prepared statements and bound values; dynamic sort columns are selected from allowlists. Parsers validate required fields and formats, while database `CHECK` constraints cover selected enums.

The Express server calls `app.listen(PORT)` without an explicit host, and the API has no authentication. It is therefore not guaranteed to be loopback-only and should not be exposed to untrusted networks.