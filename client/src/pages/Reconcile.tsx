import { useCallback, useEffect, useState } from 'react';
import type {
  ReconcileOverview,
  ReviewItem,
  SourceRef,
  UnmatchedTransaction,
  UnpaidInvoice,
} from '../../../server/types';

type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: ReconcileOverview };

type Tab = 'review' | 'transactions' | 'invoices';

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('de-DE', { style: 'currency', currency }).format(cents / 100);

const src = (s: SourceRef) => `${s.file}:${s.row}`;

export default function Reconcile() {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [tab, setTab] = useState<Tab | null>(null);

  const refresh = useCallback(async () => {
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

  useEffect(() => { void refresh(); }, [refresh]);

  return (
    <section className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Reconciliation</h1>
          <p className="mt-1 max-w-prose text-muted">
            Bank transactions are matched to invoices by invoice number in the reference, then by IBAN, then by
            amount and date. Every match states its reason. Anything the engine cannot decide waits here for you.
          </p>
        </div>
        <button
          onClick={() => void refresh()}
          className="shrink-0 rounded border border-line bg-white px-3 py-1.5 text-sm font-medium hover:border-ink"
        >
          Refresh
        </button>
      </div>

      {load.state === 'loading' && <p className="text-sm text-muted" aria-live="polite">Loading…</p>}

      {load.state === 'error' && (
        <p role="alert" className="rounded bg-reject-tint px-4 py-3 text-sm text-reject">
          Could not load reconciliation data: {load.message}
        </p>
      )}

      {load.state === 'ready' && (
        <Ready data={load.data} tab={tab ?? defaultTab(load.data)} setTab={setTab} />
      )}
    </section>
  );
}

const defaultTab = (d: ReconcileOverview): Tab =>
  d.reviewItems.length > 0 ? 'review' : d.unmatchedTransactions.length > 0 ? 'transactions' : 'invoices';

function Ready({ data, tab, setTab }: { data: ReconcileOverview; tab: Tab; setTab: (t: Tab) => void }) {
  const s = data.summary;
  if (s.bankTransactions === 0) {
    return (
      <p className="rounded border border-line bg-white px-4 py-6 text-sm text-muted">
        Nothing to reconcile yet. Import the invoice and bank files on the Import page first.
      </p>
    );
  }

  const tabs: { id: Tab; label: string; count: number }[] = [
    { id: 'review', label: 'Needs a decision', count: data.reviewItems.length },
    { id: 'transactions', label: 'Unmatched transactions', count: data.unmatchedTransactions.length },
    { id: 'invoices', label: 'Unpaid invoices', count: data.unpaidInvoices.length },
  ];

  return (
    <>
      <dl className="grid grid-cols-2 gap-4 rounded border border-line bg-white px-4 py-4 text-sm sm:grid-cols-5">
        <Stat label="Bank transactions" value={s.bankTransactions} />
        <Stat label="Matched" value={s.matched} />
        <Stat label="Needs a decision" value={s.needsReview} tone={s.needsReview > 0 ? 'warn' : undefined} />
        <Stat label="Unmatched" value={s.unmatchedTransactions} />
        <Stat label="Unpaid invoices" value={s.unpaidInvoices} />
      </dl>

      <div className="flex gap-2" role="group" aria-label="Lists">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            aria-pressed={tab === t.id}
            className={`rounded border px-3 py-1.5 text-sm ${
              tab === t.id ? 'border-aurora bg-aurora-tint font-medium text-aurora-dark' : 'border-line bg-white text-muted hover:border-ink hover:text-ink'
            }`}
          >
            {t.label} <span className="num">({t.count})</span>
          </button>
        ))}
      </div>

      {tab === 'review' && <ReviewTable items={data.reviewItems} />}
      {tab === 'transactions' && <TransactionTable rows={data.unmatchedTransactions} />}
      {tab === 'invoices' && <InvoiceTable rows={data.unpaidInvoices} />}
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'warn' }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className={`num text-lg font-semibold ${tone === 'warn' ? 'text-warn' : ''}`}>{value.toLocaleString('en-US')}</dd>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="rounded border border-line bg-white px-4 py-6 text-sm text-muted">{children}</p>;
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

function ReviewTable({ items }: { items: ReviewItem[] }) {
  if (items.length === 0) return <Empty>No open decisions. Every conflict was resolved by the ordering rules.</Empty>;
  return (
    <Table head={['Type', 'Key', 'Why it needs a decision', 'Stored record', 'Competing record']}>
      {items.map((i) => (
        <tr key={`${i.kind}-${i.key}-${src(i.source)}`} className="align-top">
          <td className="px-4 py-2">
            <span className="rounded bg-warn-tint px-1.5 py-0.5 text-xs font-medium text-warn">
              {i.kind === 'invoice_conflict' ? 'Invoice conflict' : 'Weak match'}
            </span>
          </td>
          <td className="px-4 py-2 font-mono text-xs">{i.key}</td>
          <td className="px-4 py-2">{i.reason}</td>
          <td className="px-4 py-2 font-mono text-xs">{src(i.source)}</td>
          <td className="px-4 py-2 font-mono text-xs">{i.competing ? src(i.competing) : '—'}</td>
        </tr>
      ))}
    </Table>
  );
}

function TransactionTable({ rows }: { rows: UnmatchedTransaction[] }) {
  if (rows.length === 0) return <Empty>Every bank transaction has a match.</Empty>;
  return (
    <Table head={['Date', 'Amount', 'Counterparty', 'IBAN', 'Reference', 'Source']}>
      {rows.map((t) => (
        <tr key={t.txId} className="align-top">
          <td className="num px-4 py-2">{t.bookingDate}</td>
          <td className="num whitespace-nowrap px-4 py-2 text-right">{money(t.amountCents, t.currency)}</td>
          <td className="px-4 py-2">{t.counterparty ?? <span className="text-muted">(empty)</span>}</td>
          <td className="px-4 py-2 font-mono text-xs">{t.iban ?? <span className="text-muted">(empty)</span>}</td>
          <td className="px-4 py-2">{t.reference ?? <span className="text-muted">(empty)</span>}</td>
          <td className="px-4 py-2 font-mono text-xs">{src(t.source)}</td>
        </tr>
      ))}
    </Table>
  );
}

function InvoiceTable({ rows }: { rows: UnpaidInvoice[] }) {
  if (rows.length === 0) return <Empty>No unpaid invoices.</Empty>;
  return (
    <Table head={['Invoice', 'Partner', 'Invoice date', 'Due', 'Amount', 'Status', 'Source']}>
      {rows.map((v) => (
        <tr key={v.invoiceNo} className="align-top">
          <td className="px-4 py-2 font-mono text-xs">{v.invoiceNo}</td>
          <td className="px-4 py-2 font-mono text-xs">{v.partnerNo ?? '—'}</td>
          <td className="num px-4 py-2">{v.invoiceDate}</td>
          <td className="num px-4 py-2">{v.dueDate ?? '—'}</td>
          <td className="num whitespace-nowrap px-4 py-2 text-right">{money(v.amountCents, v.currency)}</td>
          <td className="px-4 py-2">{v.status}</td>
          <td className="px-4 py-2 font-mono text-xs">{src(v.source)}</td>
        </tr>
      ))}
    </Table>
  );
}