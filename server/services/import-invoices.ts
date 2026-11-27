import type Database from 'better-sqlite3';
import { readCsv } from '../parsers/csv-de';
import { parseInvoiceRow, type InvoiceRecord } from '../parsers/invoices';
import type { RowError } from '../types';
import type { HandlerOutput, UploadedFile } from './import';

const DATA_COLUMNS: [string, keyof InvoiceRecord][] = [
  ['partner_no', 'partnerNo'], ['doc_type', 'docType'], ['invoice_date', 'invoiceDate'],
  ['due_date', 'dueDate'], ['currency', 'currency'], ['net_cents', 'netCents'],
  ['vat_rate', 'vatRate'], ['vat_cents', 'vatCents'], ['gross_cents', 'grossCents'],
  ['description', 'description'], ['status', 'status'],
];

export function importInvoices(db: Database.Database, file: UploadedFile, runId: number): HandlerOutput {
  const table = readCsv(file.buffer);
  const errors: RowError[] = [];
  const add = (severity: RowError['severity'], row: number, field: string, message: string, rawValue: string | null) =>
    errors.push({ severity, file: file.fileName, row, field, message, rawValue });

  for (const p of table.problems) add('rejected', p.line, '(row)', p.message, null);

  const find = db.prepare('SELECT * FROM invoices WHERE invoice_no = ?');
  const insert = db.prepare(
    `INSERT INTO invoices (invoice_no, partner_no, doc_type, invoice_date, due_date, currency,
                           net_cents, vat_rate, vat_cents, gross_cents, description, status,
                           revision, needs_review, review_reason, import_run_id, source_file, source_row)
     VALUES (@invoiceNo, @partnerNo, @docType, @invoiceDate, @dueDate, @currency,
             @netCents, @vatRate, @vatCents, @grossCents, @description, @status,
             1, 0, NULL, @runId, @sourceFile, @sourceRow)`,
  );
  const update = db.prepare(
    `UPDATE invoices SET partner_no=@partnerNo, doc_type=@docType, invoice_date=@invoiceDate,
            due_date=@dueDate, currency=@currency, net_cents=@netCents, vat_rate=@vatRate,
            vat_cents=@vatCents, gross_cents=@grossCents, description=@description, status=@status,
            revision=revision+1, needs_review=0, review_reason=NULL,
            reconcile_status='pending', reconcile_reason=NULL,
            import_run_id=@runId, source_file=@sourceFile, source_row=@sourceRow
     WHERE invoice_no=@invoiceNo`,
  );
  const linkedTransactions = db.prepare('SELECT tx_id FROM reconciliations WHERE invoice_no=?');
  const releaseTransaction = db.prepare(
    `UPDATE bank_transactions SET reconcile_status='pending', reconcile_reason=NULL WHERE tx_id=?`,
  );
  const deleteReconciliations = db.prepare('DELETE FROM reconciliations WHERE invoice_no=?');
  const flagForReview = db.prepare(
    `UPDATE invoices SET needs_review=1, review_reason=?
     WHERE invoice_no=?`,
  );

  const firstSeen = new Map<string, number>();
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const row of table.rows) {
    const result = parseInvoiceRow(row.cells);
    if (!result.record) {
      result.rejects.forEach((issue) => add('rejected', row.line, issue.field, issue.message, issue.rawValue));
      continue;
    }

    const record = result.record;
    const first = firstSeen.get(record.invoiceNo);
    if (first !== undefined) {
      add(
        'rejected',
        row.line,
        'invoice_no',
        `Duplicate invoice number: it already appeared on line ${first} of this file. This row was not imported.`,
        record.invoiceNo,
      );
      continue;
    }
    firstSeen.set(record.invoiceNo, row.line);

    const existing = find.get(record.invoiceNo) as Record<string, unknown> | undefined;
    if (!existing) {
      insert.run({ ...record, runId, sourceFile: file.fileName, sourceRow: row.line });
      inserted++;
      continue;
    }

    const existingStatus = String(existing.status);
    const incomingStatus = record.status;
    const existingDate = String(existing.invoice_date);

    if (existingStatus !== incomingStatus) {
      if (existingStatus === 'corrected' && incomingStatus === 'open') {
        skipped++;
        continue;
      }

      // Incoming corrected always supersedes a stored open record.
      if (incomingStatus === 'corrected') {
        for (const { tx_id } of linkedTransactions.all(record.invoiceNo) as Array<{ tx_id: string }>) {
          releaseTransaction.run(tx_id);
        }
        deleteReconciliations.run(record.invoiceNo);
        update.run({ ...record, runId, sourceFile: file.fileName, sourceRow: row.line });
        updated++;
      }
      continue;
    }

    if (record.invoiceDate !== existingDate) {
      if (record.invoiceDate < existingDate) {
        skipped++;
        continue;
      }

      const identical = DATA_COLUMNS.every(([column, field]) => existing[column] === record[field]);
      if (!identical) {
        for (const { tx_id } of linkedTransactions.all(record.invoiceNo) as Array<{ tx_id: string }>) {
          releaseTransaction.run(tx_id);
        }
        deleteReconciliations.run(record.invoiceNo);
        update.run({ ...record, runId, sourceFile: file.fileName, sourceRow: row.line });
        updated++;
      } else {
        skipped++;
      }
      continue;
    }

    const identical = DATA_COLUMNS.every(([column, field]) => existing[column] === record[field]);
    if (identical) {
      skipped++;
      continue;
    }

    const message = `Conflicting ${incomingStatus} invoices have the same invoice date. The stored version was kept for manual review.`;
    flagForReview.run(message, record.invoiceNo);
    add('needs_review', row.line, 'invoice_no', message, record.invoiceNo);
  }

  errors.sort((a, b) => a.row - b.row);
  return { total: table.rows.length + table.problems.length, inserted, updated, skipped, errors };
}
