import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../server/scripts/migrate';
import { importFile } from '../server/services/import';

describe('partners import', () => {
  let db: Database.Database;
  afterEach(() => db?.close());

  const openTestDb = () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  };

  const importCsv = (fileName: string, csv: string) =>
    importFile(db, { fileName, buffer: Buffer.from(csv) }, 'partners');

  const header = 'partner_no,name,type,country,vat_id,iban,email,contact_person,city,created';

  it('stores valid partners, derives type from the key, and reports row issues', () => {
    openTestDb();
    const result = importCsv(
      'partners.csv',
      `${header}\n` +
        'K00001,Nordlicht GmbH,supplier,de,DE123456789,DE89370400440532013000,info@example.test,Anna,München,15.04.2026\n' +
        'not-a-key,Invalid Partner,customer,DE,,,,,,\n' +
        'K00002,,customer,DE,,,,,,\n',
    );

    expect(result.status).toBe('imported');
    expect(result.total).toBe(3);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.rejected).toBe(2);
    expect(result.flagged).toBe(1);
    expect(result.errors).toEqual([
      expect.objectContaining({ severity: 'needs_review', row: 2, field: 'type' }),
      expect.objectContaining({ severity: 'rejected', row: 3, field: 'partner_no' }),
      expect.objectContaining({ severity: 'rejected', row: 4, field: 'name' }),
    ]);

    expect(
      db.prepare(
        `SELECT partner_no, partner_type, type_raw, country, vat_id, iban, city, created_date
         FROM partners WHERE partner_no = ?`,
      ).get('K00001'),
    ).toEqual({
      partner_no: 'K00001',
      partner_type: 'customer',
      type_raw: 'supplier',
      country: 'DE',
      vat_id: 'DE123456789',
      iban: 'DE89370400440532013000',
      city: 'München',
      created_date: '2026-04-15',
    });
  });

  it('rejects duplicate keys in one file and updates existing primary keys', () => {
    openTestDb();
    const initial = `${header}\nK00001,Nordlicht,customer,DE,DE123456789,,,,Berlin,\n`;
    const first = importCsv('partners.csv', initial + 'K00001,Duplicate,customer,DE,DE123456789,,,,Berlin,\n');
    expect(first.inserted).toBe(1);
    expect(first.updated).toBe(0);
    expect(first.rejected).toBe(1);

    const unchanged = importCsv('partners-copy.csv', initial);
    expect(unchanged.status).toBe('imported');
    expect(unchanged.inserted).toBe(0);
    expect(unchanged.updated).toBe(1);
    expect(unchanged.skipped).toBe(0);
    expect(unchanged.errors).toHaveLength(0);

    const byteIdentical = importCsv('partners-copy.csv', initial);
    expect(byteIdentical.status).toBe('skipped_duplicate');
    expect(byteIdentical.inserted).toBe(0);
    expect(byteIdentical.updated).toBe(0);
    expect(byteIdentical.skipped).toBe(1);
    expect(byteIdentical.errors).toHaveLength(0);

    const existingWithDifferentData = importCsv(
      'partners-existing.csv',
      `${header}\nK00001,Nordlicht Werkzeuge,customer,DE,DE123456789,,,,Berlin,\n`,
    );
    expect(existingWithDifferentData.inserted).toBe(0);
    expect(existingWithDifferentData.updated).toBe(1);
    expect(existingWithDifferentData.skipped).toBe(0);
    expect(db.prepare('SELECT name, source_file FROM partners WHERE partner_no = ?').get('K00001')).toEqual({
      name: 'Nordlicht Werkzeuge',
      source_file: 'partners-existing.csv',
    });

    const mixed = importCsv(
      'partners-mixed.csv',
      `${header}\nK00001,Changed Name,customer,DE,DE123456789,,,,Berlin,\nK00002,New Partner,customer,DE,DE987654321,,,,Munich,\n`,
    );
    expect(mixed.inserted).toBe(1);
    expect(mixed.updated).toBe(1);
    expect(mixed.skipped).toBe(0);
    expect(db.prepare('SELECT partner_no, name FROM partners ORDER BY partner_no').all()).toEqual([
      { partner_no: 'K00001', name: 'Changed Name' },
      { partner_no: 'K00002', name: 'New Partner' },
    ]);
  });

  it('stores Windows-1252 partner names as correct Unicode text', () => {
    openTestDb();
    const csv =
      `${header}\n` +
      'K00003,Müller GmbH,customer,DE,DE123456789,,,,München,\n';
    const result = importFile(
      db,
      { fileName: 'partners-legacy.csv', buffer: Buffer.from(csv, 'latin1') },
      'partners',
    );

    expect(result.inserted).toBe(1);
    expect(db.prepare('SELECT name, city FROM partners WHERE partner_no = ?').get('K00003')).toEqual({
      name: 'Müller GmbH',
      city: 'München',
    });
  });
});
