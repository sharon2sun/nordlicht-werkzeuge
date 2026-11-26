import type Database from 'better-sqlite3';
import { readCsv } from '../parsers/csv-de';
import { parseAccountRow } from '../parsers/chart-of-accounts';
import type { RowError } from '../types';
import type { HandlerOutput, UploadedFile } from './import';

/**
 * Imports a chart-of-accounts CSV. Rows are keyed by account number; changed rows
 * replace their stored values and provenance, while unchanged rows are left alone.
 */
export function importChartOfAccounts(db: Database.Database, file: UploadedFile, runId: number): HandlerOutput {
  const table = readCsv(file.buffer);
  const errors: RowError[] = [];
  const add = (row: number, field: string, message: string, rawValue: string | null) =>
    errors.push({ severity: 'rejected', file: file.fileName, row, field, message, rawValue });

  for (const p of table.problems) add(p.line, '(row)', p.message, null);

  const find = db.prepare('SELECT name, account_type AS accountType FROM accounts WHERE account_no = ?');
  const insert = db.prepare(
    `INSERT INTO accounts (account_no, name, account_type, import_run_id, source_file, source_row)
     VALUES (@accountNo, @name, @accountType, @runId, @sourceFile, @sourceRow)`,
  );
  const update = db.prepare(
    `UPDATE accounts SET name=@name, account_type=@accountType, import_run_id=@runId,
            source_file=@sourceFile, source_row=@sourceRow
     WHERE account_no=@accountNo`,
  );

  const firstSeen = new Map<string, number>();
  let inserted = 0;
  let updated = 0;

  for (const row of table.rows) {
    const result = parseAccountRow(row.cells);
    if (!result.record) {
      result.rejects.forEach((issue) => add(row.line, issue.field, issue.message, issue.rawValue));
      continue;
    }

    const record = result.record;
    const first = firstSeen.get(record.accountNo);
    if (first !== undefined) {
      add(
        row.line,
        'account',
        `Duplicate account number: it already appeared on line ${first} of this file. This row was not imported.`,
        record.accountNo,
      );
      continue;
    }
    firstSeen.set(record.accountNo, row.line);

    const params = { ...record, runId, sourceFile: file.fileName, sourceRow: row.line };
    const existing = find.get(record.accountNo) as { name: string; accountType: string | null } | undefined;
    if (!existing) {
      insert.run(params);
      inserted++;
    } else if (existing.name !== record.name || existing.accountType !== record.accountType) {
      update.run(params);
      updated++;
    }
  }

  errors.sort((a, b) => a.row - b.row);
  return { total: table.rows.length + table.problems.length, inserted, updated, errors };
}
