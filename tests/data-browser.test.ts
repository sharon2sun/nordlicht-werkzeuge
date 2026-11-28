import { afterEach, describe, expect, it } from 'vitest';
import { getDataPage } from '../server/services/data-browser';
import { openTestDb as openAsyncTestDb, type TestDatabase } from './async-db';

describe('uploaded data browser', () => {
  let db: TestDatabase;

  afterEach(async () => db?.close());

  const openTestDb = async () => {
    db = await openAsyncTestDb();
  };

  const addRun = async () => Number(
    (await db.run(
      `INSERT INTO import_runs (file_name, file_sha256, kind, status)
       VALUES ('test.csv', 'abc', 'test', 'imported')`,
    )).lastID,
  );

  it('returns partner and invoice rows by primary key search and descending dates', async () => {
    await openTestDb();
    const runId = await addRun();
    await db.run(
      `INSERT INTO partners
       (partner_no, partner_type, name, created_date, import_run_id, source_file, source_row)
       VALUES (?, 'customer', ?, ?, ?, 'partners.csv', ?)`,
      'K00001', 'Older', '2026-01-01', runId, 2,
    );
    await db.run(
      `INSERT INTO partners
       (partner_no, partner_type, name, created_date, import_run_id, source_file, source_row)
       VALUES (?, 'customer', ?, ?, ?, 'partners.csv', ?)`,
      'K00002', 'Newer', '2026-02-01', runId, 3,
    );

    const partners = await getDataPage(db, 'partners', 1, 'created_date', 'desc', '');
    expect(partners.total).toBe(2);
    expect(partners.rows.map((row) => row.partner_no)).toEqual(['K00002', 'K00001']);
    expect((await getDataPage(db, 'partners', 1, 'created_date', 'desc', 'K00001')).rows).toHaveLength(1);
    expect((await getDataPage(db, 'partners', 1, 'created_date', 'desc', 'k00001')).rows.map((row) => row.partner_no)).toEqual(['K00001']);

    await db.run(
      `INSERT INTO invoices
       (invoice_no, partner_no, doc_type, invoice_date, currency, net_cents, vat_cents, gross_cents,
        status, needs_review, import_run_id, source_file, source_row)
       VALUES (?, 'K00001', 'invoice', ?, 'EUR', 100, 19, 119, 'open', FALSE, ?, 'invoices.csv', ?)`,
      'RE-1', '2026-03-01', runId, 2,
    );
    await db.run(`UPDATE invoices SET description='Initial sale' WHERE invoice_no='RE-1'`);

    const invoices = await getDataPage(db, 'invoices', 1, 'invoice_date', 'desc', '');
    expect(invoices.rows[0].invoice_no).toBe('RE-1');
    expect(invoices.rows[0]).toMatchObject({
      doc_type: 'invoice',
      status: 'open',
      description: 'Initial sale',
    });
    expect((await getDataPage(db, 'invoices', 1, 'invoice_date', 'asc', 'RE-1')).rows).toHaveLength(1);
    expect((await getDataPage(db, 'invoices', 1, 'invoice_date', 'asc', 're-')).rows.map((row) => row.invoice_no)).toEqual(['RE-1']);
  });

  it('supports account number, FX rate date, and transaction ID searches', async () => {
    await openTestDb();
    const runId = await addRun();
    await db.run(
      `INSERT INTO accounts (account_no, name, account_type, import_run_id, source_file, source_row)
       VALUES ('00120', 'Cash', 'asset', ?, 'accounts.csv', 2)`,
      runId,
    );
    await db.run(
      `INSERT INTO fx_rates (rate_date, currency, rate, import_run_id, source_file, source_row)
       VALUES ('2026-01-02', 'USD', 1.0321, ?, 'rates.csv', 2)`,
      runId,
    );
    await db.run(
      `INSERT INTO bank_transactions
       (tx_id, booking_date, amount_cents, currency, import_run_id, source_file, source_row)
       VALUES ('TX-1', '2026-01-15', 12550, 'EUR', ?, 'bank.json', 2)`,
      runId,
    );

    expect((await getDataPage(db, 'accounts', 1, 'account_no', 'desc', '00120')).rows).toHaveLength(1);
    expect((await getDataPage(db, 'accounts', 1, 'account_no', 'desc', '120')).rows.map((row) => row.account_no)).toEqual(['00120']);
    expect((await getDataPage(db, 'fx_rates', 1, 'rate_date', 'desc', '2026-01')).rows).toHaveLength(1);
    expect((await getDataPage(db, 'fx_rates', 1, 'rate_date', 'desc', 'usd')).rows).toHaveLength(0);
    expect((await getDataPage(db, 'bank_transactions', 1, 'booking_date', 'desc', 'TX-1')).rows).toHaveLength(1);
    expect((await getDataPage(db, 'bank_transactions', 1, 'booking_date', 'desc', 'tx-')).rows).toHaveLength(1);
  });

  it('adds partner details to bank transactions only for a unique IBAN match', async () => {
    await openTestDb();
    const runId = await addRun();
    await db.run(
      `INSERT INTO partners
       (partner_no, partner_type, name, vat_id, iban, city, import_run_id, source_file, source_row)
       VALUES ('K00001', 'customer', 'Customer', 'DE123456789', 'DE89370400440532013000',
               'Berlin', ?, 'partners.csv', 2)`,
      runId,
    );
    await db.run(
      `INSERT INTO bank_transactions
       (tx_id, booking_date, amount_cents, currency, counterparty_name, counterparty_iban,
        import_run_id, source_file, source_row)
       VALUES ('TX-1', '2026-01-15', 12550, 'EUR', 'Customer', 'DE89370400440532013000',
               ?, 'bank.json', 2)`,
      runId,
    );

    const uniqueMatch = await getDataPage(db, 'bank_transactions', 1, 'booking_date', 'desc', '');
    expect(uniqueMatch.total).toBe(1);
    expect(uniqueMatch.rows[0]).toMatchObject({
      counterparty_type: 'customer',
      counterparty_vat_id: 'DE123456789',
      counterparty_city: 'Berlin',
    });

    await db.run(
      `INSERT INTO partners
       (partner_no, partner_type, name, vat_id, iban, city, import_run_id, source_file, source_row)
       VALUES ('K00002', 'supplier', 'Other customer', 'DE987654321', 'DE89370400440532013000',
               'Hamburg', ?, 'partners.csv', 3)`,
      runId,
    );
    const ambiguousMatch = await getDataPage(db, 'bank_transactions', 1, 'booking_date', 'desc', '');
    expect(ambiguousMatch.total).toBe(1);
    expect(ambiguousMatch.rows[0]).toMatchObject({
      counterparty_type: null,
      counterparty_vat_id: null,
      counterparty_city: null,
    });
  });

  it('paginates 100 rows and keeps a stable primary-key order', async () => {
    await openTestDb();
    const runId = await addRun();
    for (let index = 1; index <= 101; index++) {
      await db.run(
        `INSERT INTO accounts (account_no, name, account_type, import_run_id, source_file, source_row)
         VALUES (?, 'Account', 'asset', ?, 'accounts.csv', ?)`,
        String(index).padStart(5, '0'), runId, index,
      );
    }

    const first = await getDataPage(db, 'accounts', 1, 'account_no', 'asc', '');
    const second = await getDataPage(db, 'accounts', 2, 'account_no', 'asc', '');
    expect(first.pageSize).toBe(100);
    expect(first.total).toBe(101);
    expect(first.rows).toHaveLength(100);
    expect(second.rows).toHaveLength(1);
  });
});
