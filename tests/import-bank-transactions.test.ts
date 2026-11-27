import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { parseBankTransactionRow } from '../server/parsers/bank-transactions';
import { runMigrations } from '../server/scripts/migrate';
import { importFile } from '../server/services/import';

describe('parseBankTransactionRow', () => {
  it('parses English-format amounts and normalizes transaction fields', () => {
    expect(
      parseBankTransactionRow({
        id: 'TX000001',
        booking_date: '2026-01-15',
        value_date: '2026-01-16',
        amount: '-1,234.56',
        currency: 'usd',
        counterparty_name: 'Müller GmbH',
        counterparty_iban: 'de89 3704 0044 0532 0130 00',
        reference: 'RE-2026-001',
      }),
    ).toEqual({
      record: {
        txId: 'TX000001',
        bookingDate: '2026-01-15',
        valueDate: '2026-01-16',
        amountCents: -123456,
        currency: 'USD',
        counterpartyName: 'Müller GmbH',
        counterpartyIban: 'DE89370400440532013000',
        reference: 'RE-2026-001',
      },
      issues: [],
    });
  });

  it('rejects invalid required values and flags an implausible IBAN', () => {
    const result = parseBankTransactionRow({
      id: 'TX1',
      booking_date: '2026-02-30',
      amount: '12,34',
      currency: 'GBP',
      counterparty_iban: 'bad-iban',
      reference: '',
    });
    expect(result.record).toBeNull();
    expect(result.issues.map(({ severity, field }) => [severity, field])).toEqual([
      ['rejected', 'booking_date'],
      ['rejected', 'currency'],
      ['rejected', 'amount'],
    ]);

    const invalidIban = parseBankTransactionRow({
      id: 'TX2',
      booking_date: '2026-02-01',
      amount: 1,
      currency: 'EUR',
      counterparty_iban: 'bad-iban',
      reference: '',
    });
    expect(invalidIban.record?.counterpartyIban).toBeNull();
    expect(invalidIban.issues).toMatchObject([{ severity: 'needs_review', field: 'counterparty_iban' }]);
  });
});

describe('bank transaction import', () => {
  let db: Database.Database;
  afterEach(() => db?.close());

  const openTestDb = () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  };

  const importJson = (fileName: string, json: string) =>
    importFile(db, { fileName, buffer: Buffer.from(json) }, 'bank_transactions');

  const transaction = (amount: number | string, extra = {}) => ({
    id: 'TX000001',
    booking_date: '2026-01-15',
    value_date: null,
    amount,
    currency: 'EUR',
    counterparty_name: 'Nordlicht Kunde',
    counterparty_iban: 'DE89370400440532013000',
    reference: 'RE-2026-001',
    ...extra,
  });

  it('imports wrapped JSON records, rejects duplicates, and updates existing transactions', () => {
    openTestDb();
    const bankJson = JSON.stringify({ transactions: [transaction(125.5), transaction(200), { ...transaction('bad'), id: 'TX000002' }] });
    const initial = importJson('bank.json', bankJson);

    expect(initial.status).toBe('imported');
    expect(initial.total).toBe(3);
    expect(initial.inserted).toBe(1);
    expect(initial.updated).toBe(0);
    expect(initial.rejected).toBe(2);
    expect(
      db.prepare('SELECT tx_id, amount_cents, currency, counterparty_name FROM bank_transactions').all(),
    ).toEqual([{ tx_id: 'TX000001', amount_cents: 12550, currency: 'EUR', counterparty_name: 'Nordlicht Kunde' }]);

    if (initial.runId === null) throw new Error('Expected the import to have a run id.');
    db.prepare(
      `INSERT INTO invoices
         (invoice_no, partner_no, doc_type, invoice_date, currency, net_cents, vat_cents, gross_cents,
          status, import_run_id, source_file, source_row)
       VALUES ('INV-1', 'K00001', 'invoice', '2026-01-15', 'EUR', 12550, 0, 12550,
               'open', ?, 'invoices.csv', 2)`,
    ).run(initial.runId);
    db.prepare(
      `INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
       VALUES ('TX000001', 'INV-1', 'reference', 'matched', 'Test reconciliation')`,
    ).run();
    db.prepare('UPDATE bank_transactions SET amount_eur_cents = 12550, fx_rate = 1.1 WHERE tx_id = ?').run('TX000001');

    const unchanged = importJson('copy.json', JSON.stringify([transaction('125.50', { note: 'new metadata' })]));
    expect(unchanged.inserted).toBe(0);
    expect(unchanged.updated).toBe(1);
    expect(unchanged.skipped).toBe(0);

    const byteIdentical = importJson('bank-renamed.json', bankJson);
    expect(byteIdentical.status).toBe('skipped_duplicate');
    expect(byteIdentical.inserted).toBe(0);
    expect(byteIdentical.updated).toBe(0);
    expect(byteIdentical.skipped).toBe(3);
    expect(db.prepare('SELECT COUNT(*) AS count FROM reconciliations').get()).toEqual({ count: 0 });

    const existingWithDifferentData = importJson('existing.json', JSON.stringify([transaction(150)]));
    expect(existingWithDifferentData.inserted).toBe(0);
    expect(existingWithDifferentData.updated).toBe(1);
    expect(existingWithDifferentData.skipped).toBe(0);
    expect(
      db.prepare('SELECT amount_cents, amount_eur_cents, fx_rate, source_file, reconcile_status FROM bank_transactions WHERE tx_id=?').get('TX000001'),
    ).toEqual({
      amount_cents: 15000,
      amount_eur_cents: null,
      fx_rate: null,
      source_file: 'existing.json',
      reconcile_status: 'pending',
    });
    expect(db.prepare('SELECT reconcile_status FROM invoices WHERE invoice_no=?').get('INV-1')).toEqual({
      reconcile_status: 'pending',
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM reconciliations').get()).toEqual({ count: 0 });
    const mixed = importJson(
      'bank-mixed.json',
      JSON.stringify({ transactions: [transaction(150), transaction(200, { id: 'TX000002' })] }),
    );
    expect(mixed.inserted).toBe(1);
    expect(mixed.updated).toBe(1);
    expect(mixed.skipped).toBe(0);
    expect(db.prepare('SELECT tx_id, amount_cents FROM bank_transactions ORDER BY tx_id').all()).toEqual([
      { tx_id: 'TX000001', amount_cents: 15000 },
      { tx_id: 'TX000002', amount_cents: 20000 },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS count FROM reconciliations').get()).toEqual({ count: 0 });
  });
});
