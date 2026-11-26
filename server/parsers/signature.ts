import { IMPORT_STEPS, stepOf, type FileKind, type RowError } from '../types';
import { detectDelimiter, normalizeHeader } from './csv-de';

/**
 * Content-based file check. Looks only at the CSV header line or the JSON keys,
 * never at the file name. A file is accepted for an entity only if every required
 * column is present. Header matching ignores case, spaces, hyphens and a BOM.
 *
 * >>> This table is the single place that defines what each entity's file must look like. <<<
 */
const normalize = normalizeHeader;

interface Column { name: string; key: string }
/** `header` is shown to the user exactly as exported (e.g. "USt-Satz"). */
const col = (header: string): Column => ({ name: header, key: normalize(header) });

interface Signature { format: 'csv' | 'json'; required: Column[] }

export const SIGNATURES: Record<FileKind, Signature> = {
  // partner_no | name | type | country | vat_id | iban | email | contact_person | city | created
  // Optional (not checked): iban, email, contact_person, created
  partners: {
    format: 'csv',
    required: [col('partner_no'), col('name'), col('type'), col('country'), col('vat_id'), col('city')],
  },
  // account | name | type
  chart_of_accounts: {
    format: 'csv',
    required: [col('account'), col('name'), col('type')],
  },
  // date | currency | rate
  fx_rates: {
    format: 'csv',
    required: [col('date'), col('currency'), col('rate')],
  },
  // Rechnungsnr | Partnernr | Datum | Faellig | Waehrung | Netto | USt-Satz | USt | Brutto | Art | Beschreibung | Status
  // Optional (not checked): Beschreibung
  invoices: {
    format: 'csv',
    required: [
      col('Rechnungsnr'), col('Partnernr'), col('Datum'), col('Faellig'), col('Waehrung'), col('Netto'),
      col('USt-Satz'), col('USt'), col('Brutto'), col('Art'), col('Status'),
    ],
  },
  // id, booking_date, value_date, amount, currency, counterparty_name, counterparty_iban, reference
  // Optional (not checked): value_date, counterparty_name
  bank_transactions: {
    format: 'json',
    required: [col('id'), col('booking_date'), col('amount'), col('currency'), col('counterparty_iban'), col('reference')],
  },
};

interface Shape {
  format: 'csv' | 'json';
  columns: Set<string>;
  headerRow: number;
  problem?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Accepts a top-level array of objects, or an object that wraps one (e.g. {"transactions": [...]}). */
function findRecords(data: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(data)) return data.filter(isObject);
  if (isObject(data)) {
    for (const v of Object.values(data)) {
      if (Array.isArray(v) && v.some(isObject)) return v.filter(isObject);
    }
  }
  return null;
}

function readShape(buffer: Buffer): Shape {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const empty = (format: Shape['format'], problem: string): Shape => ({ format, columns: new Set(), headerRow: 1, problem });

  if (text.trim() === '') return empty('csv', 'The file is empty.');

  const first = text.trimStart()[0];
  if (first === '[' || first === '{') {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return empty('json', `Not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    const records = findRecords(data);
    if (!records) return empty('json', 'No list of records found. Expected a JSON array of objects.');
    if (records.length === 0) return empty('json', 'The file contains no records.');
    const columns = new Set<string>();
    for (const r of records.slice(0, 200)) for (const k of Object.keys(r)) columns.add(normalize(k));
    return { format: 'json', columns, headerRow: 1 };
  }

  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.trim() !== '');
  const line = lines[idx];
  const delimiter = detectDelimiter(line);
  return { format: 'csv', columns: new Set(line.split(delimiter).map(normalize)), headerRow: idx + 1 };
}

const matches = (shape: Shape, sig: Signature) =>
  shape.format === sig.format && sig.required.every((c) => shape.columns.has(c.key));

/** Returns rejection errors; an empty list means the file fits the declared entity. */
export function checkSignature(kind: FileKind, fileName: string, buffer: Buffer): RowError[] {
  const sig = SIGNATURES[kind];
  const step = stepOf(kind);
  const shape = readShape(buffer);
  const err = (field: string, message: string, rawValue: string | null = null): RowError => ({
    severity: 'rejected', file: fileName, row: shape.headerRow, field, message, rawValue,
  });

  if (shape.problem) return [err('(file)', shape.problem)];

  // Did the content match a different step instead? Tell the user where it belongs.
  const other = IMPORT_STEPS.find((s) => s.kind !== kind && matches(shape, SIGNATURES[s.kind]));
  const where = other ? ` Its columns look like "${other.title}" (Step ${other.step}).` : '';

  if (shape.format !== sig.format) {
    return [err('(file)', `"${step.title}" expects a ${sig.format.toUpperCase()} file, but this is ${shape.format.toUpperCase()}.${where}`)];
  }

  const missing = sig.required.filter((c) => !shape.columns.has(c.key));
  if (missing.length === 0) return [];

  const found = [...shape.columns].slice(0, 14).join(', ');
  return missing.map((c) =>
    err(c.name, `Missing required ${sig.format === 'csv' ? 'column' : 'key'} "${c.name}" for "${step.title}".${where}`, `Found: ${found}`),
  );
}