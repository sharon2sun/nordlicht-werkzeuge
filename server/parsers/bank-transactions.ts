import { normalizeIban } from './partners';
import { parseDate, normalizeHeader, type Parsed } from './csv-de';
import { isJsonRecord } from './json';

export interface BankTransactionRecord {
  txId: string;
  bookingDate: string;
  valueDate: string | null;
  amountCents: number;
  currency: 'EUR' | 'USD';
  counterpartyName: string | null;
  counterpartyIban: string | null;
  reference: string | null;
}

export interface BankTransactionIssue {
  severity: 'rejected' | 'needs_review';
  field: string;
  message: string;
  rawValue: string | null;
}

export interface BankTransactionRowResult {
  record: BankTransactionRecord | null;
  issues: BankTransactionIssue[];
}

function parseEnglishAmount(raw: unknown): Parsed<number> {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { ok: false, message: 'Amount must be a number or numeric string.' };
  }
  if (typeof raw === 'number' && !Number.isFinite(raw)) {
    return { ok: false, message: 'Amount must be finite.' };
  }

  const text = String(raw).trim();
  const match = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) {
    return { ok: false, message: `Amount "${text}" is not a valid English-format amount (e.g. 1,234.56).` };
  }

  const whole = BigInt(match[2].replace(/,/g, ''));
  const fraction = BigInt((match[3] ?? '').padEnd(2, '0'));
  const unsignedCents = whole * 100n + fraction;
  const signedCents = match[1] === '-' ? -unsignedCents : unsignedCents;
  if (signedCents > BigInt(Number.MAX_SAFE_INTEGER) || signedCents < BigInt(Number.MIN_SAFE_INTEGER)) {
    return { ok: false, message: `Amount "${text}" is too large.` };
  }
  return { ok: true, value: Number(signedCents) };
}

export function parseBankTransactionRow(input: unknown): BankTransactionRowResult {
  const issues: BankTransactionIssue[] = [];
  const reject = (field: string, message: string, rawValue: string | null) =>
    issues.push({ severity: 'rejected', field, message: `${message} Row was not imported.`, rawValue });
  const review = (field: string, message: string, rawValue: string | null) =>
    issues.push({ severity: 'needs_review', field, message, rawValue });

  if (!isJsonRecord(input)) {
    reject('(row)', 'Expected a JSON object.', null);
    return { record: null, issues };
  }
  const row = Object.fromEntries(Object.entries(input).map(([key, value]) => [normalizeHeader(key), value]));
  const get = (key: string) => row[key];
  const rawString = (value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    return typeof value === 'string' ? value : JSON.stringify(value);
  };

  const idValue = get('id');
  let txId: string | null = null;
  if (typeof idValue === 'string' && idValue.trim() !== '') txId = idValue.normalize('NFC').trim();
  else if (typeof idValue === 'number' && Number.isSafeInteger(idValue)) txId = String(idValue);
  else reject('id', 'Transaction id must be a non-empty string or safe integer.', rawString(idValue));

  const bookingDateRaw = get('booking_date');
  let bookingDate: string | null = null;
  if (typeof bookingDateRaw !== 'string') {
    reject('booking_date', 'Booking date must be a string.', rawString(bookingDateRaw));
  } else {
    const parsedDate = parseDate(bookingDateRaw);
    if (parsedDate.ok) bookingDate = parsedDate.value;
    else reject('booking_date', parsedDate.message, bookingDateRaw || null);
  }

  const valueDateRaw = get('value_date');
  let valueDate: string | null = null;
  if (valueDateRaw !== undefined && valueDateRaw !== null && !(typeof valueDateRaw === 'string' && valueDateRaw.trim() === '')) {
    if (typeof valueDateRaw !== 'string') {
      reject('value_date', 'Value date must be a string or empty.', rawString(valueDateRaw));
    } else {
      const parsedDate = parseDate(valueDateRaw);
      if (parsedDate.ok) valueDate = parsedDate.value;
      else reject('value_date', parsedDate.message, valueDateRaw);
    }
  }

  const currencyRaw = get('currency');
  let currency: BankTransactionRecord['currency'] | null = null;
  if (typeof currencyRaw !== 'string') {
    reject('currency', 'Currency must be EUR or USD.', rawString(currencyRaw));
  } else {
    const normalized = currencyRaw.trim().toUpperCase();
    if (normalized === 'EUR' || normalized === 'USD') currency = normalized;
    else reject('currency', 'Currency must be EUR or USD.', currencyRaw || null);
  }

  const amountRaw = get('amount');
  const amount = parseEnglishAmount(amountRaw);
  if (!amount.ok) reject('amount', amount.message, rawString(amountRaw));

  const nameRaw = get('counterparty_name');
  let counterpartyName: string | null = null;
  if (nameRaw !== undefined && nameRaw !== null) {
    if (typeof nameRaw !== 'string') {
      reject('counterparty_name', 'Counterparty name must be a string or null.', rawString(nameRaw));
    } else {
      counterpartyName = nameRaw.normalize('NFC').trim() || null;
    }
  }

  const ibanRaw = get('counterparty_iban');
  let counterpartyIban: string | null = null;
  if (!Object.hasOwn(row, 'counterparty_iban')) {
    reject('counterparty_iban', 'Counterparty IBAN key is missing.', null);
  }
  if (ibanRaw !== undefined && ibanRaw !== null && !(typeof ibanRaw === 'string' && ibanRaw.trim() === '')) {
    if (typeof ibanRaw !== 'string') {
      reject('counterparty_iban', 'Counterparty IBAN must be a string or null.', rawString(ibanRaw));
    } else {
      const iban = normalizeIban(ibanRaw);
      if (iban.plausible) counterpartyIban = iban.normalized;
      else review('counterparty_iban', 'IBAN is not structurally plausible; stored empty.', ibanRaw);
    }
  }

  const referenceRaw = get('reference');
  let reference: string | null = null;
  if (!Object.hasOwn(row, 'reference')) reject('reference', 'Reference key is missing.', null);
  if (referenceRaw !== undefined && referenceRaw !== null) {
    if (typeof referenceRaw !== 'string') {
      reject('reference', 'Reference must be a string or null.', rawString(referenceRaw));
    } else {
      reference = referenceRaw.normalize('NFC').trim() || null;
    }
  }

  if (issues.some((issue) => issue.severity === 'rejected') || txId === null || bookingDate === null || currency === null || !amount.ok) {
    return { record: null, issues: issues.filter((issue) => issue.severity === 'rejected') };
  }

  return {
    record: {
      txId,
      bookingDate,
      valueDate,
      amountCents: amount.value,
      currency,
      counterpartyName,
      counterpartyIban,
      reference,
    },
    issues,
  };
}
