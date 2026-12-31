/**
 * Business Hours Calculator Service
 *
 * Provides utilities for calculating elapsed time within business hours,
 * considering:
 * - Business hours schedules (daily start/end times)
 * - Holidays
 * - Timezone handling
 * - 24x7 mode (always counting)
 *
 * This service is used by the SLA system to calculate:
 * - When SLA timers should be running vs paused
 * - Elapsed business time for tickets
 * - SLA deadline calculations
 *
 * The classification math (isWithinBusinessHours + segmentSpanByBusinessHours)
 * is owned by @alga-psa/shared/lib/businessHours/businessHoursSegmentation and
 * re-exported here — see the weighted-burn plan §2 for the dependency
 * inversion. Do NOT fork the business-hours math elsewhere.
 */

import { IBusinessHoursScheduleWithEntries } from '../types';
import {
  isWithinBusinessHours,
  segmentSpanByBusinessHours,
  convertToTimezone,
  getBusinessWindowForLocalDay,
  BusinessHoursScheduleError,
  type BusinessHourSegment,
  type BusinessHoursScheduleInput,
} from '@alga-psa/shared/lib/businessHours/businessHoursSegmentation';

export { isWithinBusinessHours, segmentSpanByBusinessHours, BusinessHoursScheduleError, type BusinessHourSegment, type BusinessHoursScheduleInput };

/**
 * Result of a business hours calculation
 */
export interface BusinessTimeResult {
  /** Total business minutes elapsed */
  businessMinutes: number;
  /** Whether we're currently within business hours */
  isWithinBusinessHours: boolean;
  /** Next time business hours start (if not currently in business hours) */
  nextBusinessHoursStart?: Date;
}

/**
 * How many consecutive local days without any business time are tolerated
 * before a schedule is declared unreachable. A year plus a leap day covers
 * every weekly pattern and any realistic run of holidays.
 */
const MAX_DAYS_WITHOUT_BUSINESS_TIME = 366;

/**
 * Walk the schedule's business windows (UTC instants, start inclusive / end
 * exclusive) in order, starting with the local day containing `from`, and
 * hand each window that ends after `from` to `visit`. Stops when `visit`
 * returns a non-null value and returns it; returns null once
 * MAX_DAYS_WITHOUT_BUSINESS_TIME consecutive days yield no window.
 */
function walkBusinessWindows<T>(
  schedule: IBusinessHoursScheduleWithEntries,
  from: Date,
  visit: (window: { start: Date; end: Date }) => T | null
): T | null {
  const localFrom = convertToTimezone(from, schedule.timezone);
  let localDay = new Date(localFrom.getFullYear(), localFrom.getMonth(), localFrom.getDate());
  let daysWithoutBusinessTime = 0;

  while (daysWithoutBusinessTime < MAX_DAYS_WITHOUT_BUSINESS_TIME) {
    const window = getBusinessWindowForLocalDay(schedule, localDay);

    if (window && window.end.getTime() > from.getTime()) {
      daysWithoutBusinessTime = 0;
      const result = visit({
        start: window.start.getTime() < from.getTime() ? from : window.start,
        end: window.end
      });
      if (result !== null) {
        return result;
      }
    } else {
      daysWithoutBusinessTime++;
    }

    localDay = new Date(localDay.getFullYear(), localDay.getMonth(), localDay.getDate() + 1);
  }

  return null;
}

function unreachableScheduleError(
  schedule: IBusinessHoursScheduleWithEntries,
  from: Date
): BusinessHoursScheduleError {
  return new BusinessHoursScheduleError(
    `Business hours schedule ${schedule.schedule_id} has no reachable business time ` +
    `within ${MAX_DAYS_WITHOUT_BUSINESS_TIME} days of ${from.toISOString()} ` +
    `(timezone ${schedule.timezone}); enable at least one day with an end time after its start time`
  );
}

/**
 * Get the next time business hours start, given a datetime.
 *
 * @param schedule - The business hours schedule with entries and holidays
 * @param datetime - The starting datetime
 * @returns The next datetime when business hours begin (or the input if already in business hours)
 * @throws BusinessHoursScheduleError when the schedule has no reachable business time
 */
export function getNextBusinessHoursStart(
  schedule: IBusinessHoursScheduleWithEntries,
  datetime: Date
): Date {
  // 24x7 schedules are always "now"
  if (schedule.is_24x7) {
    return datetime;
  }

  const nextStart = walkBusinessWindows(schedule, datetime, (window) => window.start);
  if (!nextStart) {
    throw unreachableScheduleError(schedule, datetime);
  }
  return nextStart;
}

/**
 * Calculate elapsed business minutes between two datetimes.
 *
 * This is the core calculation for SLA tracking. It counts only the minutes
 * that fall within business hours, excluding holidays.
 *
 * @param schedule - The business hours schedule with entries and holidays
 * @param startTime - Start of the period
 * @param endTime - End of the period
 * @returns Object containing business minutes and current status
 */
export function calculateElapsedBusinessMinutes(
  schedule: IBusinessHoursScheduleWithEntries,
  startTime: Date,
  endTime: Date
): BusinessTimeResult {
  // 24x7 mode: just count all minutes
  if (schedule.is_24x7) {
    const totalMinutes = Math.floor((endTime.getTime() - startTime.getTime()) / 60000);
    return {
      businessMinutes: Math.max(0, totalMinutes),
      isWithinBusinessHours: true
    };
  }

  // Sum the in-hours segments of the span (whole minutes, like the 24x7 path).
  let businessMs = 0;
  if (endTime.getTime() > startTime.getTime()) {
    for (const segment of segmentSpanByBusinessHours(schedule, startTime, endTime)) {
      if (segment.isBusinessHours) {
        businessMs += segment.end.getTime() - segment.start.getTime();
      }
    }
  }
  const businessMinutes = Math.floor(businessMs / 60000);

  const isCurrentlyWithinBusinessHours = isWithinBusinessHours(schedule, endTime);
  const result: BusinessTimeResult = {
    businessMinutes,
    isWithinBusinessHours: isCurrentlyWithinBusinessHours
  };

  if (!isCurrentlyWithinBusinessHours) {
    // Informational only: a schedule with no reachable business time has no
    // next start, so the field stays unset rather than carrying a made-up value.
    const nextStart = walkBusinessWindows(schedule, endTime, (window) => window.start);
    if (nextStart) {
      result.nextBusinessHoursStart = nextStart;
    }
  }

  return result;
}

/**
 * Calculate the deadline datetime given a start time and target minutes.
 *
 * This calculates when a deadline will be reached, accounting for business hours.
 * For example, if start is Friday 4pm and target is 120 minutes, the deadline
 * might be Monday 10am (if business hours are Mon-Fri 8am-5pm).
 *
 * Opening is inclusive and closing exclusive: a target exhausted exactly at
 * closing time is due at that closing time, and a timer started at or after
 * close begins at the next opening.
 *
 * @param schedule - The business hours schedule with entries and holidays
 * @param startTime - When the timer starts
 * @param targetMinutes - Target time in business minutes
 * @returns The deadline datetime
 * @throws BusinessHoursScheduleError when the target is not a finite
 *   non-negative number or the schedule cannot supply enough business time —
 *   a partial calculation is never returned as a deadline
 */
export function calculateDeadline(
  schedule: IBusinessHoursScheduleWithEntries,
  startTime: Date,
  targetMinutes: number
): Date {
  if (!Number.isFinite(targetMinutes) || targetMinutes < 0) {
    throw new BusinessHoursScheduleError(
      `Cannot calculate an SLA deadline for target minutes ${targetMinutes}: expected a finite non-negative number`
    );
  }
  if (Number.isNaN(startTime.getTime())) {
    throw new BusinessHoursScheduleError('Cannot calculate an SLA deadline from an invalid start time');
  }

  // 24x7 mode: just add the minutes
  if (schedule.is_24x7) {
    return new Date(startTime.getTime() + targetMinutes * 60000);
  }

  // Consume whole business windows until the target fits inside one. Every
  // visited window has positive length, so each step makes progress.
  let remainingMs = targetMinutes * 60000;
  const deadline = walkBusinessWindows(schedule, startTime, (window) => {
    const availableMs = window.end.getTime() - window.start.getTime();
    if (remainingMs <= availableMs) {
      return new Date(window.start.getTime() + remainingMs);
    }
    remainingMs -= availableMs;
    return null;
  });

  if (!deadline) {
    throw unreachableScheduleError(schedule, startTime);
  }
  return deadline;
}

/**
 * Get remaining business minutes until a deadline.
 *
 * @param schedule - The business hours schedule with entries and holidays
 * @param deadline - The deadline datetime
 * @param currentTime - Current time (defaults to now)
 * @returns Remaining business minutes (negative if past deadline)
 */
export function getRemainingBusinessMinutes(
  schedule: IBusinessHoursScheduleWithEntries,
  deadline: Date,
  currentTime: Date = new Date()
): number {
  if (currentTime >= deadline) {
    // Past deadline - calculate how much we've exceeded
    const elapsed = calculateElapsedBusinessMinutes(schedule, deadline, currentTime);
    return -elapsed.businessMinutes;
  }

  // Before deadline - calculate remaining
  const remaining = calculateElapsedBusinessMinutes(schedule, currentTime, deadline);
  return remaining.businessMinutes;
}

// ============================================================================
// Helper Functions
// ============================================================================

// The classification helpers (getBusinessWindowForLocalDay, convertToTimezone,
// parseTimeOfDayMinutes, ...) are imported from
// @alga-psa/shared/lib/businessHours/businessHoursSegmentation above — the
// canonical home of the business-hours math (see file header). They were
// previously defined locally; removing the local copies is what keeps a single
// source of truth.

/**
 * Format remaining time as a human-readable string.
 *
 * @param minutes - Remaining minutes (can be negative for overdue)
 * @returns Formatted string like "2h 30m" or "45m" or "1d 4h"
 */
export function formatRemainingTime(minutes: number): string {
  const absMinutes = Math.abs(minutes);
  const isOverdue = minutes < 0;
  const prefix = isOverdue ? '-' : '';

  if (absMinutes < 60) {
    return `${prefix}${absMinutes}m`;
  }

  if (absMinutes < 1440) { // Less than 24 hours
    const hours = Math.floor(absMinutes / 60);
    const mins = absMinutes % 60;
    return mins > 0 ? `${prefix}${hours}h ${mins}m` : `${prefix}${hours}h`;
  }

  // 24 hours or more
  const days = Math.floor(absMinutes / 1440);
  const remainingHours = Math.floor((absMinutes % 1440) / 60);
  return remainingHours > 0 ? `${prefix}${days}d ${remainingHours}h` : `${prefix}${days}d`;
}
