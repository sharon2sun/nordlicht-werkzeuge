## DECISION-001: Data Ingestion — UI Upload

**Decision:** Users upload files through the UI; results display in the browser. exported files are reference data only and will never be auto-imported.

**Alternatives Considered::** Startup imports or a seeded database tie data to the project or weaken source-file traceability.

---

## DECISION-002: Database — SQLite

**Decision:** Use `sqlite` for data persistency; create the database automatically on first run with no external service or setup.

**Alternatives Considered::** PostgreSQL and Docker add installation and configuration steps.

---

## DECISION-003: Invoice Import Conflict Rules

**Decision:** Resolve invoice conflicts by status and date:
- Reject an incoming `open` record if the stored record is `corrected`.
- For `corrected` records, the later invoice date wins; differing records with the same date require review, while identical records are a no-op.
- A changed `open` record overwrites a stored `open` record, so upload order can affect this case.

**Alternatives Considered::** Last-write-wins can regress corrected data; requiring chronological uploads burdens users; rejecting all duplicates blocks valid corrections.

---

## DECISION-004: Per-Entity Uploads with Schema Validation

**Decision:** Provide five workflow-ordered buttons: partners (CSV), accounts (CSV), FX rates (CSV), invoices (CSV), and bank transactions (JSON). Validate CSV headers or JSON keys before importing. The current study case accepts one file per request and runs one import at a time; multi-file and parallel imports are deferred to v2 (DECISION-007).

**Alternatives Considered::** A generic upload must guess the entity from unreliable filenames or overlapping schemas, or add a confirmation step.

---

## DECISION-005: Manual, Incremental Reconciliation

**Decision:** Reconciliation runs only when the user clicks **Run Reconciliation**; uploads never trigger it. Add `reconcile_status` to invoices and bank transactions: `NULL` (unprocessed), `pending` (eligible), `success` (matched), or `error` (manual review, reason in `reconcile_reason`). Confirmed matches mark both records `success`; invoice updates reset affected records to `pending` and remove stale matches. Re-runs consider non-`success` records only.

**Alternatives Considered::** Auto-runs can match incomplete data; full rebuilds waste work; deriving status from joins adds query complexity.

---

## DECISION-006: Single Locale per Entity

**Decision:** Parse invoice CSV using German numeric format (`1.234,56`) and bank JSON using English format (`1234.56`). No auto-detection; invalid or mixed-format values fail validation. The UI hints the invoice format.

**Future:** Mixed-format detection may be added with manual review for ambiguous values.

---

## DECISION-007: V2 Scope — Batched Imports and Asynchronous Reconciliation

### Current study case

- Each upload button selects and submits exactly one file per request. Additional files are uploaded in separate requests.
- Imports are handled one at a time by the UI.
- Reconciliation remains an explicit, synchronous action initiated with **Run Reconciliation**. File uploads do not trigger reconciliation automatically.
- No reconciliation job table or Refresh button is needed for this synchronous workflow.

### Planned for v2

- Allow selecting multiple files for the same entity in one upload workflow. Process files for a given entity serially, in the submitted order, so version conflicts and import results are deterministic.
- Allow imports for different entities to run in parallel while preserving database transaction guarantees.
- Support large reconciliations as asynchronous background jobs. The Run Reconciliation action will create a job instead of holding the request open.
- Add a reconciliation jobs table to persist job status and lifecycle/result details. The Reconcile page will need a Refresh mechanism (or equivalent status polling) to show progress and completion.

These are roadmap items only; the current implementation remains single-file-per-request and synchronous.
