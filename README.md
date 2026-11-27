# Nordlicht Werkzeuge — Data Import Engine

> Agent F Case Study submission.
> A data import engine that migrates legacy accounting data into a new system for Nordlicht Werkzeuge GmbH, a fictional German tool wholesaler.

## What This Does

- Imports 6 data files (partners, invoices, bank transactions, chart of accounts, FX rates, delta updates) via a web UI
- Idempotent import: importing the same file twice never creates duplicates; corrected invoices update in place
- Full traceability: every record tracks which source file and row number it came from
- Bank reconciliation: matches transactions to invoices by reference, IBAN, and amount
- Zero data leaves this machine — no external APIs, no cloud calls

## Quick Start

Requirements: Node.js 22+. No database to install. No Docker.

```bash
git clone https://github.com/sharon2sun/nordlicht-werkzeuge.git
cd nordlicht-werkzeuge
npm install
cp .env.example .env
npm run dev
```

Then open http://localhost:5173 in your browser.

The database file (data/agentf.db) is created automatically on first run. No setup commands needed.

## How to Use

1. Open http://localhost:5173
2. You are at the Import page
3. Upload the 6 files from your local folder:
   - chart_of_accounts.csv
   - fx_rates.csv
   - partners.csv
   - invoices.csv
   - invoices_delta_2026-10-31.csv
   - bank_transactions.json
4. Each import shows: inserted / updated / rejected count with row-level error details
5. Go to Reconcile to see unmatched transactions and unpaid invoices
6. Run reconciliation, then manually match missing records; source file and row are shown alongside each item

## Project Structure

```text
.
├── client/
│   ├── index.html
│   └── src/
│       ├── App.tsx
│       ├── index.css
│       ├── main.tsx
│       └── pages/
│           ├── Import.tsx
│           └── Reconcile.tsx
├── docs/
│   ├── agent-log.md
│   ├── customer-document.md
│   ├── decision-log.md
│   └── design-document.md
├── server/
│   ├── db.ts
│   ├── index.ts
│   ├── routes.ts
│   ├── types.ts
│   ├── migrations/
│   │   └── 001_init.sql
│   ├── parsers/
│   │   ├── bank-transactions.ts
│   │   ├── chart-of-accounts.ts
│   │   ├── csv-de.ts
│   │   ├── fx-rates.ts
│   │   ├── invoices.ts
│   │   ├── json.ts
│   │   ├── partners.ts
│   │   └── signature.ts
│   ├── scripts/
│   │   └── migrate.ts
│   └── services/
│       ├── import-bank-transactions.ts
│       ├── import-chart-of-accounts.ts
│       ├── import-fx-rates.ts
│       ├── import-invoices.ts
│       ├── import-partners.ts
│       ├── import.ts
│       └── reconcile.ts
├── tests/
│   ├── csv-de.test.ts
│   ├── import-bank-transactions.test.ts
│   ├── import-chart-of-accounts.test.ts
│   ├── import-fx-rates.test.ts
│   ├── import-invoices.test.ts
│   ├── import-partners.test.ts
│   └── reconcile.test.ts
├── data/                   SQLite database (gitignored; created at runtime)
├── .env.example
├── .gitignore
├── package.json
├── package-lock.json
├── README.md
├── SECURITY-REVIEW.md
├── tailwind.config.js
├── tsconfig.json
├── vite.config.ts
└── vitest.config.ts
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | /api/health | Health check; returns `{ "ok": true }` |
| POST | /api/import | Multipart upload with `kind` (`partners`, `chart_of_accounts`, `fx_rates`, `invoices`, or `bank_transactions`) and exactly one file in the `files` field; max file size 20 MB |
| GET | /api/import-runs | Latest 100 import runs, including row counts and errors |
| GET | /api/data/:kind?page=1&sort=...&order=desc&search=... | Paginated data rows (100 per page) for `partners`, `accounts`, `fx_rates`, `invoices`, or `bank_transactions`; optional case-insensitive partial-key search (FX rates search by `rate_date`). Sort fields: `created_date`, `account_no`, `rate_date`, `invoice_date`/`due_date`, or `booking_date`/`value_date`, respectively |
| GET | /api/reconcile | Dashboard summary counts |
| GET | /api/reconcile/unmatched?page=1&sort=bookingDate&order=desc&search=... | Returns `{rows,page,pageSize,total}`; 100 per page; optional case-insensitive partial transaction-ID search; comma-separated search terms are supported |
| GET | /api/reconcile/unpaid?page=1&sort=invoiceDate&order=desc&eligibleOnly=false&search=... | Returns `{rows,page,pageSize,total}`; 100 per page; `sort=invoiceDate\|dueDate`, `order=asc\|desc`; optional eligibility filter and partial invoice-number search; comma-separated search terms are supported |
| GET | /api/reconcile/matched?page=1&sort=matchedDate&order=desc | Returns `{rows,page,pageSize,total}`; 100 per page; `sort=bookingDate\|invoiceDate\|matchedDate`, `order=asc\|desc` |
| GET | /api/reconcile/matched/:id | Details for a matched reconciliation, including its related invoices, transactions, and explanation |
| POST | /api/reconcile | Run reconciliation on eligible records; returns updated dashboard summary |
| POST | /api/reconcile/confirm | Confirm a manual match; JSON body: `{ "txIds": [], "invoiceNos": [], "explanation": "..." }`; explanation is required; select one transaction with one or more invoices, or one invoice with one or more transactions |
| POST | /api/invoices/:invoiceNo/conflict/resolve | Resolve an invoice import conflict; JSON body uses `"choice": "stored"` or `"choice": "incoming"` (include the incoming row when choosing incoming) |

## Evaluation Criteria Mapping

| Criterion | How This Project Addresses It |
|-----------|------------------------------|
| Incremental idempotent import | File hash dedup plus INSERT OR REPLACE on business key (invoice_no, partner_no) |
| Traceability | Every row stores source_file and source_row; reconciliation lists display source file and row |
| Database setup | The server applies pending migrations on startup |
| Data security | All processing local, SQLite file never leaves machine, no external API calls |
| Error handling UX | Rejected rows show exact file, row number, field, and human-readable reason |

## Reset Data

To start fresh, stop the app and back up, then remove the active SQLite database file. By default it is `data/agentf.db`. The next app start creates the database and applies the schema migrations. Removing the database permanently deletes its imported data.

## Screenshots

- [Import](docs/Screenshot-Import.pdf)
- [Before reconciliation](docs/Screenshot-beforeReconciliation.pdf)
- [After reconciliation](docs/Screenshot-afterReconciliation.pdf)
- [Matched detail](docs/Screenshot-MatchedDetail.pdf)
- [Data](docs/Screenshot-UploadeData.pdf)
