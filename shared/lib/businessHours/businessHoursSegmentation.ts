/**
 * Business-hours segmentation primitive — CANONICAL home of the business-hours
 * classification math, shared by @alga-psa/sla and the weighted bucket burn
 * calculator.
 *
 * Dependency direction: @alga-psa/sla depends on @alga-psa/shared (not the
 * reverse), so `shared/billingClients` cannot import the SLA evaluator without
 * creating a package cycle. Per the weighted-burn plan (§2) the primitive is
 * inverted into `shared/` and @alga-psa/sla re-exports it. Do NOT fork this
 * math elsewhere — import `segmentSpanByBusinessHours` /
 * `isWithinBusinessHours` from here (directly, or via `@alga-psa/sla`).
 */

import { toZonedTime, fromZonedTime } from 'date-fns-tz';
import { toCalendarDateString } from '@alga-psa/core';

/** Structural subset of @alga-psa/sla's IBusinessHoursEntry used by the math. */
export interface BusinessHoursEntryInput {
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_enabled: boolean;
}

/** Structural subset of @alga-psa/sla's IHoliday used by the math. */
export interface BusinessHoursHolidayInput {
  holiday_date: string | Date;
  is_recurring: boolean;
}

/**
 * Structural subset of @alga-psa/sla's IBusinessHoursScheduleWithEntries.
 * @alga-psa/sla's type is structurally assignable to this.
 */
export interface BusinessHoursScheduleInput {
  timezone: string;
  is_24x7: boolean;
  entries: BusinessHoursEntryInput[];
  holidays?: BusinessHoursHolidayInput[];
}

/** A maximal sub-span of a wall-clock span with a constant in/out classification. */
export interface BusinessHourSegment {
  /** Inclusive start instant (UTC). */
  start: Date;
  /** Exclusive end instant (UTC). */
  end: Date;
  /** Whether this segment lies inside the schedule's business hours. */
  isBusinessHours: boolean;
}

/**
 * Thrown when a schedule cannot be evaluated: a stored time is malformed, or
 * the schedule has no reachable business time. Callers must not turn a
 * partial calculation into a deadline — let this propagate.
 */
export class BusinessHoursScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BusinessHoursScheduleError';
  }
}

const TIME_OF_DAY_PATTERN = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

/**
 * Parse a stored time-of-day into minutes since local midnight.
 *
 * Accepts `HH:MM` (form inputs) and `HH:MM:SS[.ffffff]` (Postgres `time`
 * columns). Every boundary comparison goes through this numeric form — the
 * two formats must never be compared as text (`"18:00" < "18:00:00"`).
 * `24:00[:00]` is accepted as end-of-day, matching Postgres.
 */
export function parseTimeOfDayMinutes(time: string): number {
  const match = typeof time === 'string' ? TIME_OF_DAY_PATTERN.exec(time.trim()) : null;
  if (!match) {
    throw new BusinessHoursScheduleError(
      `Invalid business hours time "${String(time)}": expected HH:MM or HH:MM:SS`
    );
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] === undefined ? 0 : Number(match[3]);
  const isEndOfDay = hours === 24 && minutes === 0 && seconds === 0;
  if (!isEndOfDay && (hours > 23 || minutes > 59 || seconds > 59)) {
    throw new BusinessHoursScheduleError(
      `Invalid business hours time "${time}": hour, minute or second out of range`
    );
  }

  return hours * 60 + minutes + seconds / 60;
}

/**
 * The business window of one local calendar day as UTC instants: `start`
 * inclusive, `end` exclusive. Returns null when the day contributes no
 * business time (holiday, missing/disabled entry, or an entry whose end is
 * not after its start). Not meaningful for 24x7 schedules.
 *
 * `localDay` is a Date whose local getters give the calendar day in the
 * schedule's timezone (e.g. the result of `toZonedTime`).
 */
export function getBusinessWindowForLocalDay(
  schedule: BusinessHoursScheduleInput,
  localDay: Date
): { start: Date; end: Date } | null {
  if (isHoliday(schedule.holidays || [], localDay)) {
    return null;
  }

  const entry = schedule.entries.find((e) => e.day_of_week === localDay.getDay());
  if (!entry || !entry.is_enabled) {
    return null;
  }

  const start = wallClockInstant(localDay, entry.start_time, schedule.timezone);
  const end = wallClockInstant(localDay, entry.end_time, schedule.timezone);
  if (end.getTime() <= start.getTime()) {
    return null;
  }

  return { start, end };
}

/**
 * Check if a given instant is within business hours for a schedule.
 * Same semantics as @alga-psa/sla's `isWithinBusinessHours` (24x7 always true;
 * holidays are out-of-hours; missing/disabled day entry is out-of-hours;
 * `start_time <= wall-clock < end_time`, compared numerically so `HH:MM` and
 * `HH:MM:SS` stored times behave identically).
 */
export function isWithinBusinessHours(
  schedule: BusinessHoursScheduleInput,
  datetime: Date
): boolean {
  if (schedule.is_24x7) {
    return true;
  }

  const localTime = toZonedTime(datetime, schedule.timezone);
  const dayOfWeek = localTime.getDay();

  if (isHoliday(schedule.holidays || [], localTime)) {
    return false;
  }

  const entry = schedule.entries.find((e) => e.day_of_week === dayOfWeek);
  if (!entry || !entry.is_enabled) {
    return false;
  }

  // Numeric comparison: stored times may be HH:MM or HH:MM:SS, so a text
  // comparison against the wall clock misclassifies both boundaries.
  const minuteOfDay =
    localTime.getHours() * 60 +
    localTime.getMinutes() +
    localTime.getSeconds() / 60 +
    localTime.getMilliseconds() / 60000;

  return (
    minuteOfDay >= parseTimeOfDayMinutes(entry.start_time) &&
    minuteOfDay < parseTimeOfDayMinutes(entry.end_time)
  );
}

/**
 * Split a wall-clock span into maximal in/out-of-business-hours segments,
 * evaluated in the schedule's timezone. Used by the weighted burn calculator
 * to prorate `billable_duration` across after-hours boundaries.
 *
 * - A 24x7 schedule yields one in-hours segment covering the whole span.
 * - A zero-length span (end <= start) yields one segment classified by
 *   `start` — callers with positive `billable_duration` but no elapsed wall
 *   clock (e.g. usage-tracking draws) rely on this.
 * - Day boundaries without an enabled (non-holiday) entry contribute no
 *   transitions; the whole day classifies as out-of-hours.
 *
 * @returns Consecutive, non-overlapping segments covering exactly [start, end].
 */
export function segmentSpanByBusinessHours(
  schedule: BusinessHoursScheduleInput,
  start: Date,
  end: Date
): BusinessHourSegment[] {
  if (schedule.is_24x7) {
    return [{ start, end, isBusinessHours: true }];
  }

  if (end.getTime() <= start.getTime()) {
    return [{ start, end, isBusinessHours: isWithinBusinessHours(schedule, start) }];
  }

  const boundaries = collectBusinessHourBoundaries(schedule, start, end);
  boundaries.sort((a, b) => a.getTime() - b.getTime());

  const uniqueBoundaries: Date[] = [];
  for (const boundary of boundaries) {
    const last = uniqueBoundaries[uniqueBoundaries.length - 1];
    if (!last || last.getTime() !== boundary.getTime()) {
      uniqueBoundaries.push(boundary);
    }
  }

  const segments: BusinessHourSegment[] = [];
  for (let i = 0; i < uniqueBoundaries.length - 1; i += 1) {
    const segmentStart = uniqueBoundaries[i];
    const segmentEnd = uniqueBoundaries[i + 1];
    if (segmentEnd.getTime() <= segmentStart.getTime()) {
      continue;
    }

    // Classify by the segment midpoint so we never straddle a boundary.
    const midpoint = new Date(segmentStart.getTime() + (segmentEnd.getTime() - segmentStart.getTime()) / 2);
    const isBusinessHours = isWithinBusinessHours(schedule, midpoint);

    const previous = segments[segments.length - 1];
    if (previous && previous.isBusinessHours === isBusinessHours && previous.end.getTime() === segmentStart.getTime()) {
      previous.end = segmentEnd;
    } else {
      segments.push({ start: segmentStart, end: segmentEnd, isBusinessHours });
    }
  }

  return segments;
}

/**
 * Collect every instant in [start, end] where the in/out classification can
 * change: the span's own endpoints plus each enabled non-holiday day's
 * business-hour start/end edges (in the schedule's timezone).
 *
 * The calendar-day cursor and the wall-clock instants are built with the local
 * Date constructor (whose getters return exactly the components supplied) and
 * consumed by getters on that same representation — so the math is independent
 * of the process's system timezone.
 */
function collectBusinessHourBoundaries(
  schedule: BusinessHoursScheduleInput,
  start: Date,
  end: Date
): Date[] {
  const boundaries: Date[] = [new Date(start), new Date(end)];
  const tz = schedule.timezone;
  const holidays = schedule.holidays || [];

  // toZonedTime returns a Date whose local getters reflect the schedule's
  // wall clock — the calendar-day cursor is derived from those components.
  const localStart = toZonedTime(start, tz);
  const localEnd = toZonedTime(end, tz);

  let cursor = new Date(localStart.getFullYear(), localStart.getMonth(), localStart.getDate());
  const lastDay = new Date(localEnd.getFullYear(), localEnd.getMonth(), localEnd.getDate());

  while (cursor.getTime() <= lastDay.getTime()) {
    if (!isHoliday(holidays, cursor)) {
      const dayOfWeek = cursor.getDay();
      const entry = schedule.entries.find((e) => e.day_of_week === dayOfWeek);
      if (entry && entry.is_enabled) {
        const entryStart = wallClockInstant(cursor, entry.start_time, tz);
        const entryEnd = wallClockInstant(cursor, entry.end_time, tz);
        if (entryStart.getTime() > start.getTime() && entryStart.getTime() < end.getTime()) {
          boundaries.push(entryStart);
        }
        if (entryEnd.getTime() > start.getTime() && entryEnd.getTime() < end.getTime()) {
          boundaries.push(entryEnd);
        }
      }
    }
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1);
  }

  return boundaries;
}

/**
 * Build the UTC instant for a wall-clock HH:MM[:SS] on a given local calendar day.
 *
 * `day` is a local-constructor Date whose getters give the calendar day.
 * `new Date(y, m, d, h, min)` is built the same way, so its local getters
 * return exactly those wall-clock components regardless of the process's
 * system timezone; `fromZonedTime` then interprets them as the schedule's
 * wall clock and yields the UTC instant.
 */
function wallClockInstant(day: Date, time: string, tz: string): Date {
  const totalSeconds = Math.round(parseTimeOfDayMinutes(time) * 60);
  const local = new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Math.floor(totalSeconds / 3600),
    Math.floor((totalSeconds % 3600) / 60),
    totalSeconds % 60
  );
  return fromZonedTime(local, tz);
}

export function isHoliday(holidays: BusinessHoursHolidayInput[], date: Date): boolean {
  const dateStr = formatDateString(date);
  const monthDay = dateStr.slice(5); // MM-DD

  return holidays.some((holiday) => {
    let holidayDate: string | null;
    // LEVERAGE: pattern holiday-date-normalize — keep defensive DB DATE conversion at this matcher.
    try {
      holidayDate = toCalendarDateString(holiday.holiday_date);
    } catch {
      holidayDate = null;
    }
    if (!holidayDate) return false;
    if (holiday.is_recurring) {
      return holidayDate.slice(5) === monthDay;
    }
    return holidayDate === dateStr;
  });
}

function convertToTimezone(date: Date, timezone: string): Date {
  return toZonedTime(date, timezone);
}

function convertFromTimezone(localDate: Date, timezone: string): Date {
  return fromZonedTime(localDate, timezone);
}

function formatTimeString(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function formatDateString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export { convertToTimezone, convertFromTimezone, formatTimeString, formatDateString };
