import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../server/scripts/migrate';
import {
  confirmManualReconciliation,
  getMatchedReconciliationsPage,
  getReconcileDashboard,
  getUnmatchedTransactionsPage,
  getUnpaidInvoicesPage,
  ReconcileRequestError,
  runReconciliation,
} from '../server/services/reconcile';

describe('reconciliation', () => {
  let db: Database.Database;
  afterEach(() => db?.close());

  const openTestDb = () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    db.prepare(
      `INSERT INTO import_runs (file_name, file_sha256, status)
       VALUES ('seed', 'seed', 'imported')`,
    ).run();
  };

  const addPartner = (partnerNo: string, iban: string | null = null) =>
    db.prepare(
      `INSERT INTO partners (partner_no, partner_type, name, iban, import_run_id, source_file, source_row)
       VALUES (?, 'customer', ?, ?, 1, 'partners.csv', 2)`,
    ).run(partnerNo, partnerNo, iban);

  const addInvoice = (
    invoiceNo: string,
    partnerNo: string,
    grossCents: number,
    options: { invoiceDate?: string; dueDate?: string | null; currency?: string } = {},
  ) =>
    db.prepare(
      `INSERT INTO invoices (
         invoice_no, partner_no, doc_type, invoice_date, due_date, currency,
         net_cents, vat_cents, gross_cents, status, import_run_id, source_file, source_row
       ) VALUES (?, ?, 'invoice', ?, ?, ?, ?, 0, ?, 'open', 1, 'invoices.csv', 2)`,
    ).run(
      invoiceNo,
      partnerNo,
      options.invoiceDate ?? '2026-01-01',
      options.dueDate ?? null,
      options.currency ?? 'EUR',
      grossCents,
      grossCents,
    );

  const addTransaction = (
    txId: string,
    amountCents: number,
    options: { bookingDate?: string; currency?: string; iban?: string | null; reference?: string | null } = {},
  ) =>
    db.prepare(
      `INSERT INTO bank_transactions (
         tx_id, booking_date, amount_cents, currency, counterparty_iban, reference,
         import_run_id, source_file, source_row
       ) VALUES (?, ?, ?, ?, ?, ?, 1, 'bank.json', 1)`,
    ).run(
      txId,
      options.bookingDate ?? '2026-01-01',
      amountCents,
      options.currency ?? 'EUR',
      options.iban ?? null,
      options.reference ?? null,
    );

  it('reports row counts for all five data sources', () => {
    openTestDb();
    addPartner('K1');
    db.prepare(
      `INSERT INTO accounts (account_no, name, account_type, import_run_id, source_file, source_row)
       VALUES ('00120', 'Cash', 'asset', 1, 'accounts.csv', 2)`,
    ).run();
    db.prepare(
      `INSERT INTO fx_rates (rate_date, currency, rate, import_run_id, source_file, source_row)
       VALUES ('2026-01-02', 'USD', 1.0321, 1, 'rates.csv', 2)`,
    ).run();
    addInvoice('INV-1', 'K1', 10000);
    addTransaction('TX-1', 10000);

    expect(getReconcileDashboard(db).summary).toMatchObject({
      partners: 1,
      accounts: 1,
      fxRates: 1,
      invoices: 1,
      bankTransactions: 1,
    });
  });

  it('matches an exact invoice reference and does not recreate successful matches', () => {
    openTestDb();
    addPartner('K1', 'DE89370400440532013000');
    addInvoice('INV-2026-001', 'K1', 10000);
    addTransaction('TX-1', 11000, { reference: 'Payment for INV-2026-001' });

    const firstRun = runReconciliation(db);
    expect(firstRun.summary).toMatchObject({
      bankTransactions: 1,
      invoices: 1,
      matched: 1,
    });
    expect(db.prepare('SELECT tx_id, invoice_no, method, status FROM reconciliations').get()).toEqual({
      tx_id: 'TX-1',
      invoice_no: 'INV-2026-001',
      method: 'reference',
      status: 'matched',
    });
    expect(db.prepare('SELECT reconcile_status FROM invoices').get()).toEqual({ reconcile_status: 'success' });
    expect(db.prepare('SELECT reconcile_status FROM bank_transactions').get()).toEqual({ reconcile_status: 'success' });

    runReconciliation(db);
    expect(db.prepare('SELECT COUNT(*) AS count FROM reconciliations').get()).toEqual({ count: 1 });
  });

  it('matches by converted EUR amount within three days of the due date', () => {
    openTestDb();
    addPartner('K1');
    addInvoice('INV-2', 'K1', 10000, { dueDate: '2026-01-03' });
    addTransaction('TX-2', 11000, { bookingDate: '2026-01-06', currency: 'USD' });
    db.prepare(
      `INSERT INTO fx_rates (rate_date, currency, rate, import_run_id, source_file, source_row)
       VALUES ('2026-01-06', 'USD', 1.1, 1, 'rates.csv', 2)`,
    ).run();

    const overview = runReconciliation(db);
    expect(overview.summary.matched).toBe(1);
    expect(db.prepare('SELECT method FROM reconciliations').get()).toEqual({ method: 'heuristic' });
    expect(db.prepare('SELECT amount_eur_cents, fx_rate FROM bank_transactions').get()).toEqual({
      amount_eur_cents: 10000,
      fx_rate: 1.1,
    });
  });

  it('marks ambiguous candidates as errors with reasons for manual review', () => {
    openTestDb();
    addPartner('K1');
    addPartner('K2');
    addInvoice('INV-3', 'K1', 10000, { dueDate: '2026-01-01' });
    addInvoice('INV-4', 'K2', 10000, { dueDate: '2026-01-02' });
    addTransaction('TX-3', 10000, { bookingDate: '2026-01-02' });

    const overview = runReconciliation(db);
    expect(overview.summary.matched).toBe(0);
    expect(getUnmatchedTransactionsPage(db, 1, 'desc').rows[0]).toMatchObject({
      txId: 'TX-3',
      reconcileStatus: 'error',
      reconcileReason: 'More than one invoice has the same amount within the date window.',
    });
    expect(overview.summary.needsReview).toBe(3);
    expect(getReconcileDashboard(db).summary.needsReview).toBe(3);
  });

  it('manually matches one transaction to multiple invoices with the supplied explanation', () => {
    openTestDb();
    addPartner('K1');
    addInvoice('INV-5', 'K1', 4000);
    addInvoice('INV-6', 'K1', 6000);
    addTransaction('TX-5', 10000);

    const overview = confirmManualReconciliation(db, {
      txIds: ['TX-5'],
      invoiceNos: ['INV-5', 'INV-6'],
      explanation: 'Payment covers both invoice balances.',
    });

    expect(db.prepare('SELECT tx_id, invoice_no, method, status, explanation FROM reconciliations ORDER BY invoice_no').all()).toEqual([
      {
        tx_id: 'TX-5',
        invoice_no: 'INV-5',
        method: 'manual',
        status: 'matched',
        explanation: 'Payment covers both invoice balances.',
      },
      {
        tx_id: 'TX-5',
        invoice_no: 'INV-6',
        method: 'manual',
        status: 'matched',
        explanation: 'Payment covers both invoice balances.',
      },
    ]);
    expect(db.prepare('SELECT reconcile_status FROM bank_transactions WHERE tx_id=?').get('TX-5')).toEqual({
      reconcile_status: 'success',
    });
    expect(db.prepare('SELECT reconcile_status FROM invoices ORDER BY invoice_no').all()).toEqual([
      { reconcile_status: 'success' },
      { reconcile_status: 'success' },
    ]);
    expect(getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc').rows).toMatchObject([
      {
        txId: 'TX-5',
        invoiceNo: 'INV-6',
        method: 'manual',
        explanation: 'Payment covers both invoice balances.',
      },
      {
        txId: 'TX-5',
        invoiceNo: 'INV-5',
        method: 'manual',
        explanation: 'Payment covers both invoice balances.',
      },
    ]);
    expect(overview.summary).toMatchObject({
      invoices: 2,
      matched: 1,
    });
  });

  it('manually matches one invoice to multiple transactions', () => {
    openTestDb();
    addPartner('K1');
    addInvoice('INV-8', 'K1', 10000);
    addTransaction('TX-8A', 4000);
    addTransaction('TX-8B', 6000);

    const overview = confirmManualReconciliation(db, {
      txIds: ['TX-8A', 'TX-8B'],
      invoiceNos: ['INV-8'],
      explanation: 'Both transfers together settle the invoice.',
    });

    expect(db.prepare('SELECT tx_id, invoice_no, method, explanation FROM reconciliations ORDER BY tx_id').all()).toEqual([
      {
        tx_id: 'TX-8A',
        invoice_no: 'INV-8',
        method: 'manual',
        explanation: 'Both transfers together settle the invoice.',
      },
      {
        tx_id: 'TX-8B',
        invoice_no: 'INV-8',
        method: 'manual',
        explanation: 'Both transfers together settle the invoice.',
      },
    ]);
    expect(db.prepare('SELECT reconcile_status FROM bank_transactions ORDER BY tx_id').all()).toEqual([
      { reconcile_status: 'success' },
      { reconcile_status: 'success' },
    ]);
    expect(db.prepare('SELECT reconcile_status FROM invoices WHERE invoice_no=?').get('INV-8')).toEqual({
      reconcile_status: 'success',
    });
    expect(overview.summary).toMatchObject({
      invoices: 1,
      matched: 2,
    });
  });

  it('requires a non-empty explanation and rejects already matched records', () => {
    openTestDb();
    addPartner('K1');
    addInvoice('INV-7', 'K1', 1000);
    addTransaction('TX-7', 1000);

    expect(() => confirmManualReconciliation(db, {
      txIds: ['TX-7'],
      invoiceNos: ['INV-7'],
      explanation: '  ',
    })).toThrow(ReconcileRequestError);

    confirmManualReconciliation(db, {
      txIds: ['TX-7'],
      invoiceNos: ['INV-7'],
      explanation: 'Confirmed manually.',
    });
    expect(() => confirmManualReconciliation(db, {
      txIds: ['TX-7'],
      invoiceNos: ['INV-7'],
      explanation: 'Confirm again.',
    })).toThrow(ReconcileRequestError);
  });

  it('rejects many-to-many manual selections', () => {
    openTestDb();
    addPartner('K1');
    addInvoice('INV-9A', 'K1', 1000);
    addInvoice('INV-9B', 'K1', 2000);
    addTransaction('TX-9A', 1000);
    addTransaction('TX-9B', 2000);

    expect(() => confirmManualReconciliation(db, {
      txIds: ['TX-9A', 'TX-9B'],
      invoiceNos: ['INV-9A', 'INV-9B'],
      explanation: 'Ambiguous many-to-many mapping.',
    })).toThrow(ReconcileRequestError);
    expect(db.prepare('SELECT COUNT(*) AS count FROM reconciliations').get()).toEqual({ count: 0 });
  });

  it('paginates all reconciliation lists with database date ordering', () => {
    openTestDb();
    for (let index = 0; index <= 100; index++) {
      const date = new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10);
      const suffix = String(index).padStart(3, '0');
      const invoiceNo = `INV-${suffix}`;
      const txId = `TX-${suffix}`;
      addInvoice(invoiceNo, 'K1', 1000, { invoiceDate: date, dueDate: date });
      addTransaction(txId, 1000, { bookingDate: date });
      db.prepare(
        `INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
         VALUES (?, ?, 'manual', 'matched', 'test match')`,
      ).run(txId, invoiceNo);
    }

    const transactions = getUnmatchedTransactionsPage(db, 1, 'desc');
    expect(transactions).toMatchObject({ page: 1, pageSize: 100, total: 101 });
    expect(transactions.rows).toHaveLength(100);
    expect(transactions.rows[0].txId).toBe('TX-100');

    const invoices = getUnpaidInvoicesPage(db, 2, 'invoiceDate', 'asc');
    expect(invoices).toMatchObject({ page: 2, pageSize: 100, total: 101 });
    expect(invoices.rows).toHaveLength(1);
    expect(invoices.rows[0].invoiceNo).toBe('INV-100');

    const matches = getMatchedReconciliationsPage(db, 2, 'bookingDate', 'desc');
    expect(matches).toMatchObject({ page: 2, pageSize: 100, total: 101 });
    expect(matches.rows).toHaveLength(1);
    expect(matches.rows[0].txId).toBe('TX-000');
  });
});
