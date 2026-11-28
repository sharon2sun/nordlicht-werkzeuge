import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { checkSignature } from '../parsers/signature';
import { stepOf, type FileKind, type ImportResult, type RowError } from '../types';
import { importChartOfAccounts } from './import-chart-of-accounts';
import { importBankTransactions } from './import-bank-transactions';
import { importFxRates } from './import-fx-rates';
import { importInvoices } from './import-invoices';
import { importPartners } from './import-partners';

export interface UploadedFile {
  fileName: string;
  buffer: Buffer;
}

export interface HandlerOutput {
  total: number;
  inserted: number;
  updated: number;
  skipped: number;
  errors: RowError[];
}
type Handler = (db: Database.Database, file: UploadedFile, runId: number) => HandlerOutput;

/** Filled in entity by entity as parsers land. A missing handler yields a clean "not implemented" result. */
const HANDLERS: Partial<Record<FileKind, Handler>> = {
  partners: importPartners,
  chart_of_accounts: importChartOfAccounts,
  fx_rates: importFxRates,
  invoices: importInvoices,
  bank_transactions: importBankTransactions,
};

export const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

/** Splits row errors into "rejected" and "needs review" counts. */
const tally = (errors: RowError[]) => ({
  rejected: errors.filter((e) => e.severity === 'rejected').length,
  flagged: errors.filter((e) => e.severity === 'needs_review').length,
});

type RunRecord = Omit<ImportResult, 'runId'>;

function recordRun(db: Database.Database, r: RunRecord): number {
  return Number(
    db
      .prepare(
        `INSERT INTO import_runs
           (file_name, file_sha256, kind, status, total_rows, inserted_rows, updated_rows,
            skipped_rows, rejected_rows, errors_json, message)
         VALUES (@fileName, @fileSha256, @kind, @status, @total, @inserted, @updated,
                 @skipped, @rejected, @errorsJson, @message)`,
      )
      .run({
        fileName: r.fileName, fileSha256: r.fileSha256, kind: r.kind, status: r.status,
        total: r.total, inserted: r.inserted, updated: r.updated, skipped: r.skipped, rejected: r.rejected,
        errorsJson: JSON.stringify(r.errors), message: r.message ?? null,
      }).lastInsertRowid,
  );
}

/**
 * Imports one file for the entity the user declared (the file name is never used).
 * Gate 0: the file's header / keys must fit the declared entity, otherwise the whole file is rejected.
 * Layer 1 idempotency: a byte-identical file already imported for this entity is skipped (SHA-256).
 * Layer 2 idempotency: handlers update existing natural keys for non-invoice entities;
 *                      invoice keys use DECISION-003 conflict rules.
 */
export function importFile(db: Database.Database, file: UploadedFile, kind: FileKind): ImportResult {
  const fileSha256 = sha256(file.buffer);
  const base = { fileName: file.fileName, fileSha256, kind, total: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, flagged: 0, errors: [] as RowError[] };
  const logResult = (result: ImportResult): ImportResult => {
    const log = result.status === 'failed' ? console.warn : console.info;
    log('[import] file finished', {
      fileName: result.fileName,
      kind: result.kind,
      runId: result.runId,
      status: result.status,
      total: result.total,
      inserted: result.inserted,
      updated: result.updated,
      skipped: result.skipped,
      rejected: result.rejected,
      flagged: result.flagged,
    });
    return result;
  };
  const finish = (r: RunRecord): ImportResult => logResult({ ...r, runId: recordRun(db, r) });

  console.info('[import] file started', {
    fileName: file.fileName,
    kind,
    sizeBytes: file.buffer.length,
  });

  const shapeErrors = checkSignature(kind, file.fileName, file.buffer);
  if (shapeErrors.length > 0) {
    console.warn('[import] file rejected by signature check', {
      fileName: file.fileName,
      kind,
      errorCount: shapeErrors.length,
    });
    return finish({
      ...base,
      status: 'failed',
      errors: shapeErrors,
      message: `Rejected: this file does not fit "${stepOf(kind).title}". Nothing was imported.`,
    });
  }

  const prior = db
  .prepare(`SELECT id, total_rows, skipped_rows, errors_json FROM import_runs
              WHERE file_sha256 = ? AND kind = ? AND status = 'imported' ORDER BY id LIMIT 1`)
  .get(fileSha256, kind) as { id: number; total_rows: number; skipped_rows: number | null; errors_json: string } | undefined;
  if (prior) {
    const priorErrors = JSON.parse(prior.errors_json) as RowError[];
    console.info('[import] duplicate file skipped', {
      fileName: file.fileName,
      kind,
      priorRunId: prior.id,
      total: prior.total_rows,
    });
    return finish({
      ...base,
      status: 'skipped_duplicate',
      total: prior.total_rows,
      skipped: prior.total_rows,
      ...tally(priorErrors),
      errors: priorErrors,
      message: `Identical file already imported in run #${prior.id}. Nothing changed.`,
    });
  }

  const handler = HANDLERS[kind];
  if (!handler) {
    console.warn('[import] no handler registered', { fileName: file.fileName, kind });
    return finish({ ...base, status: 'failed', message: `Parser for "${kind}" is not implemented yet.` });
  }

  // One transaction per file: the whole file lands (minus rejected rows) or nothing does.
  const run = db.transaction((): ImportResult => {
    const runId = recordRun(db, { ...base, status: 'imported' });
    const out = handler(db, file, runId);
    const result: ImportResult = { ...base, ...out, ...tally(out.errors), runId, status: 'imported' };
    db.prepare(
      `UPDATE import_runs SET total_rows=?, inserted_rows=?, updated_rows=?, skipped_rows=?, rejected_rows=?, errors_json=? WHERE id=?`,
    ).run(result.total, result.inserted, result.updated, result.skipped, result.rejected, JSON.stringify(result.errors), runId);
    return result;
  });

  try {
    return logResult(run());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[import] file processing failed', { fileName: file.fileName, kind, error: message });
    return finish({ ...base, status: 'failed', message });
  }
}