import type { Knex } from 'knex';
import { algapayAdjustmentTables, algapayTables, tenantDb } from '@alga-psa/db';
import { getStoredQboCredentialsMap } from '@alga-psa/integrations/lib/qbo/qboClientService';
import { getStoredXeroConnections } from '@alga-psa/integrations/lib/xero/xeroClientService';
import { getAccountingSyncSettings } from '@alga-psa/billing/services/accountingSync/accountingSyncSettings';
import { minor, sumMinor } from '@alga-psa/billing/services/algapay/adjustmentQuoteCalculation';
import type {
  AdjustmentAccountingConnections,
  AdjustmentAccountingResult,
  ConfirmedAdjustmentPosting,
} from '@alga-psa/db';

export async function readAdjustmentAccountingConnections(tenant: string): Promise<AdjustmentAccountingConnections> {
  const [qbo, xero] = await Promise.allSettled([
    getStoredQboCredentialsMap(tenant, { strict: true }),
    getStoredXeroConnections(tenant, { strict: true }),
  ]);
  const candidates: AdjustmentAccountingConnections['candidates'] = [];
  const unavailableProviders: AdjustmentAccountingConnections['unavailableProviders'] = [];
  if (qbo.status === 'fulfilled') {
    for (const [targetRealm, credentials] of Object.entries(qbo.value)) {
      candidates.push({
        adapterType: 'quickbooks_online', targetRealm,
        organisationId: targetRealm.trim() && credentials?.realmId === targetRealm ? targetRealm : null,
      });
    }
  } else {
    unavailableProviders.push('quickbooks_online');
  }
  if (xero.status === 'fulfilled') {
    for (const [targetRealm, connection] of Object.entries(xero.value)) {
      candidates.push({
        adapterType: 'xero', targetRealm,
        organisationId: targetRealm.trim() && connection?.connectionId === targetRealm &&
          typeof connection.xeroTenantId === 'string' && connection.xeroTenantId.trim() ? connection.xeroTenantId : null,
      });
    }
  } else {
    unavailableProviders.push('xero');
  }
  return { tenant, observedAt: new Date().toISOString(), candidates, unavailableProviders };
}

async function resolveDestination(
  trx: Knex.Transaction,
  tenant: string,
  connections?: AdjustmentAccountingConnections,
) {
  if (connections && connections.tenant !== tenant) throw new Error('Accounting identity belongs to a different tenant');
  if (connections && !connections.candidates.length && !connections.unavailableProviders.length) return null;

  // Read settings through the posting transaction. The credential snapshot
  // contains only identities and was obtained before acquiring posting locks.
  const { defaultRealm } = await getAccountingSyncSettings(trx, tenant);
  const candidates = connections?.candidates ?? [];
  const matches = defaultRealm
    ? candidates.filter(candidate => candidate.targetRealm === defaultRealm || candidate.organisationId === defaultRealm)
    : candidates;
  const [selected] = matches;
  const reason = !connections || connections.unavailableProviders.length ? 'connection_identity_unavailable'
    : matches.length > 1 ? 'ambiguous_destination'
    : !selected ? 'stale_destination'
    : !selected.organisationId ? 'invalid_destination_identity'
    : null;

  if (reason || !selected?.organisationId) {
    return {
      adapter_type: 'algapay_unresolved',
      target_realm: null,
      target_organisation_id: null,
      prerequisite: {
        reason,
        defaultRealm,
        candidates,
        observedAt: connections?.observedAt ?? null,
        unavailableProviders: connections?.unavailableProviders ?? [],
      },
    };
  }
  return {
    adapter_type: selected.adapterType,
    target_realm: selected.targetRealm,
    target_organisation_id: selected.organisationId,
  };
}

async function readComponents(trx: Knex.Transaction, posting: ConfirmedAdjustmentPosting) {
  if (posting.kind === 'algapay_repayment_reversal') return [];
  const { adjustment, effect } = posting;
  const ledger = algapayAdjustmentTables(trx, adjustment.tenant);
  const parts = await ledger.componentAllocations().findMany({
    adjustment_id: adjustment.adjustment_id, leg_id: effect.leg_id,
  }, { column: 'component_id' });
  const snapshots = await ledger.components().findMany({ adjustment_id: adjustment.adjustment_id });
  const byId = new Map(snapshots.map(component => [component.component_id, component]));

  const components = parts.map(part => {
    const snapshot = byId.get(part.component_id);
    if (!snapshot || snapshot.source_invoice_id !== adjustment.source_invoice_id) {
      throw new Error('Accounting component is missing its original invoice line');
    }
    const grossMinor = minor(part.gross_minor, 'accounting gross');
    const discountedBaseMinor = minor(part.discounted_base_minor, 'accounting discounted base');
    const taxMinor = minor(part.tax_minor, 'accounting tax');
    if (sumMinor([discountedBaseMinor, taxMinor]) !== grossMinor ||
      sumMinor(part.tax_components.map(tax => minor(tax.amount, 'accounting tax component'))) !== taxMinor) {
      throw new Error('Accounting component does not reconcile to the stored leg allocation');
    }
    return {
      componentId: part.component_id,
      sourceItemId: snapshot.source_item_id,
      adjustmentQuantity: String(snapshot.quantity),
      grossMinor,
      discountedBaseMinor,
      discountMinor: minor(part.discount_minor, 'accounting discount'),
      taxMinor,
      taxComponents: part.tax_components,
      accountingDimensions: part.accounting_dimensions,
    };
  });
  if (sumMinor(components.map(component => component.grossMinor)) !== minor(effect.amount_minor, 'accounting effect amount')) {
    throw new Error('Accounting components do not reconcile to the confirmed AlgaPay effect');
  }
  return components;
}

async function buildPayload(trx: Knex.Transaction, posting: ConfirmedAdjustmentPosting) {
  const { adjustment, effect } = posting;
  const confirmedAmountMinor = minor(effect.amount_minor, 'accounting effect amount', 1);
  const components = await readComponents(trx, posting);
  const cash = posting.kind === 'algapay_spendable_credit' ? null : {
    ...posting.reversal,
    paymentId: effect.reversal_payment_id,
    amountMinor: confirmedAmountMinor,
  };
  // The source payment fee is historical context. It is never allocated to
  // the legs or subtracted from customer compensation.
  const fees = await algapayTables(trx, adjustment.tenant).feeRecords()
    .where({ connection_id: adjustment.connection_id })
    .whereIn('transaction_id', [...new Set([adjustment.source_transaction_id, ...(cash ? [cash.transactionId] : [])])])
    .orderBy('fee_id');

  return {
    version: 1,
    adjustmentId: adjustment.adjustment_id,
    legId: effect.leg_id,
    attemptId: effect.attempt_id,
    effectId: effect.effect_id,
    postedAt: effect.posted_at,
    transactionId: effect.transaction_id,
    clientId: adjustment.client_id,
    billingProfileId: adjustment.billing_profile_id,
    currency: adjustment.currency_code,
    source: {
      invoiceId: adjustment.source_invoice_id,
      paymentId: adjustment.source_payment_id,
      allocationId: adjustment.source_allocation_id,
      transactionId: adjustment.source_transaction_id,
      connectionId: adjustment.connection_id,
    },
    confirmedAmountMinor,
    priceReductionMinor: posting.kind === 'algapay_repayment_reversal' ? 0 : confirmedAmountMinor,
    taxReductionMinor: sumMinor(components.map(component => component.taxMinor)),
    availableCreditCreatedMinor: posting.kind === 'algapay_spendable_credit' ? confirmedAmountMinor : 0,
    components,
    cash,
    fees: fees.map(fee => ({
      feeId: fee.fee_id,
      transactionId: fee.transaction_id,
      originalTransactionId: fee.original_transaction_id,
      kind: fee.fee_kind,
      amountMinor: minor(fee.amount_minor, 'accounting fee'),
      currency: fee.currency_code,
      method: fee.method,
      occurredAt: fee.occurred_at,
    })),
    creditNoteInvoiceId: posting.kind === 'algapay_cash_correction' ? posting.noteInvoiceId : effect.credit_note_invoice_id,
    creditTrackingId: effect.credit_tracking_id,
    consumedCorrection: posting.kind === 'algapay_cash_correction' ? {
      effectId: posting.correction.effect_id,
      transactionId: posting.correction.transaction_id,
      allocationId: posting.correction.credit_allocation_id,
    } : null,
  };
}

export async function persistAdjustmentAccounting(
  trx: Knex.Transaction,
  posting: ConfirmedAdjustmentPosting,
  connections?: AdjustmentAccountingConnections,
): Promise<AdjustmentAccountingResult> {
  const { adjustment, effect } = posting;
  const tenant = adjustment.tenant;
  if (effect.tenant !== tenant || effect.adjustment_id !== adjustment.adjustment_id) {
    throw new Error('AlgaPay accounting effect does not belong to its adjustment');
  }
  const operations = () => tenantDb(trx, tenant).table('accounting_sync_operations');
  const binding = { algapay_effect_id: effect.effect_id };
  const existing = await operations().where(binding).first('op_id', 'target_realm');
  if (existing) return { status: existing.target_realm ? 'queued' : 'blocked', operationId: existing.op_id };

  const destination = await resolveDestination(trx, tenant, connections);
  if (!destination) return { status: 'not_configured' };

  const { prerequisite, ...route } = destination;
  const [inserted] = await operations().insert({
    tenant,
    ...binding,
    ...route,
    operation: posting.kind,
    alga_entity_type: 'algapay_adjustment_effect',
    alga_entity_id: effect.effect_id,
    status: 'pending',
    payload: {
      ...await buildPayload(trx, posting),
      ...(prerequisite && { destinationPrerequisite: prerequisite }),
    },
  })
    .onConflict(trx.raw('(tenant, algapay_effect_id) WHERE algapay_effect_id IS NOT NULL') as unknown as string)
    .ignore()
    .returning(['op_id', 'target_realm']);
  const operation = inserted ?? await operations().where(binding).first('op_id', 'target_realm');
  if (!operation) throw new Error('Could not persist the confirmed AlgaPay accounting effect');
  return { status: operation.target_realm ? 'queued' : 'blocked', operationId: operation.op_id };
}

let deliveryModule: Promise<typeof import('./adjustmentDelivery')> | undefined;

function loadDeliveryModule() {
  deliveryModule ??= import('./adjustmentDelivery').catch(error => {
    deliveryModule = undefined;
    throw error;
  });
  return deliveryModule;
}

export async function planAdjustmentDelivery(
  scope: import('@alga-psa/billing/services/accountingSync/accountingSync.types').AdjustmentSyncScope,
  schedule = true,
  includeCashNoteRefund = false,
) {
  const { planDelivery } = await loadDeliveryModule();
  return planDelivery(scope, readAdjustmentAccountingConnections, schedule, includeCashNoteRefund);
}

export async function findAdjustmentInvoiceVoidHold(
  scope: import('@alga-psa/billing/services/accountingSync/accountingSync.types').AdjustmentSyncScope,
  invoiceId: string,
) {
  const { findInvoiceVoidHold } = await loadDeliveryModule();
  return findInvoiceVoidHold(scope, invoiceId);
}

export async function hasAdjustmentCreditInAccounting(trx: Knex.Transaction, tenant: string, invoiceId: string) {
  const { hasCreditDrawInAccounting } = await loadDeliveryModule();
  return hasCreditDrawInAccounting(trx, tenant, invoiceId);
}

export async function filterConfirmedAdjustmentEchoes(
  scope: import('@alga-psa/billing/services/accountingSync/accountingSync.types').AdjustmentSyncScope,
  changes: import('@alga-psa/types').AccountingExternalChange[],
  adapter?: import('@alga-psa/types').AccountingExportAdapter,
) {
  const { filterEchoes } = await loadDeliveryModule();
  const { reviewAdjustmentObservation, prepareInboundWriteLookup } = await import('./adjustmentReconciliation');
  const lookupWrites = await prepareInboundWriteLookup(scope, readAdjustmentAccountingConnections, async () =>
    adapter?.type === scope.adapterType ? adapter.adjustmentAccounting?.(scope.tenantId, scope.targetRealm) : undefined);
  return filterEchoes(scope, changes, readAdjustmentAccountingConnections,
    (change, review) => reviewAdjustmentObservation(scope, change, review), lookupWrites);
}

export async function reconcileAdjustmentDelivery(
  scope: import('@alga-psa/billing/services/accountingSync/accountingSync.types').AdjustmentSyncScope,
  adapter: import('@alga-psa/types').AccountingExportAdapter,
) {
  const { reconcileAdjustmentOperations } = await import('./adjustmentReconciliation');
  await reconcileAdjustmentOperations(scope, readAdjustmentAccountingConnections, async () =>
    adapter.type === scope.adapterType ? adapter.adjustmentAccounting?.(scope.tenantId, scope.targetRealm) : undefined);
}
