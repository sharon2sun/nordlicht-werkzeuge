## Session 1: Task Analysis — README.html & Study.html

**Input to Agent:** Analyze the two briefing documents (README.html and Study.html) to understand the case study requirements, evaluation criteria, and expected deliverables.

**Agent Output:**
- Extracted 6 required deliverables: Customer Document, Design Document, Working System, Decision Log, Agent Log, Results
- Identified 5 scoring dimensions: idempotent incremental import, traceability, reproducibility, data security (no external API calls), error handling UX
- Mapped the 6 data files to their formats, encodings, and known data quality issues (German number format, mixed date formats, missing VAT IDs, non-standard bank references)
- Flagged that the Customer Document must be completed *before* writing any code

**My Direction:** I asked the agent to focus on the evaluation criteria rather than implementation details at this stage. I wanted to understand what the reviewer actually scores before committing to any technical approach.

---

## Session 2: Customer Document Draft

**Input to Agent:** Write the first draft of the Customer Document — a 1-2 page news release + FAQ written from the perspective of the Finance Lead at Nordlicht Werkzeuge, describing the value of the data import engine.

**Agent Output:**
- News release draft: announced the migration tool as an internal product launch, emphasizing zero-downtime transition, full audit trail, and finance-team self-service (no IT ticket required to re-import)
- FAQ section: covered "What happens to corrected invoices?", "Can I re-upload the same file?", "What if a bank transaction has no matching invoice?", "Where does my data go?" (answer: nowhere external, fully local)
- Tone: business-facing, not technical — written for a finance lead, not an engineer

**My Direction:** I reviewed the draft and asked the agent to strengthen the "why now" angle — the pain of the old system (manual Excel reconciliation, no traceability, corrected invoices causing duplicates) needed to be more visceral. The agent revised accordingly.

---

## Session 3: Accounting Domain Education

**Input to Agent:** Explain the accounting concepts and reconciliation logic relevant to this case study — SKR04 chart of accounts, debit/credit mechanics in German accounting, what a Gutschrift (credit note) means, how bank reconciliation actually works in practice, and why one bank transaction might correspond to multiple invoices.

**Agent Output:**
- Explained SKR04 structure: asset accounts (0xxx), liability (1xxx), revenue (4xxx), expense (6xxx)
- Clarified that a Gutschrift reverses a prior invoice — same invoice number, negative amount, status=corrected
- Walked through reconciliation matching hierarchy: reference field parsing → IBAN matching → amount/date heuristic → manual fallback
- Explained why 1:N and N:1 relationships exist between bank transactions and invoices (partial payments, bundled payments)
- For a reference containing multiple invoice numbers, automatic 1:N matching is allowed only when the referenced invoices use one currency and their combined amount matches the transaction; EUR invoices may be compared against the transaction's EUR-converted amount. Mixed currencies or a total mismatch require manual review and must not fall through to IBAN or amount/date matching.
- If a recognizable invoice number in a bank reference is absent from the invoice database, report that explicitly. Punctuation-only variants may match a stored invoice number when that normalized identifier is unique.

**My Direction:** I used this session to build my own domain knowledge before designing the schema. I asked follow-up questions about edge cases: what happens when a corrected invoice's new amount is less than what was already paid? The agent's answer shaped the `needs_review` status in the reconciliations table.

---

## Session 4: System Workflow & Design Document Draft

**Input to Agent:** Design the end-to-end system workflow and write the first draft of the Design Document, including rejected alternatives.

**Agent Output:**
- End-to-end workflow: File Upload → Parser (German format normalization) → Validator → Idempotent Upsert → Reconciliation Engine → UI Display
- Design Document draft covering: architecture overview, data model (7 tables), idempotency strategy (SHA-256 file hash + INSERT OR REPLACE), reconciliation algorithm, error handling approach
- Rejected alternatives section: direct filesystem import (rejected for inflexibility), PostgreSQL (rejected for setup friction), Docker (rejected for obscuring engineering work)

**My Direction:** I asked the agent to make the Design Document more opinionated — every architectural choice should have a "why not X" alongside the "why Y." This directly serves the case study's emphasis on engineering judgment.

---

## Session 5: Technology Stack Decision & Project Skeleton

**Input to Agent:** Decide the project framework stack (UI, backend, database) and initialize the project skeleton. Constraints: Node.js 22, TypeScript, zero external dependencies for the reviewer, three pages only (Import / Reconcile / Trace).

**Agent Output:**
- Stack decision: Express + TypeScript backend, Vite + React + Tailwind + shadcn/ui (minimal components only) frontend, SQLite via better-sqlite3
- Project scaffold: `server/` (db.ts, index.ts, routes.ts, parsers/, services/, migrations/, scripts/) and `client/` (pages/Import.tsx, pages/Reconcile.tsx, pages/Trace.tsx)
- Database schema: 7 tables with source_file/source_row audit columns on every data table
- Idempotency: SHA-256 hash per file stored in import_runs; same hash on re-upload = skip
- Configuration files: package.json, .env.example, .gitignore, README.md

**My Direction:** I made the final call to abandon PostgreSQL in favor of SQLite (documented in Decision Log DL-002). I also directed the agent to ensure the reviewer startup command is exactly `npm install && npm run dev` with zero environment variables required.

---

## Session 6: Industry ERP Numeric Handling Practices

**Input to Agent:** How do established ERP systems (SAP, Microsoft Dynamics, Oracle NetSuite, DATEV) handle numeric field parsing when ingesting financial data that may contain either German-format numbers (1.234,56) or English-format numbers (1234.56) from CSV or JSON exports? Do they auto-detect, enforce a single locale per import, or provide user-selectable parsing options? How do they handle ambiguous values where both interpretations produce a plausible result?

**Agent Output:** 
- **SAP S/4HANA & SAP ERP:**
SAP enforces locale at the **user profile / session level**. The system knows whether the current user expects German or English decimal notation, and all uploads (BAPI, GUI upload, Migration Cockpit) are parsed according to that session locale. There is no per-cell auto-detection. If a user uploads a German-format CSV while their profile is set to English, values are misparsed silently or rejected at validation. SAP's approach is: *the user is responsible for matching file format to their profile setting.* DATEV (the German statutory accounting standard) always assumes German format; no fallback.

- **Microsoft Dynamics 365 Business Central:**
BC uses the **server's regional settings** or an explicit `Data Exchange Framework` definition where the user maps columns and specifies decimal separator upfront. The `Config. Package` import tool requires the user to declare the format before the first row is parsed. No auto-detection. If a value cannot be parsed under the declared format, the row is rejected with a field-level error. BC's documentation explicitly states: *"The system does not guess the decimal separator."

- **Other systems:** Omitted for easy reading.

- **How They Handle Ambiguity:**
None of these systems have a built-in "ambiguous number" review queue. The implicit design philosophy is: *if the number is ambiguous, the file is malformed, and the user must fix the source.* SAP and DATEV in particular treat this as a data quality issue, not a parsing problem. The concept of flagging a value for manual review because both locale interpretations are numerically plausible does not exist in current ERP products — it would be a novel feature.

---

## Session 7: Debug German Character Corruption in db

**Input to Agent:** After uploading `partners.csv` through the UI, company names containing German umlauts (ä, ö, ü, ß) appeared as mojibake in the database and Trace page. Example: `Müller & Söhne GmbH` displayed like `MÃ¼ller & SÃ¶hne GmbH`.

**Root cause: CSV is being read as Latin-1 (ISO-8859-1) or Windows-1252, not UTF-8.**

**Agent Output:**  The garbled sequence `MÃ¼ller` is the textbook signature of UTF-8 bytes being misinterpreted as Latin-1:
- `ü` in UTF-8 is the two-byte sequence `0xC3 0xBC`
- Latin-1 interprets `0xC3` as `Ã` and `0xBC` as `¼` (or `¼` depending on the exact codepage mapping, often rendered as `¼` or a similar glyph)
- Result: `MÃ¼ller` instead of `Müller`

### Fix
implement a `decodeText` function

---
