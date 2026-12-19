/**
 * Tenant-scoped persistence, transactional lifecycle synchronization, operator
 * actions (acknowledge / resolve / reopen), S14 issue-opened transition seam,
 * targeted mapping-repair re-evaluation, and inspection queries for marketplace
 * reconciliation issues (plan pl-1c2265e9, slice S9, feature F022).
 *
 * Dark slice: server-side EE library only. No HTTP routes, server actions, UI,
 * menus, workflow triggers, or recurring jobs.
 *
 * Hard invariants:
 * - Every DB query flows through `tenantDb(conn, tenant)`.
 * - Mutations serialize per `(tenant, bindingId, periodStart, periodEnd)` via
 *   `pg_advisory_xact_lock(hashtextextended(...))` acquired BEFORE any row-level
 *   `FOR UPDATE` lock to prevent lock-order inversion deadlocks.
 * - Acknowledgement NEVER supplies missing cost, mutates pricing/mapping/contract
 *   state, clears S8 billing holds, or authorizes charges.
 * - Targeted mapping-repair re-evaluation evaluates ONLY affected bindings and
 *   leaves unaffected bindings untouched.
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { stripCitusShardSuffix } from './catalogMappingContracts';
import {
  getSupplierOffer,
  marketplaceCatalogTables,
  type MarketplaceMappingReviewRow,
  type MarketplaceSubjectMappingRow,
} from './catalogMappingRepository';
import {
  getMarketplaceConnection,
  marketplaceTables,
} from './evidenceRepository';
import { marketplacePoolAllocationTables } from './poolAllocationRepository';
import {
  marketplacePricingTables,
  resolveEffectivePricingAssignment,
} from './pricingPolicyRepository';
import {
  MarketplaceContractBindingError,
  type MarketplaceContractItemReconciliationResult,
  type MarketplaceLastGoodEvidence,
  type MarketplaceReconciliationProvenance,
} from './contractBindingContracts';
import {
  listContractItemBindings,
  type MarketplaceContractItemBindingWithClientRow,
} from './contractBindingRepository';
import {
  reconcileClientBindingsForPeriod,
  reconcileContractItemBindingForPeriod,
} from './reconciliationEngine';
import {
  MarketplaceReconciliationIssueError,
  assertIssueActor,
  assertIssueNonEmptyString,
  assertIssueReason,
  assertReconciliationAutoResolutionKind,
  assertReconciliationIssueCode,
  assertReconciliationIssuePeriod,
  assertReconciliationIssueScope,
  assertReconciliationIssueSeverity,
  assertReconciliationIssueStatus,
  evaluateReconciliationIssueSyncPure,
  parseIssueTimestampMs,
  validateIssueStatusTransitionPure,
  validateMappingRepairTarget,
  type ExistingReconciliationIssueSnapshot,
  type MappingRepairTarget,
  type MarketplaceIssueOpenedTransition,
  type MarketplaceIssueOpenedTransitionHook,
  type MarketplaceIssueRecordReferences,
  type MarketplaceReconciliationAutoResolutionKind,
  type MarketplaceReconciliationIssueCode,
  type MarketplaceReconciliationIssueEventType,
  type MarketplaceReconciliationIssueScope,
  type MarketplaceReconciliationIssueSeverity,
  type MarketplaceReconciliationIssueStatus,
  type MarketplaceReconciliationResolutionKind,
  type ReconciliationIssueDraft,
} from './reconciliationIssueContracts';
import {
  recordIssueOpenedOccurrenceInTransaction,
  type MarketplaceWorkflowOccurrenceRow,
} from './workflowOccurrenceService';

// ── Table Names, Row Types & Accessors ───────────────────────────────────────

export const MARKETPLACE_RECONCILIATION_ISSUE_TABLES = {
  issues: 'marketplace_reconciliation_issues',
  history: 'marketplace_reconciliation_issue_history',
} as const;

export interface MarketplaceReconciliationIssueRow {
  tenant: string;
  issue_id: string;
  issue_fingerprint: string;
  binding_id: string;
  client_id: string;
  client_contract_id: string;
  contract_line_id: string;
  service_id: string;
  config_id: string | null;
  subject_mapping_id: string | null;
  supplier_offer_id: string | null;
  provider_key: string | null;
  connection_id: string | null;
  source_id: string | null;
  period_start: Date | string;
  period_end: Date | string;
  measure: string;
  unit_of_measure: string;
  issue_code: MarketplaceReconciliationIssueCode;
  severity: MarketplaceReconciliationIssueSeverity;
  scope: MarketplaceReconciliationIssueScope;
  summary: string;
  details: Record<string, unknown>;
  evidence_refs: string[];
  provenance: MarketplaceReconciliationProvenance | Record<string, unknown>;
  last_good_evidence: MarketplaceLastGoodEvidence | Record<string, unknown>;
  affects_quantity_mutation: boolean;
  affects_derived_charge: boolean;
  blocks_billing: boolean;
  status: MarketplaceReconciliationIssueStatus;
  first_occurred_at: Date | string;
  opened_at: Date | string;
  last_occurred_at: Date | string;
  occurrence_count: number;
  reopen_count: number;
  acknowledged_at: Date | string | null;
  acknowledged_by: string | null;
  acknowledged_reason: string | null;
  resolved_at: Date | string | null;
  resolved_by: string | null;
  resolution_kind: MarketplaceReconciliationResolutionKind | null;
  resolution_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceReconciliationIssueHistoryRow {
  tenant: string;
  history_id: string;
  issue_id: string;
  sequence_number: number;
  event_type: MarketplaceReconciliationIssueEventType;
  from_status: MarketplaceReconciliationIssueStatus | null;
  to_status: MarketplaceReconciliationIssueStatus;
  transitioned_into_open: boolean;
  actor: string | null;
  reason: string;
  resolution_kind: MarketplaceReconciliationResolutionKind | null;
  evidence_refs: string[];
  details: Record<string, unknown>;
  occurred_at: Date | string;
  created_at: Date | string;
}

export interface MarketplaceReconciliationIssueWithHistory {
  readonly issue: MarketplaceReconciliationIssueRow;
  readonly history: readonly MarketplaceReconciliationIssueHistoryRow[];
}

export interface MarketplaceReconciliationIssueTableAccessors {
  issues: () => Knex.QueryBuilder<
    MarketplaceReconciliationIssueRow,
    MarketplaceReconciliationIssueRow[]
  >;
  history: () => Knex.QueryBuilder<
    MarketplaceReconciliationIssueHistoryRow,
    MarketplaceReconciliationIssueHistoryRow[]
  >;
}

export function marketplaceReconciliationIssueTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplaceReconciliationIssueTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    issues: () =>
      scoped.table<MarketplaceReconciliationIssueRow>(
        MARKETPLACE_RECONCILIATION_ISSUE_TABLES.issues
      ),
    history: () =>
      scoped.table<MarketplaceReconciliationIssueHistoryRow>(
        MARKETPLACE_RECONCILIATION_ISSUE_TABLES.history
      ),
  };
}

// ── Internal Transaction, Lock & Mapping Helpers ─────────────────────────────

async function runInTransaction<T>(
  conn: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  if ((conn as { isTransaction?: boolean }).isTransaction) {
    return work(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, work);
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function asOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * Deterministic transaction-scoped advisory lock per
 * `(tenant, bindingId, periodStart, periodEnd)`.
 *
 * Lock-order invariant: EVERY mutating entry point (reconciliation sync AND
 * direct operator actions) acquires this scope advisory lock BEFORE acquiring
 * any row-level `FOR UPDATE` lock on `marketplace_reconciliation_issues`.
 */
async function acquireReconciliationIssueScopeLock(
  trx: Knex.Transaction,
  tenant: string,
  scope: {
    bindingId: string;
    periodStartIso: string;
    periodEndIso: string;
  }
): Promise<void> {
  const lockKey = `marketplace_reconciliation_issue_scope:${tenant}:${scope.bindingId}:${scope.periodStartIso}:${scope.periodEndIso}`;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [lockKey]);
}

function mapPgConstraintError(error: unknown): never {
  const pgErr = error as { code?: string; constraint?: string; message?: string };
  if (pgErr?.code === '23505') {
    const base = stripCitusShardSuffix(pgErr.constraint);
    throw new MarketplaceReconciliationIssueError(
      'duplicate_conflict',
      `Duplicate marketplace reconciliation issue conflict (${pgErr.message ?? base}).`
    );
  }
  throw error;
}

function rowToExistingSnapshot(
  row: MarketplaceReconciliationIssueRow
): ExistingReconciliationIssueSnapshot {
  const details =
    row.details && typeof row.details === 'object'
      ? (row.details as Record<string, unknown>)
      : {};
  return {
    issueId: row.issue_id,
    issueFingerprint: row.issue_fingerprint,
    issueCode: row.issue_code,
    status: row.status,
    firstOccurredAt: toIsoString(row.first_occurred_at),
    openedAt: toIsoString(row.opened_at),
    lastOccurredAt: toIsoString(row.last_occurred_at),
    occurrenceCount: Number(row.occurrence_count),
    reopenCount: Number(row.reopen_count),
    isProtectedPeriodCorrection:
      details.issueCategory === 'protected_period_correction',
  };
}

async function getNextHistorySequenceNumber(
  trx: Knex.Transaction,
  tenant: string,
  issueId: string
): Promise<number> {
  const agg = (await marketplaceReconciliationIssueTables(trx, tenant)
    .history()
    .where({ issue_id: issueId })
    .max<{ max_seq: string | number | null }>('sequence_number as max_seq')
    .first()) as { max_seq: string | number | null } | undefined;
  const maxSeq = agg?.max_seq != null ? Number(agg.max_seq) : 0;
  return maxSeq + 1;
}

function buildRecordReferences(
  issue: MarketplaceReconciliationIssueRow
): MarketplaceIssueRecordReferences {
  const prov = (issue.provenance ?? {}) as Record<string, unknown>;
  return {
    issueId: issue.issue_id,
    bindingId: issue.binding_id,
    clientId: issue.client_id,
    clientContractId: issue.client_contract_id,
    contractLineId: issue.contract_line_id,
    serviceId: issue.service_id,
    configId: issue.config_id,
    subjectMappingId: issue.subject_mapping_id,
    supplierOfferId: issue.supplier_offer_id,
    connectionId: issue.connection_id,
    sourceId: issue.source_id,
    observationIds: asStringArray(prov.observationIds),
    shareIds: asStringArray(prov.shareIds),
    invoiceIds: asStringArray(prov.invoiceIds),
    pricingAssignmentId: asOptionalString(prov.pricingAssignmentId),
    pricingPolicyId: asOptionalString(prov.pricingPolicyId),
    pricingPolicyVersionId: asOptionalString(prov.pricingPolicyVersionId),
    pricingDecisionId: asOptionalString(prov.pricingDecisionId),
  };
}

function buildOpenedTransition(
  issue: MarketplaceReconciliationIssueRow,
  history: MarketplaceReconciliationIssueHistoryRow,
  transitionKind: 'opened' | 'reopened'
): MarketplaceIssueOpenedTransition {
  return {
    tenant: issue.tenant,
    issueId: issue.issue_id,
    historyId: history.history_id,
    sequenceNumber: Number(history.sequence_number),
    transitionKind,
    issueCode: issue.issue_code,
    severity: issue.severity,
    scope: issue.scope,
    issueFingerprint: issue.issue_fingerprint,
    bindingId: issue.binding_id,
    clientId: issue.client_id,
    clientContractId: issue.client_contract_id,
    contractLineId: issue.contract_line_id,
    serviceId: issue.service_id,
    configId: issue.config_id,
    subjectMappingId: issue.subject_mapping_id,
    supplierOfferId: issue.supplier_offer_id,
    providerKey: issue.provider_key,
    connectionId: issue.connection_id,
    sourceId: issue.source_id,
    periodStart: toIsoString(issue.period_start),
    periodEnd: toIsoString(issue.period_end),
    firstOccurredAt: toIsoString(issue.first_occurred_at),
    occurredAt: toIsoString(history.occurred_at),
    summary: issue.summary,
    reason: history.reason,
    blocksBilling: Boolean(issue.blocks_billing),
    affectsQuantityMutation: Boolean(issue.affects_quantity_mutation),
    affectsDerivedCharge: Boolean(issue.affects_derived_charge),
    evidenceRefs: asStringArray(issue.evidence_refs),
    recordReferences: buildRecordReferences(issue),
  };
}

// ── Provider & Source Attribution Resolution ─────────────────────────────────

interface ResolvedIssueAttribution {
  readonly providerKey: string | null;
  readonly connectionId: string | null;
  readonly sourceId: string | null;
  readonly supplierOfferId: string | null;
}

interface AttributionLookupContext {
  readonly subjectConnectionId: string | null;
  readonly offerConnectionIdByOfferId: Map<string, string | null>;
  readonly observations: readonly {
    observation_id: string;
    entity_family: string;
    connection_id: string;
    source_id: string;
  }[];
  readonly providerKeyByConnectionId: Map<string, string | null>;
}

async function buildAttributionLookupContext(
  trx: Knex.Transaction,
  tenant: string,
  result: MarketplaceContractItemReconciliationResult
): Promise<AttributionLookupContext> {
  let subjectConnectionId: string | null = null;
  if (result.provenance.subjectMappingId) {
    const subjectRow = await marketplaceCatalogTables(trx, tenant)
      .subjectMappings()
      .where({ subject_mapping_id: result.provenance.subjectMappingId })
      .select('connection_id')
      .first();
    subjectConnectionId = subjectRow?.connection_id ?? null;
  }

  const offerIds = Array.from(
    new Set(
      [
        result.provenance.supplierOfferId,
        result.lastGoodEvidence.price?.supplierOfferId ?? null,
      ].filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );
  const offerConnectionIdByOfferId = new Map<string, string | null>();
  if (offerIds.length > 0) {
    const offerRows = await marketplaceCatalogTables(trx, tenant)
      .supplierOffers()
      .whereIn('supplier_offer_id', offerIds)
      .select('supplier_offer_id', 'connection_id');
    for (const row of offerRows) {
      offerConnectionIdByOfferId.set(row.supplier_offer_id, row.connection_id ?? null);
    }
  }

  const obsIds = Array.from(
    new Set(
      [
        ...result.provenance.observationIds,
        result.lastGoodEvidence.quantity?.observationId ?? null,
      ].filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );
  let observations: Array<{
    observation_id: string;
    entity_family: string;
    connection_id: string;
    source_id: string;
  }> = [];
  if (obsIds.length > 0) {
    observations = (await marketplaceTables(trx, tenant)
      .observations()
      .whereIn('observation_id', obsIds)
      .orderBy('observation_id', 'asc')
      .select('observation_id', 'entity_family', 'connection_id', 'source_id')) as typeof observations;
  }

  const connectionIds = new Set<string>();
  if (subjectConnectionId) connectionIds.add(subjectConnectionId);
  for (const cid of offerConnectionIdByOfferId.values()) {
    if (cid) connectionIds.add(cid);
  }
  for (const obs of observations) {
    if (obs.connection_id) connectionIds.add(obs.connection_id);
  }

  const providerKeyByConnectionId = new Map<string, string | null>();
  for (const connectionId of connectionIds) {
    const connRow = await getMarketplaceConnection(trx, tenant, connectionId);
    providerKeyByConnectionId.set(connectionId, connRow?.provider_key ?? null);
  }

  return {
    subjectConnectionId,
    offerConnectionIdByOfferId,
    observations,
    providerKeyByConnectionId,
  };
}

function resolveAttributionForDraft(
  ctx: AttributionLookupContext,
  result: MarketplaceContractItemReconciliationResult,
  draft: ReconciliationIssueDraft
): ResolvedIssueAttribution {
  const effectiveOfferId =
    result.provenance.supplierOfferId ??
    result.lastGoodEvidence.price?.supplierOfferId ??
    null;

  let connectionId: string | null = null;
  let sourceId: string | null = null;

  const findObsByFamily = (families: readonly string[]) =>
    ctx.observations.find((o) => families.includes(o.entity_family)) ?? null;
  const findObsByConnection = (cid: string) =>
    ctx.observations.find((o) => o.connection_id === cid) ?? null;

  if (draft.scope === 'pricing') {
    if (effectiveOfferId) {
      connectionId = ctx.offerConnectionIdByOfferId.get(effectiveOfferId) ?? null;
    }
    if (!connectionId) {
      const offerObs = findObsByFamily(['offer', 'statement', 'subscription_term']);
      if (offerObs) {
        connectionId = offerObs.connection_id;
        sourceId = offerObs.source_id;
      }
    }
    if (!connectionId && ctx.subjectConnectionId) {
      connectionId = ctx.subjectConnectionId;
    }
  } else if (draft.details.evidenceKind === 'procurement') {
    const procObs = findObsByFamily(['subscription_term']);
    if (procObs) {
      connectionId = procObs.connection_id;
      sourceId = procObs.source_id;
    } else if (ctx.subjectConnectionId) {
      connectionId = ctx.subjectConnectionId;
    } else if (effectiveOfferId) {
      connectionId = ctx.offerConnectionIdByOfferId.get(effectiveOfferId) ?? null;
    }
  } else {
    if (ctx.subjectConnectionId) {
      connectionId = ctx.subjectConnectionId;
      const matchingObs = findObsByConnection(ctx.subjectConnectionId);
      if (matchingObs) {
        sourceId = matchingObs.source_id;
      }
    }
    if (!connectionId && ctx.observations.length > 0) {
      connectionId = ctx.observations[0].connection_id;
      sourceId = ctx.observations[0].source_id;
    }
    if (!connectionId && effectiveOfferId) {
      connectionId = ctx.offerConnectionIdByOfferId.get(effectiveOfferId) ?? null;
    }
  }

  if (connectionId && !sourceId) {
    const matchingObs = findObsByConnection(connectionId);
    if (matchingObs) {
      sourceId = matchingObs.source_id;
    }
  }

  const providerKey = connectionId
    ? (ctx.providerKeyByConnectionId.get(connectionId) ?? null)
    : null;

  return {
    providerKey,
    connectionId,
    sourceId,
    supplierOfferId: effectiveOfferId,
  };
}

// ── Transactional Reconciliation Issue Sync (F022 + S14 Seam) ────────────────

export interface SyncReconciliationIssuesForResultInput {
  readonly result: MarketplaceContractItemReconciliationResult;
  readonly occurredAt?: Date | string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface SyncReconciliationIssuesResult {
  readonly tenant: string;
  readonly bindingId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly reconciliationResult: MarketplaceContractItemReconciliationResult;
  readonly openedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly reopenedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly refreshedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly resolvedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly activeIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly openedTransitions: readonly MarketplaceIssueOpenedTransition[];
  readonly committedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

/**
 * Synchronize durable reconciliation issues and append-only transition history
 * for a single S8 `MarketplaceContractItemReconciliationResult`.
 *
 * - Opens new actionable variances (`opened`, `transitioned_into_open = true`).
 * - Refreshes persistent `open` and `acknowledged` issues in place (updating
 *   `occurrence_count`, `last_occurred_at`, evidence, and hold snapshot) while
 *   preserving status (`acknowledged` stays `acknowledged` and never reopens).
 * - Resolves previously `open` or `acknowledged` issues whose variances cleared.
 * - Reopens previously `resolved` issues when the actionable variance recurs
 *   (preserving original `first_occurred_at`, incrementing `reopen_count`,
 *   recording `reopened` with `transitioned_into_open = true`).
 * - Invokes `onIssueOpenedTransition` inside the exact same DB transaction so
 *   S14 can commit durable workflow occurrences atomically.
 */
export async function syncReconciliationIssuesForResult(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: SyncReconciliationIssuesForResultInput
): Promise<SyncReconciliationIssuesResult> {
  const { result } = input;
  if (result.tenant !== tenant) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_input',
      `Reconciliation result tenant "${result.tenant}" does not match target tenant "${tenant}".`
    );
  }

  const period = assertReconciliationIssuePeriod(result.periodStart, result.periodEnd);
  const occurredAtIso =
    input.occurredAt != null
      ? parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso
      : new Date().toISOString();
  const resolutionKind = assertReconciliationAutoResolutionKind(
    input.resolutionKind ?? 'reconciliation_cleared'
  );
  const actor =
    input.actor != null && input.actor.trim().length > 0 ? input.actor.trim() : null;

  return runInTransaction(conn, async (trx) => {
    await acquireReconciliationIssueScopeLock(trx, tenant, {
      bindingId: result.bindingId,
      periodStartIso: period.startIso,
      periodEndIso: period.endIso,
    });

    const tables = marketplaceReconciliationIssueTables(trx, tenant);
    const existingRows = await tables
      .issues()
      .where({
        binding_id: result.bindingId,
        period_start: period.startIso,
        period_end: period.endIso,
      })
      .orderBy('issue_id', 'asc')
      .forUpdate();

    const plan = evaluateReconciliationIssueSyncPure({
      result,
      existingIssues: existingRows.map(rowToExistingSnapshot),
      occurredAt: occurredAtIso,
      resolutionKind,
      resolutionReason: input.resolutionReason,
      actor,
    });

    const needsAttribution =
      plan.toOpen.length > 0 || plan.toReopen.length > 0 || plan.toRefresh.length > 0;
    const attributionCtx = needsAttribution
      ? await buildAttributionLookupContext(trx, tenant, result)
      : null;

    const openedIssues: MarketplaceReconciliationIssueRow[] = [];
    const reopenedIssues: MarketplaceReconciliationIssueRow[] = [];
    const refreshedIssues: MarketplaceReconciliationIssueRow[] = [];
    const resolvedIssues: MarketplaceReconciliationIssueRow[] = [];
    const openedTransitions: MarketplaceIssueOpenedTransition[] = [];
    const committedOccurrences: MarketplaceWorkflowOccurrenceRow[] = [];

    const nowIso = new Date().toISOString();

    // 1. Open new issues
    for (const item of plan.toOpen) {
      const attr = resolveAttributionForDraft(attributionCtx!, result, item.draft);
      let insertedIssue: MarketplaceReconciliationIssueRow;
      try {
        const [row] = await tables
          .issues()
          .insert({
            tenant,
            issue_fingerprint: item.draft.issueFingerprint,
            binding_id: result.bindingId,
            client_id: result.clientId,
            client_contract_id: result.clientContractId,
            contract_line_id: result.contractLineId,
            service_id: result.serviceId,
            config_id: result.configId,
            subject_mapping_id: result.provenance.subjectMappingId,
            supplier_offer_id: attr.supplierOfferId,
            provider_key: attr.providerKey,
            connection_id: attr.connectionId,
            source_id: attr.sourceId,
            period_start: period.startIso,
            period_end: period.endIso,
            measure: result.measure,
            unit_of_measure: result.unitOfMeasure,
            issue_code: item.draft.issueCode,
            severity: item.draft.severity,
            scope: item.draft.scope,
            summary: item.draft.summary,
            details: JSON.stringify(item.draft.details) as unknown as Record<
              string,
              unknown
            >,
            evidence_refs: JSON.stringify(item.draft.evidenceRefs) as unknown as string[],
            provenance: JSON.stringify(item.draft.provenance) as unknown as Record<
              string,
              unknown
            >,
            last_good_evidence: JSON.stringify(
              item.draft.lastGoodEvidence
            ) as unknown as Record<string, unknown>,
            affects_quantity_mutation: item.draft.affectsQuantityMutation,
            affects_derived_charge: item.draft.affectsDerivedCharge,
            blocks_billing: item.draft.blocksBilling,
            status: 'open',
            first_occurred_at: item.occurredAt,
            opened_at: item.occurredAt,
            last_occurred_at: item.occurredAt,
            occurrence_count: 1,
            reopen_count: 0,
            acknowledged_at: null,
            acknowledged_by: null,
            acknowledged_reason: null,
            resolved_at: null,
            resolved_by: null,
            resolution_kind: null,
            resolution_reason: null,
            created_at: nowIso,
            updated_at: nowIso,
          })
          .returning('*');
        insertedIssue = row;
      } catch (error) {
        mapPgConstraintError(error);
      }

      const [historyRow] = await tables
        .history()
        .insert({
          tenant,
          issue_id: insertedIssue.issue_id,
          sequence_number: 1,
          event_type: 'opened',
          from_status: null,
          to_status: 'open',
          transitioned_into_open: true,
          actor,
          reason: item.reason,
          resolution_kind: null,
          evidence_refs: JSON.stringify(item.draft.evidenceRefs) as unknown as string[],
          details: JSON.stringify(item.draft.details) as unknown as Record<
            string,
            unknown
          >,
          occurred_at: item.occurredAt,
          created_at: nowIso,
        })
        .returning('*');

      const transition = buildOpenedTransition(insertedIssue, historyRow, 'opened');
      const { occurrence } = await recordIssueOpenedOccurrenceInTransaction(
        trx,
        transition
      );
      if (input.onIssueOpenedTransition) {
        await input.onIssueOpenedTransition(trx, transition);
      }

      openedIssues.push(insertedIssue);
      openedTransitions.push(transition);
      committedOccurrences.push(occurrence);
    }

    // 2. Reopen resolved issues on recurrence (preserving original first_occurred_at)
    for (const item of plan.toReopen) {
      const attr = resolveAttributionForDraft(attributionCtx!, result, item.draft);
      const [updatedIssue] = await tables
        .issues()
        .where({ issue_id: item.existingIssueId })
        .update({
          subject_mapping_id: result.provenance.subjectMappingId,
          supplier_offer_id: attr.supplierOfferId,
          provider_key: attr.providerKey,
          connection_id: attr.connectionId,
          source_id: attr.sourceId,
          severity: item.draft.severity,
          scope: item.draft.scope,
          summary: item.draft.summary,
          details: JSON.stringify(item.draft.details) as unknown as Record<
            string,
            unknown
          >,
          evidence_refs: JSON.stringify(item.draft.evidenceRefs) as unknown as string[],
          provenance: JSON.stringify(item.draft.provenance) as unknown as Record<
            string,
            unknown
          >,
          last_good_evidence: JSON.stringify(
            item.draft.lastGoodEvidence
          ) as unknown as Record<string, unknown>,
          affects_quantity_mutation: item.draft.affectsQuantityMutation,
          affects_derived_charge: item.draft.affectsDerivedCharge,
          blocks_billing: item.draft.blocksBilling,
          status: 'open',
          // first_occurred_at intentionally preserved (immutable once opened)
          opened_at: item.occurredAt,
          last_occurred_at: item.occurredAt,
          occurrence_count: item.nextOccurrenceCount,
          reopen_count: item.nextReopenCount,
          acknowledged_at: null,
          acknowledged_by: null,
          acknowledged_reason: null,
          resolved_at: null,
          resolved_by: null,
          resolution_kind: null,
          resolution_reason: null,
          updated_at: nowIso,
        })
        .returning('*');

      const nextSeq = await getNextHistorySequenceNumber(
        trx,
        tenant,
        updatedIssue.issue_id
      );
      const [historyRow] = await tables
        .history()
        .insert({
          tenant,
          issue_id: updatedIssue.issue_id,
          sequence_number: nextSeq,
          event_type: 'reopened',
          from_status: 'resolved',
          to_status: 'open',
          transitioned_into_open: true,
          actor,
          reason: item.reason,
          resolution_kind: null,
          evidence_refs: JSON.stringify(item.draft.evidenceRefs) as unknown as string[],
          details: JSON.stringify(item.draft.details) as unknown as Record<
            string,
            unknown
          >,
          occurred_at: item.occurredAt,
          created_at: nowIso,
        })
        .returning('*');

      const transition = buildOpenedTransition(updatedIssue, historyRow, 'reopened');
      const { occurrence } = await recordIssueOpenedOccurrenceInTransaction(
        trx,
        transition
      );
      if (input.onIssueOpenedTransition) {
        await input.onIssueOpenedTransition(trx, transition);
      }

      reopenedIssues.push(updatedIssue);
      openedTransitions.push(transition);
      committedOccurrences.push(occurrence);
    }

    // 3. Refresh persistent `open` or `acknowledged` issues (no transition emitted)
    for (const item of plan.toRefresh) {
      const attr = resolveAttributionForDraft(attributionCtx!, result, item.draft);
      const [updatedIssue] = await tables
        .issues()
        .where({ issue_id: item.existingIssueId })
        .update({
          subject_mapping_id: result.provenance.subjectMappingId,
          supplier_offer_id: attr.supplierOfferId,
          provider_key: attr.providerKey,
          connection_id: attr.connectionId,
          source_id: attr.sourceId,
          severity: item.draft.severity,
          scope: item.draft.scope,
          summary: item.draft.summary,
          details: JSON.stringify(item.draft.details) as unknown as Record<
            string,
            unknown
          >,
          evidence_refs: JSON.stringify(item.draft.evidenceRefs) as unknown as string[],
          provenance: JSON.stringify(item.draft.provenance) as unknown as Record<
            string,
            unknown
          >,
          last_good_evidence: JSON.stringify(
            item.draft.lastGoodEvidence
          ) as unknown as Record<string, unknown>,
          affects_quantity_mutation: item.draft.affectsQuantityMutation,
          affects_derived_charge: item.draft.affectsDerivedCharge,
          blocks_billing: item.draft.blocksBilling,
          last_occurred_at: item.occurredAt,
          occurrence_count: item.nextOccurrenceCount,
          updated_at: nowIso,
        })
        .returning('*');

      refreshedIssues.push(updatedIssue);
    }

    // 4. Auto-resolve cleared `open` or `acknowledged` issues
    for (const item of plan.toResolve) {
      const [updatedIssue] = await tables
        .issues()
        .where({ issue_id: item.existingIssueId })
        .update({
          status: 'resolved',
          acknowledged_at: null,
          acknowledged_by: null,
          acknowledged_reason: null,
          resolved_at: item.occurredAt,
          resolved_by: item.actor,
          resolution_kind: item.resolutionKind,
          resolution_reason: item.reason,
          updated_at: nowIso,
        })
        .returning('*');

      const nextSeq = await getNextHistorySequenceNumber(
        trx,
        tenant,
        updatedIssue.issue_id
      );
      await tables.history().insert({
        tenant,
        issue_id: updatedIssue.issue_id,
        sequence_number: nextSeq,
        event_type: 'resolved',
        from_status: item.transition.fromStatus,
        to_status: 'resolved',
        transitioned_into_open: false,
        actor: item.actor,
        reason: item.reason,
        resolution_kind: item.resolutionKind,
        evidence_refs: JSON.stringify(
          result.provenance.evidenceRefs
        ) as unknown as string[],
        details: JSON.stringify({
          outcomeCategory: result.outcomeCategory,
          eligibleForBilling: result.holdDecision.eligibleForBilling,
          resolutionKind: item.resolutionKind,
        }) as unknown as Record<string, unknown>,
        occurred_at: item.occurredAt,
        created_at: nowIso,
      });

      resolvedIssues.push(updatedIssue);
    }

    const activeIssues = [...openedIssues, ...reopenedIssues, ...refreshedIssues].sort(
      (a, b) => a.issue_fingerprint.localeCompare(b.issue_fingerprint)
    );

    return {
      tenant,
      bindingId: result.bindingId,
      periodStart: period.startIso,
      periodEnd: period.endIso,
      reconciliationResult: result,
      openedIssues,
      reopenedIssues,
      refreshedIssues,
      resolvedIssues,
      activeIssues,
      openedTransitions,
      committedOccurrences,
    };
  });
}

export interface SyncReconciliationIssuesForBindingInput {
  readonly bindingId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly occurredAt?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

/**
 * Reconcile a single contract-item binding over `[periodStart, periodEnd)` via
 * S8 and atomically synchronize its durable reconciliation issues + history.
 */
export async function syncReconciliationIssuesForBinding(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: SyncReconciliationIssuesForBindingInput
): Promise<SyncReconciliationIssuesResult> {
  const bindingId = assertIssueNonEmptyString(input.bindingId, 'bindingId');
  assertReconciliationIssuePeriod(input.periodStart, input.periodEnd);

  return runInTransaction(conn, async (trx) => {
    let result: MarketplaceContractItemReconciliationResult;
    try {
      result = await reconcileContractItemBindingForPeriod(trx, tenant, {
        bindingId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        asOf: input.asOf,
        asOfNow: input.asOfNow,
        fundingMeasures: input.fundingMeasures,
        targetCurrencyCode: input.targetCurrencyCode,
      });
    } catch (error) {
      if (
        error instanceof MarketplaceContractBindingError &&
        error.code === 'binding_not_found'
      ) {
        throw new MarketplaceReconciliationIssueError(
          'binding_not_found',
          error.message
        );
      }
      throw error;
    }

    return syncReconciliationIssuesForResult(trx, tenant, {
      result,
      occurredAt: input.occurredAt,
      resolutionKind: input.resolutionKind,
      resolutionReason: input.resolutionReason,
      actor: input.actor,
      onIssueOpenedTransition: input.onIssueOpenedTransition,
    });
  });
}

export interface SyncReconciliationIssuesForClientPeriodInput {
  readonly clientId: string;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly occurredAt?: Date | string;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
  readonly resolutionKind?: MarketplaceReconciliationAutoResolutionKind;
  readonly resolutionReason?: string | null;
  readonly actor?: string | null;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface SyncClientReconciliationIssuesResult {
  readonly tenant: string;
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly bindingCount: number;
  readonly bindingResults: readonly SyncReconciliationIssuesResult[];
  readonly openedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly reopenedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly refreshedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly resolvedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly openedTransitions: readonly MarketplaceIssueOpenedTransition[];
  readonly committedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

/**
 * Reconcile all active bindings for a client over `[periodStart, periodEnd)`
 * and synchronize durable reconciliation issues deterministically (sorted by
 * `bindingId ASC` to guarantee consistent lock order).
 */
export async function syncReconciliationIssuesForClientPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: SyncReconciliationIssuesForClientPeriodInput
): Promise<SyncClientReconciliationIssuesResult> {
  const clientId = assertIssueNonEmptyString(input.clientId, 'clientId');
  const period = assertReconciliationIssuePeriod(input.periodStart, input.periodEnd);
  const occurredAtIso =
    input.occurredAt != null
      ? parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso
      : new Date().toISOString();

  return runInTransaction(conn, async (trx) => {
    const summary = await reconcileClientBindingsForPeriod(trx, tenant, {
      clientId,
      periodStart: period.startIso,
      periodEnd: period.endIso,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      asOf: input.asOf,
      asOfNow: input.asOfNow,
      fundingMeasures: input.fundingMeasures,
      targetCurrencyCode: input.targetCurrencyCode,
    });

    const sortedResults = [...summary.results].sort((a, b) =>
      a.bindingId.localeCompare(b.bindingId)
    );

    const bindingResults: SyncReconciliationIssuesResult[] = [];
    const openedIssues: MarketplaceReconciliationIssueRow[] = [];
    const reopenedIssues: MarketplaceReconciliationIssueRow[] = [];
    const refreshedIssues: MarketplaceReconciliationIssueRow[] = [];
    const resolvedIssues: MarketplaceReconciliationIssueRow[] = [];
    const openedTransitions: MarketplaceIssueOpenedTransition[] = [];
    const committedOccurrences: MarketplaceWorkflowOccurrenceRow[] = [];

    for (const recResult of sortedResults) {
      const synced = await syncReconciliationIssuesForResult(trx, tenant, {
        result: recResult,
        occurredAt: occurredAtIso,
        resolutionKind: input.resolutionKind,
        resolutionReason: input.resolutionReason,
        actor: input.actor,
        onIssueOpenedTransition: input.onIssueOpenedTransition,
      });
      bindingResults.push(synced);
      openedIssues.push(...synced.openedIssues);
      reopenedIssues.push(...synced.reopenedIssues);
      refreshedIssues.push(...synced.refreshedIssues);
      resolvedIssues.push(...synced.resolvedIssues);
      openedTransitions.push(...synced.openedTransitions);
      committedOccurrences.push(...synced.committedOccurrences);
    }

    return {
      tenant,
      clientId,
      periodStart: period.startIso,
      periodEnd: period.endIso,
      bindingCount: sortedResults.length,
      bindingResults,
      openedIssues,
      reopenedIssues,
      refreshedIssues,
      resolvedIssues,
      openedTransitions,
      committedOccurrences,
    };
  });
}

// ── Operator Actions: Acknowledge, Resolve, Reopen ───────────────────────────

export interface AcknowledgeReconciliationIssueInput {
  readonly issueId: string;
  readonly actor: string;
  readonly reason: string;
  readonly occurredAt?: Date | string;
}

export interface OperatorIssueTransitionResult {
  readonly issue: MarketplaceReconciliationIssueRow;
  readonly historyEntry: MarketplaceReconciliationIssueHistoryRow;
}

/**
 * Acknowledge an `open` reconciliation issue with an operator actor and reason.
 *
 * Hard Invariant (PRD §5, F022, T009):
 * Acknowledgement ONLY records operator visibility/disposition on the issue and
 * its history ledger. It NEVER supplies missing cost, mutates pricing/mapping/
 * contract state, clears S8 billing holds, or authorizes a charge.
 */
export async function acknowledgeReconciliationIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: AcknowledgeReconciliationIssueInput
): Promise<OperatorIssueTransitionResult> {
  const issueId = assertIssueNonEmptyString(input.issueId, 'issueId');
  const actor = assertIssueActor(input.actor, 'actor');
  const reason = assertIssueReason(input.reason, 'reason');
  const occurredAtIso =
    input.occurredAt != null
      ? parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso
      : new Date().toISOString();

  return runInTransaction(conn, async (trx) => {
    const tables = marketplaceReconciliationIssueTables(trx, tenant);
    const located = await tables.issues().where({ issue_id: issueId }).first();
    if (!located) {
      throw new MarketplaceReconciliationIssueError(
        'issue_not_found',
        `Reconciliation issue "${issueId}" was not found in tenant.`
      );
    }

    await acquireReconciliationIssueScopeLock(trx, tenant, {
      bindingId: located.binding_id,
      periodStartIso: toIsoString(located.period_start),
      periodEndIso: toIsoString(located.period_end),
    });

    const existing = await tables
      .issues()
      .where({ issue_id: issueId })
      .forUpdate()
      .first();
    if (!existing) {
      throw new MarketplaceReconciliationIssueError(
        'issue_not_found',
        `Reconciliation issue "${issueId}" was not found in tenant.`
      );
    }

    validateIssueStatusTransitionPure(existing.status, 'acknowledged');

    const nowIso = new Date().toISOString();
    const [updated] = await tables
      .issues()
      .where({ issue_id: issueId })
      .update({
        status: 'acknowledged',
        acknowledged_at: occurredAtIso,
        acknowledged_by: actor,
        acknowledged_reason: reason,
        updated_at: nowIso,
      })
      .returning('*');

    const nextSeq = await getNextHistorySequenceNumber(trx, tenant, issueId);
    const [historyEntry] = await tables
      .history()
      .insert({
        tenant,
        issue_id: issueId,
        sequence_number: nextSeq,
        event_type: 'acknowledged',
        from_status: 'open',
        to_status: 'acknowledged',
        transitioned_into_open: false,
        actor,
        reason,
        resolution_kind: null,
        evidence_refs: JSON.stringify(
          asStringArray(existing.evidence_refs)
        ) as unknown as string[],
        details: JSON.stringify({
          blocksBilling: existing.blocks_billing,
          affectsDerivedCharge: existing.affects_derived_charge,
          affectsQuantityMutation: existing.affects_quantity_mutation,
        }) as unknown as Record<string, unknown>,
        occurred_at: occurredAtIso,
        created_at: nowIso,
      })
      .returning('*');

    return { issue: updated, historyEntry };
  });
}

export interface ResolveReconciliationIssueInput {
  readonly issueId: string;
  readonly actor: string;
  readonly reason: string;
  readonly occurredAt?: Date | string;
}

/**
 * Operator-resolve an `open` or `acknowledged` reconciliation issue with
 * `resolution_kind = 'operator_resolved'`. If the underlying evidence defect
 * remains on the next reconciliation replay, sync cleanly reopens the issue.
 */
export async function resolveReconciliationIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ResolveReconciliationIssueInput
): Promise<OperatorIssueTransitionResult> {
  const issueId = assertIssueNonEmptyString(input.issueId, 'issueId');
  const actor = assertIssueActor(input.actor, 'actor');
  const reason = assertIssueReason(input.reason, 'reason');
  const occurredAtIso =
    input.occurredAt != null
      ? parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso
      : new Date().toISOString();

  return runInTransaction(conn, async (trx) => {
    const tables = marketplaceReconciliationIssueTables(trx, tenant);
    const located = await tables.issues().where({ issue_id: issueId }).first();
    if (!located) {
      throw new MarketplaceReconciliationIssueError(
        'issue_not_found',
        `Reconciliation issue "${issueId}" was not found in tenant.`
      );
    }

    await acquireReconciliationIssueScopeLock(trx, tenant, {
      bindingId: located.binding_id,
      periodStartIso: toIsoString(located.period_start),
      periodEndIso: toIsoString(located.period_end),
    });

    const existing = await tables
      .issues()
      .where({ issue_id: issueId })
      .forUpdate()
      .first();
    if (!existing) {
      throw new MarketplaceReconciliationIssueError(
        'issue_not_found',
        `Reconciliation issue "${issueId}" was not found in tenant.`
      );
    }

    const transition = validateIssueStatusTransitionPure(existing.status, 'resolved');

    const nowIso = new Date().toISOString();
    const [updated] = await tables
      .issues()
      .where({ issue_id: issueId })
      .update({
        status: 'resolved',
        acknowledged_at: null,
        acknowledged_by: null,
        acknowledged_reason: null,
        resolved_at: occurredAtIso,
        resolved_by: actor,
        resolution_kind: 'operator_resolved',
        resolution_reason: reason,
        updated_at: nowIso,
      })
      .returning('*');

    const nextSeq = await getNextHistorySequenceNumber(trx, tenant, issueId);
    const [historyEntry] = await tables
      .history()
      .insert({
        tenant,
        issue_id: issueId,
        sequence_number: nextSeq,
        event_type: 'resolved',
        from_status: transition.fromStatus,
        to_status: 'resolved',
        transitioned_into_open: false,
        actor,
        reason,
        resolution_kind: 'operator_resolved',
        evidence_refs: JSON.stringify(
          asStringArray(existing.evidence_refs)
        ) as unknown as string[],
        details: JSON.stringify({
          resolutionKind: 'operator_resolved',
        }) as unknown as Record<string, unknown>,
        occurred_at: occurredAtIso,
        created_at: nowIso,
      })
      .returning('*');

    return { issue: updated, historyEntry };
  });
}

export interface ReopenReconciliationIssueInput {
  readonly issueId: string;
  readonly actor?: string | null;
  readonly reason: string;
  readonly occurredAt?: Date | string;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface ReopenReconciliationIssueResult
  extends OperatorIssueTransitionResult {
  readonly openedTransition: MarketplaceIssueOpenedTransition;
  readonly committedOccurrence: MarketplaceWorkflowOccurrenceRow;
}

/**
 * Reopen a `resolved` reconciliation issue, preserving original
 * `first_occurred_at`, incrementing `reopen_count` and `occurrence_count`,
 * appending a `reopened` history entry (`transitioned_into_open = true`), and
 * invoking the optional transactional S14 hook.
 */
export async function reopenReconciliationIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReopenReconciliationIssueInput
): Promise<ReopenReconciliationIssueResult> {
  const issueId = assertIssueNonEmptyString(input.issueId, 'issueId');
  const actor =
    input.actor !== undefined && input.actor !== null
      ? assertIssueActor(input.actor, 'actor')
      : null;
  const reason = assertIssueReason(input.reason, 'reason');
  const occurredAtIso =
    input.occurredAt != null
      ? parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso
      : new Date().toISOString();

  return runInTransaction(conn, async (trx) => {
    const tables = marketplaceReconciliationIssueTables(trx, tenant);
    const located = await tables.issues().where({ issue_id: issueId }).first();
    if (!located) {
      throw new MarketplaceReconciliationIssueError(
        'issue_not_found',
        `Reconciliation issue "${issueId}" was not found in tenant.`
      );
    }

    await acquireReconciliationIssueScopeLock(trx, tenant, {
      bindingId: located.binding_id,
      periodStartIso: toIsoString(located.period_start),
      periodEndIso: toIsoString(located.period_end),
    });

    const existing = await tables
      .issues()
      .where({ issue_id: issueId })
      .forUpdate()
      .first();
    if (!existing) {
      throw new MarketplaceReconciliationIssueError(
        'issue_not_found',
        `Reconciliation issue "${issueId}" was not found in tenant.`
      );
    }

    validateIssueStatusTransitionPure(existing.status, 'reopened');

    const nowIso = new Date().toISOString();
    const [updated] = await tables
      .issues()
      .where({ issue_id: issueId })
      .update({
        status: 'open',
        // first_occurred_at intentionally preserved
        opened_at: occurredAtIso,
        last_occurred_at: occurredAtIso,
        occurrence_count: Number(existing.occurrence_count) + 1,
        reopen_count: Number(existing.reopen_count) + 1,
        acknowledged_at: null,
        acknowledged_by: null,
        acknowledged_reason: null,
        resolved_at: null,
        resolved_by: null,
        resolution_kind: null,
        resolution_reason: null,
        updated_at: nowIso,
      })
      .returning('*');

    const nextSeq = await getNextHistorySequenceNumber(trx, tenant, issueId);
    const [historyEntry] = await tables
      .history()
      .insert({
        tenant,
        issue_id: issueId,
        sequence_number: nextSeq,
        event_type: 'reopened',
        from_status: 'resolved',
        to_status: 'open',
        transitioned_into_open: true,
        actor,
        reason,
        resolution_kind: null,
        evidence_refs: JSON.stringify(
          asStringArray(existing.evidence_refs)
        ) as unknown as string[],
        details: JSON.stringify({
          reopenCount: Number(updated.reopen_count),
        }) as unknown as Record<string, unknown>,
        occurred_at: occurredAtIso,
        created_at: nowIso,
      })
      .returning('*');

    const openedTransition = buildOpenedTransition(updated, historyEntry, 'reopened');
    const { occurrence: committedOccurrence } =
      await recordIssueOpenedOccurrenceInTransaction(trx, openedTransition);
    if (input.onIssueOpenedTransition) {
      await input.onIssueOpenedTransition(trx, openedTransition);
    }

    return { issue: updated, historyEntry, openedTransition, committedOccurrence };
  });
}

// ── Targeted Mapping-Repair Re-Evaluation (F022, T009) ───────────────────────

export interface FindAffectedBindingsForMappingRepairInput {
  readonly target: MappingRepairTarget;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  /** Evaluation instant used for derived-pricing offer checks; defaults to `periodEnd - 1ms`. */
  readonly asOf?: Date | string;
}

async function resolveSubjectMappingAffectedBindings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  subjectMappingId: string,
  periodStartIso: string,
  periodEndIso: string
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  const subject = await marketplaceCatalogTables(conn, tenant)
    .subjectMappings()
    .where({ subject_mapping_id: subjectMappingId })
    .first();
  if (!subject) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_repair_target',
      `Subject mapping "${subjectMappingId}" was not found in tenant.`
    );
  }

  const subjectIds = new Set<string>([subjectMappingId]);

  // If this is a subscription_term mapping funding one or more pools, also include
  // bindings referencing those pools.
  const fundingLinks = await marketplacePoolAllocationTables(conn, tenant)
    .poolFundingLinks()
    .where({
      subscription_subject_mapping_id: subjectMappingId,
      status: 'active',
    })
    .andWhere('effective_start', '<', periodEndIso)
    .andWhere((qb) =>
      qb.whereNull('effective_end').orWhere('effective_end', '>', periodStartIso)
    )
    .select('pool_subject_mapping_id');

  for (const link of fundingLinks) {
    subjectIds.add(link.pool_subject_mapping_id);
  }

  const results: MarketplaceContractItemBindingWithClientRow[] = [];
  for (const id of subjectIds) {
    const matched = await listContractItemBindings(conn, tenant, {
      subjectMappingId: id,
      status: 'active',
      periodStart: periodStartIso,
      periodEnd: periodEndIso,
    });
    results.push(...matched);
  }
  return results;
}

async function resolvePoolAllocationAffectedBindings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  poolSubjectMappingId: string,
  affectedClientIds: readonly string[] | undefined,
  periodStartIso: string,
  periodEndIso: string
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  const pool = await marketplaceCatalogTables(conn, tenant)
    .subjectMappings()
    .where({ subject_mapping_id: poolSubjectMappingId })
    .first();
  if (!pool || pool.subject_family !== 'pool') {
    throw new MarketplaceReconciliationIssueError(
      'invalid_repair_target',
      `Pool subject mapping "${poolSubjectMappingId}" was not found or is not a pool in tenant.`
    );
  }

  const bindings = await listContractItemBindings(conn, tenant, {
    subjectMappingId: poolSubjectMappingId,
    status: 'active',
    periodStart: periodStartIso,
    periodEnd: periodEndIso,
  });

  if (affectedClientIds === undefined) {
    return bindings;
  }
  const clientFilter = new Set<string>(affectedClientIds);
  return bindings.filter((b) => clientFilter.has(b.client_id));
}

async function resolveSupplierOfferAffectedBindings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  supplierOfferId: string,
  periodStartIso: string,
  periodEndIso: string,
  asOfIso: string
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  const offer = await getSupplierOffer(conn, tenant, supplierOfferId);
  if (!offer) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_repair_target',
      `Supplier offer "${supplierOfferId}" was not found in tenant.`
    );
  }

  const byId = new Map<string, MarketplaceContractItemBindingWithClientRow>();

  // 1. Bindings directly pinned to this supplier_offer_id are always included.
  const directBindings = await listContractItemBindings(conn, tenant, {
    supplierOfferId,
    status: 'active',
    periodStart: periodStartIso,
    periodEnd: periodEndIso,
  });
  for (const b of directBindings) {
    byId.set(b.binding_id, b);
  }

  // 2. Collect unpinned (`supplier_offer_id IS NULL`) candidate active bindings
  //    from active S6 pricing policy assignments referencing this offer AND
  //    from the offer's mapped `service_id`, then evaluate effective pricing
  //    precedence at `asOfIso` (aligned with S8 `readPricingEvidenceForBinding`).
  const candidates = new Map<string, MarketplaceContractItemBindingWithClientRow>();
  const addCandidate = (b: MarketplaceContractItemBindingWithClientRow) => {
    if (byId.has(b.binding_id) || candidates.has(b.binding_id)) return;
    if (b.supplier_offer_id !== null) return;
    candidates.set(b.binding_id, b);
  };

  const offerAssignments = await marketplacePricingTables(conn, tenant)
    .assignments()
    .where({
      supplier_offer_id: supplierOfferId,
      status: 'active',
    })
    .andWhere('effective_start', '<', periodEndIso)
    .andWhere((qb) =>
      qb.whereNull('effective_end').orWhere('effective_end', '>', periodStartIso)
    );

  for (const assignment of offerAssignments) {
    if (assignment.scope_kind === 'contract_item') {
      const matched = await listContractItemBindings(conn, tenant, {
        clientContractId: assignment.client_contract_id ?? undefined,
        contractLineId: assignment.contract_line_id ?? undefined,
        serviceId: assignment.service_id,
        ...(assignment.config_id !== null ? { configId: assignment.config_id } : {}),
        status: 'active',
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
      });
      for (const b of matched) {
        addCandidate(b);
      }
    } else if (assignment.scope_kind === 'product') {
      const matched = await listContractItemBindings(conn, tenant, {
        serviceId: assignment.service_id,
        status: 'active',
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
      });
      for (const b of matched) {
        addCandidate(b);
      }
    }
  }

  if (offer.service_id) {
    const serviceBindings = await listContractItemBindings(conn, tenant, {
      serviceId: offer.service_id,
      status: 'active',
      periodStart: periodStartIso,
      periodEnd: periodEndIso,
    });
    for (const b of serviceBindings) {
      addCandidate(b);
    }
  }

  for (const b of candidates.values()) {
    const effectivePricing = await resolveEffectivePricingAssignment(conn, tenant, {
      scopeKind: 'contract_item',
      serviceId: b.service_id,
      clientContractId: b.client_contract_id,
      contractLineId: b.contract_line_id,
      configId: b.config_id,
      asOf: asOfIso,
    });
    const effectiveOfferId =
      effectivePricing.assignment?.supplier_offer_id ??
      effectivePricing.inheritedProductAssignment?.supplier_offer_id ??
      null;
    const pricingMode =
      effectivePricing.assignment?.pricing_override_mode === 'fixed_rate'
        ? 'fixed_rate'
        : effectivePricing.policyVersion?.pricing_mode ?? 'catalog_price';
    const isDerived =
      pricingMode === 'markup' || pricingMode === 'target_margin';

    if (
      (isDerived &&
        (effectiveOfferId === supplierOfferId ||
          (effectiveOfferId === null && offer.service_id === b.service_id))) ||
      (b.quantity_authority === 'cost_only' && effectiveOfferId === supplierOfferId)
    ) {
      byId.set(b.binding_id, b);
    }
  }

  return Array.from(byId.values());
}

async function resolveMappingReviewAffectedBindings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  reviewId: string,
  periodStartIso: string,
  periodEndIso: string,
  asOfIso: string
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  const review: MarketplaceMappingReviewRow | undefined = await marketplaceCatalogTables(
    conn,
    tenant
  )
    .mappingReviews()
    .where({ review_id: reviewId })
    .first();

  if (!review) {
    throw new MarketplaceReconciliationIssueError(
      'invalid_repair_target',
      `Mapping review "${reviewId}" was not found in tenant.`
    );
  }

  const byId = new Map<string, MarketplaceContractItemBindingWithClientRow>();
  const addAll = (rows: readonly MarketplaceContractItemBindingWithClientRow[]) => {
    for (const r of rows) byId.set(r.binding_id, r);
  };

  if (review.subject_kind === 'offer') {
    if (review.supplier_offer_id) {
      addAll(
        await resolveSupplierOfferAffectedBindings(
          conn,
          tenant,
          review.supplier_offer_id,
          periodStartIso,
          periodEndIso,
          asOfIso
        )
      );
    } else if (
      review.resolved_target_kind === 'supplier_offer' &&
      review.resolved_target_id
    ) {
      addAll(
        await resolveSupplierOfferAffectedBindings(
          conn,
          tenant,
          review.resolved_target_id,
          periodStartIso,
          periodEndIso,
          asOfIso
        )
      );
    } else if (
      review.resolved_target_kind === 'product' &&
      review.resolved_target_id
    ) {
      const serviceBindings = await listContractItemBindings(conn, tenant, {
        serviceId: review.resolved_target_id,
        status: 'active',
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
      });
      for (const b of serviceBindings) {
        if (b.supplier_offer_id !== null) continue;
        const effectivePricing = await resolveEffectivePricingAssignment(conn, tenant, {
          scopeKind: 'contract_item',
          serviceId: b.service_id,
          clientContractId: b.client_contract_id,
          contractLineId: b.contract_line_id,
          configId: b.config_id,
          asOf: asOfIso,
        });
        const effectiveOfferId =
          effectivePricing.assignment?.supplier_offer_id ??
          effectivePricing.inheritedProductAssignment?.supplier_offer_id ??
          null;
        const pricingMode =
          effectivePricing.assignment?.pricing_override_mode === 'fixed_rate'
            ? 'fixed_rate'
            : effectivePricing.policyVersion?.pricing_mode ?? 'catalog_price';
        const isDerived =
          pricingMode === 'markup' || pricingMode === 'target_margin';
        if (effectiveOfferId === null && isDerived) {
          byId.set(b.binding_id, b);
        }
      }
    }
    return Array.from(byId.values());
  }

  if (review.subject_kind === 'subscription_term' || review.subject_kind === 'pool') {
    let subjectMappingId = review.subject_mapping_id;
    if (!subjectMappingId && review.connection_id && review.external_identity_id) {
      const subjectRow: MarketplaceSubjectMappingRow | undefined =
        await marketplaceCatalogTables(conn, tenant)
          .subjectMappings()
          .where({
            connection_id: review.connection_id,
            external_identity_id: review.external_identity_id,
          })
          .first();
      subjectMappingId = subjectRow?.subject_mapping_id ?? null;
    }
    if (subjectMappingId) {
      addAll(
        await resolveSubjectMappingAffectedBindings(
          conn,
          tenant,
          subjectMappingId,
          periodStartIso,
          periodEndIso
        )
      );
    }
    return Array.from(byId.values());
  }

  if (review.subject_kind === 'account') {
    const accountMapping = review.account_mapping_id
      ? await marketplaceCatalogTables(conn, tenant)
          .accountMappings()
          .where({ account_mapping_id: review.account_mapping_id })
          .first()
      : review.connection_id && review.account_scope && review.provider_namespace
        ? await marketplaceCatalogTables(conn, tenant)
            .accountMappings()
            .where({
              connection_id: review.connection_id,
              account_scope: review.account_scope,
              provider_namespace: review.provider_namespace,
            })
            .first()
        : undefined;

    const connectionId = accountMapping?.connection_id ?? review.connection_id;
    const accountScope = accountMapping?.account_scope ?? review.account_scope;
    const providerNamespace =
      accountMapping?.provider_namespace ?? review.provider_namespace;

    if (connectionId && accountScope && providerNamespace) {
      const scoped = tenantDb(conn, tenant);
      const subjectQuery = scoped.table('marketplace_subject_mappings as sm');
      scoped.tenantJoin(
        subjectQuery,
        'marketplace_external_identities as ei',
        'sm.external_identity_id',
        'ei.identity_id'
      );
      const subjectRows = (await subjectQuery
        .where('sm.connection_id', connectionId)
        .andWhere('ei.connection_id', connectionId)
        .andWhere('ei.account_scope', accountScope)
        .andWhere('ei.provider_namespace', providerNamespace)
        .select('sm.subject_mapping_id')) as Array<{ subject_mapping_id: string }>;

      for (const sr of subjectRows) {
        addAll(
          await resolveSubjectMappingAffectedBindings(
            conn,
            tenant,
            sr.subject_mapping_id,
            periodStartIso,
            periodEndIso
          )
        );
      }

      const offerRows = await marketplaceCatalogTables(conn, tenant)
        .supplierOffers()
        .where({
          connection_id: connectionId,
          account_scope: accountScope,
          provider_namespace: providerNamespace,
        })
        .select('supplier_offer_id');
      for (const or of offerRows) {
        addAll(
          await resolveSupplierOfferAffectedBindings(
            conn,
            tenant,
            or.supplier_offer_id,
            periodStartIso,
            periodEndIso,
            asOfIso
          )
        );
      }
    }

    if (accountMapping?.client_id) {
      const clientBindings = await listContractItemBindings(conn, tenant, {
        clientId: accountMapping.client_id,
        status: 'active',
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
      });
      if (connectionId) {
        for (const b of clientBindings) {
          if (b.subject_mapping_id) {
            const subj = await marketplaceCatalogTables(conn, tenant)
              .subjectMappings()
              .where({ subject_mapping_id: b.subject_mapping_id })
              .select('connection_id')
              .first();
            if (subj?.connection_id === connectionId) {
              byId.set(b.binding_id, b);
            }
          }
        }
      } else {
        addAll(clientBindings);
      }
    }
  }

  return Array.from(byId.values());
}

/**
 * Resolve the exact, deduplicated, deterministically sorted (`binding_id ASC`)
 * set of active contract-item bindings overlapping `[periodStart, periodEnd)`
 * that are impacted by a mapping/allocation/cost repair target.
 */
export async function findAffectedBindingsForMappingRepair(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: FindAffectedBindingsForMappingRepairInput
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  const target = validateMappingRepairTarget(input.target);
  const period = assertReconciliationIssuePeriod(input.periodStart, input.periodEnd);
  const asOfIso =
    input.asOf != null
      ? parseIssueTimestampMs(input.asOf, 'asOf').iso
      : new Date(period.endMs - 1).toISOString();

  let matched: MarketplaceContractItemBindingWithClientRow[];

  switch (target.kind) {
    case 'subject_mapping':
      matched = await resolveSubjectMappingAffectedBindings(
        conn,
        tenant,
        target.subjectMappingId,
        period.startIso,
        period.endIso
      );
      break;

    case 'pool_allocation':
      matched = await resolvePoolAllocationAffectedBindings(
        conn,
        tenant,
        target.poolSubjectMappingId,
        target.affectedClientIds,
        period.startIso,
        period.endIso
      );
      break;

    case 'supplier_offer':
      matched = await resolveSupplierOfferAffectedBindings(
        conn,
        tenant,
        target.supplierOfferId,
        period.startIso,
        period.endIso,
        asOfIso
      );
      break;

    case 'mapping_review':
      matched = await resolveMappingReviewAffectedBindings(
        conn,
        tenant,
        target.reviewId,
        period.startIso,
        period.endIso,
        asOfIso
      );
      break;

    case 'bindings': {
      const scoped = tenantDb(conn, tenant);
      const existingQuery = scoped.table('marketplace_contract_item_bindings as b');
      scoped.tenantJoin(
        existingQuery,
        'client_contracts as cc',
        'b.client_contract_id',
        'cc.client_contract_id'
      );
      const rows = (await existingQuery
        .whereIn('b.binding_id', [...target.bindingIds])
        .select(
          'b.*',
          'cc.client_id as client_id',
          'cc.contract_id as contract_id'
        )) as MarketplaceContractItemBindingWithClientRow[];

      const foundIds = new Set(rows.map((r) => r.binding_id));
      for (const requestedId of target.bindingIds) {
        if (!foundIds.has(requestedId)) {
          throw new MarketplaceReconciliationIssueError(
            'binding_not_found',
            `Contract-item binding "${requestedId}" was not found in tenant.`
          );
        }
      }

      matched = rows.filter((b) => {
        if (b.status !== 'active') return false;
        const startMs = parseIssueTimestampMs(b.effective_start, 'effective_start').ms;
        const endMs =
          b.effective_end != null
            ? parseIssueTimestampMs(b.effective_end, 'effective_end').ms
            : Number.POSITIVE_INFINITY;
        return startMs < period.endMs && endMs > period.startMs;
      });
      break;
    }
  }

  const deduped = new Map<string, MarketplaceContractItemBindingWithClientRow>();
  for (const row of matched) {
    deduped.set(row.binding_id, row);
  }
  return Array.from(deduped.values()).sort((a, b) =>
    a.binding_id.localeCompare(b.binding_id)
  );
}

export interface ReEvaluateAffectedBindingsAfterMappingRepairInput {
  readonly target: MappingRepairTarget;
  readonly periodStart: Date | string;
  readonly periodEnd: Date | string;
  readonly asOf?: Date | string;
  readonly asOfNow?: Date | string;
  readonly occurredAt?: Date | string;
  readonly actor?: string | null;
  readonly reason?: string | null;
  readonly fundingMeasures?: readonly string[];
  readonly targetCurrencyCode?: string;
  readonly onIssueOpenedTransition?: MarketplaceIssueOpenedTransitionHook;
}

export interface MappingRepairReEvaluationResult {
  readonly tenant: string;
  readonly target: MappingRepairTarget;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly evaluatedBindingIds: readonly string[];
  readonly bindingResults: readonly SyncReconciliationIssuesResult[];
  readonly openedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly reopenedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly refreshedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly resolvedIssues: readonly MarketplaceReconciliationIssueRow[];
  readonly openedTransitions: readonly MarketplaceIssueOpenedTransition[];
  readonly committedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

/**
 * Targeted mapping-repair re-evaluation (F022, T009).
 *
 * Resolves the exact affected bindings for `target`, re-runs S8 reconciliation
 * and S9 issue sync EXCLUSIVELY for those bindings with
 * `resolutionKind = 'mapping_repaired'`, and leaves all unaffected bindings
 * completely untouched.
 */
export async function reEvaluateAffectedBindingsAfterMappingRepair(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReEvaluateAffectedBindingsAfterMappingRepairInput
): Promise<MappingRepairReEvaluationResult> {
  const target = validateMappingRepairTarget(input.target);
  const period = assertReconciliationIssuePeriod(input.periodStart, input.periodEnd);
  const occurredAtIso =
    input.occurredAt != null
      ? parseIssueTimestampMs(input.occurredAt, 'occurredAt').iso
      : new Date().toISOString();
  const actor =
    input.actor != null && input.actor.trim().length > 0 ? input.actor.trim() : null;
  const reason =
    input.reason != null && input.reason.trim().length > 0
      ? input.reason.trim()
      : `Actionable variance cleared after ${target.kind} mapping repair.`;

  return runInTransaction(conn, async (trx) => {
    const affectedBindings = await findAffectedBindingsForMappingRepair(trx, tenant, {
      target,
      periodStart: period.startIso,
      periodEnd: period.endIso,
      asOf: input.asOf,
    });

    const evaluatedBindingIds: string[] = [];
    const bindingResults: SyncReconciliationIssuesResult[] = [];
    const openedIssues: MarketplaceReconciliationIssueRow[] = [];
    const reopenedIssues: MarketplaceReconciliationIssueRow[] = [];
    const refreshedIssues: MarketplaceReconciliationIssueRow[] = [];
    const resolvedIssues: MarketplaceReconciliationIssueRow[] = [];
    const openedTransitions: MarketplaceIssueOpenedTransition[] = [];
    const committedOccurrences: MarketplaceWorkflowOccurrenceRow[] = [];

    for (const binding of affectedBindings) {
      evaluatedBindingIds.push(binding.binding_id);
      const synced = await syncReconciliationIssuesForBinding(trx, tenant, {
        bindingId: binding.binding_id,
        periodStart: period.startIso,
        periodEnd: period.endIso,
        asOf: input.asOf,
        asOfNow: input.asOfNow,
        occurredAt: occurredAtIso,
        fundingMeasures: input.fundingMeasures,
        targetCurrencyCode: input.targetCurrencyCode,
        resolutionKind: 'mapping_repaired',
        resolutionReason: reason,
        actor,
        onIssueOpenedTransition: input.onIssueOpenedTransition,
      });
      bindingResults.push(synced);
      openedIssues.push(...synced.openedIssues);
      reopenedIssues.push(...synced.reopenedIssues);
      refreshedIssues.push(...synced.refreshedIssues);
      resolvedIssues.push(...synced.resolvedIssues);
      openedTransitions.push(...synced.openedTransitions);
      committedOccurrences.push(...synced.committedOccurrences);
    }

    return {
      tenant,
      target,
      periodStart: period.startIso,
      periodEnd: period.endIso,
      evaluatedBindingIds,
      bindingResults,
      openedIssues,
      reopenedIssues,
      refreshedIssues,
      resolvedIssues,
      openedTransitions,
      committedOccurrences,
    };
  });
}

// ── Dark Server-Side Inspection Queries (S16 & Tests) ────────────────────────

export async function getReconciliationIssue(
  conn: Knex | Knex.Transaction,
  tenant: string,
  issueId: string
): Promise<MarketplaceReconciliationIssueRow | null> {
  const row = await marketplaceReconciliationIssueTables(conn, tenant)
    .issues()
    .where({ issue_id: issueId })
    .first();
  return row ?? null;
}

export async function listReconciliationIssueHistory(
  conn: Knex | Knex.Transaction,
  tenant: string,
  issueId: string
): Promise<MarketplaceReconciliationIssueHistoryRow[]> {
  return marketplaceReconciliationIssueTables(conn, tenant)
    .history()
    .where({ issue_id: issueId })
    .orderBy('sequence_number', 'asc');
}

export async function getReconciliationIssueWithHistory(
  conn: Knex | Knex.Transaction,
  tenant: string,
  issueId: string
): Promise<MarketplaceReconciliationIssueWithHistory | null> {
  const issue = await getReconciliationIssue(conn, tenant, issueId);
  if (!issue) return null;
  const history = await listReconciliationIssueHistory(conn, tenant, issueId);
  return { issue, history };
}

export interface ListReconciliationIssuesFilter {
  readonly status?: MarketplaceReconciliationIssueStatus;
  readonly statuses?: readonly MarketplaceReconciliationIssueStatus[];
  readonly issueCode?: MarketplaceReconciliationIssueCode;
  readonly issueCodes?: readonly MarketplaceReconciliationIssueCode[];
  readonly severity?: MarketplaceReconciliationIssueSeverity;
  readonly scope?: MarketplaceReconciliationIssueScope;
  readonly bindingId?: string;
  readonly clientId?: string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly subjectMappingId?: string;
  readonly supplierOfferId?: string;
  readonly periodStart?: Date | string;
  readonly periodEnd?: Date | string;
  readonly blocksBilling?: boolean;
}

export async function listReconciliationIssues(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: ListReconciliationIssuesFilter = {}
): Promise<MarketplaceReconciliationIssueRow[]> {
  const query = marketplaceReconciliationIssueTables(conn, tenant).issues();

  if (filter.status !== undefined) {
    query.andWhere('status', assertReconciliationIssueStatus(filter.status));
  }
  if (filter.statuses !== undefined && filter.statuses.length > 0) {
    query.whereIn(
      'status',
      filter.statuses.map((s) => assertReconciliationIssueStatus(s))
    );
  }
  if (filter.issueCode !== undefined) {
    query.andWhere('issue_code', assertReconciliationIssueCode(filter.issueCode));
  }
  if (filter.issueCodes !== undefined && filter.issueCodes.length > 0) {
    query.whereIn(
      'issue_code',
      filter.issueCodes.map((c) => assertReconciliationIssueCode(c))
    );
  }
  if (filter.severity !== undefined) {
    query.andWhere('severity', assertReconciliationIssueSeverity(filter.severity));
  }
  if (filter.scope !== undefined) {
    query.andWhere('scope', assertReconciliationIssueScope(filter.scope));
  }
  if (filter.bindingId !== undefined) {
    query.andWhere('binding_id', filter.bindingId);
  }
  if (filter.clientId !== undefined) {
    query.andWhere('client_id', filter.clientId);
  }
  if (filter.clientContractId !== undefined) {
    query.andWhere('client_contract_id', filter.clientContractId);
  }
  if (filter.contractLineId !== undefined) {
    query.andWhere('contract_line_id', filter.contractLineId);
  }
  if (filter.serviceId !== undefined) {
    query.andWhere('service_id', filter.serviceId);
  }
  if (filter.subjectMappingId !== undefined) {
    query.andWhere('subject_mapping_id', filter.subjectMappingId);
  }
  if (filter.supplierOfferId !== undefined) {
    query.andWhere('supplier_offer_id', filter.supplierOfferId);
  }
  if (filter.blocksBilling !== undefined) {
    query.andWhere('blocks_billing', filter.blocksBilling);
  }

  if (filter.periodStart !== undefined && filter.periodEnd !== undefined) {
    const period = assertReconciliationIssuePeriod(filter.periodStart, filter.periodEnd);
    query
      .andWhere('period_start', '<', period.endIso)
      .andWhere('period_end', '>', period.startIso);
  } else if (filter.periodStart !== undefined) {
    const start = parseIssueTimestampMs(filter.periodStart, 'periodStart');
    query.andWhere('period_end', '>', start.iso);
  } else if (filter.periodEnd !== undefined) {
    const end = parseIssueTimestampMs(filter.periodEnd, 'periodEnd');
    query.andWhere('period_start', '<', end.iso);
  }

  return query.orderBy('last_occurred_at', 'desc').orderBy('issue_id', 'asc');
}
