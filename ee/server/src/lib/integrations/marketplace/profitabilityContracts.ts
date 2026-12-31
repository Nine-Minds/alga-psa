/**
 * Contracts, strict validators, and lossless BigInt evaluators for the
 * marketplace profitability dated cost & allocation query layer
 * (plan pl-1c2265e9, slice S13, feature F028).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: strictly read-only pure types, validators, and evaluators;
 * zero UI, routes, billing mutations, or issue-table writes.
 */
import type { MarketplaceEffectiveDateBasis } from './contracts';
import {
  MarketplaceMappingError,
  assertCostSourceKind,
  assertHalfOpenInterval,
  assertIsoCurrencyCode,
  decimal6ToScaledBigInt,
  normalizeNumeric20_6,
  parseIsoTimestampMs,
  resolveCostCandidatesPure,
  scaledBigIntToDecimal6,
  type MarketplaceCostEntryKind,
  type MarketplaceCostFinality,
  type MarketplaceCostSourceKind,
  type MarketplaceOfferCostCandidate,
} from './catalogMappingContracts';
import {
  areUnitsCompatible,
  type MarketplacePoolFundingAggregateStatus,
} from './poolAllocationContracts';
import type { MarketplaceQuantityAuthority } from './contractBindingContracts';

// ── Constants & Enumerations ─────────────────────────────────────────────────

export const MARKETPLACE_PROFITABILITY_SCOPE_KINDS = [
  'client',
  'contract',
  'pool',
] as const;
export type MarketplaceProfitabilityScopeKind =
  (typeof MARKETPLACE_PROFITABILITY_SCOPE_KINDS)[number];

export const MARKETPLACE_PROFITABILITY_QUERY_MODES = ['as_of', 'period'] as const;
export type MarketplaceProfitabilityQueryMode =
  (typeof MARKETPLACE_PROFITABILITY_QUERY_MODES)[number];

export const MARKETPLACE_PROFITABILITY_ATTRIBUTION_KINDS = [
  'client_contract_binding',
  'pool_client_share',
  'direct_client_account',
  'unattributed_pool_unused',
  'unattributed_pool_unallocated',
  'unattributed_pool_conflicting',
  'unmatched_statement',
] as const;
export type MarketplaceProfitabilityAttributionKind =
  (typeof MARKETPLACE_PROFITABILITY_ATTRIBUTION_KINDS)[number];

export const MARKETPLACE_PROFITABILITY_COST_STATUSES = [
  'resolved',
  'explicit_zero',
  'missing_cost',
  'ambiguous_cost_basis',
  'unit_mismatch',
  'currency_mismatch',
  'missing_quantity',
] as const;
export type MarketplaceProfitabilityCostStatus =
  (typeof MARKETPLACE_PROFITABILITY_COST_STATUSES)[number];

export const MARKETPLACE_PROFITABILITY_REVIEW_FLAG_CODES = [
  'statement_amount_variance',
  'statement_quantity_variance',
  'unmatched_final_statement',
  'statement_currency_mismatch',
  'ambiguous_cost_basis',
  'missing_cost',
  'unit_mismatch',
  'missing_quantity',
  'held_allocation_conflict',
] as const;
export type MarketplaceProfitabilityReviewFlagCode =
  (typeof MARKETPLACE_PROFITABILITY_REVIEW_FLAG_CODES)[number];

export type MarketplaceProfitabilityErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_scope'
  | 'invalid_timestamp'
  | 'invalid_interval'
  | 'invalid_currency'
  | 'invalid_decimal'
  | 'client_not_found'
  | 'contract_not_found'
  | 'pool_not_found';

export class MarketplaceProfitabilityError extends Error {
  public readonly code: MarketplaceProfitabilityErrorCode;

  constructor(code: MarketplaceProfitabilityErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceProfitabilityError';
    this.code = code;
  }
}

// ── Query Scope & Input Contracts ────────────────────────────────────────────

export type MarketplaceProfitabilityScope =
  | {
      readonly kind: 'client';
      readonly clientId: string;
    }
  | {
      readonly kind: 'contract';
      readonly clientContractId: string;
      readonly contractLineId?: string;
      readonly serviceId?: string;
      readonly configId?: string | null;
    }
  | {
      readonly kind: 'pool';
      readonly poolSubjectMappingId: string;
    };

export interface ReadMarketplaceProfitabilityOptions {
  /** Point-in-time query instant (mutually exclusive with `periodStart`/`periodEnd`). */
  readonly asOf?: Date | string;
  /** Half-open period start `[periodStart, periodEnd)` (mutually exclusive with `asOf`). */
  readonly periodStart?: Date | string;
  /** Half-open period end `[periodStart, periodEnd)` (mutually exclusive with `asOf`). */
  readonly periodEnd?: Date | string;
  /** Optional observation cutoff: ignore cost entries, shares, and observations observed strictly after this instant. */
  readonly observedAsOf?: Date | string;
  /** Optional explicit ISO-4217 currency filter (never defaulted; FX is never inferred). */
  readonly currencyCode?: string;
  /** Optional explicit supplier offer cost-basis override for multi-offer pools. */
  readonly supplierOfferId?: string;
  /** Optional funding measures passed to pool funding capacity evaluation. */
  readonly fundingMeasures?: readonly string[];
}

export type ReadMarketplaceProfitabilityCostsInput = ReadMarketplaceProfitabilityOptions & {
  readonly scope: MarketplaceProfitabilityScope;
};

export interface NormalizedProfitabilityTimeWindow {
  readonly queryMode: MarketplaceProfitabilityQueryMode;
  readonly asOf: string | null;
  readonly asOfMs: number | null;
  readonly periodStart: string | null;
  readonly periodStartMs: number | null;
  readonly periodEnd: string | null;
  readonly periodEndMs: number | null;
  readonly observedAsOf: string | null;
  readonly observedAsOfMs: number | null;
}

// ── Read Result Contracts ────────────────────────────────────────────────────

export interface MarketplaceProfitabilityCostLine {
  readonly lineKey: string;
  readonly attributionKind: MarketplaceProfitabilityAttributionKind;
  readonly isAttributed: boolean;
  readonly costStatus: MarketplaceProfitabilityCostStatus;
  readonly clientId: string | null;
  readonly clientContractId: string | null;
  readonly contractLineId: string | null;
  readonly serviceId: string | null;
  readonly configId: string | null;
  readonly bindingId: string | null;
  readonly quantityAuthority: MarketplaceQuantityAuthority | null;
  readonly poolSubjectMappingId: string | null;
  readonly subscriptionSubjectMappingId: string | null;
  readonly supplierOfferId: string | null;
  readonly obligationKey: string | null;
  readonly costEntryId: string | null;
  readonly sourceKind: MarketplaceCostSourceKind | null;
  readonly finality: MarketplaceCostFinality | null;
  readonly entryKind: MarketplaceCostEntryKind | null;
  readonly currencyCode: string | null;
  readonly unit: string | null;
  readonly quantity: string | null;
  readonly unitCost: string | null;
  readonly totalCost: string | null;
  readonly allocationShareNumerator: string | null;
  readonly allocationShareDenominator: string | null;
  readonly windowStart: string;
  readonly windowEnd: string | null;
  readonly effectiveStart: string | null;
  readonly effectiveEnd: string | null;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis | null;
  readonly observedAt: string | null;
  readonly statementPeriodStart: string | null;
  readonly statementPeriodEnd: string | null;
  readonly sourceEvidenceRef: string | null;
  readonly replacedEstimatedCostEntryIds: readonly string[];
  readonly coveredEstimatedAmount: string | null;
  readonly shareIds: readonly string[];
  readonly subjectCount: number | null;
}

export interface MarketplaceReplacedEstimateRecord {
  readonly estimatedCostEntryId: string;
  readonly replacedByFinalCostEntryId: string;
  readonly supplierOfferId: string;
  readonly obligationKey: string | null;
  readonly currencyCode: string;
  readonly unit: string;
  readonly estimatedUnitCost: string | null;
  readonly estimatedQuantity: string | null;
  readonly estimatedTotalAmount: string | null;
  readonly effectiveStart: string;
  readonly effectiveEnd: string | null;
  readonly effectiveDateBasis: MarketplaceEffectiveDateBasis;
  readonly observedAt: string;
  readonly sourceEvidenceRef: string;
}

export interface MarketplacePoolResidualSummary {
  readonly poolSubjectMappingId: string;
  readonly serviceId: string;
  readonly unit: string | null;
  readonly windowStart: string;
  readonly windowEnd: string | null;
  readonly totalFundedQuantity: string | null;
  readonly totalAssignedQuantity: string;
  readonly unusedCapacityQuantity: string | null;
  readonly unallocatedQuantity: string;
  readonly conflictingQuantity: string;
  readonly overAllocatedQuantity: string | null;
  readonly totalResidualQuantity: string | null;
  readonly hasUnattributedResidual: boolean;
  readonly hasHeldConflicts: boolean;
  readonly fundingStatus: MarketplacePoolFundingAggregateStatus;
}

export interface MarketplaceProfitabilityCurrencyTotals {
  readonly currencyCode: string;
  readonly attributedTotal: string;
  readonly unattributedResidualTotal: string;
  readonly unmatchedStatementTotal: string;
  readonly effectiveTotal: string;
  readonly finalTotal: string;
  readonly estimatedTotal: string;
  readonly replacedEstimatedTotal: string;
}

export interface MarketplaceProfitabilityReviewFlag {
  readonly code: MarketplaceProfitabilityReviewFlagCode;
  readonly severity: 'info' | 'warning' | 'action_required';
  readonly message: string;
  readonly supplierOfferId: string | null;
  readonly obligationKey: string | null;
  readonly clientId: string | null;
  readonly clientContractId: string | null;
  readonly bindingId: string | null;
  readonly poolSubjectMappingId: string | null;
  readonly currencyCode: string | null;
  readonly unit: string | null;
  readonly estimatedAmount: string | null;
  readonly finalAmount: string | null;
  readonly deltaAmount: string | null;
  readonly expectedQuantity: string | null;
  readonly statementQuantity: string | null;
  readonly deltaQuantity: string | null;
  readonly costEntryIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly details: Readonly<Record<string, unknown>>;
}

export interface MarketplaceProfitabilityReadResult {
  readonly tenant: string;
  readonly scope: MarketplaceProfitabilityScope;
  readonly queryMode: MarketplaceProfitabilityQueryMode;
  readonly asOf: string | null;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly observedAsOf: string | null;
  readonly lines: readonly MarketplaceProfitabilityCostLine[];
  readonly attributedLines: readonly MarketplaceProfitabilityCostLine[];
  readonly unattributedResidualLines: readonly MarketplaceProfitabilityCostLine[];
  readonly unmatchedStatementLines: readonly MarketplaceProfitabilityCostLine[];
  readonly replacedEstimates: readonly MarketplaceReplacedEstimateRecord[];
  readonly poolResiduals: readonly MarketplacePoolResidualSummary[];
  readonly currencies: readonly string[];
  readonly totalsByCurrency: Readonly<
    Record<string, MarketplaceProfitabilityCurrencyTotals>
  >;
  readonly reviewFlags: readonly MarketplaceProfitabilityReviewFlag[];
  readonly hasFinalStatements: boolean;
  readonly hasEstimatedCosts: boolean;
  readonly hasUnattributedResidual: boolean;
  readonly hasReviewFlags: boolean;
}

// ── Strict Validation Helpers ────────────────────────────────────────────────

export function assertProfitabilityNonEmptyString(
  value: unknown,
  fieldName: string,
  errorCode: MarketplaceProfitabilityErrorCode = 'invalid_input'
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceProfitabilityError(
      errorCode,
      `${fieldName} must be a non-empty string.`
    );
  }
  return value.trim();
}

export function assertProfitabilityCurrencyCode(
  value: unknown,
  fieldName = 'currencyCode'
): string {
  try {
    return assertIsoCurrencyCode(value, fieldName);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceProfitabilityError('invalid_currency', error.message);
    }
    throw error;
  }
}

export function parseProfitabilityTimestampMs(
  value: Date | string,
  fieldName: string
): { iso: string; ms: number } {
  try {
    return parseIsoTimestampMs(value, fieldName);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceProfitabilityError('invalid_timestamp', error.message);
    }
    throw error;
  }
}

export function normalizeProfitabilityTimeWindow(
  options: Pick<
    ReadMarketplaceProfitabilityOptions,
    'asOf' | 'periodStart' | 'periodEnd' | 'observedAsOf'
  >
): NormalizedProfitabilityTimeWindow {
  const hasAsOf = options.asOf !== undefined;
  const hasPeriodStart = options.periodStart !== undefined;
  const hasPeriodEnd = options.periodEnd !== undefined;

  if (hasAsOf && (hasPeriodStart || hasPeriodEnd)) {
    throw new MarketplaceProfitabilityError(
      'invalid_interval',
      'Specify either asOf or (periodStart, periodEnd), not both.'
    );
  }
  if (!hasAsOf && !hasPeriodStart && !hasPeriodEnd) {
    throw new MarketplaceProfitabilityError(
      'invalid_interval',
      'Either asOf or both periodStart and periodEnd must be provided.'
    );
  }

  let observedAsOf: string | null = null;
  let observedAsOfMs: number | null = null;
  if (options.observedAsOf !== undefined) {
    const parsedObserved = parseProfitabilityTimestampMs(
      options.observedAsOf,
      'observedAsOf'
    );
    observedAsOf = parsedObserved.iso;
    observedAsOfMs = parsedObserved.ms;
  }

  if (hasAsOf) {
    const parsedAsOf = parseProfitabilityTimestampMs(options.asOf!, 'asOf');
    return {
      queryMode: 'as_of',
      asOf: parsedAsOf.iso,
      asOfMs: parsedAsOf.ms,
      periodStart: null,
      periodStartMs: null,
      periodEnd: null,
      periodEndMs: null,
      observedAsOf,
      observedAsOfMs,
    };
  }

  if (!hasPeriodStart || !hasPeriodEnd) {
    throw new MarketplaceProfitabilityError(
      'invalid_interval',
      'Both periodStart and periodEnd must be provided together.'
    );
  }

  let interval: {
    startIso: string;
    endIso: string | null;
    startMs: number;
    endMs: number | null;
  };
  try {
    interval = assertHalfOpenInterval(
      options.periodStart!,
      options.periodEnd!,
      'periodStart',
      'periodEnd'
    );
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceProfitabilityError(
        error.code === 'invalid_timestamp' ? 'invalid_timestamp' : 'invalid_interval',
        error.message
      );
    }
    throw error;
  }

  return {
    queryMode: 'period',
    asOf: null,
    asOfMs: null,
    periodStart: interval.startIso,
    periodStartMs: interval.startMs,
    periodEnd: interval.endIso!,
    periodEndMs: interval.endMs!,
    observedAsOf,
    observedAsOfMs,
  };
}

export function normalizeProfitabilityScope(
  scope: MarketplaceProfitabilityScope
): MarketplaceProfitabilityScope {
  if (!scope || typeof scope !== 'object') {
    throw new MarketplaceProfitabilityError(
      'invalid_scope',
      'scope must be a valid client, contract, or pool scope object.'
    );
  }
  if (scope.kind === 'client') {
    return {
      kind: 'client',
      clientId: assertProfitabilityNonEmptyString(
        scope.clientId,
        'scope.clientId',
        'invalid_scope'
      ),
    };
  }
  if (scope.kind === 'contract') {
    const clientContractId = assertProfitabilityNonEmptyString(
      scope.clientContractId,
      'scope.clientContractId',
      'invalid_scope'
    );
    const contractLineId =
      scope.contractLineId !== undefined
        ? assertProfitabilityNonEmptyString(
            scope.contractLineId,
            'scope.contractLineId',
            'invalid_scope'
          )
        : undefined;
    const serviceId =
      scope.serviceId !== undefined
        ? assertProfitabilityNonEmptyString(
            scope.serviceId,
            'scope.serviceId',
            'invalid_scope'
          )
        : undefined;
    const configId =
      scope.configId !== undefined && scope.configId !== null
        ? assertProfitabilityNonEmptyString(
            scope.configId,
            'scope.configId',
            'invalid_scope'
          )
        : scope.configId;
    return {
      kind: 'contract',
      clientContractId,
      ...(contractLineId !== undefined ? { contractLineId } : {}),
      ...(serviceId !== undefined ? { serviceId } : {}),
      ...(configId !== undefined ? { configId } : {}),
    };
  }
  if (scope.kind === 'pool') {
    return {
      kind: 'pool',
      poolSubjectMappingId: assertProfitabilityNonEmptyString(
        scope.poolSubjectMappingId,
        'scope.poolSubjectMappingId',
        'invalid_scope'
      ),
    };
  }
  throw new MarketplaceProfitabilityError(
    'invalid_scope',
    `Unsupported profitability scope kind "${String((scope as { kind?: unknown }).kind)}". Expected "client", "contract", or "pool".`
  );
}

// ── Exact BigInt Micro-Unit Arithmetic (10^-6) ───────────────────────────────

export const MICRO_SCALE = 1_000_000n;

/**
 * Exact half-away-from-zero integer division for signed BigInt ratios.
 */
export function divRoundHalfAwayFromZeroBigInt(
  numerator: bigint,
  denominator: bigint
): bigint {
  if (denominator <= 0n) {
    throw new MarketplaceProfitabilityError(
      'invalid_decimal',
      'Denominator must be strictly positive.'
    );
  }
  if (numerator === 0n) return 0n;
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const rounded = (absNum * 2n + denominator) / (denominator * 2n);
  return negative ? -rounded : rounded;
}

/**
 * Multiply two `numeric(20, 6)` micro-unit BigInts and return a `numeric(20, 6)`
 * micro-unit BigInt (exact for all integer quantities × 6-decimal rates; half-up
 * at the 6th decimal place for sub-micro fractional products).
 */
export function multiplyMicroUnits(aMicro: bigint, bMicro: bigint): bigint {
  return divRoundHalfAwayFromZeroBigInt(aMicro * bMicro, MICRO_SCALE);
}

/**
 * Scale a micro-unit amount by an exact rational weight `weightNumerator / weightDenominator`
 * (e.g. segment duration over full period duration).
 */
export function scaleMicroUnitsByRatio(
  amountMicro: bigint,
  weightNumerator: bigint,
  weightDenominator: bigint
): bigint {
  if (weightNumerator === weightDenominator) return amountMicro;
  return divRoundHalfAwayFromZeroBigInt(amountMicro * weightNumerator, weightDenominator);
}

export interface ProportionalAllocationBucketInput {
  readonly key: string;
  /** Strictly non-negative exact BigInt weight (e.g. micro-quantity or micro-quantity * durationMs). */
  readonly weight: bigint;
  /** Optional tie-break hint: residual buckets receive sub-micro remainder ties before clients. */
  readonly isResidualBucket?: boolean;
}

export interface ProportionalAllocationBucketOutput {
  readonly key: string;
  readonly weight: bigint;
  readonly allocatedMicro: bigint;
  readonly allocatedDecimal6: string;
}

/**
 * Deterministic lossless proportional allocation of `totalAmountMicro` across
 * weighted buckets using the Largest Remainder (Hamilton) method in exact
 * `BigInt` arithmetic.
 *
 * Guarantees:
 *   - `sum(result.allocatedMicro) === totalAmountMicro` with zero drift.
 *   - Works identically for positive, zero, and negative (credit) amounts.
 *   - Completely deterministic tie-breaking (largest remainder magnitude, then
 *     residual bucket preference, then lexicographic `key`).
 */
export function allocateAmountProportionallyPure(
  totalAmountMicro: bigint,
  buckets: readonly ProportionalAllocationBucketInput[]
): ProportionalAllocationBucketOutput[] {
  if (buckets.length === 0) return [];

  let totalWeight = 0n;
  for (const bucket of buckets) {
    if (bucket.weight < 0n) {
      throw new MarketplaceProfitabilityError(
        'invalid_decimal',
        `Allocation weight for "${bucket.key}" must be non-negative.`
      );
    }
    totalWeight += bucket.weight;
  }

  if (totalWeight === 0n) {
    return buckets.map((bucket) => ({
      key: bucket.key,
      weight: bucket.weight,
      allocatedMicro: 0n,
      allocatedDecimal6: '0.000000',
    }));
  }

  const working = buckets.map((bucket, index) => {
    const product = totalAmountMicro * bucket.weight;
    const base = product / totalWeight;
    const rem = product % totalWeight;
    const absRem = rem < 0n ? -rem : rem;
    return {
      index,
      key: bucket.key,
      weight: bucket.weight,
      isResidualBucket: Boolean(bucket.isResidualBucket),
      allocatedMicro: base,
      absRem,
    };
  });

  let allocatedSum = 0n;
  for (const entry of working) {
    allocatedSum += entry.allocatedMicro;
  }

  const leftover = totalAmountMicro - allocatedSum;
  if (leftover !== 0n) {
    const step = leftover > 0n ? 1n : -1n;
    const stepsToDistribute = leftover > 0n ? leftover : -leftover;
    const ranked = [...working]
      .filter((entry) => entry.weight > 0n)
      .sort((a, b) => {
        if (b.absRem !== a.absRem) return b.absRem > a.absRem ? 1 : -1;
        if (a.isResidualBucket !== b.isResidualBucket) {
          return a.isResidualBucket ? -1 : 1;
        }
        return a.key.localeCompare(b.key);
      });

    for (let i = 0n; i < stepsToDistribute; i += 1n) {
      const target = ranked[Number(i % BigInt(ranked.length))];
      target.allocatedMicro += step;
    }
  }

  return working.map((entry) => ({
    key: entry.key,
    weight: entry.weight,
    allocatedMicro: entry.allocatedMicro,
    allocatedDecimal6: scaledBigIntToDecimal6(entry.allocatedMicro),
  }));
}

// ── Offer Cost & Statement Reconciliation (Pure) ─────────────────────────────

export function getCostEntryWindowMs(entry: MarketplaceOfferCostCandidate): {
  startMs: number;
  startIso: string;
  endMs: number | null;
  endIso: string | null;
} {
  const startRaw = entry.statement_period_start ?? entry.effective_start;
  const endRaw = entry.statement_period_end ?? entry.effective_end;
  const parsedStart = parseProfitabilityTimestampMs(startRaw, 'costEntry.start');
  const parsedEnd =
    endRaw != null ? parseProfitabilityTimestampMs(endRaw, 'costEntry.end') : null;
  return {
    startMs: parsedStart.ms,
    startIso: parsedStart.iso,
    endMs: parsedEnd?.ms ?? null,
    endIso: parsedEnd?.iso ?? null,
  };
}

export function doesCostEntryMatchWindow(
  entry: MarketplaceOfferCostCandidate,
  window: NormalizedProfitabilityTimeWindow
): boolean {
  if (entry.status !== 'active') return false;
  if (window.observedAsOfMs !== null) {
    const obsMs = parseProfitabilityTimestampMs(entry.observed_at, 'entry.observed_at').ms;
    if (obsMs > window.observedAsOfMs) return false;
  }
  const entryWin = getCostEntryWindowMs(entry);
  if (window.queryMode === 'as_of') {
    const asOfMs = window.asOfMs!;
    return (
      entryWin.startMs <= asOfMs &&
      (entryWin.endMs === null || asOfMs < entryWin.endMs)
    );
  }
  const periodStartMs = window.periodStartMs!;
  const periodEndMs = window.periodEndMs!;
  return (
    entryWin.startMs < periodEndMs &&
    (entryWin.endMs === null || entryWin.endMs > periodStartMs)
  );
}

export function doesFinalCoverEstimatePure(
  finalEntry: MarketplaceOfferCostCandidate,
  estimateEntry: MarketplaceOfferCostCandidate
): boolean {
  if (finalEntry.supplier_offer_id !== estimateEntry.supplier_offer_id) return false;
  if (finalEntry.currency_code !== estimateEntry.currency_code) return false;

  const finKey = finalEntry.obligation_key?.trim() || null;
  const estKey = estimateEntry.obligation_key?.trim() || null;

  if (finKey !== null && estKey !== null) {
    return finKey === estKey;
  }

  const finWin = getCostEntryWindowMs(finalEntry);
  const estWin = getCostEntryWindowMs(estimateEntry);
  const finEnd = finWin.endMs ?? Number.POSITIVE_INFINITY;
  const estEnd = estWin.endMs ?? Number.POSITIVE_INFINITY;
  return finWin.startMs < estEnd && estWin.startMs < finEnd;
}

/**
 * Determine whether half-open interval `[targetStartMs, targetEndMs)` is
 * completely covered (with zero uncovered gaps) by the union of `coverIntervals`.
 */
export function isIntervalFullyCoveredByIntervalsPure(
  targetStartMs: number,
  targetEndMs: number,
  coverIntervals: readonly { readonly startMs: number; readonly endMs: number | null }[]
): boolean {
  if (targetEndMs <= targetStartMs) return true;
  if (coverIntervals.length === 0) return false;

  const clipped: Array<{ startMs: number; endMs: number }> = [];
  for (const cov of coverIntervals) {
    const start = Math.max(targetStartMs, cov.startMs);
    const end = Math.min(targetEndMs, cov.endMs ?? Number.POSITIVE_INFINITY);
    if (start < end) {
      clipped.push({ startMs: start, endMs: end });
    }
  }
  if (clipped.length === 0) return false;

  clipped.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (clipped[0].startMs > targetStartMs) return false;

  let coveredUntil = clipped[0].endMs;
  for (let i = 1; i < clipped.length; i += 1) {
    if (clipped[i].startMs > coveredUntil) {
      return false;
    }
    if (clipped[i].endMs > coveredUntil) {
      coveredUntil = clipped[i].endMs;
    }
  }
  return coveredUntil >= targetEndMs;
}

export interface ReconciledFinalStatementGroup<
  TEntry extends MarketplaceOfferCostCandidate = MarketplaceOfferCostCandidate,
> {
  readonly finalEntry: TEntry;
  readonly coveredEstimates: readonly TEntry[];
  readonly hasCurrencyMismatchWithEstimates: boolean;
  readonly mismatchedEstimateCurrencies: readonly string[];
}

export interface OfferCostReconciliationPureResult<
  TEntry extends MarketplaceOfferCostCandidate = MarketplaceOfferCostCandidate,
> {
  readonly supplierOfferId: string;
  readonly matchingEntries: readonly TEntry[];
  readonly finalGroups: readonly ReconciledFinalStatementGroup<TEntry>[];
  readonly uncoveredEstimates: readonly TEntry[];
  readonly coveredEstimates: readonly MarketplaceReplacedEstimateRecord[];
  readonly currencyMismatchFlags: readonly MarketplaceProfitabilityReviewFlag[];
}

/**
 * Pure reconciliation of active offer cost entries over a time window (`asOf` or
 * `[periodStart, periodEnd)`):
 *   - Final entries cover and replace matching estimated entries of the SAME
 *     offer and currency (matching `obligation_key` or overlapping period when
 *     either key is null), preventing double counting.
 *   - Final entries whose currency conflicts with an overlapping/same-obligation
 *     estimate or offer default currency NEVER overwrite the other currency; they
 *     emit a `statement_currency_mismatch` review flag and keep currencies distinct.
 */
export function reconcileOfferCostEntriesPure<
  TEntry extends MarketplaceOfferCostCandidate,
>(input: {
  readonly supplierOfferId: string;
  readonly offerCurrencyCode?: string | null;
  readonly entries: readonly TEntry[];
  readonly window: NormalizedProfitabilityTimeWindow;
  readonly currencyFilter?: string;
  readonly context?: {
    readonly clientId?: string | null;
    readonly clientContractId?: string | null;
    readonly bindingId?: string | null;
    readonly poolSubjectMappingId?: string | null;
  };
}): OfferCostReconciliationPureResult<TEntry> {
  const matchingEntries = input.entries.filter((entry) => {
    if (entry.supplier_offer_id !== input.supplierOfferId) return false;
    if (input.currencyFilter && entry.currency_code !== input.currencyFilter) {
      return false;
    }
    return doesCostEntryMatchWindow(entry, input.window);
  });

  const finalEntries = matchingEntries
    .filter((e) => e.finality === 'final')
    .sort((a, b) => {
      const aWin = getCostEntryWindowMs(a).startMs;
      const bWin = getCostEntryWindowMs(b).startMs;
      if (aWin !== bWin) return aWin - bWin;
      return a.cost_entry_id.localeCompare(b.cost_entry_id);
    });

  const estimatedEntries = matchingEntries
    .filter((e) => e.finality === 'estimated')
    .sort((a, b) => {
      const aWin = getCostEntryWindowMs(a).startMs;
      const bWin = getCostEntryWindowMs(b).startMs;
      if (aWin !== bWin) return aWin - bWin;
      return a.cost_entry_id.localeCompare(b.cost_entry_id);
    });

  const coveredEstimateIds = new Set<string>();
  const fullyCoveredEstimateIds = new Set<string>();
  const coveringFinalIntervalsByEstimateId = new Map<
    string,
    Array<{ startMs: number; endMs: number | null }>
  >();
  const coveredEstimates: MarketplaceReplacedEstimateRecord[] = [];
  const finalGroups: ReconciledFinalStatementGroup<TEntry>[] = [];
  const currencyMismatchFlags: MarketplaceProfitabilityReviewFlag[] = [];

  const ctx = input.context ?? {};

  for (const fin of finalEntries) {
    const coveredForFin: TEntry[] = [];
    const mismatchedCurrencies = new Set<string>();
    const mismatchedEstimateIds: string[] = [];
    const mismatchedEvidenceRefs: string[] = [fin.source_evidence_ref];

    const finKey = fin.obligation_key?.trim() || null;
    const finWin = getCostEntryWindowMs(fin);
    const finEnd = finWin.endMs ?? Number.POSITIVE_INFINITY;

    for (const est of estimatedEntries) {
      const estKey = est.obligation_key?.trim() || null;
      const estWin = getCostEntryWindowMs(est);
      const estEnd = estWin.endMs ?? Number.POSITIVE_INFINITY;

      const matchedByObligationKey =
        finKey !== null && estKey !== null && finKey === estKey;
      const sameObligationOrOverlap =
        finKey !== null && estKey !== null
          ? matchedByObligationKey
          : finWin.startMs < estEnd && estWin.startMs < finEnd;

      if (!sameObligationOrOverlap) continue;

      if (fin.currency_code === est.currency_code) {
        coveredForFin.push(est);
        if (matchedByObligationKey) {
          fullyCoveredEstimateIds.add(est.cost_entry_id);
        } else {
          const intervals =
            coveringFinalIntervalsByEstimateId.get(est.cost_entry_id) ?? [];
          intervals.push({ startMs: finWin.startMs, endMs: finWin.endMs });
          coveringFinalIntervalsByEstimateId.set(est.cost_entry_id, intervals);
        }
        if (!coveredEstimateIds.has(est.cost_entry_id)) {
          coveredEstimateIds.add(est.cost_entry_id);
          coveredEstimates.push({
            estimatedCostEntryId: est.cost_entry_id,
            replacedByFinalCostEntryId: fin.cost_entry_id,
            supplierOfferId: est.supplier_offer_id,
            obligationKey: est.obligation_key,
            currencyCode: est.currency_code,
            unit: est.unit,
            estimatedUnitCost:
              est.unit_cost != null
                ? normalizeNumeric20_6(String(est.unit_cost), 'est.unit_cost', {
                    allowNegative: true,
                  })
                : null,
            estimatedQuantity:
              est.quantity != null
                ? normalizeNumeric20_6(String(est.quantity), 'est.quantity', {
                    allowNegative: true,
                  })
                : null,
            estimatedTotalAmount:
              est.total_amount != null
                ? normalizeNumeric20_6(String(est.total_amount), 'est.total_amount', {
                    allowNegative: true,
                  })
                : null,
            effectiveStart: parseProfitabilityTimestampMs(
              est.effective_start,
              'est.effective_start'
            ).iso,
            effectiveEnd:
              est.effective_end != null
                ? parseProfitabilityTimestampMs(est.effective_end, 'est.effective_end')
                    .iso
                : null,
            effectiveDateBasis: est.effective_date_basis,
            observedAt: parseProfitabilityTimestampMs(est.observed_at, 'est.observed_at')
              .iso,
            sourceEvidenceRef: est.source_evidence_ref,
          });
        }
      } else {
        mismatchedCurrencies.add(est.currency_code);
        mismatchedEstimateIds.push(est.cost_entry_id);
        mismatchedEvidenceRefs.push(est.source_evidence_ref);
      }
    }

    if (
      input.offerCurrencyCode &&
      input.offerCurrencyCode !== fin.currency_code &&
      !mismatchedCurrencies.has(input.offerCurrencyCode)
    ) {
      mismatchedCurrencies.add(input.offerCurrencyCode);
    }

    const sortedMismatched = Array.from(mismatchedCurrencies).sort();
    if (sortedMismatched.length > 0) {
      currencyMismatchFlags.push({
        code: 'statement_currency_mismatch',
        severity: 'action_required',
        message: `Final statement "${fin.cost_entry_id}" currency (${fin.currency_code}) conflicts with expected offer/estimate currency (${sortedMismatched.join(', ')}); currencies kept distinct without FX inference.`,
        supplierOfferId: input.supplierOfferId,
        obligationKey: fin.obligation_key,
        clientId: ctx.clientId ?? null,
        clientContractId: ctx.clientContractId ?? null,
        bindingId: ctx.bindingId ?? null,
        poolSubjectMappingId: ctx.poolSubjectMappingId ?? null,
        currencyCode: fin.currency_code,
        unit: fin.unit,
        estimatedAmount: null,
        finalAmount:
          fin.total_amount != null
            ? normalizeNumeric20_6(String(fin.total_amount), 'fin.total_amount', {
                allowNegative: true,
              })
            : null,
        deltaAmount: null,
        expectedQuantity: null,
        statementQuantity:
          fin.quantity != null
            ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
                allowNegative: true,
              })
            : null,
        deltaQuantity: null,
        costEntryIds: [fin.cost_entry_id, ...mismatchedEstimateIds],
        evidenceRefs: Array.from(new Set(mismatchedEvidenceRefs)).sort(),
        details: {
          statementCurrencyCode: fin.currency_code,
          conflictingCurrencies: sortedMismatched,
          offerCurrencyCode: input.offerCurrencyCode ?? null,
        },
      });
    }

    finalGroups.push({
      finalEntry: fin,
      coveredEstimates: coveredForFin,
      hasCurrencyMismatchWithEstimates: sortedMismatched.length > 0,
      mismatchedEstimateCurrencies: sortedMismatched,
    });
  }

  // Determine which estimates still have uncovered sub-windows in the queried period.
  // An estimate matched by explicit non-null obligation_key is fully covered;
  // an estimate matched by time overlap (e.g. obligation_key = null) remains in
  // `uncoveredEstimates` if same-currency final statements only partially cover
  // its active window inside `[periodStart, periodEnd)`, so callers can apply
  // final costs to covered sub-windows and estimates to uncovered sub-windows
  // with zero double counting and zero dropped days.
  const uncoveredEstimates = estimatedEntries.filter((est) => {
    if (fullyCoveredEstimateIds.has(est.cost_entry_id)) return false;
    if (!coveredEstimateIds.has(est.cost_entry_id)) return true;
    if (input.window.queryMode === 'as_of') return false;

    const estWin = getCostEntryWindowMs(est);
    const targetStartMs = Math.max(input.window.periodStartMs!, estWin.startMs);
    const targetEndMs = Math.min(
      input.window.periodEndMs!,
      estWin.endMs ?? input.window.periodEndMs!
    );
    const coverIntervals =
      coveringFinalIntervalsByEstimateId.get(est.cost_entry_id) ?? [];
    return !isIntervalFullyCoveredByIntervalsPure(
      targetStartMs,
      targetEndMs,
      coverIntervals
    );
  });

  return {
    supplierOfferId: input.supplierOfferId,
    matchingEntries,
    finalGroups,
    uncoveredEstimates,
    coveredEstimates,
    currencyMismatchFlags,
  };
}

/**
 * Compute the expected estimated total for a set of covered estimated entries
 * and a reference quantity (when covered estimates are `unit_cost` entries).
 */
export function computeCoveredEstimatedTotalMicro(
  coveredEstimates: readonly MarketplaceOfferCostCandidate[],
  referenceQuantityMicro: bigint | null,
  costAuthorityPolicy: MarketplaceCostSourceKind | null,
  asOfIso: string
): bigint | null {
  if (coveredEstimates.length === 0) return null;

  // Prefer explicit statement_charge estimates if present, otherwise resolve governing unit_cost.
  const chargeEstimates = coveredEstimates.filter(
    (e) => e.entry_kind === 'statement_charge' && e.total_amount !== null
  );
  if (chargeEstimates.length > 0) {
    let sum = 0n;
    for (const est of chargeEstimates) {
      sum += decimal6ToScaledBigInt(String(est.total_amount));
    }
    return sum;
  }

  const resolved = resolveCostCandidatesPure(coveredEstimates, {
    asOf: asOfIso,
    costAuthorityPolicy,
    preferFinalOverEstimated: false,
  });
  const candidate =
    resolved.effectiveCost ??
    [...coveredEstimates].sort((a, b) => {
      const aMs = new Date(a.effective_start).getTime();
      const bMs = new Date(b.effective_start).getTime();
      if (bMs !== aMs) return bMs - aMs;
      return b.cost_entry_id.localeCompare(a.cost_entry_id);
    })[0];

  if (!candidate) return null;
  if (candidate.total_amount !== null) {
    return decimal6ToScaledBigInt(String(candidate.total_amount));
  }
  if (candidate.unit_cost !== null) {
    const qtyMicro =
      candidate.quantity !== null
        ? decimal6ToScaledBigInt(String(candidate.quantity))
        : referenceQuantityMicro;
    if (qtyMicro === null) return null;
    return multiplyMicroUnits(decimal6ToScaledBigInt(String(candidate.unit_cost)), qtyMicro);
  }
  return null;
}

/**
 * Derive exact statement charge total micro-units from a cost entry.
 * Uses `total_amount` directly when present, otherwise `unit_cost * (entry.quantity ?? fallbackQuantity)`.
 */
export function resolveStatementTotalMicro(
  entry: MarketplaceOfferCostCandidate,
  fallbackQuantityMicro: bigint | null
): { totalMicro: bigint | null; effectiveUnitCost: string | null } {
  if (entry.total_amount !== null) {
    const totalMicro = decimal6ToScaledBigInt(String(entry.total_amount));
    const effectiveUnitCost =
      entry.unit_cost !== null
        ? normalizeNumeric20_6(String(entry.unit_cost), 'entry.unit_cost', {
            allowNegative: true,
          })
        : null;
    return { totalMicro, effectiveUnitCost };
  }
  if (entry.unit_cost !== null) {
    const unitCostNorm = normalizeNumeric20_6(String(entry.unit_cost), 'entry.unit_cost', {
      allowNegative: true,
    });
    const qtyMicro =
      entry.quantity !== null
        ? decimal6ToScaledBigInt(String(entry.quantity))
        : fallbackQuantityMicro;
    if (qtyMicro === null) {
      return { totalMicro: null, effectiveUnitCost: unitCostNorm };
    }
    return {
      totalMicro: multiplyMicroUnits(decimal6ToScaledBigInt(unitCostNorm), qtyMicro),
      effectiveUnitCost: unitCostNorm,
    };
  }
  return { totalMicro: null, effectiveUnitCost: null };
}

/**
 * Evaluate statement amount and quantity variance flags against covered
 * estimates and expected observed/pool/binding quantity.
 */
export function evaluateStatementVarianceFlagsPure(input: {
  readonly finalEntry: MarketplaceOfferCostCandidate;
  readonly finalTotalMicro: bigint | null;
  readonly coveredEstimates: readonly MarketplaceOfferCostCandidate[];
  readonly coveredEstimatedTotalMicro: bigint | null;
  readonly expectedQuantityMicro: bigint | null;
  readonly expectedUnit: string | null;
  readonly context?: {
    readonly clientId?: string | null;
    readonly clientContractId?: string | null;
    readonly bindingId?: string | null;
    readonly poolSubjectMappingId?: string | null;
  };
}): MarketplaceProfitabilityReviewFlag[] {
  const flags: MarketplaceProfitabilityReviewFlag[] = [];
  const fin = input.finalEntry;
  const ctx = input.context ?? {};

  const costEntryIds = [
    fin.cost_entry_id,
    ...input.coveredEstimates.map((e) => e.cost_entry_id),
  ];
  const evidenceRefs = Array.from(
    new Set([
      fin.source_evidence_ref,
      ...input.coveredEstimates.map((e) => e.source_evidence_ref),
    ])
  ).sort();

  // 1. Unit mismatch between final statement and expected unit.
  if (input.expectedUnit && !areUnitsCompatible(fin.unit, input.expectedUnit)) {
    flags.push({
      code: 'unit_mismatch',
      severity: 'action_required',
      message: `Final statement "${fin.cost_entry_id}" unit "${fin.unit}" does not match expected unit "${input.expectedUnit}".`,
      supplierOfferId: fin.supplier_offer_id,
      obligationKey: fin.obligation_key,
      clientId: ctx.clientId ?? null,
      clientContractId: ctx.clientContractId ?? null,
      bindingId: ctx.bindingId ?? null,
      poolSubjectMappingId: ctx.poolSubjectMappingId ?? null,
      currencyCode: fin.currency_code,
      unit: fin.unit,
      estimatedAmount:
        input.coveredEstimatedTotalMicro !== null
          ? scaledBigIntToDecimal6(input.coveredEstimatedTotalMicro)
          : null,
      finalAmount:
        input.finalTotalMicro !== null
          ? scaledBigIntToDecimal6(input.finalTotalMicro)
          : null,
      deltaAmount: null,
      expectedQuantity:
        input.expectedQuantityMicro !== null
          ? scaledBigIntToDecimal6(input.expectedQuantityMicro)
          : null,
      statementQuantity:
        fin.quantity !== null
          ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
              allowNegative: true,
            })
          : null,
      deltaQuantity: null,
      costEntryIds,
      evidenceRefs,
      details: {
        statementUnit: fin.unit,
        expectedUnit: input.expectedUnit,
      },
    });
  }

  // 2. Statement amount variance vs covered estimate.
  if (
    input.finalTotalMicro !== null &&
    input.coveredEstimatedTotalMicro !== null &&
    input.finalTotalMicro !== input.coveredEstimatedTotalMicro
  ) {
    const deltaMicro = input.finalTotalMicro - input.coveredEstimatedTotalMicro;
    const estStr = scaledBigIntToDecimal6(input.coveredEstimatedTotalMicro);
    const finStr = scaledBigIntToDecimal6(input.finalTotalMicro);
    const deltaStr = scaledBigIntToDecimal6(deltaMicro);
    flags.push({
      code: 'statement_amount_variance',
      severity: 'warning',
      message: `Final statement "${fin.cost_entry_id}" amount (${fin.currency_code} ${finStr}) differs from covered estimate (${fin.currency_code} ${estStr}) by ${deltaStr}.`,
      supplierOfferId: fin.supplier_offer_id,
      obligationKey: fin.obligation_key,
      clientId: ctx.clientId ?? null,
      clientContractId: ctx.clientContractId ?? null,
      bindingId: ctx.bindingId ?? null,
      poolSubjectMappingId: ctx.poolSubjectMappingId ?? null,
      currencyCode: fin.currency_code,
      unit: fin.unit,
      estimatedAmount: estStr,
      finalAmount: finStr,
      deltaAmount: deltaStr,
      expectedQuantity:
        input.expectedQuantityMicro !== null
          ? scaledBigIntToDecimal6(input.expectedQuantityMicro)
          : null,
      statementQuantity:
        fin.quantity !== null
          ? normalizeNumeric20_6(String(fin.quantity), 'fin.quantity', {
              allowNegative: true,
            })
          : null,
      deltaQuantity: null,
      costEntryIds,
      evidenceRefs,
      details: {
        coveredEstimateCount: input.coveredEstimates.length,
      },
    });
  }

  // 3. Statement quantity variance vs expected procured/pool/binding quantity.
  if (fin.quantity !== null && input.expectedQuantityMicro !== null) {
    const stmtQtyMicro = decimal6ToScaledBigInt(String(fin.quantity));
    if (stmtQtyMicro !== input.expectedQuantityMicro) {
      const deltaQtyMicro = stmtQtyMicro - input.expectedQuantityMicro;
      const expectedStr = scaledBigIntToDecimal6(input.expectedQuantityMicro);
      const stmtStr = scaledBigIntToDecimal6(stmtQtyMicro);
      const deltaStr = scaledBigIntToDecimal6(deltaQtyMicro);
      flags.push({
        code: 'statement_quantity_variance',
        severity: 'warning',
        message: `Final statement "${fin.cost_entry_id}" quantity (${stmtStr} ${fin.unit}) differs from expected quantity (${expectedStr}) by ${deltaStr}.`,
        supplierOfferId: fin.supplier_offer_id,
        obligationKey: fin.obligation_key,
        clientId: ctx.clientId ?? null,
        clientContractId: ctx.clientContractId ?? null,
        bindingId: ctx.bindingId ?? null,
        poolSubjectMappingId: ctx.poolSubjectMappingId ?? null,
        currencyCode: fin.currency_code,
        unit: fin.unit,
        estimatedAmount:
          input.coveredEstimatedTotalMicro !== null
            ? scaledBigIntToDecimal6(input.coveredEstimatedTotalMicro)
            : null,
        finalAmount:
          input.finalTotalMicro !== null
            ? scaledBigIntToDecimal6(input.finalTotalMicro)
            : null,
        deltaAmount: null,
        expectedQuantity: expectedStr,
        statementQuantity: stmtStr,
        deltaQuantity: deltaStr,
        costEntryIds,
        evidenceRefs,
        details: {},
      });
    }
  }

  return flags;
}

// ── Distinct Per-Currency Totals Aggregation (Pure) ──────────────────────────

/**
 * Aggregate profitability cost lines and replaced estimates strictly by
 * explicit ISO-4217 `currencyCode` using exact BigInt micro-units.
 *
 * Never sums amounts across different currencies and never infers FX rates.
 *
 * Invariants per currency:
 *   - `effectiveTotal === attributedTotal + unattributedResidualTotal + unmatchedStatementTotal`
 *   - `effectiveTotal === finalTotal + estimatedTotal` (when all costed lines carry explicit finality)
 *   - `replacedEstimatedTotal` tracks covered estimates excluded from `effectiveTotal` (zero double counting).
 */
export function aggregateProfitabilityTotalsByCurrencyPure(
  lines: readonly MarketplaceProfitabilityCostLine[],
  replacedEstimates: readonly MarketplaceReplacedEstimateRecord[],
  replacedEstimateComputedAmounts?: ReadonlyMap<string, bigint>
): {
  readonly currencies: readonly string[];
  readonly totalsByCurrency: Readonly<
    Record<string, MarketplaceProfitabilityCurrencyTotals>
  >;
} {
  interface MutableBucket {
    attributed: bigint;
    unattributedResidual: bigint;
    unmatchedStatement: bigint;
    effective: bigint;
    final: bigint;
    estimated: bigint;
    replacedEstimated: bigint;
  }

  const buckets = new Map<string, MutableBucket>();
  const getOrCreate = (currencyCode: string): MutableBucket => {
    const validated = assertProfitabilityCurrencyCode(currencyCode);
    let bucket = buckets.get(validated);
    if (!bucket) {
      bucket = {
        attributed: 0n,
        unattributedResidual: 0n,
        unmatchedStatement: 0n,
        effective: 0n,
        final: 0n,
        estimated: 0n,
        replacedEstimated: 0n,
      };
      buckets.set(validated, bucket);
    }
    return bucket;
  };

  for (const line of lines) {
    if (line.currencyCode === null || line.totalCost === null) continue;
    const bucket = getOrCreate(line.currencyCode);
    const amountMicro = decimal6ToScaledBigInt(line.totalCost);

    bucket.effective += amountMicro;
    if (line.isAttributed) {
      bucket.attributed += amountMicro;
    } else if (line.attributionKind === 'unmatched_statement') {
      bucket.unmatchedStatement += amountMicro;
    } else {
      bucket.unattributedResidual += amountMicro;
    }

    if (line.finality === 'final') {
      bucket.final += amountMicro;
    } else if (line.finality === 'estimated') {
      bucket.estimated += amountMicro;
    }
  }

  const seenReplacedEstimateIds = new Set<string>();
  for (const est of replacedEstimates) {
    if (seenReplacedEstimateIds.has(est.estimatedCostEntryId)) continue;
    seenReplacedEstimateIds.add(est.estimatedCostEntryId);
    const bucket = getOrCreate(est.currencyCode);

    const computedOverride = replacedEstimateComputedAmounts?.get(
      est.estimatedCostEntryId
    );
    if (computedOverride !== undefined) {
      bucket.replacedEstimated += computedOverride;
    } else if (est.estimatedTotalAmount !== null) {
      bucket.replacedEstimated += decimal6ToScaledBigInt(est.estimatedTotalAmount);
    } else if (est.estimatedUnitCost !== null && est.estimatedQuantity !== null) {
      bucket.replacedEstimated += multiplyMicroUnits(
        decimal6ToScaledBigInt(est.estimatedUnitCost),
        decimal6ToScaledBigInt(est.estimatedQuantity)
      );
    }
  }

  const currencies = Array.from(buckets.keys()).sort((a, b) => a.localeCompare(b));
  const totalsByCurrency: Record<string, MarketplaceProfitabilityCurrencyTotals> = {};
  for (const code of currencies) {
    const b = buckets.get(code)!;
    totalsByCurrency[code] = {
      currencyCode: code,
      attributedTotal: scaledBigIntToDecimal6(b.attributed),
      unattributedResidualTotal: scaledBigIntToDecimal6(b.unattributedResidual),
      unmatchedStatementTotal: scaledBigIntToDecimal6(b.unmatchedStatement),
      effectiveTotal: scaledBigIntToDecimal6(b.effective),
      finalTotal: scaledBigIntToDecimal6(b.final),
      estimatedTotal: scaledBigIntToDecimal6(b.estimated),
      replacedEstimatedTotal: scaledBigIntToDecimal6(b.replacedEstimated),
    };
  }

  return { currencies, totalsByCurrency };
}

/**
 * Build a complete normalized `MarketplaceProfitabilityReadResult` from collected
 * lines, replaced estimates, pool residual summaries, and review flags.
 */
export function buildProfitabilityReadResultPure(input: {
  readonly tenant: string;
  readonly scope: MarketplaceProfitabilityScope;
  readonly window: NormalizedProfitabilityTimeWindow;
  readonly lines: readonly MarketplaceProfitabilityCostLine[];
  readonly replacedEstimates: readonly MarketplaceReplacedEstimateRecord[];
  readonly replacedEstimateComputedAmounts?: ReadonlyMap<string, bigint>;
  readonly poolResiduals: readonly MarketplacePoolResidualSummary[];
  readonly reviewFlags: readonly MarketplaceProfitabilityReviewFlag[];
}): MarketplaceProfitabilityReadResult {
  const sortedLines = [...input.lines].sort((a, b) => a.lineKey.localeCompare(b.lineKey));
  const attributedLines = sortedLines.filter((l) => l.isAttributed);
  const unmatchedStatementLines = sortedLines.filter(
    (l) => !l.isAttributed && l.attributionKind === 'unmatched_statement'
  );
  const unattributedResidualLines = sortedLines.filter(
    (l) => !l.isAttributed && l.attributionKind !== 'unmatched_statement'
  );

  // Deduplicate replaced estimates by (estimatedCostEntryId, replacedByFinalCostEntryId).
  const replacedMap = new Map<string, MarketplaceReplacedEstimateRecord>();
  for (const rec of input.replacedEstimates) {
    const key = `${rec.estimatedCostEntryId}::${rec.replacedByFinalCostEntryId}`;
    if (!replacedMap.has(key)) {
      replacedMap.set(key, rec);
    }
  }
  const replacedEstimates = Array.from(replacedMap.values()).sort((a, b) =>
    a.estimatedCostEntryId.localeCompare(b.estimatedCostEntryId)
  );

  const poolResiduals = [...input.poolResiduals].sort((a, b) => {
    const poolDiff = a.poolSubjectMappingId.localeCompare(b.poolSubjectMappingId);
    if (poolDiff !== 0) return poolDiff;
    return a.windowStart.localeCompare(b.windowStart);
  });

  // Deduplicate identical review flags deterministically.
  const flagMap = new Map<string, MarketplaceProfitabilityReviewFlag>();
  for (const flag of input.reviewFlags) {
    const key = [
      flag.code,
      flag.supplierOfferId ?? '',
      flag.obligationKey ?? '',
      flag.clientId ?? '',
      flag.clientContractId ?? '',
      flag.bindingId ?? '',
      flag.poolSubjectMappingId ?? '',
      flag.currencyCode ?? '',
      flag.costEntryIds.join(','),
    ].join('|');
    if (!flagMap.has(key)) {
      flagMap.set(key, flag);
    }
  }
  const reviewFlags = Array.from(flagMap.values()).sort((a, b) => {
    const codeDiff = a.code.localeCompare(b.code);
    if (codeDiff !== 0) return codeDiff;
    return a.message.localeCompare(b.message);
  });

  const { currencies, totalsByCurrency } = aggregateProfitabilityTotalsByCurrencyPure(
    sortedLines,
    replacedEstimates,
    input.replacedEstimateComputedAmounts
  );

  const hasFinalStatements = sortedLines.some((l) => l.finality === 'final');
  const hasEstimatedCosts = sortedLines.some((l) => l.finality === 'estimated');
  const hasUnattributedResidual =
    unattributedResidualLines.length > 0 ||
    poolResiduals.some((r) => r.hasUnattributedResidual);

  return {
    tenant: input.tenant,
    scope: input.scope,
    queryMode: input.window.queryMode,
    asOf: input.window.asOf,
    periodStart: input.window.periodStart,
    periodEnd: input.window.periodEnd,
    observedAsOf: input.window.observedAsOf,
    lines: sortedLines,
    attributedLines,
    unattributedResidualLines,
    unmatchedStatementLines,
    replacedEstimates,
    poolResiduals,
    currencies,
    totalsByCurrency,
    reviewFlags,
    hasFinalStatements,
    hasEstimatedCosts,
    hasUnattributedResidual,
    hasReviewFlags: reviewFlags.length > 0,
  };
}

/**
 * Re-exported convenience validator for offer cost-authority policy checks in
 * profitability callers.
 */
export function assertProfitabilityCostSourceKind(
  value: unknown
): MarketplaceCostSourceKind {
  try {
    return assertCostSourceKind(value);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplaceProfitabilityError('invalid_input', error.message);
    }
    throw error;
  }
}
