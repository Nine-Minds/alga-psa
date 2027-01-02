/**
 * Customer-safe projection of refund and credit records.
 *
 * Every field a client sees is named here and built from typed inputs, so a
 * new column on a ledger or payment row cannot reach the browser by accident.
 * Staff reasons and notes, provider evidence, remote ids and raw metadata have
 * no input and no output. Row wording comes from `kind` and translated strings.
 *
 * Pure: no React, database or portal session, so notices can reuse it.
 */

export type ClientCreditEventKind =
  | 'cash_returned'
  | 'repayment'
  | 'cash_in_progress'
  | 'cash_not_completed'
  | 'credit_issued'
  | 'credit_applied'
  | 'credit_restored'
  | 'credit_adjusted'
  | 'credit_expired'
  | 'credit_transferred';

export type ClientPaymentMethodKind = 'card' | 'bank_account' | 'original';

export interface ClientInvoiceRef {
  invoiceId: string;
  invoiceNumber: string;
  href: string;
}

export interface ClientCreditEvent {
  eventId: string;
  kind: ClientCreditEventKind;
  occurredAt: string;
  currencyCode: string;
  billingProfileId: string | null;
  billingProfileName: string | null;
  /** Null while no money has moved. */
  amountMinor: number | null;
  /** The part of `amountMinor` that is non-expiring refund credit. */
  nonExpiringMinor: number;
  method: ClientPaymentMethodKind | null;
  sourceInvoices: ClientInvoiceRef[];
  /** The invoice that used, or gave back, the credit. */
  invoice: ClientInvoiceRef | null;
  creditNote: ClientInvoiceRef | null;
  /** What is left of the credit this row issued. */
  remainingMinor: number | null;
  /** The remaining refund credit cannot currently be used. */
  held: boolean;
  expirationDate: string | null;
  description: string | null;
  clientSafeText: string | null;
  /** Current amount due on the source invoice of a repayment, while positive. */
  amountDueMinor: number | null;
}

export interface ClientCreditLine {
  creditId: string;
  remainingMinor: number;
  createdAt: string;
  expirationDate: string | null;
  held: boolean;
  description: string | null;
  sourceInvoices: ClientInvoiceRef[];
  creditNote: ClientInvoiceRef | null;
}

export interface ClientCreditBalance {
  billingProfileId: string | null;
  billingProfileName: string | null;
  currencyCode: string;
  ordinaryAvailableMinor: number;
  refundAvailableMinor: number;
  refundHeldMinor: number;
  ordinaryCredits: ClientCreditLine[];
  refundCredits: ClientCreditLine[];
}

export interface ClientRepaymentDue {
  invoice: ClientInvoiceRef;
  currencyCode: string;
  amountDueMinor: number;
}

export interface ClientCreditOverview {
  autoApplyEnabled: boolean;
  showProfileNames: boolean;
  hasRefundRecords: boolean;
  balances: ClientCreditBalance[];
  repaymentsDue: ClientRepaymentDue[];
}

export interface ClientCreditEventPage {
  events: ClientCreditEvent[];
  total: number;
  page: number;
  pageSize: number;
}

/** Transaction types whose description is the credit's source description. */
export const CLIENT_CREDIT_ISSUANCE_TYPES = [
  'credit_issuance',
  'prepayment',
  'credit_issuance_from_negative_invoice',
] as const;

export function isClientCreditIssuanceType(type: string): boolean {
  return (CLIENT_CREDIT_ISSUANCE_TYPES as readonly string[]).includes(type);
}

/**
 * Only an ordinary credit's source description is shown. Reversal, expiry and
 * transfer descriptions carry staff reasons.
 */
export function projectCreditDescription(input: {
  type: string | null | undefined;
  refundOriginLegId: string | null | undefined;
  description: string | null | undefined;
}): string | null {
  if (input.refundOriginLegId || !input.type || !isClientCreditIssuanceType(input.type)) return null;
  return input.description || null;
}

/**
 * `reversal` is set for an adjustment that undoes another credit row. Only one
 * that adds credit gives it back; undoing an issue, as a voided credit note
 * does, takes credit away.
 */
export function clientCreditEventKind(
  transactionType: string,
  reversal: boolean,
  amountMinor: number,
): ClientCreditEventKind {
  if (isClientCreditIssuanceType(transactionType)) return 'credit_issued';
  if (transactionType === 'credit_application') return 'credit_applied';
  if (transactionType === 'credit_expiration') return 'credit_expired';
  if (transactionType === 'credit_transfer') return 'credit_transferred';
  return reversal && amountMinor > 0 ? 'credit_restored' : 'credit_adjusted';
}

/** Names the method no more precisely than the settled payment recorded it. */
export function projectPaymentMethod(recorded: unknown): ClientPaymentMethodKind {
  if (recorded === 'card') return 'card';
  if (recorded === 'ach_debit') return 'bank_account';
  return 'original';
}

export function projectInvoiceRef(invoiceId: string, invoiceNumber: string): ClientInvoiceRef {
  return {
    invoiceId,
    invoiceNumber,
    href: `/client-portal/billing?tab=invoices&invoiceId=${encodeURIComponent(invoiceId)}`,
  };
}

/** Copies the allowlisted fields and nothing else, whatever the caller passes. */
export function projectClientCreditEvent(
  input: Pick<ClientCreditEvent, 'eventId' | 'kind' | 'occurredAt' | 'currencyCode'> & Partial<ClientCreditEvent>,
): ClientCreditEvent {
  return {
    eventId: input.eventId,
    kind: input.kind,
    occurredAt: input.occurredAt,
    currencyCode: input.currencyCode,
    billingProfileId: input.billingProfileId ?? null,
    billingProfileName: input.billingProfileName ?? null,
    amountMinor: input.amountMinor ?? null,
    nonExpiringMinor: input.nonExpiringMinor ?? 0,
    method: input.method ?? null,
    sourceInvoices: input.sourceInvoices ?? [],
    invoice: input.invoice ?? null,
    creditNote: input.creditNote ?? null,
    remainingMinor: input.remainingMinor ?? null,
    held: input.held ?? false,
    expirationDate: input.expirationDate ?? null,
    description: input.description ?? null,
    clientSafeText: input.clientSafeText || null,
    amountDueMinor: input.amountDueMinor ?? null,
  };
}
