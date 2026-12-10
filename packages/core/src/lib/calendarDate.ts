import { toPlainDate } from './dateTimeUtils';

/**
 * Format a date-only value (PostgreSQL DATE, `YYYY-MM-DD`, or a Date that
 * represents one) as a long calendar date in the given locale, preserving the
 * calendar day. No timezone conversion is applied on purpose: these fields have
 * no time of day, and converting would shift the day.
 */
export function formatLocalizedCalendarDate(
  value: Date | Parameters<typeof toPlainDate>[0],
  locale: string,
): string {
  // Calendar values reach callers as Date objects from more than one query
  // adapter: some encode midnight in the process timezone, while the current
  // pg/Knex path can encode midnight UTC. Preserve the calendar fields that
  // identify each representation before formatting in UTC.
  let calendarDate: string;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Cannot format an invalid calendar date');
    }
    const isUtcMidnight = value.getUTCHours() === 0
      && value.getUTCMinutes() === 0
      && value.getUTCSeconds() === 0
      && value.getUTCMilliseconds() === 0;
    const year = isUtcMidnight ? value.getUTCFullYear() : value.getFullYear();
    const month = (isUtcMidnight ? value.getUTCMonth() : value.getMonth()) + 1;
    const day = isUtcMidnight ? value.getUTCDate() : value.getDate();
    calendarDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  } else {
    calendarDate = toPlainDate(value).toString();
  }
  const [year, month, day] = calendarDate.split('-').map(Number);
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/**
 * The strict form of the same idea, moved down from `@alga-psa/tickets`:
 * `YYYY-MM-DD` in, a caller-chosen style out. Ticket title templates and the
 * shared form vocabulary both format floating dates this way, and a form
 * package must not reach up into a feature package to do it. Unlike
 * {@link formatLocalizedCalendarDate} it takes no Date and no other shape: a
 * value that is not a calendar date is a programming error, not a fallback.
 *
 * Reached as `@alga-psa/core/calendarDate`; the package index keeps exporting
 * `formatCalendarDate` from `lib/dateTimeUtils`, which is a different contract
 * (pattern strings, nullable input).
 */

/** A BCP-47 locale that this runtime supports, else `en`. */
export function resolveLocale(locale: string | null | undefined): string {
  if (!locale) return 'en';
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([locale])[0] ?? 'en';
  } catch {
    return 'en';
  }
}

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True when `value` has the `YYYY-MM-DD` shape {@link formatCalendarDate} accepts. */
export function isCalendarDate(value: string): boolean {
  return CALENDAR_DATE_PATTERN.test(value);
}

/**
 * Formats a calendar date (`YYYY-MM-DD`, no time, no zone) as floating UTC midnight, so the server's time
 * zone never shifts the day. An invalid locale falls back to `en`; a value that is not `YYYY-MM-DD` throws.
 */
export function formatCalendarDate(ymd: string, locale: string | null | undefined, style: Intl.DateTimeFormatOptions): string {
  const match = CALENDAR_DATE_PATTERN.exec(ymd);
  if (!match) throw new Error(`Invalid date "${ymd}" (expected YYYY-MM-DD)`);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return new Intl.DateTimeFormat(resolveLocale(locale), { ...style, timeZone: 'UTC' }).format(date);
}
