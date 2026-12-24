import type { AlgapayReconciliationDiscrepancyRow } from '@alga-psa/db';

// Writer inventory in adjustmentQuoteEvidence.md. These fields establish
// ownership only. Financial pairing still requires the actual posting pair.
export type Namespace = 'paymentIds' | 'localPaymentIds' | 'transactionIds' | 'allocationIds' | 'refundIds' | 'disputeIds';
type Store = 'posting' | 'payment' | 'billing' | 'history' | 'failure';
export type IdentityFields = readonly (readonly [string, Namespace])[];

const identities: readonly [string, Namespace, Store[]][] = [
  ['payment_id', 'paymentIds', ['posting', 'history']],
  ['alga_payment_id', 'localPaymentIds', ['posting', 'history']],
  ['alga_reversal_payment_id', 'localPaymentIds', ['history']],
  ['original_alga_payment_id', 'localPaymentIds', ['posting', 'billing']],
  ['algapay_original_payment_id', 'localPaymentIds', ['payment', 'billing']],
  ['algapay_payment_id', 'paymentIds', ['payment', 'billing']],
  ['algapay_transaction_id', 'transactionIds', ['payment', 'billing']],
  ['algapay_original_transaction_id', 'transactionIds', ['payment', 'billing']],
  ['algapay_allocation_id', 'allocationIds', ['payment', 'billing']],
  ['algapay_refund_id', 'refundIds', ['posting', 'payment', 'billing', 'failure']],
  ['refund_id', 'refundIds', ['posting', 'payment', 'failure', 'history']],
  ['dispute_id', 'disputeIds', ['posting', 'history']],
  ['algapay_dispute_id', 'disputeIds', ['posting', 'payment', 'billing']],
];

export function identityFields(store: Store): IdentityFields {
  return identities.filter(([, , stores]) => stores.includes(store)).map(([key, namespace]) => [key, namespace]);
}

export function metadataReferences(metadata: Record<string, unknown> | null | undefined, fields: IdentityFields) {
  return fields.flatMap(([field, namespace]) => {
    const value = metadata?.[field];
    if (typeof value !== 'string' || !value.trim()) return [];
    const id = namespace === 'refundIds' ? value.trim() : namespace === 'localPaymentIds' ? value.toLowerCase() : value;
    return [{ namespace, id }];
  });
}

// An applied over-reversal or a conflicting remote request needs financial
// reconciliation even after a staff member acknowledges the discrepancy.
export const HOLD_POLICIES = {
  currency_mismatch: 'currency',
  balance: 'balance',
  overpayment: 'overpayment',
  non_payable_invoice: 'non_payable_invoice',
  reversal_mismatch: 'blocked',
  remote_already_settled: 'blocked',
} as const;

export function holdPolicy(reason: string | null | undefined) {
  if (reason == null) return 'unnamed';
  // Delegation mutation overrides include arbitrary provider error codes.
  return Object.prototype.hasOwnProperty.call(HOLD_POLICIES, reason)
    ? HOLD_POLICIES[reason as keyof typeof HOLD_POLICIES] : 'blocked';
}

export function staffReviewedPayment(issue: AlgapayReconciliationDiscrepancyRow, invoiceId: string) {
  if (issue.status !== 'resolved' || issue.invoice_id !== invoiceId || !issue.transaction_id || !issue.allocation_id
    || !issue.resolved_at || !issue.resolved_by || !Array.isArray(issue.history)) return false;
  const resolution = issue.history.at(-1);
  return resolution?.action === 'staff_resolved' && resolution.actor_id === issue.resolved_by;
}
