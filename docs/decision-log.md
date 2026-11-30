## DECISION-001: Data Ingestion — UI Upload

**Decision:** Users upload files through the UI; results display in the browser. exported files are reference data only and will never be auto-imported.

**Alternatives Considered:** Startup imports or a seeded database tie data to the project or weaken source-file traceability.

---

## DECISION-002: Database — SQLite

**Decision:** Use `sqlite` for data persistency; create the database automatically on first run with no external service or setup.

**Alternatives Considered:** PostgreSQL and Docker add installation and configuration steps. `better-sqlite3` was considered as a synchronous driver, but the project uses the asynchronous `sqlite`/`sqlite3` combination so database calls return promises and database work is serialized by `DatabaseQueue`.

---

## DECISION-003: Invoice Import Conflict Rules

**Decision:** Resolve invoice conflicts in the following priority order:
- When the stored and incoming records have different statuses, `corrected` wins over `open`, regardless of the incoming upload order or invoice date.
- If a file has already been imported successfully for the same entity, identified by its SHA-256 file hash, import it only once and skip subsequent byte-identical uploads.
- When the statuses are the same, compare the invoice date: the record with the newer date wins.
- If every field is identical, treat it as a no-op: make no update and return no error or duplicate warning.
- If the status and invoice date are identical but one or more other fields differ, mark the conflict for manual review (`needs_review=true`); do not silently overwrite or merge the records.
- Manual review must present the stored row and incoming file row side by side. The operator must choose one option explicitly—keep the stored row or confirm the incoming row.

**Alternatives Considered:** Uploading only in chronological order makes import troublesome and does not solve status conflicts. Last-write-wins can regress `corrected` records or overwrite conflicting changes. Automatically choosing a winner when status and date are equal would hide potentially significant field differences.

---

## DECISION-004: Other File Import Conflict Rules

**Decision:** Apply natural-key updates to every entity other than the invoice-specific conflict rules in DECISION-003:
- If a file has already been imported successfully for the same entity, identified by its SHA-256 file hash, import it only once and skip subsequent byte-identical uploads.
- If the file hash differs but a row or record has a natural primary key already present in the database, treat the incoming record as the newer version and update the entire stored row.
- This rule does not apply to invoice records, whose status/date/conflict behavior is defined by DECISION-003.

**Alternatives Considered:** Skipping existing natural keys prevents correction or enrichment of stored records and makes a newer, more complete partner or transaction file ineffective. 

---

## DECISION-005: Per-Entity Uploads with Schema Validation

**Decision:** Provide five upload buttons: partners (CSV), accounts (CSV), FX rates (CSV), invoices (CSV), and bank transactions (JSON). Validate CSV headers or JSON keys before importing. The current study case accepts one file per request and runs one import at a time; multi-file and parallel imports are deferred to v2 (DECISION-007). The button order is a recommended workflow, not a prerequisite: FX rates are looked up during reconciliation, so they need to be present before running reconciliation for USD amount/date matching.

**Alternatives Considered:** A generic upload must guess the entity from unreliable filenames or overlapping schemas, or add a confirmation step.

---

## DECISION-006: Manual, Incremental Reconciliation

**Decision:** Reconciliation runs only when the user clicks **Run Reconciliation**. Add `reconcile_status` to invoices and bank transactions: `NULL` (imported and not yet processed), `unmatched` (the reconciliation run completed without a confident match), or `matched` (a confirmed match exists). `reconcile_reason` stores the review or no-match reason.

The automatic run processes only `NULL` records; it does not reprocess `unmatched` records or alter `matched` records. Manual matching accepts `NULL` and `unmatched` records, but rejects `matched` records. Confirmed matches mark both records `matched`. When source data changes, the importer resets affected records and linked records to `NULL` and removes stale reconciliation links so a new reconciliation run can evaluate them.

**Alternatives Considered:** Auto-runs can match incomplete data; full rebuilds waste work; deriving status from joins adds query complexity.

---

## DECISION-007: Single Locale per Entity

**Decision:** Parse invoice CSV using German numeric format (`1.234,56`) and bank JSON using English format (`1234.56`). No auto-detection; invalid or mixed-format values fail validation. The UI hints the number format.

**Future:** Mixed-format detection may be added with human review for ambiguous values.

---

## DECISION-008: Reconciliation matching methods

**Decision:** Automatic reconciliation runs only for unprocessed records: bank transactions and invoices with `reconcile_status=NULL`.

| Priority                         | Bank transaction data                                 | Invoice selection                                                                                                                                                                         | 
| -------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | 
| 1. Invoice number             | Bank reference containing hyphenated invoice number(s) | Extract candidates from the reference. Normalize punctuation by removing non-alphanumeric characters and uppercasing. | 
| 2. IBAN             | Counterparty IBAN                                     | Match the IBAN only when it belongs to exactly one partner. Select eligible invoices linked to that partner, then keep only invoices whose `invoice_date` is within 7 calendar days of the transaction booking date. |
| 3. EUR amount and date heuristic | EUR amount and booking date                           | If reference and IBAN matching find no result, compare the transaction with eligible EUR invoices using `invoice_date` within 7 calendar days. Confirm only one unique amount match; leave other candidates unchanged. |


When transaction and invoice currencies differ, the system looks up the USD/EUR FX rate for the transaction booking date before comparing amounts. If no rate exists, the related unmatched record receives a missing-FX reason. IBAN and heuristic matching first select invoices within ±7 calendar days of the booking date by `invoice_date`, then confirm only exactly one invoice whose converted amount matches the transaction; other candidates remain unchanged and do not block the match. Ambiguous heuristic and IBAN candidate sets are left unresolved. When a USD transaction is converted, the resolved EUR amount and FX rate are persisted on the bank transaction. For same-currency and reference-only matches, no FX conversion is required.

Heuristic matches are review candidates, not confirmed matches. A unique heuristic result sets `reconcile_status='heuristic'` on both the transaction and invoice and stores the matching reason in `reconcile_reason`; it does not create a reconciliations row. Records with status `heuristic`, `unmatched`, or `NULL` remain visible for manual reconciliation, while only `matched` is excluded.


**Alternatives Considered:** Use AI to perform the matching. This approach was rejected because accounting and audit requirements demand exact amounts and fully explainable decisions; reconciliation must therefore follow deterministic, human-auditable rules rather than probabilistic AI matching.

---

## DECISION-009: V2 Scope — Batched Imports and Asynchronous Reconciliation

### Current study case

- Each upload button selects and submits exactly one file per request. Additional files are uploaded in separate requests.
- Reconciliation remains an explicit, synchronous action initiated with **Run Reconciliation**.
- No reconciliation job table or Refresh button is needed for this synchronous workflow.
- `chart_of_accounts.csv` is imported and validated like every other entity, but reconciliation does not use it. No link between invoices and accounts is invented.


### Plan for v2

#### Requirement 1: One-action import, asynchronous, with live progress

Goal: the operator uploads everything once and watches it run. The design must hold at around a million rows per file.

- **Single upload action for all files.** One button accepts all files at once. The entity of each file is detected from its content (CSV header or JSON keys), never from the file name. Unrecognised or ambiguous files are rejected.. All files run serially.
- **Background import job.** The upload returns a job id immediately; the work runs in a worker thread. Rows are committed in batches (for example 1,000). Batch commits replace today's all-or-nothing transaction per file, so a failed file may be partially loaded and must be resumable or safely re-runnable.
- **Live progress UI.** Each file has its state (queued, processing, done, failed, cancelled), a progress bar showing rows processed of rows total, and an overall "N of M files complete" counter. As each file finishes, its result card appears.
- **Job lifecycle and safety.** If the server stops unexpectedly, an interrupted job stays `processing` until the next server startup, when recovery automatically marks it `failed` with an interruption reason and end time. If the user cancels a job, it is marked `cancelled`. Re-running a job is safe because imports are idempotent. Open decision: With very large error counts, the UI shows the first N problems and offers the full rejected-rows report as a downloadable CSV.

#### Requirement 2: Asynchronous reconciliation with two progress bars

Goal: reconciliation of large data sets never holds a request open, limits each run to a manageable period, and keeps the operator informed of progress.

- **Reconciliation period selection.** Before starting reconciliation, the user must select both a start date and an end date. The UI and server must reject a request unless both dates are present and the inclusive range is no longer than three calendar months. The selected period is persisted with the reconciliation job and determines which data is processed.
- **Asynchronous job creation.** Starting reconciliation creates a background job and returns its job id immediately. A `reconciliation_jobs` table persists the selected period, status, start and end time, counters and a result summary.
- **Job exclusivity and batching.** Only one background job may be `processing` across the system: import and reconciliation jobs are mutually exclusive, and a new job cannot start until the current job finishes, fails or is cancelled. Reconciliation processes the selected bank transactions in batches of 1,000.
- **Live progress.** The UI provides two progress bars: one shows invoices processed out of the total invoices, and the other shows bank transactions processed out of the total bank transactions.
- **Job interruption and cancellation.** If the server stops unexpectedly, the interrupted job remains `processing` until the next server startup, when recovery marks it `failed` and records an interruption reason and end time. If the user cancels a job, it is marked `cancelled`.

#### Requirement 3: Chart of Accounts

- **Posting rules instead of hard-coded accounts.** Add a `posting_rules` table that maps facts the invoice data already carries (partner type from the K/L prefix, `doc_type`, `vat_rate`, currency) to a receivable, payable, revenue, expense or VAT account. A rule must point to an existing account and, where the account type allows, to an account of a suitable kind. If no rule or several rules apply, the invoice is flagged for review. The system never guesses.
- **Journal entries from invoices and matches.** Add `journal_entries` and `journal_lines`. An invoice produces a proposed entry (for a customer invoice: debit receivable, credit revenue and VAT; reversed for supplier invoices and credit notes). A confirmed reconciliation produces the bank entry that clears the receivable or payable. Every entry must balance and carries its source file and row, or the reconciliation id. Unmatched bank transactions are posted to a clearing account until they are resolved.
- **Approval and immutability.** An operator approves proposed entries before they are posted.
- **Control-account check.** Verify that the sum of open customer invoices equals the receivables control account balance, and the same for payables. A difference is shown together with the records behind it.

#### Requirement 4: System Observability

- **Structured operational logs.** Emit structured logs for job start, progress, completion, cancellation, failure and recovery, with correlation ids shared across import and reconciliation operations. Log entries include the job id, entity, file, row range, status, duration and error category without sensitive file contents or personal data. Customer and business identifiers, names, addresses, bank details, invoice and transaction contents, and document payloads must not be written to logs. Store only opaque ids or consistently masked/derived values, reject or redact accidental sensitive values before they leave the application, and define an allowlist of permitted log fields.
- **Metrics and health.** Expose application metrics for queued and active jobs, processed and rejected rows, reconciliation matches, failures and processing time. Provide health endpoints for process liveness and database readiness so operators can detect service and persistence problems.
- **Traceable system events.** Correlate HTTP requests, background jobs, database operations and external file-processing steps under one trace or request/job id. Preserve enough event detail to explain why a job failed or stalled without storing entire uploaded files in logs.
- **Auditable retention and access.** Keep operational logs and metrics for a documented retention period, and restrict access to authorised operators. Export or alert on persistent failure, interruption or reconciliation anomalies; dashboards and alerts must not expose protected customer or bank data.
