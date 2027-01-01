import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { tenantDb, type AlgapayAdjustmentEffectRow } from '@alga-psa/db';
import type { AdjustmentAccountingEconomics, AdjustmentAccountingRemoteRecord } from '@alga-psa/types';
import type {
  AccountingSyncOperation, AdjustmentSyncWork,
} from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import { AdjustmentQuoteError, minor, sumMinor } from '@alga-psa/billing/services/algapay/adjustmentQuoteCalculation';
import type { ExternalEntityMappingRow } from '@alga-psa/billing/services/accountingSync/syncMappingLedger';
import { adjustmentStepMappings, drawReachedProvider, usableAdjustmentMapping, type DeliveryWork } from './adjustmentDelivery';
import { hasPendingDeletion } from './adjustmentInboundEvidence';

function exactMinor(value: unknown): number {
  return minor(value, 'reconciliation', Number.MIN_SAFE_INTEGER);
}

type PeerCreditStep = {
  operationId: string;
  invoiceId: string;
  step: 'credit_application' | 'credit_restoration';
  reference: string;
  remoteId: string | null;
  deltaMinor: number;
  lastAttempt: string | null;
  uncertain: boolean;
};

/**
 * A cancelled invoice stays open in the provider until its queued void is
 * delivered, so that is the balance to verify against until then.
 */
async function awaitingProviderVoid(conn: Knex, operation: AccountingSyncOperation, invoiceId: string) {
  const db = tenantDb(conn, operation.tenant);
  const destination = { target_realm: operation.target_realm };
  const queued = await db.table('accounting_sync_operations').where({
    ...destination, adapter_type: operation.adapter_type, operation: 'void_invoice',
    alga_entity_type: 'invoice', alga_entity_id: invoiceId,
  }).whereIn('status', ['pending', 'in_progress']).first('op_id');
  if (!queued) return false;
  return !await db.table('tenant_external_entity_mappings').where({
    integration_type: operation.adapter_type, external_realm_id: operation.target_realm,
    alga_entity_type: 'invoice', alga_entity_id: invoiceId,
  }).whereIn('sync_status', ['voided', 'external_voided']).first('id');
}

/** Other spendable credits can contribute to the same invoice's receivable. */
async function peerCreditSteps(
  conn: Knex, operation: AccountingSyncOperation, invoiceId: string, remoteInvoiceId: string, currency: string,
  cancelled: boolean,
): Promise<PeerCreditStep[] | undefined> {
  const db = tenantDb(conn, operation.tenant);
  const query = db.table('algapay_adjustment_effects as draw').where({ 'draw.effect_kind': 'credit_application' });
  db.tenantJoin(query, 'credit_allocations as allocation', 'allocation.allocation_id', 'draw.credit_allocation_id', {
    on(join) {
      join.on('allocation.transaction_id', '=', 'draw.transaction_id');
    },
  });
  db.tenantJoin(query, 'transactions as payment', 'payment.transaction_id', 'draw.transaction_id');
  db.tenantJoin(query, 'algapay_adjustment_effects as issuance', 'issuance.leg_id', 'draw.leg_id');
  db.tenantJoin(query, 'accounting_sync_operations as owner', 'owner.algapay_effect_id', 'issuance.effect_id');
  const draws = await query.where({
    'allocation.invoice_id': invoiceId, 'payment.invoice_id': invoiceId, 'payment.currency_code': currency,
    'payment.type': 'credit_application', 'payment.status': 'completed', 'issuance.effect_kind': 'credit_issuance',
    'owner.operation': 'algapay_spendable_credit', 'owner.adapter_type': operation.adapter_type,
    'owner.target_organisation_id': operation.target_organisation_id,
  }).whereNot('owner.op_id', operation.op_id).whereRaw("owner.payload->>'currency' = ?", [currency])
    .select('draw.effect_id', 'draw.amount_minor', 'draw.transaction_id', 'issuance.credit_tracking_id',
      'owner.op_id', 'owner.target_realm')
    .orderBy('draw.effect_id');

  const steps: PeerCreditStep[] = [];
  for (const draw of draws) {
    const amount = minor(draw.amount_minor, 'reconciliation', 1);
    const restorations = await db.table('transactions').where({
      invoice_id: invoiceId, type: 'credit_adjustment', status: 'completed', currency_code: currency,
    }).whereRaw("metadata->>'reversal_of' = ?", [draw.transaction_id]).select('transaction_id', 'metadata');
    if (restorations.length > 1) return;
    const [restoration] = restorations;
    const restored = restoration?.metadata?.restored_credits;
    const matching = Array.isArray(restored) ? restored.filter(credit => credit.creditId === draw.credit_tracking_id) : [];
    if (restoration && (matching.length !== 1 || matching[0].amount !== amount)) return;
    // Returned before it was ever written: its owner will not write it either.
    if (restoration && cancelled && !await drawReachedProvider(conn, operation.tenant, draw.op_id, draw.effect_id)) continue;
    const work: { step: 'credit_application' | 'credit_restoration'; reference: string; deltaMinor: number }[] = [
      { step: 'credit_application', reference: draw.effect_id, deltaMinor: amount },
    ];
    if (restoration) work.push({
      step: 'credit_restoration', reference: `${draw.effect_id}:${restoration.transaction_id}`, deltaMinor: -amount,
    });

    for (const { step, reference, deltaMinor } of work) {
      const activity = { operationId: draw.op_id, invoiceId: remoteInvoiceId, step, reference };
      const mappings = () => db.table<ExternalEntityMappingRow>('tenant_external_entity_mappings').where({
        alga_entity_type: adjustmentStepMappings[step], alga_entity_id: draw.effect_id,
      });
      const saved = await db.table('algapay_accounting_steps').where({ op_id: draw.op_id, step, reference }).first();
      if (saved) {
        const record: AdjustmentAccountingRemoteRecord = saved.remote_record;
        const links = await mappings();
        const verified = saved.effect_id === draw.effect_id && saved.adapter_type === operation.adapter_type &&
          saved.organisation_id === operation.target_organisation_id && saved.prerequisite_ids.invoice === remoteInvoiceId &&
          record.binding.tenantId === operation.tenant && record.binding.operationId === draw.op_id &&
          record.binding.targetRealm === draw.target_realm && record.binding.organisationId === operation.target_organisation_id &&
          record.binding.adapterType === operation.adapter_type && record.remoteId === saved.remote_id &&
          record.step === step && record.reference === reference && record.effectId === draw.effect_id &&
          links.length === 1 && usableAdjustmentMapping(links[0], record) && !await hasPendingDeletion(conn, record);
        steps.push({
          ...activity, remoteId: verified ? saved.remote_id : null, deltaMinor: verified ? 0 : deltaMinor,
          lastAttempt: null, uncertain: !verified,
        });
        continue;
      }
      // An unresolved intent can already have changed the invoice. Record
      // that uncertainty independently of the balance used for delivery.
      const journal = db.table('algapay_accounting_evidence').where({ op_id: draw.op_id })
        .whereRaw("evidence->>'step' = ? AND evidence->>'reference' = ?", [step, reference]);
      const attempt = await journal.clone().where({ kind: 'write_started' })
        .orderBy('created_at', 'desc').orderBy('event_id').first('event_id', conn.raw('created_at::text AS started_at'));
      const lookup = attempt && await journal.clone().where({ kind: 'lookup' }).where('created_at', '>', attempt.started_at)
        .orderBy('created_at', 'desc').orderBy('event_id').first('evidence');
      const mapping = await mappings().where({ integration_type: operation.adapter_type })
        .where(builder => builder.where({ external_realm_id: draw.target_realm })
          .orWhereRaw("metadata->>'organisationId' = ?", [operation.target_organisation_id])).first('id');
      steps.push({
        ...activity, remoteId: null, deltaMinor, lastAttempt: attempt?.event_id ?? null,
        uncertain: Boolean(mapping || (attempt && lookup?.evidence.outcome !== 'absent')),
      });
    }
  }
  return steps;
}

export async function readExpectedEconomics(
  conn: Knex, operation: AccountingSyncOperation, work: AdjustmentSyncWork[],
) {
  return readCheckedEconomics(conn, operation, work);
}

export async function readDeliveryEconomics(
  conn: Knex, operation: AccountingSyncOperation, work: AdjustmentSyncWork[], pending: AdjustmentSyncWork[],
) {
  return readCheckedEconomics(conn, operation, work, pending);
}

async function readCheckedEconomics(
  conn: Knex, operation: AccountingSyncOperation, work: AdjustmentSyncWork[], pending?: AdjustmentSyncWork[],
) {
  try {
    return await readEconomics(conn, operation, work, pending);
  } catch (error) {
    if (error instanceof AdjustmentQuoteError) return;
    throw error;
  }
}

async function readEconomics(
  conn: Knex, operation: AccountingSyncOperation, work: AdjustmentSyncWork[], pending?: AdjustmentSyncWork[],
) {
  const db = tenantDb(conn, operation.tenant);
  const payload = operation.payload;
  if (!payload || !operation.algapay_effect_id) return;
  const source = payload.source as { invoiceId: string; paymentId: string } | undefined;
  const currency = payload.currency;
  if (!source || typeof currency !== 'string') return;
  const effect = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .where({ effect_id: operation.algapay_effect_id }).first();
  if (!effect || effect.effect_id !== payload.effectId || effect.adjustment_id !== payload.adjustmentId ||
    effect.leg_id !== payload.legId) return;
  const correction = work.find(step => step.step === 'correction');
  if (!correction?.remoteIds?.invoice) return;
  const invoiceLinks = new Map([[source.invoiceId, correction.remoteIds.invoice]]);
  for (const step of work) {
    if (!step.targetInvoiceId) continue;
    if (!step.remoteIds?.invoice) {
      // A later pending step can still be waiting for its invoice mapping.
      // Back out its local credit below, even though there is no remote invoice to compare.
      if (pending?.includes(step)) continue;
      return;
    }
    invoiceLinks.set(step.targetInvoiceId, step.remoteIds.invoice);
  }
  // Undo local activity that has yet to reach the provider. A pending draw
  // adds back to the remote receivable and a pending restoration subtracts.
  const receivableDeltas = new Map<string, number>();
  for (const step of pending ?? []) {
    if (!step.targetInvoiceId || (step.step !== 'credit_application' && step.step !== 'credit_restoration')) return;
    const amount = minor(step.amountMinor, 'reconciliation', 1);
    const delta = step.step === 'credit_application' ? amount : -amount;
    receivableDeltas.set(step.targetInvoiceId, sumMinor([receivableDeltas.get(step.targetInvoiceId) ?? 0, delta]));
  }
  if (new Set(invoiceLinks.values()).size !== invoiceLinks.size) return;
  const payment = await db.table('invoice_payments')
    .where({ payment_id: source.paymentId, invoice_id: source.invoiceId }).first('amount');
  if (!payment) return;
  const sourcePaymentMinor = exactMinor(payment.amount);
  const effectMinor = exactMinor(effect.amount_minor);
  if (sourcePaymentMinor <= 0 || effectMinor <= 0 || effectMinor !== payload.confirmedAmountMinor) return;
  let sourceInvoiceMinor = 0;
  const receivables: [string, number][] = [];
  const peerCreditActivity: PeerCreditStep[] = [];
  for (const [invoiceId, remoteId] of invoiceLinks) {
    const invoice = await db.table('invoices').where({
      invoice_id: invoiceId, client_id: payload.clientId, currency_code: currency,
    }).first('total_amount', 'credit_applied', 'status');
    if (!invoice) return;
    const totalAmount = exactMinor(invoice.total_amount);
    if (invoiceId === source.invoiceId) sourceInvoiceMinor = totalAmount;
    // Keep completion evidence for final reconciliation even when the invoice
    // is noncollectible. Delivery only adjusts balances it can prove.
    const collectible = !['draft', 'cancelled', 'void'].includes(invoice.status) ||
      (invoice.status === 'cancelled' && await awaitingProviderVoid(conn, operation, invoiceId));
    const peers = !pending || collectible
      ? await peerCreditSteps(conn, operation, invoiceId, remoteId, currency, invoice.status === 'cancelled') : [];
    if (!peers || (pending && peers.some(step => step.uncertain))) return;
    peerCreditActivity.push(...peers);
    if (!collectible) {
      receivables.push([remoteId, 0]);
      continue;
    }
    const paymentSum = await db.table('invoice_payments').where({ invoice_id: invoiceId }).sum({ amount: 'amount' }).first();
    receivables.push([remoteId, Math.max(0, sumMinor([
      totalAmount, -exactMinor(invoice.credit_applied ?? 0), -exactMinor(paymentSum?.amount ?? 0),
      receivableDeltas.get(invoiceId) ?? 0, ...(pending ? peers.map(step => step.deltaMinor) : []),
    ]))]);
  }

  const spendable = operation.operation === 'algapay_spendable_credit';
  if (effect.effect_kind !== (spendable ? 'credit_issuance' : 'cash_reversal')) return;
  if (!spendable) {
    const reversal = await db.table('invoice_payments')
      .where({ payment_id: effect.reversal_payment_id, invoice_id: source.invoiceId }).first('amount');
    if (!reversal || exactMinor(reversal.amount) !== -effectMinor) return;
  }
  let remainingCreditMinor = 0;
  let creditActivity: { applicationIds: string[]; restorationIds: string[] } | undefined;
  if (spendable) {
    const tracking = await db.table('credit_tracking').where({
      credit_id: effect.credit_tracking_id, refund_origin_leg_id: effect.leg_id,
      client_id: payload.clientId, billing_profile_id: payload.billingProfileId,
    }).first('remaining_amount');
    if (!tracking) return;
    remainingCreditMinor = sumMinor([
      exactMinor(tracking.remaining_amount), ...receivableDeltas.values(),
    ]);
    const applications = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
      .where({ adjustment_id: effect.adjustment_id, leg_id: effect.leg_id, effect_kind: 'credit_application' })
      .select('effect_id', 'transaction_id').orderBy('effect_id');
    const restorations = await db.table('transactions').where({ type: 'credit_adjustment', status: 'completed' })
      .whereRaw("metadata ->> 'reversal_of' = ANY(?::text[])", [applications.map(row => row.transaction_id)])
      .select('transaction_id').orderBy('transaction_id');
    const netted = (correction as DeliveryWork).netted ?? [];
    creditActivity = {
      applicationIds: applications.map(row => row.effect_id)
        .filter(id => !netted.some(draw => draw.effectId === id)),
      restorationIds: restorations.map(row => row.transaction_id as string)
        .filter(id => !netted.some(draw => draw.restorationId === id)),
    };
    if (!isDeepStrictEqual(creditActivity.applicationIds,
      work.filter(step => step.step === 'credit_application').map(step => step.effectId).sort()) ||
      !isDeepStrictEqual(creditActivity.restorationIds,
        work.filter(step => step.step === 'credit_restoration').map(step => step.reference.split(':')[1]).sort())) return;
  }
  const repayment = operation.operation === 'algapay_repayment_reversal';
  const taxReductionMinor = exactMinor(payload.taxReductionMinor);
  const priceReduction = exactMinor(payload.priceReductionMinor);
  if (priceReduction !== (repayment ? 0 : effectMinor) || taxReductionMinor < 0 ||
    taxReductionMinor > priceReduction || remainingCreditMinor < 0 || remainingCreditMinor > effectMinor) return;
  const economics: AdjustmentAccountingEconomics = {
    currency, sourceInvoiceMinor, sourcePaymentMinor, effectMinor,
    cashMovementMinor: spendable ? 0 : -effectMinor,
    taxReductionMinor, revenueReductionMinor: priceReduction - taxReductionMinor,
    remainingCreditMinor, openReceivablesMinor: Object.fromEntries(receivables),
  };
  return { economics, creditActivity: creditActivity ?? null,
    ...(peerCreditActivity.length ? { peerCreditActivity } : {}) };
}

export function compareEconomics(expected: AdjustmentAccountingEconomics, observed: AdjustmentAccountingEconomics) {
  const differences: { field: string; expected: number | string | null; observed: number | string | null; deltaMinor?: string }[] = [];
  if (expected.currency !== observed.currency) {
    differences.push({ field: 'currency', expected: expected.currency, observed: observed.currency ?? null });
  }
  const compare = (field: string, local: number | undefined, remote: unknown) => {
    const value = typeof remote === 'number' && Number.isSafeInteger(remote) ? remote : null;
    if (value === null || local !== value) differences.push({
      field, expected: local ?? null, observed: value,
      ...(value !== null && local !== undefined && expected.currency === observed.currency
        ? { deltaMinor: String(BigInt(value) - BigInt(local)) } : {}),
    });
  };
  for (const key of ['sourceInvoiceMinor', 'sourcePaymentMinor', 'effectMinor', 'cashMovementMinor',
    'taxReductionMinor', 'revenueReductionMinor', 'remainingCreditMinor'] as const) {
    compare(key, expected[key], observed[key]);
  }
  const remoteReceivables = observed.openReceivablesMinor ?? {};
  for (const id of new Set([...Object.keys(expected.openReceivablesMinor), ...Object.keys(remoteReceivables)])) {
    compare(`openReceivablesMinor.${id}`, expected.openReceivablesMinor[id], remoteReceivables[id]);
  }
  return differences;
}
