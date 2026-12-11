import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
import type { IScheduleEntry } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { generateOccurrences, MAX_CALENDAR_RECURRENCE_WORK, MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, RecurrenceOccurrenceLimitError, ScheduleReadLimitError, validateCalendarRange } from '@alga-psa/shared/utils/recurrenceUtils';
import { createScheduleReadCursor, readScheduleReadCursor, type ScheduleReadPosition } from '@alga-psa/shared/utils/scheduleReadCursor';
import { getRelevantScheduleHolidays } from '@alga-psa/shared/utils/scheduleHolidayRead';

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
 * Bounded page reader. Its cursor is scoped to tenant, user, and range and can
 * resume within a recurring master without repeating an occurrence.
 */
export interface ScheduleActivityPage { entries: IScheduleEntry[]; hasMore: boolean; nextCursor: string | null }

export async function getScheduleActivityEntriesPageForUser(
  tenant: string,
  targetUserId: string,
  start: Date,
  end: Date,
  afterEntryId?: string,
): Promise<ScheduleActivityPage> {
  let range: ReturnType<typeof validateCalendarRange>;
  try { range = validateCalendarRange(start, end); }
  catch (error) { throw new ScheduleActivityReadIncompleteError(error instanceof Error ? error.message : 'Invalid schedule activity range.'); }
  const scope = ['activities', tenant, targetUserId, range.start.toISOString(), range.end.toISOString()];
  let position: ScheduleReadPosition | null;
  try { position = readScheduleReadCursor(afterEntryId, scope); }
  catch (error) { throw new ScheduleActivityReadIncompleteError(error instanceof Error ? error.message : 'Invalid schedule continuation.'); }
  const { knex } = await createTenantKnex(tenant);
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    let candidates: Awaited<ReturnType<typeof ScheduleEntry.getCalendarCandidates>>;
    try {
      candidates = await ScheduleEntry.getCalendarCandidates(trx, tenant, {
        start: range.start, end: range.end, technicianIds: [targetUserId],
        afterEntryId: position?.occurrenceStart === undefined && !position?.resumeCandidate ? position?.entryId : undefined,
        resumeEntryId: position?.occurrenceStart === undefined && position?.resumeCandidate ? position.entryId : position?.occurrenceStart !== undefined ? position.entryId : undefined,
        includeUnassignedAppointmentRequests: false, limit: 500,
      });
    } catch (error) {
      if (error instanceof ScheduleReadLimitError) throw new ScheduleActivityReadIncompleteError(error.message);
      throw error;
    }
    const needsHolidays = candidates.entries.some(candidate => candidate.is_recurring && candidate.recurrence_pattern);
    const holidayStart = needsHolidays ? new Date(candidates.entries.reduce((earliest, candidate) => {
      if (!candidate.is_recurring || !candidate.recurrence_pattern) return earliest;
      const duration = new Date(candidate.scheduled_end).getTime() - new Date(candidate.scheduled_start).getTime();
      return Number.isFinite(duration) && duration > 0 ? Math.min(earliest, range.start.getTime() - duration) : earliest;
    }, range.start.getTime())) : range.start;
    const holidays = needsHolidays ? await getRelevantScheduleHolidays((tenantDb(trx, tenant) as any).table('holidays'), holidayStart, range.end) : [];
    const budget = { remaining: MAX_CALENDAR_RECURRENCE_WORK };
    const result: IScheduleEntry[] = [];
    let nextPosition: ScheduleReadPosition | null = null;
    let more = false;
    for (let candidateIndex = 0; candidateIndex < candidates.entries.length; candidateIndex++) {
      const candidate = candidates.entries[candidateIndex];
      if (candidate.is_recurring && budget.remaining < MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER) {
        nextPosition = { entryId: candidate.entry_id, resumeCandidate: true }; more = true; break;
      }
      const duration = new Date(candidate.scheduled_end).getTime() - new Date(candidate.scheduled_start).getTime();
      let occurrences: Date[];
      if (!candidate.is_recurring || !candidate.recurrence_pattern) occurrences = [new Date(candidate.scheduled_start)];
      else {
        if (budget.remaining < MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER) throw new ScheduleActivityReadIncompleteError('Schedule activity results are incomplete because the recurrence work limit was reached.');
        const masterBudget = { remaining: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER };
        const pattern = typeof candidate.recurrence_pattern === 'string' ? JSON.parse(candidate.recurrence_pattern) : candidate.recurrence_pattern;
        try {
        const resumeAt = position?.entryId === candidate.entry_id ? position.occurrenceStart : undefined;
        occurrences = generateOccurrences({ ...candidate, recurrence_pattern: pattern },
            new Date(Math.max(range.start.getTime() - duration, new Date(candidate.scheduled_start).getTime(), resumeAt ?? -8640000000000000)), range.end,
            { holidays, includeMaster: true, maxOccurrences: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, workBudget: masterBudget });
        if (resumeAt !== undefined) occurrences = occurrences.filter(value => value.getTime() > resumeAt);
        } catch (error) {
          throw new ScheduleActivityReadIncompleteError(error instanceof RecurrenceOccurrenceLimitError ? 'Schedule activity recurrence work limit reached.' : error instanceof Error ? error.message : 'Schedule activity recurrence work limit reached.');
        }
        budget.remaining -= MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER - masterBudget.remaining;
      }
      for (let occurrenceIndex = 0; occurrenceIndex < occurrences.length; occurrenceIndex++) {
        const occurrence = occurrences[occurrenceIndex];
        const endAt = new Date(occurrence.getTime() + Math.max(duration, 0));
        if (occurrence >= range.end || endAt <= range.start) continue;
        if (candidate.is_recurring) result.push({ ...candidate, entry_id: `${candidate.entry_id}_${occurrence.getTime()}`,
          original_entry_id: candidate.entry_id, scheduled_start: occurrence, scheduled_end: endAt });
        else result.push(candidate);
        if (result.length >= MAX_SCHEDULE_ACTIVITY_RESULTS) {
          more = occurrenceIndex < occurrences.length - 1 || candidateIndex < candidates.entries.length - 1 || candidates.hasMore;
          if (more) nextPosition = occurrenceIndex < occurrences.length - 1
            ? { entryId: candidate.entry_id, occurrenceStart: occurrence.getTime() }
            : candidateIndex < candidates.entries.length - 1
              ? { entryId: candidates.entries[candidateIndex + 1].entry_id, resumeCandidate: true }
              : { entryId: candidate.entry_id };
          break;
        }
      }
      if (result.length >= MAX_SCHEDULE_ACTIVITY_RESULTS) break;
      nextPosition = { entryId: candidate.entry_id };
    }
    if (candidates.hasMore && result.length < MAX_SCHEDULE_ACTIVITY_RESULTS && !more) more = true;
    if (more && !nextPosition && candidates.entries.length) nextPosition = { entryId: candidates.entries[candidates.entries.length - 1].entry_id };
    return { entries: result, hasMore: more, nextCursor: more && nextPosition
      ? createScheduleReadCursor(scope, nextPosition, { kind: 'activity-range', start: range.start.toISOString(), end: range.end.toISOString() })
      : null };
  });
}

/** Compatibility array reader for legacy callers that cannot resume. */
export async function getScheduleActivityEntriesForUser(tenant: string, targetUserId: string, start: Date, end: Date): Promise<IScheduleEntry[]> {
  const page = await getScheduleActivityEntriesPageForUser(tenant, targetUserId, start, end);
  if (page.hasMore) throw new ScheduleActivityReadIncompleteError('Schedule activity results are incomplete; use continuation or narrow the date range.');
  return page.entries;
}
