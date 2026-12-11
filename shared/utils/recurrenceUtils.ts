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

const DAY_MS = 86_400_000;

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
    (isCalendarDate(pattern.endDate) || date.getTime() % DAY_MS === 0);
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

function resolveSeriesTimeZone(allDay: boolean, zone?: string): string | undefined {
  return !allDay && zone && isSupportedTimeZone(zone) ? zone : undefined;
}

function calendarDayOf(instant: Date, allDay: boolean, timeZone?: string): Date {
  if (timeZone) {
    const { year, month, day } = zoneParts(instant, timeZone);
    return new Date(Date.UTC(year, month - 1, day));
  }
  return new Date(formatDateString(instant, allDay) + 'T00:00:00Z');
}

function scheduleCalendar(entry: ScheduleRecurrenceEntry) {
  const allDay = entry.is_all_day === true;
  const master = new Date(entry.scheduled_start);
  const timeZone = resolveSeriesTimeZone(allDay, entry.recurrence_pattern?.timeZone);
  const dayOf = (instant: Date): Date => calendarDayOf(instant, allDay, timeZone);
  const masterDay = dayOf(master).getTime();
  const masterTime = timeZone ? zoneParts(master, timeZone) : undefined;
  const startOn = (day: Date): Date => {
    if (allDay) return day;
    if (day.getTime() === masterDay) return master;
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth();
    const date = day.getUTCDate();
    if (timeZone && masterTime) {
      return instantFromZoneParts({
        ...masterTime, year, month: month + 1, day: date,
      }, timeZone, master.getUTCMilliseconds());
    }
    return applyTimeToDate(new Date(year, month, date), master);
  };
  return { dayOf, startOn };
}

function recurrenceStartDay(pattern: IRecurrencePattern, dayOf: (instant: Date) => Date): Date {
  return isCalendarDate(pattern.startDate) ? new Date(pattern.startDate + 'T00:00:00Z') : dayOf(new Date(pattern.startDate));
}

/** Anchor weekday (Monday = 0 … Sunday = 6) of a series in its own calendar. */
export function scheduleRecurrenceAnchorWeekday(entry: {
  scheduled_start?: Date | string | null;
  is_all_day?: boolean | null;
  recurrence_pattern?: IRecurrencePattern | null;
}): number | undefined {
  const pattern = entry.recurrence_pattern;
  const start = pattern?.startDate ?? entry.scheduled_start;
  if (start == null) return undefined;
  let day: Date;
  if (isCalendarDate(start)) {
    day = new Date(start + 'T00:00:00Z');
  } else {
    const instant = new Date(start);
    if (!Number.isFinite(instant.getTime())) return undefined;
    const allDay = entry.is_all_day === true;
    day = calendarDayOf(instant, allDay, resolveSeriesTimeZone(allDay, pattern?.timeZone));
  }
  return Number.isFinite(day.getTime()) ? (day.getUTCDay() + 6) % 7 : undefined;
}

export function scheduleRecurrenceEndsBeforeStart(entry: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern }): boolean {
  const { recurrence_pattern: pattern } = entry;
  const { dayOf } = scheduleCalendar(entry);
  const end = recurrenceEnd(pattern, dayOf);
  if (end.instant) return end.instant < new Date(pattern.startDate);
  return end.day !== undefined && end.day < recurrenceStartDay(pattern, dayOf);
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

/** Rebase exclusions from the edited occurrence onto the updated schedule's calendar. */
export function rescheduleScheduleExceptions(
  original: ScheduleRecurrenceEntry,
  originalAnchor: Date,
  updated: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern },
): IRecurrencePattern {
  const pattern = original.recurrence_pattern;
  const nextAnchor = new Date(updated.scheduled_start);
  const withStoredExceptions = {
    ...updated.recurrence_pattern, exceptions: pattern?.exceptions, occurrenceExceptions: pattern?.occurrenceExceptions,
  };
  if (!pattern || (!pattern.occurrenceExceptions?.length && !pattern.exceptions?.length) ||
      (nextAnchor.getTime() === originalAnchor.getTime() && original.is_all_day === updated.is_all_day &&
        pattern.timeZone === updated.recurrence_pattern.timeZone)) return withStoredExceptions;

  const previous = scheduleCalendar(original);
  const next = scheduleCalendar(updated);
  const dayShift = next.dayOf(nextAnchor).getTime() - previous.dayOf(originalAnchor).getTime();
  const shiftedDay = (day: Date) => new Date(day.getTime() + dayShift);
  const movedOccurrence = (day: Date): ScheduleOccurrenceException => ({
    kind: 'instant', value: next.startOn(shiftedDay(day)).toISOString(),
  });
  const occurrenceExceptions = (pattern.occurrenceExceptions ?? []).map((exception): ScheduleOccurrenceException => {
    if (exception.kind === 'date') {
      if (!dayShift) return exception;
      const day = new Date(exception.value + 'T00:00:00Z');
      return Number.isFinite(day.getTime()) ? { kind: 'date', value: utcDateKey(shiftedDay(day)) } : exception;
    }
    const instant = new Date(exception.value);
    if (!Number.isFinite(instant.getTime())) return exception;
    const day = previous.dayOf(instant);
    // An imported exact EXDATE at another time did not cancel this series' slot.
    if (previous.startOn(day).getTime() !== instant.getTime()) return exception;
    return movedOccurrence(day);
  });

  // A legacy UTC date may cover two local slots. Carry each historical match
  // forward as an exact start so the moved date cannot catch a different slot.
  const exceptions = pattern.exceptions?.filter((value) => {
    const utcStart = new Date(value);
    utcStart.setUTCHours(0, 0, 0, 0);
    if (!Number.isFinite(utcStart.getTime())) return true;
    const utcEnd = utcStart.getTime() + DAY_MS;
    const lastDay = previous.dayOf(new Date(utcEnd - 1)).getTime();
    const before = occurrenceExceptions.length;
    for (let date = previous.dayOf(utcStart).getTime(); date <= lastDay; date += DAY_MS) {
      const day = new Date(date);
      const start = previous.startOn(day).getTime();
      if (start >= utcStart.getTime() && start < utcEnd) occurrenceExceptions.push(movedOccurrence(day));
    }
    return occurrenceExceptions.length === before;
  });
  return { ...updated.recurrence_pattern, exceptions, occurrenceExceptions };
}

/** Edit All may be initiated from any occurrence. Keep the series anchored at its first slot. */
export function rescheduleScheduleSeries(
  original: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern },
  originalAnchor: Date,
  updated: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern },
) {
  const previous = scheduleCalendar(original);
  const next = scheduleCalendar(updated);
  const dayShift = next.dayOf(new Date(updated.scheduled_start)).getTime() - previous.dayOf(originalAnchor).getTime();
  const oldStart = new Date(original.scheduled_start);
  const scheduled_start = next.startOn(new Date(previous.dayOf(oldStart).getTime() + dayShift));
  const oldRuleDay = recurrenceStartDay(original.recurrence_pattern, previous.dayOf);
  const newRuleDay = new Date(oldRuleDay.getTime() + dayShift);
  const currentRuleDay = recurrenceStartDay(updated.recurrence_pattern, next.dayOf);
  const recurrence_pattern = newRuleDay.getTime() === currentRuleDay.getTime()
    ? updated.recurrence_pattern
    : { ...updated.recurrence_pattern, startDate: next.startOn(newRuleDay) };
  return {
    scheduled_start,
    recurrence_pattern: rescheduleScheduleExceptions(original, oldStart, { ...updated, scheduled_start, recurrence_pattern }),
  };
}

/** Preserve a legacy series' rule slots when exporting into its mapped provider zone. */
export function rezoneScheduleRecurrence(
  entry: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern },
  timeZone: string,
  mappedPattern?: IRecurrencePattern,
): IRecurrencePattern {
  const anchor = new Date(entry.scheduled_start);
  const { count, endDate, endDateKind } = entry.recurrence_pattern;
  const updated = { ...entry, recurrence_pattern: {
    ...(mappedPattern ?? entry.recurrence_pattern), timeZone, count, endDate, endDateKind,
  } };
  const previous = scheduleCalendar(entry);
  const next = scheduleCalendar(updated);
  const dayShift = next.dayOf(anchor).getTime() - previous.dayOf(anchor).getTime();
  if (!mappedPattern && dayShift && updated.recurrence_pattern.frequency === 'weekly') {
    const weekdayShift = dayShift / DAY_MS;
    const shiftWeekday = (weekday: number) => ((weekday + weekdayShift) % 7 + 7) % 7;
    const { daysOfWeek, weekStartsOn } = updated.recurrence_pattern;
    updated.recurrence_pattern.weekStartsOn = shiftWeekday(weekStartsOn ?? 0);
    if (daysOfWeek?.length) {
      updated.recurrence_pattern.daysOfWeek = daysOfWeek.map(shiftWeekday);
      // The original workdays have already moved with the series calendar.
      delete updated.recurrence_pattern.workdaysOnly;
    }
  }
  const { recurrence_pattern } = rescheduleScheduleSeries(entry, anchor, updated);
  if (mappedPattern?.occurrenceExceptions?.length) {
    recurrence_pattern.occurrenceExceptions = [
      ...mappedPattern.occurrenceExceptions,
      ...(recurrence_pattern.occurrenceExceptions ?? []),
    ];
  }
  const { day, instant } = recurrenceEnd(entry.recurrence_pattern, previous.dayOf);
  if (!day) return recurrence_pattern;
  const lastDay = instant && previous.startOn(day) > instant ? day.getTime() - DAY_MS : day.getTime();
  return { ...recurrence_pattern, endDate: new Date(lastDay + dayShift), endDateKind: 'date' };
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

  const { dayOf, startOn } = scheduleCalendar(entry);
  const dtstart = recurrenceStartDay(pattern, dayOf);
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
    wkst: pattern.weekStartsOn,
    byweekday: buildByWeekday(pattern),
    bymonthday: pattern.dayOfMonth,
    bymonth: pattern.monthOfYear,
    count: pattern.count,
  });
  const masterDay = dayOf(master).getTime();
  const isExcepted = compileExceptionMatcher(pattern);
  const startWithinEnd = (day: Date): Date | null => {
    const start = startOn(day);
    return endInstant && start > endInstant ? null : start;
  };

  return {
    dtstart,
    until,
    bounded: until !== undefined || pattern.count != null,
    rule,
    dayOf,
    startWithinEnd,
    occurrence(day: Date, options?: GenerateOccurrencesOptions): Date | null {
      if (day.getTime() === masterDay && !options?.includeMaster) return null;
      if (options?.holidays?.length && isHolidayCalendarDay(utcDateKey(day), options.holidays)) return null;

      const start = startWithinEnd(day);
      return start && !isExcepted(start, day) ? start : null;
    },
  };
}

/** Select the bound that preserves the rule slots when only one bound can be serialized. */
export function effectiveScheduleRecurrenceBound(
  entry: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern },
): Pick<IRecurrencePattern, 'count' | 'endDate' | 'endDateKind'> {
  const { count, endDate, endDateKind } = entry.recurrence_pattern;
  if (!endDate) return { count };
  if (count) {
    const series = compileScheduleRecurrence(entry);
    if (!series) throw new Error('Cannot select a bound for an invalid schedule recurrence');
    // Exceptions and holidays consume COUNT slots. Compare the bounds before those filters.
    const slots = series.rule.all((day) => series.startWithinEnd(day) !== null);
    if (slots.length === count) return { count };
  }
  return { endDate, endDateKind };
}

/** Convert a schedule's inclusive bound to a timed cutoff in the series calendar. */
export function scheduleRecurrenceEndInstant(entry: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern }): Date | undefined {
  const { dayOf, startOn } = scheduleCalendar(entry);
  const { day, instant } = recurrenceEnd(entry.recurrence_pattern, dayOf);
  return instant ?? (day && startOn(day));
}

/** Resolve date exclusions to the actual starts they exclude. Legacy dates use
 * the UTC day of the start, and typed dates use the series calendar day. */
export function scheduleRecurrenceExceptionStarts(entry: ScheduleRecurrenceEntry & { recurrence_pattern: IRecurrencePattern }): Date[] {
  const pattern = entry.recurrence_pattern;
  if (!pattern.exceptions?.length && !pattern.occurrenceExceptions?.length) return [];

  const series = compileScheduleRecurrence(entry);
  if (!series) throw new Error('Cannot resolve exceptions for an invalid schedule recurrence');
  const days = new Set([
    ...(pattern.exceptions ?? []).map((value) => new Date(value)).filter((date) => Number.isFinite(date.getTime())).map(utcDateKey),
    ...(pattern.occurrenceExceptions ?? []).flatMap(({ kind, value }) => {
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) return [];
      return [kind === 'date' ? value : utcDateKey(series.dayOf(date))];
    }),
  ]);
  const isExcepted = compileExceptionMatcher(pattern);
  const starts = new Set<number>();
  for (const day of days) {
    const midnight = Date.parse(day + 'T00:00:00Z');
    // An occurrence on a legacy UTC date can fall on either neighboring
    // calendar day in the series zone.
    for (const slot of series.rule.between(new Date(midnight - DAY_MS), new Date(midnight + DAY_MS), true)) {
      const start = series.startWithinEnd(slot);
      if (start && isExcepted(start, slot)) starts.add(start.getTime());
    }
  }
  return [...starts].sort((a, b) => a - b).map((start) => new Date(start));
}

/** COUNT includes rule slots excluded by exceptions or holidays. */
export function remainingScheduleOccurrenceCount(entry: ScheduleRecurrenceEntry, from: Date): number | undefined {
  const count = entry.recurrence_pattern?.count;
  if (count == null) return undefined;

  const series = compileScheduleRecurrence(entry);
  if (!series) throw new Error('Cannot count occurrences in an invalid schedule recurrence');
  const previousDay = new Date(series.dayOf(from).getTime() - DAY_MS);
  return count - series.rule.between(series.dtstart, previousDay, true).length;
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
