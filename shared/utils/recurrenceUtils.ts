import type { IScheduleEntry, IHoliday, IRecurrencePattern, ScheduleOccurrenceException } from '@alga-psa/types';
import * as rrulePkg from 'rrule';
import type { Frequency, Weekday } from 'rrule';
import { toCalendarDateString } from '@alga-psa/core';
import { iterateRRuleBounded, RecurrencePeriodLimitError } from './boundedRRuleIterator';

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
  /** Maximum matching dates materialized for this recurrence. */
  maxOccurrences?: number;
  /** Shared request budget for candidate periods and historical calendar counting, including empty periods. */
  workBudget?: RecurrenceWorkBudget;
}

export interface RecurrenceWorkBudget { remaining: number }

export const MAX_CALENDAR_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;
export const MAX_CALENDAR_RECURRENCE_WORK = 10000;
/** Enough for every daily period in a supported window plus boundary work. */
export const MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER = 512;
export const DEFAULT_MAX_RECURRENCE_OCCURRENCES = 10000;

export function validateCalendarRange(start: Date | string, end: Date | string): { start: Date; end: Date } {
  const startDate = new Date(start), endDate = new Date(end);
  const startTime = startDate.getTime(), endTime = endDate.getTime();
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime || endTime - startTime > MAX_CALENDAR_WINDOW_MS) {
    throw new Error('Calendar range must be finite, ordered, and no longer than 366 days.');
  }
  return { start: startDate, end: endDate };
}

export class RecurrenceOccurrenceLimitError extends Error {
  constructor(readonly maxOccurrences: number, readonly occurrencesVisited: number) {
    super('The recurrence exceeds this request\'s work or result limit.');
    this.name = 'RecurrenceOccurrenceLimitError';
  }
}

/** A schedule read hit a configured candidate, assignee, holiday, or output cap. */
export class ScheduleReadLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleReadLimitError';
  }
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
    const maxOccurrences = options?.maxOccurrences ?? DEFAULT_MAX_RECURRENCE_OCCURRENCES;
    const workBudget = options?.workBudget;
    if (!Number.isSafeInteger(maxOccurrences) || maxOccurrences < 0 || (workBudget && (!Number.isSafeInteger(workBudget.remaining) || workBudget.remaining < 0))) {
      throw new RecurrenceOccurrenceLimitError(maxOccurrences, 0);
    }
    if (!entry.recurrence_pattern) {
      if (maxOccurrences < 1) throw new RecurrenceOccurrenceLimitError(maxOccurrences, 0);
      return [new Date(entry.scheduled_start)];
    }
    const pattern = entry.recurrence_pattern;
    const recurrenceWork = workBudget ?? { remaining: maxOccurrences };
    const allDay = entry.is_all_day === true;

    // Validate and normalize start date
    const dtstart = new Date(pattern.startDate);
    if (isNaN(dtstart.getTime())) {
      console.error('[generateOccurrences] Invalid start date:', pattern.startDate);
      return [new Date(entry.scheduled_start)];
    }
    if (allDay) dtstart.setUTCHours(0, 0, 0, 0);
    else dtstart.setHours(0, 0, 0, 0);

    // If end date exists, validate and normalize it
    let until: Date | undefined;
    if (pattern.endDate) {
      until = new Date(pattern.endDate);
      if (isNaN(until.getTime())) {
        console.error('[generateOccurrences] Invalid end date:', pattern.endDate);
        return [new Date(entry.scheduled_start)];
      }
      if (allDay) until.setUTCHours(23, 59, 59, 999);
      else until.setHours(23, 59, 59, 999);
    }

    // Create RRule with error handling for frequency
    const freqKey = pattern.frequency.toUpperCase() as keyof typeof RRule;
    if (!(freqKey in RRule)) {
      console.error('[generateOccurrences] Invalid frequency:', pattern.frequency);
      return [new Date(entry.scheduled_start)];
    }
    const rrule = new RRule({
      freq: RRule[freqKey] as Frequency,
      interval: pattern.interval,
      dtstart,
      until,
      byweekday: pattern.daysOfWeek?.map((day): Weekday => {
        const days = 'MO TU WE TH FR SA SU'.split(' ');
        if (day < 0 || day >= days.length) {
          console.error('[generateOccurrences] Invalid day of week:', day);
          return RRule.MO;
        }
        return RRule[days[day] as keyof typeof RRule] as Weekday;
      }),
      bymonthday: pattern.dayOfMonth,
      bymonth: pattern.monthOfYear,
      count: pattern.count
    });

    // Normalize and validate range dates
    const rangeStart = new Date(start);
    if (isNaN(rangeStart.getTime())) {
      console.error('[generateOccurrences] Invalid range start date:', start);
      return [new Date(entry.scheduled_start)];
    }
    if (allDay) rangeStart.setUTCHours(0, 0, 0, 0);
    else rangeStart.setHours(0, 0, 0, 0);
    if (allDay) rangeStart.setTime(rangeStart.getTime() - 1000);
    else rangeStart.setSeconds(rangeStart.getSeconds() - 1);

    const rangeEnd = new Date(end);
    if (isNaN(rangeEnd.getTime())) {
      console.error('[generateOccurrences] Invalid range end date:', end);
      return [new Date(entry.scheduled_start)];
    }
    if (allDay) rangeEnd.setUTCHours(23, 59, 59, 999);
    else rangeEnd.setHours(23, 59, 59, 999);

    // The upstream callback is invoked only for dates surviving BY* filters.
    // Iterate with a period charge so even empty/sparse rules stop within the
    // request-wide work budget.
    const baseOccurrences: Date[] = [];
    const visitLimit = maxOccurrences;
    if (visitLimit === 0 || recurrenceWork.remaining === 0) throw new RecurrenceOccurrenceLimitError(visitLimit, 0);
    let occurrencesVisited = 0, traversalExceeded = false;
    const result = {
      accept(date: Date) {
        if (date > rangeEnd) return false;
        occurrencesVisited++;
        if (occurrencesVisited > visitLimit) {
          traversalExceeded = true;
          return false;
        }
        if (date >= rangeStart) baseOccurrences.push(date);
        return true;
      },
      getValue: () => baseOccurrences,
    };
    try {
      iterateRRuleBounded(rrule.options, result, () => {
        if (recurrenceWork.remaining <= 0) {
          traversalExceeded = true;
          throw new RecurrencePeriodLimitError();
        }
        recurrenceWork.remaining--;
      }, rangeStart);
    } catch (error) {
      if (!(error instanceof RecurrencePeriodLimitError)) throw error;
    }
    if (traversalExceeded) throw new RecurrenceOccurrenceLimitError(visitLimit, occurrencesVisited);

    // Validate and get the original time
    const originalTime = new Date(entry.scheduled_start);
    if (isNaN(originalTime.getTime())) {
      console.error('[generateOccurrences] Invalid scheduled start time:', entry.scheduled_start);
      return baseOccurrences;
    }

    // Filter out the master entry's start date and apply the original time to each occurrence
    const masterStartDate = new Date(entry.scheduled_start);
    const occurrencesWithTime = baseOccurrences
      .filter((date): boolean => {
        const dateStr = date.toISOString().split('T')[0];
        const masterStr = masterStartDate.toISOString().split('T')[0];
        return options?.includeMaster === true || dateStr !== masterStr;
      })
      .map((date): Date => allDay ? new Date(date.setUTCHours(0, 0, 0, 0)) : applyTimeToDate(date, originalTime));

    // Apply exceptions with validation
    let filteredOccurrences = occurrencesWithTime;
    if (pattern.exceptions && Array.isArray(pattern.exceptions)) {
      try {
        const validExceptions = pattern.exceptions
          .map((d): Date | null => {
            try {
              const date = d instanceof Date ? d : new Date(d);
              if (isNaN(date.getTime())) {
                return null;
              }
              return date;
            } catch {
              return null;
            }
          })
          .filter((d): d is Date => d !== null);

        const exceptionDates = validExceptions.map((d): string => d.toISOString().split('T')[0]);

        filteredOccurrences = occurrencesWithTime.filter((date: Date): boolean => {
          const dateStr = date.toISOString().split('T')[0];
          return !exceptionDates.includes(dateStr);
        });
      } catch (error) {
        console.error('[generateOccurrences] Error processing exceptions:', error);
      }
    }

    // Filter out holidays (unified holidays table - used by SLA and scheduling)
    if (options?.holidays && options.holidays.length > 0) {
      filteredOccurrences = filteredOccurrences.filter(
        (date: Date): boolean => !isHolidayDate(date, options.holidays!, allDay)
      );
    }

    // Typed exceptions are used for exact occurrence edits and imported EXDATE
    // values. The bounded calendar path must honor them just like the legacy
    // date-only exception list above.
    if (pattern.occurrenceExceptions?.length) {
      const { dayOf } = scheduleCalendar(entry);
      filteredOccurrences = filteredOccurrences.filter((date) =>
        !compileExceptionMatcher(pattern)(date, dayOf(date))
      );
    }
    return filteredOccurrences;
  } catch (error) {
    if (error instanceof RecurrenceOccurrenceLimitError) throw error;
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
