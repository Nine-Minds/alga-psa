/**
 * When a schedule next fires.
 *
 * The cadence is a calendar rule plus a wall-clock time in the TENANT's zone:
 * "the 1st at 07:00" stays 07:00 across a DST change, and "the 31st" clamps to
 * the last day of a short month rather than skipping it. Both facts come from
 * the shared recurrence engine, which already resolves them that way for
 * recurring tickets, so a schedule and a recurring ticket cannot disagree about
 * what "monthly on the 31st" means.
 */
import {
  listNextOccurrenceDates,
  toLocalDateString,
  toZonedInstant,
  type RecurrenceRule,
  type Weekday,
} from '@alga-psa/shared/lib/recurrence';
import type { ReportScheduleInput, ScheduleRecurrence } from './types';

/** ISO weekday (1 = Monday) to the recurrence engine's weekday token. */
const ISO_WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export function weekdayToken(isoWeekday: number): Weekday {
  const token = ISO_WEEKDAYS[isoWeekday - 1];
  if (!token) throw new Error(`ISO weekday must be 1-7, got ${isoWeekday}`);
  return token;
}

/** The schedule's cadence as a rule the shared engine understands. */
export function toRecurrenceRule(recurrence: ScheduleRecurrence): RecurrenceRule {
  if (recurrence.frequency === 'weekly') {
    return {
      frequency: 'weekly',
      interval: 1,
      weekdays: [weekdayToken(recurrence.weekday)],
      end: { type: 'never' },
    };
  }
  return {
    frequency: 'monthly',
    interval: 1,
    on: { type: 'dayOfMonth', day: recurrence.day },
    end: { type: 'never' },
  };
}

/**
 * How many candidate dates to look at. A weekly or monthly rule produces a
 * candidate at least once a month, so three is already generous: the first may
 * be today with its send time behind us, and the second then always qualifies.
 */
const CANDIDATE_DATES = 3;

/**
 * The first instant strictly after `after` at which `recurrence` fires at
 * `sendTime` in `timeZone`.
 *
 * `after` defaults to now. A send time that falls in a spring-forward gap
 * resolves forward (the engine's 'compatible' disambiguation), so a 02:30
 * schedule still sends on the day the clocks jump.
 */
export function computeNextRunAt(
  recurrence: ScheduleRecurrence,
  sendTime: string,
  timeZone: string,
  after: Date = new Date(),
): Date {
  const rule = toRecurrenceRule(recurrence);
  const from = toLocalDateString(after, timeZone);
  const dates = listNextOccurrenceDates(rule, from, { from, count: CANDIDATE_DATES });
  for (const date of dates) {
    const instant = toZonedInstant(date, sendTime, timeZone);
    if (instant.getTime() > after.getTime()) return instant;
  }
  // Unreachable for the open-ended weekly/monthly rules above; a loud failure
  // beats writing a null next_run_at that silently never fires.
  throw new Error(`No next run for ${recurrence.frequency} schedule at ${sendTime} in ${timeZone}`);
}

/** Whether an edit left the clock alone, so the pending occurrence still stands. */
export function isSameCadence(
  a: Pick<ReportScheduleInput, 'recurrence' | 'sendTime'>,
  b: Pick<ReportScheduleInput, 'recurrence' | 'sendTime'>,
): boolean {
  const day = (recurrence: ScheduleRecurrence) =>
    recurrence.frequency === 'weekly' ? recurrence.weekday : recurrence.day;
  return a.sendTime === b.sendTime
    && a.recurrence.frequency === b.recurrence.frequency
    && day(a.recurrence) === day(b.recurrence);
}

/**
 * The next run after someone edits or resumes a schedule. A day whose
 * occurrence was already handed off is spent: moving the send time later that
 * day must not deliver the same report twice.
 */
export function computeNextRunAfterDispatch(
  recurrence: ScheduleRecurrence,
  sendTime: string,
  timeZone: string,
  lastDispatchedAt: Date | string | null,
  now: Date = new Date(),
): Date {
  const next = computeNextRunAt(recurrence, sendTime, timeZone, now);
  if (!lastDispatchedAt) return next;
  const spentDay = toLocalDateString(new Date(lastDispatchedAt), timeZone);
  // A rule yields one occurrence per date, so the one after `next` is a later day.
  return toLocalDateString(next, timeZone) === spentDay
    ? computeNextRunAt(recurrence, sendTime, timeZone, next)
    : next;
}

/**
 * Reinterpret the pending calendar occurrence in a new tenant timezone.
 * Preserve its local date so a change after this week's delivery cannot pull
 * next week's occurrence back into today and deliver the same report twice.
 * If the new send time has passed, it remains due for the next dispatch tick.
 * Unknown provenance starts a fresh future cadence instead.
 */
export function rebaseNextRunAt(
  recurrence: ScheduleRecurrence,
  sendTime: string,
  timeZone: string,
  now: Date,
  previous: { nextRunAt: Date; timeZone: string | null },
): Date {
  const pendingDayStart = previous.timeZone
    ? toZonedInstant(toLocalDateString(previous.nextRunAt, previous.timeZone), '00:00', timeZone).getTime()
    : null;
  return computeNextRunAt(recurrence, sendTime, timeZone,
    pendingDayStart === null ? now : new Date(pendingDayStart - 1));
}
