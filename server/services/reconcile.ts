import type { DbClient } from '../database';
import { withTransaction } from '../database';
import type {
  PaginatedRows,
  ReconcileDashboard,
  ReconcileStatus,
  MatchedReconciliation,
  MatchedInvoiceDetails,
  MatchedReconciliationDetails,
  MatchedTransactionDetails,
  UnmatchedTransaction,
  UnpaidInvoice,
} from '../types';

interface InvoiceCandidate {
  invoice_no: string;
  partner_no: string;
  invoice_date: string;
  due_date: string | null;
  currency: string;
  gross_cents: number;
  partner_iban: string | null;
  source_file: string;
  source_row: number;
}

interface TransactionCandidate {
  tx_id: string;
  booking_date: string;
  amount_cents: number;
  currency: string;
  amount_eur_cents: number | null;
  fx_rate: number | null;
  counterparty_name: string | null;
  counterparty_iban: string | null;
  reference: string | null;
  source_file: string;
  source_row: number;
}

interface CandidateWithEur extends TransactionCandidate {
  eurCents: number | null;
  fxRateUsed: number | null;
}

const source = (file: string, row: number) => ({ file, row });

const PAGE_SIZE = 100;
type PageOrder = 'asc' | 'desc';

function pageBounds(total: number, requestedPage: number) {
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), pageCount);
  return { page, pageSize: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE };
}

async function rowCount(db: DbClient, sql: string, ...params: unknown[]): Promise<number> {
  const row = await db.get<{ count: number }>(sql, ...params);
  if (!row) throw new Error('Database did not return a row count.');
  return Number(row.count);
}

export async function getReconcileDashboard(db: DbClient): Promise<ReconcileDashboard> {
  const [
    partners,
    accounts,
    fxRates,
    bankTransactions,
    invoices,
    matched,
    matchedReconciliations,
    unmatchedTransactions,
    unpaidInvoices,
    invoiceConflicts,
    weakMatches,
  ] = await Promise.all([
    rowCount(db, 'SELECT COUNT(*) AS count FROM partners'),
    rowCount(db, 'SELECT COUNT(*) AS count FROM accounts'),
    rowCount(db, 'SELECT COUNT(*) AS count FROM fx_rates'),
    rowCount(db, 'SELECT COUNT(*) AS count FROM bank_transactions'),
    rowCount(db, 'SELECT COUNT(*) AS count FROM invoices'),
    rowCount(db, `SELECT COUNT(DISTINCT tx_id) AS count FROM reconciliations WHERE status='matched'`),
    rowCount(db, `SELECT COUNT(*) AS count FROM reconciliations WHERE status='matched'`),
    rowCount(
      db,
      `SELECT COUNT(*) AS count FROM bank_transactions WHERE reconcile_status IS NULL OR reconcile_status!='matched'`,
    ),
    rowCount(
      db,
      `SELECT COUNT(*) AS count FROM invoices WHERE reconcile_status IS NULL OR reconcile_status!='matched'`,
    ),
    rowCount(db, 'SELECT COUNT(*) AS count FROM invoices WHERE needs_review=TRUE'),
    rowCount(
      db,
      `SELECT
         (SELECT COUNT(*) FROM invoices WHERE reconcile_status='unmatched') +
         (SELECT COUNT(*) FROM bank_transactions WHERE reconcile_status='unmatched') +
         (SELECT COUNT(*) FROM invoices WHERE reconcile_status='heuristic') +
         (SELECT COUNT(*) FROM bank_transactions WHERE reconcile_status='heuristic') AS count`,
    ),
  ]);

  return {
    summary: {
      partners,
      accounts,
      fxRates,
      bankTransactions,
      invoices,
      matched,
      matchedReconciliations,
      unmatchedTransactions,
      unpaidInvoices,
      invoiceConflicts,
      weakMatches,
      needsReview: invoiceConflicts + weakMatches,
    },
  };
}

export async function getUnmatchedTransactionsPage(
  db: DbClient,
  requestedPage: number,
  order: PageOrder,
  search = '',
): Promise<PaginatedRows<UnmatchedTransaction>> {
  const searchTerms = search.split(',').map((term) => term.trim()).filter(Boolean);
  const searchFilter = searchTerms.length > 0
    ? ` AND (${searchTerms.map(() => 'instr(lower(tx.tx_id), lower(?)) > 0').join(' OR ')})`
    : '';
  const where = `(tx.reconcile_status IS NULL OR tx.reconcile_status!='matched')${searchFilter}`;
  const params = searchTerms;
  const total = await rowCount(db, `SELECT COUNT(*) AS count FROM bank_transactions tx WHERE ${where}`, ...params);
  const page = pageBounds(total, requestedPage);
  const direction = order === 'asc' ? 'ASC' : 'DESC';
  const rows = await db.all<Array<{
    txId: string;
    bookingDate: string;
    amountCents: number;
    currency: string;
    counterparty: string | null;
    iban: string | null;
    counterpartyType: 'customer' | 'supplier' | null;
    vatId: string | null;
    city: string | null;
    reference: string | null;
    sourceFile: string;
    sourceRow: number;
    reconcileStatus: ReconcileStatus | null;
    reconcileReason: string | null;
  }>>(
    `SELECT tx.tx_id AS txId, tx.booking_date AS bookingDate, tx.amount_cents AS amountCents,
            tx.currency, tx.counterparty_name AS counterparty, tx.counterparty_iban AS iban,
            partner.counterpartyType, partner.vatId, partner.city,
            tx.reference, tx.source_file AS sourceFile, tx.source_row AS sourceRow,
            tx.reconcile_status AS reconcileStatus, tx.reconcile_reason AS reconcileReason
     FROM bank_transactions tx
     LEFT JOIN (
       SELECT iban, MIN(partner_type) AS counterpartyType, MIN(vat_id) AS vatId, MIN(city) AS city
       FROM partners
       WHERE iban IS NOT NULL
       GROUP BY iban
       HAVING COUNT(*) = 1
     ) partner ON partner.iban = tx.counterparty_iban
     WHERE ${where}
     ORDER BY tx.booking_date ${direction}, tx.tx_id ${direction}
     LIMIT ? OFFSET ?`,
    ...params,
    PAGE_SIZE,
    page.offset,
  );

  return {
    rows: rows.map(({ sourceFile, sourceRow, ...row }) => ({ ...row, source: source(sourceFile, sourceRow) })),
    ...page,
    total,
  };
}

export async function getUnpaidInvoicesPage(
  db: DbClient,
  requestedPage: number,
  sortBy: 'invoiceDate' | 'dueDate',
  order: PageOrder,
  eligibleOnly = false,
  search = '',
): Promise<PaginatedRows<UnpaidInvoice>> {
  const searchTerms = search.split(',').map((term) => term.trim()).filter(Boolean);
  const conditions = [
    eligibleOnly
      ? `(reconcile_status IS NULL OR reconcile_status!='matched') AND needs_review=FALSE`
      : `(reconcile_status IS NULL OR reconcile_status!='matched')`,
  ];
  if (searchTerms.length > 0) {
    conditions.push(`(${searchTerms.map(() => 'instr(lower(invoice_no), lower(?)) > 0').join(' OR ')})`);
  }
  const where = conditions.join(' AND ');
  const params = searchTerms;
  const total = await rowCount(db, `SELECT COUNT(*) AS count FROM invoices WHERE ${where}`, ...params);
  const page = pageBounds(total, requestedPage);
  const direction = order === 'asc' ? 'ASC' : 'DESC';
  const dateColumn = sortBy === 'dueDate' ? 'due_date' : 'invoice_date';
  const rows = await db.all<Array<{
    invoiceNo: string;
    partnerNo: string;
    invoiceDate: string;
    dueDate: string | null;
    docType: 'invoice' | 'credit_note';
    description: string | null;
    amountCents: number;
    currency: string;
    status: 'open' | 'corrected';
    sourceFile: string;
    sourceRow: number;
    reconcileStatus: ReconcileStatus | null;
    reconcileReason: string | null;
    needsReview: 0 | 1;
    reviewReason: string | null;
  }>>(
    `SELECT invoice_no AS invoiceNo, partner_no AS partnerNo, invoice_date AS invoiceDate,
            due_date AS dueDate, doc_type AS docType, description,
            gross_cents AS amountCents, currency, status,
            source_file AS sourceFile, source_row AS sourceRow,
            reconcile_status AS reconcileStatus, reconcile_reason AS reconcileReason,
            needs_review = TRUE AS needsReview, review_reason AS reviewReason
     FROM invoices WHERE ${where}
     ORDER BY ${dateColumn} IS NULL, ${dateColumn} ${direction}, invoice_no ${direction}
     LIMIT ? OFFSET ?`,
    ...params,
    PAGE_SIZE,
    page.offset,
  );

  return {
    rows: rows.map(({ sourceFile, sourceRow, needsReview, ...row }) => ({
      ...row,
      needsReview: Boolean(needsReview),
      source: source(sourceFile, sourceRow),
    })),
    ...page,
    total,
  };
}

export async function getMatchedReconciliationsPage(
  db: DbClient,
  requestedPage: number,
  sortBy: 'bookingDate' | 'invoiceDate' | 'matchedDate',
  order: PageOrder,
  search = '',
): Promise<PaginatedRows<MatchedReconciliation>> {
  const searchTerms = search.split(',').map((term) => term.trim()).filter(Boolean);
  const searchFilter = searchTerms.length > 0
    ? ` AND (${searchTerms.map(() => '(instr(lower(r.invoice_no), lower(?)) > 0 OR instr(lower(r.tx_id), lower(?)) > 0)').join(' OR ')})`
    : '';
  const params = searchTerms.flatMap((term) => [term, term]);
  const total = await rowCount(
    db,
    `SELECT COUNT(*) AS count FROM reconciliations r
     WHERE r.status='matched'${searchFilter}`,
    ...params,
  );
  const page = pageBounds(total, requestedPage);
  const direction = order === 'asc' ? 'ASC' : 'DESC';
  const dateColumn = {
    bookingDate: 'tx.booking_date',
    invoiceDate: 'i.invoice_date',
    matchedDate: 'r.created_at',
  }[sortBy];
  const rows = await db.all<MatchedReconciliation[]>(
    `SELECT r.id, r.tx_id AS txId, tx.booking_date AS bookingDate,
            tx.amount_cents AS transactionAmountCents, tx.currency AS transactionCurrency,
            tx.counterparty_name AS counterparty, r.invoice_no AS invoiceNo,
            i.invoice_date AS invoiceDate, i.gross_cents AS invoiceAmountCents,
            i.currency AS invoiceCurrency, r.method, r.explanation, r.created_at AS createdAt
     FROM reconciliations r
     JOIN bank_transactions tx ON tx.tx_id=r.tx_id
     JOIN invoices i ON i.invoice_no=r.invoice_no
     WHERE r.status='matched'${searchFilter}
     ORDER BY ${dateColumn} ${direction}, r.id ${direction}
     LIMIT ? OFFSET ?`,
    ...params,
    PAGE_SIZE,
    page.offset,
  );

  return { rows, ...page, total };
}

export async function getMatchedReconciliationDetails(
  db: DbClient,
  reconciliationId: number,
): Promise<MatchedReconciliationDetails | null> {
  const selectedMatch = await db.get<{ txId: string; invoiceNo: string; explanation: string }>(
    `SELECT tx_id AS txId, invoice_no AS invoiceNo, explanation
     FROM reconciliations
     WHERE id=? AND status='matched'`,
    reconciliationId,
  );
  if (!selectedMatch) return null;

  const matches = await db.all<Array<{ txId: string; invoiceNo: string }>>(
    `SELECT tx_id AS txId, invoice_no AS invoiceNo
     FROM reconciliations
     WHERE status='matched' AND (tx_id=? OR invoice_no=?)`,
    selectedMatch.txId,
    selectedMatch.invoiceNo,
  );
  const txIds = [...new Set(matches.map((match) => match.txId))];
  const invoiceNos = [...new Set(matches.map((match) => match.invoiceNo))];
  const txPlaceholders = txIds.map(() => '?').join(', ');
  const invoicePlaceholders = invoiceNos.map(() => '?').join(', ');

  const invoices = await db.all<Array<Omit<MatchedInvoiceDetails, 'source'> & { sourceFile: string; sourceRow: number }>>(
    `SELECT invoice_no AS invoiceNo, partner_no AS partnerNo, invoice_date AS invoiceDate,
            due_date AS dueDate, gross_cents AS amountCents, currency, doc_type AS docType,
            status, description, source_file AS sourceFile, source_row AS sourceRow
     FROM invoices
     WHERE invoice_no IN (${invoicePlaceholders})
     ORDER BY invoice_no`,
    ...invoiceNos,
  );

  const transactions = await db.all<Array<Omit<MatchedTransactionDetails, 'source'> & { sourceFile: string; sourceRow: number }>>(
    `SELECT tx.tx_id AS txId, tx.booking_date AS bookingDate, tx.value_date AS valueDate,
            tx.amount_cents AS amountCents, tx.currency, tx.counterparty_name AS counterparty,
            partner.counterpartyType, partner.vatId, partner.city, tx.reference,
            tx.source_file AS sourceFile, tx.source_row AS sourceRow
     FROM bank_transactions tx
     LEFT JOIN (
       SELECT iban, MIN(partner_type) AS counterpartyType,
              MIN(vat_id) AS vatId, MIN(city) AS city
       FROM partners
       WHERE iban IS NOT NULL
       GROUP BY iban
       HAVING COUNT(*) = 1
     ) partner ON partner.iban = tx.counterparty_iban
     WHERE tx.tx_id IN (${txPlaceholders})
     ORDER BY tx.booking_date, tx.tx_id`,
    ...txIds,
  );

  return {
    reason: selectedMatch.explanation,
    invoices: invoices.map(({ sourceFile, sourceRow, ...invoice }) => ({
      ...invoice,
      source: source(sourceFile, sourceRow),
    })),
    transactions: transactions.map(({ sourceFile, sourceRow, ...transaction }) => ({
      ...transaction,
      source: source(sourceFile, sourceRow),
    })),
  };
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function referenceContainsInvoice(reference: string | null, invoiceNo: string): boolean {
  if (!reference) return false;
  return new RegExp(`(^|[^A-Za-z0-9])${escapeRegex(invoiceNo)}(?![A-Za-z0-9])`).test(reference);
}

function extractReferenceInvoiceNumbers(reference: string | null): string[] {
  if (!reference) return [];
  const pattern = /(^|[^A-Za-z0-9])([A-Z]{1,6}-?[A-Z0-9]+(?:-[A-Z0-9]+)+)(?![A-Za-z0-9])/gi;
  return [...new Set([...reference.matchAll(pattern)].map((match) => match[2]))];
}

function normalizeInvoiceNumber(invoiceNo: string): string {
  return invoiceNo.replace(/[^A-Z0-9]/gi, '').toUpperCase();
}

function daysBetween(left: string, right: string): number {
  const leftTime = Date.parse(`${left}T00:00:00Z`);
  const rightTime = Date.parse(`${right}T00:00:00Z`);
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) return Number.POSITIVE_INFINITY;
  return Math.abs(leftTime - rightTime) / 86_400_000;
}

function amountMatches(transaction: CandidateWithEur, invoice: InvoiceCandidate): boolean {
  if (transaction.currency === invoice.currency && transaction.amount_cents === invoice.gross_cents) return true;
  return invoice.currency === 'EUR' && transaction.eurCents !== null && transaction.eurCents === invoice.gross_cents;
}

function combinedAmountMatches(
  transaction: CandidateWithEur,
  invoices: InvoiceCandidate[],
): boolean {
  const currency = invoices[0].currency;
  if (!invoices.every((invoice) => invoice.currency === currency)) return false;
  const total = invoices.reduce((sum, invoice) => sum + invoice.gross_cents, 0);
  if (currency === 'EUR') return transaction.eurCents !== null && transaction.eurCents === total;
  return transaction.currency === currency && transaction.amount_cents === total;
}

async function resolveEurAmount(
  db: DbClient,
  transaction: TransactionCandidate,
): Promise<{ eurCents: number | null; fxRateUsed: number | null }> {
  if (transaction.currency === 'EUR') {
    return { eurCents: transaction.amount_cents, fxRateUsed: null };
  }
  if (transaction.currency !== 'USD') {
    return { eurCents: transaction.amount_eur_cents, fxRateUsed: null };
  }
  if (transaction.amount_eur_cents !== null) {
    return { eurCents: transaction.amount_eur_cents, fxRateUsed: transaction.fx_rate };
  }

  const rate = await db.get<{ rate: number }>(
    `SELECT rate FROM fx_rates WHERE rate_date=? AND currency='USD'`,
    transaction.booking_date,
  );
  if (!rate) return { eurCents: null, fxRateUsed: null };

  const eurCents = Math.round(transaction.amount_cents / rate.rate);
  await db.run(
    `UPDATE bank_transactions SET amount_eur_cents=?, fx_rate=? WHERE tx_id=?`,
    eurCents,
    rate.rate,
    transaction.tx_id,
  );
  return { eurCents, fxRateUsed: rate.rate };
}

async function resolveReferenceFx(
  db: DbClient,
  transaction: CandidateWithEur,
  invoice: InvoiceCandidate,
): Promise<{ invoiceEurCents: number | null; fxRateUsed: number | null }> {
  if (transaction.currency === invoice.currency) {
    return { invoiceEurCents: invoice.gross_cents, fxRateUsed: null };
  }
  if (transaction.currency === 'EUR' && invoice.currency === 'USD') {
    const rate = await db.get<{ rate: number }>(
      `SELECT rate FROM fx_rates WHERE rate_date=? AND currency='USD'`,
      transaction.booking_date,
    );
    if (!rate) return { invoiceEurCents: null, fxRateUsed: null };
    return {
      invoiceEurCents: Math.round(invoice.gross_cents / rate.rate),
      fxRateUsed: rate.rate,
    };
  }
  if (transaction.currency === 'USD' && invoice.currency === 'EUR') {
    return {
      invoiceEurCents: transaction.eurCents === null ? null : invoice.gross_cents,
      fxRateUsed: transaction.fxRateUsed,
    };
  }
  return { invoiceEurCents: null, fxRateUsed: null };
}

async function combinedReferenceAmountMatches(
  db: DbClient,
  transaction: CandidateWithEur,
  invoices: InvoiceCandidate[],
): Promise<boolean> {
  if (invoices.length === 0) return false;
  if (invoices.every((invoice) => invoice.currency === invoices[0].currency)) {
    return combinedAmountMatches(transaction, invoices);
  }

  let totalEurCents = 0;
  for (const invoice of invoices) {
    const resolved = await resolveReferenceFx(db, transaction, invoice);
    if (resolved.invoiceEurCents === null) return false;
    totalEurCents += resolved.invoiceEurCents;
  }
  return transaction.eurCents !== null && transaction.eurCents === totalEurCents;
}

function fxRateReason(transaction: CandidateWithEur, invoiceCurrency: string): string {
  if (transaction.currency !== 'USD' || invoiceCurrency !== 'EUR' || transaction.eurCents === null) return '';
  const rate = transaction.fxRateUsed === null
    ? 'rate not recorded'
    : `1 EUR = ${transaction.fxRateUsed} USD`;
  return `Daily FX rate for ${transaction.booking_date}: ${rate}.`;
}

export async function runReconciliation(db: DbClient): Promise<ReconcileDashboard> {
  console.info('[reconcile] run requested');
  const run = withTransaction(db, async () => {
    const invoices = await db.all<InvoiceCandidate[]>(
      `SELECT i.invoice_no, i.partner_no, i.invoice_date, i.due_date, i.currency,
              i.gross_cents, p.iban AS partner_iban,
              i.source_file, i.source_row
       FROM invoices i LEFT JOIN partners p ON p.partner_no=i.partner_no
       WHERE i.reconcile_status IS NULL AND i.needs_review=FALSE
         AND i.status IN ('open','corrected')
       ORDER BY i.invoice_date, i.invoice_no`,
    );
    const knownInvoiceNumbers = await db.all<Array<{ invoice_no: string }>>('SELECT invoice_no FROM invoices');
    const invoiceNumbersByNormalized = new Map<string, string[]>();
    for (const { invoice_no } of knownInvoiceNumbers) {
      const normalized = normalizeInvoiceNumber(invoice_no);
      invoiceNumbersByNormalized.set(normalized, [...(invoiceNumbersByNormalized.get(normalized) ?? []), invoice_no]);
    }
    const transactions = await db.all<TransactionCandidate[]>(
      `SELECT tx_id, booking_date, amount_cents, currency, amount_eur_cents, fx_rate,
              counterparty_name, counterparty_iban, reference, source_file, source_row
       FROM bank_transactions WHERE reconcile_status IS NULL
       ORDER BY booking_date, tx_id`,
    );

    const txCandidates: CandidateWithEur[] = [];
    for (const transaction of transactions) {
      txCandidates.push({ ...transaction, ...await resolveEurAmount(db, transaction) });
    }
    const availableInvoices = new Map(invoices.map((invoice) => [invoice.invoice_no, invoice]));
    const uniquePartnerIbans = await db.all<Array<{ iban: string; partner_no: string }>>(
      `SELECT iban, MIN(partner_no) AS partner_no
       FROM partners
       WHERE iban IS NOT NULL
       GROUP BY iban
       HAVING COUNT(*)=1`,
    );
    const uniquePartnerIbanSet = new Set(uniquePartnerIbans.map((partner) => partner.iban));
    const unassignedTransactions = new Map(txCandidates.map((transaction) => [transaction.tx_id, transaction]));
    const issues = new Map<string, string>();
    const blockedByReference = new Set<string>();
    const matchedByMethod = { reference: 0, iban: 0, heuristic: 0 };
    const confirm = async (
      transaction: CandidateWithEur,
      invoice: InvoiceCandidate,
      method: 'reference' | 'iban' | 'heuristic',
      explanation: string,
    ) => {
      await db.run(
        `INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
         VALUES (?, ?, ?, 'matched', ?)`,
        transaction.tx_id,
        invoice.invoice_no,
        method,
        explanation,
      );
      matchedByMethod[method] += 1;
      await db.run(
        `UPDATE invoices SET reconcile_status='matched', reconcile_reason=NULL WHERE invoice_no=?`,
        invoice.invoice_no,
      );
      await db.run(
        `UPDATE bank_transactions SET reconcile_status='matched', reconcile_reason=NULL WHERE tx_id=?`,
        transaction.tx_id,
      );
      unassignedTransactions.delete(transaction.tx_id);
      availableInvoices.delete(invoice.invoice_no);
      issues.delete(transaction.tx_id);
    };

    for (const transaction of txCandidates) {
      const referenceInvoiceNumbers = extractReferenceInvoiceNumbers(transaction.reference);
      const missingInvoiceNumbers = referenceInvoiceNumbers.filter(
        (invoiceNo) => !invoiceNumbersByNormalized.has(normalizeInvoiceNumber(invoiceNo)),
      );
      if (missingInvoiceNumbers.length > 0) {
        const reason = missingInvoiceNumbers.length === 1
          ? `Invoice number ${missingInvoiceNumbers[0]} in the bank reference was not found in the system.`
          : `Invoice numbers ${missingInvoiceNumbers.join(', ')} in the bank reference were not found in the system.`;
        issues.set(transaction.tx_id, reason);
        blockedByReference.add(transaction.tx_id);
        continue;
      }

      const candidates = [...availableInvoices.values()].filter((invoice) => {
        if (referenceContainsInvoice(transaction.reference, invoice.invoice_no)) return true;
        const normalizedInvoiceNo = normalizeInvoiceNumber(invoice.invoice_no);
        return referenceInvoiceNumbers.some((referenceInvoiceNo) => {
          const normalizedReferenceNo = normalizeInvoiceNumber(referenceInvoiceNo);
          const storedMatches = invoiceNumbersByNormalized.get(normalizedReferenceNo) ?? [];
          return normalizedReferenceNo === normalizedInvoiceNo
            && storedMatches.length === 1
            && storedMatches[0] === invoice.invoice_no;
        });
      });
      if (candidates.length === 1) {
        const invoice = candidates[0];
        if (transaction.currency !== invoice.currency) {
          const resolved = await resolveReferenceFx(db, transaction, invoice);
          if (resolved.invoiceEurCents === null) {
            const reason = `No USD/EUR FX rate is available for booking date ${transaction.booking_date}; invoice reference matching could not be evaluated.`;
            await db.run(
              `UPDATE bank_transactions SET reconcile_status='unmatched', reconcile_reason=? WHERE tx_id=?`,
              reason,
              transaction.tx_id,
            );
            await db.run(
              `UPDATE invoices SET reconcile_status='unmatched', reconcile_reason=? WHERE invoice_no=?`,
              reason,
              invoice.invoice_no,
            );
            unassignedTransactions.delete(transaction.tx_id);
            availableInvoices.delete(invoice.invoice_no);
            blockedByReference.add(transaction.tx_id);
            continue;
          }
        }
        await confirm(transaction, invoice, 'reference', `Invoice number ${invoice.invoice_no} appears in the bank reference.`);
      } else if (candidates.length > 1) {
        const missingFxInvoices: InvoiceCandidate[] = [];
        for (const invoice of candidates) {
          if (transaction.currency === invoice.currency) continue;
          const resolved = await resolveReferenceFx(db, transaction, invoice);
          if (resolved.invoiceEurCents === null) missingFxInvoices.push(invoice);
        }
        if (missingFxInvoices.length > 0) {
          const reason = `No USD/EUR FX rate is available for booking date ${transaction.booking_date}; invoice reference matching could not be evaluated.`;
          await db.run(
            `UPDATE bank_transactions SET reconcile_status='unmatched', reconcile_reason=? WHERE tx_id=?`,
            reason,
            transaction.tx_id,
          );
          for (const invoice of missingFxInvoices) {
            await db.run(
              `UPDATE invoices SET reconcile_status='unmatched', reconcile_reason=? WHERE invoice_no=?`,
              reason,
              invoice.invoice_no,
            );
            availableInvoices.delete(invoice.invoice_no);
          }
          unassignedTransactions.delete(transaction.tx_id);
          issues.set(transaction.tx_id, reason);
          blockedByReference.add(transaction.tx_id);
        } else if (await combinedReferenceAmountMatches(db, transaction, candidates)) {
          const fxReason = fxRateReason(transaction, candidates[0].currency);
          const explanation = `Invoice numbers ${candidates.map((invoice) => invoice.invoice_no).join(', ')} appear in the bank reference and their combined amount matches the transaction.${fxReason ? ` ${fxReason}` : ''}`;
          for (const invoice of candidates) {
            await confirm(transaction, invoice, 'reference', explanation);
          }
        } else {
          issues.set(transaction.tx_id, 'The reference lists multiple invoices, but their combined amount or currency does not match the transaction.');
          blockedByReference.add(transaction.tx_id);
        }
      }
    }

    for (const transaction of [...unassignedTransactions.values()]) {
      if (blockedByReference.has(transaction.tx_id)) continue;
      if (!transaction.counterparty_iban) continue;
      if (!uniquePartnerIbanSet.has(transaction.counterparty_iban)) continue;
      const partnerCandidates = [...availableInvoices.values()].filter(
        (invoice) => invoice.partner_iban === transaction.counterparty_iban,
      );
      const dateCandidates = partnerCandidates.filter(
        (invoice) => daysBetween(transaction.booking_date, invoice.invoice_date) <= 7,
      );
      if (transaction.currency === 'USD' && transaction.eurCents === null && dateCandidates.length > 0) {
        issues.set(
          transaction.tx_id,
          `No USD/EUR rate is available for booking date ${transaction.booking_date}; IBAN amount matching could not be evaluated.`,
        );
      }
      const exactAmount = dateCandidates.filter((invoice) => amountMatches(transaction, invoice));
      const selected = exactAmount.length === 1 ? exactAmount[0] : undefined;
      if (selected) {
        const amountIdentifiesInvoice = dateCandidates.length > 1;
        const fxReason = fxRateReason(transaction, selected.currency);
        await confirm(
          transaction,
          selected,
          'iban',
          `Counterparty IBAN matches partner ${selected.partner_no}; the invoice date is within 7 days of the booking date${amountIdentifiesInvoice ? ' and the amount identifies the invoice' : ' and the amount matches'}.${fxReason ? ` ${fxReason}` : ''}`,
        );
      } else if (dateCandidates.length > 1 && exactAmount.length > 1) {
        issues.set(transaction.tx_id, 'Several eligible invoices belong to the IBAN-matched partner.');
      } else if (dateCandidates.length > 1) {
        issues.set(transaction.tx_id, 'Several eligible invoices belong to the IBAN-matched partner, but no unique amount match was found within 7 days.');
      }
    }

    for (const transaction of [...unassignedTransactions.values()]) {
      if (blockedByReference.has(transaction.tx_id)) continue;
      const candidates = [...availableInvoices.values()].filter((invoice) => {
        return invoice.currency === 'EUR'
          && amountMatches(transaction, invoice)
          && daysBetween(transaction.booking_date, invoice.invoice_date) <= 7;
      });
      if (candidates.length === 1) {
        const invoice = candidates[0];
        const fxReason = fxRateReason(transaction, invoice.currency);
        const reason = `EUR amount matches and booking date is within 7 days of the invoice date.${fxReason ? ` ${fxReason}` : ''}`;
        await db.run(
          `UPDATE bank_transactions SET reconcile_status='heuristic', reconcile_reason=? WHERE tx_id=?`,
          reason,
          transaction.tx_id,
        );
        await db.run(
          `UPDATE invoices SET reconcile_status='heuristic', reconcile_reason=? WHERE invoice_no=?`,
          reason,
          invoice.invoice_no,
        );
        unassignedTransactions.delete(transaction.tx_id);
        availableInvoices.delete(invoice.invoice_no);
      } else if (candidates.length > 1) {
        issues.set(transaction.tx_id, 'More than one invoice has the same amount within the 7-day invoice-date window.');
      }
    }

    for (const transaction of unassignedTransactions.values()) {
      const reason = issues.get(transaction.tx_id)
        ?? (transaction.currency === 'USD' && transaction.eurCents === null
          ? `No USD/EUR rate is available for booking date ${transaction.booking_date}; amount/date matching could not be evaluated.`
          : 'No confident invoice match was found by reference, IBAN, or amount/date.');
      await db.run(
        `UPDATE bank_transactions SET reconcile_status='unmatched', reconcile_reason=? WHERE tx_id=?`,
        reason,
        transaction.tx_id,
      );
    }

    for (const invoice of availableInvoices.values()) {
      await db.run(
        `UPDATE invoices SET reconcile_status='unmatched', reconcile_reason=? WHERE invoice_no=?`,
        'No confident bank transaction match was found.',
        invoice.invoice_no,
      );
    }

    return {
      candidateTransactionCount: txCandidates.length,
      candidateInvoiceCount: invoices.length,
      matchedByMethod,
    };
  });
  try {
    const runResult = await run;
    const result = await getReconcileDashboard(db);
    const newMatchPairs = Object.values(runResult.matchedByMethod).reduce((total, count) => total + count, 0);
    const logDetails = {
      candidateTransactionCount: runResult.candidateTransactionCount,
      candidateInvoiceCount: runResult.candidateInvoiceCount,
      newMatchPairs,
      matchedByMethod: runResult.matchedByMethod,
      matchedPairsAfterRun: result.summary.matchedReconciliations,
      unmatchedTransactionsAfterRun: result.summary.unmatchedTransactions,
      unpaidInvoicesAfterRun: result.summary.unpaidInvoices,
    };
    if (newMatchPairs > 0) {
      console.info('[reconcile] new matches created', logDetails);
    } else if (
      runResult.candidateTransactionCount === 0
      && runResult.candidateInvoiceCount === 0
      && result.summary.matchedReconciliations > 0
    ) {
      console.info('[reconcile] skipped; records are already reconciled', logDetails);
    } else if (runResult.candidateTransactionCount === 0 && runResult.candidateInvoiceCount === 0) {
      console.info('[reconcile] nothing to reconcile', logDetails);
    } else {
      console.info('[reconcile] no new matches found', logDetails);
    }
    return result;
  } catch (error) {
    console.error('[reconcile] run failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export class ReconcileRequestError extends Error {
  constructor(message: string, readonly statusCode: number = 400) {
    super(message);
    this.name = 'ReconcileRequestError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function confirmManualReconciliationImpl(db: DbClient, input: unknown): Promise<ReconcileDashboard> {
  if (!isRecord(input)) throw new ReconcileRequestError('A confirmation payload is required.');

  const rawTxIds = input.txIds;
  const rawInvoiceNos = input.invoiceNos;
  const explanation = typeof input.explanation === 'string' ? input.explanation.trim() : '';
  if (!Array.isArray(rawTxIds) || rawTxIds.length === 0) {
    throw new ReconcileRequestError('Select at least one bank transaction.');
  }
  if (!Array.isArray(rawInvoiceNos) || rawInvoiceNos.length === 0) {
    throw new ReconcileRequestError('Select at least one invoice.');
  }
  if (!rawTxIds.every((txId) => typeof txId === 'string' && txId.trim())) {
    throw new ReconcileRequestError('Transaction IDs must be non-empty strings.');
  }
  if (!rawInvoiceNos.every((invoiceNo) => typeof invoiceNo === 'string' && invoiceNo.trim())) {
    throw new ReconcileRequestError('Invoice numbers must be non-empty strings.');
  }
  const txIds = rawTxIds.map((txId: string) => txId.trim());
  const invoiceNos = rawInvoiceNos.map((invoiceNo: string) => invoiceNo.trim());
  if (!((txIds.length === 1 && invoiceNos.length >= 1) || (invoiceNos.length === 1 && txIds.length >= 1))) {
    throw new ReconcileRequestError('Select one transaction with one or more invoices, or one invoice with one or more transactions.');
  }
  if (new Set(txIds).size !== txIds.length) {
    throw new ReconcileRequestError('A transaction can only be selected once.');
  }
  if (new Set(invoiceNos).size !== invoiceNos.length) {
    throw new ReconcileRequestError('An invoice can only be selected once.');
  }
  if (!explanation) throw new ReconcileRequestError('Enter an explanation for this manual match.');
  if (explanation.length > 2000) throw new ReconcileRequestError('The explanation must be 2000 characters or fewer.');

  await withTransaction(db, async () => {
    const transactionRows = await db.all<Array<{ tx_id: string }>>(
      `SELECT tx_id FROM bank_transactions
       WHERE tx_id IN (${txIds.map(() => '?').join(',')})
         AND (reconcile_status IS NULL OR reconcile_status!='matched')`,
      ...txIds,
    );
    if (transactionRows.length !== txIds.length) {
      throw new ReconcileRequestError('One or more selected transactions are missing or already matched.', 409);
    }

    const invoiceRows = await db.all<Array<{ invoice_no: string }>>(
      `SELECT invoice_no FROM invoices
       WHERE invoice_no IN (${invoiceNos.map(() => '?').join(',')})
         AND (reconcile_status IS NULL OR reconcile_status!='matched') AND needs_review=FALSE
         AND status IN ('open','corrected')`,
      ...invoiceNos,
    );
    if (invoiceRows.length !== invoiceNos.length) {
      throw new ReconcileRequestError('One or more selected invoices are missing, conflicted, or already matched.', 409);
    }

    const alreadyMatchedTx = await db.get<{ found: number }>(
      `SELECT 1 FROM reconciliations
       WHERE tx_id IN (${txIds.map(() => '?').join(',')}) AND status='matched' LIMIT 1`,
      ...txIds,
    );
    if (alreadyMatchedTx) {
      throw new ReconcileRequestError('A selected bank transaction already has a confirmed match.', 409);
    }
    const alreadyMatchedInvoice = await db.get<{ invoice_no: string }>(
      `SELECT invoice_no FROM reconciliations
       WHERE invoice_no IN (${invoiceNos.map(() => '?').join(',')})
         AND status='matched' LIMIT 1`,
      ...invoiceNos,
    );
    if (alreadyMatchedInvoice) {
      throw new ReconcileRequestError('A selected invoice already has a confirmed match.', 409);
    }

    for (const txId of txIds) {
      for (const invoiceNo of invoiceNos) {
        await db.run(
          `INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
           VALUES (?, ?, 'manual', 'matched', ?)`,
          txId,
          invoiceNo,
          explanation,
        );
      }
    }
    await db.run(
      `UPDATE bank_transactions SET reconcile_status='matched', reconcile_reason=NULL
       WHERE tx_id IN (${txIds.map(() => '?').join(',')})`,
      ...txIds,
    );
    await db.run(
      `UPDATE invoices SET reconcile_status='matched', reconcile_reason=NULL
       WHERE invoice_no IN (${invoiceNos.map(() => '?').join(',')})`,
      ...invoiceNos,
    );
  });

  return getReconcileDashboard(db);
}

export async function confirmManualReconciliation(db: DbClient, input: unknown): Promise<ReconcileDashboard> {
  const transactionCount = isRecord(input) && Array.isArray(input.txIds) ? input.txIds.length : null;
  const invoiceCount = isRecord(input) && Array.isArray(input.invoiceNos) ? input.invoiceNos.length : null;
  console.info('[reconcile] manual confirmation started', { transactionCount, invoiceCount });

  try {
    const result = await confirmManualReconciliationImpl(db, input);
    console.info('[reconcile] manual confirmation completed', {
      transactionsConfirmed: transactionCount,
      invoiceCount,
      reconciliationPairsCreated: transactionCount !== null && invoiceCount !== null
        ? transactionCount * invoiceCount
        : null,
      matchedTransactionsAfterConfirmation: result.summary.matched,
    });
    return result;
  } catch (error) {
    const log = error instanceof ReconcileRequestError ? console.warn : console.error;
    log('[reconcile] manual confirmation failed', {
      transactionCount,
      invoiceCount,
      statusCode: error instanceof ReconcileRequestError ? error.statusCode : undefined,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}