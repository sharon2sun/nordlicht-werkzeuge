import type Database from 'better-sqlite3';
import { decodeText } from '../parsers/csv-de';
import { parseBankTransactionRow, type BankTransactionRecord } from '../parsers/bank-transactions';
import { findJsonRecords } from '../parsers/json';
import type { RowError } from '../types';
import type { HandlerOutput, UploadedFile } from './import';

const DATA_COLUMNS: [string, keyof BankTransactionRecord][] = [
  ['booking_date', 'bookingDate'], ['value_date', 'valueDate'], ['amount_cents', 'amountCents'],
  ['currency', 'currency'], ['counterparty_name', 'counterpartyName'],
  ['counterparty_iban', 'counterpartyIban'], ['reference', 'reference'],
];

export function importBankTransactions(db: Database.Database, file: UploadedFile, runId: number): HandlerOutput {
  const json: unknown = JSON.parse(decodeText(file.buffer));
  const records = findJsonRecords(json);
  if (!records) throw new Error('No list of bank transaction records found.');

  const errors: RowError[] = [];
  const add = (
    severity: RowError['severity'],
    row: number,
    field: string,
    message: string,
    rawValue: string | null,
  ) => errors.push({ severity, file: file.fileName, row, field, message, rawValue });

  const find = db.prepare('SELECT * FROM bank_transactions WHERE tx_id = ?');
  const insert = db.prepare(
    `INSERT INTO bank_transactions
       (tx_id, booking_date, value_date, amount_cents, currency, amount_eur_cents, fx_rate,
        counterparty_name, counterparty_iban, reference, import_run_id, source_file, source_row)
     VALUES (@txId, @bookingDate, @valueDate, @amountCents, @currency, NULL, NULL,
             @counterpartyName, @counterpartyIban, @reference, @runId, @sourceFile, @sourceRow)`,
  );
  const update = db.prepare(
    `UPDATE bank_transactions SET booking_date=@bookingDate, value_date=@valueDate,
            amount_cents=@amountCents, currency=@currency, amount_eur_cents=NULL, fx_rate=NULL,
            counterparty_name=@counterpartyName, counterparty_iban=@counterpartyIban,
            reconcile_status='pending', reconcile_reason=NULL,
            reference=@reference, import_run_id=@runId, source_file=@sourceFile, source_row=@sourceRow
     WHERE tx_id=@txId`,
  );
  const linkedInvoices = db.prepare('SELECT invoice_no FROM reconciliations WHERE tx_id = ?');
  const releaseInvoice = db.prepare(
    `UPDATE invoices SET reconcile_status='pending', reconcile_reason=NULL WHERE invoice_no=?`,
  );
  const deleteReconciliations = db.prepare('DELETE FROM reconciliations WHERE tx_id = ?');

  const firstSeen = new Map<string, number>();
  let inserted = 0;
  let updated = 0;

  records.forEach((value, index) => {
    const rowNumber = index + 1;
    const result = parseBankTransactionRow(value);
    if (!result.record) {
      result.issues.forEach((issue) => add(issue.severity, rowNumber, issue.field, issue.message, issue.rawValue));
      return;
    }

    const record = result.record;
    const first = firstSeen.get(record.txId);
    if (first !== undefined) {
      add(
        'rejected',
        rowNumber,
        'id',
        `Duplicate transaction id: it already appeared in record ${first} of this file. This record was not imported.`,
        record.txId,
      );
      return;
    }
    firstSeen.set(record.txId, rowNumber);
    result.issues.forEach((issue) => add(issue.severity, rowNumber, issue.field, issue.message, issue.rawValue));

    const existing = find.get(record.txId) as Record<string, unknown> | undefined;
    const params = { ...record, runId, sourceFile: file.fileName, sourceRow: rowNumber };
    if (!existing) {
      insert.run(params);
      inserted++;
    } else if (DATA_COLUMNS.some(([column, field]) => existing[column] !== record[field])) {
      for (const { invoice_no } of linkedInvoices.all(record.txId) as Array<{ invoice_no: string }>) {
        releaseInvoice.run(invoice_no);
      }
      deleteReconciliations.run(record.txId);
      update.run(params);
      updated++;
    }
  });

  errors.sort((a, b) => a.row - b.row);
  return { total: records.length, inserted, updated, errors };
}
