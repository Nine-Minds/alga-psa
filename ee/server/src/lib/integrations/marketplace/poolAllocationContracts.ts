/**
 * Contracts, identity-partition resolver seam, validation primitives, and pure
 * allocation/aggregation helpers for shared licence pools
 * (plan pl-1c2265e9, slice S5, features F013, F014).
 *
 * Dark slice: pure types, error classes, resolver seam, and lossless BigInt
 * micro-unit evaluation logic consumed by EE persistence/read services and
 * downstream slices (S8, S10, S13, S17).
 */
import type {
  MarketplaceEffectiveDateBasis,
  MarketplaceValueStatus,
} from './contracts';
import {
  MarketplaceMappingError,
  assertEffectiveDateBasis as assertCatalogEffectiveDateBasis,
  assertHalfOpenInterval as assertCatalogHalfOpenInterval,
  decimal6ToScaledBigInt,
  normalizeNumeric20_6,
  parseIsoTimestampMs as parseCatalogIsoTimestampMs,
  scaledBigIntToDecimal6,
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

// ── Identity Partition Resolver Seam (F013) ──────────────────────────────────

export interface MarketplaceAllocationConfidence {
  /** Normalized confidence score in [0, 1] (stored as numeric(5, 4)). */
  readonly score?: string | number | null;
  readonly level?: MarketplaceAllocationConfidenceLevel | null;
}

export interface MarketplaceAllocationSubjectInput {
  /** Stable identifier for the allocated subject within the pool (e.g. user UPN/object ID). */
  readonly allocationSubjectKey: string;
  readonly assigneeExternalId?: string | null;
  readonly connectionId?: string | null;
  readonly assignmentIdentityId?: string | null;
  readonly sourceObservationId?: string | null;
  readonly sourceEvidenceRef?: string | null;
  /** Exact decimal string for seats (e.g. "1" or "1.000000") or fractional usage. */
  readonly quantity: string;
  /** Explicit unit (e.g. "seat", "seat_month"). Never implied. */
  readonly unit: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceIdentityPartitionRequest {
  readonly tenant: string;
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly poolExternalIdentityId?: string | null;
  readonly poolUnitOfMeasure?: string | null;
  /** Inclusive effective start instant (ISO-8601) for the resolution. */
  readonly effectiveAt: string;
  /** Optional exclusive effective end instant (ISO-8601) for bounded windows. */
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
  /** Two or more distinct candidate client IDs that matched this subject. */
  readonly candidateClientIds: readonly string[];
  /** Conflicting outcomes are always explicitly held and never auto-attributed. */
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

/**
 * Pluggable identity partition resolver seam.
 *
 * Directory/Entra partition integrations (or synthetic test fixtures) implement
 * this contract to attribute stable pool subjects to tenant clients without
 * coupling the marketplace core to any specific directory provider.
 */
export interface MarketplaceIdentityPartitionResolver {
  readonly resolverKey: string;
  resolvePartition(
    request: MarketplaceIdentityPartitionRequest
  ):
    | Promise<readonly MarketplaceIdentityPartitionOutcome[]>
    | readonly MarketplaceIdentityPartitionOutcome[];
}

// ── Pure Read Model & Snapshot Types ─────────────────────────────────────────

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
  /** Complete funded capacity across all active funding links; null when any funding is missing/partial/mismatched. */
  readonly totalFundedQuantity: string | null;
  /** Partial sum of available/explicit_zero funding links when fundingStatus === 'partial', or equals totalFundedQuantity when complete. */
  readonly knownFundedQuantity: string | null;
  /** Total pool assignments counted exactly once regardless of how many subscriptions fund the pool. */
  readonly totalAssignedQuantity: string;
  readonly totalAssignedSubjectCount: number;
  readonly totalUniqueAllocatedQuantity: string;
  readonly clientAllocations: readonly ClientPoolShareSummary[];
  readonly unallocated: PoolAllocationBucketSummary;
  readonly conflicting: PoolAllocationBucketSummary;
  /** Pool-scope residual (max(0, funded - assigned)), never auto-allocated to clients; null when funding is missing/partial/mismatched. */
  readonly residualQuantity: string | null;
  /** Pool-scope over-allocation (max(0, assigned - funded)); null when funding is missing/partial/mismatched. */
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
  /** Held conflicts referencing this client (without exposing other clients' IDs or attributing residual). */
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

// ── Validation & Normalization Helpers ───────────────────────────────────────

const VALID_CONFIDENCE_LEVELS = new Set<string>(
  MARKETPLACE_ALLOCATION_CONFIDENCE_LEVELS
);
const CONFIDENCE_PATTERN = /^(\d+)(?:\.(\d+))?$/;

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
  if (!raw || !CONFIDENCE_PATTERN.test(raw)) {
    throw new MarketplaceAllocationError(
      'invalid_confidence',
      `confidence.score must be a decimal between 0 and 1 (got ${JSON.stringify(value)}).`
    );
  }
  const match = CONFIDENCE_PATTERN.exec(raw)!;
  const intPart = BigInt(match[1]);
  const fracRaw = match[2] ?? '';
  if (fracRaw.length > 4) {
    throw new MarketplaceAllocationError(
      'invalid_confidence',
      `confidence.score supports at most 4 decimal places (got ${JSON.stringify(value)}).`
    );
  }
  const fracScaled = BigInt(fracRaw.padEnd(4, '0'));
  const totalScaled = intPart * 10_000n + fracScaled;
  if (totalScaled < 0n || totalScaled > 10_000n) {
    throw new MarketplaceAllocationError(
      'invalid_confidence',
      `confidence.score must be between 0 and 1 inclusive (got ${JSON.stringify(value)}).`
    );
  }
  const outInt = totalScaled / 10_000n;
  const outFrac = (totalScaled % 10_000n).toString().padStart(4, '0');
  return `${outInt.toString()}.${outFrac}`;
}

export function normalizeConfidenceLevel(
  value: unknown
): MarketplaceAllocationConfidenceLevel | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !VALID_CONFIDENCE_LEVELS.has(value)) {
    throw new MarketplaceAllocationError(
      'invalid_confidence',
      `Invalid confidence.level "${String(value)}". Expected one of: ${MARKETPLACE_ALLOCATION_CONFIDENCE_LEVELS.join(', ')}.`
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

function dedupeSortedIds(values: readonly string[] | undefined | null): string[] {
  if (!values) return [];
  const set = new Set<string>();
  for (const raw of values) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      set.add(raw.trim());
    }
  }
  return Array.from(set).sort();
}

/**
 * Pure helper for resolvers: classifies a candidate client list into a typed
 * `unique`, `unallocated`, or `conflicting` (held) partition outcome.
 */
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
  const uniqueIds = dedupeSortedIds(input.candidateClientIds);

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
      reasonDetail: input.reasonDetail ?? 'No client identity partition matched subject.',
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
    reasonDetail:
      input.reasonDetail ??
      `Subject matched ${uniqueIds.length} distinct client partitions and is held for resolution.`,
    metadata: input.metadata ?? {},
  };
}

/**
 * Validate and normalize a resolver outcome into canonical storage/evaluation form.
 */
export function normalizePartitionOutcome(
  outcome: MarketplaceIdentityPartitionOutcome
): NormalizedPartitionOutcome {
  const allocationSubjectKey = assertAllocationNonEmptyString(
    outcome.allocationSubjectKey,
    'outcome.allocationSubjectKey'
  );
  const confidenceScore = normalizeConfidenceScore(outcome.confidence?.score);
  const confidenceLevel = normalizeConfidenceLevel(outcome.confidence?.level);
  const partitionRuleRef = outcome.partitionRuleRef?.trim() || null;
  const reasonDetail = outcome.reasonDetail?.trim() || null;
  const metadata = outcome.metadata ? { ...outcome.metadata } : {};

  if (outcome.status === 'unique') {
    const clientId = assertAllocationNonEmptyString(
      outcome.clientId,
      'outcome.clientId',
      'invalid_allocation_state'
    );
    if ((outcome.isHeld as boolean | undefined) === true) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Unique allocation outcome for "${allocationSubjectKey}" cannot be marked isHeld=true.`
      );
    }
    const candidates = dedupeSortedIds(
      outcome.candidateClientIds && outcome.candidateClientIds.length > 0
        ? outcome.candidateClientIds
        : [clientId]
    );
    if (candidates.length !== 1 || candidates[0] !== clientId) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Unique allocation outcome for "${allocationSubjectKey}" must not carry conflicting candidateClientIds.`
      );
    }
    return {
      allocationSubjectKey,
      allocationStatus: 'unique',
      clientId,
      candidateClientIds: candidates,
      isHeld: false,
      confidenceScore,
      confidenceLevel,
      partitionRuleRef,
      reasonCode: outcome.reasonCode?.trim() || null,
      reasonDetail,
      metadata,
    };
  }

  if (outcome.status === 'unallocated') {
    if (outcome.clientId !== null) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Unallocated outcome for "${allocationSubjectKey}" must have clientId = null.`
      );
    }
    const candidates = dedupeSortedIds(outcome.candidateClientIds);
    if (candidates.length > 0) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Unallocated outcome for "${allocationSubjectKey}" must have zero candidateClientIds.`
      );
    }
    if ((outcome.isHeld as boolean | undefined) === true) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Unallocated outcome for "${allocationSubjectKey}" must not set isHeld=true.`
      );
    }
    const reasonCode = assertAllocationNonEmptyString(
      outcome.reasonCode,
      'outcome.reasonCode',
      'invalid_allocation_state'
    );
    return {
      allocationSubjectKey,
      allocationStatus: 'unallocated',
      clientId: null,
      candidateClientIds: [],
      isHeld: false,
      confidenceScore,
      confidenceLevel,
      partitionRuleRef,
      reasonCode,
      reasonDetail,
      metadata,
    };
  }

  if (outcome.status === 'conflicting') {
    if (outcome.clientId !== null) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Conflicting outcome for "${allocationSubjectKey}" must have clientId = null.`
      );
    }
    if ((outcome.isHeld as boolean | undefined) === false) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Conflicting outcome for "${allocationSubjectKey}" must be explicitly held (isHeld=true).`
      );
    }
    const candidates = dedupeSortedIds(outcome.candidateClientIds);
    if (candidates.length < 2) {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Conflicting outcome for "${allocationSubjectKey}" requires at least 2 distinct candidateClientIds (got ${candidates.length}).`
      );
    }
    const reasonCode = assertAllocationNonEmptyString(
      outcome.reasonCode,
      'outcome.reasonCode',
      'invalid_allocation_state'
    );
    return {
      allocationSubjectKey,
      allocationStatus: 'conflicting',
      clientId: null,
      candidateClientIds: candidates,
      isHeld: true,
      confidenceScore,
      confidenceLevel,
      partitionRuleRef,
      reasonCode,
      reasonDetail,
      metadata,
    };
  }

  throw new MarketplaceAllocationError(
    'invalid_allocation_state',
    `Unsupported partition outcome status "${String((outcome as { status?: unknown }).status)}".`
  );
}

/**
 * Convenience builder for synthetic/fixture `MarketplaceIdentityPartitionResolver` instances.
 */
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

// ── Transfer & Boundary Transition Planner (Pure) ────────────────────────────

function sameCandidateList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSameAllocationState(
  existing: PoolAllocationShareRecord,
  incoming: {
    allocationStatus: MarketplacePoolAllocationStatus;
    clientId: string | null;
    candidateClientIds: readonly string[];
    isHeld: boolean;
    quantity: string;
    unit: string;
  }
): boolean {
  const existingQty = normalizeAllocationQuantity(existing.quantity, 'existing.quantity');
  const incomingQty = normalizeAllocationQuantity(incoming.quantity, 'incoming.quantity');
  const existingCandidates = dedupeSortedIds(existing.candidateClientIds);
  const incomingCandidates = dedupeSortedIds(incoming.candidateClientIds);
  return (
    existing.allocationStatus === incoming.allocationStatus &&
    existing.clientId === incoming.clientId &&
    existing.isHeld === incoming.isHeld &&
    existingQty === incomingQty &&
    existing.unit.trim().toLowerCase() === incoming.unit.trim().toLowerCase() &&
    sameCandidateList(existingCandidates, incomingCandidates)
  );
}

function intervalsOverlap(
  aStartMs: number,
  aEndMs: number | null,
  bStartMs: number,
  bEndMs: number | null
): boolean {
  const aEndsAfterBStarts = aEndMs === null || aEndMs > bStartMs;
  const bEndsAfterAStarts = bEndMs === null || bEndMs > aStartMs;
  return aEndsAfterBStarts && bEndsAfterAStarts;
}

/**
 * Pure deterministic transition planner for effective-dated half-open shares
 * `[effectiveStart, effectiveEnd)` of a single `(pool, allocationSubjectKey)`.
 *
 * Guarantees:
 *   - Exact boundary handoff: prior open share closes at `effective_end = T`
 *     and new share opens at `effective_start = T` (zero gap, zero overlap).
 *   - Idempotent replay: identical state at `T` (or already active at `T` with
 *     open end) returns `{ action: 'unchanged' }` without splitting history.
 *   - Overlap rejection: any overlapping closed or future interval throws
 *     `MarketplaceAllocationError('overlap_conflict', ...)`.
 */
export function planShareIntervalTransitionPure(
  existingShares: readonly PoolAllocationShareRecord[],
  incoming: {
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
  const interval = assertAllocationHalfOpenInterval(
    incoming.effectiveStart,
    incoming.effectiveEnd ?? null,
    'effectiveStart',
    'effectiveEnd'
  );
  const sorted = [...existingShares].sort(
    (a, b) =>
      parseAllocationTimestampMs(a.effectiveStart, 'existing.effectiveStart').ms -
      parseAllocationTimestampMs(b.effectiveStart, 'existing.effectiveStart').ms
  );

  // 1. Exact start timestamp match.
  const sameStart = sorted.find(
    (share) =>
      parseAllocationTimestampMs(share.effectiveStart, 'existing.effectiveStart').ms ===
      interval.startMs
  );
  if (sameStart) {
    const existingEndMs = sameStart.effectiveEnd
      ? parseAllocationTimestampMs(sameStart.effectiveEnd, 'existing.effectiveEnd').ms
      : null;
    if (existingEndMs === interval.endMs && isSameAllocationState(sameStart, incoming)) {
      return { action: 'unchanged', existingShare: sameStart };
    }
    throw new MarketplaceAllocationError(
      'overlap_conflict',
      `Allocation share for subject "${sameStart.allocationSubjectKey}" already exists at effective_start ${interval.startIso} with a different state or end boundary.`
    );
  }

  // 2. Active share strictly starting before T and covering T (`start < T < end` or open end).
  const covering = sorted.find((share) => {
    const sMs = parseAllocationTimestampMs(share.effectiveStart, 'existing.effectiveStart').ms;
    const eMs = share.effectiveEnd
      ? parseAllocationTimestampMs(share.effectiveEnd, 'existing.effectiveEnd').ms
      : null;
    return sMs < interval.startMs && (eMs === null || eMs > interval.startMs);
  });

  if (covering) {
    if (covering.effectiveEnd === null) {
      // Idempotent re-observation of the identical ongoing state at a later instant T.
      if (interval.endMs === null && isSameAllocationState(covering, incoming)) {
        return { action: 'unchanged', existingShare: covering };
      }
      // Ensure no other share overlaps [T, E).
      for (const other of sorted) {
        if (other.allocationShareId === covering.allocationShareId) continue;
        const oStart = parseAllocationTimestampMs(other.effectiveStart, 'existing.effectiveStart').ms;
        const oEnd = other.effectiveEnd
          ? parseAllocationTimestampMs(other.effectiveEnd, 'existing.effectiveEnd').ms
          : null;
        if (intervalsOverlap(oStart, oEnd, interval.startMs, interval.endMs)) {
          throw new MarketplaceAllocationError(
            'overlap_conflict',
            `New share [${interval.startIso}, ${interval.endIso ?? '∞'}) for subject "${covering.allocationSubjectKey}" overlaps an existing share.`
          );
        }
      }
      return {
        action: 'transition',
        closeShare: covering,
        closeAtIso: interval.startIso,
      };
    }

    throw new MarketplaceAllocationError(
      'overlap_conflict',
      `Cannot insert share starting at ${interval.startIso} inside already-closed historical share [${covering.effectiveStart}, ${covering.effectiveEnd}) for subject "${covering.allocationSubjectKey}".`
    );
  }

  // 3. No covering share at T — verify [T, E) does not overlap any existing share.
  for (const other of sorted) {
    const oStart = parseAllocationTimestampMs(other.effectiveStart, 'existing.effectiveStart').ms;
    const oEnd = other.effectiveEnd
      ? parseAllocationTimestampMs(other.effectiveEnd, 'existing.effectiveEnd').ms
      : null;
    if (intervalsOverlap(oStart, oEnd, interval.startMs, interval.endMs)) {
      throw new MarketplaceAllocationError(
        'overlap_conflict',
        `New share [${interval.startIso}, ${interval.endIso ?? '∞'}) for subject "${other.allocationSubjectKey}" overlaps existing share [${other.effectiveStart}, ${other.effectiveEnd ?? '∞'}).`
      );
    }
  }

  return { action: 'create' };
}

// ── Funding Observation Capacity Resolution (Pure) ───────────────────────────

function getObservationEffectiveWindow(obs: SubscriptionCapacityObservationCandidate): {
  startIso: string;
  startMs: number;
  endIso: string | null;
  endMs: number | null;
} {
  const startRaw = obs.effective_start ?? obs.effective_at ?? obs.observed_at;
  const parsedStart = parseAllocationTimestampMs(startRaw, 'observation.effectiveStart');
  const parsedEnd =
    obs.effective_end != null
      ? parseAllocationTimestampMs(obs.effective_end, 'observation.effectiveEnd')
      : null;
  return {
    startIso: parsedStart.iso,
    startMs: parsedStart.ms,
    endIso: parsedEnd?.iso ?? null,
    endMs: parsedEnd?.ms ?? null,
  };
}

function isCapacityObservationCandidate(
  obs: SubscriptionCapacityObservationCandidate,
  fundingMeasures?: readonly string[]
): boolean {
  if (obs.entity_family !== 'subscription_term') return false;
  if (fundingMeasures && fundingMeasures.length > 0) {
    return fundingMeasures.includes(obs.measure);
  }
  // Exclude pure monetary unit-cost observations (currency set with no quantity).
  if (obs.currency_code !== null && obs.quantity_value === null && obs.unit_amount !== null) {
    return false;
  }
  return true;
}

/**
 * Resolve one funding subscription's effective capacity at instant `asOf` from
 * its S1 `marketplace_observations`. Distinguishes `available`, `explicit_zero`,
 * `removed`, `missing`, `stale`, and `unsupported` without ever silently treating
 * missing/stale/unsupported procurement evidence as `0`.
 */
export function resolveSubscriptionCapacityAtPure(
  link: PoolFundingLinkInput,
  observations: readonly SubscriptionCapacityObservationCandidate[],
  asOf: Date | string,
  options: { fundingMeasures?: readonly string[] } = {}
): PoolFundingSubscriptionSnapshot {
  const asOfParsed = parseAllocationTimestampMs(asOf, 'asOf');
  const linkInterval = assertAllocationHalfOpenInterval(
    link.effectiveStart,
    link.effectiveEnd,
    'fundingLink.effectiveStart',
    'fundingLink.effectiveEnd'
  );

  const covering = observations
    .filter((obs) => isCapacityObservationCandidate(obs, options.fundingMeasures))
    .map((obs) => ({ obs, win: getObservationEffectiveWindow(obs) }))
    .filter(
      ({ win }) =>
        win.startMs <= asOfParsed.ms && (win.endMs === null || asOfParsed.ms < win.endMs)
    );

  if (covering.length === 0) {
    return {
      fundingLinkId: link.fundingLinkId,
      subscriptionSubjectMappingId: link.subscriptionSubjectMappingId,
      connectionId: link.connectionId,
      externalIdentityId: link.externalIdentityId,
      supplierOfferId: link.supplierOfferId,
      billingTerm: link.billingTerm,
      commitmentTerm: link.commitmentTerm,
      unitOfMeasure: link.unitOfMeasure,
      linkEffectiveStart: linkInterval.startIso,
      linkEffectiveEnd: linkInterval.endIso,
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

  covering.sort((a, b) => {
    const startDiff = b.win.startMs - a.win.startMs;
    if (startDiff !== 0) return startDiff;
    const obsDiff =
      parseAllocationTimestampMs(b.obs.observed_at, 'observed_at').ms -
      parseAllocationTimestampMs(a.obs.observed_at, 'observed_at').ms;
    if (obsDiff !== 0) return obsDiff;
    const createdDiff =
      parseAllocationTimestampMs(b.obs.created_at, 'created_at').ms -
      parseAllocationTimestampMs(a.obs.created_at, 'created_at').ms;
    if (createdDiff !== 0) return createdDiff;
    return b.obs.observation_id.localeCompare(a.obs.observation_id);
  });

  const winner = covering[0].obs;
  const winnerEffectiveAt =
    winner.effective_at != null
      ? parseAllocationTimestampMs(winner.effective_at, 'effective_at').iso
      : null;
  const winnerEffectiveStart =
    winner.effective_start != null
      ? parseAllocationTimestampMs(winner.effective_start, 'effective_start').iso
      : null;
  const winnerEffectiveEnd =
    winner.effective_end != null
      ? parseAllocationTimestampMs(winner.effective_end, 'effective_end').iso
      : null;
  const winnerObservedAt = parseAllocationTimestampMs(winner.observed_at, 'observed_at').iso;

  let capacityStatus: MarketplaceSubscriptionCapacityStatus;
  let fundedQuantity: string | null;

  switch (winner.value_status) {
    case 'present':
      if (winner.quantity_value != null) {
        capacityStatus = 'available';
        fundedQuantity = normalizeAllocationQuantity(
          winner.quantity_value,
          'observation.quantity_value'
        );
      } else {
        capacityStatus = 'missing';
        fundedQuantity = null;
      }
      break;
    case 'explicit_zero':
      capacityStatus = 'explicit_zero';
      fundedQuantity = '0.000000';
      break;
    case 'removed':
      capacityStatus = 'removed';
      fundedQuantity = '0.000000';
      break;
    case 'stale':
      capacityStatus = 'stale';
      fundedQuantity = null;
      break;
    case 'unsupported':
      capacityStatus = 'unsupported';
      fundedQuantity = null;
      break;
    case 'missing':
    default:
      capacityStatus = 'missing';
      fundedQuantity = null;
      break;
  }

  return {
    fundingLinkId: link.fundingLinkId,
    subscriptionSubjectMappingId: link.subscriptionSubjectMappingId,
    connectionId: link.connectionId,
    externalIdentityId: link.externalIdentityId,
    supplierOfferId: link.supplierOfferId,
    billingTerm: link.billingTerm,
    commitmentTerm: link.commitmentTerm,
    unitOfMeasure: link.unitOfMeasure,
    linkEffectiveStart: linkInterval.startIso,
    linkEffectiveEnd: linkInterval.endIso,
    capacityStatus,
    fundedQuantity,
    unit: normalizeUnitOfMeasure(winner.unit) ?? link.unitOfMeasure,
    observationId: winner.observation_id,
    sourceEvidenceRef: winner.source_evidence_ref,
    effectiveAt: winnerEffectiveAt,
    effectiveStart: winnerEffectiveStart,
    effectiveEnd: winnerEffectiveEnd,
    effectiveDateBasis: winner.effective_date_basis,
    observedAt: winnerObservedAt,
    valueStatus: winner.value_status,
  };
}

// ── Point-in-Time & Period Pool Allocation Evaluators (Pure) ─────────────────

/**
 * Pure point-in-time (`asOf`) pool allocation & funding evaluator.
 *
 * Guarantees:
 *   - Pool consumption assignments are counted **exactly once** regardless of
 *     how many funding subscriptions or suppliers back the pool.
 *   - Per-client totals include only `unique` shares; `unallocated` and
 *     `conflicting` (held) shares are tracked separately and never silently
 *     attributed to a client or dropped.
 *   - Pool-scope `residualQuantity` (`max(0, funded - assigned)`) stays
 *     strictly at pool scope and is never duplicated per funding subscription.
 *   - Missing/stale/unsupported funding capacity is never silently treated as `0`.
 *   - All arithmetic uses lossless BigInt micro-units (`10^-6`).
 */
export function evaluatePoolAllocationAsOfPure(input: {
  pool: PoolMetadataRef;
  asOf: Date | string;
  fundingSnapshots: readonly PoolFundingSubscriptionSnapshot[];
  shares: readonly PoolAllocationShareRecord[];
}): PoolAllocationAsOfView {
  const asOfParsed = parseAllocationTimestampMs(input.asOf, 'asOf');
  const poolUnit = normalizeUnitOfMeasure(input.pool.unitOfMeasure);

  // 1. Filter to active shares covering `asOf` (`effectiveStart <= asOf < effectiveEnd`).
  const activeShares: PoolAllocationShareRecord[] = [];
  const seenSubjectKeys = new Set<string>();
  let resolvedUnit: string | null = poolUnit;

  for (const share of input.shares) {
    const interval = assertAllocationHalfOpenInterval(
      share.effectiveStart,
      share.effectiveEnd,
      'share.effectiveStart',
      'share.effectiveEnd'
    );
    if (
      asOfParsed.ms < interval.startMs ||
      (interval.endMs !== null && asOfParsed.ms >= interval.endMs)
    ) {
      continue;
    }
    if (seenSubjectKeys.has(share.allocationSubjectKey)) {
      throw new MarketplaceAllocationError(
        'overlap_conflict',
        `Multiple active allocation shares overlap at ${asOfParsed.iso} for subject "${share.allocationSubjectKey}" in pool "${input.pool.poolSubjectMappingId}".`
      );
    }
    seenSubjectKeys.add(share.allocationSubjectKey);

    const shareUnit = assertAllocationNonEmptyString(share.unit, 'share.unit');
    if (resolvedUnit !== null && !areUnitsCompatible(resolvedUnit, shareUnit)) {
      throw new MarketplaceAllocationError(
        'unit_mismatch',
        `Share unit "${shareUnit}" for subject "${share.allocationSubjectKey}" does not match pool unit "${resolvedUnit}".`
      );
    }
    if (resolvedUnit === null) {
      resolvedUnit = shareUnit;
    }

    activeShares.push({
      ...share,
      quantity: normalizeAllocationQuantity(share.quantity, 'share.quantity'),
      effectiveStart: interval.startIso,
      effectiveEnd: interval.endIso,
      candidateClientIds: dedupeSortedIds(share.candidateClientIds),
    });
  }

  activeShares.sort((a, b) =>
    a.allocationSubjectKey.localeCompare(b.allocationSubjectKey)
  );

  // 2. Count pool assignments EXACTLY ONCE and partition into unique/unallocated/conflicting.
  let totalAssignedMicro = 0n;
  let totalUniqueMicro = 0n;
  let unallocatedMicro = 0n;
  let conflictingMicro = 0n;

  const clientMap = new Map<
    string,
    { micro: bigint; shares: PoolAllocationShareRecord[] }
  >();
  const unallocatedShares: PoolAllocationShareRecord[] = [];
  const conflictingShares: PoolAllocationShareRecord[] = [];

  for (const share of activeShares) {
    const qtyMicro = decimal6ToScaledBigInt(share.quantity);
    totalAssignedMicro += qtyMicro;

    if (share.allocationStatus === 'unique') {
      if (!share.clientId) {
        throw new MarketplaceAllocationError(
          'invalid_allocation_state',
          `Unique share "${share.allocationShareId}" is missing clientId.`
        );
      }
      totalUniqueMicro += qtyMicro;
      const bucket = clientMap.get(share.clientId) ?? { micro: 0n, shares: [] };
      bucket.micro += qtyMicro;
      bucket.shares.push(share);
      clientMap.set(share.clientId, bucket);
    } else if (share.allocationStatus === 'unallocated') {
      unallocatedMicro += qtyMicro;
      unallocatedShares.push(share);
    } else if (share.allocationStatus === 'conflicting') {
      conflictingMicro += qtyMicro;
      conflictingShares.push(share);
    } else {
      throw new MarketplaceAllocationError(
        'invalid_allocation_state',
        `Unknown allocationStatus "${String(share.allocationStatus)}".`
      );
    }
  }

  const clientAllocations: ClientPoolShareSummary[] = Array.from(clientMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([clientId, bucket]) => ({
      clientId,
      allocatedQuantity: scaledBigIntToDecimal6(bucket.micro),
      subjectCount: bucket.shares.length,
      shares: bucket.shares,
    }));

  // 3. Aggregate funding capacity across active funding links at `asOf`.
  const activeFunding = input.fundingSnapshots
    .filter((snap) => {
      const linkInt = assertAllocationHalfOpenInterval(
        snap.linkEffectiveStart,
        snap.linkEffectiveEnd,
        'fundingSnapshot.linkEffectiveStart',
        'fundingSnapshot.linkEffectiveEnd'
      );
      return (
        asOfParsed.ms >= linkInt.startMs &&
        (linkInt.endMs === null || asOfParsed.ms < linkInt.endMs)
      );
    })
    .sort((a, b) =>
      a.subscriptionSubjectMappingId.localeCompare(b.subscriptionSubjectMappingId)
    );

  let unitMismatchDetected = false;
  let knownSumMicro = 0n;
  let knownCount = 0;
  let allExplicitZeroOrRemoved = true;
  const missingFundingSubscriptionIds: string[] = [];

  for (const snap of activeFunding) {
    const snapUnit = normalizeUnitOfMeasure(snap.unit ?? snap.unitOfMeasure);
    if (snapUnit !== null) {
      if (resolvedUnit !== null && !areUnitsCompatible(resolvedUnit, snapUnit)) {
        unitMismatchDetected = true;
      } else if (resolvedUnit === null) {
        resolvedUnit = snapUnit;
      }
    }

    if (
      snap.capacityStatus === 'available' ||
      snap.capacityStatus === 'explicit_zero' ||
      snap.capacityStatus === 'removed'
    ) {
      if (snap.fundedQuantity == null) {
        missingFundingSubscriptionIds.push(snap.subscriptionSubjectMappingId);
      } else {
        knownCount += 1;
        knownSumMicro += decimal6ToScaledBigInt(
          normalizeAllocationQuantity(snap.fundedQuantity, 'fundingSnapshot.fundedQuantity')
        );
        if (snap.capacityStatus === 'available') {
          allExplicitZeroOrRemoved = false;
        }
      }
    } else {
      missingFundingSubscriptionIds.push(snap.subscriptionSubjectMappingId);
    }
  }

  let fundingStatus: MarketplacePoolFundingAggregateStatus;
  let totalFundedQuantity: string | null;
  let knownFundedQuantity: string | null;

  if (unitMismatchDetected) {
    fundingStatus = 'unit_mismatch';
    totalFundedQuantity = null;
    knownFundedQuantity = null;
  } else if (activeFunding.length === 0 || knownCount === 0) {
    fundingStatus = 'missing';
    totalFundedQuantity = null;
    knownFundedQuantity = null;
  } else if (missingFundingSubscriptionIds.length > 0) {
    fundingStatus = 'partial';
    totalFundedQuantity = null;
    knownFundedQuantity = scaledBigIntToDecimal6(knownSumMicro);
  } else if (knownSumMicro === 0n && allExplicitZeroOrRemoved) {
    fundingStatus = 'explicit_zero';
    totalFundedQuantity = '0.000000';
    knownFundedQuantity = '0.000000';
  } else {
    fundingStatus = 'available';
    totalFundedQuantity = scaledBigIntToDecimal6(knownSumMicro);
    knownFundedQuantity = totalFundedQuantity;
  }

  // 4. Compute pool-scope residual and over-allocation (never pushed to clients).
  let residualQuantity: string | null = null;
  let overAllocatedQuantity: string | null = null;
  let isOverAllocated = false;

  if (totalFundedQuantity !== null) {
    const fundedMicro = decimal6ToScaledBigInt(totalFundedQuantity);
    if (fundedMicro >= totalAssignedMicro) {
      residualQuantity = scaledBigIntToDecimal6(fundedMicro - totalAssignedMicro);
      overAllocatedQuantity = '0.000000';
      isOverAllocated = false;
    } else {
      residualQuantity = '0.000000';
      overAllocatedQuantity = scaledBigIntToDecimal6(totalAssignedMicro - fundedMicro);
      isOverAllocated = true;
    }
  }

  return {
    poolSubjectMappingId: input.pool.poolSubjectMappingId,
    serviceId: input.pool.serviceId,
    connectionId: input.pool.connectionId ?? null,
    externalIdentityId: input.pool.externalIdentityId ?? null,
    unit: resolvedUnit,
    asOf: asOfParsed.iso,
    fundingStatus,
    fundingSubscriptionCount: activeFunding.length,
    fundingSubscriptions: activeFunding,
    missingFundingSubscriptionIds,
    totalFundedQuantity,
    knownFundedQuantity,
    totalAssignedQuantity: scaledBigIntToDecimal6(totalAssignedMicro),
    totalAssignedSubjectCount: activeShares.length,
    totalUniqueAllocatedQuantity: scaledBigIntToDecimal6(totalUniqueMicro),
    clientAllocations,
    unallocated: {
      totalQuantity: scaledBigIntToDecimal6(unallocatedMicro),
      subjectCount: unallocatedShares.length,
      shares: unallocatedShares,
    },
    conflicting: {
      totalQuantity: scaledBigIntToDecimal6(conflictingMicro),
      subjectCount: conflictingShares.length,
      shares: conflictingShares,
    },
    residualQuantity,
    overAllocatedQuantity,
    isOverAllocated,
    hasConflicts: conflictingShares.length > 0,
    hasHeldChanges: conflictingShares.length > 0,
    hasUnallocated: unallocatedShares.length > 0,
    hasMissingFunding: fundingStatus === 'missing' || fundingStatus === 'partial',
  };
}

function poolSnapshotFingerprint(view: PoolAllocationAsOfView): string {
  return JSON.stringify({
    unit: view.unit,
    fundingStatus: view.fundingStatus,
    totalFundedQuantity: view.totalFundedQuantity,
    knownFundedQuantity: view.knownFundedQuantity,
    funding: view.fundingSubscriptions.map((f) => [
      f.subscriptionSubjectMappingId,
      f.capacityStatus,
      f.fundedQuantity,
      f.unit,
    ]),
    clients: view.clientAllocations.map((c) => [
      c.clientId,
      c.allocatedQuantity,
      c.shares.map((s) => [s.allocationSubjectKey, s.quantity]),
    ]),
    unallocated: view.unallocated.shares.map((s) => [
      s.allocationSubjectKey,
      s.quantity,
      s.reasonCode,
    ]),
    conflicting: view.conflicting.shares.map((s) => [
      s.allocationSubjectKey,
      s.quantity,
      s.candidateClientIds,
      s.reasonCode,
    ]),
  });
}

/**
 * Pure half-open interval `[periodStart, periodEnd)` pool allocation evaluator.
 * Splits the window across all effective share boundaries, funding-link windows,
 * and funding observation boundaries into contiguous half-open segments.
 */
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
  const periodStartMs = period.startMs;
  const periodEndMs = period.endMs!;

  const boundarySet = new Set<number>([periodStartMs, periodEndMs]);
  const maybeAddBoundary = (ms: number | null) => {
    if (ms !== null && ms > periodStartMs && ms < periodEndMs) {
      boundarySet.add(ms);
    }
  };

  for (const share of input.shares) {
    const shareInt = assertAllocationHalfOpenInterval(
      share.effectiveStart,
      share.effectiveEnd,
      'share.effectiveStart',
      'share.effectiveEnd'
    );
    maybeAddBoundary(shareInt.startMs);
    maybeAddBoundary(shareInt.endMs);
  }

  for (const link of input.fundingLinks) {
    if (link.status !== 'active') continue;
    const linkInt = assertAllocationHalfOpenInterval(
      link.effectiveStart,
      link.effectiveEnd,
      'fundingLink.effectiveStart',
      'fundingLink.effectiveEnd'
    );
    maybeAddBoundary(linkInt.startMs);
    maybeAddBoundary(linkInt.endMs);

    const obsList =
      input.observationsBySubscriptionMappingId.get(link.subscriptionSubjectMappingId) ?? [];
    for (const obs of obsList) {
      if (!isCapacityObservationCandidate(obs, input.fundingMeasures)) continue;
      const win = getObservationEffectiveWindow(obs);
      maybeAddBoundary(win.startMs);
      maybeAddBoundary(win.endMs);
    }
  }

  const points = Array.from(boundarySet).sort((a, b) => a - b);
  const rawSegments: PoolAllocationPeriodSegment[] = [];

  for (let i = 0; i < points.length - 1; i += 1) {
    const segStartIso = new Date(points[i]).toISOString();
    const segEndIso = new Date(points[i + 1]).toISOString();

    const fundingSnapshots: PoolFundingSubscriptionSnapshot[] = [];
    for (const link of input.fundingLinks) {
      if (link.status !== 'active') continue;
      const linkInt = assertAllocationHalfOpenInterval(
        link.effectiveStart,
        link.effectiveEnd,
        'fundingLink.effectiveStart',
        'fundingLink.effectiveEnd'
      );
      if (points[i] < linkInt.startMs || (linkInt.endMs !== null && points[i] >= linkInt.endMs)) {
        continue;
      }
      const obsList =
        input.observationsBySubscriptionMappingId.get(link.subscriptionSubjectMappingId) ?? [];
      fundingSnapshots.push(
        resolveSubscriptionCapacityAtPure(link, obsList, segStartIso, {
          fundingMeasures: input.fundingMeasures,
        })
      );
    }

    const snapshot = evaluatePoolAllocationAsOfPure({
      pool: input.pool,
      asOf: segStartIso,
      fundingSnapshots,
      shares: input.shares,
    });

    rawSegments.push({
      segmentStart: segStartIso,
      segmentEnd: segEndIso,
      snapshot,
    });
  }

  // Coalesce adjacent segments when all allocation/funding state is identical.
  const segments: PoolAllocationPeriodSegment[] = [];
  for (const seg of rawSegments) {
    const prev = segments[segments.length - 1];
    if (
      prev &&
      poolSnapshotFingerprint(prev.snapshot) === poolSnapshotFingerprint(seg.snapshot)
    ) {
      segments[segments.length - 1] = {
        segmentStart: prev.segmentStart,
        segmentEnd: seg.segmentEnd,
        snapshot: prev.snapshot,
      };
    } else {
      segments.push(seg);
    }
  }

  return {
    poolSubjectMappingId: input.pool.poolSubjectMappingId,
    serviceId: input.pool.serviceId,
    unit: segments.find((s) => s.snapshot.unit !== null)?.snapshot.unit ?? input.pool.unitOfMeasure ?? null,
    periodStart: period.startIso,
    periodEnd: period.endIso!,
    segments,
    hasConflictsInPeriod: segments.some((s) => s.snapshot.hasConflicts),
    hasMissingFundingInPeriod: segments.some((s) => s.snapshot.hasMissingFunding),
  };
}

/**
 * Client-scoped projection of a point-in-time pool allocation view.
 * Never leaks other clients' shares or candidate client IDs, and never
 * attributes pool-scope residual capacity to the client.
 */
export function projectClientPoolAllocationAsOfPure(
  poolView: PoolAllocationAsOfView,
  clientId: string
): ClientPoolAllocationAsOfView {
  const normalizedClientId = assertAllocationNonEmptyString(clientId, 'clientId');
  const clientEntry = poolView.clientAllocations.find(
    (entry) => entry.clientId === normalizedClientId
  );

  const clientConflicts = poolView.conflicting.shares.filter((share) =>
    share.candidateClientIds.includes(normalizedClientId)
  );
  let heldConflictMicro = 0n;
  for (const conflict of clientConflicts) {
    heldConflictMicro += decimal6ToScaledBigInt(conflict.quantity);
  }

  return {
    poolSubjectMappingId: poolView.poolSubjectMappingId,
    serviceId: poolView.serviceId,
    clientId: normalizedClientId,
    unit: poolView.unit,
    asOf: poolView.asOf,
    allocatedQuantity: clientEntry?.allocatedQuantity ?? '0.000000',
    subjectCount: clientEntry?.subjectCount ?? 0,
    shares: clientEntry?.shares ?? [],
    hasHeldConflictsForClient: clientConflicts.length > 0,
    heldConflictCountForClient: clientConflicts.length,
    heldConflictQuantityForClient: scaledBigIntToDecimal6(heldConflictMicro),
    heldConflictSubjectKeys: clientConflicts.map((s) => s.allocationSubjectKey),
  };
}

function clientProjectionFingerprint(view: ClientPoolAllocationAsOfView): string {
  return JSON.stringify({
    unit: view.unit,
    allocatedQuantity: view.allocatedQuantity,
    shares: view.shares.map((s) => [s.allocationSubjectKey, s.quantity]),
    heldConflictSubjectKeys: view.heldConflictSubjectKeys,
    heldConflictQuantityForClient: view.heldConflictQuantityForClient,
  });
}

/**
 * Client-scoped projection of a period pool allocation view. Coalesces adjacent
 * segments where the client's own attributed shares and held-conflict exposure
 * are unchanged.
 */
export function projectClientPoolAllocationForPeriodPure(
  periodView: PoolAllocationPeriodView,
  clientId: string
): ClientPoolAllocationPeriodView {
  const normalizedClientId = assertAllocationNonEmptyString(clientId, 'clientId');
  const segments: ClientPoolAllocationPeriodSegment[] = [];

  for (const seg of periodView.segments) {
    const projected = projectClientPoolAllocationAsOfPure(seg.snapshot, normalizedClientId);
    const prev = segments[segments.length - 1];
    if (
      prev &&
      clientProjectionFingerprint(prev.allocation) === clientProjectionFingerprint(projected)
    ) {
      segments[segments.length - 1] = {
        segmentStart: prev.segmentStart,
        segmentEnd: seg.segmentEnd,
        allocation: prev.allocation,
      };
    } else {
      segments.push({
        segmentStart: seg.segmentStart,
        segmentEnd: seg.segmentEnd,
        allocation: projected,
      });
    }
  }

  return {
    poolSubjectMappingId: periodView.poolSubjectMappingId,
    serviceId: periodView.serviceId,
    clientId: normalizedClientId,
    unit: periodView.unit,
    periodStart: periodView.periodStart,
    periodEnd: periodView.periodEnd,
    segments,
    hasHeldConflictsInPeriod: segments.some((s) => s.allocation.hasHeldConflictsForClient),
  };
}
