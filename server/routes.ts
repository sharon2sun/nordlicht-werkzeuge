import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import type Database from 'better-sqlite3';
import { importFile } from './services/import';
import { getDataPage } from './services/data-browser';
import { resolveInvoiceConflict } from './services/import-invoices';
import {
  confirmManualReconciliation,
  getMatchedReconciliationDetails,
  getMatchedReconciliationsPage,
  getReconcileDashboard,
  getUnmatchedTransactionsPage,
  getUnpaidInvoicesPage,
  ReconcileRequestError,
  runReconciliation,
} from './services/reconcile';
import { IMPORT_STEPS } from './types';

const upload = multer({
  storage: multer.memoryStorage(), // files stay in memory: never written elsewhere, never sent out
  limits: { fileSize: 20 * 1024 * 1024, files: 12 },
  // defParamCharset: 'utf8',
});

function parsePageQuery<const SortKeys extends readonly string[]>(
  req: Request,
  res: Response,
  allowedSorts: SortKeys,
  defaultSort: SortKeys[number],
): { page: number; sort: SortKeys[number]; order: 'asc' | 'desc' } | null {
  const rawPage = req.query.page;
  const page = rawPage === undefined
    ? 1
    : typeof rawPage === 'string' && /^\d+$/.test(rawPage)
      ? Number(rawPage)
      : NaN;
  if (!Number.isSafeInteger(page) || page < 1) {
    res.status(400).json({ error: 'Page must be a positive integer.' });
    return null;
  }

  const sort = req.query.sort === undefined ? defaultSort : req.query.sort;
  if (typeof sort !== 'string' || !allowedSorts.includes(sort)) {
    res.status(400).json({ error: `Sort must be one of: ${allowedSorts.join(', ')}.` });
    return null;
  }

  const order = req.query.order === undefined ? 'desc' : req.query.order;
  if (order !== 'asc' && order !== 'desc') {
    res.status(400).json({ error: 'Order must be "asc" or "desc".' });
    return null;
  }

  return { page, sort, order };
}

export function createRouter(db: Database.Database): Router {
  const api = Router();

  api.get('/health', (_req, res) => res.json({ ok: true }));

  // Upload for ONE declared entity ("kind"). File names are ignored; content is verified.
  api.post('/import', upload.array('files'), (req, res) => {
    const step = IMPORT_STEPS.find((s) => s.kind === req.body?.kind);
    if (!step) {
      return res.status(400).json({ error: `Unknown import step. Expected one of: ${IMPORT_STEPS.map((s) => s.kind).join(', ')}.` });
    }
    const files = ((req.files as Express.Multer.File[]) ?? []).map((f) => ({
      fileName: f.originalname,
      buffer: f.buffer,
    }));
    if (files.length === 0) return res.status(400).json({ error: 'No files received.' });
    if (!step.multiple && files.length > 1) {
      return res.status(400).json({ error: `Step ${step.step} (${step.title}) accepts one file at a time.` });
    }
    res.json({ results: files.map((f) => importFile(db, f, step.kind)) });
  });

  // Import history.
  api.get('/import-runs', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT id, file_name AS fileName, file_sha256 AS fileSha256, kind, status,
                total_rows AS total, inserted_rows AS inserted, updated_rows AS updated, skipped_rows AS skipped,
                rejected_rows AS rejected, errors_json AS errorsJson, message, created_at AS createdAt
         FROM import_runs ORDER BY id DESC LIMIT 100`,
      )
      .all() as Array<Record<string, unknown> & { errorsJson: string }>;
    res.json({ runs: rows.map(({ errorsJson, ...r }) => ({ ...r, errors: JSON.parse(errorsJson) })) });
  });

  api.get('/data/:kind', (req, res) => {
    const page = typeof req.query.page === 'string' && /^\d+$/.test(req.query.page)
      ? Number(req.query.page)
      : 1;
    const order = req.query.order;
    if (order !== undefined && order !== 'asc' && order !== 'desc') {
      return res.status(400).json({ error: 'Order must be "asc" or "desc".' });
    }
    const sort = typeof req.query.sort === 'string' ? req.query.sort : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    try {
      res.json(getDataPage(db, req.params.kind, page, sort, order === 'asc' ? 'asc' : 'desc', search));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not load data.';
      res.status(400).json({ error: message });
    }
  });

  api.get('/reconcile', (_req, res) => res.json(getReconcileDashboard(db)));
  api.get('/reconcile/unmatched', (req, res) => {
    const query = parsePageQuery(req, res, ['bookingDate'], 'bookingDate');
    if (!query) return;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    res.json(getUnmatchedTransactionsPage(db, query.page, query.order, search));
  });
  api.get('/reconcile/unpaid', (req, res) => {
    const query = parsePageQuery(req, res, ['invoiceDate', 'dueDate'], 'invoiceDate');
    if (!query) return;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const eligibleOnly = req.query.eligibleOnly === 'true';
    if (req.query.eligibleOnly !== undefined && req.query.eligibleOnly !== 'true' && req.query.eligibleOnly !== 'false') {
      return res.status(400).json({ error: 'eligibleOnly must be "true" or "false".' });
    }
    res.json(getUnpaidInvoicesPage(
      db,
      query.page,
      query.sort,
      query.order,
      eligibleOnly,
      search,
    ));
  });
  api.get('/reconcile/matched', (req, res) => {
    const query = parsePageQuery(req, res, ['bookingDate', 'invoiceDate', 'matchedDate'], 'matchedDate');
    if (!query) return;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    res.json(getMatchedReconciliationsPage(
      db,
      query.page,
      query.sort,
      query.order,
      search,
    ));
  });
  api.get('/reconcile/matched/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Match ID must be a positive integer.' });
    }
    const details = getMatchedReconciliationDetails(db, id);
    if (!details) return res.status(404).json({ error: 'Matched reconciliation not found.' });
    res.json(details);
  });
  api.post('/reconcile', (_req, res) => res.json(runReconciliation(db)));
  api.post('/reconcile/confirm', (req, res, next) => {
    try {
      res.json(confirmManualReconciliation(db, req.body));
    } catch (error) {
      if (error instanceof ReconcileRequestError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      return next(error);
    }
  });
  api.post('/invoices/:invoiceNo/conflict/resolve', (req, res) => {
    const choice = req.body?.choice;
    if (choice !== 'stored' && choice !== 'incoming') {
      return res.status(400).json({ error: 'Choice must be "stored" or "incoming".' });
    }
    try {
      res.json(resolveInvoiceConflict(db, req.params.invoiceNo, choice, req.body?.incoming));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not resolve invoice conflict.';
      res.status(404).json({ error: message });
    }
  });

  return api;
}