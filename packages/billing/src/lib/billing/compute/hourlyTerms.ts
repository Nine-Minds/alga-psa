/**
 * The one precedence rule for an hourly line's minimum billable time and
 * round-up interval.
 *
 * Both terms live in two places: on the contract line (`contract_lines`, since
 * migration 20251104112815) and on each per-service hourly configuration row.
 * `resolveHourlyContractTerms` (computeTimeBasedCharges) bills the LINE value
 * when it is set — an explicit 0 included — otherwise the per-service value,
 * otherwise none at all. Every screen that shows the terms, the simulator and
 * the draft-resume read go through the helpers below so none of them can drift
 * from what the engine will actually bill. A hardcoded 15 is only ever a
 * default for a line being authored (DEFAULT_HOURLY_MINUTES), never a fallback
 * for a stored line.
 */

import { resolveHourlyServiceRate } from '@alga-psa/shared/billingClients/contractLineServiceConfigPolicy';

/** null/undefined mean "unset"; an explicit 0 is a real value ("none"). */
export const hourlyMinutesOrNull = (value: unknown): number | null => {
  if (value == null) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
};

/**
 * What a minutes field yields: whole, non-negative minutes. Both terms are
 * integer columns, so a typed fraction is truncated as it is typed (the field
 * shows what will be saved) rather than failing the insert; a cleared or
 * unparseable field is an explicit 0 ("none").
 */
export const wholeMinutes = (value: unknown): number => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
};

/**
 * Minutes one line+service pair states, or null when neither side states a
 * term. Callers that must distinguish "nothing stored" from "explicitly none"
 * — resuming a draft into the wizard, where an unset field takes the authoring
 * default rather than switching the line to raw minutes — use this.
 */
export const resolveHourlyMinutesOrNull = (lineValue: unknown, serviceValue: unknown): number | null =>
  hourlyMinutesOrNull(lineValue) ?? hourlyMinutesOrNull(serviceValue);

/** Minutes one line+service pair bills under: line value, else service value, else none. */
export const resolveHourlyMinutes = (lineValue: unknown, serviceValue: unknown): number =>
  resolveHourlyMinutesOrNull(lineValue, serviceValue) ?? 0;

/**
 * What to display for a whole line, whose services may each carry their own
 * copy: the resolved minutes when every service resolves the same way (the
 * usual case, and always so when the line carries a value), or null when they
 * disagree and no single number is honest ("varies by service").
 *
 * Pass only the copies of members that actually have an Hourly configuration.
 * An hourly line can also carry a standalone Bucket member (a time pool),
 * whose configuration states nothing about these terms; included, it would
 * resolve to 0 and make an unvarying line read as "varies by service".
 */
export const resolveLineHourlyMinutes = (
  lineValue: unknown,
  serviceValues: readonly unknown[],
): number | null => {
  const lineMinutes = hourlyMinutesOrNull(lineValue);
  if (lineMinutes !== null) return lineMinutes;
  if (serviceValues.length === 0) return 0;
  const resolved = new Set(serviceValues.map((value) => resolveHourlyMinutes(null, value)));
  return resolved.size === 1 ? [...resolved][0] : null;
};

/**
 * The contract's own hourly rate, else its configured custom rate. An unset
 * rate or a zero custom rate leaves pricing to the catalog. A zero hourly rate
 * is a real rate: loaders pass stored rates through `readStoredHourlyRate`, so
 * a 0 reaches here only when it was entered on purpose. Lives here, not in
 * computeTimeBasedCharges, because the simulator's client bundle uses it.
 */
export function resolveConfiguredHourlyRate(
  config?: { hourly_rate?: number | null; custom_rate?: number | null },
): number | undefined {
  return resolveHourlyServiceRate(config?.hourly_rate, config?.custom_rate);
}
