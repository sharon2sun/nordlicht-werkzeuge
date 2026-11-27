import type Database from 'better-sqlite3';
import type { DataKind, PaginatedRows } from '../types';

const PAGE_SIZE = 100;
type PageOrder = 'asc' | 'desc';

interface DataConfig {
  primaryKey: string;
  stableSort: string;
  defaultSort: string;
  allowedSorts: string[];
  query: (search: string) => { sql: string; params: unknown[] };
}

const contains = (column: string) => `instr(lower(${column}), lower(?)) > 0`;

const configs: Record<DataKind, DataConfig> = {
  partners: {
    primaryKey: 'partner_no',
    stableSort: 'partner_no',
    defaultSort: 'created_date',
    allowedSorts: ['created_date'],
    query: (search) => ({
      sql: `SELECT partner_no, partner_type, type_raw, name, country, vat_id, vat_id_raw,
                   vat_status, iban, email, contact_person, city, created_date,
                   source_file, source_row
            FROM partners${search ? ` WHERE ${contains('partner_no')}` : ''}`,
      params: search ? [search] : [],
    }),
  },
  accounts: {
    primaryKey: 'account_no',
    stableSort: 'account_no',
    defaultSort: 'account_no',
    allowedSorts: ['account_no'],
    query: (search) => ({
      sql: `SELECT account_no, name, account_type, source_file, source_row
            FROM accounts${search ? ` WHERE ${contains('account_no')}` : ''}`,
      params: search ? [search] : [],
    }),
  },
  fx_rates: {
    primaryKey: 'rate_date,currency',
    stableSort: 'rate_date, currency',
    defaultSort: 'rate_date',
    allowedSorts: ['rate_date'],
    query: (search) => {
      if (!search) {
        return {
          sql: 'SELECT rate_date, currency, rate, source_file, source_row FROM fx_rates',
          params: [],
        };
      }
      if (search.includes(',')) {
        const [rateDate = '', currency = ''] = search.split(',').map((value) => value.trim());
        return {
          sql: `SELECT rate_date, currency, rate, source_file, source_row
                FROM fx_rates WHERE ${contains('rate_date')} AND ${contains('currency')}`,
          params: [rateDate, currency],
        };
      }
      return {
        sql: `SELECT rate_date, currency, rate, source_file, source_row
              FROM fx_rates WHERE ${contains('rate_date')} OR ${contains('currency')}`,
        params: [search, search],
      };
    },
  },
  invoices: {
    primaryKey: 'invoice_no',
    stableSort: 'invoice_no',
    defaultSort: 'invoice_date',
    allowedSorts: ['invoice_date', 'due_date'],
    query: (search) => ({
      sql: `SELECT invoice_no, partner_no, doc_type, invoice_date, due_date, currency,
                   net_cents, vat_rate, vat_cents, gross_cents, description, status,
                   revision, needs_review, review_reason, reconcile_status, reconcile_reason,
                   source_file, source_row
            FROM invoices${search ? ` WHERE ${contains('invoice_no')}` : ''}`,
      params: search ? [search] : [],
    }),
  },
  bank_transactions: {
    primaryKey: 'tx_id',
    stableSort: 'tx_id',
    defaultSort: 'booking_date',
    allowedSorts: ['booking_date', 'value_date'],
    query: (search) => ({
      sql: `SELECT tx_id, booking_date, value_date, amount_cents, currency,
                   amount_eur_cents, fx_rate, counterparty_name, counterparty_iban,
                   reference, reconcile_status, reconcile_reason, source_file, source_row
            FROM bank_transactions${search ? ` WHERE ${contains('tx_id')}` : ''}`,
      params: search ? [search] : [],
    }),
  },
};

export function getDataPage(
  db: Database.Database,
  kind: string,
  requestedPage: number,
  sort: string | undefined,
  order: PageOrder,
  search: string,
): PaginatedRows<Record<string, unknown>> & { primaryKey: string } {
  if (!(kind in configs)) throw new Error(`Unknown data kind: ${kind}`);
  const config = configs[kind as DataKind];
  const sortKey = sort && config.allowedSorts.includes(sort) ? sort : config.defaultSort;
  const base = config.query(search);
  const countSql = `SELECT COUNT(*) AS count FROM (${base.sql}) AS filtered`;
  const total = Number((db.prepare(countSql).get(...base.params) as { count: number }).count);
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.max(1, requestedPage)), pageCount);
  const direction = order === 'asc' ? 'ASC' : 'DESC';
  const secondarySort = config.stableSort.split(',').map((value) => value.trim()).join(', ');
  const rows = db.prepare(
    `${base.sql} ORDER BY ${sortKey} IS NULL, ${sortKey} ${direction}, ${secondarySort} ${direction} LIMIT ? OFFSET ?`,
  ).all(...base.params, PAGE_SIZE, (page - 1) * PAGE_SIZE) as Record<string, unknown>[];

  return { rows, page, pageSize: PAGE_SIZE, total, primaryKey: config.primaryKey };
}
