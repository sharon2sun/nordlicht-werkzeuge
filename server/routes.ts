import { Router } from 'express';
import multer from 'multer';
import type Database from 'better-sqlite3';
import { importFile } from './services/import';
import {
  confirmManualReconciliation,
  getMatchedReconciliations,
  getReconcileOverview,
  ReconcileRequestError,
  runReconciliation,
} from './services/reconcile';
import { IMPORT_STEPS } from './types';

const upload = multer({
  storage: multer.memoryStorage(), // files stay in memory: never written elsewhere, never sent out
  limits: { fileSize: 20 * 1024 * 1024, files: 12 },
  // defParamCharset: 'utf8',
});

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
                total_rows AS total, inserted_rows AS inserted, updated_rows AS updated,
                rejected_rows AS rejected, errors_json AS errorsJson, message, created_at AS createdAt
         FROM import_runs ORDER BY id DESC LIMIT 100`,
      )
      .all() as Array<Record<string, unknown> & { errorsJson: string }>;
    res.json({ runs: rows.map(({ errorsJson, ...r }) => ({ ...r, errors: JSON.parse(errorsJson) })) });
  });

  api.get('/reconcile', (_req, res) => res.json(getReconcileOverview(db)));
  api.get('/reconcile/matched', (_req, res) => res.json({ matches: getMatchedReconciliations(db) }));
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

  return api;
}