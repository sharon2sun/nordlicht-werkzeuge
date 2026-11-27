# Customer Document — Nordlicht Werkzeuge GmbH
## Data Import Engine v1

---

**Nordlicht Werkzeuge GmbH Deploys In-House Data Import Engine, Eliminating Manual Migration Bottleneck**

The engine was built to solve a specific, high-friction problem: migrating six heterogeneous data sources — customer and vendor master data, historical and incremental invoices, bank transactions, chart of accounts, and daily FX rates — from a 15-year-old system into a new SQLite-backed platform, without data loss, without duplication, and without sending a single byte of sensitive financial data to any external service.

### Key capabilities delivered in v1

- **One-click import** through a lightweight web UI — no command-line, no scripts, no database administration required.
- **Idempotent by design** — every file is SHA-256 hashed; an identical file that was already imported is skipped. For non-invoice entities, existing natural keys are updated with the complete incoming row; for invoices, status and date conflict rules apply.
- **Full traceability** — every imported data row stores its source filename and line number, so auditors can trace invoices back to the original CSV.
- **Intelligent bank reconciliation** — the engine parses non-standard payment references, matches transactions to invoices by invoice number, IBAN, or amount/date heuristics, and flags unmatched items for human review.
- **No third-party processing** — parsing, validation, and storage use the local application and SQLite database; no external service is called.

The v1 engine is the first step in Nordlicht's broader digital transformation roadmap. Future phases will build automated reporting and real-time dashboarding on top of the clean, validated data foundation now in place.

---

## FAQ

**Q: Why build a custom import engine instead of buying an off-the-shelf ETL tool?**

A: Off-the-shelf tools are either too generic — requiring extensive configuration for German-specific formats like SKR04 and DE date/number conventions — or too expensive for a one-time migration. A custom engine gives us full control over validation rules, audit trails, and data sovereignty, at a fraction of the cost.

**Q: What happens to dirty or incomplete data?**

A: Nothing silently fails. Every rejected row is logged with its filename, line number, field name, and a human-readable reason — e.g., *"vat_id is malformed: contains letters in numeric position"* or *"city is required but empty"*. Finance staff review the error report, fix the source file, and re-import. Clean rows are never blocked by a single bad row in the same file.

**Q: How do you prevent duplicate invoices when the same file is uploaded twice?**

A: The engine computes a SHA-256 hash for each file. An identical file that was already imported is skipped. For partners, accounts, FX rates, and bank transactions, a natural key already in the database is updated with the complete incoming normalized row. Invoice updates follow status and date conflict rules, and ambiguous same-date corrections are flagged for review.

**Q: Does the order of uploading files for the same data type matter?**

A: Upload one file at a time. For partners, accounts, FX rates, and bank transactions, later files replace existing rows for matching natural keys, allowing users to add or correct fields with a newer file. For invoices, a stored *corrected* record cannot be overwritten by an *open* record; records with the same status are compared by invoice date, and equal status/date conflicts with differing fields require review.

**Q: How are conflicting invoice records resolved?**

A: When two invoice records have the same status and invoice date but differ in one or more fields, the import is not silently overwritten. The import result shows a **Review** action that opens a dialog comparing the stored row with the incoming file row. The incoming candidate exists in the browser-side import result until the operator chooses. The operator chooses exactly one option—keep stored data or use incoming data—and confirms. Keeping stored data clears the review state; confirming incoming data sends the selected normalized row to the server and replaces the stored invoice version.

**Q: Is the original source recorded for imported data?**

A: Yes. Every imported data row stores its source filename and row number. The unmatched-transaction and unpaid-invoice lists show this provenance; the matched list shows the match details and explanation.

**Q: Can a reviewer confirm a match manually?**

A: Yes. For eligible records, a reviewer can start from either the unmatched-transactions list or the unpaid-invoices list. They can match one transaction to one or more invoices, or one invoice to one or more transactions. A human-readable comment is required and saved with each match.

**Q: Is our financial data sent to any external API or cloud service?**

A: The application makes no outbound calls to cloud services or third-party APIs; data is processed and stored in its local SQLite database. The API has no built-in authentication, so it should not be exposed to untrusted networks.

**Q: What about bank transactions in USD? How are they handled?**

A: The engine loads daily USD-EUR FX rates from a provided rate table and uses the rate for the transaction's booking date. If no rate exists, amount/date matching is unavailable, but reference or IBAN matching can still succeed; otherwise the item is flagged for review.

**Q: What does a typical import session look like for a finance team member?**

A: Three steps. (1) Open the Import page in a browser. (2) Choose one file for an entity at a time; repeat the upload for additional files. (3) Read the result summary: rows loaded, rows inserted or rejected. If anything was rejected, click the error list to see exactly which line in which file needs fixing. No training required beyond that.

**Q: How long does a full migration take?**

A: Seconds. The entire dataset — all six files, thousands of rows — is parsed, validated, and committed in under two seconds on a standard laptop. The bottleneck is human review of rejected rows, not machine processing.
