import { useEffect, useMemo, useState } from 'react';
import type { DataKind, PaginatedRows } from '../../../server/types';

type Order = 'asc' | 'desc';
type Row = Record<string, unknown>;

interface KindConfig {
  label: string;
  primaryKeyLabel: string;
  defaultSort: string;
  dateSorts: Array<{ key: string; label: string }>;
  columns: Array<{
    key: string;
    label: string;
    format?: 'money' | 'boolean' | 'source' | 'invoice_details' | 'counterparty_details' | 'reconciled';
  }>;
}

const KINDS: Array<{ id: DataKind; config: KindConfig }> = [
  {
    id: 'partners',
    config: {
      label: 'Partners',
      primaryKeyLabel: 'partner_no',
      defaultSort: 'created_date',
      dateSorts: [{ key: 'created_date', label: 'Created date' }],
      columns: [
        { key: 'partner_no', label: 'Partner no.' },
        { key: 'partner_type', label: 'Type' },
        { key: 'name', label: 'Name' },
        { key: 'country', label: 'Country' },
        { key: 'vat_id', label: 'VAT ID' },
        { key: 'iban', label: 'IBAN' },
        { key: 'email', label: 'Email' },
        { key: 'created_date', label: 'Created date' },
        { key: 'source_row', label: 'Source' },
      ],
    },
  },
  {
    id: 'accounts',
    config: {
      label: 'Accounts',
      primaryKeyLabel: 'account_no',
      defaultSort: 'account_no',
      dateSorts: [],
      columns: [
        { key: 'account_no', label: 'Account no.' },
        { key: 'name', label: 'Name' },
        { key: 'account_type', label: 'Type' },
        { key: 'source_row', label: 'Source' },
      ],
    },
  },
  {
    id: 'fx_rates',
    config: {
      label: 'FX rates',
      primaryKeyLabel: 'rate_date',
      defaultSort: 'rate_date',
      dateSorts: [{ key: 'rate_date', label: 'Rate date' }],
      columns: [
        { key: 'rate_date', label: 'Rate date' },
        { key: 'currency', label: 'Currency' },
        { key: 'rate', label: 'Rate' },
        { key: 'source_row', label: 'Source' },
      ],
    },
  },
  {
    id: 'invoices',
    config: {
      label: 'Invoices',
      primaryKeyLabel: 'invoice_no',
      defaultSort: 'invoice_date',
      dateSorts: [
        { key: 'invoice_date', label: 'Invoice date' },
        { key: 'due_date', label: 'Due date' },
      ],
      columns: [
        { key: 'reconcile_status', label: 'Reconciled', format: 'reconciled' },
        { key: 'invoice_no', label: 'Invoice no.' },
        { key: 'partner_no', label: 'Partner no.' },
        { key: 'invoice_date', label: 'Invoice date' },
        { key: 'due_date', label: 'Due date' },
        { key: 'gross_cents', label: 'Gross / Currency', format: 'money' },
        { key: 'invoice_details', label: 'Type · Status · Description', format: 'invoice_details' },
        { key: 'source_row', label: 'Source' },
      ],
    },
  },
  {
    id: 'bank_transactions',
    config: {
      label: 'Bank transactions',
      primaryKeyLabel: 'tx_id',
      defaultSort: 'booking_date',
      dateSorts: [
        { key: 'booking_date', label: 'Booking date' },
        { key: 'value_date', label: 'Value date' },
      ],
      columns: [
        { key: 'reconcile_status', label: 'Reconciled', format: 'reconciled' },
        { key: 'tx_id', label: 'Transaction ID' },
        { key: 'booking_date', label: 'Booking date' },
        { key: 'value_date', label: 'Value date' },
        { key: 'amount_cents', label: 'Amount / Currency', format: 'money' },
        { key: 'counterparty_name', label: 'Counterparty', format: 'counterparty_details' },
        { key: 'reference', label: 'Reference' },
        { key: 'source_row', label: 'Source' },
      ],
    },
  },
];

function display(
  row: Row,
  key: string,
  format?: 'money' | 'boolean' | 'source' | 'invoice_details' | 'counterparty_details' | 'reconciled',
) {
  if (format === 'invoice_details') {
    const type = row.doc_type === 'credit_note' ? 'Credit note' : 'Invoice';
    return `${type} · ${String(row.status ?? '—')} · ${String(row.description ?? '—')}`;
  }
  if (format === 'counterparty_details') {
    const name = String(row.counterparty_name ?? '—');
    const type = String(row.counterparty_type ?? '—');
    const vatId = String(row.counterparty_vat_id ?? '—');
    const city = String(row.counterparty_city ?? '—');
    return `${name} · ${type} · ${city} | VAT ID: ${vatId}`;
  }
  const value = row[key];
  if (key === 'source_row') {
    return `${String(row.source_file ?? '')}:${String(row.source_row ?? '')}`;
  }
  if (value === null || value === undefined || value === '') return '—';
  if (format === 'boolean') return value === 1 || value === true ? 'Yes' : 'No';
  if (format === 'money') {
    const cents = Number(value);
    const currency = String(row.currency ?? '');
    return `${(cents / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ''}`;
  }
  return String(value);
}

function ReconciledIcon() {
  return (
    <svg
      role="img"
      aria-label="Reconciled"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      className="mx-auto h-4 w-4 text-green-600"
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="m4 10 4 4 8-8" />
    </svg>
  );
}

export default function DataBrowser() {
  const [kind, setKind] = useState<DataKind>('partners');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState('created_date');
  const [order, setOrder] = useState<Order>('desc');
  const [data, setData] = useState<PaginatedRows<Row> | null>(null);
  const [counts, setCounts] = useState<Partial<Record<DataKind, number>>>({});
  const [error, setError] = useState<string | null>(null);
  const [countsError, setCountsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const active = useMemo(() => KINDS.find((item) => item.id === kind)!.config, [kind]);

  useEffect(() => {
    setSearch('');
    setPage(1);
    setSort(active.defaultSort);
    setOrder('desc');
  }, [kind, active.defaultSort]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ page: String(page), sort, order, search });
    setLoading(true);
    setError(null);
    fetch(`/api/data/${kind}?${params.toString()}`, { signal: controller.signal })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
        setData(json as PaginatedRows<Row>);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [kind, page, sort, order, search]);

  useEffect(() => {
    const controller = new AbortController();
    setCountsError(null);
    Promise.all(KINDS.map(async ({ id }) => {
      const res = await fetch(`/api/data/${id}?page=1`, { signal: controller.signal });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      return [id, (json as PaginatedRows<Row>).total] as const;
    }))
      .then((entries) => {
        if (controller.signal.aborted) return;
        const totals: Partial<Record<DataKind, number>> = {};
        entries.forEach(([id, total]) => { totals[id] = total; });
        setCounts(totals);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setCountsError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, []);

  const toggleSort = (key: string) => {
    setPage(1);
    if (sort === key) setOrder((current) => current === 'desc' ? 'asc' : 'desc');
    else {
      setSort(key);
      setOrder('desc');
    }
  };

  const pageCount = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const firstRow = data && data.total ? (data.page - 1) * data.pageSize + 1 : 0;
  const lastRow = data ? Math.min(data.page * data.pageSize, data.total) : 0;

  return (
    <section className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">Uploaded data</h1>
        <p className="mt-1 text-sm text-muted">Browse persisted rows by entity.</p>
      </div>

      <div className="grid grid-cols-5 gap-1 rounded border border-line bg-white p-1" role="tablist" aria-label="Data entity">
        {KINDS.map(({ id, config }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={kind === id}
            onClick={() => setKind(id)}
            className={`w-full min-w-0 rounded px-1.5 py-2 text-center text-xs leading-tight sm:text-sm ${kind === id ? 'bg-aurora-tint font-medium text-aurora-dark' : 'text-muted hover:text-ink'}`}
          >
            <span className="block">{config.label}</span>
            <span className="mt-1 block text-xs">{counts[id] ?? '…'}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-end justify-between gap-3">
        <label className="block min-w-72">
          <span className="mb-1 block text-xs font-medium text-muted">Search primary key (case-insensitive, partial match): {active.primaryKeyLabel}</span>
          <input
            type="search"
            value={search}
            onChange={(event) => { setSearch(event.target.value); setPage(1); }}
            placeholder={`Enter ${active.primaryKeyLabel}`}
            className="w-full rounded border border-line bg-white px-3 py-2 text-sm"
          />
        </label>
        {loading && <span className="text-sm text-muted">Loading…</span>}
      </div>

      {error && <p role="alert" className="rounded bg-reject-tint px-4 py-3 text-sm text-reject">{error}</p>}
      {countsError && <p role="alert" className="rounded bg-reject-tint px-4 py-3 text-sm text-reject">Unable to load tab counts: {countsError}</p>}

      <div className="overflow-x-auto rounded border border-line bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line text-muted">
            <tr>
              {active.columns.map((column) => {
                const dateSort = active.dateSorts.find((item) => item.key === column.key);
                if (dateSort) {
                  const activeSort = sort === dateSort.key;
                  return (
                    <th key={column.key} aria-sort={activeSort ? (order === 'asc' ? 'ascending' : 'descending') : 'none'} className="px-3 py-2 font-medium">
                      <button type="button" onClick={() => toggleSort(dateSort.key)} className="inline-flex gap-1 whitespace-nowrap hover:text-ink">
                        {dateSort.label}
                        {activeSort ? (order === 'asc' ? ' ↑' : ' ↓') : ' ↕'}
                      </button>
                    </th>
                  );
                }
                return <th key={column.key} className="px-3 py-2 font-medium whitespace-nowrap">{column.label}</th>;
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data?.rows.map((row, index) => (
              <tr key={index} className="align-top">
                {active.columns.map((column) => (
                  <td
                    key={column.key}
                    className={`px-3 py-2 ${column.format === 'money' ? 'num text-right' : ''} ${
                      column.format === 'reconciled' ? 'text-center' : ''
                    } ${
                      column.format === 'invoice_details' || column.format === 'counterparty_details'
                        ? 'max-w-xs whitespace-normal break-words'
                        : ''
                    }`}
                  >
                    {column.format === 'reconciled'
                      ? (row.reconcile_status === 'success' ? <ReconciledIcon /> : null)
                      : display(row, column.key, column.format)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {data && data.rows.length === 0 && <p className="px-4 py-8 text-center text-sm text-muted">No rows found.</p>}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <p className="text-muted">Showing {firstRow}–{lastRow} of {data?.total ?? 0}</p>
        <div className="flex items-center gap-2">
          <button type="button" disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))} className="rounded border border-line px-3 py-1.5 disabled:opacity-40">Previous</button>
          <span className="text-muted">Page {data?.page ?? page} of {pageCount}</span>
          <button type="button" disabled={!data || page >= pageCount} onClick={() => setPage((current) => current + 1)} className="rounded border border-line px-3 py-1.5 disabled:opacity-40">Next</button>
        </div>
      </div>
    </section>
  );
}
