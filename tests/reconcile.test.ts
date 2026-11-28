import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../server/scripts/migrate';
import {
  confirmManualReconciliation,
  getMatchedReconciliationDetails,
  getMatchedReconciliationsPage,
  getReconcileDashboard,
  getUnmatchedTransactionsPage,
  getUnpaidInvoicesPage,
  ReconcileRequestError,
  runReconciliation,
} from '../server/services/reconcile';

describe('reconciliation', () => {
  let db: Database.Database;
  afterEach(() => {
    db?.close();
    vi.restoreAllMocks();
  });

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

  it('searches matched reconciliations by partial invoice or transaction ID, including comma-separated terms', () => {
    openTestDb();
    addInvoice('INV-ALPHA-123', 'K1', 10000);
    addInvoice('INV-BETA-456', 'K1', 20000);
    addTransaction('TX-FIRST-123', 10000);
    addTransaction('TX-SECOND-456', 20000);
    const insertMatch = db.prepare(
      `INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
       VALUES (?, ?, 'manual', 'matched', 'test match')`,
    );
    insertMatch.run('TX-FIRST-123', 'INV-ALPHA-123');
    insertMatch.run('TX-SECOND-456', 'INV-BETA-456');

    expect(getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc', 'alpha').rows.map((row) => row.invoiceNo))
      .toEqual(['INV-ALPHA-123']);
    expect(getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc', 'tx-second').rows.map((row) => row.txId))
      .toEqual(['TX-SECOND-456']);
    expect(getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc', 'first, BETA').rows.map((row) => row.id))
      .toHaveLength(2);
  });

  it('filters manual-match candidates by case-insensitive partial primary key', () => {
    openTestDb();
    addInvoice('INV-ABC-123', 'K1', 10000);
    addInvoice('INV-XYZ-456', 'K1', 10000);
    addTransaction('TX-ABC-123', 10000);
    addTransaction('TX-XYZ-456', 10000);

    const invoices = getUnpaidInvoicesPage(db, 1, 'invoiceDate', 'desc', false, 'abc');
    expect(invoices.total).toBe(1);
    expect(invoices.rows.map((invoice) => invoice.invoiceNo)).toEqual(['INV-ABC-123']);

    const transactions = getUnmatchedTransactionsPage(db, 1, 'desc', 'abc');
    expect(transactions.total).toBe(1);
    expect(transactions.rows.map((transaction) => transaction.txId)).toEqual(['TX-ABC-123']);

    const multipleInvoices = getUnpaidInvoicesPage(db, 1, 'invoiceDate', 'desc', false, 'abc, xyz');
    expect(multipleInvoices.total).toBe(2);
    expect(multipleInvoices.rows.map((invoice) => invoice.invoiceNo).sort()).toEqual(['INV-ABC-123', 'INV-XYZ-456']);

    const multipleTransactions = getUnmatchedTransactionsPage(db, 1, 'desc', 'abc, xyz');
    expect(multipleTransactions.total).toBe(2);
    expect(multipleTransactions.rows.map((transaction) => transaction.txId).sort()).toEqual(['TX-ABC-123', 'TX-XYZ-456']);
  });

  it('includes invoice and IBAN-matched partner details in manual-match candidates', () => {
    openTestDb();
    addPartner('K1', 'DE89370400440532013000');
    db.prepare(`UPDATE partners SET vat_id='DE123456789', city='Berlin' WHERE partner_no='K1'`).run();
    addInvoice('INV-DETAILS', 'K1', 10000);
    db.prepare(`UPDATE invoices SET doc_type='credit_note', description='Credit for returned goods', status='corrected'`).run();
    addTransaction('TX-DETAILS', 10000, { iban: 'DE89370400440532013000' });

    expect(getUnpaidInvoicesPage(db, 1, 'invoiceDate', 'desc').rows[0]).toMatchObject({
      docType: 'credit_note',
      description: 'Credit for returned goods',
      status: 'corrected',
    });
    expect(getUnmatchedTransactionsPage(db, 1, 'desc').rows[0]).toMatchObject({
      counterpartyType: 'customer',
      vatId: 'DE123456789',
      city: 'Berlin',
    });

    addPartner('K2', 'DE89370400440532013000');
    const ambiguousPartner = getUnmatchedTransactionsPage(db, 1, 'desc');
    expect(ambiguousPartner.rows).toHaveLength(1);
    expect(ambiguousPartner.rows[0]).toMatchObject({
      counterpartyType: null,
      vatId: null,
      city: null,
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

  it('logs newly created matches separately from an already-reconciled rerun', () => {
    openTestDb();
    addInvoice('INV-LOG', 'K1', 10000);
    addTransaction('TX-LOG', 10000, { reference: 'Payment INV-LOG' });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    runReconciliation(db);
    expect(info).toHaveBeenCalledWith('[reconcile] new matches created', expect.objectContaining({
      candidateTransactionCount: 1,
      candidateInvoiceCount: 1,
      newMatchPairs: 1,
      matchedByMethod: { reference: 1, iban: 0, heuristic: 0 },
      matchedPairsAfterRun: 1,
    }));

    info.mockClear();
    runReconciliation(db);
    expect(info).toHaveBeenCalledWith('[reconcile] skipped; records are already reconciled', expect.objectContaining({
      candidateTransactionCount: 0,
      candidateInvoiceCount: 0,
      newMatchPairs: 0,
      matchedPairsAfterRun: 1,
    }));
  });

  it('reports a referenced invoice number missing from the database instead of an IBAN ambiguity', () => {
    openTestDb();
    addPartner('K1', 'DE89370400440532013000');
    addInvoice('RE-2026-00001', 'K1', 4000);
    addInvoice('RE-2026-00002', 'K1', 6000);
    addTransaction('TX-1', 5000, {
      iban: 'DE89370400440532013000',
      reference: 'Payment RE-2026-99999',
    });

    runReconciliation(db);

    expect(db.prepare('SELECT reconcile_status, reconcile_reason FROM bank_transactions WHERE tx_id=?').get('TX-1')).toEqual({
      reconcile_status: 'error',
      reconcile_reason: 'Invoice number RE-2026-99999 in the bank reference was not found in the system.',
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM reconciliations').get()).toEqual({ count: 0 });
  });

  it('matches a punctuation variant of a stored invoice number by reference', () => {
    openTestDb();
    addPartner('K1');
    addInvoice('RE-2026-00001', 'K1', 4000);
    addTransaction('TX-1', 5000, { reference: 'Payment RE2026-00001' });

    runReconciliation(db);

    expect(db.prepare('SELECT invoice_no, method FROM reconciliations WHERE tx_id=?').get('TX-1')).toEqual({
      invoice_no: 'RE-2026-00001',
      method: 'reference',
    });
  });

  it('matches every referenced invoice when their combined amount equals the transaction', () => {
    openTestDb();
    addInvoice('INV-1', 'K1', 4000);
    addInvoice('INV-2', 'K1', 6000);
    addTransaction('TX-1', 10000, { reference: 'Payment INV-1 and INV-2' });

    const overview = runReconciliation(db);

    expect(overview.summary.matched).toBe(1);
    expect(db.prepare('SELECT invoice_no, method FROM reconciliations ORDER BY invoice_no').all()).toEqual([
      { invoice_no: 'INV-1', method: 'reference' },
      { invoice_no: 'INV-2', method: 'reference' },
    ]);
    expect(db.prepare('SELECT reconcile_status FROM invoices ORDER BY invoice_no').all()).toEqual([
      { reconcile_status: 'success' },
      { reconcile_status: 'success' },
    ]);
    expect(db.prepare('SELECT reconcile_status FROM bank_transactions WHERE tx_id=?').get('TX-1')).toEqual({
      reconcile_status: 'success',
    });
  });

  it('flags a referenced one-to-many set when the combined amount does not match', () => {
    openTestDb();
    addPartner('K1', 'DE89370400440532013000');
    addInvoice('INV-1', 'K1', 4000);
    addInvoice('INV-2', 'K1', 6000);
    addTransaction('TX-1', 4000, {
      iban: 'DE89370400440532013000',
      reference: 'Payment INV-1 and INV-2',
    });

    runReconciliation(db);

    expect(db.prepare('SELECT COUNT(*) AS count FROM reconciliations').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT reconcile_status, reconcile_reason FROM bank_transactions WHERE tx_id=?').get('TX-1')).toEqual({
      reconcile_status: 'error',
      reconcile_reason: 'The reference lists multiple invoices, but their combined amount or currency does not match the transaction.',
    });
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
    expect(db.prepare('SELECT method, explanation FROM reconciliations').get()).toEqual({
      method: 'heuristic',
      explanation: 'EUR amount matches and booking date is within 3 days of the invoice due date. Daily FX rate for 2026-01-06: 1 EUR = 1.1 USD.',
    });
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
    expect(getReconcileDashboard(db).summary).toMatchObject({
      matched: 1,
      matchedReconciliations: 2,
    });
    expect(getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc').total).toBe(2);

    const matchId = (db.prepare(
      `SELECT id FROM reconciliations WHERE tx_id='TX-5' AND invoice_no='INV-5'`,
    ).get() as { id: number }).id;
    const details = getMatchedReconciliationDetails(db, matchId);
    expect(details?.reason).toBe('Payment covers both invoice balances.');
    expect(details?.invoices.map((invoice) => invoice.invoiceNo)).toEqual(['INV-5', 'INV-6']);
    expect(details?.transactions.map((transaction) => transaction.txId)).toEqual(['TX-5']);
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

    const matchId = (db.prepare(
      `SELECT id FROM reconciliations WHERE tx_id='TX-8A' AND invoice_no='INV-8'`,
    ).get() as { id: number }).id;
    const details = getMatchedReconciliationDetails(db, matchId);
    expect(details?.invoices.map((invoice) => invoice.invoiceNo)).toEqual(['INV-8']);
    expect(details?.transactions.map((transaction) => transaction.txId)).toEqual(['TX-8A', 'TX-8B']);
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
