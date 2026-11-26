import { parseDate, parseGermanDecimal, parseMoneyToCents } from './csv-de';

export interface InvoiceRecord {
  invoiceNo: string;
  partnerNo: string;
  docType: 'invoice' | 'credit_note';
  invoiceDate: string;
  dueDate: string | null;
  currency: string;
  netCents: number;
  vatRate: number | null;
  vatCents: number;
  grossCents: number;
  description: string | null;
  status: 'open' | 'corrected';
}

export interface InvoiceRowResult {
  record: InvoiceRecord | null;
  rejects: { field: string; message: string; rawValue: string | null }[];
}

export function parseInvoiceRow(cells: Record<string, string>): InvoiceRowResult {
  const get = (key: string) => (cells[key] ?? '').normalize('NFC').trim();
  const rejects: InvoiceRowResult['rejects'] = [];
  const reject = (field: string, message: string, rawValue: string) =>
    rejects.push({ field, message: `${message} Row was not imported.`, rawValue: rawValue || null });

  const invoiceNo = get('rechnungsnr');
  const partnerNo = get('partnernr');
  if (!invoiceNo) reject('rechnungsnr', 'Invoice number is empty.', invoiceNo);
  if (!partnerNo) reject('partnernr', 'Partner number is empty.', partnerNo);

  const invoiceDateRaw = get('datum');
  const invoiceDate = parseDate(invoiceDateRaw);
  if (!invoiceDate.ok) reject('datum', invoiceDate.message, invoiceDateRaw);

  const dueDateRaw = get('faellig');
  const dueDate = dueDateRaw ? parseDate(dueDateRaw) : null;
  if (dueDate && !dueDate.ok) reject('faellig', dueDate.message, dueDateRaw);

  const currencyRaw = get('waehrung');
  const currency = currencyRaw.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) reject('waehrung', 'Currency must be a three-letter code.', currencyRaw);

  const netRaw = get('netto');
  const net = parseMoneyToCents(netRaw);
  if (!net.ok) reject('netto', net.message, netRaw);

  const vatRateRaw = get('ust_satz');
  const vatRate = vatRateRaw ? parseGermanDecimal(vatRateRaw) : null;
  if (vatRate && (!vatRate.ok || !Number.isFinite(vatRate.value) || vatRate.value < 0)) {
    reject('ust_satz', vatRate.ok ? 'VAT rate must be a finite non-negative number.' : vatRate.message, vatRateRaw);
  }

  const vatRaw = get('ust');
  const vat = parseMoneyToCents(vatRaw);
  if (!vat.ok) reject('ust', vat.message, vatRaw);

  const grossRaw = get('brutto');
  const gross = parseMoneyToCents(grossRaw);
  if (!gross.ok) reject('brutto', gross.message, grossRaw);

  const docTypeRaw = get('art').toLowerCase();
  const docType = docTypeRaw === 'rechnung' ? 'invoice' : docTypeRaw === 'gutschrift' ? 'credit_note' : null;
  if (!docType) reject('art', 'Document type must be "Rechnung" or "Gutschrift".', get('art'));

  const statusRaw = get('status').toLowerCase();
  const status = statusRaw === 'open' || statusRaw === 'corrected' ? statusRaw : null;
  if (!status) reject('status', 'Status must be "open" or "corrected".', get('status'));

  if (
    rejects.length > 0 ||
    !invoiceDate.ok ||
    (dueDate !== null && !dueDate.ok) ||
    !net.ok ||
    (vatRate !== null && !vatRate.ok) ||
    !vat.ok ||
    !gross.ok ||
    !docType ||
    !status
  ) {
    return { record: null, rejects };
  }

  return {
    record: {
      invoiceNo,
      partnerNo,
      docType,
      invoiceDate: invoiceDate.value,
      dueDate: dueDate?.value ?? null,
      currency,
      netCents: net.value,
      vatRate: vatRate?.value ?? null,
      vatCents: vat.value,
      grossCents: gross.value,
      description: get('beschreibung') || null,
      status,
    },
    rejects,
  };
}
