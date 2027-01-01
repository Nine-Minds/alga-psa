/**
 * Relative windows for scheduled reports.
 *
 * A schedule stores a token, never two dates: "previous month" has to mean the
 * month before the run, every run, for years. The token is resolved against the
 * tenant's own calendar day (the caller passes `today` as the YYYY-MM-DD the
 * tenant timezone is on) and produces the same {@link ReportDateRange} the hub's
 * custom picker produces, so the report actions take it unchanged.
 *
 * Kept free of server-only imports for the same reason reportRange.ts is: the
 * day math is unit tested without loading a 'use server' module, and the
 * schedule dialog can preview the window it is about to save.
 */
import type { ReportDateRange } from './reportRange';

/** The relative windows a schedule may ask for. */
export const RELATIVE_RANGE_TOKENS = [
  'last7Days',
  'last30Days',
  'last90Days',
  'previousWeek',
  'previousMonth',
  'monthToDate',
] as const;

export type RelativeRangeToken = (typeof RELATIVE_RANGE_TOKENS)[number];

export function isRelativeRangeToken(value: unknown): value is RelativeRangeToken {
  return typeof value === 'string' && (RELATIVE_RANGE_TOKENS as readonly string[]).includes(value);
}

/** Label key + English default per token, for the dialog and the email subject line. */
export const RELATIVE_RANGE_LABELS: Record<RelativeRangeToken, { key: string; defaultValue: string }> = {
  last7Days: { key: 'scheduledReports.range.last7Days', defaultValue: 'Last 7 days' },
  last30Days: { key: 'scheduledReports.range.last30Days', defaultValue: 'Last 30 days' },
  last90Days: { key: 'scheduledReports.range.last90Days', defaultValue: 'Last 90 days' },
  previousWeek: { key: 'scheduledReports.range.previousWeek', defaultValue: 'Previous week' },
  previousMonth: { key: 'scheduledReports.range.previousMonth', defaultValue: 'Previous month' },
  monthToDate: { key: 'scheduledReports.range.monthToDate', defaultValue: 'Month to date' },
};

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function utcMs(day: string): number {
  if (!DATE_RE.test(day)) throw new Error(`Expected a YYYY-MM-DD calendar day, got "${day}"`);
  const parsed = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed)) throw new Error(`Not a valid calendar day: "${day}"`);
  return parsed;
}

function toDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function shiftDays(day: string, days: number): string {
  return toDay(utcMs(day) + days * DAY_MS);
}

/** ISO weekday of a calendar day: 1 = Monday … 7 = Sunday. */
function isoWeekday(day: string): number {
  const dow = new Date(utcMs(day)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

/** First day of the calendar month `day` falls in. */
function firstOfMonth(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

/**
 * The window `token` means on the calendar day `today`.
 *
 * Every rolling window ends on the last COMPLETE day (yesterday): a report
 * mailed at 07:00 that claimed to cover "today" would cover seven hours of it,
 * and the number would change if the send were retried. `monthToDate` is the
 * deliberate exception — it says so in its name.
 *
 * Weeks are ISO weeks (Monday–Sunday), the same week start the recurrence
 * engine uses.
 */
export function resolveRelativeRange(token: RelativeRangeToken, today: string): ReportDateRange {
  const yesterday = shiftDays(today, -1);
  switch (token) {
    case 'last7Days':
      return { from: shiftDays(today, -7), to: yesterday };
    case 'last30Days':
      return { from: shiftDays(today, -30), to: yesterday };
    case 'last90Days':
      return { from: shiftDays(today, -90), to: yesterday };
    case 'previousWeek': {
      const thisMonday = shiftDays(today, -(isoWeekday(today) - 1));
      const lastMonday = shiftDays(thisMonday, -7);
      return { from: lastMonday, to: shiftDays(lastMonday, 6) };
    }
    case 'previousMonth': {
      // The day before this month's first day is always in the previous month,
      // whatever `today` is — Jan 31 included, where naive month arithmetic
      // lands back in March.
      const lastDayOfPrevious = shiftDays(firstOfMonth(today), -1);
      return { from: firstOfMonth(lastDayOfPrevious), to: lastDayOfPrevious };
    }
    case 'monthToDate':
      return { from: firstOfMonth(today), to: today };
  }
}

/** The calendar month (YYYY-MM) a window starts in, for reports that take a month. */
export function monthOfRelativeRange(token: RelativeRangeToken, today: string): string {
  return resolveRelativeRange(token, today).from.slice(0, 7);
}
