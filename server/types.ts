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
  multiple: boolean;  // whether this version allows multiple files for one upload button
}

export const IMPORT_STEPS: ImportStep[] = [
  { step: 1, kind: 'partners', title: 'Customers and suppliers', hint: 'Partner master data (CSV).', multiple: false },
  { step: 2, kind: 'chart_of_accounts', title: 'Chart of accounts', hint: 'SKR04 account list (CSV).', multiple: false },
  { step: 3, kind: 'fx_rates', title: 'Exchange rates', hint: 'Daily USD-EUR rates (CSV).', multiple: false },
  { step: 4, kind: 'invoices', title: 'Invoices', hint: 'One invoice CSV per upload. German numeric conventions.', multiple: false },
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
  invoiceConflict?: {
    invoiceNo: string;
    stored: InvoiceConflictRecord;
    incoming: InvoiceConflictRecord;
  };
}

export interface InvoiceConflictRecord {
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
  runId?: number;
  sourceFile?: string;
  sourceRow?: number;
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
  skipped: number;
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

export type ReconcileStatus = 'matched' | 'unmatched' | 'heuristic';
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

export interface MatchedInvoiceDetails {
  invoiceNo: string;
  partnerNo: string;
  invoiceDate: string;
  dueDate: string | null;
  amountCents: number;
  currency: string;
  docType: 'invoice' | 'credit_note';
  status: 'open' | 'corrected';
  description: string | null;
  source: SourceRef;
}

export interface MatchedTransactionDetails {
  txId: string;
  bookingDate: string;
  valueDate: string | null;
  amountCents: number;
  currency: string;
  counterparty: string | null;
  counterpartyType: 'customer' | 'supplier' | null;
  vatId: string | null;
  city: string | null;
  reference: string | null;
  source: SourceRef;
}

export interface MatchedReconciliationDetails {
  reason: string;
  invoices: MatchedInvoiceDetails[];
  transactions: MatchedTransactionDetails[];
}

export interface UnmatchedTransaction {
  txId: string;
  bookingDate: string;
  amountCents: number;
  currency: string;
  counterparty: string | null;
  iban: string | null;
  counterpartyType: 'customer' | 'supplier' | null;
  vatId: string | null;
  city: string | null;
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
  docType: 'invoice' | 'credit_note';
  description: string | null;
  amountCents: number;
  currency: string;
  status: 'open' | 'corrected';
  reconcileStatus: ReconcileStatus | null;
  reconcileReason: string | null;
  needsReview: boolean;
  reviewReason: string | null;
  source: SourceRef;
}

export interface ReconcileDashboard {
  summary: {
    partners: number;
    accounts: number;
    fxRates: number;
    invoices: number;
    bankTransactions: number;
    matched: number;
    matchedReconciliations: number;
    unmatchedTransactions: number;
    unpaidInvoices: number;
    invoiceConflicts: number;
    weakMatches: number;
    needsReview: number;
  };
}

export interface PaginatedRows<T> {
  rows: T[];
  page: number;
  pageSize: number;
  total: number;
}

export type DataKind = 'partners' | 'accounts' | 'fx_rates' | 'invoices' | 'bank_transactions';