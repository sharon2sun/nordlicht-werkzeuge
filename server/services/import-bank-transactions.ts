import type { DbClient } from '../database';
import { decodeText } from '../parsers/csv-de';
import { parseBankTransactionRow } from '../parsers/bank-transactions';
import { findJsonRecords } from '../parsers/json';
import type { RowError } from '../types';
import type { HandlerOutput, UploadedFile } from './import';

export async function importBankTransactions(db: DbClient, file: UploadedFile, runId: number): Promise<HandlerOutput> {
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

  const firstSeen = new Map<string, number>();
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const [index, value] of records.entries()) {
    const rowNumber = index + 1;
    const result = parseBankTransactionRow(value);
    if (!result.record) {
      result.issues.forEach((issue) => add(issue.severity, rowNumber, issue.field, issue.message, issue.rawValue));
      continue;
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
      continue;
    }
    firstSeen.set(record.txId, rowNumber);

    const existing = await db.get<Record<string, unknown>>('SELECT * FROM bank_transactions WHERE tx_id = ?', record.txId);
    const params = { ...record, runId, sourceFile: file.fileName, sourceRow: rowNumber };
    if (!existing) {
      await db.run(
        `INSERT INTO bank_transactions
           (tx_id, booking_date, value_date, amount_cents, currency, amount_eur_cents, fx_rate,
            counterparty_name, counterparty_iban, reference, import_run_id, source_file, source_row)
         VALUES (@txId, @bookingDate, @valueDate, @amountCents, @currency, NULL, NULL,
                 @counterpartyName, @counterpartyIban, @reference, @runId, @sourceFile, @sourceRow)`,
        params,
      );
      inserted++;
    } else {
      const linkedInvoices = await db.all<Array<{ invoice_no: string }>>(
        'SELECT invoice_no FROM reconciliations WHERE tx_id = ?',
        record.txId,
      );
      for (const { invoice_no } of linkedInvoices) {
        await db.run(
          `UPDATE invoices SET reconcile_status='pending', reconcile_reason=NULL WHERE invoice_no=?`,
          invoice_no,
        );
      }
      await db.run('DELETE FROM reconciliations WHERE tx_id = ?', record.txId);
      await db.run(
        `UPDATE bank_transactions SET booking_date=@bookingDate, value_date=@valueDate,
                amount_cents=@amountCents, currency=@currency, amount_eur_cents=NULL, fx_rate=NULL,
                counterparty_name=@counterpartyName, counterparty_iban=@counterpartyIban,
                reconcile_status='pending', reconcile_reason=NULL,
                reference=@reference, import_run_id=@runId, source_file=@sourceFile, source_row=@sourceRow
         WHERE tx_id=@txId`,
        params,
      );
      updated++;
    }
    result.issues.forEach((issue) => add(issue.severity, rowNumber, issue.field, issue.message, issue.rawValue));
  }

  errors.sort((a, b) => a.row - b.row);
  return { total: records.length, inserted, updated, skipped, errors };
}
