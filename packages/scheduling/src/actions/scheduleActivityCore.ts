import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
import type { IScheduleEntry } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { generateOccurrences, MAX_CALENDAR_RECURRENCE_WORK, MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, RecurrenceOccurrenceLimitError, ScheduleReadLimitError, validateCalendarRange } from '@alga-psa/shared/utils/recurrenceUtils';

export const MAX_SCHEDULE_ACTIVITY_RESULTS = 2000;

export class ScheduleActivityReadIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleActivityReadIncompleteError';
  }
}

/**
 * Identity-explicit core for the user-activities schedule fetch.
 *
 * Fetches a user's date-windowed schedule entries. Technician eligibility is applied
 * during bounded candidate selection before recurrence expansion.
 *
 * Deliberately NOT `'use server'` and NOT `withAuth`-wrapped: it performs NO auth or
 * permission check — the CALLER is responsible for gating. This is the key difference from
 * `getScheduleActivityEntries`, whose `withAuth` wrapper resolves the user from the NextAuth
 * session (which is null under API-key auth), so the v1 REST API could not use it — every
 * schedule + ad-hoc item silently vanished from the mobile activities list.
 *
 * Callers and how they gate:
 *  - the `withAuth` web wrapper `getScheduleActivityEntries`, which does the self/other
 *    permission check, then delegates here, and
 *  - the user-activities aggregation, which gates `targetUserId` up front via
 *    `resolveActivityTarget` (user_schedule:update / read_all) before fanning out.
 *
 * This legacy array interface cannot carry a cursor. It therefore fails clearly if
 * bounded candidate, recurrence, holiday, or output work would leave results incomplete.
 */
export async function getScheduleActivityEntriesForUser(
  tenant: string,
  targetUserId: string,
  start: Date,
  end: Date,
): Promise<IScheduleEntry[]> {
  let range: ReturnType<typeof validateCalendarRange>;
  try { range = validateCalendarRange(start, end); }
  catch (error) { throw new ScheduleActivityReadIncompleteError(error instanceof Error ? error.message : 'Invalid schedule activity range.'); }
  const { knex } = await createTenantKnex(tenant);
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    let candidates: Awaited<ReturnType<typeof ScheduleEntry.getCalendarCandidates>>;
    try {
      candidates = await ScheduleEntry.getCalendarCandidates(trx, tenant, {
        start: range.start, end: range.end, technicianIds: [targetUserId],
        includeUnassignedAppointmentRequests: false, limit: 500,
      });
    } catch (error) {
      if (error instanceof ScheduleReadLimitError) throw new ScheduleActivityReadIncompleteError(error.message);
      throw error;
    }
    if (candidates.hasMore) throw new ScheduleActivityReadIncompleteError('Schedule activity results are incomplete; narrow the date range and retry.');
    const holidayRows = await (tenantDb(trx, tenant) as any).table('holidays').whereNull('schedule_id')
      .orderBy('holiday_id').limit(501).select('*');
    if (holidayRows.length > 500) throw new ScheduleActivityReadIncompleteError('Schedule activity holiday results exceeded the work limit.');
    const holidays = holidayRows.map((holiday: any) => ({ ...holiday,
      holiday_date: holiday.holiday_date instanceof Date ? holiday.holiday_date.toISOString().slice(0, 10) : holiday.holiday_date }));
    const budget = { remaining: MAX_CALENDAR_RECURRENCE_WORK };
    const result: IScheduleEntry[] = [];
    for (const candidate of candidates.entries) {
      const duration = new Date(candidate.scheduled_end).getTime() - new Date(candidate.scheduled_start).getTime();
      let occurrences: Date[];
      if (!candidate.is_recurring || !candidate.recurrence_pattern) occurrences = [new Date(candidate.scheduled_start)];
      else {
        if (budget.remaining < MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER) throw new ScheduleActivityReadIncompleteError('Schedule activity results are incomplete because the recurrence work limit was reached.');
        const masterBudget = { remaining: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER };
        const pattern = typeof candidate.recurrence_pattern === 'string' ? JSON.parse(candidate.recurrence_pattern) : candidate.recurrence_pattern;
        try {
          occurrences = generateOccurrences({ ...candidate, recurrence_pattern: pattern },
            new Date(Math.max(range.start.getTime() - duration, new Date(candidate.scheduled_start).getTime(), -8640000000000000)), range.end,
            { holidays, includeMaster: true, maxOccurrences: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, workBudget: masterBudget });
        } catch (error) {
          throw new ScheduleActivityReadIncompleteError(error instanceof RecurrenceOccurrenceLimitError ? 'Schedule activity recurrence work limit reached.' : error instanceof Error ? error.message : 'Schedule activity recurrence work limit reached.');
        }
        budget.remaining -= MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER - masterBudget.remaining;
      }
      for (const occurrence of occurrences) {
        const endAt = new Date(occurrence.getTime() + Math.max(duration, 0));
        if (occurrence >= range.end || endAt <= range.start) continue;
        if (candidate.is_recurring) result.push({ ...candidate, entry_id: `${candidate.entry_id}_${occurrence.getTime()}`,
          original_entry_id: candidate.entry_id, scheduled_start: occurrence, scheduled_end: endAt });
        else result.push(candidate);
        if (result.length > MAX_SCHEDULE_ACTIVITY_RESULTS) throw new ScheduleActivityReadIncompleteError('Schedule activity results are incomplete because the output limit was reached.');
      }
    }
    return result;
  });
}
