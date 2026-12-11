import type { IScheduleEntry, IHoliday } from '@alga-psa/types';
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
  if (!holidays || holidays.length === 0) return false;

  const dateStr = formatDateString(date, utc);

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

export interface GenerateOccurrencesOptions {
  /** Holidays to exclude from generated occurrences */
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

// LEVERAGE: pattern recurrence-engine — schedule entries should move onto shared/lib/recurrence
export function generateOccurrences(
  entry: IScheduleEntry,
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
