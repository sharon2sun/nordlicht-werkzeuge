import type Database from 'better-sqlite3';
import { readCsv } from '../parsers/csv-de';
import { parseFxRateRow } from '../parsers/fx-rates';
import type { RowError } from '../types';
import type { HandlerOutput, UploadedFile } from './import';

/**
 * Imports daily FX rates keyed by date and currency. Changed rates update their
 * source provenance; identical rates leave the original provenance untouched.
 */
export function importFxRates(db: Database.Database, file: UploadedFile, runId: number): HandlerOutput {
  const table = readCsv(file.buffer);
  const errors: RowError[] = [];
  const add = (row: number, field: string, message: string, rawValue: string | null) =>
    errors.push({ severity: 'rejected', file: file.fileName, row, field, message, rawValue });

  for (const p of table.problems) add(p.line, '(row)', p.message, null);

  const find = db.prepare('SELECT rate FROM fx_rates WHERE rate_date = ? AND currency = ?');
  const insert = db.prepare(
    `INSERT INTO fx_rates (rate_date, currency, rate, import_run_id, source_file, source_row)
     VALUES (@rateDate, @currency, @rate, @runId, @sourceFile, @sourceRow)`,
  );
  const update = db.prepare(
    `UPDATE fx_rates SET rate=@rate, import_run_id=@runId, source_file=@sourceFile, source_row=@sourceRow
     WHERE rate_date=@rateDate AND currency=@currency`,
  );

  const firstSeen = new Map<string, number>();
  let inserted = 0;
  let updated = 0;

  for (const row of table.rows) {
    const result = parseFxRateRow(row.cells);
    if (!result.record) {
      result.rejects.forEach((issue) => add(row.line, issue.field, issue.message, issue.rawValue));
      continue;
    }

    const record = result.record;
    const key = `${record.rateDate}\u0000${record.currency}`;
    const first = firstSeen.get(key);
    if (first !== undefined) {
      add(
        row.line,
        'date,currency',
        `Duplicate rate for ${record.currency} on ${record.rateDate}: it already appeared on line ${first} of this file. This row was not imported.`,
        `${record.rateDate},${record.currency}`,
      );
      continue;
    }
    firstSeen.set(key, row.line);

    const params = { ...record, runId, sourceFile: file.fileName, sourceRow: row.line };
    const existing = find.get(record.rateDate, record.currency) as { rate: number } | undefined;
    if (!existing) {
      insert.run(params);
      inserted++;
    } else if (existing.rate !== record.rate) {
      update.run(params);
      updated++;
    }
  }

  errors.sort((a, b) => a.row - b.row);
  return { total: table.rows.length + table.problems.length, inserted, updated, errors };
}
