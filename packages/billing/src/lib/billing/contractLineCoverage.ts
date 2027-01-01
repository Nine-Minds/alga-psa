import { assignmentEndExclusive } from '@alga-psa/shared/billingClients/assignmentEndBoundary';
import { addDaysToDateOnly, toDateOnly } from './dateOnly';

/**
 * Client-safe (no database imports): the per-line coverage window shared by
 * billing, the simulator projection and the simulator's client-side rate
 * display.
 */

/** Normalizes a date-ish value (Date, ISO timestamp, date-only) to a valid `YYYY-MM-DD`. */
export const normalizeContractLineDate = toDateOnly;

export interface ContractLineBillingWindow {
  /**
   * Cadence anchor. Always the contract assignment start, never the authored
   * line start, so the engine and the service-period materializer derive the
   * same period boundaries.
   */
  anchorStart: string | null;
  /** Effective coverage start: the later of the assignment and line starts. */
  coverageStart: string | null;
  /** Inclusive last billed day (`coverageEndExclusive - 1`), for charge rows. */
  inclusiveEnd: string | null;
  /** Half-open exclusive end used for activity/settlement windows. */
  coverageEndExclusive: string | null;
}

/**
 * Resolves the billing window for one contract line.
 *
 * Assignment end dates include their last day; authored line ends are exclusive.
 * Convert the assignment to `[start, end + 1 day)` before intersecting, matching the recurring service-period
 * materializer (`clipRecurringCandidatesToObligationBounds`), so the derived
 * engine path and the persisted path agree at the boundary. A null line bound
 * inherits the assignment bound. `inclusiveEnd` is the last billed day for
 * display/charge rows (`coverageEndExclusive - 1`).
 */
export function resolveContractLineBillingWindow(
  assignment: { start_date?: unknown; end_date?: unknown },
  line: { start_date?: unknown; end_date?: unknown },
): ContractLineBillingWindow {
  const assignmentStart = normalizeContractLineDate(assignment.start_date);
  const assignmentEnd = assignmentEndExclusive(normalizeContractLineDate(assignment.end_date));
  const lineStart = normalizeContractLineDate(line.start_date);
  const lineEnd = normalizeContractLineDate(line.end_date);

  const coverageStart = lineStart && assignmentStart
    ? (lineStart > assignmentStart ? lineStart : assignmentStart)
    : (lineStart ?? assignmentStart);

  const coverageEndExclusive = assignmentEnd && lineEnd
    ? (lineEnd < assignmentEnd ? lineEnd : assignmentEnd)
    : (lineEnd ?? assignmentEnd);

  return {
    anchorStart: assignmentStart,
    coverageStart,
    inclusiveEnd: coverageEndExclusive
      ? addDaysToDateOnly(coverageEndExclusive, -1)
      : null,
    coverageEndExclusive,
  };
}

