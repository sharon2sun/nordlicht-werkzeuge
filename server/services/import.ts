import { createHash } from 'node:crypto';
import type { DbClient } from '../database';
import { withTransaction } from '../database';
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
type Handler = (db: DbClient, file: UploadedFile, runId: number) => Promise<HandlerOutput>;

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

async function recordRun(db: DbClient, r: RunRecord): Promise<number> {
  const result = await db.run(
    `INSERT INTO import_runs
       (file_name, file_sha256, kind, status, total_rows, inserted_rows, updated_rows,
        skipped_rows, rejected_rows, errors_json, message)
     VALUES (@fileName, @fileSha256, @kind, @status, @total, @inserted, @updated,
             @skipped, @rejected, @errorsJson, @message)`,
    {
      fileName: r.fileName, fileSha256: r.fileSha256, kind: r.kind, status: r.status,
      total: r.total, inserted: r.inserted, updated: r.updated, skipped: r.skipped, rejected: r.rejected,
      errorsJson: JSON.stringify(r.errors), message: r.message ?? null,
    },
  );
  if (result.lastID === undefined) throw new Error('Database did not return the import run ID.');
  return result.lastID;
}

/**
 * Imports one file for the entity the user declared (the file name is never used).
 * Gate 0: the file's header / keys must fit the declared entity, otherwise the whole file is rejected.
 * Layer 1 idempotency: a byte-identical file already imported for this entity is skipped (SHA-256).
 * Layer 2 idempotency: handlers update existing natural keys for non-invoice entities;
 *                      invoice keys use DECISION-003 conflict rules.
 */
export async function importFile(db: DbClient, file: UploadedFile, kind: FileKind): Promise<ImportResult> {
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
  const finish = async (r: RunRecord): Promise<ImportResult> => logResult({ ...r, runId: await recordRun(db, r) });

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

  const prior = await db.get<{ id: number; total_rows: number; skipped_rows: number | null; errors_json: string }>(
    `SELECT id, total_rows, skipped_rows, errors_json FROM import_runs
     WHERE file_sha256 = ? AND kind = ? AND status = 'imported' ORDER BY id LIMIT 1`,
    fileSha256,
    kind,
  );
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
  const run = withTransaction(db, async (): Promise<ImportResult> => {
    const runId = await recordRun(db, { ...base, status: 'imported' });
    const out = await handler(db, file, runId);
    const result: ImportResult = { ...base, ...out, ...tally(out.errors), runId, status: 'imported' };
    await db.run(
      `UPDATE import_runs SET total_rows=?, inserted_rows=?, updated_rows=?, skipped_rows=?, rejected_rows=?, errors_json=? WHERE id=?`,
      result.total,
      result.inserted,
      result.updated,
      result.skipped,
      result.rejected,
      JSON.stringify(result.errors),
      runId,
    );
    return result;
  });

  try {
    return logResult(await run);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[import] file processing failed', { fileName: file.fileName, kind, error: message });
    return finish({ ...base, status: 'failed', message });
  }
}