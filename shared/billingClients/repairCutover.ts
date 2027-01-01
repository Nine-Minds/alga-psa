/**
 * The start date of the contract line service repair.
 *
 * The repair inserts missing `contract_line_service_configuration` rows. Each
 * inserted row records the day the repair ran (`repair_effective_from`). The
 * repair takes effect from each contract's first billing period that starts on
 * or after that day. A billing period that starts earlier keeps its old
 * charges, whether it is invoiced or still open: for it the repaired row counts
 * as absent, which is exactly how billing treated the member before repair.
 *
 * Billing, the simulator and the screens all decide through the functions in
 * this file. Do not compare these dates anywhere else.
 */

export interface RepairAnchored {
  repair_effective_from?: string | Date | null;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** A calendar day (`YYYY-MM-DD`) from a date column value, an ISO string or a Date. */
export function repairDay(value: string | Date | null | undefined): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    // node-postgres reads a DATE column as local midnight. Loaders should select
    // the column as text; this keeps a Date input on the day that was stored.
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const match = DAY.exec(value);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

/**
 * Is the repaired behaviour in effect for the billing period starting on
 * `periodStart`? A row with no marker was authored, not repaired: always.
 */
export function isRepairInEffect(
  anchor: string | Date | null | undefined,
  periodStart: string | Date,
): boolean {
  const from = repairDay(anchor);
  if (from === null) return true;
  const start = repairDay(periodStart);
  if (start === null) throw new Error(`Invalid billing period start: ${String(periodStart)}`);
  return start >= from;
}

/** The rows that count for the period. A repaired row not yet in effect counts as absent. */
export function inEffectForPeriod<T extends RepairAnchored>(rows: readonly T[], periodStart: string | Date): T[] {
  return rows.filter((row) => isRepairInEffect(row.repair_effective_from, periodStart));
}

/** The first day a repaired row can bill, for display. Null for an authored row. */
export function repairBillsFrom(anchor: string | Date | null | undefined): string | null {
  return repairDay(anchor);
}

/**
 * A line kept in views by the day each repair starts (ascending `before`).
 * Used when the line cannot be filtered row by row, such as the simulator's
 * snapshot. The view for a period is the first whose repair is not yet in
 * effect; with none, the line as it is today.
 */
export interface RepairPeriodView<V> {
  /** The repair start this view predates. */
  before: string;
  view: V;
}

export function selectRepairView<V>(
  views: readonly RepairPeriodView<V>[] | undefined,
  current: V,
  periodStart: string | Date,
): V {
  const earlier = views?.find((entry) => !isRepairInEffect(entry.before, periodStart));
  return earlier ? earlier.view : current;
}

/** Every distinct repair start day among the rows, ascending. */
export function repairBoundaries(rows: readonly RepairAnchored[]): string[] {
  const days = new Set<string>();
  for (const row of rows) {
    const day = repairDay(row.repair_effective_from);
    if (day !== null) days.add(day);
  }
  return [...days].sort();
}

/** The last day before `boundary` (a repair start day). */
export function repairDayBefore(boundary: string): string {
  const [year, month, day] = boundary.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

/** The rows billed in the last period that ends before `boundary` (a repair start day). */
export function inEffectBefore<T extends RepairAnchored>(rows: readonly T[], boundary: string): T[] {
  return inEffectForPeriod(rows, repairDayBefore(boundary));
}

/**
 * The day a charge's billing period starts, for the cutover: the service
 * period the charge covers (what the charge is priced and timed by), or the
 * billing window when the caller has no service period.
 */
export function repairPeriodStart(
  servicePeriodStart: string | Date | null | undefined,
  billingWindowStart: string | Date,
): string {
  const day = repairDay(servicePeriodStart ?? billingWindowStart);
  if (day === null) throw new Error(`Invalid billing period start: ${String(servicePeriodStart ?? billingWindowStart)}`);
  return day;
}

/**
 * The start of the first billing period the repair applies to: the earliest
 * known period starting on or after the repair day. Work dated before it
 * belongs to an earlier period that kept its old charges, so no later
 * invoice may carry it forward.
 */
export function repairFirstPeriodStart(
  anchor: string | Date,
  knownPeriodStarts: ReadonlyArray<string | Date>,
  currentPeriodStart: string | Date,
): string {
  const current = repairPeriodStart(currentPeriodStart, currentPeriodStart);
  const candidates = [current, ...knownPeriodStarts.map((start) => repairPeriodStart(start, start))]
    .filter((start) => isRepairInEffect(anchor, start));
  return candidates.sort()[0] ?? current;
}

/**
 * Is a Fixed line without billable services solely because its repaired
 * configuration has not started? Pass every non-product configuration row of
 * the line, repaired or not, and the period's start. The answer is the first
 * day a repaired row bills (`YYYY-MM-DD`) when no row is in effect for the
 * period and at least one repaired row starts later; otherwise null. A row
 * without a marker (authored, or one staff edited so the marker is cleared)
 * is always in effect, so a line that has one never defers and bills or
 * refuses on its own merits. A line with no rows at all is a genuine missing
 * settings case and is never deferred.
 *
 * The billing engine and the simulator both decide through this function. The
 * Fixed compute then skips the fee instead of refusing the period.
 */
export function fixedLineRepairDeferral(
  rows: readonly RepairAnchored[],
  periodStart: string | Date,
): string | null {
  if (rows.length === 0 || inEffectForPeriod(rows, periodStart).length > 0) return null;
  const days = rows.map((row) => repairDay(row.repair_effective_from)).filter((day): day is string => day !== null);
  return days.length === 0 ? null : days.sort()[0];
}
