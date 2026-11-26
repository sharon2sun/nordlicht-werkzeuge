import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { parseFxRateRow } from '../server/parsers/fx-rates';
import { runMigrations } from '../server/scripts/migrate';
import { importFile } from '../server/services/import';

describe('parseFxRateRow', () => {
  it('normalizes the date and currency and parses a decimal-point rate', () => {
    expect(parseFxRateRow({ date: '01.02.2026', currency: ' usd ', rate: '1.0321' })).toEqual({
      record: { rateDate: '2026-02-01', currency: 'USD', rate: 1.0321 },
      rejects: [],
    });
  });

  it('rejects invalid dates, currencies, and non-positive or malformed rates', () => {
    const result = parseFxRateRow({ date: '31.02.2026', currency: 'US', rate: '0' });
    expect(result.record).toBeNull();
    expect(result.rejects.map(({ field }) => field)).toEqual(['date', 'currency', 'rate']);
  });
});

describe('FX-rate import', () => {
  let db: Database.Database;
  afterEach(() => db?.close());

  const openTestDb = () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  };

  const importCsv = (fileName: string, csv: string) =>
    importFile(db, { fileName, buffer: Buffer.from(csv) }, 'fx_rates');

  it('imports valid rates, rejects invalid and duplicate keys, and updates changed rates', () => {
    openTestDb();
    const first = importCsv(
      'rates.csv',
      'date,currency,rate\n' +
        '2026-01-02,USD,1.0321\n' +
        '2026-01-02,USD,1.05\n' +
        '2026-01-03,USD,-1\n' +
        '2026-01-02,EUR,0.98\n',
    );

    expect(first.status).toBe('imported');
    expect(first.total).toBe(4);
    expect(first.inserted).toBe(2);
    expect(first.updated).toBe(0);
    expect(first.rejected).toBe(2);
    expect(db.prepare('SELECT rate_date, currency, rate FROM fx_rates ORDER BY currency').all()).toEqual([
      { rate_date: '2026-01-02', currency: 'EUR', rate: 0.98 },
      { rate_date: '2026-01-02', currency: 'USD', rate: 1.0321 },
    ]);

    const unchanged = importCsv('rates-copy.csv', 'date,currency,rate\n2026-01-02,USD,1.0321\n');
    expect(unchanged.inserted).toBe(0);
    expect(unchanged.updated).toBe(0);

    const changed = importCsv('rates-update.csv', 'date,currency,rate\n2026-01-02,USD,1.04\n');
    expect(changed.inserted).toBe(0);
    expect(changed.updated).toBe(1);
    expect(db.prepare('SELECT rate, source_file FROM fx_rates WHERE rate_date = ? AND currency = ?').get('2026-01-02', 'USD')).toEqual({
      rate: 1.04,
      source_file: 'rates-update.csv',
    });
  });
});
