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

  it('imports rows, rejects invalid and duplicate keys, and updates only changed accounts', () => {
    openTestDb();
    const importCsv = (fileName: string, csv: string) =>
      importFile(db, { fileName, buffer: Buffer.from(csv) }, 'chart_of_accounts');

    const first = importCsv(
      'accounts.csv',
      'account,name,type\n00120,Cash,asset\n00120,Duplicate,asset\n,Missing account,asset\n',
    );
    expect(first.status).toBe('imported');
    expect(first.total).toBe(3);
    expect(first.inserted).toBe(1);
    expect(first.updated).toBe(0);
    expect(first.rejected).toBe(2);
    expect(db.prepare('SELECT account_no, name FROM accounts').all()).toEqual([{ account_no: '00120', name: 'Cash' }]);

    const unchanged = importCsv('accounts-copy.csv', 'account,name,type\n00120,Cash,asset\n');
    expect(unchanged.inserted).toBe(0);
    expect(unchanged.updated).toBe(0);

    const changed = importCsv('accounts-update.csv', 'account,name,type\n00120,Cash account,asset\n');
    expect(changed.inserted).toBe(0);
    expect(changed.updated).toBe(1);
    expect(db.prepare('SELECT name, source_file FROM accounts WHERE account_no = ?').get('00120')).toEqual({
      name: 'Cash account',
      source_file: 'accounts-update.csv',
    });
  });
});
