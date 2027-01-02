import { isAlgaPayFlagEnabled } from '../algapay/hostedLinkResolver';
import { isAlgaPaySettlementEligibleInvoice } from '../algapay/publishPolicy';
import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { enqueueExternalPaymentPush } from './syncProducers';
import { notifyInvoiceTerminalStatus } from './invoiceTerminalStatusHandlers';
import { settlePrepaidReplenishmentInvoice } from '../prepaidReplenishmentSettlement';
import logger from '@alga-psa/core/logger';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { PaymentRecordedSource } from '@alga-psa/event-schemas';
import { buildExternalPaymentRecordedPayload } from '../../lib/paymentRecordedEvent';
import {
  guardAlgaPayDelegatedInvoiceMutationInTx,
  isAlgaPayDelegationGuardBlocked,
} from '../algapay/delegationMutationGuard';

/**
 * Provider-agnostic landing for payments observed in an external system
 * (Stripe webhooks, QuickBooks change polling, ...). One implementation so
 * every provider produces identical AR records: an invoice_payments row, a
 * 'payment' transaction, and a status flip driven by computeBalanceDue.
 *
 * Note: invoice_payments is created by the CE migration
 * (server/migrations/20260722120000); EE installs may predate it via the EE
 * migration (ee/server/migrations/20251203120000). The MSP's manual "Record
 * payment" action lands here too (actions/invoicePaymentActions.ts); the CE
 * InvoiceService REST paths still carry manual refunds. Automated ingestion
 * callers (Stripe, QBO sync, the alternative-payments webhook) are each
 * EE-gated at their entry points.
 */

import { reverseCreditApplicationsForInvoice } from '../../lib/creditReversal';
import { computeBalanceDue, deriveInvoiceStatus } from '../../lib/balanceDue';
import { isLinkedAdjustmentPayment, LINKED_PAYMENT_MESSAGE } from '../../lib/algapayLinkedRecords';
import { loadReversedPaymentIds, reversalReferenceFor } from '../../lib/payments/paymentSources';
export { computeBalanceDue };
export { reversalReferenceFor };
export type { InvoiceBalanceInputs } from '../../lib/balanceDue';

export interface ExternalPaymentInput {
  invoiceId: string;
  /** Amount in cents (positive) */
  amount: number;
  /** Payment provider identifier, stored as invoice_payments.payment_method (e.g. 'stripe', 'quickbooks') */
  provider: string;
  /**
   * Provider-side reference stored on the payment row. Optional only for
   * manually entered payments (cash has no reference); every ingestion caller
   * supplies one, and `dedupeByReference` is meaningless without it.
   */
  referenceNumber?: string;
  currency?: string;
  paymentDate?: Date;
  notes?: string;
  /** Extra metadata persisted on the `invoice_payments.metadata` JSONB column */
  paymentMetadata?: Record<string, unknown>;
  /** Extra metadata merged into the transaction record */
  transactionMetadata?: Record<string, unknown>;
  transactionDescription?: string;
  /**
   * External Checkout Session/link id that just settled (when the payment came
   * from a hosted Checkout). Passed to the terminal-status handler so the
   * settling session's own link is never retired alongside stale links.
   */
  externalLinkId?: string;
  /**
   * Treat an existing payment with the same provider + reference on this invoice
   * as the same settlement and return it instead of inserting again. Only for
   * references that identify exactly one settlement (a Stripe PaymentIntent id,
   * which both the auto-pay charge path and its webhook land). Accounting-sync
   * appliers must leave this off: they key idempotency on their sync ledger, and
   * a replaced allocation legitimately re-applies under the reversed one's reference.
   */
  dedupeByReference?: boolean;
  /**
   * Explicit provenance carried on the PAYMENT_RECORDED event. Consumers (the
   * confirmation email) allow-list on it, so an omitted value is never sent.
   */
  source?: PaymentRecordedSource;
  /** Provider-side id (e.g. Stripe PaymentIntent) surfaced as gatewayTransactionId on the event. */
  gatewayTransactionId?: string;
  /**
   * The user who recorded the payment, when a person did (the MSP's manual
   * "Record payment" action). Carried on PAYMENT_RECORDED as USER attribution;
   * omitted for provider/sync ingestion, which stays SYSTEM.
   */
  actorUserId?: string;
  /**
   * When true, record a completed external payment even if the invoice is in a
   * non-payable lifecycle state (void/cancelled/draft). `deriveInvoiceStatus`
   * preserves the lifecycle status while recording the real money for operator
   * review (used by AlgaPay settled-payment posting).
   */
  allowNonPayableInvoice?: boolean;
  /** Restore applied credit displaced by an authoritative legacy settlement. */
  restoreExcessCredit?: boolean;
  /**
   * Skip the AlgaPay outside-payment delegation guard (used when AlgaPay itself
   * settles its own payment so it never flags itself as an outside settlement).
   */
  skipAlgaPayDelegationGuard?: boolean;
  /**
   * When true, do not emit PAYMENT_RECORDED, accounting sync push, or terminal
   * status notifications inside this call; instead return `postCommitEffects` so
   * callers inside an outer transaction execute them strictly after commit.
   */
  deferPostCommitEffects?: boolean;
  /** Apply verified offsets under the invoice lock before deriving status and collection amounts. */
  applyPendingOffsets?: (trx: Knex.Transaction) => Promise<void>;
}

export interface ExternalPaymentPostCommitEffects {
  invoiceId: string;
  paymentId: string;
  clientId: string;
  amount: number;
  currency: string;
  provider: string;
  referenceNumber: string;
  newStatus: string;
  totalPaid: number;
  balanceDue: number;
  source?: PaymentRecordedSource;
  gatewayTransactionId?: string;
  actorUserId?: string;
  externalLinkId?: string;
}

export interface ExternalPaymentResult {
  success: boolean;
  paymentRecorded: boolean;
  paymentId?: string;
  newStatus?: string;
  totalPaid?: number;
  clientId?: string;
  error?: string;
  /** A refusal that retrying cannot clear; sync callers record it as an exception. */
  errorCode?: 'linked_adjustment_payment';
  /** True when this provider reference was already landed for the invoice. */
  alreadyRecorded?: boolean;
  /** Present when `deferPostCommitEffects: true` and a new payment row was inserted. */
  postCommitEffects?: ExternalPaymentPostCommitEffects;
}

type InvoiceRow = {
  invoice_id: string;
  client_id: string;
  status: string;
  total_amount: number;
  credit_applied: number | null;
  currency_code: string | null;
  finalized_at: Date | string | null;
  invoice_type: string | null;
  payment_method: string | null;
};

export const NON_PAYABLE_INVOICE_STATUSES = ['cancelled', 'draft', 'void'] as const;

export function isNonPayableInvoiceStatus(status: string | null | undefined): boolean {
  return NON_PAYABLE_INVOICE_STATUSES.includes(status as (typeof NON_PAYABLE_INVOICE_STATUSES)[number]);
}

async function getInvoice(knex: Knex, tenantId: string, invoiceId: string): Promise<InvoiceRow | undefined> {
  return tenantDb(knex, tenantId).table('invoices')
    .where({ invoice_id: invoiceId })
    .select('invoice_id', 'client_id', 'status', 'total_amount', 'credit_applied', 'currency_code', 'finalized_at', 'invoice_type', 'payment_method')
    .first<InvoiceRow | undefined>();
}

async function sumPayments(trx: Knex, tenantId: string, invoiceId: string): Promise<number> {
  const totalPayments = await tenantDb(trx, tenantId).table('invoice_payments')
    .where({ invoice_id: invoiceId })
    .sum('amount as total')
    .first();
  return parseInt(String(totalPayments?.total ?? '0'), 10) || 0;
}

async function applyStatus(
  trx: Knex,
  tenantId: string,
  invoice: InvoiceRow,
  totalPaid: number,
  settleFullyCredited = false,
): Promise<string> {
  const newStatus = deriveInvoiceStatus({
    totalAmount: Number(invoice.total_amount),
    creditApplied: Number(invoice.credit_applied ?? 0),
    totalPaid,
    currentStatus: invoice.status,
    settleFullyCredited,
  });
  if (newStatus !== invoice.status) {
    await tenantDb(trx, tenantId).table('invoices')
      .where({ invoice_id: invoice.invoice_id })
      .update({ status: newStatus, updated_at: trx.fn.now() });
  }
  return newStatus;
}

async function hasAlgaPayDelegation(
  trx: Knex,
  tenantId: string,
  invoiceId: string,
): Promise<boolean> {
  try {
    const row = await tenantDb(trx, tenantId)
      .table('algapay_invoice_delegations')
      .where({ invoice_id: invoiceId })
      .first('delegation_id');
    return Boolean(row);
  } catch {
    return false;
  }
}

async function insertTransaction(
  trx: Knex,
  tenantId: string,
  params: {
    clientId: string;
    invoiceId: string;
    amount: number;
    type: string;
    description: string;
    metadata?: Record<string, unknown>;
  }
): Promise<string> {
  const transactionId = uuidv4();
  await tenantDb(trx, tenantId).table('transactions').insert({
    transaction_id: transactionId,
    client_id: params.clientId,
    invoice_id: params.invoiceId,
    amount: params.amount,
    type: params.type,
    status: 'completed',
    description: params.description,
    created_at: new Date().toISOString(),
    metadata: params.metadata ?? {},
    tenant: tenantId
  });
  return transactionId;
}

/**
 * Publishes PAYMENT_RECORDED for a newly inserted payment. Called only after the
 * recording transaction has committed and only for a real insert (never for
 * alreadyRecorded / dedupe hits / failures).
 *
 * When the caller handed us an open transaction (the accounting-sync applier),
 * our `knex.transaction` is only a savepoint and the outer commit has not
 * happened yet, so publishing here could announce a payment that later rolls
 * back. Those callers are imports from an external ledger, never customer
 * notifications, so the event is not published for them.
 *
 * Never throws: a publish failure must not fail the payment action.
 */
async function publishPaymentRecorded(
  knex: Knex,
  tenantId: string,
  input: ExternalPaymentInput,
  recorded: { paymentId: string; clientId: string; currency: string },
  delivery?: { eventId: string; occurredAt: string }
): Promise<void> {
  if ((knex as { isTransaction?: boolean }).isTransaction) {
    return;
  }
  const occurredAt = delivery?.occurredAt ?? new Date().toISOString();
  try {
    await publishWorkflowEvent({
      eventType: 'PAYMENT_RECORDED',
      payload: buildExternalPaymentRecordedPayload({
        paymentId: recorded.paymentId,
        clientId: recorded.clientId,
        receivedAt: occurredAt,
        amount: input.amount,
        currency: recorded.currency,
        method: input.provider,
        gatewayTransactionId: input.gatewayTransactionId ?? input.referenceNumber,
        receivedByUserId: input.actorUserId,
        // Omitted source stays omitted: consumers default-deny.
        source: input.source,
      }),
      ctx: {
        tenantId,
        occurredAt,
        actor: input.actorUserId
          ? { actorType: 'USER', actorUserId: input.actorUserId }
          : { actorType: 'SYSTEM' },
      },
      idempotencyKey: `payment_recorded:${recorded.paymentId}`,
    }, delivery && { eventId: delivery.eventId, strict: true });
  } catch (error) {
    if (delivery) throw error;
    logger.error('[recordExternalPayment] Failed to publish PAYMENT_RECORDED', {
      tenantId,
      paymentId: recorded.paymentId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Executes post-commit effects for a newly recorded external payment.
 * Call strictly AFTER the outer database transaction commits when using
 * `deferPostCommitEffects: true`.
 */
export async function runExternalPaymentPostCommitEffects(
  knex: Knex,
  tenantId: string,
  effects: ExternalPaymentPostCommitEffects,
  delivery?: { eventId: string; occurredAt: string },
): Promise<void> {
  await publishPaymentRecorded(
    knex,
    tenantId,
    {
      invoiceId: effects.invoiceId,
      amount: effects.amount,
      provider: effects.provider,
      referenceNumber: effects.referenceNumber,
      currency: effects.currency,
      source: effects.source,
      gatewayTransactionId: effects.gatewayTransactionId,
      actorUserId: effects.actorUserId,
      externalLinkId: effects.externalLinkId,
    },
    {
      paymentId: effects.paymentId,
      clientId: effects.clientId,
      currency: effects.currency,
    },
    delivery,
  );

  await enqueueExternalPaymentPush(knex, tenantId, {
    invoiceId: effects.invoiceId,
    paymentId: effects.paymentId,
    amountCents: effects.amount,
    provider: effects.provider,
    referenceNumber: effects.referenceNumber || effects.paymentId,
  });

  await notifyInvoiceTerminalStatus({
    knex,
    tenantId,
    invoiceId: effects.invoiceId,
    newStatus: effects.newStatus,
    balanceDue: effects.balanceDue,
    settledReference: effects.referenceNumber || undefined,
    settledExternalId: effects.externalLinkId,
  });
}

async function restoreCreditDisplacedBySettlement(trx: Knex.Transaction, tenantId: string, invoice: InvoiceRow, paid: number) {
  const creditApplied = Number(invoice.credit_applied ?? 0);
  const excess = Math.min(creditApplied, paid + creditApplied - Number(invoice.total_amount));
  if (excess <= 0) return invoice;
  const { totalRestored } = await reverseCreditApplicationsForInvoice(
    trx, tenantId, invoice.invoice_id, null, 'external_settlement', false, { excess, creditApplied });
  return { ...invoice, credit_applied: creditApplied - totalRestored };
}

export async function recordExternalPayment(
  knex: Knex,
  tenantId: string,
  input: ExternalPaymentInput
): Promise<ExternalPaymentResult> {
  const invoice = await getInvoice(knex, tenantId, input.invoiceId);
  if (!invoice) {
    return { success: false, paymentRecorded: false, error: `Invoice not found: ${input.invoiceId}` };
  }

  if (!input.allowNonPayableInvoice && isNonPayableInvoiceStatus(invoice.status)) {
    return {
      success: false,
      paymentRecorded: false,
      error: `Cannot accept payment for invoice with status: ${invoice.status}`
    };
  }

  const invoiceCurrency = (invoice.currency_code || 'USD').toUpperCase();
  const paymentCurrency = (input.currency || invoiceCurrency).toUpperCase();
  if (invoiceCurrency !== paymentCurrency) {
    return {
      success: false,
      paymentRecorded: false,
      error: `Currency mismatch: invoice is ${invoiceCurrency}, payment is ${paymentCurrency}`
    };
  }

  // A manually entered cash payment can legitimately have no reference.
  const referenceNumber = input.referenceNumber?.trim() ?? '';

  const { paymentId, newStatus, totalPaid, alreadyRecorded, postedInvoice } = await knex.transaction(async (trx) => {
    // Row lock so concurrent providers can't race the status computation.
    const lockedInvoice = await tenantDb(trx, tenantId).table('invoices')
      .where({ invoice_id: input.invoiceId })
      .forUpdate()
      .first<InvoiceRow | undefined>();
    let effectiveInvoice = lockedInvoice ?? invoice;
    if (input.restoreExcessCredit && (!lockedInvoice || isNonPayableInvoiceStatus(lockedInvoice.status) ||
        (lockedInvoice.currency_code || 'USD').toUpperCase() !== paymentCurrency)) {
      throw new Error('Invoice changed before the authoritative settlement could post');
    }

    const payments = tenantDb(trx, tenantId).table('invoice_payments');
    const reference = () => tenantDb(trx, tenantId).table('invoice_payments')
      .where({ invoice_id: input.invoiceId, reference_number: referenceNumber });
    const examinedPayments = input.restoreExcessCredit
      ? await reference().where('amount', '>', 0).select('payment_id', 'amount', 'status', 'payment_method').limit(2)
      : undefined;
    const existing = examinedPayments
      ? examinedPayments[0]
      : input.dedupeByReference
        ? await reference().where({ payment_method: input.provider }).first<{ payment_id: string }>()
        : undefined;
    if (existing) {
      const paid = await sumPayments(trx, tenantId, input.invoiceId);
      const [authoritative] = examinedPayments ?? [];
      if (examinedPayments?.length === 1 && authoritative.payment_method === input.provider &&
          Number(authoritative.amount) === input.amount && authoritative.status === 'completed') {
        effectiveInvoice = await restoreCreditDisplacedBySettlement(trx, tenantId, effectiveInvoice, paid);
      }
      return { paymentId: existing.payment_id, newStatus: effectiveInvoice.status, totalPaid: paid,
        alreadyRecorded: true, postedInvoice: effectiveInvoice };
    }

    const [payment] = await payments
      .insert({
        tenant: tenantId,
        invoice_id: input.invoiceId,
        amount: input.amount,
        payment_method: input.provider,
        payment_date: input.paymentDate ?? new Date(),
        reference_number: referenceNumber || null,
        notes: input.notes ?? null,
        ...(input.paymentMetadata ? { metadata: input.paymentMetadata } : {})
      })
      .returning('payment_id');

    await input.applyPendingOffsets?.(trx);
    const paid = await sumPayments(trx, tenantId, input.invoiceId);
    if (input.restoreExcessCredit) {
      effectiveInvoice = await restoreCreditDisplacedBySettlement(trx, tenantId, effectiveInvoice, paid);
    }
    const status = await applyStatus(trx, tenantId, effectiveInvoice, paid);

    if (status === 'paid') {
      await settlePrepaidReplenishmentInvoice(trx, tenantId, input.invoiceId);
    }

    await insertTransaction(trx, tenantId, {
      clientId: effectiveInvoice.client_id,
      invoiceId: input.invoiceId,
      amount: input.amount,
      type: 'payment',
      description:
        input.transactionDescription
        ?? (referenceNumber
          ? `Payment received via ${input.provider} - ${referenceNumber}`
          : `Payment received via ${input.provider}`),
      metadata: {
        payment_provider: input.provider,
        reference_number: referenceNumber || null,
        currency: paymentCurrency,
        ...(input.transactionMetadata ?? {})
      }
    });

    // Real outside settlements are always accepted immediately; coordinate
    // AlgaPay amend/withdraw or flag reconciliation mismatch atomically in `trx`.
    // Skip when AlgaPay itself posts its own settlement so it never flags itself
    // as an outside-payment mismatch.
    const isAlgaPayOrigin =
      input.skipAlgaPayDelegationGuard === true ||
      input.provider.trim().toLowerCase() === 'algapay';
    if (!isAlgaPayOrigin) {
      await guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant: tenantId,
        invoiceId: input.invoiceId,
        mutationKind: 'outside_payment',
        totalAmount: Number(effectiveInvoice.total_amount),
        creditApplied: Number(effectiveInvoice.credit_applied ?? 0),
        totalPaid: paid,
        outsidePayment: {
          paymentId: payment.payment_id as string,
          method: input.provider,
          amountMinor: input.amount,
        },
        actorUserId: input.actorUserId ?? null,
      });
    }

    return { paymentId: payment.payment_id as string, newStatus: status, totalPaid: paid, alreadyRecorded: false, postedInvoice: effectiveInvoice };
  });

  if (alreadyRecorded) {
    return { success: true, paymentRecorded: false, paymentId, newStatus, totalPaid, clientId: invoice.client_id, alreadyRecorded: true };
  }

  const balanceInvoice = input.restoreExcessCredit ? postedInvoice : invoice;
  const balanceDue = computeBalanceDue({
    totalAmount: Number(balanceInvoice.total_amount),
    creditApplied: Number(balanceInvoice.credit_applied ?? 0),
    totalPaid,
  });

  const postCommitEffects: ExternalPaymentPostCommitEffects = {
    invoiceId: input.invoiceId,
    paymentId,
    clientId: invoice.client_id,
    amount: input.amount,
    currency: paymentCurrency,
    provider: input.provider,
    referenceNumber,
    newStatus,
    totalPaid,
    balanceDue,
    source: input.source,
    gatewayTransactionId: input.gatewayTransactionId,
    actorUserId: input.actorUserId,
    externalLinkId: input.externalLinkId,
  };

  if (input.deferPostCommitEffects) {
    return {
      success: true,
      paymentRecorded: true,
      paymentId,
      newStatus,
      totalPaid,
      clientId: invoice.client_id,
      postCommitEffects,
    };
  }

  await publishPaymentRecorded(knex, tenantId, input, {
    paymentId,
    clientId: invoice.client_id,
    currency: paymentCurrency,
  });

  // Fire-and-forget: push the payment to QBO on the next sync cycle.
  // Must never throw — a producer failure must not fail the payment action.
  // The push applier refuses an op with a blank reference, so a manually
  // entered payment with none (cash) falls back to the Alga payment id: the
  // provider record still carries a reference that leads back here, instead of
  // the op retrying its way to 'skipped' and counting as a sync error.
  void enqueueExternalPaymentPush(knex, tenantId, {
    invoiceId: input.invoiceId,
    paymentId,
    amountCents: input.amount,
    provider: input.provider,
    referenceNumber: referenceNumber || paymentId
  });

  // Every balance mutation is reconciled immediately, not just terminal ones.
  // A partial payment or credit application leaves the invoice below the
  // amount its Checkout session was created for, so any still-active link
  // whose stored amount no longer matches the remaining balance must be
  // retired now — not deferred until the next Pay Now/email demand. Registered
  // EE handlers retire terminal links outright and retire stale-balance links
  // when `balanceDue` is provided. Handler failures are isolated (logged,
  // never thrown) so the payment recording itself is unaffected.
  await notifyInvoiceTerminalStatus({
    knex,
    tenantId,
    invoiceId: input.invoiceId,
    newStatus,
    balanceDue,
    settledReference: referenceNumber || undefined,
    settledExternalId: input.externalLinkId,
  });

  return {
    success: true,
    paymentRecorded: true,
    paymentId,
    newStatus,
    totalPaid,
    clientId: invoice.client_id
  };
}

export interface ExternalPaymentReversalInput {
  invoiceId: string;
  /** Amount being reversed, in cents (positive; stored negated) */
  amount: number;
  provider: string;
  referenceNumber: string;
  paymentDate?: Date;
  notes?: string;
  /** Extra metadata persisted on the offsetting `invoice_payments.metadata` JSONB column */
  paymentMetadata?: Record<string, unknown>;
  transactionMetadata?: Record<string, unknown>;
  transactionDescription?: string;
  /**
   * The invoice_payments row this reversal offsets. Set by the user-facing
   * "Reverse payment" action: it links the two rows and makes the reversal
   * idempotent under concurrency (a second attempt returns alreadyRecorded
   * instead of zeroing the invoice twice).
   */
  reversedPaymentRowId?: string;
  /**
   * Skip the AlgaPay payment-reversal delegation guard (used when AlgaPay itself
   * posts its own refund, return, or lost dispute reversal).
   */
  skipAlgaPayDelegationGuard?: boolean;
  /**
   * Allow multiple partial reversals/corrections against the same original payment
   * (e.g. AlgaPay partial refund followed by a second refund or late ACH return;
   * callers deduplicate by their own transaction/allocation identity ledger).
   */
  allowMultiplePartialReversals?: boolean;
  /** Persist linked effects in this transaction before deriving invoice status. */
  postReversalEffects?: (trx: Knex.Transaction, reversal: { paymentId: string; transactionId: string }) => Promise<void>;
  settleFullyCredited?: boolean;
  /** Flag decision resolved before opening an event or snapshot transaction. */
  collectionEnabled?: boolean;
}

/**
 * Reverse a previously recorded external payment (edited or deleted in the
 * external system, or reversed by the MSP in AlgaPSA). Mirrors the refund
 * pattern: an offsetting negative invoice_payments row (audit trail
 * preserved), a payment_reversal transaction, and a status recompute. The
 * single copy of that logic — every reversal path lands here.
 */
export async function reverseExternalPayment(
  knex: Knex,
  tenantId: string,
  input: ExternalPaymentReversalInput
): Promise<ExternalPaymentResult> {
  const invoice = await getInvoice(knex, tenantId, input.invoiceId);
  if (!invoice) {
    return { success: false, paymentRecorded: false, error: `Invoice not found: ${input.invoiceId}` };
  }

  const algaPayEnabled = input.collectionEnabled ??
    (!knex.isTransaction && await isAlgaPayFlagEnabled({ tenantId }).catch(() => false));
  const { paymentId, newStatus, totalPaid, alreadyRecorded, blockedError, errorCode } = await knex.transaction(async (trx) => {
    const lockedInvoice = await tenantDb(trx, tenantId).table('invoices')
      .where({ invoice_id: input.invoiceId })
      .forUpdate()
      .first<InvoiceRow | undefined>();
    const effectiveInvoice = lockedInvoice ?? invoice;

    // Under the invoice lock, so two reversals of the same payment row queue
    // and the loser sees that it is already spent rather than crediting the
    // invoice twice. Deliberately the shared reading of "already reversed":
    // the accounting sync keys its reversal rows on the EXTERNAL payment, so
    // the marker reference alone would not recognize its work as a reversal of
    // this row.
    if (input.reversedPaymentRowId && !input.allowMultiplePartialReversals) {
      const reversed = await loadReversedPaymentIds(trx, tenantId, input.invoiceId);
      if (reversed.has(input.reversedPaymentRowId)) {
        const existing = await tenantDb(trx, tenantId).table('invoice_payments')
          .where({
            invoice_id: input.invoiceId,
            reference_number: reversalReferenceFor(input.reversedPaymentRowId)
          })
          .first<{ payment_id: string } | undefined>();
        const paid = await sumPayments(trx, tenantId, input.invoiceId);
        return {
          // Absent when the sync wrote the reversal: its row is keyed on the
          // external payment, and the caller refuses on alreadyRecorded anyway.
          paymentId: existing?.payment_id,
          newStatus: effectiveInvoice.status,
          totalPaid: paid,
          alreadyRecorded: true,
          blockedError: undefined as string | undefined,
        };
      }
    }

    // Single canonical AlgaPay delegation guard before writing the reversal.
    // Skip when AlgaPay itself posts its own refund, return, or dispute loss.
    const isAlgaPayOrigin =
      input.skipAlgaPayDelegationGuard === true ||
      input.provider.trim().toLowerCase() === 'algapay';
    let reversalDelegated = false;
    const targetPaymentId = input.reversedPaymentRowId ??
      input.transactionMetadata?.reversed_payment_row ??
      input.paymentMetadata?.reversed_payment_id;
    if (!isAlgaPayOrigin && typeof targetPaymentId === 'string' &&
      await isLinkedAdjustmentPayment(trx, tenantId, targetPaymentId)) {
      return {
        paymentId: undefined,
        newStatus: effectiveInvoice.status,
        totalPaid: await sumPayments(trx, tenantId, input.invoiceId),
        alreadyRecorded: false,
        blockedError: LINKED_PAYMENT_MESSAGE,
        errorCode: 'linked_adjustment_payment' as const,
      };
    }
    if (!isAlgaPayOrigin) {
      const currentPaid = await sumPayments(trx, tenantId, input.invoiceId);
      const projectedPaid = currentPaid - Math.abs(input.amount);
      const reversalGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant: tenantId,
        invoiceId: input.invoiceId,
        mutationKind: 'payment_reversal',
        totalAmount: Number(effectiveInvoice.total_amount),
        creditApplied: Number(effectiveInvoice.credit_applied ?? 0),
        totalPaid: projectedPaid,
        reason: input.notes ?? 'payment_reversed',
      });
      if (isAlgaPayDelegationGuardBlocked(reversalGuard)) {
        return {
          paymentId: undefined,
          newStatus: effectiveInvoice.status,
          totalPaid: currentPaid,
          alreadyRecorded: false,
          blockedError: reversalGuard.message,
        };
      }
      reversalDelegated = reversalGuard.delegated === true;
    } else if (algaPayEnabled) {
      reversalDelegated = await hasAlgaPayDelegation(trx, tenantId, input.invoiceId);
    }

    const rowMetadata =
      input.reversedPaymentRowId || input.paymentMetadata
        ? {
            ...(input.paymentMetadata ?? {}),
            ...(input.reversedPaymentRowId ? { reversed_payment_id: input.reversedPaymentRowId } : {}),
          }
        : undefined;

    const [payment] = await tenantDb(trx, tenantId).table('invoice_payments')
      .insert({
        tenant: tenantId,
        invoice_id: input.invoiceId,
        amount: -Math.abs(input.amount),
        payment_method: input.provider,
        // Deliberately "now", not the original TxnDate: a reversal is a new
        // bookkeeping event recognized when the sync observes it; backdating
        // it would rewrite a period that may already be reconciled.
        payment_date: input.paymentDate ?? new Date(),
        reference_number: input.referenceNumber,
        notes: input.notes ?? null,
        status: 'reversed',
        ...(rowMetadata ? { metadata: rowMetadata } : {})
      })
      .returning('payment_id');

    const transactionId = await insertTransaction(trx, tenantId, {
      clientId: effectiveInvoice.client_id,
      invoiceId: input.invoiceId,
      amount: -Math.abs(input.amount),
      type: 'payment_reversal',
      description:
        input.transactionDescription ?? `Payment reversed via ${input.provider} - ${input.referenceNumber}`,
      metadata: {
        payment_provider: input.provider,
        reference_number: input.referenceNumber,
        ...(input.reversedPaymentRowId ? { reversed_payment_id: input.reversedPaymentRowId } : {}),
        ...(input.transactionMetadata ?? {})
      }
    });

    const paymentId = payment.payment_id as string;
    let correctedInvoice = effectiveInvoice;
    if (input.postReversalEffects) {
      await input.postReversalEffects(trx, { paymentId, transactionId });
      correctedInvoice = (await getInvoice(trx, tenantId, input.invoiceId)) ?? effectiveInvoice;
    }
    const paid = await sumPayments(trx, tenantId, input.invoiceId);
    const settleFullyCredited = input.settleFullyCredited || (algaPayEnabled && reversalDelegated &&
      isAlgaPaySettlementEligibleInvoice(effectiveInvoice));
    const status = await applyStatus(trx, tenantId, correctedInvoice, paid, settleFullyCredited);

    return {
      paymentId,
      newStatus: status,
      totalPaid: paid,
      alreadyRecorded: false,
      blockedError: undefined as string | undefined,
    };
  });

  if (blockedError) {
    return {
      success: false,
      paymentRecorded: false,
      error: blockedError,
      ...(errorCode ? { errorCode } : {}),
    };
  }

  return {
    success: true,
    paymentRecorded: !alreadyRecorded,
    paymentId,
    newStatus,
    totalPaid,
    clientId: invoice.client_id,
    ...(alreadyRecorded ? { alreadyRecorded: true } : {})
  };
}
