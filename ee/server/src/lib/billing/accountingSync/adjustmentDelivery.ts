import type { Knex } from 'knex';
import { validate as isUuid } from 'uuid';
import { tenantDb, type AdjustmentAccountingConnections, type AlgapayAdjustmentEffectRow } from '@alga-psa/db';
import type { AccountingExternalChange, AdjustmentAccountingRemoteRecord, AdjustmentAccountingStep } from '@alga-psa/types';
import { ALGAPAY_ACCOUNTING_OPERATIONS } from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import type {
  AccountingSyncOperation, AdjustmentSyncPlan, AdjustmentSyncScope, AdjustmentSyncWork,
} from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import {
  getAccountingSyncSettings, type AccountingSyncSettings,
} from '@alga-psa/billing/services/accountingSync/accountingSyncSettings';
import { isInvoiceEligibleForAutoExport } from '@alga-psa/billing/services/accountingSync/syncProducers';
import { findInvoiceAccountingMapping } from '@alga-psa/billing/services/accountingSync/invoiceExportGuards';
import { collectAdjustmentOriginalHolds, SyncOperationsRepository } from '@alga-psa/billing/services/accountingSync/syncOperationsRepository';
import { resolveXeroRealmAliasIds } from '@alga-psa/integrations/lib/xero/xeroRealmIdentity';
import type { ExternalEntityMappingRow } from '@alga-psa/billing/services/accountingSync/syncMappingLedger';

const ACTIVE_INVOICE_STATUSES = ['sent', 'paid', 'overdue', 'partially_applied', 'pending'];
// Delivery records remote references under the step's mapping type and the
// immutable effect ID (the draw effect ID for application and restoration).
// The original document mappings still use the existing invoice/payment keys.
// A provider can confirm an inbound echo by recording organisationId,
// entityType and the exact observed syncToken on the step mapping.
export const adjustmentStepMappings = {
  correction: 'algapay_adjustment_effect',
  cash_note_refund: 'algapay_cash_note_refund',
  credit_application: 'algapay_credit_application',
  credit_restoration: 'algapay_credit_restoration',
} as const;
const STEP_MAPPING_TYPES: string[] = Object.values(adjustmentStepMappings);

export function usableAdjustmentMapping(mapping: ExternalEntityMappingRow, record: AdjustmentAccountingRemoteRecord) {
  return mapping.integration_type === record.binding.adapterType &&
    mapping.external_realm_id === record.binding.targetRealm &&
    mapping.metadata?.organisationId === record.binding.organisationId &&
    mapping.metadata?.entityType === record.entityType &&
    (!mapping.metadata?.adjustmentReference || mapping.metadata.adjustmentReference === record.reference) &&
    mapping.external_entity_id === record.remoteId && !mapping.deleted_at && mapping.metadata?.deleted !== true &&
    !['drift', 'reversed', 'unlinked', 'voided', 'external_voided'].includes(mapping.sync_status ?? '');
}

export type AdjustmentOwnershipClaim = {
  operationId: string;
  step: AdjustmentAccountingStep;
  reference: string;
  // A mapping claims a local effect even when its reference metadata is stale.
  effectId?: string;
};

type OwnershipEvidence = {
  durable?: AdjustmentOwnershipClaim;
  attested?: AdjustmentOwnershipClaim;
  mappings: {
    id: string;
    effectId: string;
    stepType: string;
    organisationId: string | null;
    boundOrganisationId: string | null;
    boundRealm: string | null;
    targetRealm: string | null;
    reference: string | null;
    claim?: AdjustmentOwnershipClaim;
  }[];
};

export type AdjustmentOwnershipDispute = {
  mappedOperationIds: string[];
  referenceOperationId: string;
  // Older observations contain only the operation IDs.
  mappedClaims?: AdjustmentOwnershipClaim[];
  referenceClaim?: AdjustmentOwnershipClaim;
  source?: 'external_mapping' | 'unbound_reference';
  evidence?: OwnershipEvidence;
};

export function ownershipDispute(
  mappedClaims: AdjustmentOwnershipClaim[], referenceClaim: AdjustmentOwnershipClaim,
  source?: AdjustmentOwnershipDispute['source'], evidence?: OwnershipEvidence,
): AdjustmentOwnershipDispute {
  return {
    mappedOperationIds: [...new Set(mappedClaims.map(claim => claim.operationId))].sort(),
    referenceOperationId: referenceClaim.operationId,
    mappedClaims, referenceClaim, ...(source ? { source } : {}), ...(evidence ? { evidence } : {}),
  };
}

export function referenceStep(reference: string, application: boolean): AdjustmentAccountingStep {
  if (reference.startsWith('cash-note-refund:')) return 'cash_note_refund';
  if (application) return reference.includes(':') ? 'credit_restoration' : 'credit_application';
  return 'correction';
}

export type ConnectionReader = (tenant: string) => Promise<AdjustmentAccountingConnections>;
type Readiness = Pick<AdjustmentSyncWork, 'state' | 'reason' | 'remoteIds'>;
export type DeliveryWork = AdjustmentSyncWork & {
  linkedCreditNoteId?: string;
  /** Draws returned locally before anything reached the provider. */
  netted?: { effectId: string; restorationId: string }[];
};
type DeliveryPlan = Omit<AdjustmentSyncPlan, 'work'> & { work: DeliveryWork[] };

const waiting = (reason: string): Readiness => ({ state: 'waiting', reason });
const blocked = (reason: string): Readiness => ({ state: 'blocked', reason });
const reviewRequired = (reason: string): Readiness => ({ state: 'review', reason });
const ready = (remoteIds: Record<string, string>): Readiness => ({ state: 'ready', remoteIds });

function destinationOrganisation(
  connections: AdjustmentAccountingConnections, tenant: string, adapterType: string, realm: string | null,
) {
  if (connections.tenant !== tenant || connections.unavailableProviders.some(provider => provider === adapterType)) return;
  const matches = connections.candidates.filter(candidate =>
    candidate.adapterType === adapterType && candidate.targetRealm === realm);
  return matches.length === 1 ? matches[0].organisationId : undefined;
}

export function destinationRealms(scope: AdjustmentSyncScope, organisation: string, connections: AdjustmentAccountingConnections) {
  if (scope.adapterType !== 'xero') return [scope.targetRealm];
  const candidates = connections.candidates.filter(candidate => candidate.adapterType === 'xero');
  const identities = Object.fromEntries(candidates.flatMap(candidate => candidate.organisationId ? [
    [candidate.targetRealm, { connectionId: candidate.targetRealm, xeroTenantId: candidate.organisationId }] as const,
  ] : []));
  return resolveXeroRealmAliasIds(identities, scope.targetRealm).filter(realm =>
    realm === scope.targetRealm || !candidates.some(candidate =>
      candidate.targetRealm === realm && candidate.organisationId !== organisation));
}

function mappingLookup(scope: AdjustmentSyncScope, organisation: string, realms: string[]) {
  const db = tenantDb(scope.knex, scope.tenantId);
  // A voided document still identifies what was already written against it.
  return async (entityType: string, id: string, includeVoided = false) => {
    const rows = await db.table<ExternalEntityMappingRow>('tenant_external_entity_mappings')
      .where({ alga_entity_type: entityType, alga_entity_id: id });
    const compatible = rows.filter(row =>
      row.integration_type === scope.adapterType && realms.includes(row.external_realm_id ?? '') &&
      !row.deleted_at && row.metadata?.deleted !== true && row.external_entity_id?.trim() &&
      (STEP_MAPPING_TYPES.includes(entityType)
        ? row.metadata?.organisationId === organisation
        : !row.metadata?.organisationId || row.metadata.organisationId === organisation) &&
      !['unlinked', 'drift', 'reversed', ...(includeVoided ? [] : ['voided', 'external_voided'])]
        .includes(row.sync_status ?? ''));
    const remoteIds = new Set(compatible.map(row => row.external_entity_id));
    return {
      id: remoteIds.size === 1 ? compatible[0].external_entity_id : undefined,
      entityTypes: new Set(compatible.flatMap(row => row.metadata?.entityType ? [row.metadata.entityType] : [])),
      references: new Set(compatible.flatMap(row => row.metadata?.adjustmentReference ? [row.metadata.adjustmentReference] : [])),
      // Existing incompatible links are historical ownership evidence.
      conflict: rows.length > 0 && remoteIds.size !== 1,
    };
  };
}
type FindMapping = ReturnType<typeof mappingLookup>;

function originalQueueReason(original: AccountingSyncOperation | undefined, kind: string): Readiness {
  // Delivery and mapping can be observed on separate cycles. A delivered
  // original without a usable mapping still cannot release its correction.
  if (!original || ['pending', 'in_progress', 'done'].includes(original.status)) {
    return waiting(`awaiting_original_${kind}_mapping`);
  }
  return blocked(`original_${kind}_export_requires_resolution`);
}

async function originalReadiness(
  scope: AdjustmentSyncScope, operation: AccountingSyncOperation, settings: AccountingSyncSettings,
  organisation: string, realms: string[], plan: AdjustmentSyncPlan, schedule: boolean,
): Promise<Readiness> {
  const source = operation.payload?.source as { invoiceId?: string; paymentId?: string } | undefined;
  const clientId = operation.payload?.clientId;
  const currency = operation.payload?.currency;
  if (!source?.invoiceId || !source.paymentId || typeof clientId !== 'string' || typeof currency !== 'string') {
    return blocked('missing_original_financial_identity');
  }
  const { invoiceId, paymentId } = source;

  // Separate the scheduling transaction from delivery. Lock the source row so
  // two effects (or cycles) cannot independently create prerequisite work.
  return scope.knex.transaction(async trx => {
    const db = tenantDb(trx, scope.tenantId);
    const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).forUpdate()
      .first('client_id', 'invoice_date', 'finalized_at', 'status', 'invoice_type', 'is_prepayment', 'tax_source', 'total_amount', 'currency_code');
    const payment = await db.table('invoice_payments').where({ payment_id: paymentId, invoice_id: invoiceId })
      .first('amount', 'payment_method', 'reference_number');
    const amount = Number(payment?.amount);
    if (!invoice || invoice.client_id !== clientId || invoice.currency_code !== currency ||
      !payment || !Number.isSafeInteger(amount) || amount <= 0) {
      return blocked('missing_original_financial_evidence');
    }

    const mapping = mappingLookup({ ...scope, knex: trx }, organisation, realms);
    const [customer, sale, settlement] = await Promise.all([
      mapping('client', clientId), mapping('invoice', invoiceId), mapping('invoice_payment', paymentId),
    ]);
    if (sale.conflict) return blocked('original_invoice_mapping_requires_resolution');
    if (settlement.conflict) return blocked('original_payment_mapping_requires_resolution');
    if (customer.conflict) return blocked('original_customer_mapping_requires_resolution');

    const repo = new SyncOperationsRepository(trx);
    const destination = { tenant: scope.tenantId, adapterType: scope.adapterType, targetRealm: scope.targetRealm };
    if (!sale.id) {
      const cutoff = Date.parse(settings.autoSyncStartDate?.slice(0, 10) ?? '');
      const documentDate = invoice.invoice_date ? new Date(invoice.invoice_date).getTime() : NaN;
      if (!invoice.finalized_at || !Number.isFinite(cutoff) || !Number.isFinite(documentDate)) {
        return blocked('missing_original_invoice_eligibility_evidence');
      }
      if (documentDate < cutoff) return blocked('original_invoice_predates_accounting_cutoff');
      if (!ACTIVE_INVOICE_STATUSES.includes(invoice.status) || invoice.is_prepayment ||
        !['standard', null].includes(invoice.invoice_type ?? null) || !(Number(invoice.total_amount) > 0) ||
        !isInvoiceEligibleForAutoExport(invoice, settings, scope.adapterType)) {
        return blocked('original_invoice_excluded_from_auto_export');
      }
      if (await findInvoiceAccountingMapping(trx, scope.tenantId, invoiceId)) {
        return blocked('original_invoice_export_history_requires_resolution');
      }
      if (!customer.id && !(scope.adapterType === 'quickbooks_online' && settings.autoProvisionCustomers)) {
        return waiting('awaiting_original_customer_mapping');
      }
      const original = await repo.ensureOriginalExport({
        ...destination, operation: 'export_invoice', algaEntityType: 'invoice', algaEntityId: invoiceId,
        payload: { adjustmentPrerequisiteOrganisation: organisation },
      }, schedule);
      if (original?.payload?.adjustmentPrerequisiteOrganisation &&
        original.payload.adjustmentPrerequisiteOrganisation !== organisation) {
        return blocked('original_accounting_destination_changed');
      }
      if (original) plan.allowedOriginals.add(original.op_id);
      plan.heldInvoices.delete(invoiceId);
      return originalQueueReason(original, 'invoice');
    }
    if (schedule) {
      const existing = await repo.ensureOriginalExport({
        ...destination, operation: 'export_invoice', algaEntityType: 'invoice', algaEntityId: invoiceId,
      }, false);
      if (existing?.status === 'pending') {
        if (existing.payload?.reason === 'drift_reexport') {
          // An operator deliberately requested a re-export in this destination.
          plan.heldInvoices.delete(invoiceId);
        } else {
          await repo.satisfyPending(scope.tenantId, scope.adapterType, 'export_invoice', [invoiceId], scope.targetRealm);
        }
      }
    }
    if (!customer.id) return waiting('awaiting_original_customer_mapping');
    if (!settlement.id) {
      if (!payment.reference_number || payment.payment_method !== 'algapay') {
        return blocked('missing_original_payment_export_evidence');
      }
      const original = await repo.ensureOriginalExport({
        ...destination, operation: 'record_payment', algaEntityType: 'invoice_payment', algaEntityId: paymentId,
        payload: {
          adjustmentPrerequisiteOrganisation: organisation,
          invoiceId, amountCents: amount, referenceNumber: payment.reference_number,
          provider: payment.payment_method, currencyCode: currency,
        },
      }, schedule);
      if (original && (
        (original.payload?.adjustmentPrerequisiteOrganisation &&
          original.payload.adjustmentPrerequisiteOrganisation !== organisation) ||
        original.payload?.amountCents !== amount ||
        original.payload?.invoiceId !== invoiceId ||
        original.payload?.currencyCode !== currency ||
        original.payload?.referenceNumber !== payment.reference_number
      )) {
        return blocked('original_payment_export_payload_mismatch');
      }
      if (original) plan.allowedOriginals.add(original.op_id);
      plan.heldPayments.delete(paymentId);
      return originalQueueReason(original, 'payment');
    }

    if (schedule) {
      await repo.satisfyPending(scope.tenantId, scope.adapterType, 'record_payment', [paymentId], scope.targetRealm);
    }
    return ready({ customer: customer.id, invoice: sale.id, payment: settlement.id });
  });
}

async function noteMapping(
  findMapping: FindMapping | undefined, noteId: string, effectId: string, usesCreditNote: boolean,
): Promise<{ id?: string; conflict: boolean } | undefined> {
  if (!findMapping) return;
  const [note, correction] = await Promise.all([
    findMapping('invoice', noteId), usesCreditNote ? findMapping('algapay_adjustment_effect', effectId) : undefined,
  ]);
  if (note.conflict || correction?.conflict ||
    (note.id && (!usesCreditNote || [...note.entityTypes].some(type => type !== 'CreditMemo'))) ||
    (correction?.id && (correction.entityTypes.size !== 1 || !correction.entityTypes.has('CreditMemo'))) ||
    [...note.references, ...(correction?.references ?? [])].some(reference => reference !== effectId) ||
    (note.id && correction?.id && note.id !== correction.id)) {
    return { conflict: true };
  }
  return { id: note.id ?? correction?.id, conflict: false };
}

/**
 * Whether a draw is in the provider, or may be: a saved step, a mapping, or a
 * write that was started and never resolved.
 */
export async function drawReachedProvider(conn: Knex, tenant: string, operationId: string, effectId: string) {
  const db = tenantDb(conn, tenant);
  return Boolean(
    await db.table('algapay_accounting_steps').where({ op_id: operationId, effect_id: effectId }).first('reference') ||
    await db.table('algapay_accounting_evidence').where({ op_id: operationId, kind: 'write_started' })
      .whereRaw("evidence->>'effectId' = ?", [effectId]).first('event_id') ||
    await db.table('tenant_external_entity_mappings')
      .whereIn('alga_entity_type', [adjustmentStepMappings.credit_application, adjustmentStepMappings.credit_restoration])
      .where({ alga_entity_id: effectId }).first('id'));
}

function creditRestorations(conn: Knex, tenant: string, invoiceId: string, transactionId: string) {
  return tenantDb(conn, tenant).table('transactions')
    .where({ type: 'credit_adjustment', status: 'completed', invoice_id: invoiceId })
    .whereRaw("metadata ->> 'reversal_of' = ?", [transactionId]);
}

/**
 * The credit draws on an invoice that are, or may be, recorded in a provider and
 * have no saved restoration there, whether or not Alga has reversed them. Without
 * a destination this covers every connection the tenant has delivered to.
 */
async function* drawsHeldByProvider(
  conn: Knex, tenant: string, invoiceId: string,
  destination?: { adapter_type: string; target_realm: string },
) {
  const db = tenantDb(conn, tenant);
  const draws = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .where({ effect_kind: 'credit_application' })
    .whereIn('credit_allocation_id', db.table('credit_allocations').where({ invoice_id: invoiceId }).select('allocation_id'));
  for (const draw of draws) {
    const issuance = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
      .where({ leg_id: draw.leg_id, effect_kind: 'credit_issuance' }).first();
    const owner = issuance && await db.table<AccountingSyncOperation>('accounting_sync_operations').where({
      ...destination, algapay_effect_id: issuance.effect_id, operation: 'algapay_spendable_credit',
    }).first();
    if (!owner) continue;
    const restored = await db.table('algapay_accounting_steps')
      .where({ op_id: owner.op_id, effect_id: draw.effect_id, step: 'credit_restoration' }).first('reference');
    if (restored || !await drawReachedProvider(conn, tenant, owner.op_id, draw.effect_id)) continue;
    yield { draw, owner };
  }
}

/**
 * Whether unlinking the invoice would strand credit a provider still holds
 * against it. Only a normal void can return that credit.
 */
export async function hasCreditDrawInAccounting(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  return !(await drawsHeldByProvider(conn, tenant, invoiceId).next()).done;
}

/**
 * Voiding an invoice first would leave its credit applied against a voided
 * document, so the provider void waits until every returned draw that reached
 * the provider has been restored there. Draws that never did cannot block it.
 */
export async function findInvoiceVoidHold(scope: AdjustmentSyncScope, invoiceId: string): Promise<string | undefined> {
  const db = tenantDb(scope.knex, scope.tenantId);
  const destination = { adapter_type: scope.adapterType, target_realm: scope.targetRealm };
  for await (const { draw, owner } of drawsHeldByProvider(scope.knex, scope.tenantId, invoiceId, destination)) {
    if (!await creditRestorations(scope.knex, scope.tenantId, invoiceId, draw.transaction_id).first('transaction_id')) continue;
    const row = await db.table('algapay_accounting_reconciliations').where({ op_id: owner.op_id }).first('state', 'reason');
    return 'Waiting for the AlgaPay credit drawn on this invoice to be returned in accounting before voiding it' +
      (row?.state === 'review' || row?.state === 'blocked' ? ` (${row.state}: ${row.reason})` : '');
  }
}

async function creditWork(
  scope: AdjustmentSyncScope, operation: AccountingSyncOperation, parent: DeliveryWork,
  findMapping: FindMapping | undefined, includeCompleted: boolean, note: Awaited<ReturnType<typeof noteMapping>>,
): Promise<AdjustmentSyncWork[]> {
  const db = tenantDb(scope.knex, scope.tenantId);
  const issuance = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .where({ effect_id: parent.effectId, effect_kind: 'credit_issuance' }).first();
  if (!issuance?.credit_note_invoice_id || !issuance.credit_tracking_id) return [];

  // The immutable draw and completed restoration transaction ARE the durable
  // work list. Derive from those records on every pass, including after the
  // issuance operation completes. No post-commit enqueue can lose a draw.
  const effects = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .where({ leg_id: issuance.leg_id, effect_kind: 'credit_application' })
    .orderBy('posted_at').orderBy('effect_id');
  const result: AdjustmentSyncWork[] = [];
  for (const effect of effects) {
    const allocation = await db.table('credit_allocations')
      .where({ allocation_id: effect.credit_allocation_id, transaction_id: effect.transaction_id })
      .first('invoice_id', 'billing_profile_id', 'amount');
    const targetInvoiceId = allocation?.invoice_id as string | undefined;
    const invoice = targetInvoiceId ? await db.table('invoices').where({ invoice_id: targetInvoiceId })
      .first('client_id', 'currency_code', 'billing_profile_id', 'status') : undefined;
    const restorations = targetInvoiceId
      ? await creditRestorations(scope.knex, scope.tenantId, targetInvoiceId, effect.transaction_id) : [];
    const reached = await drawReachedProvider(scope.knex, scope.tenantId, operation.op_id, effect.effect_id);
    // Drawn and returned with the invoice voided before either was written:
    // there is nothing to book, and no invoice left to book it against.
    if (!reached && invoice?.status === 'cancelled' && restorations.length === 1) {
      (parent.netted ??= []).push({ effectId: effect.effect_id, restorationId: restorations[0].transaction_id as string });
      continue;
    }
    const [applied, restored] = await Promise.all([
      findMapping?.('algapay_credit_application', effect.effect_id),
      findMapping?.('algapay_credit_restoration', effect.effect_id),
    ]);
    // A voided invoice still identifies itself to a draw that is, or may be,
    // recorded against it: that draw has yet to be restored and verified.
    const target = targetInvoiceId ? await findMapping?.('invoice', targetInvoiceId, reached) : undefined;
    const amountMinor = Number(effect.amount_minor);
    const hasEvidence = invoice && invoice.client_id === operation.payload?.clientId &&
      invoice.currency_code === operation.payload?.currency &&
      invoice.billing_profile_id === allocation?.billing_profile_id &&
      invoice.billing_profile_id === operation.payload?.billingProfileId &&
      Number.isSafeInteger(amountMinor) && amountMinor > 0 && amountMinor <= Number(allocation?.amount) &&
      effect.source_effect_key === effect.credit_allocation_id &&
      effect.adjustment_id === issuance.adjustment_id && effect.attempt_id === issuance.attempt_id;
    const current = findMapping && parent.state === 'ready' ? (
      !hasEvidence ? blocked('missing_credit_allocation_evidence')
        : !note?.id ? waiting('awaiting_credit_note_mapping')
        : !target?.id ? (target?.conflict ? blocked('destination_invoice_mapping_requires_resolution') : waiting('awaiting_destination_invoice_mapping'))
        : ready({ creditNote: note.id, invoice: target.id })
    ) : { state: parent.state, reason: parent.reason };
    const identity = {
      operationId: operation.op_id, effectId: effect.effect_id,
      allocationId: effect.credit_allocation_id ?? undefined, targetInvoiceId,
      currency: operation.payload?.currency as string, amountMinor,
    };
    if (!applied?.id || includeCompleted) result.push({
      ...identity, step: 'credit_application', reference: effect.effect_id,
      ...(applied?.conflict || (!applied?.id && (restored?.id || restored?.conflict))
        ? blocked('credit_application_mapping_requires_resolution') : current),
    });

    const [restoration, ...extra] = restorations;
    if (!restoration) continue;
    if (restored?.id && !includeCompleted) continue;
    const draws = restoration.metadata?.restored_credits;
    const matching = Array.isArray(draws) ? draws.filter(draw => draw.creditId === issuance.credit_tracking_id) : [];
    const restorationReadiness = extra.length || matching.length !== 1 || matching[0].amount !== amountMinor
      ? blocked('ambiguous_credit_restoration_evidence')
      : restored?.conflict ? blocked('credit_restoration_mapping_requires_resolution')
      : current.state !== 'ready' ? current
      : !applied?.id ? { ...waiting('awaiting_credit_application_mapping'), remoteIds: current.remoteIds }
      : ready({ ...current.remoteIds, application: applied.id });
    result.push({
      ...identity, step: 'credit_restoration', reference: `${effect.effect_id}:${restoration.transaction_id}`,
      ...restorationReadiness,
    });
  }
  return result;
}

export async function planDelivery(
  scope: AdjustmentSyncScope, readConnections: ConnectionReader, schedule: boolean, includeCashNoteRefund: boolean, reconciliationOperationId?: string,
): Promise<DeliveryPlan> {
  const db = tenantDb(scope.knex, scope.tenantId);
  const query = db.table<AccountingSyncOperation>('accounting_sync_operations')
    .whereIn('operation', [...ALGAPAY_ACCOUNTING_OPERATIONS]);
  if (reconciliationOperationId) {
    query.where({ op_id: reconciliationOperationId, adapter_type: scope.adapterType, target_realm: scope.targetRealm });
  } else {
    query.whereNotNull('target_realm').where(builder =>
      builder.where({ status: 'pending' }).orWhere(done =>
        done.where({ status: 'done', adapter_type: scope.adapterType, target_realm: scope.targetRealm })
          .whereIn('operation', includeCashNoteRefund
            ? ['algapay_spendable_credit', 'algapay_cash_correction'] : ['algapay_spendable_credit'])));
  }
  const operations = await query;
  const inScope = (op: AccountingSyncOperation) =>
    op.adapter_type === scope.adapterType && op.target_realm === scope.targetRealm;
  const holds = collectAdjustmentOriginalHolds(operations
    .filter(op => op.status === 'pending' && inScope(op)).map(op => op.payload));
  const plan: DeliveryPlan = { ...holds, work: [], allowedOriginals: new Set() };
  if (!operations.length) return plan;
  const [settings, connections] = await Promise.all([
    getAccountingSyncSettings(scope.knex, scope.tenantId), readConnections(scope.tenantId),
  ]);
  const matchesBinding = (op: AccountingSyncOperation) => {
    const organisation = op.target_organisation_id;
    return Boolean(organisation &&
      destinationOrganisation(connections, scope.tenantId, op.adapter_type, op.target_realm) === organisation &&
      (!settings.defaultRealm || [op.target_realm, organisation].includes(settings.defaultRealm)));
  };
  for (const operation of operations) {
    const organisation = operation.target_organisation_id;
    const compatible = organisation && matchesBinding(operation);
    const unavailable = connections.unavailableProviders.some(provider => provider === operation.adapter_type);
    const destinationDelay = unavailable ? waiting('original_accounting_destination_identity_unavailable')
      : blocked('original_accounting_destination_changed');
    if (!inScope(operation)) {
      if (!compatible) {
        const reason = `${destinationDelay.state}: ${destinationDelay.reason}`;
        if (operation.last_error !== reason) {
          await new SyncOperationsRepository(scope.knex).setDependencyReason(scope.tenantId, operation.op_id, reason);
        }
      }
      continue;
    }
    const realms = organisation && compatible ? destinationRealms(scope, organisation, connections) : [];
    const findMapping = organisation && compatible ? mappingLookup(scope, organisation, realms) : undefined;
    const prerequisite = !organisation || !compatible ? destinationDelay
      : operation.status === 'done' && !reconciliationOperationId ? ready({})
      : await originalReadiness(scope, operation, settings, organisation, realms, plan, schedule);
    const noteId = operation.payload?.creditNoteInvoiceId;
    const spendable = operation.operation === 'algapay_spendable_credit';
    const cashNoteRefund = includeCashNoteRefund && operation.operation === 'algapay_cash_correction';
    const note = typeof noteId === 'string' && (reconciliationOperationId || spendable || cashNoteRefund)
      ? await noteMapping(findMapping, noteId, operation.alga_entity_id, spendable || cashNoteRefund) : undefined;
    const parent: DeliveryWork = {
      operationId: operation.op_id, effectId: operation.alga_entity_id,
      step: 'correction', reference: operation.alga_entity_id,
      ...(reconciliationOperationId && note?.id ? { linkedCreditNoteId: note.id } : {}),
      ...(note?.conflict ? reviewRequired('adjustment_credit_note_mapping_conflict') : prerequisite),
    };
    if (operation.status === 'pending' || reconciliationOperationId) {
      plan.work.push(parent);
      const reason = parent.reason ? `${parent.state}: ${parent.reason}` : null;
      if (!reconciliationOperationId && operation.last_error !== reason) {
        await new SyncOperationsRepository(scope.knex).setDependencyReason(scope.tenantId, operation.op_id, reason);
      }
    }
    if (cashNoteRefund) {
      const refund = await findMapping?.('algapay_cash_note_refund', parent.effectId);
      if (!refund?.id || reconciliationOperationId) plan.work.push({
        operationId: parent.operationId, effectId: parent.effectId, reference: `cash-note-refund:${parent.reference}`, step: 'cash_note_refund',
        ...(parent.state !== 'ready' ? { state: parent.state, reason: parent.reason }
          : refund?.conflict ? blocked('cash_note_refund_mapping_requires_resolution')
          : note?.id ? ready({ ...prerequisite.remoteIds, cashNote: note.id })
          : waiting('awaiting_cash_note_mapping')),
      });
    }
    if (spendable) {
      plan.work.push(...await creditWork(scope, operation, parent, findMapping, Boolean(reconciliationOperationId), note));
    }
  }
  return plan;
}

export interface InboundAdjustmentReview {
  operation?: AccountingSyncOperation;
  conflicts?: {
    mapped: AccountingSyncOperation[];
    reference: AccountingSyncOperation;
    mappedClaims: AdjustmentOwnershipClaim[];
    referenceClaim: AdjustmentOwnershipClaim;
    source?: 'external_mapping' | 'unbound_reference';
    evidence?: OwnershipEvidence;
  }[];
  standaloneReason?: string;
  organisation?: string;
  previouslyVerifiedVersion?: string | null;
  ambiguous?: boolean;
  reason: string;
}

const ADJUSTMENT_ENTITIES = ['Payment', 'CreditMemo', 'RefundReceipt', 'Invoice'] as const;

export type InboundWriteLookup = (
  changes: AccountingExternalChange[], organisation: string, realms: string[],
) => Promise<Map<AccountingExternalChange, AccountingSyncOperation>>;

export async function filterEchoes(
  scope: AdjustmentSyncScope, changes: AccountingExternalChange[], readConnections: ConnectionReader,
  review: (change: AccountingExternalChange, review: InboundAdjustmentReview) => Promise<void>,
  lookupWrites?: InboundWriteLookup,
): Promise<AccountingExternalChange[]> {
  const isAdjustmentEntity = (change: AccountingExternalChange) => ADJUSTMENT_ENTITIES.some(type => type === change.entityType);
  const candidates = changes.filter(change => change.adjustmentReference !== undefined || isAdjustmentEntity(change));
  if (!candidates.length) return changes;
  const db = tenantDb(scope.knex, scope.tenantId);
  const query = db.table<ExternalEntityMappingRow>('tenant_external_entity_mappings')
    .where({ integration_type: scope.adapterType })
    .whereIn('alga_entity_type', STEP_MAPPING_TYPES)
    .whereIn('external_entity_id', [...new Set(candidates.map(change => change.externalId))]);
  // QBO has no historical alias. With Xero, either the connection ID
  // or its organisation ID may have been stored on the step mapping.
  if (scope.adapterType === 'quickbooks_online') query.where({ external_realm_id: scope.targetRealm });
  const mappings = (await query).filter(row => candidates.some(change =>
    row.external_entity_id === change.externalId &&
    (!row.metadata?.entityType || row.metadata.entityType === change.entityType)));
  const referenceEffect = (reference: string | undefined) => {
    const id = reference?.replace(/^cash-note-refund:/, '').split(':')[0];
    return id && isUuid(id) ? id.toLowerCase() : undefined;
  };
  const attested = candidates.filter(change => change.adjustmentReference !== undefined);
  const references = attested.flatMap(change => referenceEffect(change.adjustmentReference) ?? []);
  const steps = db.table<{
    op_id: string;
    effect_id: string;
    step: AdjustmentAccountingStep;
    reference: string;
    adapter_type: string;
    entity_type: string;
    organisation_id: string;
    remote_id: string;
    remote_record: AdjustmentAccountingRemoteRecord;
  }>('algapay_accounting_steps')
    .where({ adapter_type: scope.adapterType })
    .whereIn(['entity_type', 'remote_id'], candidates.filter(isAdjustmentEntity)
      .map(change => [change.entityType, change.externalId]));
  if (scope.adapterType === 'quickbooks_online') steps.where({ organisation_id: scope.targetRealm });
  const savedSteps = await steps;
  if (!mappings.length && !attested.length && !savedSteps.length && !lookupWrites) return changes;
  const connections = await readConnections(scope.tenantId);
  const organisation = destinationOrganisation(connections, scope.tenantId, scope.adapterType, scope.targetRealm);
  if (!organisation) {
    // Fail before inbound application or outbound reconciliation. The poll
    // cursor must retain attested changes as well as unreferenced mapped echoes.
    throw new Error('Accounting destination identity unavailable for a potential AlgaPay adjustment echo');
  }
  const realms = destinationRealms(scope, organisation, connections);
  const owned = mappings.filter(row => realms.includes(row.external_realm_id ?? ''))
    .sort((a, b) => a.id.localeCompare(b.id));
  const recordKey = (type: string, id: string) => JSON.stringify([type, id]);
  const durable = new Map(savedSteps.filter(step => step.organisation_id === organisation)
    .map(step => [recordKey(step.entity_type, step.remote_id), step]));
  if (!owned.length && !attested.length && !durable.size && !lookupWrites) return changes;
  const durableOwners = await db.table<AccountingSyncOperation>('accounting_sync_operations')
    .whereIn('op_id', [...new Set([...durable.values()].map(step => step.op_id))])
    .whereIn('operation', [...ALGAPAY_ACCOUNTING_OPERATIONS]);
  const byOperation = new Map(durableOwners.map(operation => [operation.op_id, operation]));
  const mappedEffects = owned.map(row => row.alga_entity_id).filter(isUuid);
  const effects = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .whereIn('effect_id', [...new Set([...mappedEffects, ...references])]);
  const applications = new Map(effects.filter(effect => effect.effect_kind === 'credit_application')
    .map(effect => [effect.effect_id, effect.leg_id]));
  const issuance = await db.table<AlgapayAdjustmentEffectRow>('algapay_adjustment_effects')
    .where({ effect_kind: 'credit_issuance' }).whereIn('leg_id', [...new Set(applications.values())]);
  const bindings = await db.table<AccountingSyncOperation>('accounting_sync_operations')
    .whereIn('algapay_effect_id', [...effects, ...issuance].map(effect => effect.effect_id));
  const byEffect = new Map(bindings.map(operation => [operation.algapay_effect_id, operation]));
  const byLeg = new Map(issuance.map(effect => [effect.leg_id, byEffect.get(effect.effect_id)]));
  const bindingForEffect = (effect: string) => byEffect.get(effect) ?? byLeg.get(applications.get(effect) ?? '');
  const inScope = (operation: AccountingSyncOperation) =>
    operation.adapter_type === scope.adapterType && operation.target_realm === scope.targetRealm;
  const inDestination = (operation: AccountingSyncOperation) =>
    operation.adapter_type === scope.adapterType && realms.includes(operation.target_realm ?? '') &&
    operation.target_organisation_id === organisation;
  const durableOwner = (step: typeof savedSteps[number]) => {
    const record = step.remote_record;
    const owner = byOperation.get(step.op_id);
    if (owner && inDestination(owner) && record.binding.tenantId === scope.tenantId &&
      record.binding.operationId === owner.op_id && record.binding.adapterType === scope.adapterType &&
      record.binding.organisationId === organisation && record.binding.targetRealm === owner.target_realm &&
      record.binding.sourceEffectId === owner.algapay_effect_id && record.step === step.step &&
      record.reference === step.reference && record.effectId === step.effect_id &&
      record.remoteId === step.remote_id && record.entityType === step.entity_type) return owner;
  };
  const handled = new Set<AccountingExternalChange>();
  for (const change of candidates) {
    const matches = owned.filter(row => row.external_entity_id === change.externalId &&
      (!row.metadata?.entityType || row.metadata.entityType === change.entityType));
    const effect = referenceEffect(change.adjustmentReference);
    const referenceOwner = effect ? bindingForEffect(effect) : undefined;
    const step = durable.get(recordKey(change.entityType, change.externalId));
    const savedOwner = step && durableOwner(step);
    const reference = change.adjustmentReference;
    const attestedClaim = reference !== undefined && referenceOwner && inDestination(referenceOwner) ? {
      operationId: referenceOwner.op_id, step: referenceStep(reference, Boolean(effect && applications.has(effect))), reference,
    } : undefined;
    const durableClaim = step && savedOwner && {
      operationId: savedOwner.op_id, step: step.step, reference: step.reference,
    };
    const claims = matches.map(mapping => {
      const owner = bindingForEffect(mapping.alga_entity_id.toLowerCase());
      const mappingStep = (Object.keys(adjustmentStepMappings) as AdjustmentAccountingStep[])
        .find(candidate => adjustmentStepMappings[candidate] === mapping.alga_entity_type)!;
      const mappingReference = mapping.metadata?.adjustmentReference ??
        (mappingStep === 'cash_note_refund' ? `cash-note-refund:${mapping.alga_entity_id}` : mapping.alga_entity_id);
      const claim = owner && inDestination(owner) ? {
        operationId: owner.op_id, step: mappingStep, reference: mappingReference, effectId: mapping.alga_entity_id,
      } : undefined;
      return { owner, mapping, claim };
    });
    const evidence: OwnershipEvidence = {
      ...(durableClaim ? { durable: { ...durableClaim, effectId: step.effect_id } } : {}), ...(attestedClaim ? { attested: attestedClaim } : {}),
      mappings: claims.map(({ mapping, owner, claim }) => ({
        id: mapping.id, effectId: mapping.alga_entity_id, stepType: mapping.alga_entity_type,
        organisationId: mapping.metadata?.organisationId ?? null,
        boundOrganisationId: owner?.target_organisation_id ?? null, boundRealm: owner?.target_realm ?? null,
        targetRealm: mapping.external_realm_id, reference: mapping.metadata?.adjustmentReference ?? null, ...(claim ? { claim } : {}),
      })),
    };
    const sameClaim = (a: AdjustmentOwnershipClaim, b: AdjustmentOwnershipClaim) =>
      a.operationId === b.operationId && a.step === b.step && a.reference === b.reference;
    const hasOrphan = claims.some(({ owner }) => !owner);
    const conflicts: NonNullable<InboundAdjustmentReview['conflicts']> = [];
    if (attestedClaim && referenceOwner && hasOrphan && claims.every(({ owner }) => !owner)) {
      // The orphan has no local mapping claim. Retain the durable identity
      // in the provenance and also file the standalone observation.
      conflicts.push({ mapped: [], mappedClaims: [], reference: referenceOwner, referenceClaim: attestedClaim, evidence });
    } else if (durableClaim && savedOwner) {
      const anchor = { mapped: [savedOwner], mappedClaims: [durableClaim], evidence };
      if (attestedClaim && referenceOwner && !sameClaim(attestedClaim, durableClaim)) {
        conflicts.push({ ...anchor, reference: referenceOwner, referenceClaim: attestedClaim });
      } else if (reference !== undefined && !attestedClaim && !hasOrphan) {
        // The attestation can be disproved by a new verified live revision.
        // It cannot enrol an owner outside the original destination.
        conflicts.push({ ...anchor, reference: savedOwner, referenceClaim: durableClaim, source: 'unbound_reference' });
      }
      for (const { mapping, owner, claim } of claims) {
        if (!owner || !claim) continue;
        if (sameClaim(claim, durableClaim) && claim.effectId === step.effect_id &&
          mapping.metadata?.organisationId === organisation) continue;
        if (attestedClaim && sameClaim(claim, attestedClaim) && !sameClaim(attestedClaim, durableClaim) &&
          claim.effectId === effect) continue;
        conflicts.push({ ...anchor, reference: owner, referenceClaim: claim, source: 'external_mapping' });
      }
      if (!conflicts.length && claims.some(({ owner, claim }) => owner && !claim)) {
        conflicts.push({ ...anchor, reference: savedOwner,
          referenceClaim: { ...durableClaim, effectId: step.effect_id }, source: 'external_mapping' });
      }
    } else if (attestedClaim && referenceOwner && claims.some(({ mapping, claim }) =>
      !claim || !sameClaim(claim, attestedClaim) || claim.effectId !== effect || mapping.metadata?.organisationId !== organisation)) {
      const mapped = claims.flatMap(({ owner, claim }) => owner && claim ? [{ owner, claim }] : []);
      conflicts.push({
        mapped: mapped.map(({ owner }) => owner), reference: referenceOwner,
        mappedClaims: mapped.map(({ claim: { effectId: _effectId, ...claim } }) => claim),
        referenceClaim: attestedClaim, evidence,
      });
    }

    if (conflicts.length) {
      handled.add(change);
      await review(change, {
        organisation, previouslyVerifiedVersion: step?.remote_record.version ??
          (matches.length === 1 ? matches[0].metadata?.syncToken : null),
        conflicts, reason: 'inbound_adjustment_identity_conflict',
        standaloneReason: hasOrphan ? 'inbound_adjustment_orphaned_mapping' : undefined,
      });
      continue;
    }
    if (!matches.length || (savedOwner && hasOrphan && reference === undefined)) {
      if (!step && reference === undefined) continue;
      handled.add(change);
      const scopeConflict = referenceOwner && (!inScope(referenceOwner) || !inDestination(referenceOwner));
      const metadata = matches.length === 1 ? matches[0].metadata : undefined;
      const owner = step ? savedOwner : referenceOwner && inScope(referenceOwner) ? referenceOwner : undefined;
      await review(change, {
        organisation, operation: owner,
        previouslyVerifiedVersion: step && (metadata?.organisationId === organisation &&
          metadata.entityType === step.entity_type && metadata.adjustmentReference === step.reference
          ? metadata.syncToken : step.remote_record.version),
        reason: scopeConflict ? 'inbound_adjustment_destination_conflict'
          : change.deleted && step ? 'provider_record_deleted'
          : hasOrphan ? 'inbound_adjustment_orphaned_mapping'
          : step ? 'inbound_adjustment_durable_step_unmapped' : 'inbound_adjustment_reference_unmatched',
        standaloneReason: hasOrphan ? 'inbound_adjustment_orphaned_mapping' : undefined,
      });
      continue;
    }
    handled.add(change);
    for (const { mapping, owner } of claims) {
      const operation = owner && inDestination(owner) ? owner : undefined;
      const scopeConflict = mapping.metadata?.organisationId !== organisation ||
        Boolean(owner && !operation) || Boolean(referenceOwner && !attestedClaim);
      const verified = operation && !scopeConflict && matches.length === 1 && !change.deleted && !mapping.deleted_at &&
        mapping.metadata?.deleted !== true && mapping.metadata?.entityType === change.entityType && change.syncToken &&
        mapping.metadata?.syncToken === change.syncToken &&
        (reference === undefined || reference === mapping.metadata?.adjustmentReference);
      if (!verified) await review(change, {
        organisation, operation, previouslyVerifiedVersion: mapping.metadata?.syncToken ?? null, ambiguous: matches.length > 1,
        reason: scopeConflict ? 'inbound_adjustment_destination_conflict'
          : change.deleted ? 'provider_record_deleted' : 'provider_record_changed_or_unverified',
      });
    }
  }

  if (lookupWrites) {
    const unresolved = candidates.filter(change => !handled.has(change) && isAdjustmentEntity(change));
    for (const [change, operation] of await lookupWrites(unresolved, organisation, realms)) {
      await review(change, {
        // Stable-reference discovery identifies the owner of this poll event.
        // Its live token supplies no evidence of a historical verification.
        organisation, operation,
        reason: change.deleted ? 'provider_record_deleted' : 'inbound_adjustment_write_pending_persistence',
      });
      handled.add(change);
    }
  }
  await reviewUnsolicitedAllocations(
    scope, candidates.filter(change => !handled.has(change)), organisation, inDestination, handled, review);
  return changes.filter(change => !handled.has(change));
}

/**
 * Xero synthesizes one payment per allocation of a credit note. One that no
 * step owns, on a note this workflow created, was made in Xero: it needs a
 * person, never an ordinary payment import.
 */
async function reviewUnsolicitedAllocations(
  scope: AdjustmentSyncScope, changes: AccountingExternalChange[], organisation: string,
  inDestination: (operation: AccountingSyncOperation) => boolean, handled: Set<AccountingExternalChange>,
  review: (change: AccountingExternalChange, review: InboundAdjustmentReview) => Promise<void>,
) {
  if (scope.adapterType !== 'xero') return;
  const noteOf = (change: AccountingExternalChange) =>
    change.entityType === 'Payment' ? /^creditnote:([^:]+):/.exec(change.externalId)?.[1] : undefined;
  const noteIds = [...new Set(changes.flatMap(change => noteOf(change) ?? []))];
  if (!noteIds.length) return;
  const db = tenantDb(scope.knex, scope.tenantId);
  const notes = await db.table('algapay_accounting_steps').where({
    adapter_type: scope.adapterType, organisation_id: organisation, entity_type: 'CreditMemo', step: 'correction',
  }).whereIn('remote_id', noteIds).select('remote_id', 'op_id');
  for (const change of changes) {
    const note = notes.find(row => row.remote_id === noteOf(change));
    if (!note) continue;
    const operation = await db.table<AccountingSyncOperation>('accounting_sync_operations')
      .where({ op_id: note.op_id }).first();
    if (!operation || !inDestination(operation)) continue;
    handled.add(change);
    await review(change, { organisation, operation, reason: 'inbound_adjustment_unsolicited_allocation' });
  }
}
