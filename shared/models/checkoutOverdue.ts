import { Temporal } from '@js-temporal/polyfill';

/**
 * The one definition of "overdue" for a checkout (plan 2026-11-09-asset-checkout-parity, F027).
 *
 * `expected_checkin_at` holds one of two kinds of deadline:
 *  - a calendar date. The check-out dialog, the holder-row edit and the REST API store a bare date (`2026-12-31`)
 *    as UTC midnight. The checkout is due for that whole calendar day in the tenant's timezone and becomes overdue at
 *    the next tenant-local midnight if it is still open.
 *  - a timed deadline (any other instant, e.g. a loaner's `loan_due_at` with a time). It becomes overdue at that
 *    instant.
 *
 * Read models use `isCheckoutOverdue`, SQL filters use `openCheckoutOverdueSql`, and the `asset.checkin_due` date source
 * uses `checkoutOverdueAt` / `checkoutDueDate`. Keep the TypeScript and SQL forms in step.
 */

export interface OverdueCheckoutFields {
  state?: string | null;
  checked_in_at?: string | Date | null;
  expected_checkin_at?: string | Date | null;
}

const toDate = (value: string | Date | null | undefined): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const isValidTimeZone = (timezone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
};

/** An IANA timezone that `Intl` and PostgreSQL both accept; anything else (or nothing) is UTC. */
export function normalizeCheckoutTimezone(timezone: string | null | undefined): string {
  const trimmed = typeof timezone === 'string' ? timezone.trim() : '';
  return trimmed && /^[A-Za-z0-9_+\-/]+$/.test(trimmed) && isValidTimeZone(trimmed) ? trimmed : 'UTC';
}

/** True when the stored expected check-in is a calendar date (exactly UTC midnight), not a timed deadline. */
export function isDateOnlyExpectedCheckin(value: string | Date | null | undefined): boolean {
  const date = toDate(value);
  return Boolean(
    date && date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0,
  );
}

/**
 * The calendar date (YYYY-MM-DD) a checkout is due: the stored date as entered for a date-only value (it is not
 * shifted into the tenant timezone, which would move it a day back west of UTC), the tenant-local date of a timed one.
 */
export function checkoutDueDate(value: string | Date | null | undefined, timezone: string = 'UTC'): string | null {
  const date = toDate(value);
  if (!date) return null;
  if (isDateOnlyExpectedCheckin(date)) return date.toISOString().slice(0, 10);
  return Temporal.Instant.fromEpochMilliseconds(date.getTime())
    .toZonedDateTimeISO(normalizeCheckoutTimezone(timezone))
    .toPlainDate()
    .toString();
}

/**
 * The instant from which an open checkout is overdue: the tenant-local midnight that ends the due date for a
 * date-only value, the deadline itself for a timed one. Null when there is no (parseable) expected check-in.
 */
export function checkoutOverdueAt(value: string | Date | null | undefined, timezone: string = 'UTC'): Date | null {
  const date = toDate(value);
  if (!date) return null;
  if (!isDateOnlyExpectedCheckin(date)) return date;
  const nextDay = Temporal.PlainDate.from(date.toISOString().slice(0, 10)).add({ days: 1 });
  return new Date(nextDay.toZonedDateTime({ timeZone: normalizeCheckoutTimezone(timezone) }).epochMilliseconds);
}

/**
 * Open, not checked in, and `now` is at or past `checkoutOverdueAt`. `timezone` is the tenant's; a date-only checkout
 * due today stays not overdue until the tenant's next midnight.
 */
export function isCheckoutOverdue(
  checkout: OverdueCheckoutFields,
  now: Date | number = new Date(),
  timezone: string = 'UTC',
): boolean {
  if (checkout.state !== 'open') return false;
  if (checkout.checked_in_at !== null && checkout.checked_in_at !== undefined) return false;
  const overdueAt = checkoutOverdueAt(checkout.expected_checkin_at, timezone);
  const nowMs = typeof now === 'number' ? now : now.getTime();
  return overdueAt !== null && nowMs >= overdueAt.getTime();
}

const assertAlias = (alias: string): void => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`Invalid checkouts alias: ${alias}`);
};

/**
 * SQL twin of `checkoutOverdueAt` for a `checkouts` table alias (a trusted identifier, never user input).
 * `timezoneSql` is a SQL expression for the IANA timezone; pass `checkoutTimezoneLiteral(tz)` for a resolved one.
 * A nonexistent local midnight (a DST gap) resolves forward in PostgreSQL, as it does in Temporal.
 */
export function checkoutOverdueAtSql(alias: string, timezoneSql: string = "'UTC'"): string {
  assertAlias(alias);
  const utc = `(${alias}.expected_checkin_at AT TIME ZONE 'UTC')`;
  return `(CASE WHEN ${utc}::time = TIME '00:00:00' THEN ((${utc}::date + 1)::timestamp AT TIME ZONE ${timezoneSql}) ELSE ${alias}.expected_checkin_at END)`;
}

/** A normalized timezone as a SQL string literal (safe: `normalizeCheckoutTimezone` only lets IANA names through). */
export function checkoutTimezoneLiteral(timezone: string | null | undefined): string {
  return `'${normalizeCheckoutTimezone(timezone)}'`;
}

/**
 * SQL twin of `isCheckoutOverdue` for a `checkouts` table alias. `timezone` is the tenant's resolved timezone;
 * `nowExpression` defaults to the database clock.
 */
export function openCheckoutOverdueSql(alias: string, timezone: string = 'UTC', nowExpression = 'now()'): string {
  assertAlias(alias);
  return `${alias}.state = 'open' AND ${alias}.checked_in_at IS NULL AND ${alias}.expected_checkin_at IS NOT NULL AND ${checkoutOverdueAtSql(alias, checkoutTimezoneLiteral(timezone))} <= ${nowExpression}`;
}
