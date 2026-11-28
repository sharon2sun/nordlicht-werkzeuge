import { afterEach, describe, expect, it } from 'vitest';
import { parseInvoiceRow } from '../server/parsers/invoices';
import { importFile } from '../server/services/import';
import { resolveInvoiceConflict } from '../server/services/import-invoices';
import { openTestDb as openAsyncTestDb, type TestDatabase } from './async-db';

const header = 'Rechnungsnr;Partnernr;Datum;Faellig;Waehrung;Netto;USt-Satz;USt;Brutto;Art;Beschreibung;Status';

describe('parseInvoiceRow', () => {
  it('normalizes dates, German amounts, currency, and document type', async () => {
    expect(
      parseInvoiceRow({
        rechnungsnr: 'RE-1',
        partnernr: 'K00001',
        datum: '15.04.2026',
        faellig: '29.04.2026',
        waehrung: 'eur',
        netto: '8.269,69',
        ust_satz: '19',
        ust: '1.571,24',
        brutto: '9.840,93',
        art: 'Rechnung',
        beschreibung: 'Montage',
        status: 'open',
      }),
    ).toEqual({
      record: {
        invoiceNo: 'RE-1',
        partnerNo: 'K00001',
        docType: 'invoice',
        invoiceDate: '2026-04-15',
        dueDate: '2026-04-29',
        currency: 'EUR',
        netCents: 826969,
        vatRate: 19,
        vatCents: 157124,
        grossCents: 984093,
        description: 'Montage',
        status: 'open',
      },
      rejects: [],
    });
  });

  it('rejects invalid required values and permits empty optional fields', async () => {
    const invalid = parseInvoiceRow({
      rechnungsnr: '',
      partnernr: 'K00001',
      datum: '31.02.2026',
      faellig: '',
      waehrung: 'EUR',
      netto: '1.234,567',
      ust_satz: '',
      ust: '0,00',
      brutto: '0,00',
      art: 'Rechnung',
      beschreibung: '',
      status: 'open',
    });
    expect(invalid.record).toBeNull();
    expect(invalid.rejects.map(({ field }) => field)).toEqual(['rechnungsnr', 'datum', 'netto']);

    const noOptionalFields = parseInvoiceRow({
      rechnungsnr: 'RE-2',
      partnernr: 'L00001',
      datum: '2026-04-15',
      faellig: '',
      waehrung: 'EUR',
      netto: '-1.000,00',
      ust_satz: '',
      ust: '-0,00',
      brutto: '-1.000,00',
      art: 'Gutschrift',
      beschreibung: '',
      status: 'corrected',
    });
    expect(noOptionalFields.record).toMatchObject({
      docType: 'credit_note',
      dueDate: null,
      vatRate: null,
      description: null,
      netCents: -100000,
    });
  });
});

describe('invoice import', () => {
  let db: TestDatabase;
  afterEach(async () => db?.close());

  const openTestDb = async () => {
    db = await openAsyncTestDb();
  };

  const importCsv = (fileName: string, csv: string) =>
    importFile(db, { fileName, buffer: Buffer.from(csv) }, 'invoices');

  const invoiceRow = (
    invoiceNo: string,
    invoiceDate = '15.04.2026',
    status = 'open',
    gross = '9.840,93',
    net = '8.269,69',
  ) => `${invoiceNo};K00001;${invoiceDate};29.04.2026;EUR;${net};19;1.571,24;${gross};Rechnung;Montage;${status}`;

  it('inserts valid invoices and reports invalid rows and within-file duplicates', async () => {
    await openTestDb();
    const result = await importCsv(
      'invoices.csv',
      `${header}\n${invoiceRow('RE-1')}\n${invoiceRow('RE-1', '15.04.2026', 'open', '9.840,93')}\n` +
        `${invoiceRow('RE-2', '31.02.2026')}\n`,
    );

    expect(result.status).toBe('imported');
    expect(result.total).toBe(3);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.rejected).toBe(2);
    expect(await db.all('SELECT invoice_no, net_cents, gross_cents, revision FROM invoices')).toEqual([
      { invoice_no: 'RE-1', net_cents: 826969, gross_cents: 984093, revision: 1 },
    ]);
  });

  it('skips byte-identical invoice files and only inserts unseen keys in a mixed file', async () => {
    await openTestDb();
    const csv = `${header}\n${invoiceRow('RE-1')}\n`;

    const first = await importCsv('invoice-first.csv', csv);
    expect(first.status).toBe('imported');
    expect(first.inserted).toBe(1);

    const repeated = await importCsv('invoice-renamed.csv', csv);
    expect(repeated.status).toBe('skipped_duplicate');
    expect(repeated.inserted).toBe(0);
    expect(repeated.updated).toBe(0);
    expect(repeated.skipped).toBe(1);

    const mixed = await importCsv(
      'invoice-mixed.csv',
      `${header}\n${invoiceRow('RE-1', '15.04.2026', 'open', '10.000,00', '8.500,00')}\n${invoiceRow('RE-2')}\n`,
    );
    expect(mixed.inserted).toBe(1);
    expect(mixed.updated).toBe(0);
    expect(mixed.flagged).toBe(1);
    expect(mixed.skipped).toBe(0);
    expect(await db.all('SELECT invoice_no, gross_cents FROM invoices ORDER BY invoice_no')).toEqual([
      { invoice_no: 'RE-1', gross_cents: 984093 },
      { invoice_no: 'RE-2', gross_cents: 984093 },
    ]);
  });

  it('applies correction precedence and flags same-date corrected conflicts', async () => {
    await openTestDb();
    await importCsv('initial.csv', `${header}\n${invoiceRow('RE-1')}\n`);

    const correction = await importCsv(
      'corrected.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'corrected', '10.000,00', '8.500,00')}\n`,
    );
    expect(correction.updated).toBe(1);

    const oldOpen = await importCsv('old-open.csv', `${header}\n${invoiceRow('RE-1', '16.04.2026', 'open')}\n`);
    expect(oldOpen.rejected).toBe(0);
    expect(oldOpen.updated).toBe(0);
    expect(oldOpen.skipped).toBe(1);

    const olderCorrection = await importCsv(
      'older-correction.csv',
      `${header}\n${invoiceRow('RE-1', '19.04.2026', 'corrected', '10.000,00', '8.500,00')}\n`,
    );
    expect(olderCorrection.rejected).toBe(0);
    expect(olderCorrection.updated).toBe(0);
    expect(olderCorrection.skipped).toBe(1);

    const sameVersion = await importCsv(
      'same-correction.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'corrected', '10.000,00', '8.500,00')}\n${invoiceRow('RE-2')}\n`,
    );
    expect(sameVersion.updated).toBe(0);
    expect(sameVersion.flagged).toBe(0);
    expect(sameVersion.inserted).toBe(1);
    expect(sameVersion.skipped).toBe(1);

    const conflict = await importCsv(
      'conflict.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'corrected', '10.100,00', '8.600,00')}\n`,
    );
    expect(conflict.updated).toBe(0);
    expect(conflict.flagged).toBe(1);
    expect(
      await db.get('SELECT gross_cents, revision, needs_review, review_reason FROM invoices WHERE invoice_no = ?', 'RE-1'),
    ).toMatchObject({
      gross_cents: 1000000,
      revision: 2,
      needs_review: 1,
      review_reason: expect.stringContaining('same invoice date'),
    });

    const laterCorrection = await importCsv(
      'later-correction.csv',
      `${header}\n${invoiceRow('RE-1', '21.04.2026', 'corrected', '10.100,00', '8.600,00')}\n`,
    );
    expect(laterCorrection.updated).toBe(1);
    expect(await db.get('SELECT invoice_date, revision, needs_review FROM invoices WHERE invoice_no = ?', 'RE-1')).toEqual({
      invoice_date: '2026-04-21',
      revision: 3,
      needs_review: 0,
    });
  });

  it('overwrites an open invoice with a changed open record from another file', async () => {
    await openTestDb();
    await importCsv('initial.csv', `${header}\n${invoiceRow('RE-1')}\n`);

    const updated = await importCsv(
      'open-delta.csv',
      `${header}\n${invoiceRow('RE-1', '16.04.2026', 'open', '10.000,00', '8.500,00')}\n`,
    );

    expect(updated.updated).toBe(1);
    expect(await db.get('SELECT invoice_date, gross_cents, revision FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      invoice_date: '2026-04-16',
      gross_cents: 1000000,
      revision: 2,
    });
  });

  it('orders open records by date and keeps newer open records without upload-order influence', async () => {
    await openTestDb();
    await importCsv('initial.csv', `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open', '9.840,93')}\n`);

    const older = await importCsv(
      'older-open.csv',
      `${header}\n${invoiceRow('RE-1', '19.04.2026', 'open', '10.000,00', '8.500,00')}\n`,
    );
    expect(older.updated).toBe(0);
    expect(older.rejected).toBe(0);
    expect(older.skipped).toBe(1);
    expect(await db.get('SELECT invoice_date, gross_cents FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      invoice_date: '2026-04-20',
      gross_cents: 984093,
    });

    const newer = await importCsv(
      'newer-open.csv',
      `${header}\n${invoiceRow('RE-1', '21.04.2026', 'open', '10.000,00', '8.500,00')}\n`,
    );
    expect(newer.updated).toBe(1);
    expect(await db.get('SELECT invoice_date, gross_cents FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      invoice_date: '2026-04-21',
      gross_cents: 1000000,
    });
  });

  it('makes corrected win across statuses regardless of date', async () => {
    await openTestDb();
    await importCsv('initial.csv', `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open')}\n`);

    const olderCorrection = await importCsv(
      'older-correction.csv',
      `${header}\n${invoiceRow('RE-1', '15.04.2026', 'corrected', '10.000,00', '8.500,00')}\n`,
    );
    expect(olderCorrection.updated).toBe(1);
    expect(await db.get('SELECT status, invoice_date FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      status: 'corrected',
      invoice_date: '2026-04-15',
    });

    const laterOpen = await importCsv(
      'later-open.csv',
      `${header}\n${invoiceRow('RE-1', '30.04.2026', 'open')}\n`,
    );
    expect(laterOpen.updated).toBe(0);
    expect(laterOpen.rejected).toBe(0);
    expect(laterOpen.skipped).toBe(1);
    expect(await db.get('SELECT status, invoice_date FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      status: 'corrected',
      invoice_date: '2026-04-15',
    });
  });

  it('flags equal open status and date conflicts while identical open rows remain a no-op', async () => {
    await openTestDb();
    await importCsv('initial.csv', `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open')}\n`);

    const identical = await importCsv(
      'identical-open.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open')}\n`,
    );
    expect(identical.updated).toBe(0);
    expect(identical.flagged).toBe(0);
    expect(identical.rejected).toBe(0);
    expect(identical.skipped).toBe(1);

    const conflict = await importCsv(
      'conflicting-open.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open', '10.100,00', '8.600,00')}\n`,
    );
    expect(conflict.updated).toBe(0);
    expect(conflict.flagged).toBe(1);
    expect(await db.get('SELECT gross_cents, needs_review FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      gross_cents: 984093,
      needs_review: 1,
    });
  });

  it('resolves invoice conflicts by keeping stored or confirming incoming data', async () => {
    await openTestDb();
    await importCsv('initial.csv', `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open')}\n`);

    const conflict = await importCsv(
      'conflict.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open', '10.100,00', '8.600,00')}\n`,
    );
    expect(conflict.flagged).toBe(1);
    expect(conflict.errors[0].invoiceConflict?.stored.grossCents).toBe(984093);
    expect(conflict.errors[0].invoiceConflict?.incoming.grossCents).toBe(1010000);

    expect(await db.get('SELECT needs_review FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      needs_review: 1,
    });
    expect(conflict.errors[0].invoiceConflict?.incoming).toMatchObject({
      invoiceNo: 'RE-1',
      grossCents: 1010000,
      sourceFile: 'conflict.csv',
      sourceRow: 2,
    });

    expect(await resolveInvoiceConflict(db, 'RE-1', 'stored')).toEqual({
      invoiceNo: 'RE-1',
      choice: 'stored',
    });
    expect(await db.get('SELECT gross_cents, needs_review FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      gross_cents: 984093,
      needs_review: 0,
    });

    const secondConflict = await importCsv(
      'second-conflict.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'open', '11.100,00', '9.600,00')}\n`,
    );
    expect(secondConflict.flagged).toBe(1);

    const incoming = secondConflict.errors[0].invoiceConflict?.incoming;
    expect(incoming).toBeDefined();
    expect(await resolveInvoiceConflict(db, 'RE-1', 'incoming', incoming)).toEqual({
      invoiceNo: 'RE-1',
      choice: 'incoming',
    });
    expect(await db.get('SELECT gross_cents, revision, needs_review FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      gross_cents: 1110000,
      revision: 2,
      needs_review: 0,
    });
  });

  it('releases a matched transaction when an invoice is changed', async () => {
    await openTestDb();
    await importCsv('initial.csv', `${header}\n${invoiceRow('RE-1')}\n`);
    const invoice = await db.get('SELECT import_run_id FROM invoices WHERE invoice_no=?', 'RE-1') as {
      import_run_id: number;
    };
    await db.run(`INSERT INTO bank_transactions (
         tx_id, booking_date, amount_cents, currency, import_run_id, source_file, source_row,
         reconcile_status
       ) VALUES ('TX-1', '2026-04-15', 984093, 'EUR', ?, 'bank.json', 1, 'success')`, invoice.import_run_id);
    await db.run(`UPDATE invoices SET reconcile_status='success' WHERE invoice_no='RE-1'`);
    await db.run(`INSERT INTO reconciliations (tx_id, invoice_no, method, status, explanation)
       VALUES ('TX-1', 'RE-1', 'reference', 'matched', 'Invoice reference matched')`);

    const updated = await importCsv(
      'correction.csv',
      `${header}\n${invoiceRow('RE-1', '20.04.2026', 'corrected', '10.000,00', '8.500,00')}\n`,
    );

    expect(updated.updated).toBe(1);
    expect(await db.get('SELECT COUNT(*) AS count FROM reconciliations')).toEqual({ count: 0 });
    expect(await db.get('SELECT reconcile_status FROM invoices WHERE invoice_no=?', 'RE-1')).toEqual({
      reconcile_status: 'pending',
    });
    expect(await db.get('SELECT reconcile_status FROM bank_transactions WHERE tx_id=?', 'TX-1')).toEqual({
      reconcile_status: 'pending',
    });
  });
});
