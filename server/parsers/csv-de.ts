import { isUtf8 } from 'node:buffer';

/**
 * German CSV primitives: reading, numbers, dates.
 * Everything here is pure (no I/O, no database). Parsers convert German formats to
 * canonical values BEFORE anything reaches the database.
 */

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };
const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });

/* ------------------------------------------------------------------ numbers */

// German: optional sign, thousands separated by ".", decimals after ",".  8.269,69 / -1.234,5 / 19
const GERMAN_NUMBER = /^([+-])?(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/;
// English-looking: a decimal point that is not a valid thousands group, e.g. 8269.69 or 1.5
const ENGLISH_LOOKING = /^[+-]?\d+\.\d+$/;

interface NumberParts { negative: boolean; int: string; frac: string }

function splitGermanNumber(raw: string): Parsed<NumberParts> {
  const text = raw.replace('\u2212', '-').trim();
  if (text === '') return fail('Value is empty.');
  const m = GERMAN_NUMBER.exec(text);
  if (!m) {
    if (ENGLISH_LOOKING.test(text)) {
      return fail(`"${raw}" uses a decimal point. German format expects a comma, e.g. 8.269,69.`);
    }
    return fail(`"${raw}" is not a valid German number (expected e.g. 8.269,69).`);
  }
  return { ok: true, value: { negative: m[1] === '-', int: m[2].replace(/\./g, ''), frac: m[3] ?? '' } };
}

/** Money in German format -> integer cents. Exact: no floating point is involved. */
export function parseMoneyToCents(raw: string): Parsed<number> {
  const p = splitGermanNumber(raw);
  if (!p.ok) return p;
  const { negative, int, frac } = p.value;
  if (frac.length > 2) return fail(`"${raw}" has more than 2 decimal places.`);
  const cents = Number(int) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return fail(`"${raw}" is too large.`);
  return { ok: true, value: negative && cents !== 0 ? -cents : cents };
}

/** Plain decimal in German format (e.g. a VAT rate: "19" or "7,5") -> number. */
export function parseGermanDecimal(raw: string): Parsed<number> {
  const p = splitGermanNumber(raw);
  if (!p.ok) return p;
  const n = Number(`${p.value.int}.${p.value.frac || '0'}`);
  return { ok: true, value: p.value.negative && n !== 0 ? -n : n };
}

/* -------------------------------------------------------------------- dates */

const GERMAN_DATE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRealDate(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** DD.MM.YYYY or YYYY-MM-DD (mixed within one file) -> ISO "YYYY-MM-DD". Checks the calendar. */
export function parseDate(raw: string): Parsed<string> {
  const text = raw.trim();
  if (text === '') return fail('Date is empty.');
  let y: number, m: number, d: number;
  const g = GERMAN_DATE.exec(text);
  const i = ISO_DATE.exec(text);
  if (g) [d, m, y] = [Number(g[1]), Number(g[2]), Number(g[3])];
  else if (i) [y, m, d] = [Number(i[1]), Number(i[2]), Number(i[3])];
  else return fail(`"${raw}" is not a recognised date. Expected DD.MM.YYYY or YYYY-MM-DD.`);
  if (!isRealDate(y, m, d)) return fail(`"${raw}" is not a real calendar date.`);
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return { ok: true, value: `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}` };
}

/* --------------------------------------------------------------------- CSV */

/** Header matching ignores case, spaces, hyphens, dots and a BOM: "USt-Satz" -> "ust_satz". */
export const normalizeHeader = (s: string) =>
  s.replace(/^\uFEFF/, '').trim().replace(/^"|"$/g, '').trim().toLowerCase().replace(/[\s\-.]+/g, '_');

/** Decode UTF-8 exports normally and fall back to Windows-1252 for legacy German CSVs. */
export function decodeText(buffer: Buffer): string {
  const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const hasUtf8Bom = buffer.subarray(0, 3).equals(utf8Bom);
  const bytes = hasUtf8Bom ? buffer.subarray(3) : buffer;

  if (isUtf8(bytes)) return bytes.toString('utf8');
  if (hasUtf8Bom) throw new Error('File has a UTF-8 BOM but contains invalid UTF-8 data.');
  return new TextDecoder('windows-1252').decode(buffer);
}

export function detectDelimiter(headerLine: string): string {
  return [';', ',', '\t'].sort((a, b) => headerLine.split(b).length - headerLine.split(a).length)[0];
}

export interface CsvRow {
  line: number;                    // physical line in the file where the record starts (header = first non-empty line)
  cells: Record<string, string>;   // keyed by normalised header, values trimmed
}
export interface CsvProblem { line: number; message: string }
export interface CsvTable {
  headers: string[];               // as written in the file
  delimiter: string;
  rows: CsvRow[];
  problems: CsvProblem[];          // malformed records; the caller turns these into row errors
}

export function readCsv(buffer: Buffer): CsvTable {
  const text = decodeText(buffer);
  const headerLine = text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  const delimiter = detectDelimiter(headerLine);

  const records: { line: number; fields: string[] }[] = [];
  const problems: CsvProblem[] = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let startLine = 1;

  const endRecord = () => {
    fields.push(field);
    if (!(fields.length === 1 && fields[0].trim() === '')) records.push({ line: startLine, fields });
    fields = [];
    field = '';
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else {
        if (c === '\n') line++;
        field += c;
      }
      continue;
    }
    if (c === '"' && field === '') inQuotes = true;
    else if (c === delimiter) { fields.push(field); field = ''; }
    else if (c === '\r') continue;
    else if (c === '\n') { endRecord(); line++; startLine = line; }
    else field += c;
  }
  if (inQuotes) problems.push({ line: startLine, message: 'Quoted field is never closed.' });
  if (field !== '' || fields.length > 0) endRecord();

  if (records.length === 0) return { headers: [], delimiter, rows: [], problems };

  const headers = records[0].fields.map((h) => h.trim());
  const keys = headers.map(normalizeHeader);
  const rows: CsvRow[] = [];
  for (const rec of records.slice(1)) {
    if (rec.fields.length !== headers.length) {
      problems.push({ line: rec.line, message: `Expected ${headers.length} fields but found ${rec.fields.length}.` });
      continue;
    }
    const cells: Record<string, string> = {};
    keys.forEach((k, idx) => { cells[k] = rec.fields[idx].trim(); });
    rows.push({ line: rec.line, cells });
  }
  return { headers, delimiter, rows, problems };
}