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
import {
  adjustmentStepMappings, planDelivery, type AdjustmentOwnershipClaim, type ConnectionReader, type DeliveryWork,
  type InboundAdjustmentReview,
} from './adjustmentDelivery';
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
  ownershipConflict?: {
    mappedOperationIds: string[];
    referenceOperationId: string;
    // Optional for observations persisted before step-scoped classification.
    mappedClaims?: AdjustmentOwnershipClaim[];
    referenceClaim?: AdjustmentOwnershipClaim;
  };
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

async function lockInboundRecord(trx: Knex.Transaction, scope: AdjustmentSyncScope, issue: InboundIssue) {
  const key = JSON.stringify([scope.tenantId, scope.adapterType, issue.destination?.organisationId, issue.type, issue.id]);
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`algapay_ownership:${key}`]);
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
    mappedClaims: conflictingOwners.mappedClaims,
    referenceClaim: conflictingOwners.referenceClaim,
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
    await lockInboundRecord(trx, scope, remote);
    for (const owner of operations) {
      const row = await lockedRow(trx, owner);
      const ctx = context(trx, owner);
      const pending = row.pending_inbound.filter(issue =>
        !sameProviderChange(issue, remote) || issue.identityConflict !== remote.identityConflict ||
        !isDeepStrictEqual(issue.ownershipConflict, ownershipConflict));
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

function observationMatches(issue: InboundIssue, records: AdjustmentAccountingRemoteRecord[]) {
  const matches = records.filter(record => inboundIdentityMatches(issue, record));
  if (matches.length !== 1) return false;
  // Provider tokens are opaque. A deletion needs a live revision distinct
  // from both the deleted revision and the last verified live revision.
  return !issue.deleted || (Boolean(issue.version || issue.previouslyVerifiedVersion) &&
    matches[0].version !== issue.previouslyVerifiedVersion && matches[0].version !== issue.version);
}

type ObservationProof = {
  evidence: Verification;
  proven: InboundIssue[];
  unresolved: InboundIssue[];
  unconfirmedIdentity: InboundIssue[];
};

function classifyObservations(pending: InboundIssue[], evidence: Verification): ObservationProof {
  const unconfirmedIdentity = pending.filter(issue => !observationMatches(issue, evidence.observed.records));
  const proven = evidence.differences.length ? [] : pending.filter(issue =>
    !unconfirmedIdentity.includes(issue) && !unconfirmedIdentity.some(other =>
      other.deleted && other.id === issue.id && other.type === issue.type && isDeepStrictEqual(issue.destination, other.destination)));
  return { evidence, proven, unresolved: pending.filter(issue => !proven.includes(issue)), unconfirmedIdentity };
}

async function clearVerifiedObservations(
  trx: Knex.Transaction, op: AccountingSyncOperation, row: ReconciliationRow, proof: ObservationProof,
) {
  const { evidence, proven } = proof;
  const confirmed = row.pending_inbound.filter(issue => proven.some(candidate => isDeepStrictEqual(candidate, issue)));
  if (!confirmed.length) return row.pending_inbound;
  const ctx = context(trx, op);
  const pending = row.pending_inbound.filter(issue => !confirmed.includes(issue));
  await updateEchoVersions(trx, evidence.observed.records.filter(record =>
    confirmed.some(issue => inboundIdentityMatches(issue, record))));
  await ctx.journal('inbound_identity_verified', {
    inbound: confirmed, ...evidence, records: evidence.observed.records, economics: evidence.observed.economics,
    remainingCreditMinor: evidence.observed.economics.remainingCreditMinor,
  });
  await ctx.row().update({ pending_inbound: JSON.stringify(pending) });
  return pending;
}

async function claim(knex: Knex, op: AccountingSyncOperation) {
  return knex.transaction(async trx => {
    const row = await lockedRow(trx, op);
    if (row.leased || row.pending_inbound.some(issue => issue.ownershipConflict)) return;
    const token = randomUUID();
    // Read the database clock after acquiring the row lock. Citus requires
    // the distributed update to use the resulting value as a parameter.
    const { rows: [{ expires_at: expiresAt }] } = await trx.raw<{ rows: { expires_at: Date }[] }>(
      "SELECT clock_timestamp() + interval '2 minutes' AS expires_at",
    );
    await context(trx, op).row().update({
      state: 'syncing', revision: token, lease_token: token,
      lease_until: expiresAt,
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
    .where({ alga_entity_type: adjustmentStepMappings[request.step], alga_entity_id: request.effectId });
}

async function persistRecord(
  trx: Knex.Transaction, op: AccountingSyncOperation, request: AdjustmentAccountingStepRequest,
  record: AdjustmentAccountingRemoteRecord,
) {
  const ctx = context(trx, op);
  const mapType = adjustmentStepMappings[record.step];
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
  ownershipIssue?: InboundIssue;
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
type ConfirmPreWriteEvidence = (trx: Knex.Transaction, row: ReconciliationRow) => Promise<Outcome | undefined>;

async function deliverStep(
  knex: Knex, op: AccountingSyncOperation, token: string, provider: AdjustmentAccountingProvider,
  request: AdjustmentAccountingStepRequest, prepareRecheck: PrepareRecheck,
  linkedCreditNoteId?: string, expectedCreditMinor?: number,
  verifyCompletedSteps?: (credit?: AdjustmentAccountingCreditApplicationEvidence) => Promise<ConfirmPreWriteEvidence | undefined>,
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
    const confirmEvidence = await verifyCompletedSteps?.(creditEvidence);
    const recheck = await prepareRecheck();
    const attemptId = randomUUID();
    // Commit intent before the provider call. Every recovery (including a legacy
    // operation with no intent) starts with the scoped lookup above.
    const started = await owned(knex, op, token, async (trx, row) => {
      if (!await recheck(trx)) return 'accounting_scope_changed_before_write';
      if (await stepMappings(trx, request).forUpdate().first()) return 'mapped_remote_record_missing';
      if (row.pending_inbound.length) {
        const review = confirmEvidence ? await confirmEvidence(trx, row) :
          { state: 'review', reason: 'unverified_inbound_blocks_accounting_write' } satisfies Outcome;
        if (review) return review;
      }
      if (!await context(trx, op).row().whereRaw('lease_until > clock_timestamp()').first('op_id')) return;
      await context(trx, op).journal('write_started', {
        ...stepKey(request), attemptId, binding: request.binding, effectId: request.effectId,
        prerequisiteIds: request.prerequisiteIds, creditEvidence,
      });
      return true;
    });
    if (started === undefined) return;
    if (typeof started === 'object') return started;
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
  conn: Knex, op: AccountingSyncOperation, binding: AdjustmentAccountingBinding, work: DeliveryWork[], lockMappings = false,
) {
  const saved = await context(conn, op).steps().select('remote_record', 'prerequisite_ids').orderBy(['step', 'reference']);
  const records: AdjustmentAccountingRemoteRecord[] = [];
  for (const row of saved) {
    const record = row.remote_record as AdjustmentAccountingRemoteRecord;
    const step = work.find(item => item.reference === record.reference && item.step === record.step);
    if (!step) return;
    const request = requestFor(op, binding, step);
    const query = stepMappings(conn, request);
    const mappings = await (lockMappings ? query.forUpdate() : query);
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

async function readStageEconomics(
  conn: Knex, op: AccountingSyncOperation, work: DeliveryWork[], outstanding: DeliveryWork[],
): Promise<Expected | undefined> {
  const pendingCredit = outstanding.filter(step => step.step === 'credit_application' || step.step === 'credit_restoration');
  const expected = await readExpectedEconomics(conn, op, work, pendingCredit);
  if (!expected || !outstanding.some(step => step.step === 'cash_note_refund')) return expected;
  return { ...expected, economics: {
    ...expected.economics, cashMovementMinor: 0, remainingCreditMinor: expected.economics.effectMinor,
  } };
}

function outstandingSteps(work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[]) {
  return work.filter(step => !records.some(record => record.step === step.step && record.reference === step.reference));
}

async function verify(
  knex: Knex, op: AccountingSyncOperation, provider: AdjustmentAccountingProvider, binding: AdjustmentAccountingBinding,
  work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[], outstanding: DeliveryWork[], manualReference?: string,
): Promise<Verification | undefined> {
  const expected = await readStageEconomics(knex, op, work, outstanding);
  if (!expected) return;
  const completed = work.filter(step => !outstanding.includes(step));
  const observed = await observeSteps(op, provider, binding, completed, records,
    Object.keys(expected.economics.openReceivablesMinor), manualReference);
  if (!observed) return;
  return { expected, observed, differences: compareEconomics(expected.economics, observed.economics) };
}

async function verifyInboundObservations(
  knex: Knex, op: AccountingSyncOperation, provider: AdjustmentAccountingProvider, binding: AdjustmentAccountingBinding,
  work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[], outstanding: DeliveryWork[], pending: InboundIssue[],
) {
  const evidence = await verify(knex, op, provider, binding, work, records, outstanding);
  return evidence && classifyObservations(pending, evidence);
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

async function verifyCompletedObservations(
  knex: Knex, op: AccountingSyncOperation, provider: AdjustmentAccountingProvider, binding: AdjustmentAccountingBinding,
  work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[], outstanding: DeliveryWork[],
  credit?: AdjustmentAccountingCreditApplicationEvidence,
): Promise<ConfirmPreWriteEvidence | undefined> {
  const row: Pick<ReconciliationRow, 'pending_inbound'> = await context(knex, op).row().first('pending_inbound');
  if (!records.length || !row.pending_inbound.some(issue => records.some(record => inboundIdentityMatches(issue, record)))) return;
  const proof = await verifyInboundObservations(knex, op, provider, binding, work, records, outstanding, row.pending_inbound);
  if (!proof) return;
  const { evidence } = proof;

  return async (trx, current) => {
    const reason = 'unverified_inbound_blocks_accounting_write';
    if (!isDeepStrictEqual(row.pending_inbound, current.pending_inbound) ||
      !isDeepStrictEqual(evidence.expected, await readStageEconomics(trx, op, work, outstanding))) {
      return { state: 'review', reason };
    }
    if (evidence.differences.length) {
      await context(trx, op).journal('verification', evidence);
      return { state: 'review', reason, evidence };
    }
    if (credit && (credit.availableCreditMinor !== evidence.expected.economics.remainingCreditMinor ||
      !evidence.observed.records.some(record => record.entityType === 'CreditMemo' && record.remoteId === credit.creditNoteId &&
        record.version === credit.creditNoteVersion))) return { state: 'review', reason };
    if (!await context(trx, op).row().whereRaw('lease_until > clock_timestamp()').first('op_id')) {
      return { state: 'review', reason };
    }
    await clearVerifiedObservations(trx, op, current, proof);
    if (proof.unresolved.length) return { state: 'review', reason };
  };
}

function classifyRecoveredReferences(
  op: AccountingSyncOperation, pending: InboundIssue[], work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[],
) {
  // An attested reference may arrive before an accepted step is mapped.
  // Reclassify it once the recovered mapping establishes the real owner.
  return pending.map(issue => {
    if (issue.identityConflict || !issue.reference) return issue;
    const mapped = records.find(record => inboundIdentityMatches({ ...issue, reference: undefined }, record));
    const reference = work.find(step => step.reference === issue.reference);
    if (!mapped || !reference || mapped.reference === reference.reference) return issue;
    return { ...issue, identityConflict: true, ownershipConflict: {
      mappedOperationIds: [op.op_id], referenceOperationId: op.op_id,
      mappedClaims: [{ operationId: op.op_id, ...stepKey(mapped) }],
      referenceClaim: { operationId: op.op_id, ...stepKey(reference) },
    } };
  });
}

async function processOperation(
  scope: AdjustmentSyncScope, op: AccountingSyncOperation, token: string,
  reader: ConnectionReader, provider: AdjustmentAccountingProvider | undefined,
): Promise<{
  outcome: Outcome;
  final?: { proof: ObservationProof; recheck: Awaited<ReturnType<PrepareRecheck>> };
} | undefined> {
  const binding = bindingFor(op);
  const work = await workFor(scope, op, reader, provider?.cashNoteRefund === true);
  const parent = unavailableWork(work.filter(step => step.step === 'correction'));
  if (parent) return { outcome: parent };
  if (!binding || !provider) return { outcome: { state: 'blocked', reason: 'unsupported_adjustment_accounting' } };
  const records = await recordsFor(scope.knex, op, binding, work);
  if (!records) return { outcome: { state: 'review', reason: 'missing_or_conflicting_step_mapping' } };
  const waiting = outstandingSteps(work, records);
  const next = waiting[0];
  const prepareRecheck = async () => {
    // Resolve credentials without locks, then re-read the scoped work and
    // mapping identities under the operation lock before using provider proof.
    const connections = await reader(scope.tenantId);
    return async (conn: Knex) =>
      isDeepStrictEqual(work, await workFor({ ...scope, knex: conn }, op, async () => connections, provider.cashNoteRefund)) &&
      isDeepStrictEqual(records, await recordsFor(conn, op, binding, work, true));
  };
  const { pending_inbound: pending } = await context(scope.knex, op).row().first('pending_inbound');
  const classified = classifyRecoveredReferences(op, pending, work, records);
  const ownershipIssue = classified.find(issue => issue.ownershipConflict);
  if (ownershipIssue) {
    const recheck = await prepareRecheck();
    const outcome = await owned(scope.knex, op, token, async (trx, row): Promise<Outcome> => {
      if (!isDeepStrictEqual(row.pending_inbound, pending) || !await recheck(trx)) {
        return { state: 'review', reason: 'accounting_scope_changed' };
      }
      const ctx = context(trx, op);
      await ctx.journal('inbound_ownership_disputed', { inbound: classified.filter(issue => issue.ownershipConflict) });
      await ctx.row().update({ pending_inbound: JSON.stringify(classified) });
      return { state: 'review', reason: 'inbound_adjustment_identity_conflict', ownershipIssue };
    });
    return outcome ? { outcome } : undefined;
  }
  if (next) {
    const blocked = unavailableWork([next]);
    if (blocked) return { outcome: blocked };
    const result = await deliverStep(scope.knex, op, token, provider, requestFor(op, binding, next), prepareRecheck,
      next.linkedCreditNoteId, next.step === 'credit_application' ? completedCreditBalance(op, work, records) : undefined,
      credit => verifyCompletedObservations(scope.knex, op, provider, binding, work, records, waiting, credit));
    if (!result) return;
    if (result !== 'delivered') return { outcome: result };
    return { outcome: { state: 'queued', reason: 'awaiting_step_verification' } };
  }
  const proof = await verifyInboundObservations(scope.knex, op, provider, binding, work, records, waiting, pending);
  if (!proof) return { outcome: { state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' } };
  const { evidence } = proof;
  const recheckScope = await prepareRecheck();
  return {
    final: {
      proof,
      recheck: async trx => await recheckScope(trx) &&
        isDeepStrictEqual(evidence.expected, await readStageEconomics(trx, op, work, waiting)),
    },
    outcome: {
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
    const records = await recordsFor(knex, operation, binding, work, lockMapping);
    if (!records) return;
    const mapped = role === 'mapped' ? records.find(record => record.remoteId === issue.id && record.entityType === issue.type) : undefined;
    const step = work.find(item => item.reference === (role === 'mapped' ? mapped?.reference : issue.reference));
    if (!step || step.state !== 'ready') return;
    const request = requestFor(operation, binding, step);
    const saved = records.find(record => record.reference === step.reference && record.step === step.step);
    const query = stepMappings(knex, request);
    const mappings = await (lockMapping ? query.forUpdate() : query);
    if (mappings.length > 1) return;
    const outstanding = outstandingSteps(work, records);
    return { step, request, saved, mappings, work, records, outstanding };
  };
  const local = await readLocal(scope.knex);
  if (!local) return;
  const result = await safelyLookup(provider, local.request);
  if (result.kind === 'found') {
    const record = result.record;
    if (!recordMatches(record, local.request) || !matchesLinkedCreditNote(record, local.step.linkedCreditNoteId) ||
      (local.saved && !sameRemote(record, local.saved)) || local.mappings.some(mapping => !usableMapping(mapping, record))) return;
    const disputedIdentity = record.remoteId === issue.id && record.entityType === issue.type;
    if (role === 'mapped' ? !disputedIdentity : disputedIdentity) return;
  } else if (role !== 'reference' || result.kind !== 'absent' || !identityMatches(result, local.request) ||
    local.saved || local.mappings.length || local.step.linkedCreditNoteId) return;
  return {
    result, ...local,
    unchanged: async (knex: Knex, lockMapping = false) => isDeepStrictEqual(local, await readLocal(knex, lockMapping)),
  };
}

type Dispute = { referenceOwner: AccountingSyncOperation; issues: InboundIssue[] };

async function revalidateOwnershipConflicts(
  scope: AdjustmentSyncScope, operations: AccountingSyncOperation[], reader: ConnectionReader,
  provider: AdjustmentAccountingProvider,
) {
  const db = tenantDb(scope.knex, scope.tenantId);
  const destinationOwners = await db.table<AccountingSyncOperation>('accounting_sync_operations')
    .where({ adapter_type: scope.adapterType })
    .whereIn('operation', [...ALGAPAY_ACCOUNTING_OPERATIONS])
    .whereIn('target_organisation_id', [...new Set(operations.flatMap(op => op.target_organisation_id ?? []))]);
  const ownersById = new Map(destinationOwners.map(owner => [owner.op_id, owner]));
  const candidates = await db.table<ReconciliationRow & { op_id: string }>(RECONCILIATIONS)
    .whereIn('op_id', destinationOwners.map(owner => owner.op_id))
    .whereRaw("jsonb_path_exists(pending_inbound, '$[*].ownershipConflict')");

  // A provider entity has one durable mapped owner within its organisation.
  // Collect all reference claims before any one claim can consume a correction.
  const records = new Map<string, Map<string, Dispute>>();
  for (const row of candidates) {
    const referenceOwner = ownersById.get(row.op_id)!;
    for (const issue of row.pending_inbound) {
      if (issue.ownershipConflict?.referenceOperationId !== row.op_id || !issue.reference ||
        issue.destination?.tenantId !== scope.tenantId || issue.destination.adapterType !== scope.adapterType ||
        issue.destination.organisationId !== referenceOwner.target_organisation_id) continue;
      const key = JSON.stringify([issue.destination.organisationId, issue.type, issue.id]);
      const groups = records.get(key) ?? new Map<string, Dispute>();
      records.set(key, groups);
      const groupKey = JSON.stringify([row.op_id, issue.reference]);
      const group = groups.get(groupKey) ?? { referenceOwner, issues: [] };
      group.issues.push(issue);
      groups.set(groupKey, group);
    }
  }

  const holds = new Set<string>();
  for (const recordGroups of records.values()) {
    const groups = [...recordGroups.values()];
    const issue = groups[0].issues[0];
    const mappedStep = await db.table(STEPS).where({
      adapter_type: scope.adapterType, organisation_id: issue.destination!.organisationId,
      remote_id: issue.id, entity_type: issue.type,
    }).first('op_id');
    const mappedOwner = ownersById.get(mappedStep?.op_id);
    if (!mappedOwner) continue;
    const settled = await resolveOwnershipDisputes(scope, mappedOwner, groups, reader, provider);
    if (!settled) holds.add(mappedOwner.op_id);
  }
  return holds;
}

async function resolveOwnershipDisputes(
  scope: AdjustmentSyncScope, mappedOwner: AccountingSyncOperation, groups: Dispute[],
  reader: ConnectionReader, provider: AdjustmentAccountingProvider,
) {
  const issue = groups[0].issues[0];
  const owners = [...new Map([mappedOwner, ...groups.map(group => group.referenceOwner)]
    .map(owner => [owner.op_id, owner])).values()].sort((a, b) => a.op_id.localeCompare(b.op_id));
  const snapshots = new Map(await Promise.all(owners.map(async owner =>
    [owner.op_id, await context(scope.knex, owner).row().first() as ReconciliationRow | undefined] as const)));
  const mappedRow = snapshots.get(mappedOwner.op_id);
  if (!mappedRow || owners.some(owner => !snapshots.get(owner.op_id))) return false;

  const connections = await reader(scope.tenantId);
  const localReader = async () => connections;
  const mapped = await readOwnershipProof(scope, mappedOwner, issue, localReader, provider, 'mapped');
  if (mapped?.result.kind !== 'found') return false;
  const corrected = mapped.result.record;
  const isCorrection = (pending: InboundIssue) => !pending.deleted && pending.version === corrected.version &&
    inboundIdentityMatches(pending, corrected);
  const mappedClaim = { operationId: mappedOwner.op_id, ...stepKey(corrected) };
  const lastVerifiedVersion = mapped.mappings[0]?.metadata?.syncToken ?? mapped.saved?.version;
  const initialCorrectionPending = mapped.saved?.version === corrected.version &&
    mappedRow.pending_inbound.some(pending => pending.previouslyVerifiedVersion === null && isCorrection(pending));
  const proofs = await Promise.all(groups.map(async ({ referenceOwner, issues }) => {
    const sameOperation = mappedOwner.op_id === referenceOwner.op_id;
    const sameClaim = sameOperation && corrected.reference === issues[0].reference;
    const referenceRow = snapshots.get(referenceOwner.op_id)!;
    const recoveringRefund = sameOperation && corrected.step === 'correction' && initialCorrectionPending &&
      mapped.outstanding.some(step => step.step === 'cash_note_refund' && step.reference === issues[0].reference);
    // Initial mapping recovery can copy a correction's token before settling
    // the dispute. Check when each observation was first recorded because
    // repeated echoes can move an older observation to the end of the queue.
    const history = corrected.version === lastVerifiedVersion
      ? await context(scope.knex, referenceOwner).db.table(JOURNAL)
        .where({ op_id: referenceOwner.op_id })
        .whereIn('kind', recoveringRefund
          ? ['inbound_ownership_verified', 'inbound_ownership_disputed', 'inbound_review'] : ['inbound_ownership_verified'])
        .where(builder => {
          const record = { id: issue.id, type: issue.type };
          builder.whereRaw("evidence->'inbound' @> ?::jsonb", [JSON.stringify([record])]);
          if (recoveringRefund) builder.orWhereRaw("evidence->'remote' @> ?::jsonb", [JSON.stringify(record)]);
        })
        .orderBy('created_at')
        .select('kind', 'evidence', 'created_at')
      : [];
    const correctionFirstSeen = history.find(entry => entry.kind === 'inbound_review' &&
      entry.evidence.remote.previouslyVerifiedVersion === null && isCorrection(entry.evidence.remote));
    const previouslySettled = (disputed: InboundIssue) => history.some(entry =>
      entry.kind === 'inbound_ownership_verified' && (entry.evidence.inbound as InboundIssue[]).some(pending =>
        pending.ownershipConflict && sameProviderChange(pending, disputed)));
    const recoveredWithCorrection = (disputed: InboundIssue) => {
      if (!correctionFirstSeen || !history.some(entry => entry.kind === 'inbound_ownership_disputed' &&
        (entry.evidence.inbound as InboundIssue[]).some(pending => isDeepStrictEqual(pending, disputed)))) return false;
      const claimFirstSeen = history.find(entry => entry.kind === 'inbound_review' &&
        !entry.evidence.remote.identityConflict && sameProviderChange(entry.evidence.remote, disputed));
      return Boolean(claimFirstSeen && claimFirstSeen.created_at < correctionFirstSeen.created_at);
    };
    const candidates = issues.filter(disputed => {
      const { mappedOperationIds, mappedClaims } = disputed.ownershipConflict!;
      return !disputed.deleted && disputed.version !== corrected.version &&
        (corrected.version !== lastVerifiedVersion || previouslySettled(disputed) || recoveredWithCorrection(disputed)) &&
        referenceRow.pending_inbound.some(pending => isDeepStrictEqual(pending, disputed)) &&
        (mappedOperationIds.length === 0 ? !sameOperation || sameClaim :
          !sameClaim && mappedOperationIds.length === 1 && mappedOperationIds[0] === mappedOwner.op_id &&
          (!mappedClaims || (mappedClaims.length === 1 && isDeepStrictEqual(mappedClaims[0], mappedClaim))) &&
          mappedRow.pending_inbound.some(pending => isDeepStrictEqual(pending, disputed)));
    });
    if (!candidates.length) return;
    const reference = sameClaim ? undefined :
      await readOwnershipProof(scope, referenceOwner, candidates[0], localReader, provider, 'reference');
    if (!sameClaim && !reference) return;
    const claim = reference ? { operationId: referenceOwner.op_id, ...stepKey(reference.step) } : mappedClaim;
    const disproven = candidates.filter(disputed =>
      (corrected.version !== lastVerifiedVersion || previouslySettled(disputed) || reference?.result.kind === 'absent') &&
      (!disputed.ownershipConflict?.referenceClaim || isDeepStrictEqual(disputed.ownershipConflict.referenceClaim, claim)));
    if (disproven.length) return { referenceOwner, reference, disproven, sameOperation };
  }));
  const proven = proofs.filter(proof => proof !== undefined);
  if (!proven.length) return false;

  // Identity proof can reopen a fully delivered operation for its final
  // comparison. Before releasing outstanding work, also verify the economics
  // of the mapped records at their current stage, including on settled replays.
  const verifyOwner = async (owner: AccountingSyncOperation, proof: NonNullable<Awaited<ReturnType<typeof readOwnershipProof>>>) => {
    if (!proof.outstanding.length || !proof.records.length) return { valid: true };
    const { binding } = proof.request;
    const evidence = await verify(scope.knex, owner, provider, binding, proof.work, proof.records, proof.outstanding);
    const record = proof.result.kind === 'found' ? proof.result.record : undefined;
    const valid = Boolean(evidence && !evidence.differences.length &&
      (!proof.saved || (record && evidence.observed.records.some(observed =>
        observed.reference === record.reference && observed.step === record.step &&
        sameRemote(observed, record) && observed.version === record.version))));
    return { valid, evidence };
  };
  const mappedStage = await verifyOwner(mappedOwner, mapped);
  const referenceStages = await Promise.all(proven.map(({ referenceOwner, reference, sameOperation }) =>
    reference && !sameOperation ? verifyOwner(referenceOwner, reference) : { valid: true, evidence: undefined }));
  const stageUnchanged = async (
    trx: Knex.Transaction, owner: AccountingSyncOperation, proof: NonNullable<Awaited<ReturnType<typeof readOwnershipProof>>>,
    evidence?: Verification,
  ) => !evidence || isDeepStrictEqual(evidence.expected,
    await readStageEconomics(trx, owner, proof.work, proof.outstanding));

  return scope.knex.transaction(async trx => {
    await lockInboundRecord(trx, scope, issue);
    // A new attested reference can arrive during the provider reads, even on
    // a row that was absent from the original set of owners.
    const matching = await tenantDb(trx, scope.tenantId).table<ReconciliationRow & { op_id: string }>(RECONCILIATIONS)
      .whereRaw('pending_inbound @> ?::jsonb', [JSON.stringify([{
        id: issue.id, type: issue.type, destination: {
          tenantId: scope.tenantId, adapterType: scope.adapterType, organisationId: issue.destination!.organisationId,
        },
      }])]);
    const currentDisputes = matching.flatMap(row => row.pending_inbound.filter(pending =>
      pending.ownershipConflict?.referenceOperationId === row.op_id && pending.id === issue.id && pending.type === issue.type &&
      pending.destination?.tenantId === scope.tenantId && pending.destination.adapterType === scope.adapterType &&
      pending.destination.organisationId === issue.destination!.organisationId));
    const disputes = groups.flatMap(group => group.issues);
    if (disputes.length !== currentDisputes.length ||
      currentDisputes.some(pending => !disputes.some(disputed => isDeepStrictEqual(pending, disputed)))) return false;

    const current = new Map<string, ReconciliationRow>();
    for (const owner of owners) {
      const row = await lockedRow(trx, owner);
      if (row.leased || row.revision !== snapshots.get(owner.op_id)?.revision) return false;
      current.set(owner.op_id, row);
    }
    if (!await mapped.unchanged(trx, true) || !await stageUnchanged(trx, mappedOwner, mapped, mappedStage.evidence)) return false;
    const reportStageMismatch = async (owner: AccountingSyncOperation, evidence: Verification | undefined) => {
      if (!evidence?.differences.length) return;
      const row = current.get(owner.op_id)!;
      const conflict = row.pending_inbound.find(pending => pending.ownershipConflict);
      await context(trx, owner).journal('verification', evidence);
      await publish(trx, owner, row, 'review', 'accounting_economics_mismatch', evidence, row.manual_resolution,
        { remote: conflict, ownershipConflict: conflict?.ownershipConflict });
    };
    if (!mappedStage.valid) {
      await reportStageMismatch(mappedOwner, mappedStage.evidence);
      return false;
    }
    let remaining = disputes.length;
    for (const [index, group] of proven.entries()) {
      const { referenceOwner, reference, sameOperation, disproven } = group;
      const stage = referenceStages[index];
      if (reference && (!await reference.unchanged(trx, true) ||
        !await stageUnchanged(trx, referenceOwner, reference, stage.evidence))) continue;
      if (!stage.valid) {
        await reportStageMismatch(referenceOwner, stage.evidence);
        continue;
      }
      const proof = { mapped: mapped.result, ...(reference ? { reference: reference.result } : { sameOwner: true }) };
      remaining -= disproven.length;
      for (const owner of sameOperation ? [mappedOwner] : [mappedOwner, referenceOwner]) {
        const row = current.get(owner.op_id)!;
        const inbound = row.pending_inbound.filter(pending =>
          disproven.some(disputed => isDeepStrictEqual(pending, disputed)) ||
          (remaining === 0 && owner === mappedOwner && isCorrection(pending)));
        await context(trx, owner).journal('inbound_ownership_verified', { inbound, ...proof });
        // Keep the correction pending while any reference claim is unresolved.
        // With outstanding writes, hand it to the economic pre-write check.
        row.pending_inbound = row.pending_inbound.filter(pending => !inbound.includes(pending) ||
          (isCorrection(pending) && mapped.outstanding.length > 0));
      }
      for (const disputed of disproven) {
        await resolveStandaloneObservation(trx, { ...scope, targetRealm: disputed.destination!.targetRealm }, disputed, proof);
      }
    }
    if (remaining === disputes.length) return false;
    const allResolved = remaining === 0;
    if (allResolved) await updateEchoVersions(trx, [corrected]);
    for (const owner of owners) {
      const row = current.get(owner.op_id)!;
      if (isDeepStrictEqual(row.pending_inbound, snapshots.get(owner.op_id)?.pending_inbound)) continue;
      const ctx = context(trx, owner);
      await ctx.row().update({ pending_inbound: JSON.stringify(row.pending_inbound), revision: randomUUID() });
      const conflict = row.pending_inbound.find(pending => pending.ownershipConflict);
      if (conflict) await publish(trx, owner, row, 'review', 'inbound_adjustment_identity_conflict', null,
        row.manual_resolution, {
          remote: conflict, ownershipConflict: conflict.ownershipConflict, ownerAction: 'resolve_provider_identity_conflict',
        });
    }
    return allResolved;
  });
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
  const ownershipHolds = provider && await revalidateOwnershipConflicts(scope, operations, reader, provider);
  for (const operation of operations) {
    if (ownershipHolds?.has(operation.op_id)) continue;
    // Re-read the plan after every completed step. A previous plan cannot
    // release a note refund or allocation against a newly changed destination.
    const token = await claim(scope.knex, operation);
    if (!token) continue;
    let result = await processOperation(scope, operation, token, reader, provider);
    for (let delivered = 1; delivered < 32 && result?.outcome.reason === 'awaiting_step_verification'; delivered++) {
      result = await processOperation(scope, operation, token, reader, provider);
    }
    if (result) {
      const { outcome, final } = result;
      await owned(scope.knex, operation, token, async (trx, row) => {
        const { evidence } = outcome;
        const ctx = context(trx, operation);
        if (final) {
          if (!await final.recheck(trx)) {
            await publish(trx, operation, row, 'review', 'accounting_scope_or_economics_changed');
            return;
          }
          if (!await ctx.row().whereRaw('lease_until > clock_timestamp()').first('op_id')) return;
          if (!isDeepStrictEqual(row.evidence, final.proof.evidence)) await ctx.journal('verification', final.proof.evidence);
          const pending = await clearVerifiedObservations(trx, operation, row, final.proof);
          if (pending.length && (final.proof.unconfirmedIdentity.length || !final.proof.evidence.differences.length)) {
            await publish(trx, operation, row, 'review', 'provider_observation_not_confirmed', evidence,
              row.manual_resolution, { pendingInbound: pending });
            return;
          }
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
            outcome.ownershipIssue ? { remote: outcome.ownershipIssue, ownershipConflict: outcome.ownershipIssue.ownershipConflict,
              ownerAction: 'resolve_provider_identity_conflict' } :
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
  const evidence = await verify(scope.knex, operation, provider, binding, work, records, [], reference);
  if (!evidence || evidence.differences.some(diff => diff.observed === null || diff.field === 'currency')) return false;
  if (!isDeepStrictEqual(work, await workFor(scope, operation, reader, provider.cashNoteRefund))) return false;
  if (!await params.admission()) return false;
  return scope.knex.transaction(async trx => {
    const row = await lockedRow(trx, operation);
    if (row.leased || !['review', 'blocked'].includes(row.state) || row.revision !== revision || !await authorize(trx) ||
      !row.pending_inbound.every(issue => observationMatches(issue, evidence.observed.records)) ||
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
