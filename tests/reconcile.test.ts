import { afterEach, describe, expect, it, vi } from 'vitest';
import { openTestDb as openAsyncTestDb, type TestDatabase } from './async-db';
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
  let db: TestDatabase;
  afterEach(async () => {
    await db?.close();
    vi.restoreAllMocks();
  });

  const openTestDb = async () => {
    db = await openAsyncTestDb();
    await db.run(
      `INSERT INTO import_runs (file_name, file_sha256, status)
       VALUES ('seed', 'seed', 'imported')`,
    );
  };

  const addPartner = async (partnerNo: string, iban: string | null = null) =>
    await db.run(
      `INSERT INTO partners (partner_no, partner_type, name, iban, import_run_id, source_file, source_row)
       VALUES (?, 'customer', ?, ?, 1, 'partners.csv', 2)`,
      partnerNo, partnerNo, iban,
    );

  const addInvoice = async (
    invoiceNo: string,
    partnerNo: string,
    grossCents: number,
    options: { invoiceDate?: string; dueDate?: string | null; currency?: string } = {},
  ) =>
    await db.run(
      `INSERT INTO invoices (
         invoice_no, partner_no, doc_type, invoice_date, due_date, currency,
         net_cents, vat_cents, gross_cents, status, import_run_id, source_file, source_row
       ) VALUES (?, ?, 'invoice', ?, ?, ?, ?, 0, ?, 'open', 1, 'invoices.csv', 2)`,
      invoiceNo,
      partnerNo,
      options.invoiceDate ?? '2026-01-01',
      options.dueDate ?? null,
      options.currency ?? 'EUR',
      grossCents,
      grossCents,
    );

  const addTransaction = async (
    txId: string,
    amountCents: number,
    options: { bookingDate?: string; currency?: string; iban?: string | null; reference?: string | null } = {},
  ) =>
    await db.run(
      `INSERT INTO bank_transactions (
         tx_id, booking_date, amount_cents, currency, counterparty_iban, reference,
         import_run_id, source_file, source_row
       ) VALUES (?, ?, ?, ?, ?, ?, 1, 'bank.json', 1)`,
      txId,
      options.bookingDate ?? '2026-01-01',
      amountCents,
      options.currency ?? 'EUR',
      options.iban ?? null,
      options.reference ?? null,
    );

  it('reports row counts for all five data sources', async () => {
    await openTestDb();
    await addPartner('K1');
    await db.run(
      `INSERT INTO accounts (account_no, name, account_type, import_run_id, source_file, source_row)
       VALUES ('00120', 'Cash', 'asset', 1, 'accounts.csv', 2)`,
    );
    await db.run(
      `INSERT INTO fx_rates (rate_date, currency, rate, import_run_id, source_file, source_row)
       VALUES ('2026-01-02', 'USD', 1.0321, 1, 'rates.csv', 2)`,
    );
    await addInvoice('INV-1', 'K1', 10000);
    await addTransaction('TX-1', 10000);

    expect((await getReconcileDashboard(db)).summary).toMatchObject({
      partners: 1,
      accounts: 1,
      fxRates: 1,
      invoices: 1,
      bankTransactions: 1,
    });
  });

  it('searches matched reconciliations by partial invoice or transaction ID, including comma-separated terms', async () => {
    await openTestDb();
    await addInvoice('INV-ALPHA-123', 'K1', 10000);
    await addInvoice('INV-BETA-456', 'K1', 20000);
    await addTransaction('TX-FIRST-123', 10000);
    await addTransaction('TX-SECOND-456', 20000);
    const insertMatchSql = `INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
       VALUES (?, ?, 'manual', 'matched', 'test match')`;
    await db.run(insertMatchSql, 'TX-FIRST-123', 'INV-ALPHA-123');
    await db.run(insertMatchSql, 'TX-SECOND-456', 'INV-BETA-456');

    expect((await getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc', 'alpha')).rows.map((row) => row.invoiceNo))
      .toEqual(['INV-ALPHA-123']);
    expect((await getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc', 'tx-second')).rows.map((row) => row.txId))
      .toEqual(['TX-SECOND-456']);
    expect((await getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc', 'first, BETA')).rows.map((row) => row.id))
      .toHaveLength(2);
  });

  it('filters manual-match candidates by case-insensitive partial primary key', async () => {
    await openTestDb();
    await addInvoice('INV-ABC-123', 'K1', 10000);
    await addInvoice('INV-XYZ-456', 'K1', 10000);
    await addTransaction('TX-ABC-123', 10000);
    await addTransaction('TX-XYZ-456', 10000);

    const invoices = await getUnpaidInvoicesPage(db, 1, 'invoiceDate', 'desc', false, 'abc');
    expect(invoices.total).toBe(1);
    expect(invoices.rows.map((invoice) => invoice.invoiceNo)).toEqual(['INV-ABC-123']);

    const transactions = await getUnmatchedTransactionsPage(db, 1, 'desc', 'abc');
    expect(transactions.total).toBe(1);
    expect(transactions.rows.map((transaction) => transaction.txId)).toEqual(['TX-ABC-123']);

    const multipleInvoices = await getUnpaidInvoicesPage(db, 1, 'invoiceDate', 'desc', false, 'abc, xyz');
    expect(multipleInvoices.total).toBe(2);
    expect(multipleInvoices.rows.map((invoice) => invoice.invoiceNo).sort()).toEqual(['INV-ABC-123', 'INV-XYZ-456']);

    const multipleTransactions = await getUnmatchedTransactionsPage(db, 1, 'desc', 'abc, xyz');
    expect(multipleTransactions.total).toBe(2);
    expect(multipleTransactions.rows.map((transaction) => transaction.txId).sort()).toEqual(['TX-ABC-123', 'TX-XYZ-456']);
  });

  it('includes invoice and IBAN-matched partner details in manual-match candidates', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await db.run(`UPDATE partners SET vat_id='DE123456789', city='Berlin' WHERE partner_no='K1'`);
    await addInvoice('INV-DETAILS', 'K1', 10000);
    await db.run(`UPDATE invoices SET doc_type='credit_note', description='Credit for returned goods', status='corrected'`);
    await addTransaction('TX-DETAILS', 10000, { iban: 'DE89370400440532013000' });

    expect((await getUnpaidInvoicesPage(db, 1, 'invoiceDate', 'desc')).rows[0]).toMatchObject({
      docType: 'credit_note',
      description: 'Credit for returned goods',
      status: 'corrected',
    });
    expect((await getUnmatchedTransactionsPage(db, 1, 'desc')).rows[0]).toMatchObject({
      counterpartyType: 'customer',
      vatId: 'DE123456789',
      city: 'Berlin',
    });

    await addPartner('K2', 'DE89370400440532013000');
    const ambiguousPartner = await getUnmatchedTransactionsPage(db, 1, 'desc');
    expect(ambiguousPartner.rows).toHaveLength(1);
    expect(ambiguousPartner.rows[0]).toMatchObject({
      counterpartyType: null,
      vatId: null,
      city: null,
    });
  });

  it('matches an exact invoice reference and does not recreate successful matches', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await addInvoice('INV-2026-001', 'K1', 10000);
    await addTransaction('TX-1', 11000, { reference: 'Payment for INV-2026-001' });

    const firstRun = await runReconciliation(db);
    expect(firstRun.summary).toMatchObject({
      bankTransactions: 1,
      invoices: 1,
      matched: 1,
    });
    expect(await db.get('SELECT tx_id, invoice_no, method, status FROM reconciliations')).toEqual({
      tx_id: 'TX-1',
      invoice_no: 'INV-2026-001',
      method: 'reference',
      status: 'matched',
    });
    expect(await db.get('SELECT reconcile_status FROM invoices')).toEqual({ reconcile_status: 'matched' });
    expect(await db.get('SELECT reconcile_status FROM bank_transactions')).toEqual({ reconcile_status: 'matched' });
    await runReconciliation(db);
    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 1 });
  });

  it('logs newly created matches separately from an already-reconciled rerun', async () => {
    await openTestDb();
    await addInvoice('INV-LOG', 'K1', 10000);
    await addTransaction('TX-LOG', 10000, { reference: 'Payment INV-LOG' });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await runReconciliation(db);
    expect(info).toHaveBeenCalledWith('[reconcile] new matches created', expect.objectContaining({
      candidateTransactionCount: 1,
      candidateInvoiceCount: 1,
      newMatchPairs: 1,
      matchedByMethod: { reference: 1, iban: 0, heuristic: 0 },
      matchedPairsAfterRun: 1,
    }));

    info.mockClear();
    await runReconciliation(db);
    expect(info).toHaveBeenCalledWith('[reconcile] skipped; records are already reconciled', expect.objectContaining({
      candidateTransactionCount: 0,
      candidateInvoiceCount: 0,
      newMatchPairs: 0,
      matchedPairsAfterRun: 1,
    }));
  });

  it('reports a referenced invoice number missing from the database instead of an IBAN ambiguity', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await addInvoice('RE-2026-00001', 'K1', 4000);
    await addInvoice('RE-2026-00002', 'K1', 6000);
    await addTransaction('TX-1', 5000, {
      iban: 'DE89370400440532013000',
      reference: 'Payment RE-2026-99999',
    });
    await runReconciliation(db);

    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM bank_transactions WHERE tx_id=?', 'TX-1')).toEqual({
      reconcile_status: 'unmatched',
      reconcile_reason: 'Invoice number RE-2026-99999 in the bank reference was not found in the system.',
    });
    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
  });

  it('matches a punctuation variant of a stored invoice number by reference', async () => {
    await openTestDb();
    await addPartner('K1');
    await addInvoice('RE-2026-00001', 'K1', 4000);
    await addTransaction('TX-1', 5000, { reference: 'Payment RE2026-00001' });
    await runReconciliation(db);

    expect(await db.get('SELECT invoice_no, method FROM reconciliations WHERE tx_id=?', 'TX-1')).toEqual({
      invoice_no: 'RE-2026-00001',
      method: 'reference',
    });
  });

  it('matches a unique IBAN amount within 7 days without considering other invoices', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await addInvoice('INV-IBAN-1', 'K1', 10000, {
      invoiceDate: '2026-01-10',
      dueDate: '2026-01-12',
    });
    await addInvoice('INV-IBAN-2', 'K1', 20000, {
      invoiceDate: '2026-01-11',
      dueDate: '2026-01-13',
    });
    await addInvoice('INV-IBAN-OUT', 'K1', 10000, {
      invoiceDate: '2025-12-01',
      dueDate: '2025-12-01',
    });
    await addTransaction('TX-IBAN', 10000, {
      bookingDate: '2026-01-10',
      iban: 'DE89370400440532013000',
    });

    await runReconciliation(db);

    expect(await db.get('SELECT tx_id, invoice_no, method FROM reconciliations')).toEqual({
      tx_id: 'TX-IBAN',
      invoice_no: 'INV-IBAN-1',
      method: 'iban',
    });
  });

  it('does not use an IBAN amount match outside the 7-day invoice window', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await addInvoice('INV-IBAN-OLD', 'K1', 10000, {
      invoiceDate: '2025-12-01',
      dueDate: '2025-12-01',
    });
    await addTransaction('TX-IBAN-OLD', 10000, {
      bookingDate: '2026-01-10',
      iban: 'DE89370400440532013000',
    });

    await runReconciliation(db);

    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
  });

  it('matches a USD IBAN invoice within 7 days using the booking-date FX rate', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await addInvoice('INV-IBAN-USD', 'K1', 10000, {
      invoiceDate: '2026-01-05',
      dueDate: '2026-01-08',
      currency: 'EUR',
    });
    await addTransaction('TX-IBAN-USD', 11000, {
      bookingDate: '2026-01-06',
      currency: 'USD',
      iban: 'DE89370400440532013000',
    });
    await db.run(`INSERT INTO fx_rates (rate_date, currency, rate, import_run_id, source_file, source_row)
       VALUES ('2026-01-06', 'USD', 1.1, 1, 'rates.csv', 2)`);

    await runReconciliation(db);

    expect(await db.get('SELECT invoice_no, method FROM reconciliations')).toEqual({
      invoice_no: 'INV-IBAN-USD',
      method: 'iban',
    });
  });

  it('leaves USD IBAN candidates unmatched when no booking-date FX rate exists', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await addInvoice('INV-IBAN-NO-FX', 'K1', 10000, {
      invoiceDate: '2026-01-05',
      dueDate: '2026-01-08',
      currency: 'EUR',
    });
    await addTransaction('TX-IBAN-NO-FX', 11000, {
      bookingDate: '2026-01-06',
      currency: 'USD',
      iban: 'DE89370400440532013000',
    });

    await runReconciliation(db);

    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM bank_transactions WHERE tx_id=?', 'TX-IBAN-NO-FX')).toEqual({
      reconcile_status: 'unmatched',
      reconcile_reason: 'No USD/EUR rate is available for booking date 2026-01-06; IBAN amount matching could not be evaluated.',
    });
  });

  it('marks a USD/EUR reference match unmatched when no FX rate exists', async () => {
    await openTestDb();
    await addInvoice('INV-USD-1', 'K1', 10000, { currency: 'EUR' });
    await addTransaction('TX-USD-1', 11000, {
      currency: 'USD',
      reference: 'Payment INV-USD-1',
    });

    await runReconciliation(db);

    const reason = 'No USD/EUR FX rate is available for booking date 2026-01-01; invoice reference matching could not be evaluated.';
    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM bank_transactions WHERE tx_id=?', 'TX-USD-1')).toEqual({
      reconcile_status: 'unmatched',
      reconcile_reason: reason,
    });
    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM invoices WHERE invoice_no=?', 'INV-USD-1')).toEqual({
      reconcile_status: 'unmatched',
      reconcile_reason: reason,
    });
    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
  });

  it('marks every referenced currency-mismatched invoice and transaction unmatched when FX is missing', async () => {
    await openTestDb();
    await addInvoice('INV-USD-1', 'K1', 4000, { currency: 'EUR' });
    await addInvoice('INV-USD-2', 'K1', 6000, { currency: 'EUR' });
    await addTransaction('TX-USD-2', 11000, {
      currency: 'USD',
      reference: 'Payment INV-USD-1 and INV-USD-2',
    });

    await runReconciliation(db);

    const reason = 'No USD/EUR FX rate is available for booking date 2026-01-01; invoice reference matching could not be evaluated.';
    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM bank_transactions WHERE tx_id=?', 'TX-USD-2')).toEqual({
      reconcile_status: 'unmatched',
      reconcile_reason: reason,
    });
    expect(await db.all('SELECT reconcile_status, reconcile_reason FROM invoices ORDER BY invoice_no')).toEqual([
      { reconcile_status: 'unmatched', reconcile_reason: reason },
      { reconcile_status: 'unmatched', reconcile_reason: reason },
    ]);
    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
  });

  it('matches every referenced invoice when their combined amount equals the transaction', async () => {
    await openTestDb();
    await addInvoice('INV-1', 'K1', 4000);
    await addInvoice('INV-2', 'K1', 6000);
    await addTransaction('TX-1', 10000, { reference: 'Payment INV-1 and INV-2' });

    const overview = await runReconciliation(db);

    expect(overview.summary.matched).toBe(1);
    expect(await db.all('SELECT invoice_no, method FROM reconciliations ORDER BY invoice_no')).toEqual([
      { invoice_no: 'INV-1', method: 'reference' },
      { invoice_no: 'INV-2', method: 'reference' },
    ]);
    expect(await db.all('SELECT reconcile_status FROM invoices ORDER BY invoice_no')).toEqual([
      { reconcile_status: 'matched' },
      { reconcile_status: 'matched' },
    ]);
    expect(await db.get('SELECT reconcile_status FROM bank_transactions WHERE tx_id=?', 'TX-1')).toEqual({
      reconcile_status: 'matched',
    });
  });

  it('flags a referenced one-to-many set when the combined amount does not match', async () => {
    await openTestDb();
    await addPartner('K1', 'DE89370400440532013000');
    await addInvoice('INV-1', 'K1', 4000);
    await addInvoice('INV-2', 'K1', 6000);
    await addTransaction('TX-1', 4000, {
      iban: 'DE89370400440532013000',
      reference: 'Payment INV-1 and INV-2',
    });
    await runReconciliation(db);

    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM bank_transactions WHERE tx_id=?', 'TX-1')).toEqual({
      reconcile_status: 'unmatched',
      reconcile_reason: 'The reference lists multiple invoices, but their combined amount or currency does not match the transaction.',
    });
  });

  it('marks a converted EUR heuristic candidate as needing review', async () => {
    await openTestDb();
    await addPartner('K1');
    await addInvoice('INV-2', 'K1', 10000, { invoiceDate: '2026-01-03' });
    await addTransaction('TX-2', 11000, { bookingDate: '2026-01-06', currency: 'USD' });
    await db.run(`INSERT INTO fx_rates (rate_date, currency, rate, import_run_id, source_file, source_row)
       VALUES ('2026-01-06', 'USD', 1.1, 1, 'rates.csv', 2)`);

    const overview = await runReconciliation(db);
    expect(overview.summary.matched).toBe(0);
    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM bank_transactions')).toEqual({
      reconcile_status: 'heuristic',
      reconcile_reason: 'EUR amount matches and booking date is within 7 days of the invoice date. Daily FX rate for 2026-01-06: 1 EUR = 1.1 USD.',
    });
    expect(await db.get('SELECT reconcile_status, reconcile_reason FROM invoices')).toEqual({
      reconcile_status: 'heuristic',
      reconcile_reason: 'EUR amount matches and booking date is within 7 days of the invoice date. Daily FX rate for 2026-01-06: 1 EUR = 1.1 USD.',
    });
    expect(await db.get('SELECT amount_eur_cents, fx_rate FROM bank_transactions')).toEqual({
      amount_eur_cents: 10000,
      fx_rate: 1.1,
    });
  });

  it('marks one heuristic invoice for review and marks the remaining invoice unmatched', async () => {
    await openTestDb();
    await addPartner('K1');
    await addInvoice('INV-HEURISTIC-1', 'K1', 10000, { invoiceDate: '2026-01-03' });
    await addInvoice('INV-HEURISTIC-2', 'K1', 9000, { invoiceDate: '2026-01-05' });
    await addTransaction('TX-HEURISTIC', 10000, { bookingDate: '2026-01-06', currency: 'EUR' });

    await runReconciliation(db);

    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
    expect(await db.get('SELECT reconcile_status FROM bank_transactions')).toEqual({ reconcile_status: 'heuristic' });
    expect(await db.get('SELECT reconcile_status FROM invoices WHERE invoice_no=?', 'INV-HEURISTIC-1')).toEqual({
      reconcile_status: 'heuristic',
    });
    expect(await db.get('SELECT reconcile_status FROM invoices WHERE invoice_no=?', 'INV-HEURISTIC-2')).toEqual({
      reconcile_status: 'unmatched',
    });
  });

  it('marks ambiguous candidates as unmatched with reasons for manual review', async () => {
    await openTestDb();
    await addPartner('K1');
    await addPartner('K2');
    await addInvoice('INV-3', 'K1', 10000, { dueDate: '2026-01-01' });
    await addInvoice('INV-4', 'K2', 10000, { dueDate: '2026-01-02' });
    await addTransaction('TX-3', 10000, { bookingDate: '2026-01-02' });

    const overview = await runReconciliation(db);
    expect(overview.summary.matched).toBe(0);
    expect((await getUnmatchedTransactionsPage(db, 1, 'desc')).rows[0]).toMatchObject({
      txId: 'TX-3',
      reconcileStatus: 'unmatched',
      reconcileReason: 'More than one invoice has the same amount within the 7-day invoice-date window.',
    });
    expect(overview.summary.needsReview).toBe(3);
    expect((await getReconcileDashboard(db)).summary.needsReview).toBe(3);
  });

  it('manually matches one transaction to multiple invoices with the supplied explanation', async () => {
    await openTestDb();
    await addPartner('K1');
    await addInvoice('INV-5', 'K1', 4000);
    await addInvoice('INV-6', 'K1', 6000);
    await addTransaction('TX-5', 10000);

    const overview = await confirmManualReconciliation(db, {
      txIds: ['TX-5'],
      invoiceNos: ['INV-5', 'INV-6'],
      explanation: 'Payment covers both invoice balances.',
    });

    expect(await db.all('SELECT tx_id, invoice_no, method, status, explanation FROM reconciliations ORDER BY invoice_no')).toEqual([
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
    expect(await db.get('SELECT reconcile_status FROM bank_transactions WHERE tx_id=?', 'TX-5')).toEqual({
      reconcile_status: 'matched',
    });
    expect(await db.all('SELECT reconcile_status FROM invoices ORDER BY invoice_no')).toEqual([
      { reconcile_status: 'matched' },
      { reconcile_status: 'matched' },
    ]);
    expect((await getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc')).rows).toMatchObject([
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
    expect((await getReconcileDashboard(db)).summary).toMatchObject({
      matched: 1,
      matchedReconciliations: 2,
    });
    expect((await getMatchedReconciliationsPage(db, 1, 'matchedDate', 'desc')).total).toBe(2);

    const matchId = (await db.get(`SELECT id FROM reconciliations WHERE tx_id='TX-5' AND invoice_no='INV-5'`) as { id: number }).id;
    const details = await getMatchedReconciliationDetails(db, matchId);
    expect(details?.reason).toBe('Payment covers both invoice balances.');
    expect(details?.invoices.map((invoice) => invoice.invoiceNo)).toEqual(['INV-5', 'INV-6']);
    expect(details?.transactions.map((transaction) => transaction.txId)).toEqual(['TX-5']);
  });

  it('manually matches one invoice to multiple transactions', async () => {
    await openTestDb();
    await addPartner('K1');
    await addInvoice('INV-8', 'K1', 10000);
    await addTransaction('TX-8A', 4000);
    await addTransaction('TX-8B', 6000);

    const overview = await confirmManualReconciliation(db, {
      txIds: ['TX-8A', 'TX-8B'],
      invoiceNos: ['INV-8'],
      explanation: 'Both transfers together settle the invoice.',
    });

    expect(await db.all('SELECT tx_id, invoice_no, method, explanation FROM reconciliations ORDER BY tx_id')).toEqual([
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
    expect(await db.all('SELECT reconcile_status FROM bank_transactions ORDER BY tx_id')).toEqual([
      { reconcile_status: 'matched' },
      { reconcile_status: 'matched' },
    ]);
    expect(await db.get('SELECT reconcile_status FROM invoices WHERE invoice_no=?', 'INV-8')).toEqual({
      reconcile_status: 'matched',
    });

    const matchId = (await db.get(`SELECT id FROM reconciliations WHERE tx_id='TX-8A' AND invoice_no='INV-8'`) as { id: number }).id;
    const details = await getMatchedReconciliationDetails(db, matchId);
    expect(details?.invoices.map((invoice) => invoice.invoiceNo)).toEqual(['INV-8']);
    expect(details?.transactions.map((transaction) => transaction.txId)).toEqual(['TX-8A', 'TX-8B']);
    expect(overview.summary).toMatchObject({
      invoices: 1,
      matched: 2,
    });
  });

  it('requires a non-empty explanation and rejects already matched records', async () => {
    await openTestDb();
    await addPartner('K1');
    await addInvoice('INV-7', 'K1', 1000);
    await addTransaction('TX-7', 1000);

    await expect(confirmManualReconciliation(db, {
      txIds: ['TX-7'],
      invoiceNos: ['INV-7'],
      explanation: '  ',
    })).rejects.toBeInstanceOf(ReconcileRequestError);

    await confirmManualReconciliation(db, {
      txIds: ['TX-7'],
      invoiceNos: ['INV-7'],
      explanation: 'Confirmed manually.',
    });
    await expect(confirmManualReconciliation(db, {
      txIds: ['TX-7'],
      invoiceNos: ['INV-7'],
      explanation: 'Confirm again.',
    })).rejects.toBeInstanceOf(ReconcileRequestError);
  });

  it('rejects many-to-many manual selections', async () => {
    await openTestDb();
    await addPartner('K1');
    await addInvoice('INV-9A', 'K1', 1000);
    await addInvoice('INV-9B', 'K1', 2000);
    await addTransaction('TX-9A', 1000);
    await addTransaction('TX-9B', 2000);

    await expect(confirmManualReconciliation(db, {
      txIds: ['TX-9A', 'TX-9B'],
      invoiceNos: ['INV-9A', 'INV-9B'],
      explanation: 'Ambiguous many-to-many mapping.',
    })).rejects.toBeInstanceOf(ReconcileRequestError);
    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
  });

  it('paginates all reconciliation lists with database date ordering', async () => {
    await openTestDb();
    for (let index = 0; index <= 100; index++) {
      const date = new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10);
      const suffix = String(index).padStart(3, '0');
      const invoiceNo = `INV-${suffix}`;
      const txId = `TX-${suffix}`;
      await addInvoice(invoiceNo, 'K1', 1000, { invoiceDate: date, dueDate: date });
      await addTransaction(txId, 1000, { bookingDate: date });
      await db.run(`INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
         VALUES (?, ?, 'manual', 'matched', 'test match')`, txId, invoiceNo);
    }

    const transactions = await getUnmatchedTransactionsPage(db, 1, 'desc');
    expect(transactions).toMatchObject({ page: 1, pageSize: 100, total: 101 });
    expect(transactions.rows).toHaveLength(100);
    expect(transactions.rows[0].txId).toBe('TX-100');

    const invoices = await getUnpaidInvoicesPage(db, 2, 'invoiceDate', 'asc');
    expect(invoices).toMatchObject({ page: 2, pageSize: 100, total: 101 });
    expect(invoices.rows).toHaveLength(1);
    expect(invoices.rows[0].invoiceNo).toBe('INV-100');

    const matches = await getMatchedReconciliationsPage(db, 2, 'bookingDate', 'desc');
    expect(matches).toMatchObject({ page: 2, pageSize: 100, total: 101 });
    expect(matches.rows).toHaveLength(1);
    expect(matches.rows[0].txId).toBe('TX-000');
  });
});
