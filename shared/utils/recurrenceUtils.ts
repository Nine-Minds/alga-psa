import type { IScheduleEntry, IHoliday, IRecurrencePattern, ScheduleOccurrenceException } from '@alga-psa/types';
import * as rrulePkg from 'rrule';
import type { Frequency, Weekday } from 'rrule';
import { toCalendarDateString } from '@alga-psa/core';

type RRuleConstructor = typeof import('rrule').RRule;

const rruleExports = rrulePkg as unknown as {
  RRule?: RRuleConstructor;
  default?: { RRule?: RRuleConstructor };
};

function resolveRRule(): RRuleConstructor {
  const resolved = rruleExports.RRule ?? rruleExports.default?.RRule;
  if (!resolved) {
    throw new Error('Unable to resolve RRule export from rrule package');
  }
  return resolved;
}

const RRule = resolveRRule();

/**
 * Helper to format a date as YYYY-MM-DD string.
 */
function formatDateString(date: Date, utc = false): string {
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const month = String((utc ? date.getUTCMonth() : date.getMonth()) + 1).padStart(2, '0');
  const day = String(utc ? date.getUTCDate() : date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Check if a date falls on a holiday.
 * Handles both one-time and recurring (annual) holidays.
 */
type HolidayDateInput = Omit<IHoliday, 'holiday_date'> & { holiday_date: string | Date };

export function isHolidayDate(date: Date, holidays: HolidayDateInput[], utc = false): boolean {
  return !!holidays?.length && isHolidayCalendarDay(formatDateString(date, utc), holidays);
}

function isHolidayCalendarDay(dateStr: string, holidays: HolidayDateInput[]): boolean {
  return holidays.some(holiday => {
    let holidayDate: string | null;
    // LEVERAGE: pattern holiday-date-normalize — keep defensive DB DATE conversion at this matcher.
    try {
      holidayDate = toCalendarDateString(holiday.holiday_date);
    } catch {
      holidayDate = null;
    }
    if (!holidayDate) return false;
    if (holiday.is_recurring) {
      // For recurring holidays, compare only month and day (MM-DD)
      const holidayMonthDay = holidayDate.slice(5);
      const dateMonthDay = dateStr.slice(5);
      return holidayMonthDay === dateMonthDay;
    }
    return holidayDate === dateStr;
  });
}

/** Pattern day numbering: Monday = 0 … Sunday = 6 (matches the schedule UI). */
const WEEKDAY_KEYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;

/**
 * byweekday for a pattern, carrying the nth-weekday ordinal when the pattern
 * has one ("first Thursday of each month" → TH.nth(1)).
 */
function buildByWeekday(pattern: IRecurrencePattern): Weekday[] | undefined {
  if (!pattern.daysOfWeek || pattern.daysOfWeek.length === 0) return undefined;
  return pattern.daysOfWeek.map((day): Weekday => {
    const key = WEEKDAY_KEYS[day];
    if (!key) {
      console.error('[generateOccurrences] Invalid day of week:', day);
      return RRule.MO;
    }
    const weekday = RRule[key] as Weekday;
    return pattern.weekOfMonth ? weekday.nth(pattern.weekOfMonth) : weekday;
  });
}

interface ZoneParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zoneFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Wall-clock fields of an instant in an IANA zone. Pure: Intl only, no deps. */
function zoneParts(date: Date, timeZone: string): ZoneParts {
  const parts = zoneFormatter(timeZone).formatToParts(date);
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? '0');
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
  };
}

function zoneOffsetMs(timeZone: string, at: Date): number {
  const parts = zoneParts(at, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant whose wall clock in `timeZone` is exactly these fields. */
function instantFromZoneParts(parts: ZoneParts, timeZone: string, ms = 0): Date {
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, ms);
  let instant = asUtc - zoneOffsetMs(timeZone, new Date(asUtc));
  // The offset at the guess can differ from the offset at the naive instant
  // (DST boundary); one refinement settles every real zone.
  instant = asUtc - zoneOffsetMs(timeZone, new Date(instant));
  return new Date(instant);
}

function isSupportedTimeZone(timeZone: string): boolean {
  try {
    zoneFormatter(timeZone);
    return true;
  } catch {
    console.error('[generateOccurrences] Unknown time zone, using the local calendar:', timeZone);
    return false;
  }
}

function utcDateKey(date: Date): string {
  return date.toISOString().split('T')[0];
}

function isCalendarDate(value: Date | string): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function recurrenceEnd(
  pattern: IRecurrencePattern,
  dayOf: (date: Date) => Date,
): { day?: Date; instant?: Date } {
  if (!pattern.endDate) return {};
  const date = new Date(pattern.endDate);
  if (!Number.isFinite(date.getTime())) return { day: date };

  // Older imports encoded date-only UNTIL as UTC midnight without a kind.
  // An old exact midnight is indistinguishable, so interpret it as a date.
  const legacyDate = !pattern.endDateKind &&
    (isCalendarDate(pattern.endDate) || date.getTime() % 86_400_000 === 0);
  if (pattern.endDateKind === 'date' || legacyDate) {
    return { day: new Date(utcDateKey(date) + 'T00:00:00Z') };
  }
  // The provider importer is the producer of zoned legacy patterns.
  if (pattern.endDateKind === 'instant' || (!pattern.endDateKind && pattern.timeZone)) {
    return { day: dayOf(date), instant: date };
  }
  return { day: dayOf(date) };
}

export type ScheduleRecurrenceEntry = Pick<IScheduleEntry, 'scheduled_start' | 'recurrence_pattern' | 'is_all_day'>;

export interface GenerateOccurrencesOptions {
  holidays?: IHoliday[];
  /** Include the master date when the caller materializes the whole series virtually. */
  includeMaster?: boolean;
}

function scheduleCalendar(entry: ScheduleRecurrenceEntry) {
  const allDay = entry.is_all_day === true;
  const zone = entry.recurrence_pattern?.timeZone;
  const timeZone = !allDay && zone && isSupportedTimeZone(zone) ? zone : undefined;
  const dayOf = (instant: Date): Date => {
    if (timeZone) {
      const { year, month, day } = zoneParts(instant, timeZone);
      return new Date(Date.UTC(year, month - 1, day));
    }
    return new Date(formatDateString(instant, allDay) + 'T00:00:00Z');
  };
  return { allDay, timeZone, dayOf };
}

function compileExceptionMatcher(pattern: IRecurrencePattern) {
  const legacyValues = Array.isArray(pattern.exceptions) ? pattern.exceptions : [];
  const legacyDays = new Set(legacyValues.flatMap((value) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? [utcDateKey(date)] : [];
  }));
  const dates = new Set<string>();
  const starts = new Set<number>();
  const exceptions = Array.isArray(pattern.occurrenceExceptions) ? pattern.occurrenceExceptions : [];
  for (const exception of exceptions) {
    if (exception?.kind === 'date') dates.add(exception.value);
    if (exception?.kind === 'instant') starts.add(new Date(exception.value).getTime());
  }
  return (start: Date, day: Date) =>
    starts.has(start.getTime()) ||
    (dates.size > 0 && dates.has(utcDateKey(day))) ||
    (legacyDays.size > 0 && legacyDays.has(utcDateKey(start)));
}

export function isScheduleOccurrenceExcepted(entry: ScheduleRecurrenceEntry, start: Date): boolean {
  const pattern = entry.recurrence_pattern;
  return !!pattern && compileExceptionMatcher(pattern)(start, scheduleCalendar(entry).dayOf(start));
}

export function addScheduleOccurrenceException(pattern: IRecurrencePattern, start: Date): IRecurrencePattern {
  const value = start.toISOString();
  const exceptions = pattern.occurrenceExceptions ?? [];
  if (exceptions.some((exception) => exception.kind === 'instant' && exception.value === value)) return pattern;
  return { ...pattern, occurrenceExceptions: [...exceptions, { kind: 'instant', value }] };
}

export function partitionScheduleExceptions(entry: ScheduleRecurrenceEntry, start: Date) {
  const pattern = entry.recurrence_pattern;
  const startDay = utcDateKey(scheduleCalendar(entry).dayOf(start));
  const byStart = (value: Date | string) => new Date(value) < start;
  const before: Pick<IRecurrencePattern, 'exceptions' | 'occurrenceExceptions'> = {};
  const after: typeof before = {};
  if (pattern?.exceptions) {
    before.exceptions = pattern.exceptions.filter(byStart);
    after.exceptions = pattern.exceptions.filter((value) => !byStart(value));
  }
  if (pattern?.occurrenceExceptions) {
    const isBefore = (exception: ScheduleOccurrenceException) =>
      exception.kind === 'date' ? exception.value < startDay : byStart(exception.value);
    before.occurrenceExceptions = pattern.occurrenceExceptions.filter(isBefore);
    after.occurrenceExceptions = pattern.occurrenceExceptions.filter((exception) => !isBefore(exception));
  }
  return { before, after };
}

/**
 * The rule runs on calendar days stored in UTC fields. Materialization applies
 * the master's wall-clock time in the same calendar. Count, end dates and
 * holidays therefore use the same days in the schedule view and reminder scan.
 */
function compileScheduleRecurrence(entry: ScheduleRecurrenceEntry) {
  const pattern = entry.recurrence_pattern;
  const master = new Date(entry.scheduled_start);
  if (!pattern || !Number.isFinite(master.getTime())) return null;

  const { allDay, timeZone, dayOf } = scheduleCalendar(entry);
  const dtstart = isCalendarDate(pattern.startDate)
    ? new Date(pattern.startDate + 'T00:00:00Z')
    : dayOf(new Date(pattern.startDate));
  const { day: until, instant: endInstant } = recurrenceEnd(pattern, dayOf);
  const freq = RRule[pattern.frequency?.toUpperCase() as keyof typeof RRule];
  if (typeof freq !== 'number' || !Number.isFinite(dtstart.getTime()) ||
      (until && !Number.isFinite(until.getTime()))) {
    return null;
  }

  const rule = new RRule({
    freq: freq as Frequency,
    interval: pattern.interval,
    dtstart,
    until,
    byweekday: buildByWeekday(pattern),
    bymonthday: pattern.dayOfMonth,
    bymonth: pattern.monthOfYear,
    count: pattern.count,
  });
  const masterDay = dayOf(master).getTime();
  const masterTime = timeZone ? zoneParts(master, timeZone) : undefined;
  const isExcepted = compileExceptionMatcher(pattern);

  return {
    until,
    bounded: until !== undefined || pattern.count != null,
    rule,
    dayOf,
    occurrence(day: Date, options?: GenerateOccurrencesOptions): Date | null {
      if (day.getTime() === masterDay && !options?.includeMaster) return null;
      if (options?.holidays?.length && isHolidayCalendarDay(utcDateKey(day), options.holidays)) return null;

      let start: Date;
      if (allDay) start = day;
      else if (day.getTime() === masterDay) start = master;
      else if (timeZone && masterTime) {
        start = instantFromZoneParts({
          ...masterTime,
          year: day.getUTCFullYear(),
          month: day.getUTCMonth() + 1,
          day: day.getUTCDate(),
        }, timeZone, master.getUTCMilliseconds());
      } else {
        start = applyTimeToDate(
          new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()),
          master
        );
      }
      if (endInstant && start > endInstant) return null;
      return isExcepted(start, day) ? null : start;
    },
  };
}

/** Whether the series still has a rule occurrence at or after the supplied instant. */
export function hasRemainingScheduleOccurrence(entry: ScheduleRecurrenceEntry, from: Date): boolean {
  try {
    const series = compileScheduleRecurrence(entry);
    if (!series) return false;
    if (!series.bounded) return true;

    const fromDay = series.dayOf(from);
    if (series.until && series.until < fromDay) return false;
    let day = series.rule.after(fromDay, true);
    while (day) {
      const occurrence = series.occurrence(day, { includeMaster: true });
      if (occurrence && occurrence >= from) return true;
      day = series.rule.after(day);
    }
    return false;
  } catch {
    return false;
  }
}

// LEVERAGE: pattern recurrence-engine — schedule entries should move onto shared/lib/recurrence
export function generateOccurrences(
  entry: ScheduleRecurrenceEntry,
  start: Date,
  end: Date,
  options?: GenerateOccurrencesOptions
): Date[] {
  try {
    const series = compileScheduleRecurrence(entry);
    if (!series || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
      return [new Date(entry.scheduled_start)];
    }
    const fromDay = series.dayOf(start);
    if (series.until && series.until < fromDay) return [];
    return series.rule.between(fromDay, series.dayOf(end), true).flatMap((day) => {
      const occurrence = series.occurrence(day, options);
      return occurrence ? [occurrence] : [];
    });
  } catch (error) {
    console.error('[generateOccurrences] Unexpected error:', error);
    return [new Date(entry.scheduled_start)];
  }
}

export function applyTimeToDate(date: Date, time: Date): Date {
  try {
    const result = new Date(date);
    result.setHours(time.getHours(), time.getMinutes(), time.getSeconds(), time.getMilliseconds());
    return result;
  } catch (error) {
    console.error('[applyTimeToDate] Error applying time:', error);
    return date;
  }
}
