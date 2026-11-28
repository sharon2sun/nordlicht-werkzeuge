import { useCallback, useEffect, useState } from 'react';
import type {
  MatchedReconciliation,
  MatchedReconciliationDetails,
  PaginatedRows,
  ReconcileDashboard,
  SourceRef,
  UnmatchedTransaction,
  UnpaidInvoice,
} from '../../../server/types';

type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: ReconcileDashboard };
type PageLoad<T> =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: PaginatedRows<T> };
type MatchDetailsLoad =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: MatchedReconciliationDetails };

type Tab = 'transactions' | 'invoices' | 'matched';
type MatchAnchor =
  | { kind: 'transaction'; transaction: UnmatchedTransaction }
  | { kind: 'invoice'; invoice: UnpaidInvoice };
type MatchCandidate = UnpaidInvoice | UnmatchedTransaction;
type DateOrder = 'asc' | 'desc';

interface DatePagination<T, K extends string> {
  load: PageLoad<T>;
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  sortKey: K;
  order: DateOrder;
  toggleSort: (key: K) => void;
  setPage: (page: number) => void;
  retry: () => void;
}

interface SortableColumn {
  label: string;
  active: boolean;
  order: DateOrder;
  onToggle: () => void;
}

type TableColumn = string | SortableColumn;

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('de-DE', { style: 'currency', currency }).format(cents / 100);

const src = (s: SourceRef) => `${s.file}:${s.row}`;

function useServerPage<T, K extends string>(
  endpoint: string,
  defaultSortKey: NoInfer<K>,
  refreshKey: number,
  extraQuery = '',
): DatePagination<T, K> {
  const [page, setPage] = useState(1);
  const [sortKey, setSortKey] = useState<K>(defaultSortKey);
  const [order, setOrder] = useState<DateOrder>('desc');
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<PageLoad<T>>({ state: 'loading' });

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({
      page: String(page),
      sort: sortKey,
      order,
    });
    new URLSearchParams(extraQuery).forEach((value, key) => params.set(key, value));

    const fetchPage = async () => {
      setLoad({ state: 'loading' });
      try {
        const res = await fetch(`${endpoint}?${params.toString()}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
        const data = json as PaginatedRows<T>;
        if (active) {
          setLoad({ state: 'ready', data });
          if (data.page !== page) setPage(data.page);
        }
      } catch (e) {
        if (active) setLoad({ state: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    };
    void fetchPage();
    return () => { active = false; };
  }, [endpoint, page, sortKey, order, refreshKey, extraQuery, attempt]);

  const toggleSort = (key: K) => {
    setPage(1);
    if (key === sortKey) {
      setOrder((current) => current === 'desc' ? 'asc' : 'desc');
    } else {
      setSortKey(key);
      setOrder('desc');
    }
  };
  const total = load.state === 'ready' ? load.data.total : 0;
  const pageSize = load.state === 'ready' ? load.data.pageSize : 100;

  return {
    load,
    page,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
    total,
    pageSize,
    sortKey,
    order,
    toggleSort,
    setPage,
    retry: () => setAttempt((current) => current + 1),
  };
}

function dateColumn(
  label: string,
  active: boolean,
  order: DateOrder,
  onToggle: () => void,
): SortableColumn {
  return {
    label,
    active,
    order,
    onToggle,
  };
}

export default function Reconcile() {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [tab, setTab] = useState<Tab | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [listRefreshKey, setListRefreshKey] = useState(0);

  const updateDashboard = useCallback((data: ReconcileDashboard) => {
    setLoad({ state: 'ready', data });
    setListRefreshKey((current) => current + 1);
  }, []);

  const loadOverview = useCallback(async () => {
    setLoad({ state: 'loading' });
    try {
      const res = await fetch('/api/reconcile');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      setLoad({ state: 'ready', data: json as ReconcileDashboard });
    } catch (e) {
      setLoad({ state: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  const runReconciliation = useCallback(async () => {
    setRunning(true);
    setRunError(null);
    try {
      const res = await fetch('/api/reconcile', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      updateDashboard(json as ReconcileDashboard);
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }, [updateDashboard]);

  useEffect(() => { void loadOverview(); }, [loadOverview]);

  return (
    <section className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Reconcile</h1>
          <p className="mt-1 max-w-prose text-muted">
            Bank transactions are matched to invoices by invoice number in the reference, then by IBAN, then by
            amount and date. Every match states its reason. Anything the engine cannot decide waits here for you.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            onClick={() => void runReconciliation()}
            disabled={running || load.state === 'loading'}
            className="rounded bg-aurora px-3 py-1.5 text-sm font-semibold text-white hover:bg-aurora-dark disabled:cursor-not-allowed disabled:opacity-50"
          >
            {running ? 'Running…' : 'Run Reconciliation'}
          </button>
        </div>
      </div>

      {runError && (
        <p role="alert" className="rounded bg-reject-tint px-4 py-3 text-sm text-reject">
          Could not run reconciliation: {runError}
        </p>
      )}

      {load.state === 'loading' && <p className="text-sm text-muted" aria-live="polite">Loading…</p>}

      {load.state === 'error' && (
        <div role="alert" className="flex items-center justify-between gap-4 rounded bg-reject-tint px-4 py-3 text-sm text-reject">
          <span>Could not load reconciliation data: {load.message}</span>
          <button
            onClick={() => void loadOverview()}
            className="shrink-0 rounded border border-reject px-3 py-1.5 font-medium hover:bg-white"
          >
            Retry
          </button>
        </div>
      )}

      {load.state === 'ready' && (
        <Ready
          data={load.data}
          tab={tab ?? defaultTab(load.data)}
          setTab={setTab}
          onDashboardChange={updateDashboard}
          listRefreshKey={listRefreshKey}
        />
      )}
    </section>
  );
}

const defaultTab = (d: ReconcileDashboard): Tab =>
  d.summary.unmatchedTransactions > 0 ? 'transactions' : 'invoices';

function Ready({
  data,
  tab,
  setTab,
  onDashboardChange,
  listRefreshKey,
}: {
  data: ReconcileDashboard;
  tab: Tab;
  setTab: (t: Tab) => void;
  onDashboardChange: (data: ReconcileDashboard) => void;
  listRefreshKey: number;
}) {
  const [matchAnchor, setMatchAnchor] = useState<MatchAnchor | null>(null);
  const s = data.summary;

  const tabs: { id: Tab; label: string; count: number }[] = [
    { id: 'transactions', label: 'Transactions needing an invoice', count: s.unmatchedTransactions },
    { id: 'invoices', label: 'Invoices awaiting payment', count: s.unpaidInvoices },
    { id: 'matched', label: 'Matched', count: s.matchedReconciliations },
  ];

  return (
    <>
      <dl className="grid grid-cols-2 gap-4 rounded border border-line bg-white px-4 py-4 text-sm sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Partners" value={s.partners} />
        <Stat label="Accounts" value={s.accounts} />
        <Stat label="FX rates" value={s.fxRates} />
        <Stat label="Total invoices" value={s.invoices} />
        <Stat label="Total bank transactions" value={s.bankTransactions} />
      </dl>

      {s.bankTransactions === 0 && (
        <p className="rounded border border-line bg-white px-4 py-6 text-sm text-muted">
          No bank transactions are available yet. Import the bank file to start reconciliation.
        </p>
      )}

      <div className="grid w-full grid-cols-3 gap-2" role="group" aria-label="Reconciliation lists">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            aria-pressed={tab === t.id}
            className={`w-full rounded border px-3 py-2 text-sm ${
              tab === t.id ? 'border-aurora bg-aurora-tint font-medium text-aurora-dark' : 'border-line bg-white text-muted hover:border-ink hover:text-ink'
            }`}
          >
            {t.label} <span className="num">({t.count})</span>
          </button>
        ))}
      </div>

      {tab === 'transactions' && (
        <TransactionTable
          refreshKey={listRefreshKey}
          onMatch={(transaction) => setMatchAnchor({ kind: 'transaction', transaction })}
        />
      )}
      {tab === 'invoices' && (
        <InvoiceTable
          refreshKey={listRefreshKey}
          onMatch={(invoice) => setMatchAnchor({ kind: 'invoice', invoice })}
        />
      )}
      {tab === 'matched' && <MatchedTab refreshKey={listRefreshKey} />}
      {matchAnchor && (
        <ManualMatchDialog
          anchor={matchAnchor}
          refreshKey={listRefreshKey}
          onClose={() => setMatchAnchor(null)}
          onConfirmed={(overview) => {
            setMatchAnchor(null);
            onDashboardChange(overview);
          }}
        />
      )}
    </>
  );
}

function Stat({ label, value, hint, tone }: { label: string; value: number; hint?: string; tone?: 'warn' }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className={`num text-lg font-semibold ${tone === 'warn' ? 'text-warn' : ''}`}>{value.toLocaleString('en-US')}</dd>
      {hint && <dd className="mt-1 text-xs text-muted">{hint}</dd>}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="rounded border border-line bg-white px-4 py-6 text-sm text-muted">{children}</p>;
}

function PaginationControls({
  page,
  pageCount,
  pageSize,
  total,
  onPageChange,
}: {
  page: number;
  pageCount: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
}) {
  const firstRow = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const lastRow = Math.min(page * pageSize, total);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
      <p className="text-muted" aria-live="polite">
        Showing {firstRow}–{lastRow} of {total}
      </p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onPageChange(page - 1)}
          disabled={page <= 1}
          className="rounded border border-line bg-white px-3 py-1.5 hover:border-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          Previous
        </button>
        <span className="num text-muted">Page {page} of {pageCount}</span>
        <button
          type="button"
          onClick={() => onPageChange(page + 1)}
          disabled={page >= pageCount}
          className="rounded border border-line bg-white px-3 py-1.5 hover:border-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          Next
        </button>
      </div>
    </div>
  );
}

function MatchedTab({ refreshKey }: { refreshKey: number }) {
  const [activeMatchId, setActiveMatchId] = useState<number | null>(null);
  const [search, setSearch] = useState('');
  const searchTerms = search.split(',').map((term) => term.trim()).filter(Boolean);
  const searchParams = new URLSearchParams();
  if (searchTerms.length > 0) searchParams.set('search', searchTerms.join(','));
  const pagination = useServerPage<MatchedReconciliation, 'bookingDate' | 'invoiceDate' | 'matchedDate'>(
    '/api/reconcile/matched',
    'matchedDate',
    refreshKey,
    searchParams.toString(),
  );
  const searchControl = (
    <MatchedSearch
      value={search}
      onChange={(value) => {
        setSearch(value);
        pagination.setPage(1);
      }}
    />
  );
  if (pagination.load.state === 'loading') {
    return (
      <div className="space-y-4">
        {searchControl}
        <p className="text-sm text-muted" aria-live="polite">Loading matched reconciliations…</p>
      </div>
    );
  }
  if (pagination.load.state === 'error') {
    return (
      <div className="space-y-4">
        {searchControl}
        <div role="alert" className="flex items-center justify-between gap-4 rounded bg-reject-tint px-4 py-3 text-sm text-reject">
          <span>Could not load matches: {pagination.load.message}</span>
          <button type="button" onClick={pagination.retry} className="shrink-0 rounded border border-reject px-3 py-1.5 font-medium hover:bg-white">
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (pagination.total === 0) {
    return (
      <div className="space-y-4">
        {searchControl}
        <Empty>{searchTerms.length > 0 ? 'No matched records match your search.' : 'No matched reconciliations yet.'}</Empty>
      </div>
    );
  }
  const rows = pagination.load.data.rows;

  return (
    <div className="space-y-4">
      {searchControl}
      <Table head={[
        'Transaction',
        dateColumn(
          'Booking date',
          pagination.sortKey === 'bookingDate',
          pagination.order,
          () => pagination.toggleSort('bookingDate'),
        ),
        'Transaction amount',
        'Counterparty',
        'Invoice',
        dateColumn(
          'Invoice date',
          pagination.sortKey === 'invoiceDate',
          pagination.order,
          () => pagination.toggleSort('invoiceDate'),
        ),
        'Invoice amount',
        'Method',
        'Explanation',
        dateColumn(
          'Matched at',
          pagination.sortKey === 'matchedDate',
          pagination.order,
          () => pagination.toggleSort('matchedDate'),
        ),
      ]}>
        {rows.map((match) => (
          <tr
            key={match.id}
            tabIndex={0}
            aria-label={`View details for ${match.invoiceNo} and ${match.txId}`}
            onClick={() => setActiveMatchId(match.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setActiveMatchId(match.id);
              }
            }}
            className="align-top cursor-pointer hover:bg-aurora-tint focus-visible:outline focus-visible:outline-2 focus-visible:outline-aurora"
          >
            <td className="px-4 py-2 font-mono text-xs">{match.txId}</td>
            <td className="num whitespace-nowrap px-4 py-2">{match.bookingDate}</td>
            <td className="num whitespace-nowrap px-4 py-2 text-right">{money(match.transactionAmountCents, match.transactionCurrency)}</td>
            <td className="px-4 py-2">{match.counterparty ?? <span className="text-muted">(empty)</span>}</td>
            <td className="px-4 py-2 font-mono text-xs">{match.invoiceNo}</td>
            <td className="num whitespace-nowrap px-4 py-2">{match.invoiceDate}</td>
            <td className="num whitespace-nowrap px-4 py-2 text-right">{money(match.invoiceAmountCents, match.invoiceCurrency)}</td>
            <td className="px-4 py-2">{match.method}</td>
            <td className="min-w-64 px-4 py-2">{match.explanation}</td>
            <td className="num whitespace-nowrap px-4 py-2">{match.createdAt}</td>
          </tr>
        ))}
      </Table>
      <PaginationControls
        page={pagination.page}
        pageCount={pagination.pageCount}
        pageSize={pagination.pageSize}
        total={pagination.total}
        onPageChange={pagination.setPage}
      />
      {activeMatchId !== null && (
        <MatchedDetailsDialog matchId={activeMatchId} onClose={() => setActiveMatchId(null)} />
      )}
    </div>
  );
}

function MatchedSearch({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="block text-sm font-medium">
      Search by invoice number or transaction ID
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="e.g. INV-001, TX-001"
        className="mt-1 block w-full rounded border border-line px-3 py-2 font-normal"
      />
      <span className="mt-1 block text-xs font-normal text-muted">
        Partial matches ignore case. Separate multiple IDs with commas.
      </span>
    </label>
  );
}

function MatchedDetailsDialog({ matchId, onClose }: { matchId: number; onClose: () => void }) {
  const [load, setLoad] = useState<MatchDetailsLoad>({ state: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const fetchDetails = async () => {
      setLoad({ state: 'loading' });
      try {
        const res = await fetch(`/api/reconcile/matched/${matchId}`, { signal: controller.signal });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
        if (active) setLoad({ state: 'ready', data: json as MatchedReconciliationDetails });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        if (active) setLoad({ state: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    };
    void fetchDetails();
    return () => {
      active = false;
      controller.abort();
    };
  }, [matchId]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="matched-details-title"
        className="flex h-[min(44rem,calc(100dvh-2rem))] w-full max-w-6xl min-h-0 flex-col gap-4 overflow-hidden rounded border border-line bg-white p-5 shadow-xl"
      >
        <header className="shrink-0">
          <h2 id="matched-details-title" className="text-lg font-semibold">Matched record details</h2>
          <p className="mt-1 text-sm text-muted">Related invoices and bank transactions</p>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
          {load.state === 'loading' && (
            <p className="py-6 text-sm text-muted" aria-live="polite">Loading matched records...</p>
          )}
          {load.state === 'error' && (
            <p role="alert" className="rounded bg-reject-tint px-4 py-3 text-sm text-reject">
              Could not load matched records: {load.message}
            </p>
          )}
          {load.state === 'ready' && (
            <>
              <section className="rounded border border-line bg-white px-4 py-3">
                <h3 className="font-semibold">Reason</h3>
                <p className="mt-1 text-sm text-muted">{load.data.reason}</p>
              </section>
              <section>
                <h3 className="mb-2 font-semibold">Invoices ({load.data.invoices.length})</h3>
                <div className="overflow-x-auto rounded border border-line">
                  <table className="min-w-max w-full text-left text-sm">
                    <thead className="border-b border-line text-muted">
                      <tr>
                        {['Invoice no.', 'Partner no.', 'Invoice date', 'Due date', 'Gross / Currency', 'Type · Status · Description', 'Source'].map((heading) => (
                          <th key={heading} className="whitespace-nowrap px-3 py-2 font-medium">{heading}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {load.data.invoices.map((invoice) => (
                        <tr key={invoice.invoiceNo} className="align-top">
                          <td className="px-3 py-2 font-mono text-xs">{invoice.invoiceNo}</td>
                          <td className="px-3 py-2 font-mono text-xs">{invoice.partnerNo}</td>
                          <td className="whitespace-nowrap px-3 py-2">{invoice.invoiceDate}</td>
                          <td className="whitespace-nowrap px-3 py-2">{invoice.dueDate ?? '—'}</td>
                          <td className="num whitespace-nowrap px-3 py-2 text-right">{money(invoice.amountCents, invoice.currency)}</td>
                          <td className="max-w-xs whitespace-normal break-words px-3 py-2">
                            {invoice.docType === 'credit_note' ? 'Credit note' : 'Invoice'} · {invoice.status} · {invoice.description ?? '—'}
                          </td>
                          <td className="px-3 py-2 font-mono text-xs">{src(invoice.source)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section>
                <h3 className="mb-2 font-semibold">Bank transactions ({load.data.transactions.length})</h3>
                <div className="overflow-x-auto rounded border border-line">
                  <table className="min-w-max w-full text-left text-sm">
                    <thead className="border-b border-line text-muted">
                      <tr>
                        {['Transaction ID', 'Booking date', 'Value date', 'Amount / Currency', 'Counterparty', 'Reference', 'Source'].map((heading) => (
                          <th key={heading} className="whitespace-nowrap px-3 py-2 font-medium">{heading}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {load.data.transactions.map((transaction) => (
                        <tr key={transaction.txId} className="align-top">
                          <td className="px-3 py-2 font-mono text-xs">{transaction.txId}</td>
                          <td className="whitespace-nowrap px-3 py-2">{transaction.bookingDate}</td>
                          <td className="whitespace-nowrap px-3 py-2">{transaction.valueDate ?? '—'}</td>
                          <td className="num whitespace-nowrap px-3 py-2 text-right">{money(transaction.amountCents, transaction.currency)}</td>
                          <td className="max-w-xs whitespace-normal break-words px-3 py-2">
                            {transaction.counterparty ?? '—'} · {transaction.counterpartyType ?? '—'} · {transaction.city ?? '—'} | VAT ID: {transaction.vatId ?? '—'}
                          </td>
                          <td className="max-w-xs whitespace-normal break-words px-3 py-2">{transaction.reference ?? '—'}</td>
                          <td className="px-3 py-2 font-mono text-xs">{src(transaction.source)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
        </div>

        <footer className="flex shrink-0 justify-end border-t border-line pt-3">
          <button type="button" onClick={onClose} className="rounded border border-line px-3 py-1.5 text-sm hover:border-ink">
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}

function Table({ head, children }: { head: TableColumn[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto rounded border border-line bg-white">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-line text-muted">
          <tr>
            {head.map((column, index) => {
              if (typeof column === 'string') {
                return <th key={index} className="px-4 py-2 font-medium">{column}</th>;
              }
              return (
                <th
                  key={index}
                  aria-sort={column.active ? (column.order === 'asc' ? 'ascending' : 'descending') : 'none'}
                  className="px-4 py-2 font-medium"
                >
                  <button
                    type="button"
                    onClick={column.onToggle}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap hover:text-ink"
                    aria-label={`Sort by ${column.label}, currently ${column.active ? column.order === 'asc' ? 'ascending' : 'descending' : 'not sorted'}`}
                  >
                    {column.label}
                    <span className="flex flex-col" aria-hidden="true">
                      <svg
                        viewBox="0 0 16 16"
                        className={`h-3 w-3 ${column.active && column.order === 'asc' ? 'text-aurora' : 'text-muted/40'}`}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M8 13V3m-4 4 4-4 4 4" />
                      </svg>
                      <svg
                        viewBox="0 0 16 16"
                        className={`h-3 w-3 ${column.active && column.order === 'desc' ? 'text-aurora' : 'text-muted/40'}`}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M8 3v10m-4-4 4 4 4-4" />
                      </svg>
                    </span>
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}

function ManualMatchDialog({
  anchor,
  refreshKey,
  onClose,
  onConfirmed,
}: {
  anchor: MatchAnchor;
  refreshKey: number;
  onClose: () => void;
  onConfirmed: (data: ReconcileDashboard) => void;
}) {
  const [selectedCandidates, setSelectedCandidates] = useState<Map<string, MatchCandidate>>(() => new Map());
  const [candidateSearch, setCandidateSearch] = useState('');
  const [explanation, setExplanation] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isTransactionAnchor = anchor.kind === 'transaction';
  const candidateParams = new URLSearchParams();
  if (isTransactionAnchor) candidateParams.set('eligibleOnly', 'true');
  const searchTerms = candidateSearch.split(',').map((term) => term.trim()).filter(Boolean);
  if (searchTerms.length > 0) candidateParams.set('search', searchTerms.join(','));
  const pagination = useServerPage<
    UnpaidInvoice | UnmatchedTransaction,
    'invoiceDate' | 'dueDate' | 'bookingDate'
  >(
    isTransactionAnchor ? '/api/reconcile/unpaid' : '/api/reconcile/unmatched',
    isTransactionAnchor ? 'invoiceDate' : 'bookingDate',
    refreshKey,
    candidateParams.toString(),
  );
  const candidates = pagination.load.state === 'ready' ? pagination.load.data.rows : [];
  const selectedCount = selectedCandidates.size;

  const addCandidate = (candidate: MatchCandidate) => {
    const id = 'invoiceNo' in candidate ? candidate.invoiceNo : candidate.txId;
    setSelectedCandidates((current) => new Map(current).set(id, candidate));
  };
  const removeCandidate = (id: string) => {
    setSelectedCandidates((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  };

  const confirm = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selectedCount === 0) return;
    const selectedIds = [...selectedCandidates.keys()];
    const txIds = isTransactionAnchor ? [anchor.transaction.txId] : selectedIds;
    const invoiceNos = isTransactionAnchor ? selectedIds : [anchor.invoice.invoiceNo];
    setConfirming(true);
    setError(null);
    try {
      const res = await fetch('/api/reconcile/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txIds, invoiceNos, explanation }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      onConfirmed(json as ReconcileDashboard);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setConfirming(false);
    }
  };

  const anchorText = isTransactionAnchor
    ? `Transaction ${anchor.transaction.txId} · ${money(anchor.transaction.amountCents, anchor.transaction.currency)}`
    : `Invoice ${anchor.invoice.invoiceNo} · ${money(anchor.invoice.amountCents, anchor.invoice.currency)}`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="manual-match-title"
        onSubmit={(event) => void confirm(event)}
        className="flex h-[min(44rem,calc(100dvh-2rem))] w-full max-w-2xl min-h-0 flex-col space-y-4 overflow-hidden rounded border border-line bg-white p-5 shadow-xl"
      >
        <div>
          <h2 id="manual-match-title" className="text-lg font-semibold">Confirm manual match</h2>
          <p className="mt-1 text-sm text-muted">{anchorText}</p>
          <p className="mt-1 text-sm text-muted">
            Select {isTransactionAnchor ? 'one or more invoices' : 'one or more bank transactions'} to match.
          </p>
        </div>
        <label className="block text-sm font-medium">
          Search by {isTransactionAnchor ? 'invoice number' : 'transaction ID'}
          <input
            type="search"
            value={candidateSearch}
            onChange={(event) => {
              setCandidateSearch(event.target.value);
              pagination.setPage(1);
            }}
            placeholder={isTransactionAnchor ? 'e.g. INV-001, INV-002' : 'e.g. TX-001, TX-002'}
            className="mt-1 block w-full rounded border border-line px-3 py-2 font-normal"
          />
          <span className="mt-1 block text-xs font-normal text-muted">
            Partial matches ignore case. Separate multiple IDs with commas.
          </span>
        </label>
        <div className="min-h-0 flex-1 overflow-y-auto rounded border border-line">
          {pagination.load.state === 'loading' ? (
            <p className="px-4 py-5 text-sm text-muted">Loading candidates…</p>
          ) : pagination.load.state === 'error' ? (
            <div className="flex items-center justify-between gap-3 px-4 py-5 text-sm text-reject">
              <span>Could not load candidates: {pagination.load.message}</span>
              <button type="button" onClick={pagination.retry} className="shrink-0 underline">Retry</button>
            </div>
          ) : pagination.total === 0 ? (
            <p className="px-4 py-5 text-sm text-muted">
              {searchTerms.length > 0
                ? `No ${isTransactionAnchor ? 'invoice' : 'transaction'} candidates match your search.`
                : `No ${isTransactionAnchor ? 'unpaid invoices' : 'unmatched transactions'} are available.`}
            </p>
          ) : (
            <ul className="divide-y divide-line">
              {isTransactionAnchor
                ? (candidates as UnpaidInvoice[]).map((invoice) => (
                    <li key={invoice.invoiceNo}>
                      <button
                        type="button"
                        disabled={selectedCandidates.has(invoice.invoiceNo)}
                        onClick={() => addCandidate(invoice)}
                        className="flex w-full items-start gap-3 px-4 py-3 text-left text-sm hover:bg-surface disabled:cursor-default disabled:bg-aurora-tint"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="font-mono">{invoice.invoiceNo}</span>
                          <span className="ml-3 text-muted">{invoice.partnerNo}</span>
                          <span className="float-right num">{money(invoice.amountCents, invoice.currency)}</span>
                          <span className="mt-1 block text-xs text-muted">
                            Invoice date {invoice.invoiceDate} · due {invoice.dueDate ?? '—'}
                          </span>
                          <span className="mt-1 block text-xs text-muted">
                            Type: {invoice.docType === 'credit_note' ? 'Credit note' : 'Invoice'} · Status: {invoice.status}
                          </span>
                          <span className="mt-1 block text-xs text-muted">
                            Description: {invoice.description ?? '—'}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs font-medium text-aurora-dark">
                          {selectedCandidates.has(invoice.invoiceNo) ? 'Selected' : 'Add'}
                        </span>
                      </button>
                    </li>
                  ))
                : (candidates as UnmatchedTransaction[]).map((transaction) => (
                    <li key={transaction.txId}>
                      <button
                        type="button"
                        disabled={selectedCandidates.has(transaction.txId)}
                        onClick={() => addCandidate(transaction)}
                        className="flex w-full items-start gap-3 px-4 py-3 text-left text-sm hover:bg-surface disabled:cursor-default disabled:bg-aurora-tint"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="font-mono">{transaction.txId}</span>
                          <span className="ml-3 num">{money(transaction.amountCents, transaction.currency)}</span>
                          <span className="mt-1 block text-xs text-muted">
                            {transaction.bookingDate} · {transaction.counterparty ?? 'No counterparty'}
                          </span>
                          <span className="mt-1 block text-xs text-muted">
                            Counterparty type: {transaction.counterpartyType ?? '—'} · VAT ID: {transaction.vatId ?? '—'} · City: {transaction.city ?? '—'}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs font-medium text-aurora-dark">
                          {selectedCandidates.has(transaction.txId) ? 'Selected' : 'Add'}
                        </span>
                      </button>
                    </li>
                  ))}
            </ul>
          )}
        </div>
        {pagination.load.state === 'ready' && pagination.total > 0 && (
          <PaginationControls
            page={pagination.page}
            pageCount={pagination.pageCount}
            pageSize={pagination.pageSize}
            total={pagination.total}
            onPageChange={pagination.setPage}
          />
        )}
        {selectedCount > 0 && (
          <section className="shrink-0 rounded border border-line bg-white p-3" aria-label="Selected draft">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold">Selected draft</h3>
              <span className="text-xs text-muted">{selectedCount} selected</span>
            </div>
            <ul className="mt-2 flex max-h-20 flex-wrap gap-2 overflow-y-auto">
              {[...selectedCandidates].map(([id, candidate]) => (
                <li key={id} className="flex max-w-full items-center gap-1 rounded bg-aurora-tint px-2 py-1 text-xs text-aurora-dark">
                  <span className="max-w-64 truncate" title={id}>
                    {'invoiceNo' in candidate
                      ? `${candidate.invoiceNo} · ${money(candidate.amountCents, candidate.currency)}`
                      : `${candidate.txId} · ${money(candidate.amountCents, candidate.currency)}`}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${id} from selected draft`}
                    onClick={() => removeCandidate(id)}
                    className="shrink-0 rounded px-1 font-semibold hover:bg-white"
                  >
                    x
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <label className="block text-sm font-medium">
          Explanation
          <textarea
            autoFocus
            required
            maxLength={2000}
            rows={3}
            value={explanation}
            onChange={(event) => setExplanation(event.target.value)}
            className="mt-1 block w-full rounded border border-line px-3 py-2 font-normal"
            placeholder="Explain why these records belong together."
          />
        </label>
        {error && <p role="alert" className="rounded bg-reject-tint px-3 py-2 text-sm text-reject">{error}</p>}
        <div className="flex justify-between gap-2">
          <p className="self-center text-xs text-muted">{selectedCount} record(s) selected</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={confirming}
              className="rounded border border-line px-3 py-1.5 text-sm hover:border-ink disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={selectedCount === 0 || !explanation.trim() || confirming}
              className="rounded bg-aurora px-3 py-1.5 text-sm font-semibold text-white hover:bg-aurora-dark disabled:cursor-not-allowed disabled:opacity-50"
            >
              {confirming ? 'Confirming…' : 'Confirm match'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

function TransactionTable({
  onMatch,
  refreshKey,
}: {
  onMatch: (transaction: UnmatchedTransaction) => void;
  refreshKey: number;
}) {
  const pagination = useServerPage<UnmatchedTransaction, 'bookingDate'>(
    '/api/reconcile/unmatched',
    'bookingDate',
    refreshKey,
  );
  if (pagination.load.state === 'loading') return <p className="text-sm text-muted" aria-live="polite">Loading unmatched transactions…</p>;
  if (pagination.load.state === 'error') {
    return (
      <div role="alert" className="flex items-center justify-between gap-4 rounded bg-reject-tint px-4 py-3 text-sm text-reject">
        <span>Could not load transactions: {pagination.load.message}</span>
        <button type="button" onClick={pagination.retry} className="shrink-0 rounded border border-reject px-3 py-1.5 font-medium hover:bg-white">
          Retry
        </button>
      </div>
    );
  }
  if (pagination.total === 0) return <Empty>Every bank transaction has a match.</Empty>;
  const rows = pagination.load.data.rows;

  return (
    <>
      <Table head={[
        'Action',
        dateColumn(
          'Booking date',
          pagination.sortKey === 'bookingDate',
          pagination.order,
          () => pagination.toggleSort('bookingDate'),
        ),
        'Amount',
        'Counterparty',
        'IBAN',
        'Reference',
        'Status / note',
        'Source',
      ]}>
        {rows.map((t) => (
          <tr key={t.txId} className="align-top">
            <td className="w-12 px-2 py-2">
              <button
                type="button"
                onClick={() => onMatch(t)}
                aria-label={`Match invoices for ${t.txId}`}
                title="Match invoices"
                className="rounded border border-aurora p-2 text-aurora-dark hover:bg-aurora-tint"
              >
                <MatchIcon />
              </button>
            </td>
            <td className="num px-4 py-2">{t.bookingDate}</td>
            <td className="num whitespace-nowrap px-4 py-2 text-right">{money(t.amountCents, t.currency)}</td>
            <td className="px-4 py-2">{t.counterparty ?? <span className="text-muted">(empty)</span>}</td>
            <td className="px-4 py-2 font-mono text-xs">{t.iban ?? <span className="text-muted">(empty)</span>}</td>
            <td className="px-4 py-2">{t.reference ?? <span className="text-muted">(empty)</span>}</td>
            <td className="px-4 py-2">
              <span className="font-medium">{t.reconcileStatus ?? 'not run'}</span>
              {t.reconcileReason && <p className="mt-1 max-w-xs text-xs text-muted">{t.reconcileReason}</p>}
            </td>
            <td className="px-4 py-2 font-mono text-xs">{src(t.source)}</td>
          </tr>
        ))}
      </Table>
      <PaginationControls
        page={pagination.page}
        pageCount={pagination.pageCount}
        pageSize={pagination.pageSize}
        total={pagination.total}
        onPageChange={pagination.setPage}
      />
    </>
  );
}

function InvoiceTable({
  onMatch,
  refreshKey,
}: {
  onMatch: (invoice: UnpaidInvoice) => void;
  refreshKey: number;
}) {
  const pagination = useServerPage<UnpaidInvoice, 'invoiceDate' | 'dueDate'>(
    '/api/reconcile/unpaid',
    'invoiceDate',
    refreshKey,
  );
  if (pagination.load.state === 'loading') return <p className="text-sm text-muted" aria-live="polite">Loading unpaid invoices…</p>;
  if (pagination.load.state === 'error') {
    return (
      <div role="alert" className="flex items-center justify-between gap-4 rounded bg-reject-tint px-4 py-3 text-sm text-reject">
        <span>Could not load invoices: {pagination.load.message}</span>
        <button type="button" onClick={pagination.retry} className="shrink-0 rounded border border-reject px-3 py-1.5 font-medium hover:bg-white">
          Retry
        </button>
      </div>
    );
  }
  if (pagination.total === 0) return <Empty>No unpaid invoices.</Empty>;
  const rows = pagination.load.data.rows;

  return (
    <>
      <Table head={[
        'Action',
        'Invoice',
        'Partner',
        dateColumn(
          'Invoice date',
          pagination.sortKey === 'invoiceDate',
          pagination.order,
          () => pagination.toggleSort('invoiceDate'),
        ),
        dateColumn(
          'Due',
          pagination.sortKey === 'dueDate',
          pagination.order,
          () => pagination.toggleSort('dueDate'),
        ),
        'Amount',
        'Status',
        'Reconciliation',
        'Source',
      ]}>
        {rows.map((v) => (
          <tr key={v.invoiceNo} className="align-top">
            <td className="w-12 px-2 py-2">
              <button
                type="button"
                onClick={() => onMatch(v)}
                aria-label={`Match transactions for ${v.invoiceNo}`}
                title="Match transactions"
                disabled={v.needsReview}
                className="rounded border border-aurora p-2 text-aurora-dark hover:bg-aurora-tint disabled:cursor-not-allowed disabled:opacity-50"
              >
                <MatchIcon />
              </button>
            </td>
            <td className="px-4 py-2 font-mono text-xs">{v.invoiceNo}</td>
            <td className="px-4 py-2 font-mono text-xs">{v.partnerNo ?? '—'}</td>
            <td className="num px-4 py-2">{v.invoiceDate}</td>
            <td className="num px-4 py-2">{v.dueDate ?? '—'}</td>
            <td className="num whitespace-nowrap px-4 py-2 text-right">{money(v.amountCents, v.currency)}</td>
            <td className="px-4 py-2">{v.status}</td>
            <td className="px-4 py-2">
              {v.needsReview && (
                <>
                  <span className="font-medium text-warn">invoice conflict</span>
                  {v.reviewReason && <p className="mt-1 max-w-xs text-xs text-muted">{v.reviewReason}</p>}
                </>
              )}
              <span className="font-medium">{v.reconcileStatus ?? 'not run'}</span>
              {v.reconcileReason && <p className="mt-1 max-w-xs text-xs text-muted">{v.reconcileReason}</p>}
            </td>
            <td className="px-4 py-2 font-mono text-xs">{src(v.source)}</td>
          </tr>
        ))}
      </Table>
      <PaginationControls
        page={pagination.page}
        pageCount={pagination.pageCount}
        pageSize={pagination.pageSize}
        total={pagination.total}
        onPageChange={pagination.setPage}
      />
    </>
  );
}

function MatchIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4">
      <path strokeLinecap="round" strokeLinejoin="round" d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M14 11a5 5 0 0 0-7.07 0l-3 3A5 5 0 0 0 11 21.07l1.71-1.71" />
    </svg>
  );
}