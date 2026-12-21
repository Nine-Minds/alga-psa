/**
 * Pure contracts, validators, dated-segment projection, idempotency
 * fingerprinting, and decision planner for marketplace contract-item quantity
 * application (plan pl-1c2265e9, slice S10, feature F023).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Dark slice: pure types and deterministic planning logic; zero HTTP routes,
 * UI changes, or background schedules.
 */
import { createHash } from 'node:crypto';
import {
  buildDatedQuantitySegments,
  computeRecurringUnitMultiSegmentAdjustments,
  daysBetweenOnly,
  isValidDateOnly,
  type RecurringUnitDatedSegmentCalculation,
  type RecurringUnitMidPeriodChangePoint,
  type RecurringUnitMidPeriodSegmentSpec,
  type RecurringUnitMultiSegmentCalculation,
} from '@alga-psa/shared/billingClients/recurringUnitMidPeriodAdjustment';
import type { RecurringPricePolicy } from '@alga-psa/shared/billingClients/recurringUnitPricing';
import {
  decimal6ToScaledBigInt,
  MarketplaceMappingError,
  parseIsoTimestampMs,
} from './catalogMappingContracts';
import type {
  MarketplaceBillingHoldReason,
  MarketplaceContractBindingStatus,
  MarketplaceContractItemBillingHold,
  MarketplaceQuantityAuthority,
  MarketplaceQuantityEvidenceStatus,
} from './contractBindingContracts';

export const MARKETPLACE_QUANTITY_PRORATION_MODES = [
  'prorated_mid_period',
  'boundary_only',
] as const;
export type MarketplaceQuantityProrationMode =
  (typeof MARKETPLACE_QUANTITY_PRORATION_MODES)[number];

export const MARKETPLACE_QUANTITY_APPLICATION_OUTCOMES = [
  'applied',
  'already_applied',
  'noop_unchanged',
  'noop_authority',
  'held',
  'skipped_inactive',
  'conflict',
  'ineligible',
  'protected_period',
] as const;
export type MarketplaceQuantityApplicationOutcome =
  (typeof MARKETPLACE_QUANTITY_APPLICATION_OUTCOMES)[number];

export type MarketplaceQuantityApplicationErrorCode =
  | 'edition_unavailable'
  | 'invalid_input'
  | 'invalid_period'
  | 'binding_not_found'
  | 'invalid_contract_item'
  | 'ambiguous_config'
  | 'ineligible_target'
  | 'non_integer_quantity'
  | 'unit_mismatch'
  | 'conflict';

export class MarketplaceQuantityApplicationError extends Error {
  public readonly code: MarketplaceQuantityApplicationErrorCode;

  constructor(code: MarketplaceQuantityApplicationErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceQuantityApplicationError';
    this.code = code;
  }
}

export interface NormalizedQuantityPeriodBounds {
  readonly periodStartDate: string;
  readonly periodEndDate: string;
  readonly periodStartIso: string;
  readonly periodEndIso: string;
  readonly fullPeriodDays: number;
}

export interface TimestampedQuantitySegmentInput {
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly quantity: string;
  readonly unit?: string | null;
}

export interface PlanMarketplaceQuantityApplicationInput {
  readonly tenant: string;
  readonly bindingId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string;
  readonly quantityAuthority: MarketplaceQuantityAuthority;
  readonly bindingStatus: MarketplaceContractBindingStatus;
  readonly enableProration: boolean;
  readonly periodStartDate: string;
  readonly periodEndDate: string;
  readonly baselineQuantity: number;
  readonly currentBoundaryQuantity: number;
  /**
   * Effective unit rate at `periodStartDate` used strictly for mid-period
   * proration math, or `null` when no effective rate (e.g. missing catalog
   * price) covers `periodStartDate`. Never coerced to 0.
   */
  readonly currentPeriodUnitRateCents: number | null;
  /** Preserved price policy for the next canonical boundary revision at `periodEndDate`. */
  readonly preservedBoundaryPricePolicy: RecurringPricePolicy;
  /** Preserved explicit override rate for `periodEndDate` (null when `catalog`). */
  readonly preservedBoundaryUnitRateCents: number | null;
  /** Resolved catalog unit rate covering `periodEndDate` (`null` when missing). */
  readonly nextBoundaryCatalogUnitRateCents?: number | null;
  /** Recurring-unit target kind (`product` vs `service`) for catalog-price validation. */
  readonly recurringUnitKind?: 'product' | 'service';
  /** Contract billing currency used in missing-rate hold messages. */
  readonly currencyCode?: string;
  readonly holdDecision: MarketplaceContractItemBillingHold;
  readonly authoritativeQuantityStatus: MarketplaceQuantityEvidenceStatus;
  readonly proposedQuantity: string | null;
  readonly datedSegments?: readonly RecurringUnitMidPeriodSegmentSpec[];
  readonly hasExistingPendingAdjustmentsOnBoundaryRevision?: boolean;
}

export interface MarketplaceQuantityApplicationPlan {
  readonly decision:
    | 'apply'
    | 'noop_unchanged'
    | 'noop_authority'
    | 'held'
    | 'skipped_inactive';
  readonly reason: string;
  readonly prorationMode: MarketplaceQuantityProrationMode;
  readonly periodStartDate: string;
  readonly periodEndDate: string;
  readonly canonicalBoundary: string;
  readonly baselineQuantity: number;
  readonly standingQuantity: number | null;
  readonly preservedPricePolicy: RecurringPricePolicy;
  readonly preservedUnitRateCents: number | null;
  readonly segments: readonly RecurringUnitDatedSegmentCalculation[];
  readonly nonZeroAdjustments: readonly RecurringUnitDatedSegmentCalculation[];
  readonly totalAdjustmentCents: number;
  readonly holdReasons: readonly MarketplaceBillingHoldReason[];
  readonly applicationFingerprint: string | null;
  readonly multiSegmentCalculation: RecurringUnitMultiSegmentCalculation | null;
}

// ── Strict Validators & Normalization ────────────────────────────────────────

export function assertQuantityAppNonEmptyString(
  value: unknown,
  fieldName: string,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MarketplaceQuantityApplicationError(
      'invalid_input',
      `${fieldName} must be a non-empty string.`,
    );
  }
  return value.trim();
}

function toCalendarDateFromInput(value: Date | string, fieldName: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      if (!isValidDateOnly(trimmed)) {
        throw new MarketplaceQuantityApplicationError(
          'invalid_period',
          `${fieldName} is not a valid calendar date (${trimmed}).`,
        );
      }
      return trimmed;
    }
  }
  try {
    const parsed = parseIsoTimestampMs(value, fieldName);
    const day = parsed.iso.slice(0, 10);
    if (!isValidDateOnly(day)) {
      throw new MarketplaceQuantityApplicationError(
        'invalid_period',
        `${fieldName} did not resolve to a valid calendar date.`,
      );
    }
    return day;
  } catch (error) {
    if (error instanceof MarketplaceQuantityApplicationError) throw error;
    throw new MarketplaceQuantityApplicationError(
      'invalid_period',
      error instanceof MarketplaceMappingError
        ? error.message
        : `${fieldName} must be a valid calendar date or ISO-8601 timestamp.`,
    );
  }
}

export function normalizeQuantityPeriodBounds(
  periodStart: Date | string,
  periodEnd: Date | string,
): NormalizedQuantityPeriodBounds {
  const periodStartDate = toCalendarDateFromInput(periodStart, 'periodStart');
  const periodEndDate = toCalendarDateFromInput(periodEnd, 'periodEnd');
  const fullPeriodDays = daysBetweenOnly(periodStartDate, periodEndDate);
  if (fullPeriodDays <= 0) {
    throw new MarketplaceQuantityApplicationError(
      'invalid_period',
      `periodEnd (${periodEndDate}) must be strictly after periodStart (${periodStartDate}).`,
    );
  }
  return {
    periodStartDate,
    periodEndDate,
    periodStartIso: `${periodStartDate}T00:00:00.000Z`,
    periodEndIso: `${periodEndDate}T00:00:00.000Z`,
    fullPeriodDays,
  };
}

/**
 * Parse a lossless `numeric(20, 6)` quantity string into a whole non-negative
 * seat count. Rejects fractional or negative quantities loudly rather than
 * silently truncating or lowering quantities.
 */
export function parseWholeSeatQuantity(
  value: string | number | null | undefined,
  fieldName = 'quantity',
): number {
  if (value === null || value === undefined) {
    throw new MarketplaceQuantityApplicationError(
      'non_integer_quantity',
      `${fieldName} is missing and cannot be converted to a whole seat count.`,
    );
  }
  let scaled: bigint;
  try {
    scaled = decimal6ToScaledBigInt(String(value));
  } catch (error) {
    throw new MarketplaceQuantityApplicationError(
      'non_integer_quantity',
      `${fieldName} "${String(value)}" is not a valid decimal quantity: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (scaled < 0n) {
    throw new MarketplaceQuantityApplicationError(
      'non_integer_quantity',
      `${fieldName} must not be negative (got "${String(value)}").`,
    );
  }
  if (scaled % 1_000_000n !== 0n) {
    throw new MarketplaceQuantityApplicationError(
      'non_integer_quantity',
      `Automated v1 contract quantity mutation requires whole integer seats, but ${fieldName} is fractional ("${String(value)}").`,
    );
  }
  const whole = scaled / 1_000_000n;
  if (whole > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MarketplaceQuantityApplicationError(
      'non_integer_quantity',
      `${fieldName} exceeds safe integer bounds ("${String(value)}").`,
    );
  }
  return Number(whole);
}

/**
 * Project half-open ISO timestamp segments covering `[periodStartDate, periodEndDate)`
 * into a canonical contiguous calendar-day segment partition.
 *
 * - Rejects unit mismatches and fractional seat counts loudly.
 * - Coalesces multiple changes occurring on the same calendar day (last state
 *   on that calendar day wins) and merges adjacent equal-quantity segments.
 * - Conserves exact `fullPeriodDays`.
 */
export function projectTimestampSegmentsToCalendarDates(params: {
  periodStartDate: string;
  periodEndDate: string;
  baselineQuantity: number;
  expectedUnit: string;
  timestampSegments: readonly TimestampedQuantitySegmentInput[];
}): RecurringUnitMidPeriodSegmentSpec[] {
  const { periodStartDate, periodEndDate, baselineQuantity, expectedUnit, timestampSegments } =
    params;

  if (timestampSegments.length === 0) {
    return buildDatedQuantitySegments({
      periodStart: periodStartDate,
      periodEnd: periodEndDate,
      baselineQuantity,
      changes: [],
    });
  }

  const normalizedExpectedUnit = expectedUnit.trim();
  const sorted = [...timestampSegments].sort((a, b) => {
    const aStart = parseIsoTimestampMs(a.segmentStart, 'segmentStart').ms;
    const bStart = parseIsoTimestampMs(b.segmentStart, 'segmentStart').ms;
    if (aStart !== bStart) return aStart - bStart;
    const aEnd = parseIsoTimestampMs(a.segmentEnd, 'segmentEnd').ms;
    const bEnd = parseIsoTimestampMs(b.segmentEnd, 'segmentEnd').ms;
    return aEnd - bEnd;
  });

  const changes: RecurringUnitMidPeriodChangePoint[] = [];
  for (const seg of sorted) {
    if (
      seg.unit != null &&
      seg.unit.trim().length > 0 &&
      seg.unit.trim() !== normalizedExpectedUnit
    ) {
      throw new MarketplaceQuantityApplicationError(
        'unit_mismatch',
        `Segment unit "${seg.unit}" does not match binding unit "${normalizedExpectedUnit}".`,
      );
    }
    const startIso = parseIsoTimestampMs(seg.segmentStart, 'segmentStart').iso;
    const endIso = parseIsoTimestampMs(seg.segmentEnd, 'segmentEnd').iso;
    if (endIso <= startIso) continue;

    const segStartDay = startIso.slice(0, 10);
    if (segStartDay >= periodEndDate) continue;
    const effectiveDate = segStartDay < periodStartDate ? periodStartDate : segStartDay;
    const wholeQty = parseWholeSeatQuantity(seg.quantity, `segment[${effectiveDate}].quantity`);
    changes.push({ effectiveDate, quantity: wholeQty });
  }

  return buildDatedQuantitySegments({
    periodStart: periodStartDate,
    periodEnd: periodEndDate,
    baselineQuantity,
    changes,
  });
}

// ── Deterministic Idempotency Fingerprinting ─────────────────────────────────

export function computeQuantityApplicationFingerprint(params: {
  tenant: string;
  bindingId: string;
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId: string;
  quantityAuthority: MarketplaceQuantityAuthority;
  prorationMode: MarketplaceQuantityProrationMode;
  periodStartDate: string;
  periodEndDate: string;
  canonicalBoundary: string;
  baselineQuantity: number;
  standingQuantity: number;
  preservedPricePolicy: RecurringPricePolicy;
  preservedUnitRateCents: number | null;
  nonZeroAdjustments: readonly Pick<
    RecurringUnitDatedSegmentCalculation,
    | 'segmentKey'
    | 'segmentStart'
    | 'segmentEnd'
    | 'quantity'
    | 'quantityDelta'
    | 'unitRateCents'
    | 'coveredDays'
    | 'fullPeriodDays'
    | 'amountCents'
  >[];
}): string {
  const payload = {
    v: 1,
    tenant: params.tenant,
    bindingId: params.bindingId,
    clientContractId: params.clientContractId,
    contractLineId: params.contractLineId,
    serviceId: params.serviceId,
    configId: params.configId,
    quantityAuthority: params.quantityAuthority,
    prorationMode: params.prorationMode,
    periodStartDate: params.periodStartDate,
    periodEndDate: params.periodEndDate,
    canonicalBoundary: params.canonicalBoundary,
    baselineQuantity: params.baselineQuantity,
    standingQuantity: params.standingQuantity,
    preservedPricePolicy: params.preservedPricePolicy,
    preservedUnitRateCents: params.preservedUnitRateCents,
    adjustments: params.nonZeroAdjustments.map((adj) => ({
      segmentKey: adj.segmentKey,
      segmentStart: adj.segmentStart,
      segmentEnd: adj.segmentEnd,
      quantity: adj.quantity,
      quantityDelta: adj.quantityDelta,
      unitRateCents: adj.unitRateCents,
      coveredDays: adj.coveredDays,
      fullPeriodDays: adj.fullPeriodDays,
      amountCents: adj.amountCents,
    })),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

// ── Pure Quantity Application Planner ────────────────────────────────────────

/**
 * Pure, deterministic planner deciding whether a marketplace binding should
 * mutate contract quantities, hold, or no-op for an eligible unbilled period
 * `[periodStartDate, periodEndDate)`.
 *
 * Non-negotiable invariants enforced here:
 *   1. Inactive/archived bindings perform zero mutations (`skipped_inactive`).
 *   2. `cost_only` and `contracted` bindings NEVER mutate quantities (`noop_authority`).
 *   3. S8 `quantityMutationHeld = true` ALWAYS halts quantity writes (`held`).
 *   4. Missing, stale, incomplete, unsupported, removed, or unit-mismatched
 *      evidence NEVER silently lowers quantities (`held`).
 *   5. Preserves effective price policy and unit rate completely independent
 *      of repricing dates.
 *   6. Prorating contracts (`enableProration = true`) produce exact dated
 *      mid-period segments + next-boundary standing quantity; boundary-only
 *      contracts (`enableProration = false`) update only the next canonical
 *      boundary with zero mid-period true-up adjustments.
 */
export function planMarketplaceQuantityApplicationPure(
  input: PlanMarketplaceQuantityApplicationInput,
): MarketplaceQuantityApplicationPlan {
  const prorationMode: MarketplaceQuantityProrationMode = input.enableProration
    ? 'prorated_mid_period'
    : 'boundary_only';
  const canonicalBoundary = input.periodEndDate;

  const base = {
    prorationMode,
    periodStartDate: input.periodStartDate,
    periodEndDate: input.periodEndDate,
    canonicalBoundary,
    baselineQuantity: input.baselineQuantity,
    preservedPricePolicy: input.preservedBoundaryPricePolicy,
    preservedUnitRateCents: input.preservedBoundaryUnitRateCents,
  };

  if (input.bindingStatus !== 'active') {
    return {
      ...base,
      decision: 'skipped_inactive',
      reason: `Binding "${input.bindingId}" has status "${input.bindingStatus}" and will not mutate contract quantities.`,
      standingQuantity: null,
      segments: [],
      nonZeroAdjustments: [],
      totalAdjustmentCents: 0,
      holdReasons: [],
      applicationFingerprint: null,
      multiSegmentCalculation: null,
    };
  }

  if (
    input.quantityAuthority === 'cost_only' ||
    input.quantityAuthority === 'contracted'
  ) {
    return {
      ...base,
      decision: 'noop_authority',
      reason: `Binding "${input.bindingId}" uses quantityAuthority "${input.quantityAuthority}", which never mutates contract quantities.`,
      standingQuantity: null,
      segments: [],
      nonZeroAdjustments: [],
      totalAdjustmentCents: 0,
      holdReasons: [],
      applicationFingerprint: null,
      multiSegmentCalculation: null,
    };
  }

  if (input.holdDecision.quantityMutationHeld) {
    const codes = input.holdDecision.holdReasons.map((r) => r.code).join(', ');
    return {
      ...base,
      decision: 'held',
      reason: `Quantity mutation is held for binding "${input.bindingId}" (${codes || 'quantityMutationHeld'}).`,
      standingQuantity: null,
      segments: [],
      nonZeroAdjustments: [],
      totalAdjustmentCents: 0,
      holdReasons: input.holdDecision.holdReasons,
      applicationFingerprint: null,
      multiSegmentCalculation: null,
    };
  }

  if (
    (input.authoritativeQuantityStatus !== 'available' &&
      input.authoritativeQuantityStatus !== 'explicit_zero') ||
    input.proposedQuantity === null
  ) {
    return {
      ...base,
      decision: 'held',
      reason: `Authoritative quantity evidence is unavailable (status="${input.authoritativeQuantityStatus}"); refusing to mutate or silently lower quantity.`,
      standingQuantity: null,
      segments: [],
      nonZeroAdjustments: [],
      totalAdjustmentCents: 0,
      holdReasons: input.holdDecision.holdReasons,
      applicationFingerprint: null,
      multiSegmentCalculation: null,
    };
  }

  const standingQuantity = parseWholeSeatQuantity(
    input.proposedQuantity,
    'proposedQuantity',
  );
  const currencyLabel = input.currencyCode?.trim() || 'contract-currency';

  const makeMissingPriceHold = (message: string): MarketplaceQuantityApplicationPlan => {
    const missingPriceReason: MarketplaceBillingHoldReason = {
      code: 'missing_price_evidence',
      message,
      affectsQuantityMutation: true,
      affectsDerivedCharge: false,
      evidenceRefs: [],
    };
    const holdReasons = input.holdDecision.holdReasons.some(
      (r) => r.code === 'missing_price_evidence' && r.message === message,
    )
      ? input.holdDecision.holdReasons
      : [...input.holdDecision.holdReasons, missingPriceReason];
    return {
      ...base,
      decision: 'held',
      reason: message,
      standingQuantity: null,
      segments: [],
      nonZeroAdjustments: [],
      totalAdjustmentCents: 0,
      holdReasons,
      applicationFingerprint: null,
      multiSegmentCalculation: null,
    };
  };

  if (prorationMode === 'prorated_mid_period') {
    if (
      input.currentPeriodUnitRateCents === null ||
      !Number.isFinite(input.currentPeriodUnitRateCents) ||
      input.currentPeriodUnitRateCents < 0
    ) {
      return makeMissingPriceHold(
        `No ${currencyLabel} effective unit price covers ${input.periodStartDate} for binding "${input.bindingId}". Add a currency catalog price or set an explicit unit price override before applying prorated quantity changes.`,
      );
    }

    const rawSegments =
      input.datedSegments && input.datedSegments.length > 0
        ? input.datedSegments
        : [
            {
              segmentStart: input.periodStartDate,
              segmentEnd: input.periodEndDate,
              quantity: standingQuantity,
            },
          ];

    const multiCalc = computeRecurringUnitMultiSegmentAdjustments({
      periodStart: input.periodStartDate,
      periodEnd: input.periodEndDate,
      baselineQuantity: input.baselineQuantity,
      unitRateCents: input.currentPeriodUnitRateCents,
      segments: rawSegments,
    });

    const resolvedStandingQuantity = multiCalc.standingQuantity;
    if (
      input.recurringUnitKind === 'product' &&
      input.preservedBoundaryPricePolicy === 'catalog' &&
      resolvedStandingQuantity > 0 &&
      input.nextBoundaryCatalogUnitRateCents === null
    ) {
      return makeMissingPriceHold(
        `No ${currencyLabel} catalog price covers boundary ${canonicalBoundary} for binding "${input.bindingId}". Add a currency catalog price or set an explicit unit price override before applying quantity changes.`,
      );
    }

    const requiresWrite =
      resolvedStandingQuantity !== input.currentBoundaryQuantity ||
      multiCalc.nonZeroAdjustments.length > 0 ||
      Boolean(input.hasExistingPendingAdjustmentsOnBoundaryRevision);

    const fingerprint = computeQuantityApplicationFingerprint({
      tenant: input.tenant,
      bindingId: input.bindingId,
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: input.configId,
      quantityAuthority: input.quantityAuthority,
      prorationMode,
      periodStartDate: input.periodStartDate,
      periodEndDate: input.periodEndDate,
      canonicalBoundary,
      baselineQuantity: input.baselineQuantity,
      standingQuantity: resolvedStandingQuantity,
      preservedPricePolicy: input.preservedBoundaryPricePolicy,
      preservedUnitRateCents: input.preservedBoundaryUnitRateCents,
      nonZeroAdjustments: multiCalc.nonZeroAdjustments,
    });

    if (!requiresWrite) {
      return {
        ...base,
        decision: 'noop_unchanged',
        reason: `Standing quantity (${resolvedStandingQuantity}) already matches boundary ${canonicalBoundary} with zero mid-period adjustments.`,
        standingQuantity: resolvedStandingQuantity,
        segments: multiCalc.segments,
        nonZeroAdjustments: [],
        totalAdjustmentCents: 0,
        holdReasons: [],
        applicationFingerprint: fingerprint,
        multiSegmentCalculation: multiCalc,
      };
    }

    return {
      ...base,
      decision: 'apply',
      reason:
        multiCalc.nonZeroAdjustments.length > 0
          ? `Apply standing quantity ${resolvedStandingQuantity} at ${canonicalBoundary} with ${multiCalc.nonZeroAdjustments.length} mid-period adjustment segment(s) totaling ${multiCalc.totalAdjustmentCents} minor units.`
          : `Apply standing quantity ${resolvedStandingQuantity} at ${canonicalBoundary} with zero mid-period adjustments.`,
      standingQuantity: resolvedStandingQuantity,
      segments: multiCalc.segments,
      nonZeroAdjustments: multiCalc.nonZeroAdjustments,
      totalAdjustmentCents: multiCalc.totalAdjustmentCents,
      holdReasons: [],
      applicationFingerprint: fingerprint,
      multiSegmentCalculation: multiCalc,
    };
  }

  // Boundary-only mode (`enable_proration = false`): update only standing quantity
  // at the next canonical boundary with zero mid-period true-up adjustments.
  if (
    input.recurringUnitKind === 'product' &&
    input.preservedBoundaryPricePolicy === 'catalog' &&
    standingQuantity > 0 &&
    input.nextBoundaryCatalogUnitRateCents === null
  ) {
    return makeMissingPriceHold(
      `No ${currencyLabel} catalog price covers boundary ${canonicalBoundary} for binding "${input.bindingId}". Add a currency catalog price or set an explicit unit price override before applying quantity changes.`,
    );
  }

  const requiresWrite =
    standingQuantity !== input.currentBoundaryQuantity ||
    Boolean(input.hasExistingPendingAdjustmentsOnBoundaryRevision);

  const fingerprint = computeQuantityApplicationFingerprint({
    tenant: input.tenant,
    bindingId: input.bindingId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    configId: input.configId,
    quantityAuthority: input.quantityAuthority,
    prorationMode,
    periodStartDate: input.periodStartDate,
    periodEndDate: input.periodEndDate,
    canonicalBoundary,
    baselineQuantity: input.baselineQuantity,
    standingQuantity,
    preservedPricePolicy: input.preservedBoundaryPricePolicy,
    preservedUnitRateCents: input.preservedBoundaryUnitRateCents,
    nonZeroAdjustments: [],
  });

  if (!requiresWrite) {
    return {
      ...base,
      decision: 'noop_unchanged',
      reason: `Boundary-only standing quantity (${standingQuantity}) already matches boundary ${canonicalBoundary}.`,
      standingQuantity,
      segments: [],
      nonZeroAdjustments: [],
      totalAdjustmentCents: 0,
      holdReasons: [],
      applicationFingerprint: fingerprint,
      multiSegmentCalculation: null,
    };
  }

  return {
    ...base,
    decision: 'apply',
    reason: `Apply boundary-only standing quantity ${standingQuantity} at ${canonicalBoundary} with zero mid-period adjustments.`,
    standingQuantity,
    segments: [],
    nonZeroAdjustments: [],
    totalAdjustmentCents: 0,
    holdReasons: [],
    applicationFingerprint: fingerprint,
    multiSegmentCalculation: null,
  };
}
