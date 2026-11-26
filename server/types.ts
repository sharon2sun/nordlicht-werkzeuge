/** Contract shared by server and client. Plain module: no Node imports, safe for Vite. */

export type FileKind =
  | 'partners'
  | 'chart_of_accounts'
  | 'fx_rates'
  | 'invoices'
  | 'bank_transactions';

/**
 * File names are NOT trusted. The user states what a file is by clicking a step button,
 * and the server verifies the file's content (CSV header / JSON keys) against that claim.
 */
export interface ImportStep {
  step: number;
  kind: FileKind;
  title: string;
  hint: string;       // what the user should upload here
  multiple: boolean;  // invoices: initial file and delta files are the same entity
}

export const IMPORT_STEPS: ImportStep[] = [
  { step: 1, kind: 'partners', title: 'Customers and suppliers', hint: 'Partner master data (CSV).', multiple: false },
  { step: 2, kind: 'chart_of_accounts', title: 'Chart of accounts', hint: 'SKR04 account list (CSV).', multiple: false },
  { step: 3, kind: 'fx_rates', title: 'Exchange rates', hint: 'Daily USD-EUR rates (CSV).', multiple: false },
  { step: 4, kind: 'invoices', title: 'Invoices', hint: 'Initial invoice file and delta files (CSV). Upload order does not matter. German numeric conventions.', multiple: true },
  { step: 5, kind: 'bank_transactions', title: 'Bank transactions', hint: 'Bank statement export (JSON). English numeric conventions.', multiple: false },
];

export const stepOf = (kind: FileKind): ImportStep => IMPORT_STEPS.find((s) => s.kind === kind)!;

/**
 * One row the engine did not load cleanly.
 *  - rejected:     the row (or the whole file) was discarded
 *  - needs_review: the row could not be decided automatically; a human must choose
 * File, row, field and a readable reason are always present.
 */
export interface RowError {
  severity: 'rejected' | 'needs_review';
  file: string;
  row: number;           // 1-based line number in the source file (CSV: header is line 1)
  field: string;
  message: string;
  rawValue: string | null;
}

export interface ImportResult {
  runId: number | null;
  fileName: string;
  fileSha256: string;
  kind: FileKind | null;
  status: 'imported' | 'skipped_duplicate' | 'failed';
  total: number;
  inserted: number;
  updated: number;
  rejected: number;      // count of errors with severity 'rejected'
  flagged: number;       // count of errors with severity 'needs_review'
  errors: RowError[];
  message?: string;
}

/* ---- Reconciliation page contract (GET /api/reconcile) ---- */

export interface SourceRef {
  file: string;
  row: number;
}

export type ReconcileStatus = 'pending' | 'success' | 'error';
export type ReconciliationMethod = 'reference' | 'iban' | 'heuristic' | 'manual';

export interface MatchedReconciliation {
  id: number;
  txId: string;
  bookingDate: string;
  transactionAmountCents: number;
  transactionCurrency: string;
  counterparty: string | null;
  invoiceNo: string;
  invoiceDate: string;
  invoiceAmountCents: number;
  invoiceCurrency: string;
  method: ReconciliationMethod;
  explanation: string;
  createdAt: string;
}

export interface UnmatchedTransaction {
  txId: string;
  bookingDate: string;
  amountCents: number;
  currency: string;
  counterparty: string | null;
  iban: string | null;
  reference: string | null;
  reconcileStatus: ReconcileStatus | null;
  reconcileReason: string | null;
  source: SourceRef;
}

export interface UnpaidInvoice {
  invoiceNo: string;
  partnerNo: string | null;
  invoiceDate: string;
  dueDate: string | null;
  amountCents: number;
  currency: string;
  status: 'open' | 'corrected';
  reconcileStatus: ReconcileStatus | null;
  reconcileReason: string | null;
  needsReview: boolean;
  reviewReason: string | null;
  source: SourceRef;
}

/** Something a human must decide. */
export interface ReviewItem {
  kind: 'invoice_conflict' | 'weak_match';
  entity: 'invoice' | 'transaction';
  key: string;           // invoice number or transaction key
  reason: string;
  source: SourceRef;     // the record currently stored
  competing?: SourceRef; // the record that could not be ordered against it
}

export interface ReconcileOverview {
  summary: {
    bankTransactions: number;
    invoices: number;
    matched: number;
    matchedReconciliations: number;
    needsReview: number;
  };
  reviewItems: ReviewItem[];
  unmatchedTransactions: UnmatchedTransaction[];
  unpaidInvoices: UnpaidInvoice[];
}