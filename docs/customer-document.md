# Customer Document — Nordlicht Werkzeuge GmbH
## Data Import Engine v1.0

---

**Nordlicht Werkzeuge GmbH Deploys In-House Data Import Engine, Eliminating Manual Migration Bottleneck**

The engine was built to solve a specific, high-friction problem: migrating six heterogeneous data sources — customer and vendor master data, historical and incremental invoices, bank transactions, chart of accounts, and daily FX rates — from a 15-year-old system into a new SQLite-backed platform, without data loss, without duplication, and without sending a single byte of sensitive financial data to any external service.

### Key capabilities delivered in v1.0:

- **One-click import** through a lightweight web UI — no command-line, no scripts, no database administration required.
- **Idempotent by design** — every file is SHA-256 hashed; re-importing the same file updates only what changed, never creates duplicates.
- **Full traceability** — every database record carries its source filename and line number; auditors can trace any invoice back to the exact row in the original CSV.
- **Intelligent bank reconciliation** — the engine parses non-standard payment references, matches transactions to invoices by invoice number, IBAN, or amount/date heuristics, and flags unmatched items for human review.
- **Local-only processing** — all parsing, validation, and storage happens on-premises. No data leaves the machine.

The v1.0 engine is the first step in Nordlicht's broader digital transformation roadmap. Future phases will build automated reporting and real-time dashboarding on top of the clean, validated data foundation now in place.

---

## FAQ

**Q: Why build a custom import engine instead of buying an off-the-shelf ETL tool?**

A: Off-the-shelf tools are either too generic — requiring extensive configuration for German-specific formats like SKR04 and DE date/number conventions — or too expensive for a one-time migration. A custom engine gives us full control over validation rules, audit trails, and data sovereignty, at a fraction of the cost.

**Q: What happens to dirty or incomplete data?**

A: Nothing silently fails. Every rejected row is logged with its filename, line number, field name, and a human-readable reason — e.g., *"vat_id is malformed: contains letters in numeric position"* or *"city is required but empty"*. Finance staff review the error report, fix the source file, and re-import. Clean rows are never blocked by a single bad row in the same file.

**Q: How do you prevent duplicate invoices when the same file is uploaded twice?**

A: The engine computes a SHA-256 hash of every uploaded file. If the hash matches a previous import, the system performs an idempotent upsert: existing records are updated in place, and no new rows are created. For incremental delta files, updated invoices (e.g., status changed from *open* to *corrected*) are cleanly overwritten.

**Q: Can we trace a database record back to the original source?**

A: Yes. Every record in the database stores `source_file` and `source_line` columns. The Trace page in the UI lets any user click through from a reconciled transaction to the original CSV row that produced it.

**Q: Is our financial data sent to any external API or cloud service?**

A: No. The entire pipeline — parsing, validation, currency conversion, reconciliation, and storage — runs locally on the machine where the UI is accessed. There is zero network egress of customer data.

**Q: What about bank transactions in USD? How are they handled?**

A: The engine loads daily USD-EUR FX rates from a provided rate table. Each USD transaction is converted to EUR at the rate effective on its transaction date. If no rate exists for that date, the transaction is flagged for manual review rather than silently approximated.

**Q: What does a typical import session look like for a finance team member?**

A: Three steps. (1) Open the Import page in a browser. (2) Drag and drop one or more files. (3) Read the result summary: rows loaded, rows rejected, rows updated from a previous import. If anything was rejected, click the error list to see exactly which line in which file needs fixing. No training required beyond that.

**Q: How long does a full migration take?**

A: Seconds. The entire dataset — all six files, thousands of rows — is parsed, validated, and committed in under two seconds on a standard laptop. The bottleneck is human review of rejected rows, not machine processing.
