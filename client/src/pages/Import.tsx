import { useState } from 'react';
import { IMPORT_STEPS, type FileKind, type ImportResult, type ImportStep, type RowError } from '../../../server/types';

type ResultsByKind = Partial<Record<FileKind, ImportResult[]>>;

const STATUS_LABEL: Record<ImportResult['status'], string> = {
  imported: 'Imported',
  skipped_duplicate: 'Skipped (already imported)',
  failed: 'Rejected',
};
const STATUS_STYLE: Record<ImportResult['status'], string> = {
  imported: 'bg-aurora-tint text-aurora-dark',
  skipped_duplicate: 'bg-warn-tint text-warn',
  failed: 'bg-reject-tint text-reject',
};

export default function Import() {
  const [results, setResults] = useState<ResultsByKind>({});
  const [busyKind, setBusyKind] = useState<FileKind | null>(null);
  const [errors, setErrors] = useState<Partial<Record<FileKind, string>>>({});

  async function upload(step: ImportStep, files: File[]) {
    if (files.length === 0) return;
    setBusyKind(step.kind);
    setErrors((p) => ({ ...p, [step.kind]: undefined }));
    try {
      const body = new FormData();
      body.append('kind', step.kind); // declared by the button, not guessed from the file name
      files.forEach((f) => body.append('files', f));
      const res = await fetch('/api/import', { method: 'POST', body });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Upload failed (${res.status})`);
      setResults((p) => ({ ...p, [step.kind]: json.results as ImportResult[] }));
    } catch (e) {
      setErrors((p) => ({ ...p, [step.kind]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusyKind(null);
    }
  }

  return (
    <section className="space-y-8">
      <div>
        <h1 className="text-xl font-semibold">Import legacy data</h1>
      </div>

      <ol className="space-y-4">
        {IMPORT_STEPS.map((step) => (
          <StepCard
            key={step.kind}
            step={step}
            results={results[step.kind] ?? []}
            busy={busyKind === step.kind}
            locked={busyKind !== null}
            error={errors[step.kind]}
            onPick={(files) => void upload(step, files)}
          />
        ))}
      </ol>
      <ImportRules />
    </section>
  );
}

/** Overall state of a step from its latest upload. */
function stepStatus(results: ImportResult[]): ImportResult['status'] | null {
  if (results.length === 0) return null;
  if (results.some((r) => r.status === 'failed')) return 'failed';
  if (results.some((r) => r.status === 'imported')) return 'imported';
  return 'skipped_duplicate';
}

function StepCard(props: {
  step: ImportStep;
  results: ImportResult[];
  busy: boolean;
  locked: boolean;
  error?: string;
  onPick: (files: File[]) => void;
}) {
  const { step, results, busy, locked, error, onPick } = props;
  const status = stepStatus(results);
  return (
    <li className="rounded border border-line bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
        <div>
          <h2 className="font-semibold">Step {step.step}: {step.title}</h2>
          <p className="text-sm text-muted">{step.hint}</p>
        </div>
        <div className="flex items-center gap-3">
          {status ? (
            <span className={`rounded px-2 py-1 text-xs font-medium ${STATUS_STYLE[status]}`}>{STATUS_LABEL[status]}</span>
          ) : (
            <span className="text-xs text-muted">Not imported yet</span>
          )}
          <label
            className={`inline-flex cursor-pointer items-center rounded border border-line bg-white px-3 py-1.5 text-sm font-medium focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-aurora ${
              locked ? 'pointer-events-none opacity-60' : 'hover:border-ink'
            }`}
          >
            {busy ? 'Importing…' : step.multiple ? 'Choose files' : 'Choose file'}
            <input
              type="file"
              className="sr-only"
              multiple={step.multiple}
              disabled={locked}
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                e.target.value = ''; // allow picking the same file again
                onPick(picked);
              }}
            />
          </label>
        </div>
      </div>

      {error && <p role="alert" className="mx-4 mb-4 rounded bg-reject-tint px-3 py-2 text-sm text-reject">{error}</p>}

      {results.length > 0 && (
        <div className="space-y-3 border-t border-line p-4" aria-live="polite">
          {results.map((r) => <ResultCard key={`${r.runId}-${r.fileName}`} r={r} />)}
        </div>
      )}
    </li>
  );
}

function ImportRules() {
  // String.raw keeps every "\" in the diagrams literal. In a normal template string
  // a trailing "\" would swallow the line break and break the drawing.
  const invoices = String.raw`

            incoming  vs  stored
                    |
             same status?
            /            \
          NO              YES
          |                |
 corrected wins     compare invoice_date
 over open.                |
 Upload order        +-----+-----+
 and date do         |           |
 not matter.     different      same
                     |           |
               newer date    all fields
               wins          identical?
                              /     \
                            YES      NO
                             |        |
                          no-op    keep stored,
                       (no update  flag for review
                        no warning)`;

  const others = String.raw`
partners, accounts, FX rates, bank transactions

              file uploaded
                    |
        same SHA-256 already imported
        for this entity?
           /                 \
         YES                  NO
          |                    |
    skip the file.       for each row:
    nothing changes.     natural key stored?
                            /          \
                          NO            YES
                           |             |
                        insert       update the whole
                                     stored row with
                                     the incoming row

Natural keys
  partners   partner_no
  accounts   account
  fx_rates   date + currency
  bank       id (e.g. TX000410)`;

  const pre = 'overflow-x-auto whitespace-pre px-4 py-3 font-mono text-[13px] leading-5 text-ink';
  return (
    <section aria-labelledby="import-rules-title" className="mt-4 w-full space-y-3">
      <div>
        <h2 id="import-rules-title" className="text-lg font-semibold">Re-importing? See what happens to your data</h2>
        <p className="mt-1 text-sm text-muted">A quick guide to how existing records are handled.</p>
      </div>
      <div className="grid w-full grid-cols-1 gap-4 md:grid-cols-2">
        <article className="min-w-0 rounded border border-line bg-white">
          <h3 className="border-b border-line px-4 py-3 font-semibold">INVOICES - same invoice number already stored</h3>
          <pre className={pre} tabIndex={0}>{invoices}</pre>
        </article>
        <article className="min-w-0 rounded border border-line bg-white">
          <h3 className="border-b border-line px-4 py-3 font-semibold">ALL OTHER ENTITIES (invoice rules do not apply here)</h3>
          <pre className={pre} tabIndex={0}>{others}</pre>
        </article>
      </div>
    </section>
  );
}

function ResultCard({ r }: { r: ImportResult }) {
  return (
    <article className="rounded border border-line">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div>
          <div className="font-mono text-sm font-medium">{r.fileName}</div>
          <div className="font-mono text-xs text-muted" title={r.fileSha256}>
            sha256 {r.fileSha256.slice(0, 12)}… · run #{r.runId}
          </div>
        </div>
        <span className={`rounded px-2 py-1 text-xs font-medium ${STATUS_STYLE[r.status]}`}>{STATUS_LABEL[r.status]}</span>
      </header>
      {r.message && <p className="px-4 pt-3 text-sm text-muted">{r.message}</p>}
      {r.status !== 'failed' && (
        <dl className="grid grid-cols-2 gap-4 px-4 py-4 text-sm sm:grid-cols-6">
          <Stat label="Rows read" value={r.total} />
          <Stat label="Inserted" value={r.inserted} />
          <Stat label="Updated" value={r.updated} />
          <Stat label="Skipped" value={r.skipped} />
          <Stat label="Rejected" value={r.rejected} tone={r.rejected > 0 ? 'reject' : undefined} />
          <Stat label="Needs review" value={r.flagged} tone={r.flagged > 0 ? 'warn' : undefined} />
        </dl>
      )}
      {r.errors.length > 0 && <ErrorTable errors={r.errors} />}
    </article>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'reject' | 'warn' }) {
  const color = tone === 'reject' ? 'text-reject' : tone === 'warn' ? 'text-warn' : '';
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className={`num text-lg font-semibold ${color}`}>{value.toLocaleString('en-US')}</dd>
    </div>
  );
}

const MAX_SHOWN = 200;

function ErrorTable({ errors }: { errors: RowError[] }) {
  const [activeConflict, setActiveConflict] = useState<RowError['invoiceConflict'] | null>(null);
  const [resolved, setResolved] = useState<Set<string>>(new Set());
  const [activeChoice, setActiveChoice] = useState<'stored' | 'incoming' | null>(null);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const hasInvoiceConflicts = errors.some((error) => error.invoiceConflict !== undefined);
  const rejected = errors.filter((e) => e.severity === 'rejected').length;
  const flagged = errors.length - rejected;
  const parts = [
    rejected > 0 ? `${rejected} rejected` : null,
    flagged > 0 ? `${flagged} need${flagged === 1 ? 's' : ''} review` : null,
  ].filter(Boolean);
  async function resolve(choice: 'stored' | 'incoming') {
    if (!activeConflict) return;
    setResolving(true);
    setResolveError(null);
    try {
      const res = await fetch(`/api/invoices/${encodeURIComponent(activeConflict.invoiceNo)}/conflict/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          choice,
          incoming: choice === 'incoming' ? activeConflict.incoming : undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? 'Could not resolve invoice conflict.');
      setResolved((current) => new Set([...current, activeConflict.invoiceNo]));
      setActiveConflict(null);
    } catch (error) {
      setResolveError(error instanceof Error ? error.message : 'Could not resolve invoice conflict.');
    } finally {
      setResolving(false);
    }
  }
  return (
    <>
    {activeConflict && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
        <div role="dialog" aria-modal="true" aria-labelledby="invoice-conflict-title"
          className="w-full max-w-3xl space-y-4 rounded border border-line bg-white p-5 shadow-xl">
          <div>
            <h2 id="invoice-conflict-title" className="text-lg font-semibold">Resolve invoice conflict</h2>
            <p className="mt-1 text-sm text-muted">Invoice {activeConflict.invoiceNo}</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['stored', 'incoming'] as const).map((choice) => {
              const record = choice === 'stored' ? activeConflict.stored : activeConflict.incoming;
              return (
                <label key={choice} className="cursor-pointer rounded border border-line p-4 hover:border-ink">
                  <div className="mb-3 flex items-center gap-2 font-medium">
                    <input
                      type="radio"
                      name="invoice-conflict-choice"
                      value={choice}
                      checked={activeChoice === choice}
                      onChange={() => setActiveChoice(choice)}
                    />
                    {choice === 'stored' ? 'Keep stored data' : 'Use incoming data'}
                  </div>
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                    {([
                      ['Partner', record.partnerNo],
                      ['Document type', record.docType],
                      ['Invoice date', record.invoiceDate],
                      ['Due date', record.dueDate],
                      ['Currency', record.currency],
                      ['Net cents', record.netCents],
                      ['VAT rate', record.vatRate],
                      ['VAT cents', record.vatCents],
                      ['Gross cents', record.grossCents],
                      ['Description', record.description],
                      ['Status', record.status],
                    ] as const).map(([label, value]) => (
                      <div key={label} className="flex justify-between gap-2 border-b border-line py-1">
                        <dt className="text-muted">{label}</dt>
                        <dd className="font-mono text-right">{value ?? '(empty)'}</dd>
                      </div>
                    ))}
                  </dl>
                </label>
              );
            })}
          </div>
          {resolveError && <p role="alert" className="text-sm text-reject">{resolveError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="rounded border border-line px-3 py-1.5 text-sm" onClick={() => { setActiveConflict(null); setActiveChoice(null); }} disabled={resolving}>
              Cancel
            </button>
            <button type="button" className="rounded bg-ink px-3 py-1.5 text-sm text-white disabled:opacity-60" onClick={() => activeChoice && void resolve(activeChoice)} disabled={resolving || activeChoice === null}>
              Confirm selection
            </button>
          </div>
        </div>
      </div>
    )}
    <details className="border-t border-line" open={errors.length <= 10}>
      <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
        {parts.join(', ')}: file, row, field and reason
      </summary>
      <div className="overflow-x-auto px-4 pb-4">
        <table className="w-full text-left text-sm">
          <thead className="text-muted">
            <tr>
              <th className="py-1 pr-4 font-medium">Outcome</th>
              <th className="py-1 pr-4 font-medium">File</th>
              <th className="py-1 pr-4 font-medium">Row</th>
              <th className="py-1 pr-4 font-medium">Field</th>
              <th className="py-1 pr-4 font-medium">Problem</th>
              <th className="py-1 font-medium">Value</th>
              {hasInvoiceConflicts && <th className="py-1 font-medium">Action</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {errors.slice(0, MAX_SHOWN).map((e, i) => (
              <tr key={i} className="align-top">
                <td className="py-1.5 pr-4">
                  <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${e.severity === 'rejected' ? 'bg-reject-tint text-reject' : 'bg-warn-tint text-warn'}`}>
                    {e.severity === 'rejected' ? 'Rejected' : 'Review'}
                  </span>
                </td>
                <td className="py-1.5 pr-4 font-mono text-xs">{e.file}</td>
                <td className="num py-1.5 pr-4">{e.row}</td>
                <td className="py-1.5 pr-4 font-mono text-xs">{e.field}</td>
                <td className="py-1.5 pr-4">{e.message}</td>
                <td className="py-1.5 font-mono text-xs text-muted">{e.rawValue ?? '(empty)'}</td>
                {hasInvoiceConflicts && (
                  <td className="py-1.5 pl-2">
                    {e.invoiceConflict && (
                      resolved.has(e.invoiceConflict.invoiceNo) ? (
                        <span className="text-xs text-aurora-dark">Resolved</span>
                      ) : (
                        <button
                          type="button"
                          className="rounded border border-warn px-2 py-1 text-xs font-medium text-warn hover:bg-warn-tint"
                          onClick={() => { setActiveChoice(null); setResolveError(null); setActiveConflict(e.invoiceConflict ?? null); }}
                        >
                          Review
                        </button>
                      )
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {errors.length > MAX_SHOWN && (
          <p className="pt-2 text-xs text-muted">
            Showing the first {MAX_SHOWN} of {errors.length}. The full list is stored with the import run.
          </p>
        )}
      </div>
    </details>
    </>
  );
}