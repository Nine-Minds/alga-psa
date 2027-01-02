import { isRefundCreditBlocked } from './adjustmentRefundConflict';
import type { Knex } from 'knex';
import {
  algapayAdjustmentTables,
  algapayTables,
  tenantDb,
  withTransaction,
  type AlgapayAdjustmentAttemptRow,
  type AlgapayAdjustmentEffectRow,
  type AlgapayAdjustmentRow,
} from '@alga-psa/db';
import { lockTenantBilling } from '../../lib/billing/billingMutationLock';
import { prepareAdjustmentAccounting, queueAdjustmentAccounting } from '../accountingSync/algapayAccounting';
import { numberCreditNote, postNegativeInvoiceCredit } from '../../lib/negativeInvoiceCredit';
import { queueTaxProviderRefund } from '../../lib/tax-provider/queueRefund';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import { recordAdjustmentNotices } from './adjustmentNoticeIntents';

interface RefundCreditRequest {
  tenant: string;
  adjustmentId: string;
  legId: string;
  attemptId: string;
  leaseToken?: string;
}

/** Prepare before taking billing, invoice, fulfillment or AlgaPay sync locks. */
export async function prepareRefundCreditAccounting(tenant: string) {
  return { tenant, connections: await prepareAdjustmentAccounting(tenant) };
}

type PreparedRefundCreditAccounting = Awaited<ReturnType<typeof prepareRefundCreditAccounting>>;

export async function creditWorkTime(trx: Knex.Transaction): Promise<Date> {
  const result = await trx.raw('SELECT clock_timestamp() AS now');
  return result.rows[0].now;
}

export function ownsCreditWork(attempt: AlgapayAdjustmentAttemptRow, leaseToken: string, now: Date) {
  return attempt.state === 'processing' && attempt.lease_token === leaseToken &&
    attempt.lease_expires_at !== null && attempt.lease_expires_at > now;
}

export class RefundCreditClaimLost extends Error {}

function issuanceResult(effect: AlgapayAdjustmentEffectRow) {
  if (!effect.credit_note_invoice_id || !effect.credit_tracking_id) {
    throw new Error('Refund credit issuance has incomplete financial links');
  }
  return {
    effectId: effect.effect_id,
    creditNoteInvoiceId: effect.credit_note_invoice_id,
    transactionId: effect.transaction_id,
    creditTrackingId: effect.credit_tracking_id,
    attemptId: effect.attempt_id,
  };
}

async function resolveLegacyProfile(
  trx: Knex.Transaction,
  adjustment: AlgapayAdjustmentRow,
  delegationId: string | null,
) {
  // The successful publish snapshot was recorded for this invoice and its
  // settlement delegation. Current profile settings cannot establish history.
  const commands = delegationId ? await algapayTables(trx, adjustment.tenant).commandOutbox()
    .where({
      connection_id: adjustment.connection_id,
      delegation_id: delegationId,
      operation: 'payment_request.publish',
      status: 'succeeded',
    })
    .select('payload') : [];
  const profiles = new Set<unknown>();
  for (const { payload } of commands) {
    if (
      payload?.invoice_id !== adjustment.source_invoice_id ||
      payload?.client_id !== adjustment.client_id ||
      payload?.currency !== adjustment.currency_code
    ) {
      throw new Error('Refund credit source has conflicting publish history. Review the original invoice and settlement.');
    }
    if (payload.billing_profile_id) profiles.add(payload.billing_profile_id);
  }

  const [profile] = profiles;
  if (profiles.size !== 1 || typeof profile !== 'string') {
    throw new Error('Cannot resolve the original billing profile from settlement history. Review the source invoice before issuing credit.');
  }
  return profile;
}

/**
 * Issue the financial effect for an admitted credit leg and mark the leg and
 * winning attempt succeeded. The caller supplies persisted identities only.
 * A replay returns the winning attempt and financial IDs, even when invoked
 * with another attempt for the same leg. Errors propagate to the transaction
 * owner. A caller supplying a transaction must pass the result of
 * prepareRefundCreditAccounting for this tenant from before taking posting
 * locks, and must let the transaction roll back on error.
 */
export async function issueRefundCredit(
  connection: Knex | Knex.Transaction,
  { tenant, adjustmentId, legId, attemptId, leaseToken }: RefundCreditRequest,
  preparedAccounting?: PreparedRefundCreditAccounting,
) {
  const accounting = connection.isTransaction
    ? preparedAccounting
    : await prepareRefundCreditAccounting(tenant);
  if (!accounting) {
    throw new Error('Prepare refund credit accounting before acquiring caller-owned transaction locks');
  }
  if (accounting.tenant !== tenant) {
    throw new Error('Prepared refund credit accounting belongs to a different tenant');
  }
  return withTransaction(connection, async (trx) => {
    const ledger = algapayAdjustmentTables(trx, tenant);
    const db = tenantDb(trx, tenant);
    const adjustment = await ledger.adjustments().findOne({ adjustment_id: adjustmentId });
    if (!adjustment) throw new Error('Refund credit adjustment not found');
    if (adjustment.mode === 'repayment') throw new Error('Repayment adjustments are cash-only');

    // Follow billing mutation lock order: tenant billing, source invoice,
    // fulfillment leg, then attempt. Read the effect after acquiring the leg.
    await lockTenantBilling(trx, tenant);
    const source = await db.table('invoices').where({ invoice_id: adjustment.source_invoice_id })
      .forUpdate().first();
    const leg = await ledger.legs().lockOne({ adjustment_id: adjustmentId, leg_id: legId });
    if (leg?.kind !== 'credit') throw new Error('Refund credit leg not found');
    const attempt = await ledger.attempts().lockOne({
      adjustment_id: adjustmentId, leg_id: legId, attempt_id: attemptId,
    });
    if (!attempt) throw new Error('Refund credit attempt does not belong to the leg');

    const existing = await ledger.effects().findOne({ leg_id: legId, effect_kind: 'credit_issuance' });
    if (existing) return issuanceResult(existing);
    if (await isRefundCreditBlocked(trx, tenant, adjustment, leg)) {
      throw new RefundCreditClaimLost('Refund credit is blocked by cash refund evidence');
    }

    if (leaseToken) {
      const latest = await ledger.attempts().latest(adjustmentId, legId);
      if (latest?.attempt_id !== attemptId || !ownsCreditWork(attempt, leaseToken, await creditWorkTime(trx))) {
        throw new RefundCreditClaimLost('Refund credit attempt ownership changed');
      }
    } else if (attempt.lease_token) {
      throw new RefundCreditClaimLost('Refund credit attempt has a worker lease');
    }

    const canIssue = (state: string) => state === 'reserved' || state === 'processing';
    if (!canIssue(leg.state) || !canIssue(attempt.state) || attempt.command_id || attempt.remote_ref) {
      throw new Error('Refund credit requires an active local issuance attempt');
    }

    const amount = Number(leg.reserved_minor);
    let entitledAmount = Number(adjustment.credit_minor);
    if (leg.replaces_leg_id) {
      const replaced = await ledger.legs().findOne({ adjustment_id: adjustmentId, leg_id: leg.replaces_leg_id });
      if (replaced?.kind !== 'cash' || replaced.state !== 'replaced') {
        throw new Error('Refund credit does not have a valid replacement entitlement');
      }
      entitledAmount = Number(replaced.reserved_minor);
    }

    if (
      !source?.finalized_at || source.invoice_type !== 'standard' ||
      source.is_prepayment || ['draft', 'cancelled', 'void'].includes(source.status) ||
      source.client_id !== adjustment.client_id || source.currency_code !== adjustment.currency_code ||
      !Number.isSafeInteger(amount) || amount <= 0 || amount !== entitledAmount ||
      amount > Number(source.total_amount)
    ) {
      throw new Error('Refund credit source invoice or reserved amount is inconsistent with the adjustment');
    }

    const pay = algapayTables(trx, tenant);
    const allocation = await pay.allocationIdentities().where({
      connection_id: adjustment.connection_id, allocation_id: adjustment.source_allocation_id,
      transaction_id: adjustment.source_transaction_id, invoice_id: source.invoice_id,
      alga_payment_id: adjustment.source_payment_id, currency_code: adjustment.currency_code,
    }).first();
    const settlement = await pay.transactionIdentities().where({
      connection_id: adjustment.connection_id, transaction_id: adjustment.source_transaction_id,
      currency_code: adjustment.currency_code, transaction_kind: 'payment',
    }).first();
    const payment = await db.table('invoice_payments').where({
      payment_id: adjustment.source_payment_id, invoice_id: source.invoice_id,
    }).first();
    if (
      !payment || (payment.status && payment.status !== 'completed') ||
      !settlement?.applied_at || !allocation?.applied_at || Number(payment.amount) !== Number(allocation.amount_minor) ||
      amount > Number(allocation.amount_minor) || Number(allocation.amount_minor) > Number(settlement.amount_minor)
    ) {
      throw new Error('Refund credit source payment or allocation does not match a settled AlgaPay transaction');
    }

    if (settlement.delegation_id && !await pay.invoiceDelegations().where({
      connection_id: adjustment.connection_id, delegation_id: settlement.delegation_id, invoice_id: source.invoice_id,
    }).first('delegation_id')) {
      throw new Error('Refund credit settlement delegation does not belong to the original invoice');
    }

    const profileId = source.billing_profile_id ?? await resolveLegacyProfile(trx, adjustment, settlement.delegation_id);
    if (profileId !== adjustment.billing_profile_id || profileId !== leg.billing_profile_id) {
      throw new Error('Refund credit billing profile conflicts with the original invoice. Review the adjustment before issuing credit.');
    }

    const sourceUsesTaxProvider = isTaxProviderInvoice(source);
    // The adjustment's composite foreign key guarantees profile ownership by this client.
    const allocations = await ledger.componentAllocations().findMany({ adjustment_id: adjustmentId, leg_id: legId });
    if (allocations.reduce((total, part) => total + Number(part.gross_minor), 0) !== amount) {
      throw new Error('Refund credit components do not reconcile to the reserved amount');
    }
    const components = await ledger.components().findMany({ adjustment_id: adjustmentId });
    const sourceItems = new Map(components.map(component => [component.component_id, component.source_item_id]));
    const charges = await db.table('invoice_charges').where({ invoice_id: source.invoice_id })
      .whereIn('item_id', [...sourceItems.values()])
      .select(
        ...(sourceUsesTaxProvider
          ? ['item_id', 'description', 'service_id', 'location_id', 'is_taxable', 'tax_treatment', 'tax_region']
          : ['item_id', 'description', 'service_id']),
      );
    const chargesById = new Map(charges.map(charge => [charge.item_id, charge]));
    const lines = allocations.map(part => {
      const sourceItem = sourceItems.get(part.component_id);
      const original = sourceItem && chargesById.get(sourceItem);
      if (!original) throw new Error('Refund credit component is missing its original invoice charge');
      return {
        description: original.description,
        service_id: original.service_id,
        ...(sourceUsesTaxProvider
          ? {
            location_id: original.location_id ?? null,
            is_taxable: original.is_taxable,
            tax_treatment: original.tax_treatment ?? null,
            tax_region: original.tax_region ?? null,
          }
          : {}),
        quantity: 1,
        unit_price: -Number(part.discounted_base_minor),
        net_amount: -Number(part.discounted_base_minor),
        tax_amount: -Number(part.tax_minor),
        total_price: -Number(part.gross_minor),
        is_manual: true,
      };
    });

    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    await ledger.creditOrigins().insert({ credit_origin_id: legId, billing_profile_id: profileId });
    const [note] = await db.table('invoices').insert({
      tenant,
      ...await numberCreditNote(trx, tenant),
      client_id: adjustment.client_id,
      billing_profile_id: profileId,
      currency_code: adjustment.currency_code,
      refund_origin_leg_id: legId,
      ...(sourceUsesTaxProvider ? { tax_provider: source.tax_provider, tax_source: 'internal' } : {}),
      total_amount: -amount,
      subtotal: lines.reduce((total, line) => total + line.net_amount, 0),
      tax: lines.reduce((total, line) => total + line.tax_amount, 0),
      status: 'sent',
      is_manual: true,
      finalized_at: date,
      invoice_date: date,
      due_date: date,
      credit_expiration_date: null,
    }).returning(['invoice_id', 'invoice_number']);
    await db.table('invoice_charges').insert(lines.map(line => ({ ...line, tenant, invoice_id: note.invoice_id })));

    const { transactionId, creditId } = await postNegativeInvoiceCredit(trx, tenant, {
      invoice_id: note.invoice_id,
      invoice_number: note.invoice_number,
      client_id: adjustment.client_id,
      billing_profile_id: profileId,
      currency_code: adjustment.currency_code,
      refund_origin_leg_id: legId,
      total_amount: -amount,
    }, async () => undefined);

    const [effect] = await ledger.effects().insert({
      adjustment_id: adjustmentId,
      leg_id: legId,
      attempt_id: attemptId,
      effect_kind: 'credit_issuance',
      source_effect_key: legId,
      transaction_id: transactionId,
      credit_note_invoice_id: note.invoice_id,
      credit_tracking_id: creditId,
      amount_minor: amount,
    });

    if (sourceUsesTaxProvider) {
      await queueTaxProviderRefund(trx, tenant, note.invoice_id, {
        originalInvoiceId: source.invoice_id,
      });
    }

    await queueAdjustmentAccounting(trx, { adjustment, effect, kind: 'algapay_spendable_credit' }, accounting.connections);

    const resolvedAt = leaseToken ? await creditWorkTime(trx) : new Date();
    if (leaseToken && !ownsCreditWork(attempt, leaseToken, resolvedAt)) {
      throw new RefundCreditClaimLost('Refund credit lease expired during issuance');
    }
    const resolved = { state: 'succeeded' as const, resolved_at: resolvedAt, updated_at: resolvedAt };
    await ledger.legs().update({ leg_id: legId }, resolved);
    await ledger.attempts().update({ adjustment_id: adjustmentId, leg_id: legId, attempt_id: attemptId }, {
      ...resolved, lease_token: null, lease_expires_at: null,
    });
    await recordAdjustmentNotices(trx, tenant, [{
      adjustmentId, kind: 'credit_available', subjectId: legId, legId, attemptId, amountMinor: amount,
    }]);
    return issuanceResult(effect);
  });
}
