import { describe, expect, it } from 'vitest';
import { normalizeHeader, parseDate, parseGermanDecimal, parseMoneyToCents, readCsv } from '../server/parsers/csv-de';

const money = (s: string) => parseMoneyToCents(s);

describe('parseMoneyToCents (German format -> integer cents)', () => {
  it('parses values from the real export', () => {
    expect(money('8.269,69')).toEqual({ ok: true, value: 826969 });
    expect(money('11.376,88')).toEqual({ ok: true, value: 1137688 });
    expect(money('13.538,49')).toEqual({ ok: true, value: 1353849 });
    expect(money('0,00')).toEqual({ ok: true, value: 0 });
  });
  it('keeps credit notes negative', () => {
    expect(money('-1.234,50')).toEqual({ ok: true, value: -123450 });
  });
  it('handles short forms', () => {
    expect(money('8.269')).toEqual({ ok: true, value: 826900 });
    expect(money('8269,5')).toEqual({ ok: true, value: 826950 });
    expect(money('19')).toEqual({ ok: true, value: 1900 });
  });
  it('never returns negative zero', () => {
    expect(money('-0,00')).toEqual({ ok: true, value: 0 });
  });
  it('rejects English-format numbers with a helpful reason', () => {
    const r = money('8269.69');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('decimal point');
  });
  it('rejects more than 2 decimals, garbage and empty values', () => {
    expect(money('1,234').ok).toBe(false);
    expect(money('abc').ok).toBe(false);
    expect(money('').ok).toBe(false);
    expect(money('1.2.3').ok).toBe(false);
  });
});

describe('parseGermanDecimal', () => {
  it('parses VAT rates', () => {
    expect(parseGermanDecimal('19')).toEqual({ ok: true, value: 19 });
    expect(parseGermanDecimal('19,00')).toEqual({ ok: true, value: 19 });
    expect(parseGermanDecimal('7,5')).toEqual({ ok: true, value: 7.5 });
    expect(parseGermanDecimal('0')).toEqual({ ok: true, value: 0 });
  });
  it('rejects garbage', () => {
    expect(parseGermanDecimal('neunzehn').ok).toBe(false);
  });
});

describe('parseDate (German and ISO, mixed)', () => {
  it('converts German dates', () => {
    expect(parseDate('15.04.2026')).toEqual({ ok: true, value: '2026-04-15' });
    expect(parseDate('1.3.2026')).toEqual({ ok: true, value: '2026-03-01' });
    expect(parseDate('30.12.2025')).toEqual({ ok: true, value: '2025-12-30' });
  });
  it('passes ISO dates through', () => {
    expect(parseDate('2026-04-15')).toEqual({ ok: true, value: '2026-04-15' });
  });
  it('checks the calendar, including leap years', () => {
    expect(parseDate('29.02.2028').ok).toBe(true);
    expect(parseDate('29.02.2026').ok).toBe(false);
    expect(parseDate('31.04.2026').ok).toBe(false);
    expect(parseDate('2026-13-01').ok).toBe(false);
  });
  it('rejects other formats and empty values', () => {
    expect(parseDate('15/04/2026').ok).toBe(false);
    expect(parseDate('15.04.26').ok).toBe(false);
    expect(parseDate('').ok).toBe(false);
  });
});

describe('readCsv', () => {
  const invoices =
    '\uFEFFRechnungsnr;Partnernr;Datum;Faellig;Waehrung;Netto;USt-Satz;USt;Brutto;Art;Beschreibung;Status\r\n' +
    'RE-2026-00071;K00002;15.04.2026;29.04.2026;EUR;8.269,69;0;0,00;8.269,69;Rechnung;Montageleistung;open\r\n' +
    '\r\n' +
    'ER-L00134-01324;L00134;01.03.2026;31.03.2026;EUR;11.376,88;19;2.161,61;13.538,49;Rechnung;"AWS; Cloud ""Services"""; open\r\n';

  it('reads the real invoice layout: BOM, semicolons, CRLF, blank line, quotes', () => {
    const t = readCsv(Buffer.from(invoices));
    expect(t.delimiter).toBe(';');
    expect(t.problems).toHaveLength(0);
    expect(t.rows).toHaveLength(2);
    expect(t.rows[0].cells['rechnungsnr']).toBe('RE-2026-00071');
    expect(t.rows[0].cells['ust_satz']).toBe('0');
    expect(t.rows[1].cells['beschreibung']).toBe('AWS; Cloud "Services"');
    expect(t.rows[1].cells['status']).toBe('open');
  });
  it('reports physical line numbers (header is line 1, blank lines still count)', () => {
    const t = readCsv(Buffer.from(invoices));
    expect(t.rows[0].line).toBe(2);
    expect(t.rows[1].line).toBe(4);
  });
  it('keeps empty cells (partners with no city)', () => {
    const csv = 'partner_no;name;city;created\nK00002;Hoffmann Metall GmbH;;30.01.2023\n';
    const t = readCsv(Buffer.from(csv));
    expect(t.rows[0].cells['city']).toBe('');
    expect(t.rows[0].cells['created']).toBe('30.01.2023');
  });
  it('detects a comma delimiter', () => {
    const t = readCsv(Buffer.from('date,currency,rate\n2026-01-02,USD,1.0321\n'));
    expect(t.delimiter).toBe(',');
    expect(t.rows[0].cells['rate']).toBe('1.0321');
  });
  it('decodes Windows-1252 and UTF-8 German characters without replacement', () => {
    const text = 'name;city\nMüller;München\n';
    const windows1252 = readCsv(Buffer.from(text, 'latin1'));
    const utf8 = readCsv(Buffer.from(text, 'utf8'));

    expect(windows1252.rows[0].cells['name']).toBe('Müller');
    expect(windows1252.rows[0].cells['city']).toBe('München');
    expect(utf8.rows[0].cells['name']).toBe('Müller');
    expect(utf8.rows[0].cells['city']).toBe('München');
  });
  it('reports records with the wrong number of fields instead of guessing', () => {
    const t = readCsv(Buffer.from('a;b;c\n1;2;3\n1;2\n'));
    expect(t.rows).toHaveLength(1);
    expect(t.problems).toEqual([{ line: 3, message: 'Expected 3 fields but found 2.' }]);
  });
  it('counts lines inside quoted multi-line fields', () => {
    const t = readCsv(Buffer.from('a;b\n"x\ny";1\n2;3\n'));
    expect(t.rows[0].cells['a']).toBe('x\ny');
    expect(t.rows[1].line).toBe(4);
  });
  it('flags an unterminated quote', () => {
    const t = readCsv(Buffer.from('a;b\n"oops;1\n'));
    expect(t.problems.length > 0).toBe(true);
  });
});

describe('normalizeHeader', () => {
  it('normalises case, hyphens and BOM', () => {
    expect(normalizeHeader('\uFEFFUSt-Satz')).toBe('ust_satz');
    expect(normalizeHeader(' Rechnungsnr ')).toBe('rechnungsnr');
  });
});