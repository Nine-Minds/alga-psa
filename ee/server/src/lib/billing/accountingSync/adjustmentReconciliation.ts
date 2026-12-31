import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type {
  AccountingExternalChange, AdjustmentAccountingBinding, AdjustmentAccountingCreditApplicationEvidence, AdjustmentAccountingLookup,
  AdjustmentAccountingObservation, AdjustmentAccountingProvider, AdjustmentAccountingRemoteRecord,
  AdjustmentAccountingStepRequest,
} from '@alga-psa/types';
import {
  ALGAPAY_ACCOUNTING_OPERATIONS, type AccountingSyncOperation, type AdjustmentSyncScope, type AdjustmentSyncWork,
} from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import { WorkflowTaskSyncExceptionService } from '@alga-psa/billing/services/accountingSync/syncExceptionService';
import type { ExternalEntityMappingRow } from '@alga-psa/billing/services/accountingSync/syncMappingLedger';
import { planDelivery, type ConnectionReader, type DeliveryWork, type InboundAdjustmentReview } from './adjustmentDelivery';
import { compareEconomics, readExpectedEconomics } from './adjustmentEconomics';

type ReconciliationState = 'queued' | 'blocked' | 'syncing' | 'synced' | 'review' | 'manually_reconciled';
type Expected = NonNullable<Awaited<ReturnType<typeof readExpectedEconomics>>>;
type Verification = {
  expected: Expected;
  observed: AdjustmentAccountingObservation;
  differences: ReturnType<typeof compareEconomics>;
};
interface InboundIssue {
  id: string;
  type: AccountingExternalChange['entityType'];
  version: string | null;
  previouslyVerifiedVersion: string | null;
  deleted: boolean;
  reference?: string;
  destination?: Pick<AdjustmentAccountingBinding, 'tenantId' | 'adapterType' | 'targetRealm' | 'organisationId'>;
  identityConflict?: boolean;
  ownershipConflict?: { mappedOperationIds: string[]; referenceOperationId: string };
}
type Resolution = { operator: string; at: string; reason: string; reference: string; verification: Verification };
interface ReconciliationRow {
  state: ReconciliationState;
  reason: string | null;
  revision: string;
  leased?: boolean;
  lease_token: string | null;
  evidence: Verification | null;
  pending_inbound: InboundIssue[];
  manual_resolution: Resolution | null;
}
const RECONCILIATIONS = 'algapay_accounting_reconciliations';
const STEPS = 'algapay_accounting_steps';
const JOURNAL = 'algapay_accounting_evidence';
const EXCEPTION = 'accounting_sync_drift';
const ENTITY = 'algapay_adjustment_accounting';
const INBOUND_ENTITY = 'algapay_adjustment_inbound';

const mappingTypes = {
  correction: 'algapay_adjustment_effect',
  cash_note_refund: 'algapay_cash_note_refund',
  credit_application: 'algapay_credit_application',
  credit_restoration: 'algapay_credit_restoration',
} as const;

function context(conn: Knex, operation: AccountingSyncOperation) {
  const { tenant, op_id } = operation;
  const db = tenantDb(conn, tenant);
  return {
    db, key: { tenant, op_id },
    row: () => db.table(RECONCILIATIONS).where({ op_id }),
    steps: () => db.table(STEPS).where({ op_id }),
    journal: (kind: string, evidence: object) => db.table(JOURNAL).insert({ tenant, op_id, kind, evidence }),
  };
}

function bindingFor(op: AccountingSyncOperation): AdjustmentAccountingBinding | undefined {
  if (!op.algapay_effect_id || !op.target_realm || !op.target_organisation_id) return;
  return {
    tenantId: op.tenant, adapterType: op.adapter_type, targetRealm: op.target_realm,
    organisationId: op.target_organisation_id, operationId: op.op_id, sourceEffectId: op.algapay_effect_id,
  };
}

async function lockedRow(trx: Knex.Transaction, op: AccountingSyncOperation): Promise<ReconciliationRow> {
  const ctx = context(trx, op);
  await ctx.db.table(RECONCILIATIONS).insert(ctx.key).onConflict(['tenant', 'op_id']).ignore();
  return ctx.row().forUpdate().first('*', trx.raw('COALESCE(lease_until > clock_timestamp(), false) AS leased'));
}

async function publish(
  trx: Knex.Transaction, operation: AccountingSyncOperation, current: ReconciliationRow,
  state: ReconciliationState, reason: string | null, evidence: Verification | null = null,
  resolution: Resolution | null = current.manual_resolution, detail?: object,
) {
  const ctx = context(trx, operation);
  await ctx.row().update({
    state, reason, evidence, manual_resolution: resolution, revision: randomUUID(),
  });
  const service = new WorkflowTaskSyncExceptionService(trx, operation.tenant);
  if (state === 'review' || state === 'blocked') {
    await service.createOrUpdate({
      type: EXCEPTION, entityType: ENTITY, entityId: operation.op_id,
      title: 'AlgaPay accounting reconciliation requires review',
      context: {
        realm: operation.target_realm, adapter_type: operation.adapter_type,
        organisationId: operation.target_organisation_id, operationId: operation.op_id,
        effectId: operation.algapay_effect_id, source: operation.payload?.source, reason,
        ownerAction: state === 'blocked' ? 'resolve_prerequisite_or_capability' : 'verify_provider_effect',
        verification: evidence, previousResolution: resolution, ...detail,
      },
    });
  } else if (state === 'synced' || state === 'manually_reconciled') {
    await service.resolve(EXCEPTION, ENTITY, operation.op_id);
  }
}

type StandaloneObservation = { remote: InboundIssue; reason: string };

function standaloneObservations(contextData: Record<string, unknown>): StandaloneObservation[] {
  const stored = contextData.unresolved_observations as StandaloneObservation[] | undefined;
  // Tasks filed by older workers retain the last observed record at the top level.
  return stored ?? (contextData.remote ? [{ remote: contextData.remote as InboundIssue, reason: String(contextData.reason) }] : []);
}

function sameProviderChange(a: InboundIssue, b: InboundIssue) {
  return a.id === b.id && a.type === b.type && a.version === b.version && a.deleted === b.deleted &&
    a.reference === b.reference && isDeepStrictEqual(a.destination, b.destination);
}

async function inboundTaskKey(trx: Knex.Transaction, scope: AdjustmentSyncScope, issue: InboundIssue) {
  // Standalone tasks have no operation row to serialize updates. Use the
  // incoming destination and record for both filing and resolution.
  const key = createHash('sha256').update(JSON.stringify([
    scope.tenantId, scope.adapterType, scope.targetRealm, issue.destination?.organisationId ?? null, issue.type, issue.id,
  ])).digest('hex');
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`algapay_inbound:${key}`]);
  return key;
}

async function fileStandaloneObservation(
  trx: Knex.Transaction, scope: AdjustmentSyncScope, remote: InboundIssue, reason: string,
) {
  const key = await inboundTaskKey(trx, scope, remote);
  const observation = { remote, reason };
  await new WorkflowTaskSyncExceptionService(trx, scope.tenantId).createOrUpdate({
    type: EXCEPTION, entityType: INBOUND_ENTITY, entityId: key,
    title: 'Unmatched AlgaPay accounting observation requires review',
    context: {
      realm: scope.targetRealm, adapter_type: scope.adapterType, reason, ownerAction: 'verify_provider_effect',
      remote, adjustmentReference: remote.reference ?? null, observedOrganisation: remote.destination?.organisationId ?? null,
      unresolved_observations: [observation],
    },
  }, (previous, incoming) => ({
    ...previous,
    ...incoming,
    unresolved_observations: [
      ...standaloneObservations(previous).filter(item => !sameProviderChange(item.remote, remote)),
      observation,
    ],
  }));
}

async function resolveStandaloneObservation(
  trx: Knex.Transaction, scope: AdjustmentSyncScope, issue: InboundIssue, evidence: object,
) {
  const key = await inboundTaskKey(trx, scope, issue);
  await new WorkflowTaskSyncExceptionService(trx, scope.tenantId).resolve(EXCEPTION, INBOUND_ENTITY, key, current => {
    const observations = standaloneObservations(current);
    const resolved = observations.filter(({ remote }) => sameProviderChange(remote, issue));
    if (!resolved.length) return;
    const unresolved = observations.filter(observation => !resolved.includes(observation));
    const previousEvidence = current.resolution_evidence as object[] | undefined;
    return {
      complete: !unresolved.length,
      context: {
        ...current,
        unresolved_observations: unresolved,
        resolution_evidence: [...(previousEvidence ?? []), {
          ...evidence, observations: resolved, resolvedAt: new Date().toISOString(),
        }],
      },
    };
  });
}

export async function reviewAdjustmentObservation(
  scope: AdjustmentSyncScope, change: AccountingExternalChange, review: InboundAdjustmentReview,
) {
  const { operation, organisation, previousVersion, reason, conflictingOwners } = review;
  const ownershipConflict = conflictingOwners ? {
    mappedOperationIds: [...new Set(conflictingOwners.mapped.map(owner => owner.op_id))].sort(),
    referenceOperationId: conflictingOwners.reference.op_id,
  } : undefined;
  const operations = conflictingOwners
    ? [...new Map([...conflictingOwners.mapped, conflictingOwners.reference].map(owner => [owner.op_id, owner])).values()]
      .sort((a, b) => a.op_id.localeCompare(b.op_id))
    : operation ? [operation] : [];
  const remote: InboundIssue = {
    id: change.externalId, type: change.entityType, version: change.syncToken ?? null,
    previouslyVerifiedVersion: previousVersion ?? null, deleted: change.deleted,
    reference: change.adjustmentReference,
    destination: organisation ? { tenantId: scope.tenantId, adapterType: scope.adapterType,
      targetRealm: scope.targetRealm, organisationId: organisation } : undefined,
    identityConflict: Boolean(ownershipConflict || review.ambiguous || reason === 'inbound_adjustment_destination_conflict'),
    ownershipConflict,
  };
  const detail = { remote, adjustmentReference: change.adjustmentReference ?? null, observedOrganisation: organisation ?? null };
  await scope.knex.transaction(async trx => {
    for (const owner of operations) {
      const row = await lockedRow(trx, owner);
      const ctx = context(trx, owner);
      const pending = row.pending_inbound.filter(issue => issue.id !== remote.id || issue.type !== remote.type ||
        issue.reference !== remote.reference || issue.identityConflict !== remote.identityConflict ||
        (issue.deleted && !remote.deleted) || !isDeepStrictEqual(issue.ownershipConflict, ownershipConflict) ||
        !isDeepStrictEqual(issue.destination, remote.destination) ||
        // Before a mapping exists, distinct versions are independent evidence.
        ((issue.previouslyVerifiedVersion === null || remote.previouslyVerifiedVersion === null) && issue.version !== remote.version));
      pending.push(remote);
      await ctx.row().update({ pending_inbound: JSON.stringify(pending) });
      await ctx.journal('inbound_review', { ...detail, ownershipConflict, reason });
      const conflict = remote.ownershipConflict ? remote : pending.find(issue => issue.ownershipConflict);
      await publish(trx, owner, row, 'review', conflict ? 'inbound_adjustment_identity_conflict' : reason, null,
        row.manual_resolution, conflict ? {
          ...detail, remote: conflict, ownershipConflict: conflict.ownershipConflict,
          ownerAction: 'resolve_provider_identity_conflict',
        } : detail);
    }
    if (review.standaloneReason) {
      // File the orphan task in the same transaction as quarantine so a
      // repair cannot settle the owners before the task becomes visible.
      await fileStandaloneObservation(trx, scope, { ...remote, identityConflict: false, ownershipConflict: undefined },
        review.standaloneReason);
    } else if (!operations.length) {
      await fileStandaloneObservation(trx, scope, remote, reason);
    }
  });
}

function inboundIdentityMatches(issue: InboundIssue, record: AdjustmentAccountingRemoteRecord) {
  const { tenantId, adapterType, targetRealm, organisationId } = record.binding;
  return !issue.identityConflict && record.remoteId === issue.id && record.entityType === issue.type &&
    (issue.reference === undefined || issue.reference === record.reference) &&
    isDeepStrictEqual(issue.destination, { tenantId, adapterType, targetRealm, organisationId });
}

function confirmsInboundObservations(pending: InboundIssue[], evidence: Verification) {
  return pending.every(issue => {
    const matches = evidence.observed.records.filter(record => inboundIdentityMatches(issue, record));
    if (matches.length !== 1) return false;
    const [{ version }] = matches;
    if (issue.version && !issue.deleted && issue.version !== issue.previouslyVerifiedVersion) {
      return version === issue.version;
    }
    return Boolean(issue.version || issue.previouslyVerifiedVersion) &&
      version !== issue.previouslyVerifiedVersion && version !== issue.version;
  });
}

async function claim(knex: Knex, op: AccountingSyncOperation) {
  return knex.transaction(async trx => {
    const row = await lockedRow(trx, op);
    if (row.leased || row.pending_inbound.some(issue => issue.ownershipConflict)) return;
    const token = randomUUID();
    await context(trx, op).row().update({
      state: 'syncing', revision: token, lease_token: token,
      lease_until: trx.raw("clock_timestamp() + interval '2 minutes'"),
    });
    return token;
  });
}

async function owned<T>(
  knex: Knex, op: AccountingSyncOperation, token: string,
  run: (trx: Knex.Transaction, row: ReconciliationRow) => Promise<T>,
): Promise<T | undefined> {
  return knex.transaction(async trx => {
    const row = await lockedRow(trx, op);
    if (!row.leased || row.lease_token !== token || row.revision !== token) return;
    return run(trx, row);
  });
}

function identityMatches(
  record: Pick<AdjustmentAccountingRemoteRecord, 'binding' | 'effectId' | 'step' | 'reference'>,
  request: AdjustmentAccountingStepRequest,
) {
  return isDeepStrictEqual(record.binding, request.binding) && record.effectId === request.effectId &&
    record.step === request.step && record.reference === request.reference;
}

function recordMatches(record: AdjustmentAccountingRemoteRecord, request: AdjustmentAccountingStepRequest) {
  return identityMatches(record, request) && ['Invoice', 'Payment', 'CreditMemo', 'RefundReceipt'].includes(record.entityType) &&
    typeof record.remoteId === 'string' && Boolean(record.remoteId.trim()) &&
    typeof record.version === 'string' && Boolean(record.version.trim());
}

function matchesLinkedCreditNote(record: AdjustmentAccountingRemoteRecord, linkedCreditNoteId?: string) {
  return !linkedCreditNoteId || (record.entityType === 'CreditMemo' && record.remoteId === linkedCreditNoteId);
}

function sameRemote(a: AdjustmentAccountingRemoteRecord, b: AdjustmentAccountingRemoteRecord) {
  return a.remoteId === b.remoteId && a.entityType === b.entityType;
}

function stepKey(step: Pick<AdjustmentSyncWork, 'step' | 'reference'>) {
  return { step: step.step, reference: step.reference };
}

function usableMapping(mapping: ExternalEntityMappingRow, record: AdjustmentAccountingRemoteRecord) {
  return mapping.integration_type === record.binding.adapterType &&
    mapping.external_realm_id === record.binding.targetRealm &&
    mapping.metadata?.organisationId === record.binding.organisationId &&
    mapping.metadata?.entityType === record.entityType &&
    (!mapping.metadata?.adjustmentReference || mapping.metadata.adjustmentReference === record.reference) &&
    mapping.external_entity_id === record.remoteId && !mapping.deleted_at && mapping.metadata?.deleted !== true &&
    !['drift', 'reversed', 'unlinked', 'voided', 'external_voided'].includes(mapping.sync_status ?? '');
}

function stepMappings(conn: Knex, request: AdjustmentAccountingStepRequest) {
  return tenantDb(conn, request.binding.tenantId).table<ExternalEntityMappingRow>('tenant_external_entity_mappings')
    .where({ alga_entity_type: mappingTypes[request.step], alga_entity_id: request.effectId });
}

async function persistRecord(
  trx: Knex.Transaction, op: AccountingSyncOperation, request: AdjustmentAccountingStepRequest,
  record: AdjustmentAccountingRemoteRecord,
) {
  const ctx = context(trx, op);
  const mapType = mappingTypes[record.step];
  const mappings = await stepMappings(trx, request).forUpdate();
  if (mappings.length > 1 || mappings.some(mapping => !usableMapping(mapping, record))) return false;
  const metadata = {
    organisationId: record.binding.organisationId, entityType: record.entityType,
    adjustmentReference: record.reference, syncToken: record.version,
  };
  const [inserted] = await ctx.db.table(STEPS).insert({
    ...ctx.key, ...stepKey(record), effect_id: record.effectId, remote_record: record, prerequisite_ids: request.prerequisiteIds,
    adapter_type: record.binding.adapterType, organisation_id: record.binding.organisationId,
    entity_type: record.entityType, remote_id: record.remoteId,
  }).onConflict().ignore().returning('reference');
  if (!inserted) return false;
  const ledger = ctx.db.table('tenant_external_entity_mappings');
  if (mappings.length) {
    await ledger.where({ id: mappings[0].id }).update({ metadata: { ...mappings[0].metadata, ...metadata } });
  } else {
    await ledger.insert({
      tenant: op.tenant, integration_type: record.binding.adapterType, external_realm_id: record.binding.targetRealm,
      alga_entity_type: mapType, alga_entity_id: record.effectId, external_entity_id: record.remoteId,
      metadata, sync_status: 'linked', last_synced_at: null,
    });
  }
  if (record.step === 'correction') {
    // Queue completion only releases dependent work. Reconciliation still requires read-back.
    await ctx.db.table('accounting_sync_operations').where({ op_id: op.op_id })
      .update({ status: 'done', processed_at: trx.fn.now(), last_error: null });
  }
  await ctx.journal('remote_record_verified', record);
  return true;
}

async function updateEchoVersions(trx: Knex.Transaction, records: AdjustmentAccountingRemoteRecord[]) {
  for (const record of records) {
    const query = stepMappings(trx, { ...record, source: {}, prerequisiteIds: {} });
    const mapping = await query.clone().forUpdate().first();
    if (!mapping || !usableMapping(mapping, record)) throw new Error('Accounting step mapping changed during verification');
    if (mapping.metadata?.syncToken !== record.version) {
      await query.where({ id: mapping.id }).update({
        metadata: { ...mapping.metadata, syncToken: record.version, adjustmentReference: record.reference },
        updated_at: trx.fn.now(),
      });
    }
  }
}

async function safelyLookup(provider: AdjustmentAccountingProvider, request: AdjustmentAccountingStepRequest) {
  try {
    return await provider.lookup(request);
  } catch {
    return { kind: 'unavailable' } satisfies AdjustmentAccountingLookup;
  }
}

function requestFor(op: AccountingSyncOperation, binding: AdjustmentAccountingBinding, work: AdjustmentSyncWork) {
  return {
    binding, ...stepKey(work), effectId: work.effectId, source: op.payload ?? {},
    prerequisiteIds: work.remoteIds ?? {}, amountMinor: work.amountMinor,
  };
}

type Outcome = {
  state: ReconciliationState;
  reason: string | null;
  evidence?: Verification;
  creditApplication?: {
    reference: string;
    creditNoteId: string;
    invoiceId: string;
    amountMinor: number | null;
    expectedCurrency: string | null;
    observedCurrency?: string;
    expectedAvailableCreditMinor: number | null;
    observedAvailableCreditMinor?: number;
    observedInvoiceOpenMinor?: number;
    compatible?: boolean;
  };
};

function completedCreditBalance(
  op: AccountingSyncOperation, work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[],
) {
  const issued = op.payload?.confirmedAmountMinor;
  if (op.operation !== 'algapay_spendable_credit' || typeof issued !== 'number' || !Number.isSafeInteger(issued)) return;
  // The local tracking balance already includes pending draws and restorations.
  // Compare the provider balance against only the steps it has completed.
  let available = issued;
  for (const step of work) {
    if (step.step !== 'credit_application' && step.step !== 'credit_restoration') continue;
    if (!records.some(record => record.step === step.step && record.reference === step.reference)) continue;
    const amount = step.amountMinor;
    if (amount === undefined || !Number.isSafeInteger(amount) || amount <= 0) return;
    available += step.step === 'credit_application' ? -amount : amount;
    if (!Number.isSafeInteger(available)) return;
  }
  if (available >= 0 && available <= issued) return available;
}

async function checkCreditApplication(
  provider: AdjustmentAccountingProvider, request: AdjustmentAccountingStepRequest, expectedCreditMinor: number | undefined,
): Promise<{ evidence: AdjustmentAccountingCreditApplicationEvidence } | { review: Outcome }> {
  const { amountMinor, prerequisiteIds: { creditNote, invoice } } = request;
  const detail = {
    reference: request.reference, creditNoteId: creditNote, invoiceId: invoice,
    amountMinor: amountMinor ?? null, expectedAvailableCreditMinor: expectedCreditMinor ?? null,
    expectedCurrency: typeof request.source.currency === 'string' ? request.source.currency : null,
  };
  const unavailable = {
    review: { state: 'review' as const, reason: 'credit_application_evidence_unavailable', creditApplication: detail },
  };
  if (!creditNote || !invoice || !detail.expectedCurrency || amountMinor === undefined || !Number.isSafeInteger(amountMinor) ||
    amountMinor <= 0 || expectedCreditMinor === undefined) return unavailable;

  let evidence;
  try {
    evidence = await provider.inspectCreditApplication?.(request);
  } catch {
    return unavailable;
  }
  if (!evidence || !identityMatches(evidence, request) || evidence.creditNoteId !== creditNote ||
    evidence.invoiceId !== invoice || evidence.amountMinor !== amountMinor ||
    typeof evidence.creditNoteVersion !== 'string' || !evidence.creditNoteVersion.trim() ||
    typeof evidence.invoiceVersion !== 'string' || !evidence.invoiceVersion.trim() ||
    !Number.isSafeInteger(evidence.availableCreditMinor) || !Number.isSafeInteger(evidence.invoiceOpenMinor)) return unavailable;
  if (evidence.compatible !== true || evidence.currency !== detail.expectedCurrency ||
    evidence.availableCreditMinor !== expectedCreditMinor || evidence.availableCreditMinor < amountMinor ||
    evidence.invoiceOpenMinor < amountMinor) {
    return { review: {
      state: 'review', reason: 'credit_application_evidence_incompatible',
      creditApplication: {
        ...detail, observedCurrency: evidence.currency, observedAvailableCreditMinor: evidence.availableCreditMinor,
        observedInvoiceOpenMinor: evidence.invoiceOpenMinor, compatible: evidence.compatible,
      },
    } };
  }
  return { evidence };
}

type PrepareRecheck = () => Promise<(conn: Knex) => Promise<boolean>>;
type ConfirmUpdatedEcho = (trx: Knex.Transaction, row: ReconciliationRow) => Promise<InboundIssue[]>;

async function deliverStep(
  knex: Knex, op: AccountingSyncOperation, token: string, provider: AdjustmentAccountingProvider,
  request: AdjustmentAccountingStepRequest, prepareRecheck: PrepareRecheck,
  linkedCreditNoteId?: string, expectedCreditMinor?: number,
  verifyUpdatedEcho?: (credit?: AdjustmentAccountingCreditApplicationEvidence) => Promise<ConfirmUpdatedEcho | undefined>,
): Promise<Outcome | 'delivered' | undefined> {
  const previous = await tenantDb(knex, op.tenant).table(JOURNAL).where({ op_id: op.op_id, kind: 'write_started' })
    .whereRaw("evidence ->> 'step' = ? AND evidence ->> 'reference' = ?", [request.step, request.reference])
    .orderBy('created_at', 'desc').first('evidence');
  if (previous && (!isDeepStrictEqual(previous.evidence.binding, request.binding) ||
    !isDeepStrictEqual(previous.evidence.prerequisiteIds, request.prerequisiteIds))) {
    return { state: 'review', reason: 'accounting_attempt_prerequisite_changed' };
  }
  const lookup = async () => {
    const raw = await safelyLookup(provider, request);
    const result = raw.kind === 'absent' && !identityMatches(raw, request) ? { kind: 'conflict' } as const : raw;
    const recorded = await owned(knex, op, token, async trx => {
      await context(trx, op).journal('lookup', {
        ...stepKey(request), outcome: result.kind,
        ...(result.kind === 'found' && recordMatches(result.record, request) ? { record: result.record } : {}),
        ...(result.kind === 'absent' ? { binding: request.binding, effectId: request.effectId } : {}),
      });
      return true;
    });
    return recorded ? result : undefined;
  };
  let result = await lookup();
  if (!result) return;
  if (result.kind === 'absent') {
    if (linkedCreditNoteId || await stepMappings(knex, request).first()) {
      return { state: 'review', reason: 'mapped_remote_record_missing' };
    }
    if (!provider.supportsStep(request.step)) return { state: 'blocked', reason: 'unsupported_accounting_step' };
    // Stable-reference lookup must come first. A completed application may
    // already have consumed this balance, so recover its mapping directly.
    let creditEvidence: AdjustmentAccountingCreditApplicationEvidence | undefined;
    if (request.step === 'credit_application') {
      const check = await checkCreditApplication(provider, request, expectedCreditMinor);
      if ('review' in check) return check.review;
      creditEvidence = check.evidence;
    }
    const confirmEcho = await verifyUpdatedEcho?.(creditEvidence);
    const recheck = await prepareRecheck();
    const attemptId = randomUUID();
    // Commit intent before the provider call. Every recovery (including a legacy
    // operation with no intent) starts with the scoped lookup above.
    const started = await owned(knex, op, token, async (trx, row) => {
      if (!await recheck(trx)) return 'accounting_scope_changed_before_write';
      const pending = confirmEcho ? await confirmEcho(trx, row) : row.pending_inbound;
      if (pending.length) return 'unverified_inbound_blocks_accounting_write';
      if (await stepMappings(trx, request).first()) return 'mapped_remote_record_missing';
      await context(trx, op).journal('write_started', {
        ...stepKey(request), attemptId, binding: request.binding, effectId: request.effectId,
        prerequisiteIds: request.prerequisiteIds, creditEvidence,
      });
      return true;
    });
    if (started === undefined) return;
    if (started !== true) return { state: started === 'accounting_scope_changed_before_write' ? 'blocked' : 'review', reason: started };
    let outcome = 'acknowledged';
    try {
      await provider.write(request, creditEvidence);
    } catch {
      outcome = 'unknown';
    }
    if (!await owned(knex, op, token, async trx => {
      await context(trx, op).journal('write_returned', { attemptId, outcome });
      return true;
    })) return;
    result = await lookup();
  }
  if (!result) return;
  if (result.kind !== 'found') return { state: 'review', reason: `accounting_lookup_${result.kind}` };
  const record = result.record;
  if (!recordMatches(record, request)) return { state: 'review', reason: 'provider_record_identity_conflict' };
  const recheck = await prepareRecheck();
  const saved = await owned(knex, op, token, async trx => {
    if (!await recheck(trx)) return 'accounting_scope_changed_before_mapping';
    if (!matchesLinkedCreditNote(record, linkedCreditNoteId)) {
      return 'accounting_mapping_conflict';
    }
    return await persistRecord(trx, op, request, record) ? true : 'accounting_mapping_conflict';
  });
  if (saved === undefined) return;
  return saved === true ? 'delivered' : { state: 'review', reason: saved };
}

async function recordsFor(
  conn: Knex, op: AccountingSyncOperation, binding: AdjustmentAccountingBinding, work: DeliveryWork[],
) {
  const saved = await context(conn, op).steps().select('remote_record', 'prerequisite_ids');
  const records: AdjustmentAccountingRemoteRecord[] = [];
  for (const row of saved) {
    const record = row.remote_record as AdjustmentAccountingRemoteRecord;
    const step = work.find(item => item.reference === record.reference && item.step === record.step);
    if (!step) return;
    const request = requestFor(op, binding, step);
    const mappings = await stepMappings(conn, request);
    if (!recordMatches(record, request) || !matchesLinkedCreditNote(record, step.linkedCreditNoteId) ||
      mappings.length !== 1 || !usableMapping(mappings[0], record) ||
      !isDeepStrictEqual(row.prerequisite_ids, request.prerequisiteIds)) return;
    records.push(record);
  }
  return records.sort((a, b) => a.step.localeCompare(b.step) || a.reference.localeCompare(b.reference));
}

async function observeSteps(
  op: AccountingSyncOperation, provider: AdjustmentAccountingProvider, binding: AdjustmentAccountingBinding,
  work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[], invoiceIds: string[], manualReference?: string,
): Promise<AdjustmentAccountingObservation | undefined> {
  const sourceIds = work.find(step => step.step === 'correction')?.remoteIds;
  if (!sourceIds) return;
  const steps = work.map(step => requestFor(op, binding, step));
  let observed;
  try {
    observed = await provider.observe({
      binding, source: op.payload ?? {}, records, steps, sourceIds, invoiceIds, manualReference,
    });
  } catch {
    return;
  }
  if (!observed || !isDeepStrictEqual(observed.binding, binding) || !Array.isArray(observed.records) ||
    observed.records.length !== steps.length || !observed.economics ||
    !isDeepStrictEqual(observed.sourceIds, sourceIds)) return;
  const observation = observed;
  const verified = steps.map((step, index) => {
    const saved = records.find(record => record.step === step.step && record.reference === step.reference);
    const matches = observation.records.filter(record =>
      recordMatches(record, step) && matchesLinkedCreditNote(record, work[index].linkedCreditNoteId) &&
      (saved ? sameRemote(record, saved) : Boolean(manualReference)));
    return matches.length === 1 ? { ...stepKey(step), binding, effectId: step.effectId,
      remoteId: matches[0].remoteId, entityType: matches[0].entityType, version: matches[0].version } : undefined;
  }).sort((a, b) => (a?.step ?? '').localeCompare(b?.step ?? '') || (a?.reference ?? '').localeCompare(b?.reference ?? ''));
  if (verified.some(record => !record)) return;
  if (manualReference && verified.filter(record => record?.remoteId === manualReference).length !== 1) return;
  return { ...observed, records: verified as AdjustmentAccountingRemoteRecord[] };
}

async function verify(
  knex: Knex, op: AccountingSyncOperation, provider: AdjustmentAccountingProvider, binding: AdjustmentAccountingBinding,
  work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[], manualReference?: string,
): Promise<Verification | undefined> {
  const expected = await readExpectedEconomics(knex, op, work);
  if (!expected) return;
  const observed = await observeSteps(op, provider, binding, work, records,
    Object.keys(expected.economics.openReceivablesMinor), manualReference);
  if (!observed) return;
  return { expected, observed, differences: compareEconomics(expected.economics, observed.economics) };
}

async function workFor(scope: AdjustmentSyncScope, op: AccountingSyncOperation, reader: ConnectionReader, refund: boolean) {
  return (await planDelivery(scope, reader, false, refund, op.op_id)).work;
}

function unavailableWork(work: DeliveryWork[]): Outcome | undefined {
  const review = work.find(item => item.state === 'review');
  if (review) return { state: 'review', reason: review.reason ?? 'prerequisite_requires_review' };
  const blocked = work.find(item => item.state === 'blocked');
  const waiting = work.find(item => item.state === 'waiting');
  if (blocked) return { state: 'blocked', reason: blocked.reason ?? 'prerequisite_blocked' };
  if (waiting) return { state: 'queued', reason: waiting.reason ?? 'awaiting_prerequisite_mapping' };
  if (!work.length) return { state: 'blocked', reason: 'accounting_destination_unavailable' };
}

async function verifyEarlyEchoes(
  knex: Knex, op: AccountingSyncOperation, token: string, provider: AdjustmentAccountingProvider,
  binding: AdjustmentAccountingBinding, work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[],
  prepareRecheck: PrepareRecheck,
) {
  if (!records.length) return;
  const row: Pick<ReconciliationRow, 'pending_inbound'> = await context(knex, op).row().first('pending_inbound');
  const matches = (issue: InboundIssue, record: AdjustmentAccountingRemoteRecord) =>
    issue.reference === record.reference && !issue.deleted && issue.previouslyVerifiedVersion === null &&
    issue.version === record.version && inboundIdentityMatches(issue, record);
  const verified: AdjustmentAccountingRemoteRecord[] = [];
  for (const saved of records) {
    if (!row.pending_inbound.some(issue => matches(issue, saved))) continue;
    const step = work.find(item => item.step === saved.step && item.reference === saved.reference);
    if (!step) continue;
    const request = requestFor(op, binding, step);
    const result = await safelyLookup(provider, request);
    if (result.kind === 'found' && recordMatches(result.record, request) && sameRemote(result.record, saved) &&
      result.record.version === saved.version) verified.push(result.record);
  }
  if (!verified.length) return;
  const recheck = await prepareRecheck();
  await owned(knex, op, token, async (trx, current) => {
    // The lookup ran without locks. Check the current evidence and mappings
    // under the same ownership guard used for durable write intent.
    if (!await recheck(trx)) return;
    const confirmed = current.pending_inbound.filter(issue => verified.filter(record => matches(issue, record)).length === 1);
    if (!confirmed.length) return;
    const ctx = context(trx, op);
    await ctx.journal('inbound_identity_verified', { inbound: confirmed, records: verified });
    await ctx.row().update({ pending_inbound: JSON.stringify(current.pending_inbound.filter(issue => !confirmed.includes(issue))) });
  });
}

async function verifyUpdatedCreditNoteEcho(
  knex: Knex, op: AccountingSyncOperation, provider: AdjustmentAccountingProvider, binding: AdjustmentAccountingBinding,
  work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[], next: DeliveryWork,
  credit?: AdjustmentAccountingCreditApplicationEvidence,
): Promise<ConfirmUpdatedEcho | undefined> {
  const cashRefund = next.step === 'cash_note_refund';
  const creditNoteId = cashRefund ? next.remoteIds?.cashNote : next.remoteIds?.creditNote;
  const saved = records.find(record => record.step === 'correction' &&
    record.entityType === 'CreditMemo' && record.remoteId === creditNoteId);
  if (!saved) return;
  const row: Pick<ReconciliationRow, 'pending_inbound'> = await context(knex, op).row().first('pending_inbound');
  const candidates = row.pending_inbound.filter(issue => !issue.deleted && Boolean(issue.previouslyVerifiedVersion) &&
    issue.version && issue.previouslyVerifiedVersion !== issue.version && inboundIdentityMatches(issue, saved));
  if (!candidates.length) return;
  const completed = work.filter(step => records.some(record => record.step === step.step && record.reference === step.reference));
  const hasApplication = completed.some(step => step.step === 'credit_application' && step.remoteIds?.creditNote === saved.remoteId);
  if (next.step === 'credit_restoration' && !hasApplication) return;

  const outstanding = cashRefund ? [] : work.filter(step => !completed.includes(step));
  // With no prior draw, prove the issuance against the local economics with
  // the outstanding applications backed out. The pre-write check must also
  // agree with this read-back on the note's current version and balance.
  const verifyEconomics = cashRefund || !hasApplication || next.step === 'credit_restoration';
  const expected = verifyEconomics ? await readExpectedEconomics(knex, op, work, outstanding) : undefined;
  if (verifyEconomics && !expected) return;
  const invoiceIds = expected ? Object.keys(expected.economics.openReceivablesMinor)
    : [...new Set(completed.flatMap(step => step.remoteIds?.invoice ?? []))];
  // The read-back must verify amounts and prerequisite links for every completed
  // effect. The local balance may already include an unexported restoration.
  const observed = await observeSteps(op, provider, binding, completed, records, invoiceIds);
  if (!observed) return;
  const note = observed.records.find(record => record.step === 'correction');
  const economics = observed.economics;
  // An ordinary cash note is fully unconsumed until the refund is recorded.
  // The source sale, settlement and receivable already have their final values.
  const available = cashRefund ? expected?.economics.effectMinor : completedCreditBalance(op, work, records);
  const expectedEconomics = cashRefund && expected
    ? { ...expected.economics, cashMovementMinor: 0, remainingCreditMinor: expected.economics.effectMinor }
    : expected?.economics;
  if (!note || available === undefined || economics.remainingCreditMinor !== available ||
    (credit && (note.version !== credit.creditNoteVersion || available !== credit.availableCreditMinor)) ||
    economics.currency !== op.payload?.currency || economics.effectMinor !== op.payload?.confirmedAmountMinor ||
    economics.cashMovementMinor !== 0 || economics.taxReductionMinor !== op.payload?.taxReductionMinor ||
    economics.revenueReductionMinor !== economics.effectMinor - economics.taxReductionMinor ||
    (expectedEconomics && compareEconomics(expectedEconomics, economics).length)) return;

  return async (trx, current) => {
    if (expected && !isDeepStrictEqual(expected, await readExpectedEconomics(trx, op, work, outstanding))) {
      return current.pending_inbound;
    }
    const mappings = await stepMappings(trx, { ...saved, source: {}, prerequisiteIds: {} }).forUpdate();
    if (mappings.length !== 1 || !usableMapping(mappings[0], saved)) return current.pending_inbound;
    const previousVersion = mappings[0].metadata?.syncToken;
    const confirmed = current.pending_inbound.filter(issue =>
      issue.previouslyVerifiedVersion === previousVersion && issue.version === note.version &&
      candidates.some(candidate => isDeepStrictEqual(candidate, issue)));
    if (!confirmed.length) return current.pending_inbound;
    const pending = current.pending_inbound.filter(issue => !confirmed.includes(issue));
    const ctx = context(trx, op);
    await updateEchoVersions(trx, [note]);
    await ctx.journal('inbound_identity_verified', {
      inbound: confirmed, records: observed.records, remainingCreditMinor: available,
      ...(cashRefund ? { economics } : {}),
    });
    await ctx.row().update({ pending_inbound: JSON.stringify(pending) });
    return pending;
  };
}

async function processOperation(
  scope: AdjustmentSyncScope, op: AccountingSyncOperation, token: string,
  reader: ConnectionReader, provider: AdjustmentAccountingProvider | undefined,
): Promise<{ outcome: Outcome; work?: AdjustmentSyncWork[] } | undefined> {
  const binding = bindingFor(op);
  const work = await workFor(scope, op, reader, provider?.cashNoteRefund === true);
  const parent = unavailableWork(work.filter(step => step.step === 'correction'));
  if (parent) return { outcome: parent };
  if (!binding || !provider) return { outcome: { state: 'blocked', reason: 'unsupported_adjustment_accounting' } };
  const records = await recordsFor(scope.knex, op, binding, work);
  if (!records) return { outcome: { state: 'review', reason: 'missing_or_conflicting_step_mapping' } };
  const waiting = work.filter(step => !records.some(record => record.step === step.step && record.reference === step.reference));
  const next = waiting[0];
  if (next) {
    const blocked = unavailableWork([next]);
    if (blocked) return { outcome: blocked };
    const prepareRecheck = async () => {
      // Resolve credential-backed identity before taking locks. Re-read the
      // database prerequisites and mappings during the owned transaction.
      const connections = await reader(scope.tenantId);
      return async (conn: Knex) =>
        isDeepStrictEqual(work, await workFor({ ...scope, knex: conn }, op, async () => connections, provider.cashNoteRefund)) &&
        isDeepStrictEqual(records, await recordsFor(conn, op, binding, work)) &&
        Boolean(await context(conn, op).row().whereRaw('lease_until > clock_timestamp()').first('op_id'));
    };
    await verifyEarlyEchoes(scope.knex, op, token, provider, binding, work, records, prepareRecheck);
    const result = await deliverStep(scope.knex, op, token, provider, requestFor(op, binding, next), prepareRecheck,
      next.linkedCreditNoteId, next.step === 'credit_application' ? completedCreditBalance(op, work, records) : undefined,
      next.step === 'cash_note_refund' || next.step === 'credit_application' || next.step === 'credit_restoration'
        ? credit => verifyUpdatedCreditNoteEcho(scope.knex, op, provider, binding, work, records, next, credit)
        : undefined);
    if (!result) return;
    if (result !== 'delivered') return { outcome: result };
    return { outcome: { state: 'queued', reason: 'awaiting_step_verification' } };
  }
  const evidence = await verify(scope.knex, op, provider, binding, work, records);
  if (!evidence) return { outcome: { state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' } };
  const refreshedWork = await workFor(scope, op, reader, provider.cashNoteRefund);
  if (!isDeepStrictEqual(work, refreshedWork)) return { outcome: { state: 'review', reason: 'accounting_scope_changed' } };
  return {
    work, outcome: {
      state: evidence.differences.length ? 'review' : 'synced',
      reason: evidence.differences.length ? 'accounting_economics_mismatch' : null, evidence,
    },
  };
}

async function readOwnershipProof(
  scope: AdjustmentSyncScope, operation: AccountingSyncOperation, issue: InboundIssue,
  reader: ConnectionReader, provider: AdjustmentAccountingProvider, role: 'mapped' | 'reference',
) {
  const binding = bindingFor(operation);
  if (!binding || !issue.destination || binding.tenantId !== issue.destination.tenantId ||
    binding.adapterType !== issue.destination.adapterType || binding.organisationId !== issue.destination.organisationId) return;
  const readLocal = async (knex: Knex, lockMapping = false) => {
    const work = await workFor({ ...scope, knex, targetRealm: binding.targetRealm }, operation, reader, provider.cashNoteRefund);
    const records = await recordsFor(knex, operation, binding, work);
    if (!records) return;
    const mapped = role === 'mapped' ? records.find(record => record.remoteId === issue.id && record.entityType === issue.type) : undefined;
    const step = work.find(item => item.reference === (role === 'mapped' ? mapped?.reference : issue.reference));
    if (!step || step.state !== 'ready') return;
    const request = requestFor(operation, binding, step);
    const saved = records.find(record => record.reference === step.reference && record.step === step.step);
    const query = stepMappings(knex, request);
    const mappings = await (lockMapping ? query.forUpdate() : query);
    if (mappings.length > 1) return;
    return { step, request, saved, mappings };
  };
  const local = await readLocal(scope.knex);
  if (!local) return;
  const result = await safelyLookup(provider, local.request);
  if (result.kind === 'found') {
    const record = result.record;
    if (!recordMatches(record, local.request) || !matchesLinkedCreditNote(record, local.step.linkedCreditNoteId) ||
      (local.saved && !sameRemote(record, local.saved)) || local.mappings.some(mapping => !usableMapping(mapping, record))) return;
    const disputedIdentity = record.remoteId === issue.id && record.entityType === issue.type;
    // The disputed document must read back under its mapped owner's reference
    // at a different revision. An unchanged read cannot disprove the inbound conflict.
    if (role === 'mapped' ? !disputedIdentity || record.version === issue.version : disputedIdentity) return;
  } else if (role !== 'reference' || result.kind !== 'absent' || !identityMatches(result, local.request) ||
    local.saved || local.mappings.length || local.step.linkedCreditNoteId) return;
  return { result, unchanged: async (knex: Knex, lockMapping = false) => isDeepStrictEqual(local, await readLocal(knex, lockMapping)) };
}

async function revalidateOwnershipConflicts(
  scope: AdjustmentSyncScope, operations: AccountingSyncOperation[], reader: ConnectionReader,
  provider: AdjustmentAccountingProvider,
) {
  const db = tenantDb(scope.knex, scope.tenantId);
  const candidates = await db.table<ReconciliationRow & { op_id: string }>(RECONCILIATIONS)
    .whereIn('op_id', operations.map(operation => operation.op_id))
    .whereRaw("jsonb_path_exists(pending_inbound, '$[*].ownershipConflict')");
  const byOperation = new Map(candidates.map(row => [row.op_id, row]));
  const orphanHolds = new Map<InboundIssue, string>();
  for (const referenceOwner of operations) {
    const snapshot = byOperation.get(referenceOwner.op_id);
    if (!snapshot) continue;
    for (const issue of snapshot.pending_inbound) {
      const conflict = issue.ownershipConflict;
      if (conflict?.referenceOperationId !== referenceOwner.op_id || conflict.mappedOperationIds.length > 1) continue;
      const orphaned = conflict.mappedOperationIds.length === 0;
      let mappedIds = conflict.mappedOperationIds;
      if (orphaned) {
        // A repaired mapping must correspond to an existing durable step.
        // The provider reference on the disputed observation cannot prove it.
        mappedIds = await db.table(STEPS).where({
          adapter_type: scope.adapterType, organisation_id: issue.destination?.organisationId ?? '',
          remote_id: issue.id, entity_type: issue.type,
        }).pluck('op_id');
      }
      if (mappedIds.length !== 1) continue;
      const mappedOwner = await db.table<AccountingSyncOperation>('accounting_sync_operations')
        .where({ op_id: mappedIds[0], adapter_type: scope.adapterType }).first();
      if (!mappedOwner) continue;
      const sameOwner = mappedOwner.op_id === referenceOwner.op_id;
      if (sameOwner && !orphaned) continue;
      // Replays may fill in the mapped owner of the same observation.
      // Every other part of its identity must still match.
      const matchesOwners = (pending: InboundIssue) => {
        const ownership = pending.ownershipConflict;
        return ownership?.referenceOperationId === referenceOwner.op_id &&
          (ownership.mappedOperationIds.length === 0 || isDeepStrictEqual(ownership.mappedOperationIds, mappedIds));
      };
      const sameDispute = (pending: InboundIssue, disputed: InboundIssue) =>
        matchesOwners(pending) && isDeepStrictEqual({ ...pending, ownershipConflict: disputed.ownershipConflict }, disputed);
      const owners = sameOwner ? [referenceOwner] :
        [referenceOwner, mappedOwner].sort((a, b) => a.op_id.localeCompare(b.op_id));
      const rows: (ReconciliationRow | undefined)[] = await Promise.all(owners.map(owner =>
        context(scope.knex, owner).row().first()));
      if (owners.some((owner, index) => (!orphaned || owner.op_id === referenceOwner.op_id) &&
        !rows[index]?.pending_inbound.some(pending => sameDispute(pending, issue)))) continue;
      // The mapped owner may only have the corrected observation. Hold it
      // until the reference owner's dispute can also be verified.
      if (orphaned && !sameOwner) orphanHolds.set(issue, mappedOwner.op_id);
      if (issue.deleted) continue;
      const connections = await reader(scope.tenantId);
      const localReader = async () => connections;
      const [mapped, reference] = await Promise.all([
        readOwnershipProof(scope, mappedOwner, issue, localReader, provider, 'mapped'),
        sameOwner ? undefined : readOwnershipProof(scope, referenceOwner, issue, localReader, provider, 'reference'),
      ]);
      if (mapped?.result.kind !== 'found' || (!sameOwner && !reference)) continue;
      const corrected = mapped.result.record;
      // For a repaired same-owner orphan, the mapped lookup must also attest
      // the exact disputed reference. A different step of this operation is insufficient.
      if (sameOwner && corrected.reference !== issue.reference) continue;
      const mappedRow = rows[owners.indexOf(sameOwner ? referenceOwner : mappedOwner)];
      const referenceRow = rows[owners.indexOf(referenceOwner)];
      // Require the provider read and the corrected attestation to agree. A
      // lookup returning an older, previously mapped record is insufficient.
      if (!referenceRow || !mappedRow?.pending_inbound.some(pending => !pending.deleted && pending.version === corrected.version &&
        inboundIdentityMatches(pending, corrected))) continue;

      // Both provider reads apply to this record, destination and pair of
      // reference owners across versions. Match each disputed observation
      // exactly in the owner rows before consuming their shared correction.
      const disproven = referenceRow.pending_inbound.filter(pending =>
        matchesOwners(pending) && !pending.deleted && pending.version !== corrected.version &&
        pending.id === issue.id && pending.type === issue.type && pending.reference === issue.reference &&
        isDeepStrictEqual(pending.destination, issue.destination) &&
        (pending.ownershipConflict!.mappedOperationIds.length === 0 ||
          mappedRow.pending_inbound.some(other => sameDispute(other, pending))));
      if (!disproven.length) continue;

      const verified = await scope.knex.transaction(async trx => {
        const current: ReconciliationRow[] = [];
        for (const owner of owners) current.push(await lockedRow(trx, owner));
        if (current.some((row, index) => row.leased || row.revision !== rows[index]?.revision)) return;
        for (const owner of owners) {
          const proof = owner.op_id === mappedOwner.op_id ? mapped : reference;
          if (!await proof?.unchanged(trx, true)) return;
        }
        await updateEchoVersions(trx, [corrected]);
        const proof = { mapped: mapped.result, ...(reference ? { reference: reference.result } : { sameOwner: true }) };
        for (const [index, owner] of owners.entries()) {
          const ctx = context(trx, owner);
          const explained = current[index].pending_inbound.filter(pending =>
            disproven.some(disputed => sameDispute(pending, disputed)) ||
            (owner.op_id === mappedOwner.op_id &&
              !pending.deleted && pending.version === corrected.version && inboundIdentityMatches(pending, corrected)));
          await ctx.journal('inbound_ownership_verified', { inbound: explained, ...proof });
          await ctx.row().update({
            pending_inbound: JSON.stringify(current[index].pending_inbound.filter(pending => !explained.includes(pending))),
            revision: randomUUID(),
          });
        }
        for (const disputed of disproven) {
          await resolveStandaloneObservation(trx, scope, disputed, proof);
        }
        return true;
      });
      if (verified) {
        for (const hold of orphanHolds.keys()) {
          if (disproven.some(disputed => sameDispute(hold, disputed))) orphanHolds.delete(hold);
        }
      }
    }
  }
  return new Set(orphanHolds.values());
}

export async function reconcileAdjustmentOperations(
  scope: AdjustmentSyncScope, reader: ConnectionReader,
  resolveProvider: () => Promise<AdjustmentAccountingProvider | undefined>,
) {
  const operations = await tenantDb(scope.knex, scope.tenantId).table<AccountingSyncOperation>('accounting_sync_operations')
    .where({ adapter_type: scope.adapterType, target_realm: scope.targetRealm })
    .whereIn('operation', [...ALGAPAY_ACCOUNTING_OPERATIONS]).orderBy('created_at');
  if (!operations.length) return;
  const provider = await resolveProvider();
  const orphanHolds = provider && await revalidateOwnershipConflicts(scope, operations, reader, provider);
  for (const operation of operations) {
    if (orphanHolds?.has(operation.op_id)) continue;
    // Re-read the plan after every completed step. A previous plan cannot
    // release a note refund or allocation against a newly changed destination.
    const token = await claim(scope.knex, operation);
    if (!token) continue;
    let result = await processOperation(scope, operation, token, reader, provider);
    for (let delivered = 1; delivered < 32 && result?.outcome.reason === 'awaiting_step_verification'; delivered++) {
      result = await processOperation(scope, operation, token, reader, provider);
    }
    if (result) {
      const { outcome, work } = result;
      await owned(scope.knex, operation, token, async (trx, row) => {
        const { evidence } = outcome;
        const ctx = context(trx, operation);
        if (evidence && work) {
          const expected = await readExpectedEconomics(trx, operation, work);
          if (!isDeepStrictEqual(expected, evidence.expected)) {
            await publish(trx, operation, row, 'review', 'local_economics_changed');
            return;
          }
          if (!await recordsFor(trx, operation, evidence.observed.binding, work)) {
            await publish(trx, operation, row, 'review', 'missing_or_conflicting_step_mapping');
            return;
          }
          if (!isDeepStrictEqual(row.evidence, evidence)) await ctx.journal('verification', evidence);
          if (!confirmsInboundObservations(row.pending_inbound, evidence)) {
            await publish(trx, operation, row, 'review', 'provider_observation_not_confirmed', evidence,
              row.manual_resolution, { pendingInbound: row.pending_inbound });
            return;
          }
          if (!evidence.differences.length && row.pending_inbound.length) await ctx.row().update({ pending_inbound: '[]' });
        }
        if (outcome.creditApplication) {
          await publish(trx, operation, row, 'review', outcome.reason, row.evidence, row.manual_resolution,
            { creditApplication: outcome.creditApplication });
        } else if (row.manual_resolution) {
          const unchanged = evidence && isDeepStrictEqual(evidence, row.manual_resolution.verification);
          await publish(trx, operation, row, unchanged ? 'manually_reconciled' : 'review',
            unchanged ? null : 'manual_reconciliation_diverged', evidence);
        } else {
          if (outcome.state === 'synced' && evidence) await updateEchoVersions(trx, evidence.observed.records);
          await publish(trx, operation, row, outcome.state, outcome.reason, evidence, row.manual_resolution,
            outcome.reason === 'unverified_inbound_blocks_accounting_write' ? { pendingInbound: row.pending_inbound } : undefined);
        }
      });
    }
    await context(scope.knex, operation).row().where({ lease_token: token }).update({ lease_token: null, lease_until: null });
  }
}

export async function closeAdjustmentReconciliation(params: {
  scope: AdjustmentSyncScope;
  operation: AccountingSyncOperation;
  provider: AdjustmentAccountingProvider;
  reader: ConnectionReader;
  revision: string;
  reason: string;
  reference: string;
  operator: string;
  authorize: (conn: Knex) => Promise<boolean>;
  admission: () => Promise<boolean>;
}) {
  const { scope, operation, reader, provider, reason, operator, reference, revision, authorize } = params;
  const binding = bindingFor(operation);
  if (!binding || !await params.admission() || !await authorize(scope.knex)) return false;
  const current = await context(scope.knex, operation).row().first();
  if (!current || !['review', 'blocked'].includes(current.state) || current.revision !== revision) return false;
  const work = await workFor(scope, operation, reader, provider.cashNoteRefund);
  if (unavailableWork(work)) return false;
  const records = await recordsFor(scope.knex, operation, binding, work);
  if (!records) return false;
  const evidence = await verify(scope.knex, operation, provider, binding, work, records, reference);
  if (!evidence || evidence.differences.some(diff => diff.observed === null || diff.field === 'currency')) return false;
  if (!isDeepStrictEqual(work, await workFor(scope, operation, reader, provider.cashNoteRefund))) return false;
  if (!await params.admission()) return false;
  return scope.knex.transaction(async trx => {
    const row = await lockedRow(trx, operation);
    if (row.leased || !['review', 'blocked'].includes(row.state) || row.revision !== revision || !await authorize(trx) ||
      !confirmsInboundObservations(row.pending_inbound, evidence) ||
      !isDeepStrictEqual(evidence.expected, await readExpectedEconomics(trx, operation, work)) ||
      !isDeepStrictEqual(records, await recordsFor(trx, operation, binding, work))) return false;
    for (const record of evidence.observed.records) {
      if (records.some(saved => saved.step === record.step && saved.reference === record.reference)) continue;
      const step = work.find(item => item.step === record.step && item.reference === record.reference);
      if (!step || !await persistRecord(trx, operation, requestFor(operation, binding, step), record)) {
        throw new Error('Manual evidence conflicts with accounting mapping');
      }
    }
    const resolution = { reason, operator, reference, at: new Date().toISOString(), verification: evidence };
    await updateEchoVersions(trx, evidence.observed.records);
    const ctx = context(trx, operation);
    await ctx.journal('manual_resolution', { ...resolution, inbound: row.pending_inbound });
    await ctx.row().update({ pending_inbound: '[]' });
    await publish(trx, operation, row, 'manually_reconciled', null, evidence, resolution);
    return true;
  });
}

export async function readAdjustmentReconciliation(knex: Knex, op: AccountingSyncOperation, reader: ConnectionReader) {
  const row = await context(knex, op).row()
    .first('state', 'reason', 'revision', 'evidence', 'manual_resolution',
      knex.raw('COALESCE(lease_until > clock_timestamp(), false) AS leased'));
  const binding = bindingFor(op);
  if (!binding) return { state: 'blocked', reason: 'accounting_destination_unavailable' };
  if (!row) return { state: 'queued' };
  if (row.state === 'syncing' && !row.leased) return { ...row, state: 'review', reason: 'accounting_attempt_interrupted' };
  if (row.state === 'synced' || row.state === 'manually_reconciled') {
    const scope = { knex, tenantId: binding.tenantId, adapterType: binding.adapterType, targetRealm: binding.targetRealm };
    const refund = row.evidence?.observed.records.some((record: AdjustmentAccountingRemoteRecord) => record.step === 'cash_note_refund');
    const work = await workFor(scope, op, reader, Boolean(refund));
    const records = await recordsFor(knex, op, binding, work);
    if (unavailableWork(work) || records?.length !== work.length ||
      !isDeepStrictEqual(row.evidence?.expected, await readExpectedEconomics(knex, op, work))) {
      return { ...row, state: 'review', reason: 'accounting_scope_or_economics_changed' };
    }
  }
  return row;
}
