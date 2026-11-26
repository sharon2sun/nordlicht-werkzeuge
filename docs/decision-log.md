## DECISION-001: Data Ingestion Model — UI Upload vs Direct Filesystem Import

**Decision:** Users upload files through a web UI. Reconciliation results render interactively in the browser. The `export/` directory stays in the repo as a reference only; the app never auto-loads from it.

**Alternatives Considered:**
- *Direct filesystem import at startup*: Zero UI work, simplest code. **Drawback:** data source is baked into the project; reviewer cannot swap datasets without code changes; no live demonstration of idempotent re-import.
- *Pre-seeded database (`npm run seed`)*: Populates DB with synthetic data on command. **Drawback:** implies fake test data, violates traceability requirement that every record must trace to a real uploaded source file.

---

## DECISION-002: Database — SQLite vs PostgreSQL

**Decision:** SQLite via `better-sqlite3`. Database file created automatically on first run. No external service, no installation, no configuration.

**Alternatives Considered:**
- *PostgreSQL with Homebrew*: Full-featured, production-grade. **Drawback:** requires reviewer to install, configure, and start PG locally; potential path/permission issues on older Intel Macs; extra failure points.
- *PostgreSQL via Postgres.app*: No brew needed, no password. **Drawback:** still an extra download and manual step; not zero-step.
- *Docker Compose*: Hides infrastructure. **Drawback:** reviewer may not have Docker installed; obscures the engineering work of connection handling, schema creation, and error reporting in code.

---

## DECISION-003: Import Order Independence — Handling Invoice Out-of-Order Uploads and Status Conflicts

**Decision:** Invoice file upload order is not trusted. The import engine treats each file as an independent snapshot, not a chronological stream. When an older-status record (e.g., `open`) arrives after a newer-status record (e.g., `corrected`) for the same invoice number, the `open` record is rejected. When two `corrected` records arrive for the same invoice number, the engine compares the invoice date: if dates differ, the later record wins and overwrites the earlier record; if dates match, the record is flagged for manual review. When an `open` record arrives for an invoice number that already holds an open record, the new record overwrites the stored one. When two `corrected` records have the same invoice date and every field is identical, the engine silently does nothing: no update, no review flag.

**Alternatives Considered:**
- *Process files strictly in upload order, last write wins*: Simplest logic, no conflict detection. **Drawback:** a user uploading October's delta before September's original would permanently overwrite corrected data with stale open data, destroying the audit trail and producing wrong reconciliation results.
- *Require files to be uploaded in chronological order*: Pushes sequencing burden to the user. **Drawback:** the UI gives no enforcement mechanism; a reviewer demoing the tool will not know the correct order, leading to a broken demo.
- *Always reject duplicates regardless of status*: Safe but lossy. **Drawback:** if the user uploads two corrected versions, the second update would be silently dropped, leaving outdated data in the database.

---

## DECISION-004: Explicit Per-Entity Upload Buttons with Schema Validation

**Decision:** Five explicit upload buttons, one per entity type, arranged in workflow order:

| # | Button Label | Entity | Format | Backend Route |
|---|-------------|--------|--------|---------------|
| 1 | Customers & Vendors | partners | CSV | `POST /api/import/partners` |
| 2 | Chart of Accounts | accounts | CSV | `POST /api/import/accounts` |
| 3 | FX Rates USD→EUR | fx_rates | CSV | `POST /api/import/fx-rates` |
| 4 | Invoices | invoices | CSV | `POST /api/import/invoices` |
| 5 | Bank Transactions | bank_transactions | JSON | `POST /api/import/bank` |

The button order follows the finance team operational workflow: master data first, then reference data, then transactions. This ensures referential integrity — partners exist before invoices reference them; FX rates exist before USD bank transactions are converted.

Schema validation on upload: every file is validated against expected column headers (CSV) or expected keys (JSON) before any row is processed.

- **CSV entities:** The parser reads the header row and checks that all required columns for that entity are present. If a user uploads an invoices file through the "Customers & Vendors" button, the header check fails immediately. The file is rejected with a message such as: *"File does not match Customers & Vendors schema. Found columns: invoice_no, amount, date. Expected: partner_id, name, vat_id, city. Did you select the wrong entity type?"*
- **Bank Transactions (JSON):** The parser validates required keys (`transaction_id`, `iban`, `reference`, `amount`, `currency`, `date`). If the JSON structure does not match, the file is rejected before any parsing begins.

The route tells the system what schema to expect. The file contents are verified against that expectation. A mismatch means hard reject, zero rows imported.

**Alternatives Considered:**
| Alternative | Why Rejected |
|---|---|
| Single upload button, backend infers entity from filename | Filenames are arbitrary and unreliable; a misdetected file would silently route to the wrong parser and corrupt data |
| Single upload button, backend infers entity from header/key inspection | Header inference is fragile — different entities share similar column names (e.g. `date`, `amount` appear in both invoices and bank transactions); a false match would send data to the wrong import logic with no clear error message to the user |
| Single upload button, backend asks user to confirm inferred type | Adds an extra UI step and still relies on imperfect inference; a wrong auto-detection with a careless user click would import bad data silently |

### Trade-offs

Five buttons instead of one means slightly more UI real estate, but the trade-off is overwhelmingly positive: zero ambiguity, zero misrouted files, and an interface that guides the user through the correct operational sequence. Schema validation adds one header-read step before the actual import begins, which is negligible in cost but means the very first row determines rejection — which is exactly the desired behavior.

---

## DECISION-005: Manual Reconciliation Trigger with Incremental Matching
**Decision:** Reconciliation is **not triggered automatically** after any file upload. The Reconcile page exposes a single **"Run Reconciliation"** button. When clicked, it executes the matching algorithm only on records that are eligible for matching.

To support incremental matching and status tracking, a `reconcile_status` column is added to both `invoices` and `bank_transactions` tables. This column uses a four-state enum stored as TEXT:

- `NULL` — never processed by reconciliation (default for newly imported rows)
- `pending` — source data changed, eligible for next reconciliation run
- `success` — successfully matched
- `error` — could not find a confident match; requires manual review

When a reconciliation match is confirmed (a row is written to the `reconciliations` table), both the invoice and the bank transaction have their `reconcile_status` set to `success`.

When the algorithm cannot confidently match a record, its `reconcile_status` is set to `error` and the reason is stored in `reconcile_reason`, flagging it for manual review on the Reconcile page.

On a re-run, the query filters for non `success` candidates.

**Cascade-on-update logic:** When an invoice is updated (e.g. a correction file changes its amount, date, or status), the system must invalidate any existing match involving that invoice. The implementation:

1. Sets the updated invoice's own `reconcile_status` back to `pending`.
2. Queries the linked reconciliations and bank transaction, set them to `pending` as well.
4. Deletes the corresponding rows from the `reconciliations` table.

**Alternatives Considered:**
| Alternative | Why Rejected |
|---|---|
| Auto-trigger reconciliation after every successful file upload | Runs on partial data before counterpart data set exists; wastes computation; produces misleading empty or half-complete results |
| Full rebuild of reconciliations table on every run (delete all, re-match all) | Correct but wasteful; rematches thousands of already-matched rows unnecessarily; does not scale if the dataset grows |
| No `reconcile_status` flag, instead query `reconciliations` table to find unmatched records | Requires a LEFT JOIN exclusion query on every run; more complex SQL; the flag is a simpler, explicit, and indexable column that also serves as a clear audit signal |

---

## DECISION-006: Single-Locale Assumption for Numeric Parsing — No Mixed-Format Handling in v1

**Decision:** **v1 assumes a clean, single-locale-per-file model. No mixed-format detection is implemented.**

Specific rules:

1. **Invoice CSV files** are **always** parsed with German numeric conventions: `.` as thousands separator, `,` as decimal separator (e.g. `8.269,69` → `8269.69`). The Import UI displays a persistent hint next to the Invoices upload button: *"Invoice CSV: use German number format (e.g. 1.234,56)."* This is an informational label, not a validator — the parser will not attempt to auto-detect or fall back to English format.

2. **Bank transaction JSON** is **always** parsed with English numeric conventions: `.` as decimal separator, `,` as thousands separator (e.g. `1234.56`). No UI hint is shown for the Bank Transactions upload button, because the JSON format is already standardized and the user has no control over its numeric representation.

3. **No format auto-detection.** The parser for each entity type uses exactly one numeric strategy. If a file contains mixed conventions (e.g. one row uses `1.234,56` and another uses `1234.56` in the same invoice CSV column), the second row will fail parsing and be reported as a validation error. This is acceptable for v1.0 given the known source system's consistent output.

### Future Considerations

A future version may implement **dual-format numeric parsing** with the following design:

- The parser attempts German-format parsing first; if the result looks implausible (e.g. an amount of `8.269,69` parsed as German gives `8269.69`, but the same string parsed as English would give `8.269` with a trailing non-numeric token), it falls back to English-format parsing.
- **Ambiguous values** — where both parsing strategies produce a plausible numeric result (e.g. `1.234` could be `1234` in English or `1.234` in German, both within a normal amount range) — are flagged with a `numeric_ambiguity` marker and routed to a **manual review queue** in the UI. The user sees the raw string, both parsed interpretations, and chooses which is correct.
- This dual-format + ambiguity-flagging approach would be registered as a new decision when implemented, and would require a `numeric_review_queue` table or equivalent UI state.

---
