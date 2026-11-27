import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAccountRow } from '../server/parsers/chart-of-accounts';
import { runMigrations } from '../server/scripts/migrate';
import { importFile } from '../server/services/import';

describe('parseAccountRow', () => {
  it('preserves account numbers as text and treats type as optional', () => {
    expect(parseAccountRow({ account: ' 00120 ', name: '  Kasse  ', type: '' })).toEqual({
      record: { accountNo: '00120', name: 'Kasse', accountType: null },
      rejects: [],
    });
  });

  it('rejects rows without an account number or name', () => {
    expect(parseAccountRow({ account: '', name: '', type: 'asset' })).toEqual({
      record: null,
      rejects: [
        { field: 'account', message: 'Account number is empty.', rawValue: null },
        { field: 'name', message: 'Account name is empty.', rawValue: null },
      ],
    });
  });
});

describe('chart-of-accounts import', () => {
  let db: Database.Database;
  afterEach(() => db?.close());

  const openTestDb = () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  };

  it('imports rows, rejects duplicate keys, and updates existing account numbers', () => {
    openTestDb();
    const importCsv = (fileName: string, csv: string) =>
      importFile(db, { fileName, buffer: Buffer.from(csv) }, 'chart_of_accounts');

    const accountsCsv = 'account,name,type\n00120,Cash,asset\n00120,Duplicate,asset\n,Missing account,asset\n';
    const first = importCsv('accounts.csv', accountsCsv);
    expect(first.status).toBe('imported');
    expect(first.total).toBe(3);
    expect(first.inserted).toBe(1);
    expect(first.updated).toBe(0);
    expect(first.rejected).toBe(2);
    expect(db.prepare('SELECT account_no, name FROM accounts').all()).toEqual([{ account_no: '00120', name: 'Cash' }]);

    const unchanged = importCsv('accounts-copy.csv', 'account,name,type\n00120,Cash,asset\n');
    expect(unchanged.inserted).toBe(0);
    expect(unchanged.updated).toBe(1);
    expect(unchanged.skipped).toBe(0);

    const byteIdentical = importCsv('accounts-renamed.csv', accountsCsv);
    expect(byteIdentical.status).toBe('skipped_duplicate');
    expect(byteIdentical.inserted).toBe(0);
    expect(byteIdentical.updated).toBe(0);
    expect(byteIdentical.skipped).toBe(3);

    const existingWithDifferentData = importCsv('accounts-existing.csv', 'account,name,type\n00120,Cash account,asset\n');
    expect(existingWithDifferentData.inserted).toBe(0);
    expect(existingWithDifferentData.updated).toBe(1);
    expect(existingWithDifferentData.skipped).toBe(0);
    expect(db.prepare('SELECT name, source_file FROM accounts WHERE account_no = ?').get('00120')).toEqual({
      name: 'Cash account',
      source_file: 'accounts-existing.csv',
    });

    const mixed = importCsv(
      'accounts-mixed.csv',
      'account,name,type\n00120,Cash account,asset\n00210,Bank,asset\n',
    );
    expect(mixed.inserted).toBe(1);
    expect(mixed.updated).toBe(1);
    expect(mixed.skipped).toBe(0);
    expect(db.prepare('SELECT account_no, name FROM accounts ORDER BY account_no').all()).toEqual([
      { account_no: '00120', name: 'Cash account' },
      { account_no: '00210', name: 'Bank' },
    ]);
  });
});
