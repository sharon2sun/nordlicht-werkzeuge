import { parseDate } from './csv-de';

export interface FxRateRecord {
  rateDate: string;
  currency: string;
  rate: number;
}

export interface FxRateRowResult {
  record: FxRateRecord | null;
  rejects: { field: string; message: string; rawValue: string | null }[];
}

export function parseFxRateRow(cells: Record<string, string>): FxRateRowResult {
  const get = (key: string) => (cells[key] ?? '').normalize('NFC').trim();
  const dateRaw = get('date');
  const currencyRaw = get('currency');
  const rateRaw = get('rate');
  const rejects: FxRateRowResult['rejects'] = [];

  const date = parseDate(dateRaw);
  if (!date.ok) {
    rejects.push({ field: 'date', message: `${date.message} Row was not imported.`, rawValue: dateRaw || null });
  }

  const currency = currencyRaw.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    rejects.push({
      field: 'currency',
      message: 'Currency must be a three-letter code. Row was not imported.',
      rawValue: currencyRaw || null,
    });
  }

  const rate = Number(rateRaw);
  if (!/^\d+(?:\.\d+)?$/.test(rateRaw) || !Number.isFinite(rate) || rate <= 0) {
    rejects.push({
      field: 'rate',
      message: 'Rate must be a positive decimal number using a period as the decimal separator. Row was not imported.',
      rawValue: rateRaw || null,
    });
  }

  if (rejects.length > 0 || !date.ok) return { record: null, rejects };
  return { record: { rateDate: date.value, currency, rate }, rejects };
}
