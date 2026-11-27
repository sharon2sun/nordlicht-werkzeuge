import type Database from 'better-sqlite3';
import { readCsv } from '../parsers/csv-de';
import { parsePartnerRow, type Issue } from '../parsers/partners';
import type { RowError } from '../types';
import type { HandlerOutput, UploadedFile } from './import';

/**
 * Imports partners.csv. Runs inside the engine's per-file transaction.
 *  - new partner_no            -> INSERT          (inserted)
 *  - known partner_no          -> SKIP            (regardless of incoming data)
 *  - unknown partner_no        -> INSERT
 * Rows that cannot be stored are returned as 'rejected'; stored rows with doubtful data as 'needs_review'.
 * Re-uploading a file therefore never overwrites existing records.
 */
export function importPartners(db: Database.Database, file: UploadedFile, runId: number): HandlerOutput {
  const table = readCsv(file.buffer);
  const errors: RowError[] = [];
  const add = (severity: RowError['severity'], row: number, i: Issue) =>
    errors.push({ severity, file: file.fileName, row, field: i.field, message: i.message, rawValue: i.rawValue });

  for (const p of table.problems) add('rejected', p.line, { field: '(row)', message: p.message, rawValue: null });

  const find = db.prepare('SELECT * FROM partners WHERE partner_no = ?');
  const insert = db.prepare(
    `INSERT INTO partners (partner_no, partner_type, type_raw, name, country, vat_id, vat_id_raw, vat_status,
                           iban, email, contact_person, city, created_date, import_run_id, source_file, source_row)
     VALUES (@partnerNo, @partnerType, @typeRaw, @name, @country, @vatId, @vatIdRaw, @vatStatus,
             @iban, @email, @contactPerson, @city, @createdDate, @runId, @sourceFile, @sourceRow)`,
  );
  const update = db.prepare(
    `UPDATE partners SET partner_type=@partnerType, type_raw=@typeRaw, name=@name, country=@country,
            vat_id=@vatId, vat_id_raw=@vatIdRaw, vat_status=@vatStatus, iban=@iban, email=@email,
            contact_person=@contactPerson, city=@city, created_date=@createdDate,
            import_run_id=@runId, source_file=@sourceFile, source_row=@sourceRow
     WHERE partner_no=@partnerNo`,
  );
  const firstSeen = new Map<string, number>(); // partner_no -> line of its first valid occurrence in this file
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const row of table.rows) {
    const res = parsePartnerRow(row.cells);
    if (!res.record) {
      res.rejects.forEach((i) => add('rejected', row.line, i));
      continue;
    }
    const rec = res.record;

    const first = firstSeen.get(rec.partnerNo);
    if (first !== undefined) {
      add('rejected', row.line, {
        field: 'partner_no',
        message: `Duplicate partner number: it already appeared on line ${first} of this file. This row was not imported.`,
        rawValue: rec.partnerNo,
      });
      continue;
    }
    firstSeen.set(rec.partnerNo, row.line);

    const params = { ...rec, runId, sourceFile: file.fileName, sourceRow: row.line };
    const existing = find.get(rec.partnerNo) as Record<string, unknown> | undefined;
    if (!existing) {
      insert.run(params);
      inserted++;
    } else {
      update.run(params);
      updated++;
    }
    res.reviews.forEach((i) => add('needs_review', row.line, i));
  }

  errors.sort((a, b) => a.row - b.row);
  return { total: table.rows.length + table.problems.length, inserted, updated, skipped, errors };
}