/**
 * Community Edition inert stub for marketplace shared-pool funding links
 * and effective-dated client allocation persistence/read services.
 *
 * Marketplace pool allocation tables exist only in Enterprise Edition migrations;
 * mutating/storage entry points fail fast with `edition_unavailable`, while
 * read entry points return inert empty values. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceProviderRegistryError,
  type MarketplaceEffectiveDateBasis,
} from './contracts';
import type {
  ClientPoolAllocationAsOfView,
  ClientPoolAllocationPeriodView,
  MarketplaceAllocationConfidenceLevel,
  MarketplaceAllocationSubjectInput,
  MarketplaceIdentityPartitionOutcome,
  MarketplaceIdentityPartitionResolver,
  MarketplacePoolAllocationStatus,
  MarketplacePoolFundingStatus,
  PoolAllocationAsOfView,
  PoolAllocationPeriodView,
  PoolAllocationShareRecord,
} from './poolAllocationContracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace shared-pool allocation storage is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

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
  _conn: Knex | Knex.Transaction,
  _tenant: string
): MarketplacePoolAllocationTableAccessors {
  return editionUnavailable();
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
    candidateClientIds: Array.isArray(row.candidate_client_ids) ? row.candidate_client_ids : [],
    isHeld: Boolean(row.is_held),
    quantity: String(row.quantity),
    unit: row.unit,
    effectiveStart:
      row.effective_start instanceof Date
        ? row.effective_start.toISOString()
        : String(row.effective_start),
    effectiveEnd:
      row.effective_end == null
        ? null
        : row.effective_end instanceof Date
          ? row.effective_end.toISOString()
          : String(row.effective_end),
    effectiveDateBasis: row.effective_date_basis,
    observedAt:
      row.observed_at instanceof Date ? row.observed_at.toISOString() : String(row.observed_at),
    confidenceScore: row.confidence_score != null ? String(row.confidence_score) : null,
    confidenceLevel: row.confidence_level ?? null,
    resolverKey: row.resolver_key,
    partitionRuleRef: row.partition_rule_ref,
    reasonCode: row.reason_code,
    reasonDetail: row.reason_detail,
    sourceEvidenceRef: row.source_evidence_ref,
    resolvedBy: row.resolved_by,
    resolvedAt:
      row.resolved_at == null
        ? null
        : row.resolved_at instanceof Date
          ? row.resolved_at.toISOString()
          : String(row.resolved_at),
    resolutionNote: row.resolution_note,
  };
}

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

export async function linkSubscriptionToPool(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: LinkSubscriptionToPoolInput
): Promise<LinkSubscriptionToPoolResult> {
  return editionUnavailable();
}

export interface UnlinkSubscriptionFromPoolInput {
  poolSubjectMappingId: string;
  subscriptionSubjectMappingId: string;
  unlinkedBy?: string | null;
  effectiveEnd?: Date | string | null;
  linkNote?: string | null;
}

export async function unlinkSubscriptionFromPool(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: UnlinkSubscriptionFromPoolInput
): Promise<MarketplacePoolFundingLinkRow | null> {
  return editionUnavailable();
}

export async function listPoolFundingLinks(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _poolSubjectMappingId: string,
  _options?: { includeInactive?: boolean }
): Promise<MarketplacePoolFundingLinkRow[]> {
  return [];
}

export async function listPoolsFundedBySubscription(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _subscriptionSubjectMappingId: string,
  _options?: { includeInactive?: boolean }
): Promise<MarketplacePoolFundingLinkRow[]> {
  return [];
}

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

export async function recordPoolAllocationOutcomes(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: RecordPoolAllocationOutcomesInput
): Promise<ApplyPoolAllocationResult> {
  return editionUnavailable();
}

export async function applyIdentityPartitionResolver(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ApplyIdentityPartitionResolverInput
): Promise<ApplyPoolAllocationResult> {
  return editionUnavailable();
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

export async function resolvePoolAllocationConflict(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ResolvePoolAllocationConflictInput
): Promise<ResolvePoolAllocationConflictResult> {
  return editionUnavailable();
}

export interface ClosePoolAllocationShareInput {
  poolSubjectMappingId: string;
  allocationSubjectKey: string;
  effectiveEnd: Date | string;
}

export async function closePoolAllocationShare(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ClosePoolAllocationShareInput
): Promise<MarketplacePoolAllocationShareRow | null> {
  return editionUnavailable();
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
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _poolSubjectMappingId: string,
  _options?: ListPoolAllocationSharesOptions
): Promise<MarketplacePoolAllocationShareRow[]> {
  return [];
}

export interface ReadPoolAllocationAsOfInput {
  poolSubjectMappingId: string;
  asOf: Date | string;
  fundingMeasures?: readonly string[];
}

export async function readPoolAllocationAsOf(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  input: ReadPoolAllocationAsOfInput
): Promise<PoolAllocationAsOfView> {
  const asOfIso =
    input.asOf instanceof Date ? input.asOf.toISOString() : new Date(input.asOf).toISOString();
  return {
    poolSubjectMappingId: input.poolSubjectMappingId,
    serviceId: '',
    connectionId: null,
    externalIdentityId: null,
    unit: null,
    asOf: asOfIso,
    fundingStatus: 'missing',
    fundingSubscriptionCount: 0,
    fundingSubscriptions: [],
    missingFundingSubscriptionIds: [],
    totalFundedQuantity: null,
    knownFundedQuantity: null,
    totalAssignedQuantity: '0.000000',
    totalAssignedSubjectCount: 0,
    totalUniqueAllocatedQuantity: '0.000000',
    clientAllocations: [],
    unallocated: { totalQuantity: '0.000000', subjectCount: 0, shares: [] },
    conflicting: { totalQuantity: '0.000000', subjectCount: 0, shares: [] },
    residualQuantity: null,
    overAllocatedQuantity: null,
    isOverAllocated: false,
    hasConflicts: false,
    hasHeldChanges: false,
    hasUnallocated: false,
    hasMissingFunding: true,
  };
}

export interface ReadPoolAllocationForPeriodInput {
  poolSubjectMappingId: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  fundingMeasures?: readonly string[];
}

export async function readPoolAllocationForPeriod(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  input: ReadPoolAllocationForPeriodInput
): Promise<PoolAllocationPeriodView> {
  const startIso =
    input.periodStart instanceof Date
      ? input.periodStart.toISOString()
      : new Date(input.periodStart).toISOString();
  const endIso =
    input.periodEnd instanceof Date
      ? input.periodEnd.toISOString()
      : new Date(input.periodEnd).toISOString();
  return {
    poolSubjectMappingId: input.poolSubjectMappingId,
    serviceId: '',
    unit: null,
    periodStart: startIso,
    periodEnd: endIso,
    segments: [],
    hasConflictsInPeriod: false,
    hasMissingFundingInPeriod: true,
  };
}

export interface ReadClientPoolAllocationsAsOfInput {
  clientId: string;
  asOf: Date | string;
  poolSubjectMappingId?: string;
  fundingMeasures?: readonly string[];
}

export async function readClientPoolAllocationsAsOf(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReadClientPoolAllocationsAsOfInput
): Promise<ClientPoolAllocationAsOfView[]> {
  return [];
}

export interface ReadClientPoolAllocationsForPeriodInput {
  clientId: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  poolSubjectMappingId?: string;
  fundingMeasures?: readonly string[];
}

export async function readClientPoolAllocationsForPeriod(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _input: ReadClientPoolAllocationsForPeriodInput
): Promise<ClientPoolAllocationPeriodView[]> {
  return [];
}
