import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { reverseCreditApplicationsForInvoice } from './creditReversal';
import { lockCreditRowsInCanonicalOrder } from './creditRowLock';
import { findLinkedVoidRefusal } from './algapayLinkedRecords';
import { suppressPrepaidReplenishmentForVoidedInvoice } from './prepaidAutoReplenishment';
import { voidHourBlocksForVoidedInvoice } from '../services/prepaidBlockLifecycleService';
import {
  describeInvoicePaymentSources,
  providerLabelForSource,
  type PaymentSourceDescriptor,
} from './payments/paymentSources';
import {
  AlgaPayDelegationMutationBlockedError,
  findAlgaPayVoidBlocker,
  guardAlgaPayDelegatedInvoiceMutationInTx,
  isAlgaPayDelegationGuardBlocked,
} from '../services/algapay/delegationMutationGuard';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { queueTaxProviderVoid } from './tax-provider/queueVoid';

/**
 * Local invoice-void primitive shared by the user-facing void action
 * (voidInvoiceActions) and the accounting-sync external-void applier (an
 * invoice voided in QuickBooks/Xero is voided in Alga too). Permission checks,
 * remote enqueue and audit stay with the callers; this module owns the
 * guards and the state change itself.
 */

export type LocalVoidOutcome = { ok: true } | { ok: false; error: string; code?: string };

export const CREDIT_ISSUANCE_TYPES = ['credit_issuance', 'credit_issuance_from_negative_invoice'] as const;

export interface VoidableInvoiceRow {
  invoice_id: string;
  client_id: string;
  status: string | null;
  finalized_at: string | null;
  total_amount: number | string | null;
  invoice_number?: string | null;
  invoice_type?: string | null;
  is_prepayment?: boolean | null;
  credit_applied?: number | string | null;
  tax_provider?: string | null;
  tax_source?: string | null;
}

export function isCreditNoteInvoice(invoice: VoidableInvoiceRow): boolean {
  return (
    invoice.invoice_type === 'credit_note' ||
    (Number(invoice.total_amount ?? 0) < 0 && !invoice.is_prepayment)
  );
}

/** Stable machine codes for a refused void. Recorded by the sync callers. */
export type LocalVoidBlockerCode =
  | 'payments_recorded'
  | 'credit_note_credit_applied'
  | 'active_attempt_reservation'
  | 'remote_already_settled'
  | 'linked_refund_note'
  | 'linked_adjustment_source';

export interface LocalVoidBlocker {
  code: LocalVoidBlockerCode;
  /** English sentence naming the payment sources and what to do about them. */
  message: string;
  /** Key for user-facing callers; `messageParams` carries `{ sources }`. */
  messageKey: string;
  messageParams?: Record<string, string | number>;
  /** Present for 'payments_recorded' whenever the rows could be read. */
  payments?: PaymentSourceDescriptor[];
}

const VOID_KEY_PREFIX = 'msp/invoicing:errors.void';

const CREDIT_NOTE_CREDIT_BLOCKER: LocalVoidBlocker = {
  code: 'credit_note_credit_applied',
  message: 'This credit note has applied credit. Unapply the credit before voiding.',
  messageKey: `${VOID_KEY_PREFIX}.creditNoteCreditApplied`,
};

function labelForSource(source: PaymentSourceDescriptor): string {
  if (source.source === 'quickbooks' || source.source === 'xero' || source.source === 'algapay') {
    const provider = providerLabelForSource(source.source);
    return source.externalReference
      ? `${provider} payment ${source.externalReference}`
      : `a ${provider} payment`;
  }
  // Manual and gateway money both read best as what the operator sees on the
  // row: "check 1042", "stripe pi_3Qa...".
  const method = source.method ?? (source.source === 'gateway' ? 'payment provider' : 'manual');
  return source.externalReference ? `${method} ${source.externalReference}` : method;
}

/**
 * Builds the refusal from the payment sources, so the message says WHERE the
 * money came from and what the operator can do about it: a manual payment can
 * be reversed in AlgaPSA, a synced one belongs to the accounting system, and a
 * gateway or AlgaPay payment has to be refunded there. The payment-source read
 * is best-effort — when it yields nothing the historical generic sentence stands.
 */
function buildPaymentsBlocker(sources: PaymentSourceDescriptor[]): LocalVoidBlocker {
  if (sources.length === 0) {
    return {
      code: 'payments_recorded',
      message: 'Unwind payments before voiding.',
      messageKey: `${VOID_KEY_PREFIX}.paymentsRecorded`,
      payments: [],
    };
  }

  const list = sources.map(labelForSource).join(', ');
  const kinds = new Set(sources.map((source) => source.source));
  const variant = kinds.size > 1
    ? 'Mixed'
    : kinds.has('manual')
      ? 'Manual'
      : kinds.has('gateway') || kinds.has('algapay')
        ? 'Gateway'
        : 'Integration';

  const message = variant === 'Manual'
    ? `Reverse the payments recorded in AlgaPSA (${list}) before voiding this invoice.`
    : variant === 'Gateway'
      ? kinds.has('algapay')
        ? `This invoice has payments taken through AlgaPay (${list}). Refund them through AlgaPay before voiding.`
        : `This invoice has payments taken through a payment provider (${list}). Refund them there before voiding.`
      : variant === 'Integration'
        ? `This invoice has payments from your accounting system (${list}). Delete or edit them there and the next sync will reverse them here, or reverse them in AlgaPSA only.`
        : `Unwind the payments on this invoice (${list}) before voiding it.`;

  return {
    code: 'payments_recorded',
    // Flat key per variant: i18next cannot hold a string and a nested group at
    // the same key, and `paymentsRecorded` is the keyless generic above.
    message,
    messageKey: `${VOID_KEY_PREFIX}.paymentsRecorded${variant}`,
    messageParams: { sources: list },
    payments: sources,
  };
}

/**
 * Unlocked fast-fail guards: linked AlgaPay corrections, recorded payments and
 * consumed credit-note credit all block a void. Returns a structured reason, or null when clear: the code
 * is stable for the sync callers, the message names where the payments came
 * from for the operator. The authoritative re-check for consumed credit runs
 * under lock inside voidInvoiceLocally (TOCTOU).
 */
export async function findLocalVoidBlocker(
  knex: Knex,
  tenant: string,
  invoice: VoidableInvoiceRow
): Promise<LocalVoidBlocker | null> {
  const invoiceId = invoice.invoice_id;

  // First: refunding the remaining payments would not make this void possible.
  const linkedRefusal = await findLinkedVoidRefusal(knex, tenant, invoiceId);
  if (linkedRefusal) return linkedRefusal;

  let paymentSum = 0;
  try {
    const paymentRow = await tenantDb(knex, tenant).table('invoice_payments')
      .where({ invoice_id: invoiceId })
      .sum('amount as total')
      .first();
    paymentSum = Number(paymentRow?.total ?? 0);
  } catch {
    paymentSum = 0;
  }
  if (paymentSum > 0) {
    return buildPaymentsBlocker(await describeInvoicePaymentSources(knex, tenant, invoiceId));
  }

  if (isCreditNoteInvoice(invoice)) {
    const creditIssuanceTxns = await tenantDb(knex, tenant).table('transactions')
      .where({ invoice_id: invoiceId })
      .whereIn('type', [...CREDIT_ISSUANCE_TYPES])
      .select('transaction_id');
    const txnIds = creditIssuanceTxns.map((t: any) => t.transaction_id);

    if (txnIds.length > 0) {
      const consumedCredit = await tenantDb(knex, tenant).table('credit_tracking')
        .whereIn('transaction_id', txnIds)
        .where(knex.raw('remaining_amount < amount'))
        .first('credit_id');

      if (consumedCredit) {
        return CREDIT_NOTE_CREDIT_BLOCKER;
      }
    }
  }

  const algapayBlocker = await findAlgaPayVoidBlocker(knex, tenant, invoiceId);
  if (algapayBlocker) {
    return {
      code: algapayBlocker.code,
      message: algapayBlocker.message,
      messageKey:
        algapayBlocker.code === 'active_attempt_reservation'
          ? `${VOID_KEY_PREFIX}.activeAttemptReservation`
          : `${VOID_KEY_PREFIX}.remoteAlreadySettled`,
    };
  }

  return null;
}

export interface VoidInvoiceLocallyParams {
  /** Pre-transaction snapshot of the invoice (client, total, type). */
  invoice: VoidableInvoiceRow;
  /** `status` and `credit_applied` re-read under the caller's FOR UPDATE lock. */
  lockedInvoice: {
    status: string | null;
    credit_applied?: number | string | null;
    tax_provider?: string | null;
    tax_source?: string | null;
  };
  reason: string;
  /** Null for system-driven voids (accounting sync). */
  actorUserId: string | null;
  now: string;
  /** Extra metadata for the invoice_cancelled transaction (provenance). */
  transactionMetadata?: Record<string, unknown>;
}

/**
 * Void body. The caller holds the invoice row lock and has checked lifecycle
 * and export eligibility. Statement order matters for the lock-order
 * contract with credit application (invoice row first, credit rows after).
 */
export async function voidInvoiceLocally(
  trx: Knex.Transaction,
  tenant: string,
  params: VoidInvoiceLocallyParams
): Promise<LocalVoidOutcome> {
  const { invoice, lockedInvoice, reason, actorUserId, now } = params;
  const invoiceId = invoice.invoice_id;

  // Authoritative linked-correction check, under the caller's invoice lock and
  // before any write.
  const linkedRefusal = await findLinkedVoidRefusal(trx, tenant, invoiceId);
  if (linkedRefusal) {
    return { ok: false, error: linkedRefusal.message, code: linkedRefusal.code };
  }

  // Authoritative read-only AlgaPay delegation blocker check under lock before
  // touching hour blocks, credits, or invoices (no writes when blocked).
  const algapayBlocker = await findAlgaPayVoidBlocker(trx, tenant, invoiceId, { forUpdate: true });
  if (algapayBlocker) {
    return { ok: false, error: algapayBlocker.message, code: algapayBlocker.code };
  }

  // Hour blocks minted by this invoice: pending ones release, unused active
  // ones are voided, a used block refuses the void. Runs before any write.
  const blockOutcome = await voidHourBlocksForVoidedInvoice(trx, tenant, invoiceId, actorUserId, now, reason);
  if (blockOutcome.ok === false) {
    return { ok: false, error: blockOutcome.error };
  }

  if (isCreditNoteInvoice(invoice)) {
    // Claw back the issued pool credit, or the customer keeps spendable
    // phantom credit that no longer exists in the accounting system.
    const creditIssuanceTxns = await tenantDb(trx, tenant).table('transactions')
      .where({ invoice_id: invoiceId })
      .whereIn('type', [...CREDIT_ISSUANCE_TYPES])
      .select('transaction_id', 'client_id', 'amount');

    // Consumed-credit re-check under lock: queues behind an in-flight
    // application (lock order invoice row, then credit rows).
    if (creditIssuanceTxns.length > 0) {
      const lockedCreditRows = await lockCreditRowsInCanonicalOrder(
        tenantDb(trx, tenant).table('credit_tracking')
          .whereIn('transaction_id', creditIssuanceTxns.map((t: any) => t.transaction_id))
      ).select('amount', 'remaining_amount');

      const consumedUnderLock = lockedCreditRows.some(
        (row: any) => Number(row.remaining_amount) < Number(row.amount)
      );
      if (consumedUnderLock) {
        return { ok: false, error: 'This credit note has applied credit. Unapply the credit before voiding.' };
      }
    }

    for (const txn of creditIssuanceTxns) {
      const creditRow = await tenantDb(trx, tenant).table('credit_tracking')
        .where({ transaction_id: txn.transaction_id })
        .first('credit_id', 'remaining_amount');

      if (creditRow && Number(creditRow.remaining_amount) > 0) {
        const clawedBack = Number(creditRow.remaining_amount);

        await tenantDb(trx, tenant).table('credit_tracking')
          .where({ credit_id: creditRow.credit_id })
          .update({ remaining_amount: 0, updated_at: now });

        await tenantDb(trx, tenant).table('transactions').insert({
          transaction_id: uuidv4(),
          client_id: txn.client_id,
          invoice_id: invoiceId,
          amount: -clawedBack,
          type: 'credit_adjustment',
          status: 'completed',
          description: `Issued credit clawed back: credit note voided (${reason})`,
          created_at: now,
          balance_after: null,
          tenant,
          metadata: {
            reversal_of: txn.transaction_id,
            credit_id: creditRow.credit_id,
            reason: 'credit_note_voided',
            voided_by: actorUserId
          }
        });
      }
    }
  } else if (Number(lockedInvoice.credit_applied ?? 0) > 0) {
    // Standard invoice: restore every credit application (repeat-safe).
    await reverseCreditApplicationsForInvoice(trx, tenant, invoiceId, actorUserId, 'invoice_voided');
  }

  await tenantDb(trx, tenant).table('invoices')
    .where({ invoice_id: invoiceId })
    .update({ status: 'cancelled', updated_at: now });

  // Coordinate AlgaPay withdrawal atomically with the cancellation.
  // Local writes (hour blocks, credits, invoice status) have already run in `trx`,
  // so any unexpected guard refusal MUST throw to roll back the transaction atomically
  // rather than returning `{ ok: false }` (which callers commit when not throwing).
  const algapayGuard = await guardAlgaPayDelegatedInvoiceMutationInTx({
    trx,
    tenant,
    invoiceId,
    mutationKind: 'void',
    reason,
    actorUserId,
    now: new Date(now),
  });
  if (isAlgaPayDelegationGuardBlocked(algapayGuard)) {
    throw new AlgaPayDelegationMutationBlockedError({
      code: algapayGuard.code,
      message: algapayGuard.message,
      delegationId: algapayGuard.delegationId,
      connectionId: algapayGuard.connectionId,
      pendingRevocationQueued: algapayGuard.pendingRevocationQueued,
      commandId: algapayGuard.commandId,
    });
  }

  // Terminal for this replenishment episode, but the invoice row survives:
  // keep the link and suppress scans until settlement or explicit deletion.
  await suppressPrepaidReplenishmentForVoidedInvoice(trx, tenant, invoiceId);

  await tenantDb(trx, tenant).table('transactions').insert({
    transaction_id: uuidv4(),
    client_id: invoice.client_id,
    invoice_id: invoiceId,
    amount: -Number(invoice.total_amount ?? 0),
    type: 'invoice_cancelled',
    status: 'completed',
    description: `Invoice voided: ${reason}`,
    created_at: now,
    balance_after: null,
    tenant,
    metadata: {
      reason,
      voided_by: actorUserId,
      ...(params.transactionMetadata ?? {})
    }
  });

  // The provider hears of the void from the queue, never from here. Plain
  // non-provider invoices exit here without touching tax_provider_* tables.
  const effectiveInvoice = {
    tax_provider: lockedInvoice.tax_provider !== undefined ? lockedInvoice.tax_provider : invoice.tax_provider,
    tax_source: lockedInvoice.tax_source !== undefined ? lockedInvoice.tax_source : invoice.tax_source,
  };
  if (isTaxProviderInvoice(effectiveInvoice)) {
    await queueTaxProviderVoid(trx, tenant, {
      invoiceId,
      reason: 'voided',
      invoiceNumber: invoice.invoice_number ?? null,
      clientId: invoice.client_id ?? null,
    });
  }

  return { ok: true };
}
