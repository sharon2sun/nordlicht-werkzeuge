# Nordlicht Werkzeuge — Data Import Engine

> Agent F Case Study submission.
> A data import engine that migrates legacy accounting data into a new system for Nordlicht Werkzeuge GmbH, a fictional German tool wholesaler.

## What This Does

- Imports 6 data files (partners, invoices, bank transactions, chart of accounts, FX rates, delta updates) via a web UI
- Parses German number format (8.269,69 to 8269.69) and mixed date formats (15.04.2026 / 2026-08-11)
- Idempotent import: importing the same file twice never creates duplicates; corrected invoices update in place
- Full traceability: every record tracks which source file and row number it came from
- Bank reconciliation: matches transactions to invoices by reference, IBAN, and amount
- Zero data leaves this machine — no external APIs, no cloud calls

## Quick Start

Requirements: Node.js 22+. No database to install. No Docker.

```bash
git clone git@github.com:sharon2sun/nordlicht-werkzeuge.git
cd nordlicht-werkzeuge
npm install
cp .env.example .env
npm run dev
```

Then open http://localhost:5173 in your browser.

The database file (data/agentf.db) is created automatically on first run. No setup commands needed.

## How to Use

1. Open http://localhost:5173
2. Go to the Import page
3. Upload the 6 files from your local folder in order:
   - chart_of_accounts.csv
   - fx_rates.csv
   - partners.csv
   - invoices.csv
   - invoices_delta_2026-10-31.csv
   - bank_transactions.json
4. Each import shows: inserted / updated / rejected count with row-level error details
5. Go to Reconcile to see unmatched transactions and unpaid invoices
6. Run reconciliation or manually match records; source file and row are shown alongside each item

## Project Structure

```text
server/
  db.ts                    SQLite connection (better-sqlite3)
  index.ts                 Express server entry point
  routes.ts                API endpoints
  migrations/
    001_init.sql           Full schema (7 tables)
  parsers/
    csv-de.ts              German number and date format parser
    bank-json.ts           Bank transaction JSON parser
  services/
    import.ts              Idempotent import engine with hash dedup
    reconcile.ts           Bank-to-invoice matching logic
    fx.ts                  USD to EUR conversion using daily rates
  scripts/
    migrate.ts             Runs schema creation

client/
  src/
    pages/
      Import.tsx           File upload and import results
      Reconcile.tsx        Unmatched transactions, unpaid invoices, and matched reconciliation lists
    components/            Table, Badge, Card (shadcn-style)
    main.tsx

data/                      SQLite database (gitignored, created on first run)
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | /api/import | Upload and import files |
| GET | /api/import-runs | List import runs with counts |
| GET | /api/reconcile | Reconciliation dashboard summary |
| GET | /api/reconcile/unmatched?page=1&sort=bookingDate&order=desc | Paginated unmatched transactions |
| GET | /api/reconcile/unpaid?page=1&sort=invoiceDate&order=desc | Paginated unpaid invoices |
| GET | /api/reconcile/matched?page=1&sort=matchedDate&order=desc | Paginated confirmed matches |
| POST | /api/reconcile | Run eligible reconciliation matches |
| POST | /api/reconcile/confirm | Confirm a manual match |

## Evaluation Criteria Mapping

| Criterion | How This Project Addresses It |
|-----------|------------------------------|
| Incremental idempotent import | File hash dedup plus INSERT OR REPLACE on business key (invoice_no, partner_no) |
| Traceability | Every row stores source_file and source_row; reconciliation lists display source file and row |
| Reproducibility | npm run reset-db then npm run dev gives identical results from same files |
| Data security | All processing local, SQLite file never leaves machine, no external API calls |
| Error handling UX | Rejected rows show exact file, row number, field, and human-readable reason |

## Reset

To wipe all data and start fresh:

```bash
npm run reset-db
```

This deletes data/agentf.db and recreates an empty database. Then re-import files via the UI.
READMEEOF