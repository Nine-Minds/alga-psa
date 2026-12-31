/**
 * Shared arithmetic for mid-period recurring-unit quantity true-ups (both
 * single-change manual opt-ins and multi-segment dated changes targeting the
 * same next canonical boundary).
 *
 * A recurring product or explicitly unit-priced Fixed service normally changes
 * only at a canonical service-period boundary. An operator (or an authorized
 * marketplace binding on a prorating contract) may opt in to *quantity-only*
 * changes effective inside an eligible unbilled period: the new standing
 * quantity begins at the next canonical boundary, and prorated charges
 * (increases) or credits (decreases) cover each dated interval inside the
 * affected period relative to the period's baseline standing quantity.
 *
 * Every amount reuses the single shared coverage primitive
 * (`prorateRecurringCoverageByDays`), so true-ups cannot drift from the
 * recurring compute path:
 *
 *   amount = sign(delta) × ceil(ceil(|delta| × unitRateCents) × covered/full)
 *
 * All date arithmetic lives in `coverageProration.ts`; this module re-exports
 * it for existing callers.
 */

import {
  daysBetweenOnly,
  isValidDateOnly,
  prorateRecurringCoverageByDays,
} from './coverageProration';

export {
  addDaysOnly,
  daysBetweenOnly,
  inclusiveEndToExclusiveEnd,
  isValidDateOnly,
  prorateRecurringCoverageByRatio,
} from './coverageProration';

export interface RecurringUnitMidPeriodCalculationInput {
  /** newQuantity − oldQuantity in force for the affected period. Signed. */
  quantityDelta: number;
  /** Effective unit rate (minor units) for the affected period. Non-negative. */
  unitRateCents: number;
  /** Days covered by the change interval. */
  coveredDays: number;
  /** Full length of the affected canonical period in days. */
  fullPeriodDays: number;
}

export interface RecurringUnitMidPeriodCalculation
  extends RecurringUnitMidPeriodCalculationInput {
  /** Signed minor-unit amount: positive is a charge, negative is a credit. */
  amountCents: number;
}

/**
 * The signed, rounded true-up amount for a partial period or segment. Increases
 * are positive charges; decreases are negative credits. A zero delta (returning
 * to the previous quantity, or an explicit no-op) resolves to zero, so no
 * adjustment line is emitted.
 */
export function computeRecurringUnitMidPeriodAdjustment(
  input: RecurringUnitMidPeriodCalculationInput,
): RecurringUnitMidPeriodCalculation {
  const { quantityDelta, unitRateCents, coveredDays, fullPeriodDays } = input;
  if (!Number.isFinite(quantityDelta)) throw new Error('quantityDelta must be finite');
  if (!Number.isFinite(unitRateCents) || unitRateCents < 0) {
    throw new Error('unitRateCents must be a non-negative finite number');
  }
  if (quantityDelta === 0 || unitRateCents === 0) {
    // Still validate the day inputs so a bad request is rejected, not zeroed.
    prorateRecurringCoverageByDays(0, coveredDays, fullPeriodDays);
    return { ...input, amountCents: 0 };
  }
  const amountCents = prorateRecurringCoverageByDays(
    quantityDelta * unitRateCents,
    coveredDays,
    fullPeriodDays,
  );
  return { ...input, amountCents };
}

/** Human-readable reason persisted on the source-linked adjustment line. */
export function formatRecurringUnitMidPeriodReason(params: {
  previousQuantity: number;
  newQuantity: number;
  coveredDays: number;
  fullPeriodDays: number;
  periodStart: string;
  periodEndExclusive: string;
  segmentStart?: string;
  segmentEndExclusive?: string;
}): string {
  const direction = params.newQuantity >= params.previousQuantity ? 'increase' : 'decrease';
  const hasExplicitSegment =
    params.segmentStart &&
    params.segmentEndExclusive &&
    (params.segmentStart !== params.periodStart ||
      params.segmentEndExclusive !== params.periodEndExclusive);
  const windowLabel = hasExplicitSegment
    ? `${params.segmentStart} to ${params.segmentEndExclusive} of ${params.periodStart} to ${params.periodEndExclusive}`
    : `${params.periodStart} to ${params.periodEndExclusive}`;
  return (
    `Mid-period quantity ${direction} from ${params.previousQuantity} to ${params.newQuantity}: ` +
    `${Math.abs(params.newQuantity - params.previousQuantity)} units × ` +
    `${params.coveredDays}/${params.fullPeriodDays} days of ${windowLabel}.`
  );
}

// ── Multi-Change / Dated-Segment Mid-Period Calculation ────────────────────────

export interface RecurringUnitMidPeriodChangePoint {
  /** Calendar date `YYYY-MM-DD` inside `[periodStart, periodEnd)`. */
  effectiveDate: string;
  /** Whole-number standing quantity effective from `effectiveDate`. */
  quantity: number;
}

export interface RecurringUnitMidPeriodSegmentSpec {
  /** Inclusive calendar start date `YYYY-MM-DD`. */
  segmentStart: string;
  /** Exclusive calendar end date `YYYY-MM-DD`. */
  segmentEnd: string;
  /** Whole-number quantity in force across `[segmentStart, segmentEnd)`. */
  quantity: number;
}

export interface RecurringUnitDatedSegmentCalculation {
  /** Deterministic segment identifier within a revision (`${segmentStart}..${segmentEnd}`). */
  segmentKey: string;
  segmentStart: string;
  segmentEnd: string;
  baselineQuantity: number;
  quantity: number;
  quantityDelta: number;
  unitRateCents: number;
  coveredDays: number;
  fullPeriodDays: number;
  amountCents: number;
  reason: string;
}

export interface RecurringUnitMultiSegmentCalculation {
  periodStart: string;
  periodEnd: string;
  fullPeriodDays: number;
  baselineQuantity: number;
  standingQuantity: number;
  unitRateCents: number;
  /** Contiguous partition of `[periodStart, periodEnd)` conserving `fullPeriodDays`. */
  segments: RecurringUnitDatedSegmentCalculation[];
  /** Subset of `segments` with non-zero delta and non-zero rounded amount. */
  nonZeroAdjustments: RecurringUnitDatedSegmentCalculation[];
  /** Signed sum of `nonZeroAdjustments[i].amountCents`. */
  totalAdjustmentCents: number;
}

function assertNonNegativeInteger(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative integer (got ${String(value)})`);
  }
  return value;
}

function assertValidPeriodBounds(periodStart: string, periodEnd: string): number {
  if (!isValidDateOnly(periodStart) || !isValidDateOnly(periodEnd)) {
    throw new Error('periodStart and periodEnd must be valid YYYY-MM-DD calendar dates');
  }
  const fullPeriodDays = daysBetweenOnly(periodStart, periodEnd);
  if (fullPeriodDays <= 0) {
    throw new Error('periodEnd must be strictly after periodStart');
  }
  return fullPeriodDays;
}

/**
 * Coalesce adjacent contiguous segments that carry the exact same quantity.
 * Guarantees a canonical minimal partition with identical daily coverage.
 */
function mergeAdjacentEqualSegments(
  segments: readonly RecurringUnitMidPeriodSegmentSpec[],
): RecurringUnitMidPeriodSegmentSpec[] {
  const merged: RecurringUnitMidPeriodSegmentSpec[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.segmentEnd === seg.segmentStart && prev.quantity === seg.quantity) {
      merged[merged.length - 1] = {
        segmentStart: prev.segmentStart,
        segmentEnd: seg.segmentEnd,
        quantity: prev.quantity,
      };
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

/**
 * Convert dated in-period quantity change points into a canonical contiguous
 * partition of `[periodStart, periodEnd)`.
 *
 * - Multiple changes on the same calendar date coalesce so the last change on
 *   that date governs from that date onward (zero-day intervals never emitted).
 * - Adjacent intervals with identical quantities merge automatically.
 * - Day counts across all returned segments always sum to `daysBetweenOnly(periodStart, periodEnd)`.
 */
export function buildDatedQuantitySegments(params: {
  periodStart: string;
  periodEnd: string;
  baselineQuantity: number;
  changes: readonly RecurringUnitMidPeriodChangePoint[];
}): RecurringUnitMidPeriodSegmentSpec[] {
  assertValidPeriodBounds(params.periodStart, params.periodEnd);
  const baselineQuantity = assertNonNegativeInteger(params.baselineQuantity, 'baselineQuantity');

  // Coalesce same-day changes while preserving input order for ties (last write on a day wins).
  const quantityByDate = new Map<string, number>();
  for (const change of params.changes) {
    if (!isValidDateOnly(change.effectiveDate)) {
      throw new Error(`Invalid mid-period change date "${String(change.effectiveDate)}"`);
    }
    if (change.effectiveDate < params.periodStart || change.effectiveDate >= params.periodEnd) {
      throw new Error(
        `Mid-period change date ${change.effectiveDate} is outside [${params.periodStart}, ${params.periodEnd})`,
      );
    }
    quantityByDate.set(
      change.effectiveDate,
      assertNonNegativeInteger(change.quantity, 'change.quantity'),
    );
  }

  const sortedDates = Array.from(quantityByDate.keys()).sort();
  const rawSegments: RecurringUnitMidPeriodSegmentSpec[] = [];

  let cursor = params.periodStart;
  let currentQty = quantityByDate.has(params.periodStart)
    ? quantityByDate.get(params.periodStart)!
    : baselineQuantity;

  for (const date of sortedDates) {
    if (date === params.periodStart) continue;
    rawSegments.push({
      segmentStart: cursor,
      segmentEnd: date,
      quantity: currentQty,
    });
    cursor = date;
    currentQty = quantityByDate.get(date)!;
  }

  rawSegments.push({
    segmentStart: cursor,
    segmentEnd: params.periodEnd,
    quantity: currentQty,
  });

  return mergeAdjacentEqualSegments(rawSegments);
}

/**
 * Validate and normalize an explicit contiguous segment array covering
 * `[periodStart, periodEnd)` without gaps or overlaps.
 */
function normalizeExplicitSegments(
  periodStart: string,
  periodEnd: string,
  segments: readonly RecurringUnitMidPeriodSegmentSpec[],
): RecurringUnitMidPeriodSegmentSpec[] {
  if (segments.length === 0) {
    throw new Error('At least one segment is required to cover the service period');
  }
  const sorted = [...segments].sort((a, b) =>
    a.segmentStart === b.segmentStart
      ? a.segmentEnd.localeCompare(b.segmentEnd)
      : a.segmentStart.localeCompare(b.segmentStart),
  );
  let cursor = periodStart;
  for (const seg of sorted) {
    if (!isValidDateOnly(seg.segmentStart) || !isValidDateOnly(seg.segmentEnd)) {
      throw new Error('Segment dates must be valid YYYY-MM-DD calendar dates');
    }
    assertNonNegativeInteger(seg.quantity, 'segment.quantity');
    if (seg.segmentStart >= seg.segmentEnd) {
      throw new Error(`Segment [${seg.segmentStart}, ${seg.segmentEnd}) must have positive length`);
    }
    if (seg.segmentStart !== cursor) {
      throw new Error(
        `Segments must contiguously partition [${periodStart}, ${periodEnd}) without gaps or overlaps (expected start ${cursor}, got ${seg.segmentStart})`,
      );
    }
    cursor = seg.segmentEnd;
  }
  if (cursor !== periodEnd) {
    throw new Error(
      `Segments must cover the full period up to ${periodEnd} (ended at ${cursor})`,
    );
  }
  return mergeAdjacentEqualSegments(sorted);
}

/**
 * Compute exact multi-segment mid-period true-ups for one service period
 * `[periodStart, periodEnd)`.
 *
 * Each dated segment where `segment.quantity !== baselineQuantity` is prorated
 * independently via `computeRecurringUnitMidPeriodAdjustment` (and therefore
 * `prorateRecurringCoverageByDays`) for its exact `coveredDays / fullPeriodDays`.
 *
 * Supports:
 *   - two or more distinct change dates in one period without collapsing;
 *   - increases (positive charges) and decreases (negative credits);
 *   - increase-then-decrease / net-zero return to baseline at period end (the
 *     temporary elevated interval still bills its exact covered days while
 *     `standingQuantity` returns to baseline);
 *   - same-day coalescing and adjacent equal-quantity merging.
 */
export function computeRecurringUnitMultiSegmentAdjustments(params: {
  periodStart: string;
  periodEnd: string;
  baselineQuantity: number;
  unitRateCents: number;
  changes?: readonly RecurringUnitMidPeriodChangePoint[];
  segments?: readonly RecurringUnitMidPeriodSegmentSpec[];
}): RecurringUnitMultiSegmentCalculation {
  const fullPeriodDays = assertValidPeriodBounds(params.periodStart, params.periodEnd);
  const baselineQuantity = assertNonNegativeInteger(params.baselineQuantity, 'baselineQuantity');
  if (!Number.isFinite(params.unitRateCents) || params.unitRateCents < 0) {
    throw new Error('unitRateCents must be a non-negative finite number');
  }
  const unitRateCents = Math.round(params.unitRateCents);

  const normalizedSegments = params.segments
    ? normalizeExplicitSegments(params.periodStart, params.periodEnd, params.segments)
    : buildDatedQuantitySegments({
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
        baselineQuantity,
        changes: params.changes ?? [],
      });

  const segments: RecurringUnitDatedSegmentCalculation[] = normalizedSegments.map((seg) => {
    const coveredDays = daysBetweenOnly(seg.segmentStart, seg.segmentEnd);
    const quantityDelta = seg.quantity - baselineQuantity;
    const calc = computeRecurringUnitMidPeriodAdjustment({
      quantityDelta,
      unitRateCents,
      coveredDays,
      fullPeriodDays,
    });
    return {
      segmentKey: `${seg.segmentStart}..${seg.segmentEnd}`,
      segmentStart: seg.segmentStart,
      segmentEnd: seg.segmentEnd,
      baselineQuantity,
      quantity: seg.quantity,
      quantityDelta,
      unitRateCents,
      coveredDays,
      fullPeriodDays,
      amountCents: calc.amountCents,
      reason: formatRecurringUnitMidPeriodReason({
        previousQuantity: baselineQuantity,
        newQuantity: seg.quantity,
        coveredDays,
        fullPeriodDays,
        periodStart: params.periodStart,
        periodEndExclusive: params.periodEnd,
        segmentStart: seg.segmentStart,
        segmentEndExclusive: seg.segmentEnd,
      }),
    };
  });

  const nonZeroAdjustments = segments.filter(
    (seg) => seg.quantityDelta !== 0 && seg.amountCents !== 0,
  );
  const standingQuantity =
    segments.length > 0 ? segments[segments.length - 1].quantity : baselineQuantity;
  const totalAdjustmentCents = nonZeroAdjustments.reduce(
    (sum, seg) => sum + seg.amountCents,
    0,
  );

  return {
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    fullPeriodDays,
    baselineQuantity,
    standingQuantity,
    unitRateCents,
    segments,
    nonZeroAdjustments,
    totalAdjustmentCents,
  };
}
