import { useCallback, useEffect, useState } from 'react';
import type {
  MatchedReconciliation,
  ReconcileOverview,
  SourceRef,
  UnmatchedTransaction,
  UnpaidInvoice,
} from '../../../server/types';

type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: ReconcileOverview };

type Tab = 'transactions' | 'invoices' | 'matched';
type MatchAnchor =
  | { kind: 'transaction'; transaction: UnmatchedTransaction }
  | { kind: 'invoice'; invoice: UnpaidInvoice };
type DateOrder = 'asc' | 'desc';

const PAGE_SIZE = 100;

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('de-DE', { style: 'currency', currency }).format(cents / 100);

const src = (s: SourceRef) => `${s.file}:${s.row}`;

function useDatePagination<T>(rows: T[], getDate: (row: T) => string) {
  const [page, setPage] = useState(1);
  const [order, setOrder] = useState<DateOrder>('desc');
  const sortedRows = rows.slice().sort((a, b) => {
    const result = getDate(a).localeCompare(getDate(b));
    return order === 'asc' ? result : -result;
  });
  const pageCount = Math.max(1, Math.ceil(sortedRows.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage);
  }, [page, currentPage]);

  return {
    pageRows: sortedRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    page: currentPage,
    pageCount,
    total: sortedRows.length,
    order,
    setOrder,
    setPage,
  };
}

export default function Reconcile() {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [tab, setTab] = useState<Tab | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoad({ state: 'loading' });
    try {
      const res = await fetch('/api/reconcile');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      setLoad({ state: 'ready', data: json as ReconcileOverview });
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
      setLoad({ state: 'ready', data: json as ReconcileOverview });
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }, []);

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
          onOverviewChange={(data) => setLoad({ state: 'ready', data })}
        />
      )}
    </section>
  );
}

const defaultTab = (d: ReconcileOverview): Tab =>
  d.unmatchedTransactions.length > 0 ? 'transactions' : 'invoices';

function Ready({
  data,
  tab,
  setTab,
  onOverviewChange,
}: {
  data: ReconcileOverview;
  tab: Tab;
  setTab: (t: Tab) => void;
  onOverviewChange: (data: ReconcileOverview) => void;
}) {
  const [matchAnchor, setMatchAnchor] = useState<MatchAnchor | null>(null);
  const s = data.summary;

  const tabs: { id: Tab; label: string; count: number }[] = [
    { id: 'transactions', label: 'Unmatched transactions', count: data.unmatchedTransactions.length },
    { id: 'invoices', label: 'Unpaid invoices', count: data.unpaidInvoices.length },
    { id: 'matched', label: 'Matched', count: data.summary.matchedReconciliations },
  ];
  const invoiceConflictCount = data.reviewItems.filter((item) => item.kind === 'invoice_conflict').length;
  const weakMatchCount = data.reviewItems.filter((item) => item.kind === 'weak_match').length;

  return (
    <>
      <dl className="grid grid-cols-2 gap-4 rounded border border-line bg-white px-4 py-4 text-sm sm:grid-cols-4">
        <Stat label="Total Bank transactions" value={s.bankTransactions} />
        <Stat label="Total invoices" value={s.invoices} />
        <Stat label="Matched" value={s.matched} />
        <Stat
          label="Needs a decision"
          value={s.needsReview}
          hint={`${invoiceConflictCount} invoice conflicts + ${weakMatchCount} weak matches`}
          tone={s.needsReview > 0 ? 'warn' : undefined}
        />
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
        <TransactionTable rows={data.unmatchedTransactions} onMatch={(transaction) => setMatchAnchor({ kind: 'transaction', transaction })} />
      )}
      {tab === 'invoices' && (
        <InvoiceTable
          rows={data.unpaidInvoices}
          onMatch={(invoice) => setMatchAnchor({ kind: 'invoice', invoice })}
        />
      )}
      {tab === 'matched' && <MatchedTab />}
      {matchAnchor && (
        <ManualMatchDialog
          anchor={matchAnchor}
          invoices={data.unpaidInvoices}
          transactions={data.unmatchedTransactions}
          onClose={() => setMatchAnchor(null)}
          onConfirmed={(overview) => {
            setMatchAnchor(null);
            onOverviewChange(overview);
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
  total,
  onPageChange,
}: {
  page: number;
  pageCount: number;
  total: number;
  onPageChange: (page: number) => void;
}) {
  const firstRow = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const lastRow = Math.min(page * PAGE_SIZE, total);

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

function DateSortControl({
  label,
  order,
  onChange,
}: {
  label: string;
  order: DateOrder;
  onChange: (order: DateOrder) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <span className="text-muted">{label}</span>
      <select
        value={order}
        onChange={(event) => onChange(event.target.value === 'asc' ? 'asc' : 'desc')}
        className="rounded border border-line bg-white px-2 py-1.5"
      >
        <option value="desc">Descending (newest first)</option>
        <option value="asc">Ascending (oldest first)</option>
      </select>
    </label>
  );
}

type MatchedLoad =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; rows: MatchedReconciliation[] };

function MatchedTab() {
  const [load, setLoad] = useState<MatchedLoad>({ state: 'loading' });
  const rows = load.state === 'ready' ? load.rows : [];
  const pagination = useDatePagination(rows, (match) => match.createdAt);

  useEffect(() => {
    let active = true;
    const fetchMatches = async () => {
      try {
        const res = await fetch('/api/reconcile/matched');
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
        if (active) setLoad({ state: 'ready', rows: json.matches as MatchedReconciliation[] });
      } catch (e) {
        if (active) setLoad({ state: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    };
    void fetchMatches();
    return () => { active = false; };
  }, []);

  if (load.state === 'loading') return <p className="text-sm text-muted" aria-live="polite">Loading matched reconciliations…</p>;
  if (load.state === 'error') {
    return <p role="alert" className="rounded bg-reject-tint px-4 py-3 text-sm text-reject">Could not load matches: {load.message}</p>;
  }
  if (load.rows.length === 0) return <Empty>No matched reconciliations yet.</Empty>;

  return (
    <>
      <DateSortControl
        label="Sort by matched date"
        order={pagination.order}
        onChange={(order) => {
          pagination.setOrder(order);
          pagination.setPage(1);
        }}
      />
      <Table head={['Transaction', 'Booking date', 'Transaction amount', 'Counterparty', 'Invoice', 'Invoice date', 'Invoice amount', 'Method', 'Explanation', 'Matched at']}>
        {pagination.pageRows.map((match) => (
          <tr key={match.id} className="align-top">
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
      <PaginationControls {...pagination} onPageChange={pagination.setPage} />
    </>
  );
}

function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto rounded border border-line bg-white">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-line text-muted">
          <tr>{head.map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}

function ManualMatchDialog({
  anchor,
  invoices,
  transactions,
  onClose,
  onConfirmed,
}: {
  anchor: MatchAnchor;
  invoices: UnpaidInvoice[];
  transactions: UnmatchedTransaction[];
  onClose: () => void;
  onConfirmed: (data: ReconcileOverview) => void;
}) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [explanation, setExplanation] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isTransactionAnchor = anchor.kind === 'transaction';
  const invoiceCandidates = invoices.filter((invoice) => !invoice.needsReview);
  const candidates = isTransactionAnchor ? invoiceCandidates : transactions;
  const selectedCount = selectedIds.size;

  const toggleSelection = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const confirm = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selectedCount === 0) return;
    const txIds = isTransactionAnchor ? [anchor.transaction.txId] : [...selectedIds];
    const invoiceNos = isTransactionAnchor ? [...selectedIds] : [anchor.invoice.invoiceNo];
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
      onConfirmed(json as ReconcileOverview);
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
        className="w-full max-w-2xl space-y-4 rounded border border-line bg-white p-5 shadow-xl"
      >
        <div>
          <h2 id="manual-match-title" className="text-lg font-semibold">Confirm manual match</h2>
          <p className="mt-1 text-sm text-muted">{anchorText}</p>
          <p className="mt-1 text-sm text-muted">
            Select {isTransactionAnchor ? 'one or more invoices' : 'one or more bank transactions'} to match.
          </p>
        </div>
        <div className="max-h-64 overflow-auto rounded border border-line">
          {candidates.length === 0 ? (
            <p className="px-4 py-5 text-sm text-muted">
              No {isTransactionAnchor ? 'unpaid invoices' : 'unmatched transactions'} are available.
            </p>
          ) : (
            <ul className="divide-y divide-line">
              {isTransactionAnchor
                ? (candidates as UnpaidInvoice[]).map((invoice) => (
                    <li key={invoice.invoiceNo}>
                      <label className="flex cursor-pointer items-start gap-3 px-4 py-3 text-sm hover:bg-surface">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(invoice.invoiceNo)}
                          onChange={() => toggleSelection(invoice.invoiceNo)}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="font-mono">{invoice.invoiceNo}</span>
                          <span className="ml-3 text-muted">{invoice.partnerNo}</span>
                          <span className="float-right num">{money(invoice.amountCents, invoice.currency)}</span>
                          <span className="mt-1 block text-xs text-muted">
                            Invoice date {invoice.invoiceDate} · due {invoice.dueDate ?? '—'}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))
                : (candidates as UnmatchedTransaction[]).map((transaction) => (
                    <li key={transaction.txId}>
                      <label className="flex cursor-pointer items-start gap-3 px-4 py-3 text-sm hover:bg-surface">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(transaction.txId)}
                          onChange={() => toggleSelection(transaction.txId)}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="font-mono">{transaction.txId}</span>
                          <span className="ml-3 num">{money(transaction.amountCents, transaction.currency)}</span>
                          <span className="mt-1 block text-xs text-muted">
                            {transaction.bookingDate} · {transaction.counterparty ?? 'No counterparty'}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
            </ul>
          )}
        </div>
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
  rows,
  onMatch,
}: {
  rows: UnmatchedTransaction[];
  onMatch: (transaction: UnmatchedTransaction) => void;
}) {
  const pagination = useDatePagination(rows, (transaction) => transaction.bookingDate);
  if (rows.length === 0) return <Empty>Every bank transaction has a match.</Empty>;
  return (
    <>
      <DateSortControl
        label="Sort by booking date"
        order={pagination.order}
        onChange={(order) => {
          pagination.setOrder(order);
          pagination.setPage(1);
        }}
      />
      <Table head={['Action', 'Date', 'Amount', 'Counterparty', 'IBAN', 'Reference', 'Status / note', 'Source']}>
        {pagination.pageRows.map((t) => (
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
      <PaginationControls {...pagination} onPageChange={pagination.setPage} />
    </>
  );
}

function InvoiceTable({
  rows,
  onMatch,
}: {
  rows: UnpaidInvoice[];
  onMatch: (invoice: UnpaidInvoice) => void;
}) {
  const pagination = useDatePagination(rows, (invoice) => invoice.invoiceDate);
  if (rows.length === 0) return <Empty>No unpaid invoices.</Empty>;
  return (
    <>
      <DateSortControl
        label="Sort by invoice date"
        order={pagination.order}
        onChange={(order) => {
          pagination.setOrder(order);
          pagination.setPage(1);
        }}
      />
      <Table head={['Action', 'Invoice', 'Partner', 'Invoice date', 'Due', 'Amount', 'Status', 'Reconciliation', 'Source']}>
        {pagination.pageRows.map((v) => (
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
      <PaginationControls {...pagination} onPageChange={pagination.setPage} />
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