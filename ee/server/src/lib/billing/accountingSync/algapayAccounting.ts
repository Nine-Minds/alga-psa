import type { Knex } from 'knex';
import { algapayAdjustmentTables, algapayTables, tenantDb } from '@alga-psa/db';
import { getStoredQboCredentialsMap } from '@alga-psa/integrations/lib/qbo/qboClientService';
import { getStoredXeroConnections } from '@alga-psa/integrations/lib/xero/xeroClientService';
import { resolveXeroDefaultSelection } from '@alga-psa/integrations/lib/xero/xeroRealmIdentity';
import { getAccountingSyncSettings } from '@alga-psa/billing/services/accountingSync/accountingSyncSettings';
import { minor, sumMinor } from '@alga-psa/billing/services/algapay/adjustmentQuoteCalculation';
import type {
  AdjustmentAccountingResult,
  ConfirmedAdjustmentPosting,
} from '@alga-psa/billing/services/accountingSync/algapayAccounting';

async function resolveDestination(trx: Knex.Transaction, tenant: string) {
  const [{ defaultRealm }, qbo, xero] = await Promise.all([
    getAccountingSyncSettings(trx, tenant),
    getStoredQboCredentialsMap(tenant, { strict: true }),
    getStoredXeroConnections(tenant, { strict: true }),
  ]);
  const companies = Object.keys(qbo);
  const connections = Object.keys(xero);
  if (!companies.length && !connections.length) return null;

  // The generic export resolver has fallback defaults. Accounting obligations
  // need a deliberate destination whenever there is more than one candidate.
  const xeroDefault = resolveXeroDefaultSelection(xero, defaultRealm);
  const company = defaultRealm
    ? companies.find(id => id === defaultRealm)
    : connections.length === 0 && companies.length === 1 ? companies[0] : undefined;
  const connection = xeroDefault.status === 'resolved'
    ? xeroDefault.connectionId
    : !defaultRealm && companies.length === 0 && connections.length === 1 ? connections[0] : undefined;
  if (xeroDefault.status === 'ambiguous' || Boolean(company) === Boolean(connection)) {
    throw new Error('Select an unambiguous accounting organisation before posting this AlgaPay adjustment');
  }
  if (company) {
    if (!company.trim() || qbo[company]?.realmId !== company) {
      throw new Error('The stored QuickBooks connection has an inconsistent company identity');
    }
    return { adapter_type: 'quickbooks_online', target_realm: company, target_organisation_id: company };
  }
  const target = connection ? xero[connection] : undefined;
  if (!target || !connection?.trim() || target.connectionId !== connection || !target.xeroTenantId?.trim()) {
    throw new Error('The stored Xero connection has an inconsistent organisation identity');
  }
  return { adapter_type: 'xero', target_realm: connection, target_organisation_id: target.xeroTenantId };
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
): Promise<AdjustmentAccountingResult> {
  const { adjustment, effect } = posting;
  const tenant = adjustment.tenant;
  if (effect.tenant !== tenant || effect.adjustment_id !== adjustment.adjustment_id) {
    throw new Error('AlgaPay accounting effect does not belong to its adjustment');
  }
  const operations = () => tenantDb(trx, tenant).table('accounting_sync_operations');
  const binding = { algapay_effect_id: effect.effect_id };
  const existing = await operations().where(binding).first('op_id');
  if (existing) return { status: 'queued', operationId: existing.op_id };

  const destination = await resolveDestination(trx, tenant);
  if (!destination) return { status: 'not_configured' };

  const [inserted] = await operations().insert({
    tenant,
    ...binding,
    ...destination,
    operation: posting.kind,
    alga_entity_type: 'algapay_adjustment_effect',
    alga_entity_id: effect.effect_id,
    status: 'pending',
    payload: await buildPayload(trx, posting),
  })
    .onConflict(trx.raw('(tenant, algapay_effect_id) WHERE algapay_effect_id IS NOT NULL') as unknown as string)
    .ignore()
    .returning('op_id');
  const operation = inserted ?? await operations().where(binding).first('op_id');
  if (!operation) throw new Error('Could not persist the confirmed AlgaPay accounting effect');
  return { status: 'queued', operationId: operation.op_id };
}
