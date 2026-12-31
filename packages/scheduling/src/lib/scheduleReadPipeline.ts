import type { Knex } from 'knex';
import type { IScheduleEntry } from '@alga-psa/types';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import { createScheduleEntryReadScope } from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import {
  applyEntryAccess,
  evaluateEntryAccess,
  maskEntry,
  resolveCalendarAccess,
  type CalendarAccess,
} from './calendarAccess';
import { maskEntriesOutsideReadScope } from './scheduleEntryReadMask';

export type ScheduleViewer = SubjectUserInput & {
  user_id: string;
};

/**
 * Project an already-loaded stored `IScheduleEntry` (with full `assigned_user_ids`) for `viewer`,
 * applying calendar visibility and stored work-item read-scope masking identically to
 * `getScheduleEntryById`. Returns `null` when calendar access is `'none'`.
 */
export async function projectStoredScheduleEntryForViewer(
  trx: Knex | Knex.Transaction,
  tenant: string,
  viewer: ScheduleViewer,
  storedEntry: IScheduleEntry,
  options: {
    canViewAll: boolean;
    requestCache?: RequestLocalAuthorizationCache;
    access?: CalendarAccess;
  }
): Promise<IScheduleEntry | null> {
  const access = options.access ?? (await resolveCalendarAccess(trx, tenant, viewer, options.canViewAll));
  const decision = evaluateEntryAccess(storedEntry, access);
  if (decision.access === 'none') return null;

  const shown: IScheduleEntry =
    decision.access === 'busy'
      ? maskEntry(storedEntry, access)
      : { ...storedEntry, access: 'full', can_edit: decision.canEdit };

  const readScope = await createScheduleEntryReadScope(trx, tenant, viewer, options.requestCache);
  const [masked] = await maskEntriesOutsideReadScope(trx, readScope, [shown], access);
  return masked;
}

/**
 * Project entries a bounded reader already selected: calendar visibility (`applyEntryAccess`), then
 * the stored work-item read scope (decided on master rows, so virtual occurrences inherit).
 */
export async function projectScheduleEntriesForViewer(
  trx: Knex | Knex.Transaction,
  tenant: string,
  viewer: ScheduleViewer,
  entries: IScheduleEntry[],
  options: {
    canViewAll: boolean;
    requestCache?: RequestLocalAuthorizationCache;
  }
): Promise<IScheduleEntry[]> {
  const access = await resolveCalendarAccess(trx, tenant, viewer, options.canViewAll);
  const visible = applyEntryAccess(entries, access);
  if (visible.length === 0) return [];
  const readScope = await createScheduleEntryReadScope(trx, tenant, viewer, options.requestCache);
  return maskEntriesOutsideReadScope(trx, readScope, visible, access);
}
