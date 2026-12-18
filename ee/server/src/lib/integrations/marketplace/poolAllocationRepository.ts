/**
 * Tenant-scoped persistence repositories and read services for shared licence
 * pool funding links and effective-dated client allocation shares
 * (plan pl-1c2265e9, slice S5, features F013, F014).
 *
 * Every query flows through `tenantDb(conn, tenant)`. Multi-row boundary
 * transitions execute atomically inside `withTransaction(conn, ...)`.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { MarketplaceEffectiveDateBasis } from './contracts';
import {
  MARKETPLACE_TABLES,
  type MarketplaceObservationRow,
} from './evidenceRepository';
import {
  MARKETPLACE_CATALOG_TABLES,
  type MarketplaceSubjectMappingRow,
  type MarketplaceSupplierOfferRow,
} from './catalogMappingRepository';
import { stripCitusShardSuffix } from './catalogMappingContracts';
import {
  MarketplaceAllocationError,
  assertAllocationEffectiveDateBasis,
  assertAllocationHalfOpenInterval,
  assertAllocationNonEmptyString,
  assertCompatibleUnitOfMeasure,
  evaluatePoolAllocationAsOfPure,
  evaluatePoolAllocationForPeriodPure,
  normalizeAllocationQuantity,
  normalizePartitionOutcome,
  normalizeUnitOfMeasure,
  parseAllocationTimestampMs,
  planShareIntervalTransitionPure,
  projectClientPoolAllocationAsOfPure,
  projectClientPoolAllocationForPeriodPure,
  resolveSubscriptionCapacityAtPure,
  type ClientPoolAllocationAsOfView,
  type ClientPoolAllocationPeriodView,
  type MarketplaceAllocationConfidenceLevel,
  type MarketplaceAllocationSubjectInput,
  type MarketplaceIdentityPartitionOutcome,
  type MarketplaceIdentityPartitionRequest,
  type MarketplaceIdentityPartitionResolver,
  type MarketplacePoolAllocationStatus,
  type MarketplacePoolFundingStatus,
  type PoolAllocationAsOfView,
  type PoolAllocationPeriodView,
  type PoolAllocationShareRecord,
  type PoolFundingLinkInput,
  type PoolFundingSubscriptionSnapshot,
  type PoolMetadataRef,
} from './poolAllocationContracts';

export const MARKETPLACE_POOL_ALLOCATION_TABLES = {
  poolFundingLinks: 'marketplace_pool_funding_links',
  poolAllocationShares: 'marketplace_pool_allocation_shares',
} as const;

export interface MarketplacePoolFundingLinkRow {
  tenant: string;
  funding_link_id: string;
  pool_subject_mapping_id: string;
  subscription_subject_mapping_id: string;
  service_id: string;
  unit_of_measure: string | null;
  status: MarketplacePoolFundingStatus;
  effective_start: Date | string;
  effective_end: Date | string | null;
  linked_by: string | null;
  linked_at: Date | string;
  unlinked_by: string | null;
  unlinked_at: Date | string | null;
  link_note: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePoolAllocationShareRow {
  tenant: string;
  allocation_share_id: string;
  pool_subject_mapping_id: string;
  allocation_subject_key: string;
  assignee_external_id: string | null;
  connection_id: string | null;
  assignment_identity_id: string | null;
  source_observation_id: string | null;
  allocation_status: MarketplacePoolAllocationStatus;
  client_id: string | null;
  candidate_client_ids: string[];
  is_held: boolean;
  quantity: string;
  unit: string;
  effective_start: Date | string;
  effective_end: Date | string | null;
  effective_date_basis: MarketplaceEffectiveDateBasis;
  observed_at: Date | string;
  confidence_score: string | null;
  confidence_level: MarketplaceAllocationConfidenceLevel | null;
  resolver_key: string;
  partition_rule_ref: string | null;
  reason_code: string | null;
  reason_detail: string | null;
  source_evidence_ref: string | null;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  resolution_note: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePoolAllocationTableAccessors {
  poolFundingLinks: () => Knex.QueryBuilder<
    MarketplacePoolFundingLinkRow,
    MarketplacePoolFundingLinkRow[]
  >;
  poolAllocationShares: () => Knex.QueryBuilder<
    MarketplacePoolAllocationShareRow,
    MarketplacePoolAllocationShareRow[]
  >;
}

export function marketplacePoolAllocationTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplacePoolAllocationTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    poolFundingLinks: () =>
      scoped.table<MarketplacePoolFundingLinkRow>(
        MARKETPLACE_POOL_ALLOCATION_TABLES.poolFundingLinks
      ),
    poolAllocationShares: () =>
      scoped.table<MarketplacePoolAllocationShareRow>(
        MARKETPLACE_POOL_ALLOCATION_TABLES.poolAllocationShares
      ),
  };
}

// ── Internal Helpers ─────────────────────────────────────────────────────────

const EPOCH_START_ISO = '1970-01-01T00:00:00.000Z';

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoString(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return toIsoString(value);
}

export function mapShareRowToRecord(
  row: MarketplacePoolAllocationShareRow
): PoolAllocationShareRecord {
  return {
    allocationShareId: row.allocation_share_id,
    poolSubjectMappingId: row.pool_subject_mapping_id,
    allocationSubjectKey: row.allocation_subject_key,
    assigneeExternalId: row.assignee_external_id,
    connectionId: row.connection_id,
    assignmentIdentityId: row.assignment_identity_id,
    sourceObservationId: row.source_observation_id,
    allocationStatus: row.allocation_status,
    clientId: row.client_id,
    candidateClientIds: asStringArray(row.candidate_client_ids),
    isHeld: Boolean(row.is_held),
    quantity: normalizeAllocationQuantity(String(row.quantity), 'share.quantity'),
    unit: row.unit,
    effectiveStart: toIsoString(row.effective_start),
    effectiveEnd: toNullableIsoString(row.effective_end),
    effectiveDateBasis: row.effective_date_basis,
    observedAt: toIsoString(row.observed_at),
    confidenceScore: row.confidence_score != null ? String(row.confidence_score) : null,
    confidenceLevel: row.confidence_level ?? null,
    resolverKey: row.resolver_key,
    partitionRuleRef: row.partition_rule_ref,
    reasonCode: row.reason_code,
    reasonDetail: row.reason_detail,
    sourceEvidenceRef: row.source_evidence_ref,
    resolvedBy: row.resolved_by,
    resolvedAt: toNullableIsoString(row.resolved_at),
    resolutionNote: row.resolution_note,
  };
}

async function loadMappedPoolSubject(
  conn: Knex | Knex.Transaction,
  tenant: string,
  poolSubjectMappingId: string
): Promise<MarketplaceSubjectMappingRow & { service_id: string }> {
  const row = await tenantDb(conn, tenant)
    .table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings)
    .where({ subject_mapping_id: poolSubjectMappingId })
    .first();

  if (!row || row.subject_family !== 'pool') {
    throw new MarketplaceAllocationError(
      'pool_not_found',
      `Pool subject mapping "${poolSubjectMappingId}" was not found.`
    );
  }
  if (row.mapping_status !== 'mapped' || !row.service_id) {
    throw new MarketplaceAllocationError(
      'invalid_allocation_state',
      `Pool subject mapping "${poolSubjectMappingId}" must be mapped to a canonical product before pool allocation or funding operations.`
    );
  }
  return row as MarketplaceSubjectMappingRow & { service_id: string };
}

async function loadMappedSubscriptionSubject(
  conn: Knex | Knex.Transaction,
  tenant: string,
  subscriptionSubjectMappingId: string
): Promise<{
  mapping: MarketplaceSubjectMappingRow;
  serviceId: string;
  offer: MarketplaceSupplierOfferRow | null;
}> {
  const mapping = await tenantDb(conn, tenant)
    .table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings)
    .where({ subject_mapping_id: subscriptionSubjectMappingId })
    .first();

  if (!mapping || mapping.subject_family !== 'subscription_term') {
    throw new MarketplaceAllocationError(
      'subscription_not_found',
      `Subscription subject mapping "${subscriptionSubjectMappingId}" was not found.`
    );
  }
  if (mapping.mapping_status !== 'mapped') {
    throw new MarketplaceAllocationError(
      'invalid_allocation_state',
      `Subscription subject mapping "${subscriptionSubjectMappingId}" must be mapped before linking to a pool (status: ${mapping.mapping_status}).`
    );
  }

  let offer: MarketplaceSupplierOfferRow | null = null;
  if (mapping.supplier_offer_id) {
    offer =
      (await tenantDb(conn, tenant)
        .table<MarketplaceSupplierOfferRow>(MARKETPLACE_CATALOG_TABLES.supplierOffers)
        .where({ supplier_offer_id: mapping.supplier_offer_id })
        .first()) ?? null;
  }

  const resolvedServiceId = mapping.service_id ?? offer?.service_id ?? null;
  if (!resolvedServiceId) {
    throw new MarketplaceAllocationError(
      'invalid_allocation_state',
      `Subscription subject mapping "${subscriptionSubjectMappingId}" is not linked to a canonical product (service_id is null).`
    );
  }

  return { mapping, serviceId: resolvedServiceId, offer };
}

async function assertTenantClientsExist(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientIds: readonly string[]
): Promise<void> {
  const uniqueIds = Array.from(new Set(clientIds.filter((id) => id.trim().length > 0)));
  if (uniqueIds.length === 0) return;

  const rows = await tenantDb(conn, tenant)
    .table('clients')
    .whereIn('client_id', uniqueIds)
    .select('client_id');

  const found = new Set(rows.map((r: { client_id: string }) => r.client_id));
  const missing = uniqueIds.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new MarketplaceAllocationError(
      'client_not_found',
      `Client(s) not found in tenant: ${missing.join(', ')}.`
    );
  }
}

function mapPgConstraintError(error: unknown): never {
  const pgErr = error as { code?: string; constraint?: string; message?: string };
  if (pgErr?.code === '23505') {
    const constraint = stripCitusShardSuffix(pgErr.constraint);
    if (
      constraint === 'marketplace_pool_allocation_shares_subject_start_ux' ||
      constraint === 'marketplace_pool_allocation_shares_open_ux'
    ) {
      throw new MarketplaceAllocationError(
        'overlap_conflict',
        `Conflicting active allocation share constraint violation (${constraint}).`
      );
    }
    throw new MarketplaceAllocationError(
      'duplicate_conflict',
      `Duplicate marketplace pool allocation record (${constraint || 'unique_violation'}).`
    );
  }
  throw error;
}

// ── F014: Pool Funding Links ─────────────────────────────────────────────────

export interface LinkSubscriptionToPoolInput {
  fundingLinkId?: string;
  poolSubjectMappingId: string;
  subscriptionSubjectMappingId: string;
  unitOfMeasure?: string | null;
  effectiveStart?: Date | string;
  effectiveEnd?: Date | string | null;
  linkedBy?: string | null;
  linkNote?: string | null;
  metadata?: Record<string, unknown>;
}

export interface LinkSubscriptionToPoolResult {
  readonly link: MarketplacePoolFundingLinkRow;
  readonly created: boolean;
}

/**
 * Link a mapped procurement `subscription_term` subject mapping to a mapped
 * consumption `pool` subject mapping. Enforces matching canonical `service_id`
 * and compatible `unit_of_measure` while permitting multiple offers, suppliers,
 * and billing/commitment terms to fund the same pool.
 */
export async function linkSubscriptionToPool(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: LinkSubscriptionToPoolInput
): Promise<LinkSubscriptionToPoolResult> {
  const poolId = assertAllocationNonEmptyString(
    input.poolSubjectMappingId,
    'poolSubjectMappingId'
  );
  const subscriptionId = assertAllocationNonEmptyString(
    input.subscriptionSubjectMappingId,
    'subscriptionSubjectMappingId'
  );

  if (poolId === subscriptionId) {
    throw new MarketplaceAllocationError(
      'invalid_input',
      'poolSubjectMappingId and subscriptionSubjectMappingId must be distinct.'
    );
  }

  const pool = await loadMappedPoolSubject(conn, tenant, poolId);
  const {
    mapping: subscription,
    serviceId: subscriptionServiceId,
    offer,
  } = await loadMappedSubscriptionSubject(conn, tenant, subscriptionId);

  if (pool.service_id !== subscriptionServiceId) {
    throw new MarketplaceAllocationError(
      'product_mismatch',
      `Cannot link subscription "${subscriptionId}" (service_id "${subscriptionServiceId}") to pool "${poolId}" (service_id "${pool.service_id}").`
    );
  }

  const subscriptionUnit =
    normalizeUnitOfMeasure(subscription.unit_of_measure) ??
    normalizeUnitOfMeasure(offer?.unit_of_measure);
  const poolUnit = normalizeUnitOfMeasure(pool.unit_of_measure);

  let effectiveUnit = assertCompatibleUnitOfMeasure(
    poolUnit,
    subscriptionUnit,
    'pool unit_of_measure',
    'subscription unit_of_measure'
  );
  if (input.unitOfMeasure !== undefined && input.unitOfMeasure !== null) {
    effectiveUnit = assertCompatibleUnitOfMeasure(
      effectiveUnit,
      input.unitOfMeasure,
      'mapped unit_of_measure',
      'requested unitOfMeasure'
    );
  }

  const interval = assertAllocationHalfOpenInterval(
    input.effectiveStart ?? EPOCH_START_ISO,
    input.effectiveEnd ?? null,
    'effectiveStart',
    'effectiveEnd'
  );

  const tables = marketplacePoolAllocationTables(conn, tenant);
  const existing = await tables
    .poolFundingLinks()
    .where({
      pool_subject_mapping_id: poolId,
      subscription_subject_mapping_id: subscriptionId,
    })
    .first();

  const nowIso = new Date().toISOString();

  if (existing) {
    if (existing.status === 'active') {
      const existingStartMs = parseAllocationTimestampMs(
        existing.effective_start,
        'existing.effective_start'
      ).ms;
      const existingEndMs = existing.effective_end
        ? parseAllocationTimestampMs(existing.effective_end, 'existing.effective_end').ms
        : null;
      if (
        existingStartMs === interval.startMs &&
        existingEndMs === interval.endMs &&
        (existing.unit_of_measure ?? null) === effectiveUnit
      ) {
        return { link: existing, created: false };
      }
    }

    const [updated] = await tables
      .poolFundingLinks()
      .where({ funding_link_id: existing.funding_link_id })
      .update({
        service_id: pool.service_id,
        unit_of_measure: effectiveUnit,
        status: 'active',
        effective_start: interval.startIso,
        effective_end: interval.endIso,
        linked_by: input.linkedBy !== undefined ? input.linkedBy : existing.linked_by,
        linked_at: nowIso,
        unlinked_by: null,
        unlinked_at: null,
        link_note: input.linkNote !== undefined ? input.linkNote : existing.link_note,
        metadata: JSON.stringify(
          input.metadata !== undefined ? input.metadata : existing.metadata
        ) as unknown as Record<string, unknown>,
        updated_at: nowIso,
      })
      .returning('*');
    return { link: updated, created: false };
  }

  try {
    const [created] = await tables
      .poolFundingLinks()
      .insert({
        tenant,
        ...(input.fundingLinkId ? { funding_link_id: input.fundingLinkId } : {}),
        pool_subject_mapping_id: poolId,
        subscription_subject_mapping_id: subscriptionId,
        service_id: pool.service_id,
        unit_of_measure: effectiveUnit,
        status: 'active',
        effective_start: interval.startIso,
        effective_end: interval.endIso,
        linked_by: input.linkedBy ?? null,
        linked_at: nowIso,
        unlinked_by: null,
        unlinked_at: null,
        link_note: input.linkNote ?? null,
        metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .returning('*');
    return { link: created, created: true };
  } catch (error) {
    mapPgConstraintError(error);
  }
}

export interface UnlinkSubscriptionFromPoolInput {
  poolSubjectMappingId: string;
  subscriptionSubjectMappingId: string;
  unlinkedBy?: string | null;
  effectiveEnd?: Date | string | null;
  linkNote?: string | null;
}

export async function unlinkSubscriptionFromPool(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: UnlinkSubscriptionFromPoolInput
): Promise<MarketplacePoolFundingLinkRow | null> {
  const tables = marketplacePoolAllocationTables(conn, tenant);
  const existing = await tables
    .poolFundingLinks()
    .where({
      pool_subject_mapping_id: input.poolSubjectMappingId,
      subscription_subject_mapping_id: input.subscriptionSubjectMappingId,
    })
    .first();

  if (!existing) return null;

  const effectiveEndIso =
    input.effectiveEnd != null
      ? assertAllocationHalfOpenInterval(
          existing.effective_start,
          input.effectiveEnd,
          'existing.effective_start',
          'effectiveEnd'
        ).endIso
      : existing.effective_end;

  const nowIso = new Date().toISOString();
  const [updated] = await tables
    .poolFundingLinks()
    .where({ funding_link_id: existing.funding_link_id })
    .update({
      status: 'inactive',
      effective_end: effectiveEndIso,
      unlinked_by: input.unlinkedBy ?? null,
      unlinked_at: nowIso,
      link_note: input.linkNote !== undefined ? input.linkNote : existing.link_note,
      updated_at: nowIso,
    })
    .returning('*');
  return updated;
}

export async function listPoolFundingLinks(
  conn: Knex | Knex.Transaction,
  tenant: string,
  poolSubjectMappingId: string,
  options: { includeInactive?: boolean } = {}
): Promise<MarketplacePoolFundingLinkRow[]> {
  const query = marketplacePoolAllocationTables(conn, tenant)
    .poolFundingLinks()
    .where({ pool_subject_mapping_id: poolSubjectMappingId });
  if (!options.includeInactive) {
    query.andWhere({ status: 'active' });
  }
  return query.orderBy([
    { column: 'effective_start', order: 'asc' },
    { column: 'subscription_subject_mapping_id', order: 'asc' },
  ]);
}

export async function listPoolsFundedBySubscription(
  conn: Knex | Knex.Transaction,
  tenant: string,
  subscriptionSubjectMappingId: string,
  options: { includeInactive?: boolean } = {}
): Promise<MarketplacePoolFundingLinkRow[]> {
  const query = marketplacePoolAllocationTables(conn, tenant)
    .poolFundingLinks()
    .where({ subscription_subject_mapping_id: subscriptionSubjectMappingId });
  if (!options.includeInactive) {
    query.andWhere({ status: 'active' });
  }
  return query.orderBy([
    { column: 'effective_start', order: 'asc' },
    { column: 'pool_subject_mapping_id', order: 'asc' },
  ]);
}

// ── F013: Allocation Share Persistence & Resolver Application ────────────────

export interface RecordPoolAllocationOutcomesInput {
  poolSubjectMappingId: string;
  resolverKey: string;
  effectiveAt: Date | string;
  effectiveEnd?: Date | string | null;
  effectiveDateBasis: MarketplaceEffectiveDateBasis;
  observedAt: Date | string;
  subjects: readonly MarketplaceAllocationSubjectInput[];
  outcomes: readonly MarketplaceIdentityPartitionOutcome[];
  metadata?: Record<string, unknown>;
}

export interface ApplyPoolAllocationResult {
  readonly poolSubjectMappingId: string;
  readonly resolverKey: string;
  readonly effectiveAt: string;
  readonly effectiveEnd: string | null;
  readonly createdCount: number;
  readonly transitionedCount: number;
  readonly unchangedCount: number;
  readonly heldConflictCount: number;
  readonly shares: readonly MarketplacePoolAllocationShareRow[];
  readonly closedShares: readonly MarketplacePoolAllocationShareRow[];
}

export interface ApplyIdentityPartitionResolverInput {
  poolSubjectMappingId: string;
  resolver: MarketplaceIdentityPartitionResolver;
  effectiveAt: Date | string;
  effectiveEnd?: Date | string | null;
  effectiveDateBasis: MarketplaceEffectiveDateBasis;
  observedAt: Date | string;
  subjects: readonly MarketplaceAllocationSubjectInput[];
  metadata?: Record<string, unknown>;
}

/**
 * Atomically persist effective-dated allocation outcomes for a pool at
 * `[effectiveAt, effectiveEnd)`. Enforces exact transfer boundary handoffs
 * (closing prior active shares at `effective_end = T` and opening new shares at
 * `effective_start = T`), idempotent replay, and overlap rejection inside a
 * database transaction.
 */
export async function recordPoolAllocationOutcomes(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: RecordPoolAllocationOutcomesInput
): Promise<ApplyPoolAllocationResult> {
  const poolId = assertAllocationNonEmptyString(
    input.poolSubjectMappingId,
    'poolSubjectMappingId'
  );
  const resolverKey = assertAllocationNonEmptyString(input.resolverKey, 'resolverKey');
  const effectiveDateBasis = assertAllocationEffectiveDateBasis(input.effectiveDateBasis);
  const observed = parseAllocationTimestampMs(input.observedAt, 'observedAt');
  const interval = assertAllocationHalfOpenInterval(
    input.effectiveAt,
    input.effectiveEnd ?? null,
    'effectiveAt',
    'effectiveEnd'
  );

  const pool = await loadMappedPoolSubject(conn, tenant, poolId);

  // Validate subjects & outcomes before opening the write loop.
  const subjectByKey = new Map<
    string,
    {
      input: MarketplaceAllocationSubjectInput;
      normalizedQty: string;
      normalizedUnit: string;
    }
  >();

  for (const subject of input.subjects) {
    const key = assertAllocationNonEmptyString(
      subject.allocationSubjectKey,
      'subject.allocationSubjectKey'
    );
    if (subjectByKey.has(key)) {
      throw new MarketplaceAllocationError(
        'duplicate_conflict',
        `Duplicate allocationSubjectKey "${key}" in batch for pool "${poolId}".`
      );
    }
    if ((subject.assignmentIdentityId || subject.sourceObservationId) && !subject.connectionId) {
      throw new MarketplaceAllocationError(
        'invalid_input',
        `connectionId is required when assignmentIdentityId or sourceObservationId is provided for subject "${key}".`
      );
    }
    const normalizedQty = normalizeAllocationQuantity(subject.quantity, 'subject.quantity');
    const normalizedUnit = assertAllocationNonEmptyString(subject.unit, 'subject.unit');
    assertCompatibleUnitOfMeasure(
      pool.unit_of_measure,
      normalizedUnit,
      'pool unit_of_measure',
      `subject "${key}" unit`
    );
    subjectByKey.set(key, {
      input: subject,
      normalizedQty,
      normalizedUnit,
    });
  }

  const outcomeByKey = new Map<string, ReturnType<typeof normalizePartitionOutcome>>();
  const referencedClientIds: string[] = [];

  for (const rawOutcome of input.outcomes) {
    const normalized = normalizePartitionOutcome(rawOutcome);
    if (!subjectByKey.has(normalized.allocationSubjectKey)) {
      throw new MarketplaceAllocationError(
        'invalid_input',
        `Resolver returned outcome for unknown allocationSubjectKey "${normalized.allocationSubjectKey}".`
      );
    }
    if (outcomeByKey.has(normalized.allocationSubjectKey)) {
      throw new MarketplaceAllocationError(
        'duplicate_conflict',
        `Resolver returned duplicate outcomes for allocationSubjectKey "${normalized.allocationSubjectKey}".`
      );
    }
    outcomeByKey.set(normalized.allocationSubjectKey, normalized);
    if (normalized.clientId) {
      referencedClientIds.push(normalized.clientId);
    }
    for (const candidateId of normalized.candidateClientIds) {
      referencedClientIds.push(candidateId);
    }
  }

  for (const key of subjectByKey.keys()) {
    if (!outcomeByKey.has(key)) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Resolver "${resolverKey}" omitted outcome for subject "${key}".`
      );
    }
  }

  return withTransaction(conn, async (trx) => {
    await assertTenantClientsExist(trx, tenant, referencedClientIds);

    const tables = marketplacePoolAllocationTables(trx, tenant);
    const nowIso = new Date().toISOString();

    let createdCount = 0;
    let transitionedCount = 0;
    let unchangedCount = 0;
    let heldConflictCount = 0;
    const shares: MarketplacePoolAllocationShareRow[] = [];
    const closedShares: MarketplacePoolAllocationShareRow[] = [];

    const orderedKeys = Array.from(subjectByKey.keys()).sort();

    for (const subjectKey of orderedKeys) {
      const subjectEntry = subjectByKey.get(subjectKey)!;
      const outcome = outcomeByKey.get(subjectKey)!;

      // Serialize concurrent mutations for the same (tenant, pool, subject).
      const existingRows = await tables
        .poolAllocationShares()
        .where({
          pool_subject_mapping_id: poolId,
          allocation_subject_key: subjectKey,
        })
        .orderBy('effective_start', 'asc')
        .forUpdate();

      const existingRecords = existingRows.map(mapShareRowToRecord);
      const plan = planShareIntervalTransitionPure(existingRecords, {
        allocationStatus: outcome.allocationStatus,
        clientId: outcome.clientId,
        candidateClientIds: outcome.candidateClientIds,
        isHeld: outcome.isHeld,
        quantity: subjectEntry.normalizedQty,
        unit: subjectEntry.normalizedUnit,
        effectiveStart: interval.startIso,
        effectiveEnd: interval.endIso,
      });

      if (plan.action === 'unchanged') {
        const matchedRow = existingRows.find(
          (row) => row.allocation_share_id === plan.existingShare.allocationShareId
        )!;
        unchangedCount += 1;
        if (matchedRow.is_held) heldConflictCount += 1;
        shares.push(matchedRow);
        continue;
      }

      if (plan.action === 'transition') {
        const [closedRow] = await tables
          .poolAllocationShares()
          .where({ allocation_share_id: plan.closeShare.allocationShareId })
          .update({
            effective_end: plan.closeAtIso,
            updated_at: nowIso,
          })
          .returning('*');
        closedShares.push(closedRow);
        transitionedCount += 1;
      } else {
        createdCount += 1;
      }

      const mergedMetadata: Record<string, unknown> = {
        ...(input.metadata ?? {}),
        ...(subjectEntry.input.metadata ?? {}),
        ...outcome.metadata,
      };

      try {
        const [inserted] = await tables
          .poolAllocationShares()
          .insert({
            tenant,
            pool_subject_mapping_id: poolId,
            allocation_subject_key: subjectKey,
            assignee_external_id: subjectEntry.input.assigneeExternalId ?? null,
            connection_id: subjectEntry.input.connectionId ?? null,
            assignment_identity_id: subjectEntry.input.assignmentIdentityId ?? null,
            source_observation_id: subjectEntry.input.sourceObservationId ?? null,
            allocation_status: outcome.allocationStatus,
            client_id: outcome.clientId,
            candidate_client_ids: JSON.stringify(
              outcome.candidateClientIds
            ) as unknown as string[],
            is_held: outcome.isHeld,
            quantity: subjectEntry.normalizedQty,
            unit: subjectEntry.normalizedUnit,
            effective_start: interval.startIso,
            effective_end: interval.endIso,
            effective_date_basis: effectiveDateBasis,
            observed_at: observed.iso,
            confidence_score: outcome.confidenceScore,
            confidence_level: outcome.confidenceLevel,
            resolver_key: resolverKey,
            partition_rule_ref: outcome.partitionRuleRef,
            reason_code: outcome.reasonCode,
            reason_detail: outcome.reasonDetail,
            source_evidence_ref: subjectEntry.input.sourceEvidenceRef ?? null,
            resolved_by: null,
            resolved_at: null,
            resolution_note: null,
            metadata: JSON.stringify(mergedMetadata) as unknown as Record<string, unknown>,
            created_at: nowIso,
            updated_at: nowIso,
          })
          .returning('*');

        if (inserted.is_held) heldConflictCount += 1;
        shares.push(inserted);
      } catch (error) {
        mapPgConstraintError(error);
      }
    }

    return {
      poolSubjectMappingId: poolId,
      resolverKey,
      effectiveAt: interval.startIso,
      effectiveEnd: interval.endIso,
      createdCount,
      transitionedCount,
      unchangedCount,
      heldConflictCount,
      shares,
      closedShares,
    };
  });
}

/**
 * Invoke a pluggable `MarketplaceIdentityPartitionResolver` for a pool's
 * subjects at `[effectiveAt, effectiveEnd)` and atomically persist the
 * resulting effective-dated shares.
 */
export async function applyIdentityPartitionResolver(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ApplyIdentityPartitionResolverInput
): Promise<ApplyPoolAllocationResult> {
  const poolId = assertAllocationNonEmptyString(
    input.poolSubjectMappingId,
    'poolSubjectMappingId'
  );
  const resolverKey = assertAllocationNonEmptyString(
    input.resolver?.resolverKey,
    'resolver.resolverKey'
  );
  const effectiveDateBasis = assertAllocationEffectiveDateBasis(input.effectiveDateBasis);
  const observed = parseAllocationTimestampMs(input.observedAt, 'observedAt');
  const interval = assertAllocationHalfOpenInterval(
    input.effectiveAt,
    input.effectiveEnd ?? null,
    'effectiveAt',
    'effectiveEnd'
  );

  const pool = await loadMappedPoolSubject(conn, tenant, poolId);

  const request: MarketplaceIdentityPartitionRequest = {
    tenant,
    poolSubjectMappingId: poolId,
    serviceId: pool.service_id,
    poolExternalIdentityId: pool.external_identity_id,
    poolUnitOfMeasure: pool.unit_of_measure,
    effectiveAt: interval.startIso,
    effectiveEnd: interval.endIso,
    effectiveDateBasis,
    observedAt: observed.iso,
    subjects: input.subjects,
  };

  const outcomes = await input.resolver.resolvePartition(request);

  return recordPoolAllocationOutcomes(conn, tenant, {
    poolSubjectMappingId: poolId,
    resolverKey,
    effectiveAt: interval.startIso,
    effectiveEnd: interval.endIso,
    effectiveDateBasis,
    observedAt: observed.iso,
    subjects: input.subjects,
    outcomes,
    metadata: input.metadata,
  });
}

export interface ResolvePoolAllocationConflictInput {
  poolSubjectMappingId: string;
  allocationSubjectKey: string;
  clientId: string;
  effectiveAt: Date | string;
  observedAt?: Date | string;
  effectiveDateBasis?: MarketplaceEffectiveDateBasis;
  resolvedBy: string;
  resolutionNote?: string | null;
  partitionRuleRef?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ResolvePoolAllocationConflictResult {
  readonly closedConflictingShare: MarketplacePoolAllocationShareRow | null;
  readonly resolvedShare: MarketplacePoolAllocationShareRow;
  readonly created: boolean;
}

/**
 * Explicitly resolve a held `conflicting` allocation share at effective boundary
 * `effectiveAt`: closes the conflicting share at `effective_end = effectiveAt`
 * and opens a `unique` share for `clientId` at `effective_start = effectiveAt`,
 * preserving prior conflict history for all instants `< effectiveAt`.
 */
export async function resolvePoolAllocationConflict(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ResolvePoolAllocationConflictInput
): Promise<ResolvePoolAllocationConflictResult> {
  const poolId = assertAllocationNonEmptyString(
    input.poolSubjectMappingId,
    'poolSubjectMappingId'
  );
  const subjectKey = assertAllocationNonEmptyString(
    input.allocationSubjectKey,
    'allocationSubjectKey'
  );
  const clientId = assertAllocationNonEmptyString(input.clientId, 'clientId');
  const resolvedBy = assertAllocationNonEmptyString(input.resolvedBy, 'resolvedBy');
  const effectiveAt = parseAllocationTimestampMs(input.effectiveAt, 'effectiveAt');
  const observedAt =
    input.observedAt != null
      ? parseAllocationTimestampMs(input.observedAt, 'observedAt').iso
      : effectiveAt.iso;
  const effectiveDateBasis = assertAllocationEffectiveDateBasis(
    input.effectiveDateBasis ?? 'source_effective'
  );

  await loadMappedPoolSubject(conn, tenant, poolId);

  return withTransaction(conn, async (trx) => {
    await assertTenantClientsExist(trx, tenant, [clientId]);

    const tables = marketplacePoolAllocationTables(trx, tenant);
    const existingRows = await tables
      .poolAllocationShares()
      .where({
        pool_subject_mapping_id: poolId,
        allocation_subject_key: subjectKey,
      })
      .orderBy('effective_start', 'asc')
      .forUpdate();

    if (existingRows.length === 0) {
      throw new MarketplaceAllocationError(
        'subject_not_found',
        `No allocation shares exist for subject "${subjectKey}" in pool "${poolId}".`
      );
    }

    // Idempotent replay check: already resolved to this client at `effectiveAt`.
    const exactResolved = existingRows.find(
      (row) =>
        parseAllocationTimestampMs(row.effective_start, 'effective_start').ms ===
          effectiveAt.ms &&
        row.allocation_status === 'unique' &&
        row.client_id === clientId &&
        row.effective_end === null
    );
    if (exactResolved) {
      const priorConflicting =
        existingRows.find(
          (row) =>
            row.allocation_status === 'conflicting' &&
            row.effective_end != null &&
            parseAllocationTimestampMs(row.effective_end, 'effective_end').ms === effectiveAt.ms
        ) ?? null;
      return {
        closedConflictingShare: priorConflicting,
        resolvedShare: exactResolved,
        created: false,
      };
    }

    // Find the active conflicting share covering `effectiveAt`.
    const covering = existingRows.find((row) => {
      const startMs = parseAllocationTimestampMs(row.effective_start, 'effective_start').ms;
      const endMs = row.effective_end
        ? parseAllocationTimestampMs(row.effective_end, 'effective_end').ms
        : null;
      return startMs < effectiveAt.ms && (endMs === null || endMs > effectiveAt.ms);
    });

    if (!covering) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `No active conflicting share covers ${effectiveAt.iso} for subject "${subjectKey}" in pool "${poolId}".`
      );
    }
    if (covering.allocation_status !== 'conflicting') {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Active share at ${effectiveAt.iso} for subject "${subjectKey}" has status "${covering.allocation_status}", expected "conflicting".`
      );
    }
    if (covering.effective_end !== null) {
      throw new MarketplaceAllocationError(
        'overlap_conflict',
        `Cannot resolve already-closed conflicting share [${toIsoString(covering.effective_start)}, ${toIsoString(covering.effective_end)}) at ${effectiveAt.iso}.`
      );
    }

    const nowIso = new Date().toISOString();
    const [closedConflictingShare] = await tables
      .poolAllocationShares()
      .where({ allocation_share_id: covering.allocation_share_id })
      .update({
        effective_end: effectiveAt.iso,
        updated_at: nowIso,
      })
      .returning('*');

    const [resolvedShare] = await tables
      .poolAllocationShares()
      .insert({
        tenant,
        pool_subject_mapping_id: poolId,
        allocation_subject_key: subjectKey,
        assignee_external_id: covering.assignee_external_id,
        connection_id: covering.connection_id,
        assignment_identity_id: covering.assignment_identity_id,
        source_observation_id: covering.source_observation_id,
        allocation_status: 'unique',
        client_id: clientId,
        candidate_client_ids: JSON.stringify([clientId]) as unknown as string[],
        is_held: false,
        quantity: normalizeAllocationQuantity(String(covering.quantity), 'covering.quantity'),
        unit: covering.unit,
        effective_start: effectiveAt.iso,
        effective_end: null,
        effective_date_basis: effectiveDateBasis,
        observed_at: observedAt,
        confidence_score: '1.0000',
        confidence_level: 'manual',
        resolver_key: 'operator_resolution',
        partition_rule_ref:
          input.partitionRuleRef !== undefined
            ? input.partitionRuleRef
            : 'operator_conflict_resolution',
        reason_code: 'conflict_resolved',
        reason_detail: input.resolutionNote?.trim() || null,
        source_evidence_ref: covering.source_evidence_ref,
        resolved_by: resolvedBy,
        resolved_at: nowIso,
        resolution_note: input.resolutionNote?.trim() || null,
        metadata: JSON.stringify({
          resolvedFromShareId: covering.allocation_share_id,
          priorCandidateClientIds: asStringArray(covering.candidate_client_ids),
          ...(input.metadata ?? {}),
        }) as unknown as Record<string, unknown>,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .returning('*');

    return {
      closedConflictingShare,
      resolvedShare,
      created: true,
    };
  });
}

export interface ClosePoolAllocationShareInput {
  poolSubjectMappingId: string;
  allocationSubjectKey: string;
  effectiveEnd: Date | string;
}

/**
 * Close the open-ended allocation share for a subject at `effectiveEnd`
 * (e.g. when the subject leaves the pool under complete-scope removal semantics).
 */
export async function closePoolAllocationShare(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ClosePoolAllocationShareInput
): Promise<MarketplacePoolAllocationShareRow | null> {
  const poolId = assertAllocationNonEmptyString(
    input.poolSubjectMappingId,
    'poolSubjectMappingId'
  );
  const subjectKey = assertAllocationNonEmptyString(
    input.allocationSubjectKey,
    'allocationSubjectKey'
  );
  const endParsed = parseAllocationTimestampMs(input.effectiveEnd, 'effectiveEnd');

  return withTransaction(conn, async (trx) => {
    const tables = marketplacePoolAllocationTables(trx, tenant);
    const openShare = await tables
      .poolAllocationShares()
      .where({
        pool_subject_mapping_id: poolId,
        allocation_subject_key: subjectKey,
      })
      .whereNull('effective_end')
      .forUpdate()
      .first();

    if (!openShare) return null;

    assertAllocationHalfOpenInterval(
      openShare.effective_start,
      endParsed.iso,
      'openShare.effective_start',
      'effectiveEnd'
    );

    const [updated] = await tables
      .poolAllocationShares()
      .where({ allocation_share_id: openShare.allocation_share_id })
      .update({
        effective_end: endParsed.iso,
        updated_at: new Date().toISOString(),
      })
      .returning('*');
    return updated;
  });
}

export interface ListPoolAllocationSharesOptions {
  asOf?: Date | string;
  periodStart?: Date | string;
  periodEnd?: Date | string;
  allocationSubjectKey?: string;
  clientId?: string;
  allocationStatus?: MarketplacePoolAllocationStatus;
}

export async function listPoolAllocationShares(
  conn: Knex | Knex.Transaction,
  tenant: string,
  poolSubjectMappingId: string,
  options: ListPoolAllocationSharesOptions = {}
): Promise<MarketplacePoolAllocationShareRow[]> {
  const query = marketplacePoolAllocationTables(conn, tenant)
    .poolAllocationShares()
    .where({ pool_subject_mapping_id: poolSubjectMappingId });

  if (options.allocationSubjectKey) {
    query.andWhere({ allocation_subject_key: options.allocationSubjectKey });
  }
  if (options.clientId) {
    query.andWhere({ client_id: options.clientId });
  }
  if (options.allocationStatus) {
    query.andWhere({ allocation_status: options.allocationStatus });
  }
  if (options.asOf != null) {
    const asOfIso = parseAllocationTimestampMs(options.asOf, 'asOf').iso;
    query
      .andWhere('effective_start', '<=', asOfIso)
      .andWhere((qb) => qb.whereNull('effective_end').orWhere('effective_end', '>', asOfIso));
  } else if (options.periodStart != null || options.periodEnd != null) {
    if (options.periodStart == null || options.periodEnd == null) {
      throw new MarketplaceAllocationError(
        'invalid_interval',
        'Both periodStart and periodEnd must be provided when filtering by period.'
      );
    }
    const period = assertAllocationHalfOpenInterval(
      options.periodStart,
      options.periodEnd,
      'periodStart',
      'periodEnd'
    );
    query
      .andWhere('effective_start', '<', period.endIso!)
      .andWhere((qb) =>
        qb.whereNull('effective_end').orWhere('effective_end', '>', period.startIso)
      );
  }

  return query.orderBy([
    { column: 'allocation_subject_key', order: 'asc' },
    { column: 'effective_start', order: 'asc' },
  ]);
}

// ── F013 + F014: Read Models for Downstream Slices (S8, S10, S13, S17) ──────

async function loadPoolFundingContext(
  conn: Knex | Knex.Transaction,
  tenant: string,
  poolSubjectMappingId: string
): Promise<{
  poolRef: PoolMetadataRef;
  fundingLinks: PoolFundingLinkInput[];
  observationsBySubscriptionMappingId: Map<string, MarketplaceObservationRow[]>;
}> {
  const pool = await loadMappedPoolSubject(conn, tenant, poolSubjectMappingId);
  const poolRef: PoolMetadataRef = {
    poolSubjectMappingId: pool.subject_mapping_id,
    serviceId: pool.service_id,
    connectionId: pool.connection_id,
    externalIdentityId: pool.external_identity_id,
    unitOfMeasure: pool.unit_of_measure,
  };

  const linkRows = await listPoolFundingLinks(conn, tenant, poolSubjectMappingId, {
    includeInactive: false,
  });

  if (linkRows.length === 0) {
    return {
      poolRef,
      fundingLinks: [],
      observationsBySubscriptionMappingId: new Map(),
    };
  }

  const subMappingIds = linkRows.map((l) => l.subscription_subject_mapping_id);
  const subMappings = await tenantDb(conn, tenant)
    .table<MarketplaceSubjectMappingRow>(MARKETPLACE_CATALOG_TABLES.subjectMappings)
    .whereIn('subject_mapping_id', subMappingIds);

  const subMappingById = new Map(subMappings.map((m) => [m.subject_mapping_id, m]));

  const fundingLinks: PoolFundingLinkInput[] = [];
  const identityIds: string[] = [];

  for (const link of linkRows) {
    const sub = subMappingById.get(link.subscription_subject_mapping_id);
    if (!sub || sub.mapping_status !== 'mapped') continue;
    fundingLinks.push({
      fundingLinkId: link.funding_link_id,
      subscriptionSubjectMappingId: link.subscription_subject_mapping_id,
      connectionId: sub.connection_id,
      externalIdentityId: sub.external_identity_id,
      serviceId: link.service_id,
      supplierOfferId: sub.supplier_offer_id,
      billingTerm: sub.billing_term,
      commitmentTerm: sub.commitment_term,
      unitOfMeasure: link.unit_of_measure ?? sub.unit_of_measure,
      status: link.status,
      effectiveStart: link.effective_start,
      effectiveEnd: link.effective_end,
    });
    identityIds.push(sub.external_identity_id);
  }

  const observationsBySubscriptionMappingId = new Map<string, MarketplaceObservationRow[]>();
  if (identityIds.length > 0) {
    const allObs = await tenantDb(conn, tenant)
      .table<MarketplaceObservationRow>(MARKETPLACE_TABLES.observations)
      .where({ entity_family: 'subscription_term' })
      .whereIn('identity_id', Array.from(new Set(identityIds)));

    for (const fl of fundingLinks) {
      const matching = allObs.filter(
        (obs) =>
          obs.connection_id === fl.connectionId &&
          obs.identity_id === fl.externalIdentityId
      );
      observationsBySubscriptionMappingId.set(fl.subscriptionSubjectMappingId, matching);
    }
  }

  return { poolRef, fundingLinks, observationsBySubscriptionMappingId };
}

export interface ReadPoolAllocationAsOfInput {
  poolSubjectMappingId: string;
  asOf: Date | string;
  fundingMeasures?: readonly string[];
}

/**
 * Point-in-time (`asOf`) pool allocation read model:
 * aggregates active funding subscriptions' effective capacity at `asOf`,
 * counts pool assignments exactly once, separates `unique` per-client shares,
 * `unallocated`, `conflicting` (held), and pool-scope `residual` / `overAllocated`.
 */
export async function readPoolAllocationAsOf(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadPoolAllocationAsOfInput
): Promise<PoolAllocationAsOfView> {
  const poolId = assertAllocationNonEmptyString(
    input.poolSubjectMappingId,
    'poolSubjectMappingId'
  );
  const asOfParsed = parseAllocationTimestampMs(input.asOf, 'asOf');

  const { poolRef, fundingLinks, observationsBySubscriptionMappingId } =
    await loadPoolFundingContext(conn, tenant, poolId);

  const shareRows = await listPoolAllocationShares(conn, tenant, poolId, {
    asOf: asOfParsed.iso,
  });

  const fundingSnapshots: PoolFundingSubscriptionSnapshot[] = [];
  for (const link of fundingLinks) {
    const linkInt = assertAllocationHalfOpenInterval(
      link.effectiveStart,
      link.effectiveEnd,
      'fundingLink.effectiveStart',
      'fundingLink.effectiveEnd'
    );
    if (
      asOfParsed.ms < linkInt.startMs ||
      (linkInt.endMs !== null && asOfParsed.ms >= linkInt.endMs)
    ) {
      continue;
    }
    const obsList =
      observationsBySubscriptionMappingId.get(link.subscriptionSubjectMappingId) ?? [];
    fundingSnapshots.push(
      resolveSubscriptionCapacityAtPure(link, obsList, asOfParsed.iso, {
        fundingMeasures: input.fundingMeasures,
      })
    );
  }

  return evaluatePoolAllocationAsOfPure({
    pool: poolRef,
    asOf: asOfParsed.iso,
    fundingSnapshots,
    shares: shareRows.map(mapShareRowToRecord),
  });
}

export interface ReadPoolAllocationForPeriodInput {
  poolSubjectMappingId: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  fundingMeasures?: readonly string[];
}

/**
 * Half-open interval `[periodStart, periodEnd)` pool allocation read model:
 * splits the window across all effective transfer, conflict, and funding
 * boundaries into contiguous `[segmentStart, segmentEnd)` snapshots.
 */
export async function readPoolAllocationForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadPoolAllocationForPeriodInput
): Promise<PoolAllocationPeriodView> {
  const poolId = assertAllocationNonEmptyString(
    input.poolSubjectMappingId,
    'poolSubjectMappingId'
  );
  const period = assertAllocationHalfOpenInterval(
    input.periodStart,
    input.periodEnd,
    'periodStart',
    'periodEnd'
  );

  const { poolRef, fundingLinks, observationsBySubscriptionMappingId } =
    await loadPoolFundingContext(conn, tenant, poolId);

  const shareRows = await listPoolAllocationShares(conn, tenant, poolId, {
    periodStart: period.startIso,
    periodEnd: period.endIso!,
  });

  return evaluatePoolAllocationForPeriodPure({
    pool: poolRef,
    periodStart: period.startIso,
    periodEnd: period.endIso!,
    fundingLinks,
    observationsBySubscriptionMappingId,
    shares: shareRows.map(mapShareRowToRecord),
    fundingMeasures: input.fundingMeasures,
  });
}

async function discoverPoolIdsForClient(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  windowFilter:
    | { kind: 'asOf'; asOfIso: string }
    | { kind: 'period'; startIso: string; endIso: string }
): Promise<string[]> {
  const query = marketplacePoolAllocationTables(conn, tenant)
    .poolAllocationShares()
    .select('pool_subject_mapping_id', 'client_id', 'allocation_status', 'candidate_client_ids');

  if (windowFilter.kind === 'asOf') {
    query
      .where('effective_start', '<=', windowFilter.asOfIso)
      .andWhere((qb) =>
        qb.whereNull('effective_end').orWhere('effective_end', '>', windowFilter.asOfIso)
      );
  } else {
    query
      .where('effective_start', '<', windowFilter.endIso)
      .andWhere((qb) =>
        qb.whereNull('effective_end').orWhere('effective_end', '>', windowFilter.startIso)
      );
  }

  const rows = await query;
  const poolIds = new Set<string>();
  for (const row of rows) {
    if (row.client_id === clientId) {
      poolIds.add(row.pool_subject_mapping_id);
    } else if (
      row.allocation_status === 'conflicting' &&
      asStringArray(row.candidate_client_ids).includes(clientId)
    ) {
      poolIds.add(row.pool_subject_mapping_id);
    }
  }
  return Array.from(poolIds).sort();
}

export interface ReadClientPoolAllocationsAsOfInput {
  clientId: string;
  asOf: Date | string;
  poolSubjectMappingId?: string;
  fundingMeasures?: readonly string[];
}

/**
 * Client-scoped point-in-time allocation read. Returns only this client's
 * attributed pool shares (plus conflict exposure flags without leaking other
 * clients' shares/IDs or pool-scope residual capacity).
 */
export async function readClientPoolAllocationsAsOf(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadClientPoolAllocationsAsOfInput
): Promise<ClientPoolAllocationAsOfView[]> {
  const clientId = assertAllocationNonEmptyString(input.clientId, 'clientId');
  const asOfParsed = parseAllocationTimestampMs(input.asOf, 'asOf');

  const poolIds = input.poolSubjectMappingId
    ? [assertAllocationNonEmptyString(input.poolSubjectMappingId, 'poolSubjectMappingId')]
    : await discoverPoolIdsForClient(conn, tenant, clientId, {
        kind: 'asOf',
        asOfIso: asOfParsed.iso,
      });

  const results: ClientPoolAllocationAsOfView[] = [];
  for (const poolId of poolIds) {
    const poolView = await readPoolAllocationAsOf(conn, tenant, {
      poolSubjectMappingId: poolId,
      asOf: asOfParsed.iso,
      fundingMeasures: input.fundingMeasures,
    });
    results.push(projectClientPoolAllocationAsOfPure(poolView, clientId));
  }
  return results;
}

export interface ReadClientPoolAllocationsForPeriodInput {
  clientId: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  poolSubjectMappingId?: string;
  fundingMeasures?: readonly string[];
}

/**
 * Client-scoped period allocation read over `[periodStart, periodEnd)`.
 * Returns contiguous dated segments scoped strictly to `clientId`.
 */
export async function readClientPoolAllocationsForPeriod(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ReadClientPoolAllocationsForPeriodInput
): Promise<ClientPoolAllocationPeriodView[]> {
  const clientId = assertAllocationNonEmptyString(input.clientId, 'clientId');
  const period = assertAllocationHalfOpenInterval(
    input.periodStart,
    input.periodEnd,
    'periodStart',
    'periodEnd'
  );

  const poolIds = input.poolSubjectMappingId
    ? [assertAllocationNonEmptyString(input.poolSubjectMappingId, 'poolSubjectMappingId')]
    : await discoverPoolIdsForClient(conn, tenant, clientId, {
        kind: 'period',
        startIso: period.startIso,
        endIso: period.endIso!,
      });

  const results: ClientPoolAllocationPeriodView[] = [];
  for (const poolId of poolIds) {
    const periodView = await readPoolAllocationForPeriod(conn, tenant, {
      poolSubjectMappingId: poolId,
      periodStart: period.startIso,
      periodEnd: period.endIso!,
      fundingMeasures: input.fundingMeasures,
    });
    results.push(projectClientPoolAllocationForPeriodPure(periodView, clientId));
  }
  return results;
}
