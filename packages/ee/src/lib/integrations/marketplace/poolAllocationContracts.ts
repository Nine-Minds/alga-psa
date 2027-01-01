/**
 * Community Edition counterpart for marketplace shared-pool allocation
 * contracts, identity-partition resolver seam, and validation types.
 * Imports nothing from `ee/`.
 */
import type {
  MarketplaceEffectiveDateBasis,
  MarketplaceValueStatus,
} from './contracts';
import {
  MarketplaceMappingError,
  assertEffectiveDateBasis as assertCatalogEffectiveDateBasis,
  assertHalfOpenInterval as assertCatalogHalfOpenInterval,
  normalizeNumeric20_6,
  parseIsoTimestampMs as parseCatalogIsoTimestampMs,
} from './catalogMappingContracts';

export const MARKETPLACE_POOL_FUNDING_STATUSES = ['active', 'inactive'] as const;
export type MarketplacePoolFundingStatus =
  (typeof MARKETPLACE_POOL_FUNDING_STATUSES)[number];

export const MARKETPLACE_POOL_ALLOCATION_STATUSES = [
  'unique',
  'unallocated',
  'conflicting',
] as const;
export type MarketplacePoolAllocationStatus =
  (typeof MARKETPLACE_POOL_ALLOCATION_STATUSES)[number];

export const MARKETPLACE_ALLOCATION_CONFIDENCE_LEVELS = [
  'high',
  'medium',
  'low',
  'manual',
] as const;
export type MarketplaceAllocationConfidenceLevel =
  (typeof MARKETPLACE_ALLOCATION_CONFIDENCE_LEVELS)[number];

export const MARKETPLACE_SUBSCRIPTION_CAPACITY_STATUSES = [
  'available',
  'explicit_zero',
  'missing',
  'stale',
  'unsupported',
  'removed',
] as const;
export type MarketplaceSubscriptionCapacityStatus =
  (typeof MARKETPLACE_SUBSCRIPTION_CAPACITY_STATUSES)[number];

export const MARKETPLACE_POOL_FUNDING_AGGREGATE_STATUSES = [
  'available',
  'explicit_zero',
  'missing',
  'partial',
  'unit_mismatch',
] as const;
export type MarketplacePoolFundingAggregateStatus =
  (typeof MARKETPLACE_POOL_FUNDING_AGGREGATE_STATUSES)[number];

export type MarketplaceAllocationErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_interval'
  | 'invalid_timestamp'
  | 'invalid_quantity'
  | 'invalid_confidence'
  | 'unit_mismatch'
  | 'product_mismatch'
  | 'overlap_conflict'
  | 'duplicate_conflict'
  | 'pool_not_found'
  | 'subscription_not_found'
  | 'subject_not_found'
  | 'client_not_found'
  | 'invalid_allocation_state';

export class MarketplaceAllocationError extends Error {
  public readonly code: MarketplaceAllocationErrorCode;

  constructor(code: MarketplaceAllocationErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceAllocationError';
    this.code = code;
  }
}

export interface MarketplaceAllocationConfidence {
  readonly score?: string | number | null;
  readonly level?: MarketplaceAllocationConfidenceLevel | null;
}

export interface MarketplaceAllocationSubjectInput {
  readonly allocationSubjectKey: string;
  readonly assigneeExternalId?: string | null;
  readonly connectionId?: string | null;
  readonly assignmentIdentityId?: string | null;
  readonly sourceObservationId?: string | null;
  readonly sourceEvidenceRef?: string | null;
  readonly quantity: string;
  readonly unit: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceIdentityPartitionRequest {
  readonly tenant: string;
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly poolExternalIdentityId?: string | null;
  readonly poolUnitOfMeasure?: string | null;
  readonly effectiveAt: string;
  readonly effectiveEnd?: string | null;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis;
  readonly observedAt: string;
  readonly subjects: readonly MarketplaceAllocationSubjectInput[];
}

export interface MarketplaceUniquePartitionOutcome {
  readonly allocationSubjectKey: string;
  readonly status: 'unique';
  readonly clientId: string;
  readonly candidateClientIds?: readonly string[];
  readonly isHeld?: false;
  readonly confidence?: MarketplaceAllocationConfidence | null;
  readonly partitionRuleRef?: string | null;
  readonly reasonCode?: string | null;
  readonly reasonDetail?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceUnallocatedPartitionOutcome {
  readonly allocationSubjectKey: string;
  readonly status: 'unallocated';
  readonly clientId: null;
  readonly candidateClientIds?: readonly [];
  readonly isHeld?: false;
  readonly confidence?: MarketplaceAllocationConfidence | null;
  readonly partitionRuleRef?: string | null;
  readonly reasonCode: string;
  readonly reasonDetail?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceConflictingPartitionOutcome {
  readonly allocationSubjectKey: string;
  readonly status: 'conflicting';
  readonly clientId: null;
  readonly candidateClientIds: readonly string[];
  readonly isHeld?: true;
  readonly confidence?: MarketplaceAllocationConfidence | null;
  readonly partitionRuleRef?: string | null;
  readonly reasonCode: string;
  readonly reasonDetail?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type MarketplaceIdentityPartitionOutcome =
  | MarketplaceUniquePartitionOutcome
  | MarketplaceUnallocatedPartitionOutcome
  | MarketplaceConflictingPartitionOutcome;

export interface NormalizedPartitionOutcome {
  readonly allocationSubjectKey: string;
  readonly allocationStatus: MarketplacePoolAllocationStatus;
  readonly clientId: string | null;
  readonly candidateClientIds: readonly string[];
  readonly isHeld: boolean;
  readonly confidenceScore: string | null;
  readonly confidenceLevel: MarketplaceAllocationConfidenceLevel | null;
  readonly partitionRuleRef: string | null;
  readonly reasonCode: string | null;
  readonly reasonDetail: string | null;
  readonly metadata: Record<string, unknown>;
}

export interface MarketplaceIdentityPartitionResolver {
  readonly resolverKey: string;
  resolvePartition(
    request: MarketplaceIdentityPartitionRequest
  ):
    | Promise<readonly MarketplaceIdentityPartitionOutcome[]>
    | readonly MarketplaceIdentityPartitionOutcome[];
}

export interface PoolMetadataRef {
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly connectionId?: string | null;
  readonly externalIdentityId?: string | null;
  readonly unitOfMeasure?: string | null;
}

export interface SubscriptionCapacityObservationCandidate {
  readonly observation_id: string;
  readonly entity_family: string;
  readonly measure: string;
  readonly unit: string;
  readonly quantity_value: string | null;
  readonly unit_amount: string | null;
  readonly currency_code: string | null;
  readonly effective_at: Date | string | null;
  readonly effective_start: Date | string | null;
  readonly effective_end: Date | string | null;
  readonly effective_date_basis: MarketplaceEffectiveDateBasis;
  readonly observed_at: Date | string;
  readonly source_evidence_ref: string;
  readonly value_status: MarketplaceValueStatus;
  readonly created_at: Date | string;
}

export interface PoolFundingLinkInput {
  readonly fundingLinkId: string;
  readonly subscriptionSubjectMappingId: string;
  readonly connectionId: string;
  readonly externalIdentityId: string;
  readonly serviceId: string;
  readonly supplierOfferId: string | null;
  readonly billingTerm: string | null;
  readonly commitmentTerm: string | null;
  readonly unitOfMeasure: string | null;
  readonly status: MarketplacePoolFundingStatus;
  readonly effectiveStart: Date | string;
  readonly effectiveEnd: Date | string | null;
}

export interface PoolFundingSubscriptionSnapshot {
  readonly fundingLinkId: string;
  readonly subscriptionSubjectMappingId: string;
  readonly connectionId: string;
  readonly externalIdentityId: string;
  readonly supplierOfferId: string | null;
  readonly billingTerm: string | null;
  readonly commitmentTerm: string | null;
  readonly unitOfMeasure: string | null;
  readonly linkEffectiveStart: string;
  readonly linkEffectiveEnd: string | null;
  readonly capacityStatus: MarketplaceSubscriptionCapacityStatus;
  readonly fundedQuantity: string | null;
  readonly unit: string | null;
  readonly observationId: string | null;
  readonly sourceEvidenceRef: string | null;
  readonly effectiveAt: string | null;
  readonly effectiveStart: string | null;
  readonly effectiveEnd: string | null;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis | null;
  readonly observedAt: string | null;
  readonly valueStatus: MarketplaceValueStatus | null;
}

export interface PoolAllocationShareRecord {
  readonly allocationShareId: string;
  readonly poolSubjectMappingId: string;
  readonly allocationSubjectKey: string;
  readonly assigneeExternalId: string | null;
  readonly connectionId: string | null;
  readonly assignmentIdentityId: string | null;
  readonly sourceObservationId: string | null;
  readonly allocationStatus: MarketplacePoolAllocationStatus;
  readonly clientId: string | null;
  readonly candidateClientIds: readonly string[];
  readonly isHeld: boolean;
  readonly quantity: string;
  readonly unit: string;
  readonly effectiveStart: string;
  readonly effectiveEnd: string | null;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis;
  readonly observedAt: string;
  readonly confidenceScore: string | null;
  readonly confidenceLevel: MarketplaceAllocationConfidenceLevel | null;
  readonly resolverKey: string;
  readonly partitionRuleRef: string | null;
  readonly reasonCode: string | null;
  readonly reasonDetail: string | null;
  readonly sourceEvidenceRef: string | null;
  readonly resolvedBy: string | null;
  readonly resolvedAt: string | null;
  readonly resolutionNote: string | null;
}

export interface ClientPoolShareSummary {
  readonly clientId: string;
  readonly allocatedQuantity: string;
  readonly subjectCount: number;
  readonly shares: readonly PoolAllocationShareRecord[];
}

export interface PoolAllocationBucketSummary {
  readonly totalQuantity: string;
  readonly subjectCount: number;
  readonly shares: readonly PoolAllocationShareRecord[];
}

export interface PoolAllocationAsOfView {
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly connectionId: string | null;
  readonly externalIdentityId: string | null;
  readonly unit: string | null;
  readonly asOf: string;
  readonly fundingStatus: MarketplacePoolFundingAggregateStatus;
  readonly fundingSubscriptionCount: number;
  readonly fundingSubscriptions: readonly PoolFundingSubscriptionSnapshot[];
  readonly missingFundingSubscriptionIds: readonly string[];
  readonly totalFundedQuantity: string | null;
  readonly knownFundedQuantity: string | null;
  readonly totalAssignedQuantity: string;
  readonly totalAssignedSubjectCount: number;
  readonly totalUniqueAllocatedQuantity: string;
  readonly clientAllocations: readonly ClientPoolShareSummary[];
  readonly unallocated: PoolAllocationBucketSummary;
  readonly conflicting: PoolAllocationBucketSummary;
  readonly residualQuantity: string | null;
  readonly overAllocatedQuantity: string | null;
  readonly isOverAllocated: boolean;
  readonly hasConflicts: boolean;
  readonly hasHeldChanges: boolean;
  readonly hasUnallocated: boolean;
  readonly hasMissingFunding: boolean;
}

export interface PoolAllocationPeriodSegment {
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly snapshot: PoolAllocationAsOfView;
}

export interface PoolAllocationPeriodView {
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly unit: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly segments: readonly PoolAllocationPeriodSegment[];
  readonly hasConflictsInPeriod: boolean;
  readonly hasMissingFundingInPeriod: boolean;
}

export interface ClientPoolAllocationAsOfView {
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly clientId: string;
  readonly unit: string | null;
  readonly asOf: string;
  readonly allocatedQuantity: string;
  readonly subjectCount: number;
  readonly shares: readonly PoolAllocationShareRecord[];
  readonly hasHeldConflictsForClient: boolean;
  readonly heldConflictCountForClient: number;
  readonly heldConflictQuantityForClient: string;
  readonly heldConflictSubjectKeys: readonly string[];
}

export interface ClientPoolAllocationPeriodSegment {
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly allocation: ClientPoolAllocationAsOfView;
}

export interface ClientPoolAllocationPeriodView {
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly clientId: string;
  readonly unit: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly segments: readonly ClientPoolAllocationPeriodSegment[];
  readonly hasHeldConflictsInPeriod: boolean;
}

export type ShareTransitionPlan =
  | {
      readonly action: 'unchanged';
      readonly existingShare: PoolAllocationShareRecord;
    }
  | {
      readonly action: 'create';
    }
  | {
      readonly action: 'transition';
      readonly closeShare: PoolAllocationShareRecord;
      readonly closeAtIso: string;
    };

export function assertAllocationNonEmptyString(
  value: unknown,
  fieldName: string,
  errorCode: MarketplaceAllocationErrorCode = 'invalid_input'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceAllocationError(
      errorCode,
      `${fieldName} must be a non-empty string.`
    );
  }
  return value.trim();
}

export function parseAllocationTimestampMs(
  value: Date | string,
  fieldName: string
): { iso: string; ms: number } {
  try {
    return parseCatalogIsoTimestampMs(value, fieldName);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceAllocationError('invalid_timestamp', error.message);
    }
    throw error;
  }
}

export function assertAllocationHalfOpenInterval(
  start: Date | string,
  end: Date | string | null | undefined,
  startField = 'effectiveStart',
  endField = 'effectiveEnd'
): { startIso: string; endIso: string | null; startMs: number; endMs: number | null } {
  try {
    return assertCatalogHalfOpenInterval(start, end, startField, endField);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceAllocationError(
        error.code === 'invalid_timestamp' ? 'invalid_timestamp' : 'invalid_interval',
        error.message
      );
    }
    throw error;
  }
}

export function assertAllocationEffectiveDateBasis(
  value: unknown
): MarketplaceEffectiveDateBasis {
  try {
    return assertCatalogEffectiveDateBasis(value);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceAllocationError('invalid_input', error.message);
    }
    throw error;
  }
}

export function normalizeAllocationQuantity(
  value: string,
  fieldName = 'quantity'
): string {
  try {
    return normalizeNumeric20_6(value, fieldName, { allowNegative: false });
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceAllocationError('invalid_quantity', error.message);
    }
    throw error;
  }
}

export function normalizeConfidenceScore(
  value: string | number | null | undefined
): string | null {
  if (value == null) return null;
  const raw = typeof value === 'number' ? String(value) : value.trim();
  if (!/^(\d+)(?:\.(\d+))?$/.test(raw)) {
    throw new MarketplaceAllocationError(
      'invalid_confidence',
      `confidence.score must be a decimal between 0 and 1 (got ${JSON.stringify(value)}).`
    );
  }
  const num = Number(raw);
  if (Number.isNaN(num) || num < 0 || num > 1) {
    throw new MarketplaceAllocationError(
      'invalid_confidence',
      `confidence.score must be between 0 and 1 inclusive (got ${JSON.stringify(value)}).`
    );
  }
  return num.toFixed(4);
}

export function normalizeConfidenceLevel(
  value: unknown
): MarketplaceAllocationConfidenceLevel | null {
  if (value == null) return null;
  if (
    typeof value !== 'string' ||
    !(MARKETPLACE_ALLOCATION_CONFIDENCE_LEVELS as readonly string[]).includes(value)
  ) {
    throw new MarketplaceAllocationError(
      'invalid_confidence',
      `Invalid confidence.level "${String(value)}".`
    );
  }
  return value as MarketplaceAllocationConfidenceLevel;
}

export function normalizeUnitOfMeasure(
  value: string | null | undefined
): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function areUnitsCompatible(
  unitA: string | null | undefined,
  unitB: string | null | undefined
): boolean {
  const normA = normalizeUnitOfMeasure(unitA);
  const normB = normalizeUnitOfMeasure(unitB);
  if (!normA || !normB) return true;
  return normA.toLowerCase() === normB.toLowerCase();
}

export function assertCompatibleUnitOfMeasure(
  unitA: string | null | undefined,
  unitB: string | null | undefined,
  labelA = 'pool unit',
  labelB = 'subscription unit'
): string | null {
  const normA = normalizeUnitOfMeasure(unitA);
  const normB = normalizeUnitOfMeasure(unitB);
  if (normA && normB && normA.toLowerCase() !== normB.toLowerCase()) {
    throw new MarketplaceAllocationError(
      'unit_mismatch',
      `Incompatible unit of measure: ${labelA} "${normA}" does not match ${labelB} "${normB}".`
    );
  }
  return normA ?? normB ?? null;
}

export function classifyPartitionCandidates(input: {
  allocationSubjectKey: string;
  candidateClientIds: readonly string[];
  confidence?: MarketplaceAllocationConfidence | null;
  partitionRuleRef?: string | null;
  unallocatedReasonCode?: string;
  conflictingReasonCode?: string;
  reasonDetail?: string | null;
  metadata?: Readonly<Record<string, unknown>>;
}): MarketplaceIdentityPartitionOutcome {
  const allocationSubjectKey = assertAllocationNonEmptyString(
    input.allocationSubjectKey,
    'allocationSubjectKey'
  );
  const uniqueIds = Array.from(
    new Set(input.candidateClientIds.map((id) => id.trim()).filter(Boolean))
  ).sort();
  if (uniqueIds.length === 0) {
    return {
      allocationSubjectKey,
      status: 'unallocated',
      clientId: null,
      candidateClientIds: [],
      isHeld: false,
      confidence: input.confidence ?? null,
      partitionRuleRef: input.partitionRuleRef ?? null,
      reasonCode: input.unallocatedReasonCode ?? 'no_matching_client_partition',
      reasonDetail: input.reasonDetail ?? null,
      metadata: input.metadata ?? {},
    };
  }
  if (uniqueIds.length === 1) {
    return {
      allocationSubjectKey,
      status: 'unique',
      clientId: uniqueIds[0],
      candidateClientIds: uniqueIds,
      isHeld: false,
      confidence: input.confidence ?? null,
      partitionRuleRef: input.partitionRuleRef ?? null,
      reasonCode: null,
      reasonDetail: input.reasonDetail ?? null,
      metadata: input.metadata ?? {},
    };
  }
  return {
    allocationSubjectKey,
    status: 'conflicting',
    clientId: null,
    candidateClientIds: uniqueIds,
    isHeld: true,
    confidence: input.confidence ?? null,
    partitionRuleRef: input.partitionRuleRef ?? null,
    reasonCode: input.conflictingReasonCode ?? 'multiple_matching_client_partitions',
    reasonDetail: input.reasonDetail ?? null,
    metadata: input.metadata ?? {},
  };
}

export function normalizePartitionOutcome(
  outcome: MarketplaceIdentityPartitionOutcome
): NormalizedPartitionOutcome {
  const allocationSubjectKey = assertAllocationNonEmptyString(
    outcome.allocationSubjectKey,
    'outcome.allocationSubjectKey'
  );
  if (outcome.status === 'unique') {
    const clientId = assertAllocationNonEmptyString(
      outcome.clientId,
      'outcome.clientId',
      'invalid_allocation_state'
    );
    return {
      allocationSubjectKey,
      allocationStatus: 'unique',
      clientId,
      candidateClientIds: [clientId],
      isHeld: false,
      confidenceScore: normalizeConfidenceScore(outcome.confidence?.score),
      confidenceLevel: normalizeConfidenceLevel(outcome.confidence?.level),
      partitionRuleRef: outcome.partitionRuleRef?.trim() || null,
      reasonCode: outcome.reasonCode?.trim() || null,
      reasonDetail: outcome.reasonDetail?.trim() || null,
      metadata: outcome.metadata ? { ...outcome.metadata } : {},
    };
  }
  if (outcome.status === 'unallocated') {
    return {
      allocationSubjectKey,
      allocationStatus: 'unallocated',
      clientId: null,
      candidateClientIds: [],
      isHeld: false,
      confidenceScore: normalizeConfidenceScore(outcome.confidence?.score),
      confidenceLevel: normalizeConfidenceLevel(outcome.confidence?.level),
      partitionRuleRef: outcome.partitionRuleRef?.trim() || null,
      reasonCode: assertAllocationNonEmptyString(
        outcome.reasonCode,
        'outcome.reasonCode',
        'invalid_allocation_state'
      ),
      reasonDetail: outcome.reasonDetail?.trim() || null,
      metadata: outcome.metadata ? { ...outcome.metadata } : {},
    };
  }
  const candidates = Array.from(
    new Set(outcome.candidateClientIds.map((id) => id.trim()).filter(Boolean))
  ).sort();
  if (candidates.length < 2) {
    throw new MarketplaceAllocationError(
      'invalid_allocation_state',
      `Conflicting outcome for "${allocationSubjectKey}" requires at least 2 distinct candidateClientIds.`
    );
  }
  return {
    allocationSubjectKey,
    allocationStatus: 'conflicting',
    clientId: null,
    candidateClientIds: candidates,
    isHeld: true,
    confidenceScore: normalizeConfidenceScore(outcome.confidence?.score),
    confidenceLevel: normalizeConfidenceLevel(outcome.confidence?.level),
    partitionRuleRef: outcome.partitionRuleRef?.trim() || null,
    reasonCode: assertAllocationNonEmptyString(
      outcome.reasonCode,
      'outcome.reasonCode',
      'invalid_allocation_state'
    ),
    reasonDetail: outcome.reasonDetail?.trim() || null,
    metadata: outcome.metadata ? { ...outcome.metadata } : {},
  };
}

export function createStaticIdentityPartitionResolver(
  resolverKey: string,
  resolveSubject: (
    subject: MarketplaceAllocationSubjectInput,
    request: MarketplaceIdentityPartitionRequest
  ) => MarketplaceIdentityPartitionOutcome
): MarketplaceIdentityPartitionResolver {
  const key = assertAllocationNonEmptyString(resolverKey, 'resolverKey');
  return {
    resolverKey: key,
    resolvePartition(request) {
      return request.subjects.map((subject) => resolveSubject(subject, request));
    },
  };
}

export function planShareIntervalTransitionPure(
  _existingShares: readonly PoolAllocationShareRecord[],
  _incoming: {
    allocationStatus: MarketplacePoolAllocationStatus;
    clientId: string | null;
    candidateClientIds: readonly string[];
    isHeld: boolean;
    quantity: string;
    unit: string;
    effectiveStart: Date | string;
    effectiveEnd?: Date | string | null;
  }
): ShareTransitionPlan {
  throw new MarketplaceAllocationError(
    'edition_unavailable',
    'Marketplace shared-pool allocation planning is only available in Alga PSA Enterprise Edition.'
  );
}

export function resolveSubscriptionCapacityAtPure(
  link: PoolFundingLinkInput,
  _observations: readonly SubscriptionCapacityObservationCandidate[],
  _asOf: Date | string,
  _options?: { fundingMeasures?: readonly string[] }
): PoolFundingSubscriptionSnapshot {
  const startIso = parseAllocationTimestampMs(
    link.effectiveStart,
    'fundingLink.effectiveStart'
  ).iso;
  const endIso =
    link.effectiveEnd != null
      ? parseAllocationTimestampMs(link.effectiveEnd, 'fundingLink.effectiveEnd').iso
      : null;
  return {
    fundingLinkId: link.fundingLinkId,
    subscriptionSubjectMappingId: link.subscriptionSubjectMappingId,
    connectionId: link.connectionId,
    externalIdentityId: link.externalIdentityId,
    supplierOfferId: link.supplierOfferId,
    billingTerm: link.billingTerm,
    commitmentTerm: link.commitmentTerm,
    unitOfMeasure: link.unitOfMeasure,
    linkEffectiveStart: startIso,
    linkEffectiveEnd: endIso,
    capacityStatus: 'missing',
    fundedQuantity: null,
    unit: link.unitOfMeasure,
    observationId: null,
    sourceEvidenceRef: null,
    effectiveAt: null,
    effectiveStart: null,
    effectiveEnd: null,
    effectiveDateBasis: null,
    observedAt: null,
    valueStatus: null,
  };
}

export function evaluatePoolAllocationAsOfPure(input: {
  pool: PoolMetadataRef;
  asOf: Date | string;
  fundingSnapshots: readonly PoolFundingSubscriptionSnapshot[];
  shares: readonly PoolAllocationShareRecord[];
}): PoolAllocationAsOfView {
  const asOfIso = parseAllocationTimestampMs(input.asOf, 'asOf').iso;
  return {
    poolSubjectMappingId: input.pool.poolSubjectMappingId,
    serviceId: input.pool.serviceId,
    connectionId: input.pool.connectionId ?? null,
    externalIdentityId: input.pool.externalIdentityId ?? null,
    unit: normalizeUnitOfMeasure(input.pool.unitOfMeasure),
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

export function evaluatePoolAllocationForPeriodPure(input: {
  pool: PoolMetadataRef;
  periodStart: Date | string;
  periodEnd: Date | string;
  fundingLinks: readonly PoolFundingLinkInput[];
  observationsBySubscriptionMappingId: ReadonlyMap<
    string,
    readonly SubscriptionCapacityObservationCandidate[]
  >;
  shares: readonly PoolAllocationShareRecord[];
  fundingMeasures?: readonly string[];
}): PoolAllocationPeriodView {
  const period = assertAllocationHalfOpenInterval(
    input.periodStart,
    input.periodEnd,
    'periodStart',
    'periodEnd'
  );
  return {
    poolSubjectMappingId: input.pool.poolSubjectMappingId,
    serviceId: input.pool.serviceId,
    unit: normalizeUnitOfMeasure(input.pool.unitOfMeasure),
    periodStart: period.startIso,
    periodEnd: period.endIso!,
    segments: [],
    hasConflictsInPeriod: false,
    hasMissingFundingInPeriod: true,
  };
}

export function projectClientPoolAllocationAsOfPure(
  poolView: PoolAllocationAsOfView,
  clientId: string
): ClientPoolAllocationAsOfView {
  return {
    poolSubjectMappingId: poolView.poolSubjectMappingId,
    serviceId: poolView.serviceId,
    clientId,
    unit: poolView.unit,
    asOf: poolView.asOf,
    allocatedQuantity: '0.000000',
    subjectCount: 0,
    shares: [],
    hasHeldConflictsForClient: false,
    heldConflictCountForClient: 0,
    heldConflictQuantityForClient: '0.000000',
    heldConflictSubjectKeys: [],
  };
}

export function projectClientPoolAllocationForPeriodPure(
  periodView: PoolAllocationPeriodView,
  clientId: string
): ClientPoolAllocationPeriodView {
  return {
    poolSubjectMappingId: periodView.poolSubjectMappingId,
    serviceId: periodView.serviceId,
    clientId,
    unit: periodView.unit,
    periodStart: periodView.periodStart,
    periodEnd: periodView.periodEnd,
    segments: [],
    hasHeldConflictsInPeriod: false,
  };
}
