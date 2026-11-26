import { parseDate } from './csv-de';

/**
 * Row-level rules for partners.csv. Pure: no I/O, no database.
 *
 * Two outcomes per problem, and they are never mixed on one row:
 *  - rejects: the row cannot be stored (nothing is written for it)
 *  - reviews: the row IS stored, but a human should look at it
 * Invalid values are never stored as if they were good: they become NULL and the
 * original text is shown in the review list (VAT keeps its raw text in vat_id_raw).
 */

export interface Issue { field: string; message: string; rawValue: string | null }

export interface PartnerRecord {
  partnerNo: string;
  partnerType: 'customer' | 'supplier';  // derived from the K / L prefix
  typeRaw: string | null;
  name: string;
  country: string | null;
  vatId: string | null;                  // normalised, only when the format is valid
  vatIdRaw: string | null;
  vatStatus: 'valid' | 'invalid' | 'missing';
  iban: string | null;                   // normalised, only when plausible
  email: string | null;
  contactPerson: string | null;
  city: string | null;
  createdDate: string | null;            // ISO
}

export interface PartnerRowResult {
  record: PartnerRecord | null;
  rejects: Issue[];
  reviews: Issue[];
}

const PARTNER_NO = /^[KL]\d+$/;

/* Format checks only. No checksum and no online lookup: all processing stays local. */
const VAT_RULES: Record<string, { pattern: RegExp; hint: string }> = {
  DE: { pattern: /^DE\d{9}$/, hint: 'DE followed by 9 digits' },
};
const VAT_GENERIC = { pattern: /^[A-Z]{2}[A-Z0-9]{2,12}$/, hint: 'a two-letter country code followed by 2 to 12 letters or digits' };

export function checkVatId(raw: string): { valid: boolean; normalized: string; hint: string } {
  const normalized = raw.toUpperCase().replace(/[\s.\-/]/g, '');
  const rule = VAT_RULES[normalized.slice(0, 2)] ?? VAT_GENERIC;
  return { valid: rule.pattern.test(normalized), normalized, hint: rule.hint };
}

/** Structure only (country, check digits, length). The checksum is not enforced because the data is fictional. */
export function normalizeIban(raw: string): { plausible: boolean; normalized: string } {
  const normalized = raw.toUpperCase().replace(/\s/g, '');
  const structural = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(normalized);
  const lengthOk = normalized.startsWith('DE') ? normalized.length === 22 : true;
  return { plausible: structural && lengthOk, normalized };
}

export function parsePartnerRow(cells: Record<string, string>): PartnerRowResult {
  const get = (key: string) => (cells[key] ?? '').normalize('NFC').trim(); // NFC: one form for umlauts
  const rejects: Issue[] = [];
  const reviews: Issue[] = [];

  /* ---- rejects ---- */
  const partnerNo = get('partner_no');
  const name = get('name');
  if (partnerNo === '') {
    rejects.push({ field: 'partner_no', message: 'Partner number is empty.', rawValue: null });
  } else if (!PARTNER_NO.test(partnerNo)) {
    rejects.push({
      field: 'partner_no',
      message: `"${partnerNo}" is not a valid partner number. Expected K (customer) or L (supplier) followed by digits, e.g. K00001.`,
      rawValue: partnerNo,
    });
  }
  if (name === '') rejects.push({ field: 'name', message: 'Name is empty.', rawValue: null });
  if (rejects.length > 0) return { record: null, rejects, reviews };

  /* ---- type: the prefix is authoritative ---- */
  const partnerType = partnerNo.startsWith('K') ? 'customer' : 'supplier';
  const typeRaw = get('type');
  if (typeRaw === '') {
    reviews.push({ field: 'type', message: `Type is empty. Stored as ${partnerType} because of the ${partnerNo[0]} prefix.`, rawValue: null });
  } else if (typeRaw.toLowerCase() !== 'customer' && typeRaw.toLowerCase() !== 'supplier') {
    reviews.push({ field: 'type', message: `Unrecognised type. Stored as ${partnerType} because of the ${partnerNo[0]} prefix.`, rawValue: typeRaw });
  } else if (typeRaw.toLowerCase() !== partnerType) {
    reviews.push({ field: 'type', message: `Type "${typeRaw}" contradicts the ${partnerNo[0]} prefix. Stored as ${partnerType}.`, rawValue: typeRaw });
  }

  /* ---- country ---- */
  const countryRaw = get('country');
  let country: string | null = null;
  if (countryRaw === '') {
    reviews.push({ field: 'country', message: 'Country is empty.', rawValue: null });
  } else if (!/^[A-Za-z]{2}$/.test(countryRaw)) {
    reviews.push({ field: 'country', message: 'Country is not a two-letter code. Stored empty.', rawValue: countryRaw });
  } else {
    country = countryRaw.toUpperCase();
  }

  /* ---- VAT ID ---- */
  const vatRaw = get('vat_id');
  let vatId: string | null = null;
  let vatStatus: PartnerRecord['vatStatus'] = 'missing';
  if (vatRaw === '') {
    reviews.push({ field: 'vat_id', message: 'VAT ID is missing.', rawValue: null });
  } else {
    const v = checkVatId(vatRaw);
    if (v.valid) {
      vatId = v.normalized;
      vatStatus = 'valid';
    } else {
      vatStatus = 'invalid';
      reviews.push({ field: 'vat_id', message: `Not a valid VAT ID. Expected ${v.hint}. Stored empty; original kept.`, rawValue: vatRaw });
    }
  }

  /* ---- IBAN (optional) ---- */
  const ibanRaw = get('iban');
  let iban: string | null = null;
  if (ibanRaw !== '') {
    const i = normalizeIban(ibanRaw);
    if (i.plausible) iban = i.normalized;
    else reviews.push({ field: 'iban', message: 'Not a plausible IBAN. Stored empty, so bank matching by IBAN is not possible for this partner.', rawValue: ibanRaw });
  }

  /* ---- city, comment out, not important ---- */
  // const city = get('city');
  // if (city === '') reviews.push({ field: 'city', message: 'City is empty.', rawValue: null });

  /* ---- created (optional) ---- */
  const createdRaw = get('created');
  let createdDate: string | null = null;
  if (createdRaw !== '') {
    const d = parseDate(createdRaw);
    if (d.ok) createdDate = d.value;
    else reviews.push({ field: 'created', message: `${d.message} Stored without a created date.`, rawValue: createdRaw });
  }

  return {
    record: {
      partnerNo,
      partnerType,
      typeRaw: typeRaw || null,
      name,
      country,
      vatId,
      vatIdRaw: vatRaw || null,
      vatStatus,
      iban,
      email: get('email') || null,
      contactPerson: get('contact_person') || null,
      city: city || null,
      createdDate,
    },
    rejects,
    reviews,
  };
}