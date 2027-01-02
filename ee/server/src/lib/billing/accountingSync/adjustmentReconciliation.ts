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
  adjustmentStepMappings, destinationRealms, ownershipDispute, planDelivery, referenceStep, usableAdjustmentMapping,
  type AdjustmentOwnershipDispute, type ConnectionReader, type DeliveryWork,
  type InboundAdjustmentReview, type InboundWriteLookup,
} from './adjustmentDelivery';
import { compareEconomics, readDeliveryEconomics, readExpectedEconomics } from './adjustmentEconomics';
import {
  hasPendingDeletion, inboundClaims, recordIdentity, reopenUnsettledObservations, standaloneClaims, standaloneObservations,
  type Destination, type InboundIssue, type StandaloneObservation,
} from './adjustmentInboundEvidence';
import { absentWriteHold, isKnownAccountingRecord } from './adjustmentResendGuard';

type ReconciliationState = 'queued' | 'blocked' | 'syncing' | 'synced' | 'review' | 'manually_reconciled';
type Expected = NonNullable<Awaited<ReturnType<typeof readExpectedEconomics>>>;
type Verification = {
  expected: Expected;
  observed: AdjustmentAccountingObservation;
  differences: ReturnType<typeof compareEconomics>;
};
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
    conn, db, key: { tenant, op_id },
    row: () => db.table(RECONCILIATIONS).where({ op_id }),
    steps: () => db.table(STEPS).where({ op_id }),
    journal: (kind: string, evidence: object) =>
      db.table(JOURNAL).insert({ tenant, op_id, kind, evidence, created_at: conn.raw('clock_timestamp()') }),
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

function disputedReference(issue: InboundIssue) {
  return issue.ownershipConflict?.referenceClaim?.reference ?? issue.reference;
}

function mappingClaimEffect(issue: InboundIssue) {
  const dispute = issue.ownershipConflict;
  return dispute?.source === 'external_mapping' ? dispute.referenceClaim?.effectId : undefined;
}

function matchesDisputedStep(
  issue: InboundIssue, step: Pick<AdjustmentSyncWork, 'step' | 'reference' | 'effectId'>,
) {
  const dispute = issue.ownershipConflict;
  const claim = dispute?.referenceClaim;
  if (claim && (claim.operationId !== dispute?.referenceOperationId || claim.step !== step.step)) return false;
  const effectId = mappingClaimEffect(issue);
  return effectId ? step.effectId === effectId : step.reference === disputedReference(issue);
}

function sameProviderChange(a: InboundIssue, b: InboundIssue, ownerReference?: string) {
  return a.id === b.id && a.type === b.type && a.version === b.version && a.deleted === b.deleted &&
    isDeepStrictEqual(a.destination, b.destination) && (a.reference === b.reference ||
      (a.deleted && Boolean(a.version && ownerReference) &&
        (a.reference === undefined || a.reference === ownerReference) &&
        (b.reference === undefined || b.reference === ownerReference)));
}

async function originalDeletion(ctx: ReturnType<typeof context>, remote: InboundIssue): Promise<InboundIssue | undefined> {
  // A versionless deletion cannot be distinguished from a new observation.
  if (!remote.deleted || !remote.version || remote.identityConflict) return;
  const saved = remote.destination && await remoteSteps(ctx.conn, recordIdentity(remote.id, remote.type, remote.destination))
    .where({ op_id: ctx.key.op_id }).first('reference');
  const identity = { id: remote.id, type: remote.type, version: remote.version, deleted: true, destination: remote.destination };
  const history = await ctx.db.table(JOURNAL).where({ op_id: ctx.key.op_id })
    .whereIn('kind', ['inbound_identity_verified', 'inbound_ownership_verified', 'manual_resolution'])
    .whereRaw("evidence->'inbound' @> ?::jsonb", [JSON.stringify([identity])])
    .orderBy(['created_at', 'event_id']).select('evidence');
  for (const { evidence } of history) {
    const original = (evidence.inbound as InboundIssue[]).find(issue =>
      sameProviderChange(issue, remote, saved?.reference) &&
      (!issue.identityConflict || (evidence.sameOwner === true && saved?.reference === issue.reference &&
        issue.ownershipConflict?.referenceOperationId === ctx.key.op_id)));
    if (original) return { ...remote, previouslyVerifiedVersion: original.previouslyVerifiedVersion };
  }
}

async function deletionBaseline(ctx: ReturnType<typeof context>, observation: InboundIssue) {
  const original = await originalDeletion(ctx, observation);
  const issue = original ?? observation;
  if (!issue.deleted || !issue.previouslyVerifiedVersion || issue.reference !== undefined ||
    issue.identityConflict || !issue.destination) return original;
  // Older workers could use a live lookup as the historical token on an
  // unreferenced deletion. Only disregard it when the journal establishes
  // that the original review preceded the first durable step for this record.
  const observed = { id: issue.id, type: issue.type, version: issue.version, deleted: true, destination: issue.destination };
  const firstReview = await ctx.db.table(JOURNAL).where({ op_id: ctx.key.op_id, kind: 'inbound_review' })
    .whereRaw("evidence->'remote' @> ?::jsonb", [JSON.stringify(observed)])
    .orderBy(['created_at', 'event_id']).first('created_at');
  if (!firstReview) return original;
  const { targetRealm: _realm, ...destination } = issue.destination;
  const identity = { binding: { ...destination, operationId: ctx.key.op_id }, remoteId: issue.id, entityType: issue.type };
  const firstStep = await ctx.db.table(JOURNAL).where({ op_id: ctx.key.op_id, kind: 'remote_record_verified' })
    .whereRaw('evidence @> ?::jsonb', [JSON.stringify(identity)])
    .orderBy(['created_at', 'event_id']).first('created_at');
  if (firstStep && firstStep.created_at > firstReview.created_at) return { ...issue, previouslyVerifiedVersion: null };
  return original;
}

// A Xero connection and its historical realm alias share the organisation's
// provider identities. Serialize only local ownership changes, before row locks.
async function lockDestination(trx: Knex.Transaction, destination: Destination) {
  const key = JSON.stringify([destination.tenantId, destination.adapterType, destination.organisationId]);
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`algapay_ownership:${key}`]);
}

function destinationOf({ tenantId, adapterType, targetRealm, organisationId }: Destination): Destination {
  return { tenantId, adapterType, targetRealm, organisationId };
}

function remoteSteps(conn: Knex, identity: ReturnType<typeof recordIdentity>) {
  const { destination, type, id } = identity;
  return tenantDb(conn, destination.tenantId).table(STEPS).where({
    adapter_type: destination.adapterType, organisation_id: destination.organisationId, entity_type: type, remote_id: id,
  });
}

function recoveredConflict(mapped: AdjustmentAccountingRemoteRecord, referenceOwner: AccountingSyncOperation, issue: InboundIssue) {
  if (issue.identityConflict || !issue.reference || issue.reference === mapped.reference) return;
  const binding = bindingFor(referenceOwner);
  if (!binding || !issue.destination || !isDeepStrictEqual(destinationOf(binding), issue.destination)) return;
  const referenceClaim = { operationId: referenceOwner.op_id, reference: issue.reference,
    step: referenceStep(issue.reference, issue.reference.split(':')[0] !== binding.sourceEffectId) };
  return {
    ...issue, identityConflict: true,
    ownershipConflict: ownershipDispute([{ operationId: mapped.binding.operationId, ...stepKey(mapped) }], referenceClaim),
  };
}

async function quarantineRecoveredClaims(
  trx: Knex.Transaction, mappedOwner: AccountingSyncOperation, records: AdjustmentAccountingRemoteRecord[],
  token?: string,
  recheck?: (row: ReconciliationRow) => Promise<boolean>,
  recoveringStep = false,
): Promise<'held' | 'clear' | 'stale' | 'rejected'> {
  const conflicts = new Map<string, InboundIssue[]>();
  const owners = new Map([[mappedOwner.op_id, mappedOwner]]);
  const standaloneInbound: InboundIssue[] = [];
  for (const mapped of records) {
    const identity = recordIdentity(mapped.remoteId, mapped.entityType, mapped.binding);
    for (const { remote, reason } of await standaloneClaims(trx, identity)) {
      // A deletion is evidence about the record even if the poll's
      // attestation was unbound. Unrelated reference claims keep their own
      // task and are never attributed to the recovered owner.
      if (!remote.deleted && !inboundIdentityMatches(remote, mapped)) continue;
      const unbound = remote.deleted && reason === 'inbound_adjustment_reference_unmatched' &&
        !remote.identityConflict && !remote.ownershipConflict && remote.reference !== mapped.reference;
      standaloneInbound.push(unbound ? { ...remote, standaloneUnboundDeletion: true } : remote);
    }
    const claims = (await inboundClaims(trx, identity)).filter(({ operationId, issue }) =>
      (issue.ownershipConflict?.source !== 'external_mapping' && issue.ownershipConflict?.referenceOperationId === operationId) ||
      (!issue.identityConflict && issue.reference && !inboundIdentityMatches(issue, mapped)));
    const ids = [...new Set(claims.map(({ operationId }) => operationId))];
    if (!ids.length) continue;
    const referenceOwners = await context(trx, mappedOwner).db.table<AccountingSyncOperation>('accounting_sync_operations')
      .whereIn('op_id', ids).whereIn('operation', [...ALGAPAY_ACCOUNTING_OPERATIONS]);
    for (const owner of referenceOwners) {
      owners.set(owner.op_id, owner);
      for (const { issue } of claims.filter(claim => claim.operationId === owner.op_id)) {
        // Existing disputes can have only a reference owner in the journal,
        // for example when the ledger mapping was orphaned during a poll.
        const dispute = issue.ownershipConflict ? issue : recoveredConflict(mapped, owner, issue);
        if (!dispute) continue;
        for (const id of new Set([mappedOwner.op_id, owner.op_id])) {
          const pending = conflicts.get(id) ?? [];
          pending.push(dispute);
          conflicts.set(id, pending);
        }
      }
    }
  }
  const affected = [...new Set([mappedOwner.op_id, ...conflicts.keys()])].sort();
  const rows = new Map<string, ReconciliationRow>();
  for (const id of affected) rows.set(id, await lockedRow(trx, owners.get(id)!));
  const mappedRow = rows.get(mappedOwner.op_id)!;
  if (token && (!mappedRow.leased || mappedRow.lease_token !== token || mappedRow.revision !== token)) return 'stale';
  if (recheck && !await recheck(mappedRow)) return 'rejected';
  for (const [id, disputes] of conflicts) {
    const row = rows.get(id)!;
    const owner = owners.get(id)!;
    const pending = row.pending_inbound.map(issue =>
      disputes.find(dispute => !issue.identityConflict && sameProviderChange(issue, dispute)) ?? issue);
    for (const dispute of disputes) {
      if (!pending.some(issue => isDeepStrictEqual(issue, dispute))) pending.push(dispute);
    }
    if (isDeepStrictEqual(pending, row.pending_inbound)) continue;
    const ctx = context(trx, owner);
    await ctx.row().update({ pending_inbound: JSON.stringify(pending) });
    await ctx.journal('inbound_ownership_disputed', { inbound: disputes });
    const remote = disputes[0];
    await publish(trx, owner, row, 'review', 'inbound_adjustment_identity_conflict', null, row.manual_resolution, {
      remote, ownershipConflict: remote.ownershipConflict, ownerAction: 'resolve_provider_identity_conflict',
    });
  }
  const discovered = standaloneInbound.filter((issue, index) =>
    ![...mappedRow.pending_inbound, ...standaloneInbound.slice(0, index)].some(pending => sameProviderChange(pending, issue)));
  if (discovered.length) {
    const ctx = context(trx, mappedOwner);
    const current = await ctx.row().first();
    const pending = [...current.pending_inbound, ...discovered];
    await ctx.row().update({ pending_inbound: JSON.stringify(pending) });
    await ctx.journal('inbound_standalone_discovered', { inbound: discovered });
    // During step recovery the next pass will see the observations. Any
    // proof already prepared for a dependent write or closure is stale.
    if (!recoveringStep && !conflicts.has(mappedOwner.op_id)) {
      await publish(trx, mappedOwner, current, 'review', 'provider_observation_not_confirmed', null,
        current.manual_resolution, { pendingInbound: pending });
    }
  }
  return conflicts.size || (discovered.length && !recoveringStep) ? 'held' : 'clear';
}

async function inboundTaskKey(
  trx: Knex.Transaction, scope: Pick<Destination, 'tenantId' | 'adapterType' | 'targetRealm'>, issue: InboundIssue,
) {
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
  await reopenUnsettledObservations(trx, scope, key);
  const observation = { remote, reason };
  // The resend guard needs to know whether a deletion predates a write.
  const { rows: [{ observed_at: observedAt }] } = await trx.raw<{ rows: { observed_at: Date }[] }>(
    'SELECT clock_timestamp() AS observed_at',
  );
  await new WorkflowTaskSyncExceptionService(trx, scope.tenantId).createOrUpdate({
    type: EXCEPTION, entityType: INBOUND_ENTITY, entityId: key,
    title: 'Unmatched AlgaPay accounting observation requires review',
    context: {
      realm: scope.targetRealm, adapter_type: scope.adapterType, reason, ownerAction: 'verify_provider_effect',
      remote, adjustmentReference: remote.reference ?? null, observedOrganisation: remote.destination?.organisationId ?? null,
      unresolved_observations: [observation],
      ...(remote.deleted ? { first_deletion_observed_at: observedAt.toISOString() } : {}),
    },
  }, (previous, incoming) => ({
    ...previous,
    ...incoming,
    ...(previous.first_deletion_observed_at ? { first_deletion_observed_at: previous.first_deletion_observed_at } : {}),
    unresolved_observations: [
      ...standaloneObservations(previous).filter(item => !sameProviderChange(item.remote, remote)),
      observation,
    ],
  }));
}

async function resolveStandaloneObservation(
  trx: Knex.Transaction, issue: InboundIssue, evidence: object,
  canResolve: (observation: StandaloneObservation) => boolean,
) {
  const { destination } = issue;
  if (!destination) return;
  // A repair can run through a different realm alias from the poll.
  const key = await inboundTaskKey(trx, destination, issue);
  await reopenUnsettledObservations(trx, destination, key);
  await new WorkflowTaskSyncExceptionService(trx, destination.tenantId).resolve(EXCEPTION, INBOUND_ENTITY, key, current => {
    const observations = standaloneObservations(current);
    const resolved = observations.filter(observation => sameProviderChange(observation.remote, issue) && canResolve(observation));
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
  const { operation, organisation, previouslyVerifiedVersion, reason, conflicts } = review;
  await scope.knex.transaction(async trx => {
    const destination = organisation ? { tenantId: scope.tenantId, adapterType: scope.adapterType,
      targetRealm: scope.targetRealm, organisationId: organisation } : undefined;
    if (destination) await lockDestination(trx, destination);
    const remote: InboundIssue = {
      id: change.externalId, type: change.entityType, version: change.syncToken ?? null,
      previouslyVerifiedVersion: previouslyVerifiedVersion ?? null, deleted: change.deleted,
      reference: change.adjustmentReference, destination,
      identityConflict: Boolean(review.ambiguous || reason === 'inbound_adjustment_destination_conflict'),
    };
    const identity = destination && recordIdentity(remote.id, remote.type, destination);
    const savedRow = identity && await remoteSteps(trx, identity).first('remote_record');
    const saved = savedRow?.remote_record as AdjustmentAccountingRemoteRecord | undefined;
    const savedOwner = saved && (change.deleted || conflicts || reason === 'inbound_adjustment_reference_unmatched') &&
      await tenantDb(trx, scope.tenantId).table<AccountingSyncOperation>('accounting_sync_operations')
        .where({ op_id: saved.binding.operationId, adapter_type: scope.adapterType, target_organisation_id: organisation })
        .whereIn('operation', [...ALGAPAY_ACCOUNTING_OPERATIONS]).first();
    const verifiedOwner = savedOwner && isDeepStrictEqual(bindingFor(savedOwner), saved?.binding) ? savedOwner : undefined;
    if ((remote.deleted || conflicts) && saved && verifiedOwner) {
      remote.previouslyVerifiedVersion = await lastVerifiedRecordVersion(trx, verifiedOwner, saved) ?? remote.previouslyVerifiedVersion;
    }
    const recovered = saved && operation && reason === 'inbound_adjustment_reference_unmatched'
      ? recoveredConflict(saved, operation, remote) : undefined;
    const recoveredOwner = recovered && verifiedOwner;

    const operations = new Map<string, { owner: AccountingSyncOperation; observations: InboundIssue[] }>();
    const add = (owner: AccountingSyncOperation, observation: InboundIssue) => {
      const entry = operations.get(owner.op_id) ?? { owner, observations: [] };
      entry.observations.push(observation);
      operations.set(owner.op_id, entry);
    };
    if (conflicts) {
      for (const conflict of conflicts) {
        const { mappedClaims, referenceClaim, source, evidence } = conflict;
        // A write can acquire its durable identity between discovery and
        // quarantine. Include that owner under the same destination lock.
        const owners = [...conflict.mapped, conflict.reference];
        if (verifiedOwner) owners.push(verifiedOwner);
        const observation = { ...remote, identityConflict: true,
          ownershipConflict: ownershipDispute(mappedClaims, referenceClaim, source, evidence) };
        for (const owner of new Map(owners.map(owner => [owner.op_id, owner])).values()) {
          add(owner, observation);
        }
      }
    } else if (operation) {
      add(operation, recoveredOwner && recovered ? recovered : remote);
      if (recoveredOwner && recovered && recoveredOwner.op_id !== operation.op_id) add(recoveredOwner, recovered);
    }
    let standalone = remote;
    for (const { owner, observations } of [...operations.values()].sort((a, b) => a.owner.op_id.localeCompare(b.owner.op_id))) {
      const row = await lockedRow(trx, owner);
      const ctx = context(trx, owner);
      const ownerReference = saved?.binding.operationId === owner.op_id ? saved.reference : undefined;
      let pending = row.pending_inbound;
      let observation = remote;
      for (const incoming of observations) {
        const isEquivalent = (issue: InboundIssue) =>
          sameProviderChange(issue, incoming, ownerReference) && issue.identityConflict === incoming.identityConflict &&
          isDeepStrictEqual(issue.ownershipConflict, incoming.ownershipConflict);
        const sameOwnerOrphan = incoming.ownershipConflict?.referenceOperationId === owner.op_id &&
          incoming.ownershipConflict.mappedOperationIds.length === 0 &&
          ownerReference !== undefined && incoming.reference === ownerReference;
        const original = await originalDeletion(ctx, sameOwnerOrphan ? { ...incoming, identityConflict: false } : incoming) ??
          (incoming.deleted && incoming.version ? pending.find(isEquivalent) : undefined);
        observation = original ? { ...incoming, previouslyVerifiedVersion: original.previouslyVerifiedVersion } : incoming;
        pending = [...pending.filter(issue => !isEquivalent(issue)), observation];
        await ctx.journal('inbound_review', { remote: observation, adjustmentReference: change.adjustmentReference ?? null,
          observedOrganisation: organisation ?? null, ownershipConflict: observation.ownershipConflict, reason });
        if (saved?.binding.operationId === owner.op_id) {
          standalone = { ...remote, previouslyVerifiedVersion: observation.previouslyVerifiedVersion };
        }
      }
      const ownerDetail = { remote: observation, adjustmentReference: change.adjustmentReference ?? null,
        observedOrganisation: organisation ?? null };
      await ctx.row().update({ pending_inbound: JSON.stringify(pending) });
      const conflict = observation.ownershipConflict ? observation : pending.find(issue => issue.ownershipConflict);
      await publish(trx, owner, row, 'review', conflict ? 'inbound_adjustment_identity_conflict' : reason, null,
        row.manual_resolution, conflict ? {
          ...ownerDetail, remote: conflict, ownershipConflict: conflict.ownershipConflict,
          ownerAction: 'resolve_provider_identity_conflict',
        } : ownerDetail);
    }
    if (review.standaloneReason) {
      await fileStandaloneObservation(trx, scope, { ...standalone, identityConflict: false }, review.standaloneReason);
    } else if (!operations.size) {
      await fileStandaloneObservation(trx, scope, remote, reason);
    }
  });
}

function inboundIdentityMatches(issue: InboundIssue, record: AdjustmentAccountingRemoteRecord) {
  return !issue.identityConflict && record.remoteId === issue.id && record.entityType === issue.type &&
    (issue.reference === undefined || issue.reference === record.reference || (issue.deleted && issue.standaloneUnboundDeletion)) &&
    issue.destination?.tenantId === record.binding.tenantId && issue.destination?.adapterType === record.binding.adapterType &&
    issue.destination?.organisationId === record.binding.organisationId;
}

function liveAfterDeletion(issue: InboundIssue, record: AdjustmentAccountingRemoteRecord) {
  // Tokens are opaque. Require proof of a distinct live revision.
  return !issue.deleted || (Boolean(issue.version || issue.previouslyVerifiedVersion) &&
    record.version !== issue.previouslyVerifiedVersion && record.version !== issue.version);
}

function observationMatches(issue: InboundIssue, records: AdjustmentAccountingRemoteRecord[]) {
  const matches = records.filter(record => inboundIdentityMatches(issue, record));
  return matches.length === 1 && liveAfterDeletion(issue, matches[0]);
}

type ObservationProof = {
  evidence: Verification;
  proven: InboundIssue[];
  unresolved: InboundIssue[];
  unconfirmedIdentity: InboundIssue[];
};

function classifyObservations(
  pending: InboundIssue[], evidence: Verification, original: (InboundIssue | undefined)[], manual = false,
): ObservationProof {
  const unconfirmedIdentity = pending.filter((issue, index) =>
    !observationMatches(original[index] ?? issue, evidence.observed.records));
  const proven = evidence.differences.length && !manual ? [] : pending.filter(issue =>
    (!evidence.differences.length || !issue.deleted) && !unconfirmedIdentity.includes(issue) && !unconfirmedIdentity.some(other =>
      other.deleted && other.id === issue.id && other.type === issue.type && isDeepStrictEqual(issue.destination, other.destination)));
  return { evidence, proven, unresolved: pending.filter(issue => !proven.includes(issue)), unconfirmedIdentity };
}

type ObservationSettlement = {
  proven: InboundIssue[];
  kind: 'inbound_identity_verified' | 'inbound_ownership_verified' | 'manual_resolution';
  evidence: object;
  canResolveStandalone: (observation: StandaloneObservation, issue: InboundIssue) => boolean;
};

async function settleObservations(
  trx: Knex.Transaction, op: AccountingSyncOperation, row: ReconciliationRow, proof: ObservationSettlement,
) {
  const confirmed = row.pending_inbound.filter(issue => proof.proven.some(candidate => isDeepStrictEqual(candidate, issue)));
  const pending = row.pending_inbound.filter(issue => !confirmed.includes(issue));
  const ctx = context(trx, op);
  if (confirmed.length || proof.kind === 'manual_resolution') {
    await ctx.journal(proof.kind, { ...proof.evidence, inbound: confirmed });
  }
  if (!confirmed.length) return pending;
  for (const issue of confirmed) {
    if (pending.some(other => sameProviderChange(other, issue))) continue;
    await resolveStandaloneObservation(trx, issue, proof.evidence, observation => proof.canResolveStandalone(observation, issue));
  }
  await ctx.row().update({ pending_inbound: JSON.stringify(pending) });
  return pending;
}

function verifiedStandalone(evidence: Verification, observation: StandaloneObservation, issue: InboundIssue) {
  if (observation.remote.ownershipConflict) return false;
  if (issue.standaloneUnboundDeletion) {
    return observation.reason === 'inbound_adjustment_reference_unmatched' &&
      observationMatches({ ...observation.remote, standaloneUnboundDeletion: true }, evidence.observed.records);
  }
  return observationMatches(observation.remote, evidence.observed.records);
}

async function clearVerifiedObservations(
  trx: Knex.Transaction, op: AccountingSyncOperation, row: ReconciliationRow, proof: ObservationProof,
) {
  const { evidence, proven } = proof;
  if (!proven.length) return row.pending_inbound;
  await updateEchoVersions(trx, evidence.observed.records.filter(record =>
    proven.some(issue => inboundIdentityMatches(issue, record))));
  return settleObservations(trx, op, row, {
    proven, kind: 'inbound_identity_verified',
    evidence: { ...evidence, records: evidence.observed.records, economics: evidence.observed.economics,
      remainingCreditMinor: evidence.observed.economics.remainingCreditMinor },
    canResolveStandalone: (observation, issue) => verifiedStandalone(evidence, observation, issue),
  });
}

async function claim(knex: Knex, op: AccountingSyncOperation, recoveryOnly = false) {
  return knex.transaction(async trx => {
    const row = await lockedRow(trx, op);
    if (row.leased || row.pending_inbound.some(issue => issue.ownershipConflict) !== recoveryOnly) return;
    const token = randomUUID();
    // Read the database clock after acquiring the row lock. Citus requires
    // the distributed update to use the resulting value as a parameter.
    const { rows: [{ expires_at: expiresAt }] } = await trx.raw<{ rows: { expires_at: Date }[] }>(
      "SELECT clock_timestamp() + interval '2 minutes' AS expires_at",
    );
    await context(trx, op).row().update({
      state: recoveryOnly ? 'review' : 'syncing', revision: token, lease_token: token,
      lease_until: expiresAt,
    });
    return token;
  });
}

async function owned<T>(
  knex: Knex, op: AccountingSyncOperation, token: string,
  run: (trx: Knex.Transaction, row: ReconciliationRow) => Promise<T>,
  recordsToCheck: AdjustmentAccountingRemoteRecord[] = [],
): Promise<T | undefined> {
  return knex.transaction(async trx => {
    const binding = bindingFor(op);
    if (binding && recordsToCheck.length) {
      await lockDestination(trx, binding);
      if (await quarantineRecoveredClaims(trx, op, recordsToCheck, token) !== 'clear') return;
    }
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
  return identityMatches(record, request) && ['Invoice', 'Payment', 'CreditMemo', 'RefundReceipt', 'JournalEntry'].includes(record.entityType) &&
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

function stepMappings(conn: Knex, request: AdjustmentAccountingStepRequest) {
  return tenantDb(conn, request.binding.tenantId).table<ExternalEntityMappingRow>('tenant_external_entity_mappings')
    .where({ alga_entity_type: adjustmentStepMappings[request.step], alga_entity_id: request.effectId });
}

async function persistRecord(
  trx: Knex.Transaction, op: AccountingSyncOperation, request: AdjustmentAccountingStepRequest,
  record: AdjustmentAccountingRemoteRecord, recoveryLookupStartedAt?: Date,
) {
  const ctx = context(trx, op);
  const mapType = adjustmentStepMappings[record.step];
  const mappings = await stepMappings(trx, request).forUpdate();
  if (mappings.length > 1 || mappings.some(mapping => !usableAdjustmentMapping(mapping, record))) return false;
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
  await ctx.journal('remote_record_verified', { ...record, recoveryLookupStartedAt });
  return true;
}

async function updateEchoVersions(trx: Knex.Transaction, records: AdjustmentAccountingRemoteRecord[]) {
  for (const record of records) {
    const query = stepMappings(trx, { ...record, source: {}, prerequisiteIds: {} });
    const mapping = await query.clone().forUpdate().first();
    if (!mapping || !usableAdjustmentMapping(mapping, record)) throw new Error('Accounting step mapping changed during verification');
    if (mapping.metadata?.syncToken !== record.version) {
      await query.where({ id: mapping.id }).update({
        metadata: { ...mapping.metadata, syncToken: record.version, adjustmentReference: record.reference },
        updated_at: trx.fn.now(),
      });
      await tenantDb(trx, record.binding.tenantId).table(JOURNAL).insert({
        tenant: record.binding.tenantId, op_id: record.binding.operationId,
        kind: 'live_revision_verified', evidence: record, created_at: trx.raw('clock_timestamp()'),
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
  outstandingDraws?: ReturnType<typeof outstandingPeerDraws>;
  creditApplication?: {
    reference: string;
    creditNoteId: string;
    invoiceId: string;
    amountMinor: number | null;
    expectedCurrency: string | null;
    observedCurrency?: string;
    expectedAvailableCreditMinor: number | null;
    observedAvailableCreditMinor?: number;
    expectedInvoiceOpenMinor?: number;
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
  provider: AdjustmentAccountingProvider, request: AdjustmentAccountingStepRequest,
  expectedCreditMinor: number | undefined, expectedInvoiceOpenMinor: number | undefined,
): Promise<{ evidence: AdjustmentAccountingCreditApplicationEvidence } | { review: Outcome }> {
  const { amountMinor, prerequisiteIds: { creditNote, invoice } } = request;
  const detail = {
    reference: request.reference, creditNoteId: creditNote, invoiceId: invoice,
    amountMinor: amountMinor ?? null, expectedAvailableCreditMinor: expectedCreditMinor ?? null, expectedInvoiceOpenMinor,
    expectedCurrency: typeof request.source.currency === 'string' ? request.source.currency : null,
  };
  const unavailable = {
    review: { state: 'review' as const, reason: 'credit_application_evidence_unavailable', creditApplication: detail },
  };
  if (!creditNote || !invoice || !detail.expectedCurrency || amountMinor === undefined || !Number.isSafeInteger(amountMinor) ||
    amountMinor <= 0 || expectedCreditMinor === undefined || expectedInvoiceOpenMinor === undefined) return unavailable;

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
    evidence.invoiceOpenMinor !== expectedInvoiceOpenMinor || evidence.invoiceOpenMinor < amountMinor) {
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

function writeIntents(knex: Knex, op: AccountingSyncOperation, step: Pick<AdjustmentSyncWork, 'step' | 'reference'>) {
  return context(knex, op).db.table(JOURNAL).where({ op_id: op.op_id, kind: 'write_started' })
    .whereRaw("evidence->>'step' = ? AND evidence->>'reference' = ?", [step.step, step.reference]);
}

function attemptMatches(attempt: AdjustmentAccountingStepRequest, request: AdjustmentAccountingStepRequest) {
  return identityMatches(attempt, request) && isDeepStrictEqual(attempt.prerequisiteIds, request.prerequisiteIds);
}

async function previousAttemptMatches(knex: Knex, op: AccountingSyncOperation, request: AdjustmentAccountingStepRequest) {
  const previous = await writeIntents(knex, op, request).select('evidence');
  return previous.every(({ evidence }) => attemptMatches(evidence, request));
}

async function readStepLookup(
  knex: Knex, op: AccountingSyncOperation, token: string, provider: AdjustmentAccountingProvider,
  request: AdjustmentAccountingStepRequest,
) {
  // Order claims against the start of the provider read. An observation
  // filed while the lookup is in flight is outside that read's proof.
  const { rows: [{ started_at: startedAt }] } = await knex.raw<{ rows: { started_at: Date }[] }>(
    'SELECT clock_timestamp() AS started_at',
  );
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
  return recorded ? { result, startedAt } : undefined;
}

async function persistVerifiedStep(
  knex: Knex, op: AccountingSyncOperation, token: string, request: AdjustmentAccountingStepRequest,
  record: AdjustmentAccountingRemoteRecord, prepareRecheck: PrepareRecheck, linkedCreditNoteId?: string,
  recoveryLookupStartedAt?: Date,
) {
  const recheck = await prepareRecheck();
  return knex.transaction(async trx => {
    await lockDestination(trx, request.binding);
    // Mapping and any newly discovered disputes commit together.
    let failure = 'accounting_mapping_conflict';
    const result = await quarantineRecoveredClaims(trx, op, [record], token, async () => {
      if (!await recheck(trx)) {
        failure = 'accounting_scope_changed_before_mapping';
        return false;
      }
      return matchesLinkedCreditNote(record, linkedCreditNoteId) && await persistRecord(trx, op, request, record, recoveryLookupStartedAt);
    }, true);
    if (result === 'stale') return;
    return result === 'rejected' ? failure : true;
  });
}

async function deliverStep(
  knex: Knex, op: AccountingSyncOperation, token: string, provider: AdjustmentAccountingProvider,
  request: AdjustmentAccountingStepRequest, prepareRecheck: PrepareRecheck,
  linkedCreditNoteId?: string, expectedCreditMinor?: number,
  verifyCompletedSteps?: (credit?: AdjustmentAccountingCreditApplicationEvidence) => Promise<ConfirmPreWriteEvidence | undefined>,
  completedRecords: AdjustmentAccountingRemoteRecord[] = [],
  readApplicationEconomics?: (conn: Knex) => Promise<Expected | undefined>,
  drawnInvoiceId?: string,
): Promise<Outcome | 'delivered' | undefined> {
  if (!await previousAttemptMatches(knex, op, request)) {
    return { state: 'review', reason: 'accounting_attempt_prerequisite_changed' };
  }
  const lookup = () => readStepLookup(knex, op, token, provider, request);
  const initialLookup = await lookup();
  if (!initialLookup) return;
  let result = initialLookup.result;
  if (result.kind === 'absent') {
    if (linkedCreditNoteId || await stepMappings(knex, request).first()) {
      return { state: 'review', reason: 'mapped_remote_record_missing' };
    }
    const hold = await absentWriteHold(knex, op.op_id, request);
    if (hold) return { state: 'review', reason: hold };
    if (!provider.supportsStep(request.step, request)) return { state: 'blocked', reason: 'unsupported_accounting_step' };
    let refusal: string | undefined;
    try {
      refusal = await provider.writeRefusal?.(request);
    } catch {
      refusal = 'accounting_prerequisite_unavailable';
    }
    if (refusal) return { state: 'blocked', reason: refusal };
    // Stable-reference lookup must come first. A completed application may
    // already have consumed this balance, so recover its mapping directly.
    let creditEvidence: AdjustmentAccountingCreditApplicationEvidence | undefined;
    const applicationEconomics = await readApplicationEconomics?.(knex);
    if (request.step === 'credit_application') {
      const check = await checkCreditApplication(provider, request, expectedCreditMinor,
        applicationEconomics?.economics.openReceivablesMinor[request.prerequisiteIds.invoice]);
      if ('review' in check) return check.review;
      creditEvidence = check.evidence;
    }
    const confirmEvidence = await verifyCompletedSteps?.(creditEvidence);
    const recheck = await prepareRecheck();
    const attemptId = randomUUID();
    // Commit intent before the provider call. Every recovery (including a legacy
    // operation with no intent) starts with the scoped lookup above.
    const started = await knex.transaction(async trx => {
      await lockDestination(trx, request.binding);
      if (await quarantineRecoveredClaims(trx, op, completedRecords, token) !== 'clear') return;
      const row = await lockedRow(trx, op);
      if (!row.leased || row.lease_token !== token || row.revision !== token) return;
      // A void of the drawing invoice locks this row. It either commits first,
      // and the recheck sees it, or waits and then sees this intent.
      if (drawnInvoiceId) {
        await tenantDb(trx, op.tenant).table('invoices')
          .where({ invoice_id: drawnInvoiceId }).forUpdate().first('invoice_id');
      }
      if (!await recheck(trx)) return 'accounting_scope_changed_before_write';
      if (await stepMappings(trx, request).forUpdate().first()) return 'mapped_remote_record_missing';
      // A poll can file a deletion while the lookup is in flight.
      const filed = await absentWriteHold(trx, op.op_id, request);
      if (filed) return filed;
      if (readApplicationEconomics && !isDeepStrictEqual(applicationEconomics, await readApplicationEconomics(trx))) {
        return 'credit_application_economics_changed';
      }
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
    const readBack = await lookup();
    if (!readBack) return;
    result = readBack.result;
  }
  if (result.kind !== 'found') return { state: 'review', reason: `accounting_lookup_${result.kind}` };
  const record = result.record;
  if (!recordMatches(record, request)) return { state: 'review', reason: 'provider_record_identity_conflict' };
  const saved = await persistVerifiedStep(knex, op, token, request, record, prepareRecheck, linkedCreditNoteId,
    initialLookup.result.kind === 'found' ? initialLookup.startedAt : undefined);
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
      mappings.length !== 1 || !usableAdjustmentMapping(mappings[0], record) ||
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
  const expected = await readDeliveryEconomics(conn, op, work, pendingCredit);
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
  work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[], outstanding: DeliveryWork[],
  purpose: 'delivery' | 'final' = 'delivery', manualReference?: string,
): Promise<Verification | undefined> {
  const expected = purpose === 'delivery' ? await readStageEconomics(knex, op, work, outstanding)
    : await readExpectedEconomics(knex, op, work);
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
  purpose: 'delivery' | 'final' = 'delivery',
) {
  const evidence = await verify(knex, op, provider, binding, work, records, outstanding, purpose);
  if (!evidence) return;
  const ctx = context(knex, op);
  // Also recognize replays already in review when a worker upgrades.
  const original = await Promise.all(pending.map(issue => deletionBaseline(ctx, issue)));
  return classifyObservations(pending, evidence, original);
}

/** The poll's lookup is the only sighting if the worker never saves the record. */
async function journalPolledRecord(
  knex: Knex, op: AccountingSyncOperation, record: AdjustmentAccountingRemoteRecord,
) {
  const ctx = context(knex, op);
  const sighting = { ...stepKey(record), outcome: 'found', record };
  if (!await ctx.db.table(JOURNAL).where({ op_id: op.op_id, kind: 'lookup' })
    .whereRaw('evidence @> ?::jsonb', [JSON.stringify(sighting)]).first('event_id')) {
    await ctx.journal('lookup', sighting);
  }
}

/**
 * An unreferenced, unmapped deletion can be the entry of a write that now
 * looks absent. Keep it against that operation; ordinary import still gets it.
 */
async function recordUnownedDeletions(
  knex: Knex, op: AccountingSyncOperation, destination: Destination, realms: string[],
  deletions: AccountingExternalChange[],
) {
  await knex.transaction(async trx => {
    await lockDestination(trx, destination);
    const ctx = context(trx, op);
    for (const change of deletions) {
      if (await isKnownAccountingRecord(trx, destination, change.entityType, change.externalId, realms)) continue;
      const remote: InboundIssue = {
        id: change.externalId, type: change.entityType, version: change.syncToken ?? null,
        previouslyVerifiedVersion: null, deleted: true, destination,
      };
      if (!await ctx.db.table(JOURNAL).where({ op_id: op.op_id, kind: 'unowned_deletion_observed' })
        .whereRaw('evidence @> ?::jsonb', [JSON.stringify(remote)]).first('event_id')) {
        await ctx.journal('unowned_deletion_observed', remote);
      }
    }
  });
}

async function workFor(scope: AdjustmentSyncScope, op: AccountingSyncOperation, reader: ConnectionReader, refund: boolean) {
  return (await planDelivery(scope, reader, false, refund, op.op_id)).work;
}

/**
 * Snapshot outstanding intents before reading mappings and saved steps.
 * If a worker commits during classification, either its intent or its
 * completed record is visible to the poll.
 */
export async function prepareInboundWriteLookup(
  scope: AdjustmentSyncScope, reader: ConnectionReader, resolveProvider: () => Promise<AdjustmentAccountingProvider | undefined>,
): Promise<InboundWriteLookup | undefined> {
  const db = tenantDb(scope.knex, scope.tenantId);
  const query = db.table(JOURNAL + ' as intent').where({ 'intent.kind': 'write_started' });
  db.tenantJoin(query, 'accounting_sync_operations as owner', 'owner.op_id', 'intent.op_id');
  if (scope.adapterType === 'quickbooks_online') query.where({ 'owner.target_organisation_id': scope.targetRealm });
  const attempts = await query.where({ 'owner.adapter_type': scope.adapterType })
    .whereIn('owner.operation', [...ALGAPAY_ACCOUNTING_OPERATIONS])
    .whereNotExists(scope.knex(STEPS + ' as completed').select(scope.knex.raw('1'))
      .whereRaw("completed.tenant = intent.tenant AND completed.op_id = intent.op_id")
      .whereRaw("completed.step = intent.evidence->>'step' AND completed.reference = intent.evidence->>'reference'"))
    .select<Array<AccountingSyncOperation & { intent: AdjustmentAccountingStepRequest }>>('owner.*', 'intent.evidence as intent');
  if (!attempts.length) return;

  return async (changes, organisation, realms) => {
    const matches: Awaited<ReturnType<InboundWriteLookup>> = new Map();
    const scoped = attempts.filter(op =>
      op.target_organisation_id === organisation && realms.includes(op.target_realm ?? ''));
    if (!changes.length || !scoped.length) return matches;
    const hold = () => new Error('Outstanding AlgaPay write ownership cannot be verified for this accounting poll');
    const provider = await resolveProvider();
    if (!provider) throw hold();
    const connections = await reader(scope.tenantId);
    const plans = new Map<string, DeliveryWork[]>();
    const checked = new Set<string>();
    const unseen = new Map<string, AccountingSyncOperation>();
    for (const op of scoped) {
      const binding = bindingFor(op);
      if (!binding) throw hold();
      let work = plans.get(op.op_id);
      if (!work) {
        work = await workFor({ ...scope, targetRealm: binding.targetRealm }, op, async () => connections, provider.cashNoteRefund);
        plans.set(op.op_id, work);
      }
      const step = work.find(item => item.step === op.intent.step && item.reference === op.intent.reference);
      if (step?.state !== 'ready') throw hold();
      const request = requestFor(op, binding, step);
      if (!attemptMatches(op.intent, request)) throw hold();
      const key = JSON.stringify([op.op_id, step.step, step.reference]);
      if (checked.has(key)) continue;
      checked.add(key);
      const result = await safelyLookup(provider, request);
      if (result.kind === 'absent' && identityMatches(result, request) && !step.linkedCreditNoteId &&
        !await stepMappings(scope.knex, request).first()) {
        unseen.set(op.op_id, op);
        continue;
      }
      if (result.kind !== 'found' || !recordMatches(result.record, request) ||
        !matchesLinkedCreditNote(result.record, step.linkedCreditNoteId)) throw hold();
      const { record } = result;
      await journalPolledRecord(scope.knex, op, record);
      const echoes = changes.filter(change => change.externalId === record.remoteId && change.entityType === record.entityType);
      if (!echoes.length) continue;
      const records = await recordsFor(scope.knex, op, binding, work);
      if (!records || (await stepMappings(scope.knex, request)).some(mapping => !usableAdjustmentMapping(mapping, record))) throw hold();
      const completed = [...records.filter(saved => saved.reference !== record.reference || saved.step !== record.step), record];
      const verified = await verify(scope.knex, op, provider, binding, work, completed, outstandingSteps(work, completed));
      if (!verified?.observed.records.some(observed => sameRemote(observed, record) &&
        identityMatches(observed, request) && observed.version === record.version)) throw hold();
      for (const change of echoes) {
        if (matches.has(change)) throw hold();
        matches.set(change, op);
      }
    }
    const deletions = changes.filter(change => change.deleted && !matches.has(change));
    if (deletions.length) {
      const destination = { tenantId: scope.tenantId, adapterType: scope.adapterType,
        targetRealm: scope.targetRealm, organisationId: organisation };
      for (const op of unseen.values()) await recordUnownedDeletions(scope.knex, op, destination, realms, deletions);
    }
    return matches;
  };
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
      credit.invoiceOpenMinor !== evidence.expected.economics.openReceivablesMinor[credit.invoiceId] ||
      !evidence.observed.records.some(record => record.entityType === 'CreditMemo' && record.remoteId === credit.creditNoteId &&
        record.version === credit.creditNoteVersion))) return { state: 'review', reason };
    if (!await context(trx, op).row().whereRaw('lease_until > clock_timestamp()').first('op_id')) {
      return { state: 'review', reason };
    }
    await clearVerifiedObservations(trx, op, current, proof);
    if (proof.unresolved.length) return { state: 'review', reason };
  };
}

async function prepareDeliveryRecheck(
  scope: AdjustmentSyncScope, op: AccountingSyncOperation, reader: ConnectionReader, provider: AdjustmentAccountingProvider,
  binding: AdjustmentAccountingBinding, work: DeliveryWork[], records: AdjustmentAccountingRemoteRecord[],
) {
  const connections = await reader(scope.tenantId);
  return async (conn: Knex) =>
    isDeepStrictEqual(work, await workFor({ ...scope, knex: conn }, op, async () => connections, provider.cashNoteRefund)) &&
    isDeepStrictEqual(records, await recordsFor(conn, op, binding, work, true));
}

async function recoverDisputedSteps(
  scope: AdjustmentSyncScope, op: AccountingSyncOperation, reader: ConnectionReader, provider: AdjustmentAccountingProvider,
) {
  const binding = bindingFor(op);
  if (!binding) return;
  const workScope = { ...scope, targetRealm: binding.targetRealm };
  const initialWork = await workFor(workScope, op, reader, provider.cashNoteRefund);
  const initialRecords = await recordsFor(scope.knex, op, binding, initialWork);
  if (!initialRecords || !outstandingSteps(initialWork, initialRecords).some(step => step.state === 'ready')) return;
  const token = await claim(scope.knex, op, true);
  if (!token) return;
  try {
    const examined = new Set<string>();
    for (let recovered = 0; recovered < 32; recovered++) {
      const work = await workFor(workScope, op, reader, provider.cashNoteRefund);
      const records = await recordsFor(scope.knex, op, binding, work);
      if (!records) return;
      const outstanding = outstandingSteps(work, records);
      const next = outstanding.find(step => step.state === 'ready' && !examined.has(step.reference));
      if (!next) return;
      examined.add(next.reference);
      const request = requestFor(op, binding, next);
      if (!await previousAttemptMatches(scope.knex, op, request)) continue;
      const lookup = await readStepLookup(scope.knex, op, token, provider, request);
      if (!lookup) return;
      if (lookup.result.kind !== 'found' || !recordMatches(lookup.result.record, request)) continue;
      const record = lookup.result.record;
      // A dependent found during a dispute must be attributable to a
      // previously started write. Leave unexpected effects held for review.
      if (next.step !== 'correction' && !await writeIntents(scope.knex, op, next).first('event_id')) continue;
      const completed = [...records, record];
      const evidence = await verify(scope.knex, op, provider, binding, work, completed, outstandingSteps(work, completed));
      if (!evidence?.observed.records.some(observed =>
        observed.reference === record.reference && observed.step === record.step && observed.version === record.version)) continue;
      await persistVerifiedStep(scope.knex, op, token, request, record,
        () => prepareDeliveryRecheck(workScope, op, reader, provider, binding, work, records),
        next.linkedCreditNoteId, lookup.startedAt);
    }
  } finally {
    await context(scope.knex, op).row().where({ lease_token: token }).update({ lease_token: null, lease_until: null });
  }
}

function outstandingPeerDraws(expected: Expected | undefined, observed: AdjustmentAccountingObservation | undefined) {
  return expected?.peerCreditActivity?.flatMap(({ invoiceId, remoteId, deltaMinor, ...step }) => remoteId ? [] : [{
    ...step, invoiceId, outstandingMinor: String(Math.abs(deltaMinor)),
    expected: expected.economics.openReceivablesMinor[invoiceId],
    observed: observed?.economics.openReceivablesMinor?.[invoiceId] ?? null,
  }]) ?? [];
}

async function processOperation(
  scope: AdjustmentSyncScope, op: AccountingSyncOperation, token: string,
  reader: ConnectionReader, provider: AdjustmentAccountingProvider | undefined,
): Promise<{
  outcome: Outcome;
  final?: { proof: ObservationProof; records: AdjustmentAccountingRemoteRecord[]; recheck: Awaited<ReturnType<PrepareRecheck>> };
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
  const prepareRecheck = () => prepareDeliveryRecheck(scope, op, reader, provider, binding, work, records);
  const { pending_inbound: pending } = await context(scope.knex, op).row().first('pending_inbound');
  if (next) {
    const blocked = unavailableWork([next]);
    if (blocked) return { outcome: blocked };
    const result = await deliverStep(scope.knex, op, token, provider, requestFor(op, binding, next), prepareRecheck,
      next.linkedCreditNoteId, next.step === 'credit_application' ? completedCreditBalance(op, work, records) : undefined,
      credit => verifyCompletedObservations(scope.knex, op, provider, binding, work, records, waiting, credit), records,
      next.step === 'credit_application' ? conn => readStageEconomics(conn, op, work, waiting) : undefined,
      next.step === 'credit_application' ? next.targetInvoiceId : undefined);
    if (!result) return;
    if (result !== 'delivered') return { outcome: result };
    return { outcome: { state: 'queued', reason: 'awaiting_step_verification' } };
  }
  const proof = await verifyInboundObservations(scope.knex, op, provider, binding, work, records, waiting, pending, 'final');
  if (!proof) return { outcome: { state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' } };
  const { evidence } = proof;
  const recheckScope = await prepareRecheck();
  const outstandingDraws = outstandingPeerDraws(evidence.expected, evidence.observed);
  const reason = evidence.differences.length ? 'accounting_economics_mismatch'
    : outstandingDraws.length ? 'accounting_peer_credit_unverified' : null;
  return {
    final: {
      proof, records,
      recheck: async trx => await recheckScope(trx) &&
        isDeepStrictEqual(evidence.expected, await readExpectedEconomics(trx, op, work)),
    },
    outcome: {
      state: reason ? 'review' : 'synced', reason, evidence, outstandingDraws,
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
    const step = work.find(item => role === 'mapped'
      ? mapped && item.reference === mapped.reference && item.step === mapped.step
      : matchesDisputedStep(issue, item));
    if (!step || (step.state !== 'ready' &&
      (role !== 'reference' || !await waitingAbsencePrerequisite(knex, operation, step)))) return;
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
    if (local.step.state !== 'ready' || !recordMatches(record, local.request) || !matchesLinkedCreditNote(record, local.step.linkedCreditNoteId) ||
      (local.saved && !sameRemote(record, local.saved)) || local.mappings.some(mapping => !usableAdjustmentMapping(mapping, record))) return;
    const disputedIdentity = record.remoteId === issue.id && record.entityType === issue.type;
    if (role === 'mapped' ? !disputedIdentity : disputedIdentity) return;
  } else if (role !== 'reference' || result.kind !== 'absent' || !identityMatches(result, local.request) ||
    local.saved || local.mappings.length || local.step.linkedCreditNoteId) return;
  return {
    result, ...local,
    unchanged: async (knex: Knex, lockMapping = false) => isDeepStrictEqual(local, await readLocal(knex, lockMapping)),
  };
}

const absencePrerequisites: Partial<Record<AdjustmentSyncWork['step'], Record<string, AdjustmentSyncWork['step']>>> = {
  cash_note_refund: { awaiting_cash_note_mapping: 'correction' },
  credit_application: { awaiting_credit_note_mapping: 'correction' },
  credit_restoration: {
    awaiting_credit_note_mapping: 'credit_application',
    awaiting_credit_application_mapping: 'credit_application',
  },
};

async function waitingAbsencePrerequisite(knex: Knex, owner: AccountingSyncOperation, step: DeliveryWork) {
  const dependency = step.state === 'waiting' && step.reason && absencePrerequisites[step.step]?.[step.reason];
  if (!dependency) return;
  // A missing prerequisite cannot invalidate an earlier committed intent.
  // Any such intent requires ordinary recovery with the original links.
  const intent = await context(knex, owner).db.table(JOURNAL).where({ op_id: owner.op_id, kind: 'write_started' })
    .whereRaw("evidence->>'step' = ? AND (evidence->>'reference' = ? OR evidence->>'effectId' = ?)",
      [step.step, step.reference, step.effectId]).first('event_id');
  if (!intent) return dependency;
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

  for (const row of candidates) await recoverDisputedSteps(scope, ownersById.get(row.op_id)!, reader, provider);

  // A provider entity has one durable mapped owner within its organisation.
  // Collect all reference claims before any one claim can consume a correction.
  const records = new Map<string, Map<string, Dispute>>();
  for (const row of candidates) {
    const referenceOwner = ownersById.get(row.op_id)!;
    for (const issue of row.pending_inbound) {
      if (issue.ownershipConflict?.referenceOperationId !== row.op_id || !disputedReference(issue) ||
        issue.destination?.tenantId !== scope.tenantId || issue.destination.adapterType !== scope.adapterType ||
        issue.destination.organisationId !== referenceOwner.target_organisation_id) continue;
      const key = JSON.stringify([issue.destination.organisationId, issue.type, issue.id]);
      const groups = records.get(key) ?? new Map<string, Dispute>();
      records.set(key, groups);
      const groupKey = JSON.stringify([row.op_id, issue.ownershipConflict.source,
        issue.ownershipConflict.referenceClaim?.step, mappingClaimEffect(issue) ?? disputedReference(issue)]);
      const group = groups.get(groupKey) ?? { referenceOwner, issues: [] };
      group.issues.push(issue);
      groups.set(groupKey, group);
    }
  }

  const holds = new Set<string>();
  for (const recordGroups of records.values()) {
    const groups = [...recordGroups.values()];
    const issue = groups[0].issues[0];
    const mappedStep = await remoteSteps(scope.knex, recordIdentity(issue.id, issue.type, issue.destination!)).first('op_id');
    const mappedOwner = ownersById.get(mappedStep?.op_id);
    if (!mappedOwner) continue;
    const settled = await resolveOwnershipDisputes(scope, mappedOwner, groups, reader, provider);
    if (!settled) holds.add(mappedOwner.op_id);
  }
  return holds;
}

async function lastVerifiedRecordVersion(
  knex: Knex, owner: AccountingSyncOperation, saved: AdjustmentAccountingRemoteRecord,
) {
  // The durable step retains the original write evidence. Subsequent
  // verification can update the mapping's echo token without rewriting it.
  const paths = ['observed', 'verification.observed', 'mappedVerification.observed', 'referenceVerification.observed'];
  const { version: issuedVersion, ...identity } = saved;
  const recordMatch = JSON.stringify([identity]);
  const journal = context(knex, owner).db.table(JOURNAL).where({ op_id: owner.op_id });
  const latest = await journal.where(builder => {
    builder.where(function () {
      this.whereIn('kind', ['live_revision_verified', 'remote_record_verified'])
        .whereRaw('evidence @> ?::jsonb', [JSON.stringify(identity)]);
    }).orWhere(function () {
      this.whereIn('kind', ['verification', 'inbound_identity_verified', 'manual_resolution', 'inbound_ownership_verified'])
        .where(proofs => {
          for (const path of paths) {
            const observed = path.split('.');
            proofs.orWhereRaw("evidence #> ?::text[] @> ?::jsonb AND evidence #> ?::text[] = '[]'::jsonb",
              [[...observed, 'records'], recordMatch, [...observed.slice(0, -1), 'differences']]);
          }
        });
    });
  }).orderBy('created_at', 'desc').orderBy('event_id', 'desc').first('kind', 'evidence');
  if (!latest) return issuedVersion;

  const { evidence } = latest;
  if (latest.kind === 'live_revision_verified' || latest.kind === 'remote_record_verified') return evidence.version as string;
  const proofs: (Verification | undefined)[] = [
    evidence, evidence.verification, evidence.mappedVerification, evidence.referenceVerification,
  ];
  return proofs.flatMap(proof => proof?.differences?.length === 0 ? proof.observed.records : [])
    .find(({ version, ...record }) => isDeepStrictEqual(record, identity))?.version;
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
  const mappingDispute = groups.some(group => group.issues.some(pending =>
    pending.ownershipConflict?.source === 'external_mapping' || pending.ownershipConflict?.evidence));
  const mappedDestination = mapped.request.binding;
  const realms = destinationRealms(
    { ...scope, targetRealm: mappedDestination.targetRealm }, mappedDestination.organisationId, connections,
  );
  if (!realms.includes(issue.destination!.targetRealm)) return false;
  const exclusiveMapping = async (conn: Knex, lock: boolean) => {
    const query = tenantDb(conn, scope.tenantId).table<ExternalEntityMappingRow>('tenant_external_entity_mappings')
      .where({ integration_type: scope.adapterType, external_entity_id: corrected.remoteId })
      .whereIn('external_realm_id', realms).whereIn('alga_entity_type', Object.values(adjustmentStepMappings))
      .where(builder => builder.whereRaw("metadata->>'entityType' IS NULL OR metadata->>'entityType' = ?", [corrected.entityType]));
    const rows = await (lock ? query.forUpdate() : query);
    return rows.length === 1 && rows[0].alga_entity_type === adjustmentStepMappings[corrected.step] &&
      rows[0].alga_entity_id === corrected.effectId && usableAdjustmentMapping(rows[0], corrected);
  };
  if (mappingDispute && !await exclusiveMapping(scope.knex, false)) return false;
  const isCorrection = (pending: InboundIssue) => !pending.deleted && pending.version === corrected.version &&
    inboundIdentityMatches(pending, corrected);
  const mappedClaim = { operationId: mappedOwner.op_id, ...stepKey(corrected) };
  const lastVerifiedVersion = mapped.mappings[0]?.metadata?.syncToken ?? mapped.saved?.version;
  const initialCorrectionPending = mapped.saved?.version === corrected.version &&
    mappedRow.pending_inbound.some(pending => pending.previouslyVerifiedVersion === null && isCorrection(pending));
  // The first mapping can already contain the corrected token, so its
  // subsequent poll may be suppressed as a verified echo.
  const { binding, effectId, remoteId, entityType, version } = corrected;
  const recoveredIdentity = { binding, effectId, remoteId, entityType, version, ...stepKey(corrected) };
  const recovery = mapped.saved?.version === version && version === lastVerifiedVersion
    ? await context(scope.knex, mappedOwner).db.table(JOURNAL)
      .where({ op_id: mappedOwner.op_id, kind: 'remote_record_verified' })
      .whereRaw("evidence @> ?::jsonb AND evidence->>'recoveryLookupStartedAt' IS NOT NULL", [JSON.stringify(recoveredIdentity)])
      .first('evidence')
    : undefined;
  const recoveryStartedAt = recovery ? new Date(recovery.evidence.recoveryLookupStartedAt) : undefined;
  const proofs = await Promise.all(groups.map(async ({ referenceOwner, issues }) => {
    const sameOperation = mappedOwner.op_id === referenceOwner.op_id;
    const sameClaim = sameOperation && matchesDisputedStep(issues[0], corrected);
    const referenceRow = snapshots.get(referenceOwner.op_id)!;
    // A correction may have been polled before its first mapping, so the
    // mapping already contains the correction's token. Use first arrival
    // across both owners to distinguish that case from an older replay.
    const history = await context(scope.knex, mappedOwner).db.table(JOURNAL)
      .whereIn('op_id', [mappedOwner.op_id, referenceOwner.op_id])
      .whereIn('kind', ['inbound_ownership_verified', 'inbound_ownership_disputed', 'inbound_review'])
      .where(builder => {
        const record = { id: issue.id, type: issue.type, destination: issue.destination };
        builder.whereRaw("evidence->'inbound' @> ?::jsonb", [JSON.stringify([record])]);
        builder.orWhereRaw("evidence->'remote' @> ?::jsonb", [JSON.stringify(record)]);
      })
      .orderBy('created_at').select('kind', 'evidence', 'created_at');
    const correctionFirstSeen = history.find(entry => entry.kind === 'inbound_review' && isCorrection(entry.evidence.remote));
    const firstClaim = (disputed: InboundIssue) => history.find(entry =>
      entry.kind === 'inbound_review' && sameProviderChange(entry.evidence.remote, disputed));
    const precedesCorrection = (disputed: InboundIssue) => {
      const claim = firstClaim(disputed);
      return Boolean(claim && correctionFirstSeen && claim.created_at < correctionFirstSeen.created_at);
    };
    const settledDeletions = new Map(await Promise.all(issues.filter(disputed =>
      sameClaim && disputed.deleted && inboundIdentityMatches({ ...disputed, identityConflict: false }, corrected))
      .map(async disputed => [disputed, await originalDeletion(context(scope.knex, mappedOwner),
        { ...disputed, identityConflict: false })] as const)));
    const settledObservation = (disputed: InboundIssue) => settledDeletions.get(disputed) ?? history
      .filter(entry => entry.kind === 'inbound_ownership_verified')
      .flatMap(entry => entry.evidence.inbound as InboundIssue[])
      .find(pending => pending.ownershipConflict && sameProviderChange(pending, disputed));
    const recoveredWithCorrection = (disputed: InboundIssue) => {
      const claim = firstClaim(disputed);
      const observedAfterClaim = (recoveryStartedAt && claim && claim.created_at < recoveryStartedAt) ||
        (initialCorrectionPending && precedesCorrection(disputed));
      return observedAfterClaim && history.some(entry => entry.kind === 'inbound_ownership_disputed' &&
        (entry.evidence.inbound as InboundIssue[]).some(pending => isDeepStrictEqual(pending, disputed)));
    };
    // The exclusive restored mapping, durable identity and live economic
    // proof establish ownership even when a non-deletion poll omitted its token.
    const repairedOrphan = (disputed: InboundIssue) => sameClaim && !disputed.deleted &&
      (disputed.version === null || disputed.version === corrected.version) &&
      disputed.ownershipConflict?.mappedOperationIds.length === 0 &&
      inboundIdentityMatches({ ...disputed, identityConflict: false }, corrected);
    const isMappingClaim = (disputed: InboundIssue) => disputed.ownershipConflict?.source === 'external_mapping';
    const candidates = issues.filter(disputed => {
      if (!disputed.destination || !realms.includes(disputed.destination.targetRealm)) return false;
      const { mappedOperationIds, mappedClaims } = disputed.ownershipConflict!;
      const replay = settledObservation(disputed);
      // A settled deletion replay inherits the original pre-deletion
      // version, rather than the live version stamped on the replay.
      return liveAfterDeletion(replay ?? disputed, corrected) &&
        (isMappingClaim(disputed) || repairedOrphan(disputed) || (disputed.version !== corrected.version &&
          (!correctionFirstSeen || precedesCorrection(disputed) || replay) &&
          (corrected.version !== lastVerifiedVersion || replay || recoveredWithCorrection(disputed)))) &&
        referenceRow.pending_inbound.some(pending => isDeepStrictEqual(pending, disputed)) &&
        (mappedOperationIds.length === 0 ? !sameOperation || sameClaim :
          (!sameClaim || isMappingClaim(disputed) || disputed.ownershipConflict?.source === 'unbound_reference') &&
          mappedOperationIds.length === 1 && mappedOperationIds[0] === mappedOwner.op_id &&
          (!mappedClaims || (mappedClaims.length === 1 && isDeepStrictEqual(mappedClaims[0], mappedClaim))) &&
          mappedRow.pending_inbound.some(pending => isDeepStrictEqual(pending, disputed)));
    });
    if (!candidates.length) return;
    const reference = sameClaim ? undefined :
      await readOwnershipProof(scope, referenceOwner, candidates[0], localReader, provider, 'reference');
    if (!sameClaim && !reference) return;
    const provedStep = reference?.step ?? corrected;
    const disproven = candidates.filter(disputed =>
      (isMappingClaim(disputed) || repairedOrphan(disputed) || corrected.version !== lastVerifiedVersion || settledObservation(disputed) ||
        (recoveredWithCorrection(disputed) && (!sameOperation || reference?.result.kind === 'absent'))) &&
      matchesDisputedStep(disputed, provedStep));
    if (disproven.length) return { referenceOwner, reference, disproven, sameOperation };
  }));
  const proven = proofs.filter(proof => proof !== undefined);
  if (!proven.length) return false;

  // Compare the completed state, then require a definitive lookup for
  // any outstanding effect before releasing an ownership hold.
  const verifyOwner = async (
    owner: AccountingSyncOperation, proof: NonNullable<Awaited<ReturnType<typeof readOwnershipProof>>>,
    referenceProof?: NonNullable<Awaited<ReturnType<typeof readOwnershipProof>>>,
  ) => {
    const record = proof.result.kind === 'found' ? proof.result.record : undefined;
    const { binding } = proof.request;
    const unissued = !proof.records.length;
    const expected = unissued ? await readStageEconomics(scope.knex, owner, proof.work, proof.outstanding) : undefined;
    if (unissued && (record || !expected || proof.outstanding[0]?.step !== 'correction' ||
      proof.outstanding[0].state !== 'ready')) return { valid: false };
    const evidence = unissued ? undefined :
      await verify(scope.knex, owner, provider, binding, proof.work, proof.records, proof.outstanding);
    if (!unissued && (!evidence || evidence.differences.length || (record && !evidence.observed.records.some(observed =>
      observed.reference === record.reference && observed.step === record.step &&
      sameRemote(observed, record) && observed.version === record.version)))) return { valid: false, evidence };
    const absent: (AdjustmentAccountingLookup & { kind: 'absent' })[] = [];
    const correction = proof.work.find(step => step.step === 'correction');
    for (const step of proof.outstanding) {
      if (!provider.supportsStep(step.step, requestFor(owner, binding, step))) return { valid: false, evidence };
      if (step.state !== 'ready') {
        const dependency = await waitingAbsencePrerequisite(scope.knex, owner, step);
        if (!dependency || !absent.some(checked =>
          checked.step === dependency && checked.effectId ===
            (dependency === 'correction' ? correction?.effectId : step.effectId))) return { valid: false, evidence };
      }
      const request = requestFor(owner, binding, step);
      if (!await previousAttemptMatches(scope.knex, owner, request)) return { valid: false, evidence };
      const checked = [proof, referenceProof].find(candidate => candidate && isDeepStrictEqual(candidate.request, request));
      const lookup = checked?.result ?? await safelyLookup(provider, request);
      if (lookup.kind !== 'absent' || !identityMatches(lookup, request) || step.linkedCreditNoteId ||
        await stepMappings(scope.knex, request).first()) return { valid: false, evidence };
      absent.push(lookup);
    }
    return { valid: true, evidence, absent, expected };
  };
  const mappedStage = await verifyOwner(mappedOwner, mapped, proven.find(group => group.sameOperation)?.reference);
  const referenceStages = await Promise.all(proven.map(({ referenceOwner, reference, sameOperation }) =>
    reference && !sameOperation ? verifyOwner(referenceOwner, reference) : { valid: true, evidence: undefined, absent: undefined, expected: undefined }));
  const stageUnchanged = async (
    trx: Knex.Transaction, owner: AccountingSyncOperation, proof: NonNullable<Awaited<ReturnType<typeof readOwnershipProof>>>,
    expected?: Expected,
  ) => (!expected || isDeepStrictEqual(expected, await readStageEconomics(trx, owner, proof.work, proof.outstanding))) &&
    (await Promise.all(proof.outstanding.map(async step => {
      const request = requestFor(owner, proof.request.binding, step);
      return !await stepMappings(trx, request).forUpdate().first() &&
        await previousAttemptMatches(trx, owner, request) &&
        (step.state === 'ready' || Boolean(await waitingAbsencePrerequisite(trx, owner, step)));
    }))).every(Boolean);

  return scope.knex.transaction(async trx => {
    await lockDestination(trx, issue.destination!);
    const matching = await inboundClaims(trx, recordIdentity(issue.id, issue.type, issue.destination!));
    // New plain claims also invalidate this proof if they were recorded
    // while a mapping was still being recovered.
    if (matching.some(({ issue: pending }) => !pending.identityConflict && pending.reference &&
      !inboundIdentityMatches(pending, corrected))) return false;
    const currentDisputes = matching.flatMap(({ operationId, issue: pending }) =>
      pending.ownershipConflict?.referenceOperationId === operationId ? [pending] : []);
    const disputes = groups.flatMap(group => group.issues);
    if (disputes.length !== currentDisputes.length ||
      currentDisputes.some(pending => !disputes.some(disputed => isDeepStrictEqual(pending, disputed)))) return false;

    const current = new Map<string, ReconciliationRow>();
    for (const owner of owners) {
      const row = await lockedRow(trx, owner);
      if (row.leased || row.revision !== snapshots.get(owner.op_id)?.revision) return false;
      current.set(owner.op_id, row);
    }
    if (mappingDispute && !await exclusiveMapping(trx, true)) return false;
    if (!await mapped.unchanged(trx, true) || !await stageUnchanged(trx, mappedOwner, mapped, mappedStage.evidence?.expected ?? mappedStage.expected)) return false;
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
    const ready: typeof proven = [];
    for (const [index, group] of proven.entries()) {
      const { referenceOwner, reference } = group;
      const stage = referenceStages[index];
      if (reference && (!await reference.unchanged(trx, true) ||
        !await stageUnchanged(trx, referenceOwner, reference, stage.evidence?.expected ?? stage.expected))) continue;
      if (stage.valid) ready.push(group);
      else await reportStageMismatch(referenceOwner, stage.evidence);
    }
    const readyIssues = ready.flatMap(group => group.disproven);
    // All claims from one poll observation must be released together.
    // Independent observations on the same record retain their own holds.
    const complete = (pending: InboundIssue) => !pending.ownershipConflict?.evidence || disputes.every(other =>
      !sameProviderChange(pending, other) || readyIssues.some(proved => isDeepStrictEqual(proved, other)));
    let remaining = disputes.length;
    for (const group of ready) {
      const { referenceOwner, reference, sameOperation } = group;
      const stage = referenceStages[proven.indexOf(group)];
      const disproven = group.disproven.filter(complete);
      if (!disproven.length) continue;
      const proof = { mapped: mapped.result, ...(reference ? { reference: reference.result } : { sameOwner: true }),
        mappedVerification: mappedStage.evidence, referenceVerification: stage.evidence,
        referenceExpected: stage.expected,
        outstandingAbsence: [...(mappedStage.absent ?? []), ...(stage.absent ?? [])] };
      remaining -= disproven.length;
      for (const owner of sameOperation ? [mappedOwner] : [mappedOwner, referenceOwner]) {
        const row = current.get(owner.op_id)!;
        const inbound = row.pending_inbound.filter(pending =>
          disproven.some(disputed => isDeepStrictEqual(pending, disputed)) ||
          (remaining === 0 && owner === mappedOwner && !mapped.outstanding.length && isCorrection(pending)));
        row.pending_inbound = await settleObservations(trx, owner, row, {
          proven: inbound, kind: 'inbound_ownership_verified', evidence: proof,
          canResolveStandalone: (observation, pending) =>
            disproven.some(disputed => isDeepStrictEqual(disputed, pending)) ||
            Boolean(mappedStage.evidence && verifiedStandalone(mappedStage.evidence, observation, pending)),
        });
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
      else if (!row.pending_inbound.length) {
        await publish(trx, owner, row, 'queued', null);
        await new WorkflowTaskSyncExceptionService(trx, owner.tenant).resolve(EXCEPTION, ENTITY, owner.op_id);
      }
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
  await reopenUnsettledObservations(scope.knex, scope);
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
        const drawDetail = outcome.outstandingDraws?.length ? {
          ownerAction: 'complete_outstanding_accounting_draw', outstandingDraws: outcome.outstandingDraws,
        } : undefined;
        const ctx = context(trx, operation);
        if (final) {
          if (!await final.recheck(trx)) {
            await publish(trx, operation, row, 'review', 'accounting_scope_or_economics_changed');
            return;
          }
          if (!await ctx.row().whereRaw('lease_until > clock_timestamp()').first('op_id')) return;
          if (!isDeepStrictEqual(row.evidence, final.proof.evidence)) await ctx.journal('verification', final.proof.evidence);
          const pending = await clearVerifiedObservations(trx, operation, row, final.proof);
          // An approved difference can restore a manual closure, but not past
          // a pending deletion: status reads flag that record as unverified.
          const deletionBlocksClosure = row.manual_resolution && pending.some(issue => issue.deleted) &&
            isDeepStrictEqual(evidence, row.manual_resolution.verification);
          if (pending.length && (deletionBlocksClosure || final.proof.unconfirmedIdentity.length ||
            !final.proof.evidence.differences.length)) {
            await publish(trx, operation, row, 'review', 'provider_observation_not_confirmed', evidence,
              row.manual_resolution, { pendingInbound: pending, ...drawDetail });
            return;
          }
        }
        if (outcome.creditApplication) {
          await publish(trx, operation, row, 'review', outcome.reason, row.evidence, row.manual_resolution,
            { creditApplication: outcome.creditApplication });
        } else if (drawDetail) {
          await publish(trx, operation, row, 'review', outcome.reason, evidence, row.manual_resolution, drawDetail);
        } else if (row.manual_resolution) {
          const unchanged = evidence && isDeepStrictEqual(evidence, row.manual_resolution.verification);
          await publish(trx, operation, row, unchanged ? 'manually_reconciled' : 'review',
            unchanged ? null : 'manual_reconciliation_diverged', evidence);
        } else {
          if (outcome.state === 'synced' && evidence) await updateEchoVersions(trx, evidence.observed.records);
          await publish(trx, operation, row, outcome.state, outcome.reason, evidence, row.manual_resolution,
            outcome.reason === 'unverified_inbound_blocks_accounting_write' ? { pendingInbound: row.pending_inbound } : undefined);
        }
      }, final?.records);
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
  if (current.pending_inbound.some((issue: InboundIssue) => issue.ownershipConflict)) return false;
  const work = await workFor(scope, operation, reader, provider.cashNoteRefund);
  if (unavailableWork(work)) return false;
  const records = await recordsFor(scope.knex, operation, binding, work);
  if (!records) return false;
  const evidence = await verify(scope.knex, operation, provider, binding, work, records, [], 'final', reference);
  if (!evidence || outstandingPeerDraws(evidence.expected, evidence.observed).length ||
    evidence.differences.some(diff => diff.observed === null || diff.field === 'currency')) return false;
  // A provider that checks a person's repayment correction itself allows no difference.
  if (operation.operation === 'algapay_repayment_reversal' && provider.exactRepaymentEvidence &&
    evidence.differences.length) return false;
  const recheck = await prepareDeliveryRecheck(scope, operation, reader, provider, binding, work, records);
  if (!await params.admission()) return false;
  return scope.knex.transaction(async trx => {
    await lockDestination(trx, binding);
    const discovery = await quarantineRecoveredClaims(trx, operation, evidence.observed.records, undefined,
      async row => !row.leased && row.revision === revision && await authorize(trx));
    if (discovery !== 'clear') return false;
    const row = await lockedRow(trx, operation);
    const ctx = context(trx, operation);
    const originals = await Promise.all(row.pending_inbound.map(issue => deletionBaseline(ctx, issue)));
    const proof = classifyObservations(row.pending_inbound, evidence, originals, true);
    if (!['review', 'blocked'].includes(row.state) || proof.unresolved.length ||
      !await recheck(trx) ||
      !isDeepStrictEqual(evidence.expected, await readExpectedEconomics(trx, operation, work))) return false;
    for (const record of evidence.observed.records) {
      if (records.some(saved => saved.step === record.step && saved.reference === record.reference)) continue;
      const step = work.find(item => item.step === record.step && item.reference === record.reference);
      if (!step || !await persistRecord(trx, operation, requestFor(operation, binding, step), record)) {
        throw new Error('Manual evidence conflicts with accounting mapping');
      }
    }
    const resolution = { reason, operator, reference, at: new Date().toISOString(), verification: evidence };
    await updateEchoVersions(trx, evidence.observed.records);
    await settleObservations(trx, operation, row, {
      proven: proof.proven, kind: 'manual_resolution', evidence: resolution,
      canResolveStandalone: (observation, issue) => verifiedStandalone(evidence, observation, issue),
    });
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
    if (unavailableWork(work) || records?.length !== work.length) {
      return { ...row, state: 'review', reason: 'accounting_scope_or_economics_changed' };
    }
    for (const record of records) {
      if (await hasPendingDeletion(knex, record)) {
        return { ...row, state: 'review', reason: 'provider_observation_not_confirmed' };
      }
    }
    const expected = await readExpectedEconomics(knex, op, work);
    const observed = row.evidence?.observed as AdjustmentAccountingObservation | undefined;
    const outstandingDraws = outstandingPeerDraws(expected, observed);
    if (outstandingDraws.length || !isDeepStrictEqual(row.evidence?.expected, expected)) {
      const evidence = expected && observed
        ? { expected, observed, differences: compareEconomics(expected.economics, observed.economics) } : row.evidence;
      const reason = outstandingDraws.length ? 'accounting_peer_credit_unverified' : 'accounting_scope_or_economics_changed';
      return { ...row, state: 'review', reason, evidence, outstandingDraws };
    }
  }
  return row;
}
