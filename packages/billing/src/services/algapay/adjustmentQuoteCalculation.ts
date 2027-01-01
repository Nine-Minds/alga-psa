import { createHash } from 'node:crypto';
import type { AlgapayAdjustmentMode } from '@alga-psa/db';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import type { CreditDrawdownPolicy } from '@shared/billingClients/billingSettings';
import { computeBalanceDue } from '../../lib/balanceDue';
import {
  allocateInvoiceAdjustment,
  getInvoiceAdjustmentLineLimits,
  type AdjustmentMode,
  type AdjustmentSourceLine,
  type InvoiceAdjustmentInput,
  type InvoiceAdjustmentResult,
  type PriorAdjustmentLine,
} from '../../lib/invoiceAdjustmentAllocation';

export interface AdjustmentQuoteSourceIds {
  invoiceId: string;
  paymentId: string;
  allocationId: string;
  connectionId: string;
}

export interface SettlementSource extends AdjustmentQuoteSourceIds {
  transactionId: string;
  delegationId: string;
  remotePaymentId: string;
  settled: number;
  allocated: number;
}

type Selection = Extract<InvoiceAdjustmentInput, { selection: unknown }>['selection'];

export type AdjustmentQuoteRequest = {
  currency: string;
  fractionDigits: number;
  gross: number;
  cash: number;
  futureCredit: number;
} & ({ mode: 'repayment' } | { mode: Exclude<AlgapayAdjustmentMode, 'repayment'>; selection: Selection });

type QuoteErrorCode = 'ineligible_invoice' | 'ineligible_settlement' | 'unresolved_profile'
  | 'open_dispute' | 'unresolved_evidence' | 'capacity_exceeded';

export class AdjustmentQuoteError extends Error {
  constructor(readonly code: QuoteErrorCode, message: string) {
    super(message);
  }
}

export function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AdjustmentQuoteError('unresolved_evidence', message);
}

export function minor(value: unknown, field: string, min = 0): number {
  // PostgreSQL bigint/numeric fields can arrive as decimal strings.
  const amount = typeof value === 'string' && value === value.trim() && /^-?\d+(?:\.0+)?$/.test(value) ? Number(value) : value;
  requireEvidence(typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= min,
    `Review the recorded ${field} amount.`);
  return amount;
}

export function sumMinor(values: readonly number[]): number {
  return minor(values.reduce((sum, value) => sum + BigInt(value), 0n).toString(), 'total', Number.MIN_SAFE_INTEGER);
}

export interface SettlementCommitment {
  id: string;
  source: SettlementSource;
  kind: 'reversal' | 'issued_credit' | 'reservation' | 'legacy_command';
  amount: number;
  /** Restores the receivable and leaves the sale price intact. */
  restoresReceivable: boolean;
}

export interface AdjustmentQuoteState {
  tenant: string;
  source: SettlementSource & { clientId: string; billingProfileId: string; billingProfileActive: boolean; currency: string };
  invoiceGross: number;
  netPaid: number;
  creditApplied: number;
  /** Unspent issued credit originating from this invoice. */
  availableFutureCredit: number;
  lines: readonly AdjustmentSourceLine[];
  priorCorrections: readonly PriorAdjustmentLine[];
  commitments: readonly SettlementCommitment[];
  policy: CreditDrawdownPolicy;
}

export function maximumSettlementGross(
  capacity: {
    payment: { remaining: number };
    allocation: { remaining: number };
    invoice: { original: number; remaining: number };
  },
  mode: AlgapayAdjustmentMode,
) {
  return Math.min(
    capacity.payment.remaining,
    capacity.allocation.remaining,
    mode === 'repayment' ? capacity.invoice.original : capacity.invoice.remaining,
  );
}

export function calculateSettlementCapacity(state: AdjustmentQuoteState, mode: AlgapayAdjustmentMode) {
  const { source, commitments } = state;
  function capacity(original: number, relevant: readonly SettlementCommitment[]) {
    const reversed = sumMinor(relevant.filter(row => row.kind === 'reversal').map(row => row.amount));
    const issuedCredit = sumMinor(relevant.filter(row => row.kind === 'issued_credit').map(row => row.amount));
    const reserved = sumMinor(relevant.filter(row => row.kind === 'reservation').map(row => row.amount));
    const legacyPending = sumMinor(relevant.filter(row => row.kind === 'legacy_command').map(row => row.amount));
    const successful = sumMinor([reversed, issuedCredit]);
    const pending = sumMinor([reserved, legacyPending]);
    const used = sumMinor([successful, pending]);
    requireEvidence(used <= original, 'Recorded compensation and commitments exceed original value. Reconcile the source.');
    return { original, reversed, issuedCredit, reserved, legacyPending, successful, pending, remaining: original - used };
  }
  const payment = commitments.filter(row => row.source.connectionId === source.connectionId
    && row.source.transactionId === source.transactionId);
  const allocation = payment.filter(row => row.source.allocationId === source.allocationId);
  // Repayments, returns and lost disputes spend only their original settlement's
  // headroom, so a replacement settlement can still correct the sale.
  const invoice = commitments.filter(row => row.source.invoiceId === source.invoiceId && !row.restoresReceivable);
  const details = {
    payment: capacity(source.settled, payment),
    allocation: capacity(source.allocated, allocation),
    invoice: capacity(state.invoiceGross, invoice),
  };
  return { ...details, maximumGross: maximumSettlementGross(details, mode) };
}

const allocationModes = {
  refund: 'refund',
  credit: 'account_credit',
  split: 'split',
  repayment: 'refund_and_request_repayment',
} as const satisfies Record<AlgapayAdjustmentMode, AdjustmentMode>;

function orderById(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => orderById(left, right)));
  });
}

function buildQuote(state: AdjustmentQuoteState, request: AdjustmentQuoteRequest) {
  const { source, invoiceGross, lines, priorCorrections, netPaid, creditApplied, availableFutureCredit } = state;
  if (request.currency !== source.currency) {
    return { kind: 'invalid', code: 'currency', field: 'currency', message: 'Use the original invoice currency.' } as const;
  }
  const amounts = {
    currency: request.currency, fractionDigits: request.fractionDigits,
    gross: request.gross, cash: request.cash, futureCredit: request.futureCredit,
    priceReduction: request.mode === 'repayment' ? 0 : request.gross,
  };
  const allocation = allocateInvoiceAdjustment(request.mode === 'repayment'
    ? { ...amounts, mode: allocationModes.repayment }
    : { ...amounts, mode: allocationModes[request.mode], lines, priorCorrections, selection: request.selection });
  if (allocation.kind !== 'allocated') return allocation;

  const capacity = calculateSettlementCapacity(state, request.mode);
  if (request.gross > capacity.maximumGross) {
    throw new AdjustmentQuoteError('capacity_exceeded', 'Reduce the amount to the remaining payment, allocation and invoice capacity.');
  }
  const lineLimits = getInvoiceAdjustmentLineLimits(lines, priorCorrections, source.currency);
  if (lineLimits.kind !== 'limits') return lineLimits;
  const projectedLineLimits = getInvoiceAdjustmentLineLimits(lines, [...priorCorrections, ...allocation.lines], source.currency);
  if (projectedLineLimits.kind !== 'limits') return projectedLineLimits;

  const immediateCorrection = request.mode === 'repayment' ? 0 : request.cash;
  const projectedPaid = sumMinor([netPaid, -request.cash]);
  const projectedCreditApplied = sumMinor([creditApplied, immediateCorrection]);
  const balance = (paid: number, applied: number, futureCredit: number) => ({
    netPaid: paid,
    amountDue: minor(Math.max(0, computeBalanceDue({
      totalAmount: invoiceGross, creditApplied: applied, totalPaid: paid,
    })), 'projected invoice balance'),
    creditApplied: applied,
    availableFutureCredit: futureCredit,
  });
  const policy = {
    ...state.policy,
    eligibleServiceTypeIds: state.policy.eligibleServiceTypeIds && [...state.policy.eligibleServiceTypeIds].sort(),
  };
  const quote = {
    source, currencyFractionDigits: currencyFractionDigits(source.currency, 'en'),
    capacity, lineLimits: lineLimits.lines, projectedLineLimits: projectedLineLimits.lines,
    mode: request.mode, amounts: { ...allocation.amounts, immediateCorrection },
    lines: allocation.lines, policy,
    current: balance(netPaid, creditApplied, availableFutureCredit),
    projected: balance(projectedPaid, projectedCreditApplied, sumMinor([availableFutureCredit, request.futureCredit])),
  };
  // Include individual commitments and full original snapshots. Equal totals
  // can mask a newly ingested command or a change to the remaining line basis.
  const version = createHash('sha256').update(canonicalJson({
    tenant: state.tenant, quote,
    commitments: [...state.commitments].sort((a, b) => orderById(a.id, b.id)),
    originalLines: [...lines].sort((a, b) => orderById(a.lineId, b.lineId)),
    priorCorrections: priorCorrections.map(canonicalJson).sort(),
  })).digest('hex');
  return { kind: 'quoted' as const, quote: { ...quote, version: `v1:${version}` } };
}

export type AdjustmentQuoteResult = ReturnType<typeof buildQuote>
  | Exclude<InvoiceAdjustmentResult, { kind: 'allocated' }>
  | { kind: 'unavailable'; code: QuoteErrorCode; message: string };

export function quoteError(error: unknown): AdjustmentQuoteResult {
  if (!(error instanceof AdjustmentQuoteError)) throw error;
  return { kind: 'unavailable', code: error.code, message: error.message };
}

export function calculateAdjustmentQuote(state: AdjustmentQuoteState, request: AdjustmentQuoteRequest): AdjustmentQuoteResult {
  try {
    return buildQuote(state, request);
  } catch (error) {
    return quoteError(error);
  }
}
