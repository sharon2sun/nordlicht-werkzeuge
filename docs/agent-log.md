## Session 1: Task Analysis — README.html & Study.html

**Input to Agent:** Analyze the two briefing documents (README.html and Study.html) to understand the case study requirements, evaluation criteria, and expected deliverables.

**Agent Output:**
- Extracted 6 required deliverables: Customer Document, Design Document, Working System, Decision Log, Agent Log, Results
- Identified 5 scoring dimensions: idempotent incremental import, traceability, reproducibility, data security (no external API calls), error handling UX
- Mapped the 6 data files to their formats, encodings, and known data quality issues (German number format, mixed date formats, missing VAT IDs, non-standard bank references)
- Flagged that the Customer Document must be completed *before* writing any code

---

## Session 2: Customer Document Draft

**Input to Agent:** Write the first draft of the Customer Document — a 1-2 page news release + FAQ written from the perspective of the Finance Lead at Nordlicht Werkzeuge, describing the value of the data import engine.

**Agent Output:**
- News release draft: announced the migration tool as an internal product
- FAQ section: covered "What happens to corrected invoices?", "Can I re-upload the same file?", "What if a bank transaction has no matching invoice?", "Where does my data go?" (answer: nowhere external, fully local)

---

## Session 3: Accounting Domain Education

**Input to Agent:** Explain the accounting concepts and reconciliation logic relevant to this case study — SKR04 chart of accounts, debit/credit mechanics in German accounting, what a Gutschrift (credit note) means, how bank reconciliation actually works in practice, and why one bank transaction might correspond to multiple invoices.

**Agent Output:**
- Explained SKR04 structure: asset accounts (0xxx), liability (1xxx), revenue (4xxx), expense (6xxx)
- Clarified that a Gutschrift reverses a prior invoice — same invoice number, negative amount, status=corrected
- Walked through reconciliation matching hierarchy: reference field parsing → IBAN matching → amount/date heuristic → manual fallback
- Explained why 1:N and N:1 relationships exist between bank transactions and invoices (partial payments, bundled payments)
- If a recognizable invoice number in a bank reference is absent from the invoice database, report that explicitly. Punctuation-only variants may match a stored invoice number when that normalized identifier is unique.

**My Direction:** I used this session to build my own domain knowledge before designing the schema. I followed up on where the German SKR04 chart of accounts is actually used. The conclusion: SKR04 is not involved in the reconciliation process itself. In a production-grade Agent F product, however, this may differ.

---

## Session 4: System Workflow & Design Document Draft

**Input to Agent:** Design the end-to-end system workflow and write the first draft of the Design Document, including rejected alternatives.

**Agent Output:**
- End-to-end workflow: File Upload → Parser → Validator → Idempotent Upsert → Reconciliation Engine → UI Display
- Design Document draft covering: architecture overview, data model (7 tables), idempotency strategy, reconciliation algorithm, error handling approach
- Rejected alternatives sections

---

## Session 5: Technology Stack Decision & Project Skeleton

**Input to Agent:** Decide the project framework stack (UI, backend, database) and initialize the project skeleton. Constraints: Node.js 22, TypeScript, zero external dependencies for the reviewer, three pages only (Import / Reconcile / Data).

**Agent Output:**
- Initial stack decision: Express + TypeScript backend, Vite + React + Tailwind + shadcn/ui frontend
- Database implementation considered: synchronous `better-sqlite3` exposed database calls directly on the Node event loop
- Final implementation: asynchronous `sqlite` wrapper with the `sqlite3` driver for production and in-memory Vitest tests
- Reconciliation status: records start at `NULL`, automatic reconciliation processes only `NULL`, a confirmed match becomes `matched`, and no confident match becomes `unmatched`; `pending` and `error` are not reconciliation statuses
- Project scaffold: `server/` (db.ts, index.ts, routes.ts, parsers/, services/, migrations/, scripts/) and `client/` (pages/Import.tsx, pages/Reconcile.tsx, pages/Data.tsx)
- Database schema: 7 tables with source_file/source_row audit columns on every data table
- Configuration files: package.json, .env.example, .gitignore, README.md

---

## Session 6: Industry ERP Numeric Handling Practices

**Input to Agent:** How do established ERP systems (SAP, Microsoft Dynamics) handle numeric field parsing when ingesting financial data that may contain either German-format numbers (1.234,56) or English-format numbers (1234.56) from CSV or JSON exports? Do they auto-detect, enforce a single locale per import, or provide user-selectable parsing options? How do they handle ambiguous values where both interpretations produce a plausible result?

**Agent Output:** 
- **SAP S/4HANA & SAP ERP:**
SAP enforces locale at the **user profile / session level**. The system knows whether the current user expects German or English decimal notation, and all uploads are parsed according to that session locale. There is no per-cell auto-detection. If a user uploads a German-format CSV while their profile is set to English, values are misparsed silently or rejected at validation. SAP's approach is: *the user is responsible for matching file format to their profile setting.*

- **Microsoft Dynamics 365 Business Central:**
BC uses the **server's regional settings** or an explicit `Data Exchange Framework` definition where the user maps columns and specifies decimal separator upfront. The `Config.Package` import tool requires the user to declare the format before the first row is parsed. No auto-detection. If a value cannot be parsed under the declared format, the row is rejected with a field-level error. BC's documentation explicitly states: *"The system does not guess the decimal separator."*

- **Other systems:** Omitted for easy reading.

- **How They Handle Ambiguity:**
None of these systems have a built-in "ambiguous number" review queue. The implicit design philosophy is: *if the number is ambiguous, the file is malformed, and the user must fix the source.* SAP and DATEV in particular treat this as a data quality issue, not a parsing problem.

---

## Session 7: Debug German Character Corruption in db

**Input to Agent:** After uploading `partners.csv` through the UI, company names containing German umlauts (ä, ö, ü, ß) appeared as mojibake in the database and UI. Example: `Müller & Söhne GmbH` displayed like `MÃ¼ller & SÃ¶hne GmbH`.

**Agent Output:** CSV is being read as Latin-1 (ISO-8859-1) or Windows-1252, not UTF-8. The garbled sequence `MÃ¼ller` is the textbook signature of UTF-8 bytes being misinterpreted as Latin-1:
- `ü` in UTF-8 is the two-byte sequence `0xC3 0xBC`
- Latin-1 interprets `0xC3` as `Ã` and `0xBC` as `¼` (or `¼` depending on the exact codepage mapping, often rendered as `¼` or a similar glyph)
- Result: `MÃ¼ller` instead of `Müller`

**Fix:** implement a `decodeText` function

---

## Session 8: Initialize DB schema

**Input to Agent:** I pasted all headers or json keys for each entity, generate db schema.

**Agent Output:** 001_init.sql is generated.

---

## Session 9: Money field

**Input to Agent:** Why store money as integer cents instead of decimals?

**Agent Output:** 
1. Why not store money as decimals

Computers store decimals in binary, and many numbers that look tidy in decimal cannot be written exactly in binary, but a very close approximation instead. The classic example: in most programming languages, 0.1 + 0.2 gives 0.30000000000000004, not 0.3. In finance this matters for two reasons:
- Reconciliation depends on equality. Two amounts that both look like 4735.55 could fail to compare as equal after some arithmetic, and a correct match would be missed.
- Errors accumulate.

2. How integer cents solve it

I store 8.269,69 euros as the integer 826969 cents. Integer addition, subtraction and comparison are exact.

---

## Session 9: Accounts not used

**Input to Agent:** File chart_of_accounts is imported but those data is not used in reconciliation, why?

**Agent Output:** In v1, the chart of accounts is validated reference data. The invoice export carries no account assignment, so there is nothing to check against it. Accounts become essential in the next step: turning each match into a journal entry, and checking that invoices add up to the receivables and payables control accounts.

---
