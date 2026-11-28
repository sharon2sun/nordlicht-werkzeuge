import type { DbClient } from '../database';
import { withTransaction } from '../database';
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

export async function importInvoices(db: DbClient, file: UploadedFile, runId: number): Promise<HandlerOutput> {
  const table = readCsv(file.buffer);
  const errors: RowError[] = [];
  const add = (severity: RowError['severity'], row: number, field: string, message: string, rawValue: string | null) =>
    errors.push({ severity, file: file.fileName, row, field, message, rawValue });

  for (const p of table.problems) add('rejected', p.line, '(row)', p.message, null);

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

    const existing = await db.get<Record<string, unknown>>('SELECT * FROM invoices WHERE invoice_no = ?', record.invoiceNo);
    if (!existing) {
      await db.run(
        `INSERT INTO invoices (invoice_no, partner_no, doc_type, invoice_date, due_date, currency,
                               net_cents, vat_rate, vat_cents, gross_cents, description, status,
                               revision, needs_review, review_reason, import_run_id, source_file, source_row)
         VALUES (@invoiceNo, @partnerNo, @docType, @invoiceDate, @dueDate, @currency,
                 @netCents, @vatRate, @vatCents, @grossCents, @description, @status,
                 1, 0, NULL, @runId, @sourceFile, @sourceRow)`,
        { ...record, runId, sourceFile: file.fileName, sourceRow: row.line },
      );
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
        await releaseInvoiceReconciliations(db, record.invoiceNo);
        await updateInvoice(db, record, runId, file.fileName, row.line);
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
        await releaseInvoiceReconciliations(db, record.invoiceNo);
        await updateInvoice(db, record, runId, file.fileName, row.line);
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
    await db.run(
      `UPDATE invoices SET needs_review=TRUE, review_reason=? WHERE invoice_no=?`,
      message,
      record.invoiceNo,
    );
    const conflict = {
      invoiceNo: record.invoiceNo,
      stored: {
        invoiceNo: String(existing.invoice_no),
        partnerNo: String(existing.partner_no),
        docType: existing.doc_type as 'invoice' | 'credit_note',
        invoiceDate: String(existing.invoice_date),
        dueDate: existing.due_date === null ? null : String(existing.due_date),
        currency: String(existing.currency),
        netCents: Number(existing.net_cents),
        vatRate: existing.vat_rate === null ? null : Number(existing.vat_rate),
        vatCents: Number(existing.vat_cents),
        grossCents: Number(existing.gross_cents),
        description: existing.description === null ? null : String(existing.description),
        status: existing.status as 'open' | 'corrected',
      },
      incoming: { ...record, runId, sourceFile: file.fileName, sourceRow: row.line },
    };
    errors.push({
      severity: 'needs_review',
      file: file.fileName,
      row: row.line,
      field: 'invoice_no',
      message,
      rawValue: record.invoiceNo,
      invoiceConflict: conflict,
    });
  }

  errors.sort((a, b) => a.row - b.row);
  return { total: table.rows.length + table.problems.length, inserted, updated, skipped, errors };
}

async function updateInvoice(
  db: DbClient,
  record: InvoiceRecord,
  runId: number,
  sourceFile: string,
  sourceRow: number,
): Promise<void> {
  await db.run(
    `UPDATE invoices SET partner_no=@partnerNo, doc_type=@docType, invoice_date=@invoiceDate,
            due_date=@dueDate, currency=@currency, net_cents=@netCents, vat_rate=@vatRate,
            vat_cents=@vatCents, gross_cents=@grossCents, description=@description, status=@status,
            revision=revision+1, needs_review=FALSE, review_reason=NULL,
            reconcile_status='pending', reconcile_reason=NULL,
            import_run_id=@runId, source_file=@sourceFile, source_row=@sourceRow
     WHERE invoice_no=@invoiceNo`,
    { ...record, runId, sourceFile, sourceRow },
  );
}

async function releaseInvoiceReconciliations(db: DbClient, invoiceNo: string): Promise<void> {
  const linkedTransactions = await db.all<Array<{ tx_id: string }>>(
    'SELECT tx_id FROM reconciliations WHERE invoice_no=?',
    invoiceNo,
  );
  for (const { tx_id } of linkedTransactions) {
    await db.run(
      `UPDATE bank_transactions SET reconcile_status='pending', reconcile_reason=NULL WHERE tx_id=?`,
      tx_id,
    );
  }
  await db.run('DELETE FROM reconciliations WHERE invoice_no=?', invoiceNo);
}

export async function resolveInvoiceConflict(
  db: DbClient,
  invoiceNo: string,
  choice: 'stored' | 'incoming',
  incoming?: InvoiceRecord & { runId?: number; sourceFile?: string; sourceRow?: number },
): Promise<{ invoiceNo: string; choice: 'stored' | 'incoming' }> {
  return withTransaction(db, async () => {
    const existing = await db.get<{
      needs_review: 0 | 1;
      import_run_id: number;
      source_file: string;
      source_row: number;
    }>(
      `SELECT needs_review, import_run_id, source_file, source_row FROM invoices WHERE invoice_no=?`,
      invoiceNo,
    );
    if (!existing || !Boolean(existing.needs_review)) {
      throw new Error('Invoice conflict was not found or has already been resolved.');
    }

    if (choice === 'stored') {
      await db.run(
        `UPDATE invoices SET needs_review=FALSE, review_reason=NULL
         WHERE invoice_no=?`,
        invoiceNo,
      );
    } else {
      if (!incoming || incoming.invoiceNo !== invoiceNo) {
        throw new Error('The incoming invoice version is required for this resolution.');
      }
      const candidate = {
        ...incoming,
        runId: incoming.runId ?? existing.import_run_id,
        sourceFile: incoming.sourceFile ?? existing.source_file,
        sourceRow: incoming.sourceRow ?? existing.source_row,
      };
      await releaseInvoiceReconciliations(db, invoiceNo);
      await db.run(
        `UPDATE invoices SET partner_no=@partnerNo, doc_type=@docType, invoice_date=@invoiceDate,
                due_date=@dueDate, currency=@currency, net_cents=@netCents, vat_rate=@vatRate,
                vat_cents=@vatCents, gross_cents=@grossCents, description=@description, status=@status,
                revision=revision+1, needs_review=FALSE, review_reason=NULL,
                reconcile_status='pending', reconcile_reason=NULL,
                import_run_id=@runId, source_file=@sourceFile, source_row=@sourceRow
         WHERE invoice_no=@invoiceNo`,
        candidate,
      );
    }

    return { invoiceNo, choice };
  });
}
