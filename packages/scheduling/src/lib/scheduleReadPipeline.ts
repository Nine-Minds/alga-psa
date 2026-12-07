import type { Knex } from 'knex';
import type { IScheduleEntry } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import { createScheduleEntryReadScope } from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import {
  applyEntryAccess,
  buildVisibilityFilter,
  evaluateEntryAccess,
  maskEntry,
  resolveCalendarAccess,
  type CalendarAccess,
} from './calendarAccess';
import { maskEntriesOutsideReadScope, resolveMasterScheduleEntryId } from './scheduleEntryReadMask';

export type ScheduleViewer = SubjectUserInput & {
  user_id: string;
};

export interface ReadScheduleEntriesOptions {
  start: Date;
  end: Date;
  /** True when the viewer holds tenant-wide schedule visibility (`user_schedule:update`, or `read_all` for activity reads). */
  canViewAll: boolean;
  /** Narrow to specific assignees (schedule calendar overlay filter). */
  technicianIds?: string[];
  /** Narrow to specific group calendars (schedule calendar overlay filter). */
  calendarIds?: string[];
  /** Include unassigned appointment requests when narrowing by people/calendars (calendar view for `user_schedule:update`). */
  includeUnassignedAppointments?: boolean;
  /** Narrow to entries assigned to a single target user (activity feeds: assignment filter only, never the visibility principal). */
  assigneeUserId?: string;
  requestCache?: RequestLocalAuthorizationCache;
}

/**
 * Single shared schedule-entry read pipeline for date-windowed reads (calendar, dispatch,
 * and activity feeds).
 *
 * 1. Resolves the viewer's `CalendarAccess`.
 * 2. Loads candidate entries via `ScheduleEntry.getAll` with `buildVisibilityFilter(access)`
 *    (expanding recurring series into virtual occurrences).
 * 3. Applies `applyEntryAccess(candidates, access)` (drops `'none'`, masks `'busy'` including
 *    other users' private entries, annotates `access` and `can_edit`).
 * 4. Applies optional assignment/overlay narrowing.
 * 5. Resolves the viewer's `ScheduleEntryReadScope` once (zero-query fast path when
 *    unrestricted) and runs `maskEntriesOutsideReadScope` against STORED master rows
 *    (`original_entry_id ?? entry_id`) so virtual `_` occurrences inherit their master's mask.
 */
export async function readScheduleEntriesForViewer(
  trx: Knex | Knex.Transaction,
  tenant: string,
  viewer: ScheduleViewer,
  options: ReadScheduleEntriesOptions
): Promise<IScheduleEntry[]> {
  const access = await resolveCalendarAccess(trx, tenant, viewer, options.canViewAll);
  const candidates = await ScheduleEntry.getAll(trx, tenant, options.start, options.end, buildVisibilityFilter(access));
  const visible = applyEntryAccess(candidates, access);

  let shown = visible;
  if (options.assigneeUserId) {
    shown = shown.filter((entry) => entry.assigned_user_ids.includes(options.assigneeUserId!));
  } else {
    const narrowByPeople = Boolean(options.technicianIds && options.technicianIds.length > 0);
    const narrowByCalendars = Boolean(options.calendarIds && options.calendarIds.length > 0);
    if (narrowByPeople || narrowByCalendars) {
      shown = shown.filter(
        (entry) =>
          (narrowByPeople && entry.assigned_user_ids.some((assignedId) => options.technicianIds!.includes(assignedId))) ||
          (narrowByCalendars && Boolean(entry.calendar_id) && options.calendarIds!.includes(entry.calendar_id!)) ||
          (Boolean(options.includeUnassignedAppointments) &&
            entry.assigned_user_ids.length === 0 &&
            entry.work_item_type === 'appointment_request')
      );
    }
  }

  const readScope = await createScheduleEntryReadScope(trx, tenant, viewer, options.requestCache);
  return maskEntriesOutsideReadScope(trx, readScope, shown, access);
}

/**
 * Single shared schedule-entry read pipeline for a single entry by ID.
 * Resolves virtual recurrence occurrence IDs (`<masterId>_<date>`) to their stored master row,
 * evaluates calendar visibility (`evaluateEntryAccess`), and masks entries outside the viewer's
 * stored work-item read scope.
 */
export async function readScheduleEntryByIdForViewer(
  trx: Knex | Knex.Transaction,
  tenant: string,
  viewer: ScheduleViewer,
  entryId: string,
  options: {
    canViewAll: boolean;
    requestCache?: RequestLocalAuthorizationCache;
    access?: CalendarAccess;
  }
): Promise<IScheduleEntry | null> {
  const masterId = resolveMasterScheduleEntryId(entryId);
  const scopedDb = tenantDb(trx, tenant);

  const entry = await scopedDb
    .table('schedule_entries')
    .where({ entry_id: masterId })
    .first();
  if (!entry) return null;

  const assignees = (await scopedDb
    .table('schedule_entry_assignees')
    .where({ entry_id: masterId })
    .select('user_id')) as Array<{ user_id: string }>;

  const scheduleEntry: IScheduleEntry = {
    ...entry,
    assigned_user_ids: assignees.map((a) => a.user_id),
  };

  return projectStoredScheduleEntryForViewer(trx, tenant, viewer, scheduleEntry, options);
}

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
 * Viewer-aware reader for dateless/non-recurring `ad_hoc` schedule entries assigned to
 * `targetUserId` (used by the user-activities feed). Routes through the same calendar visibility
 * (`applyEntryAccess`) and work-item/direct schedule read-scope masking (`maskEntriesOutsideReadScope`)
 * as windowed schedule reads so another user's private ad-hoc items and closed-baseline /
 * direct-rule-restricted ad-hoc entries are masked as Busy.
 */
export async function readAdHocScheduleEntriesForViewer(
  trx: Knex | Knex.Transaction,
  tenant: string,
  viewer: ScheduleViewer,
  targetUserId: string,
  options: {
    canViewAll: boolean;
    requestCache?: RequestLocalAuthorizationCache;
  }
): Promise<IScheduleEntry[]> {
  const scopedDb = tenantDb(trx, tenant);
  const rows = await scopedDb
    .tenantJoin(
      scopedDb.table('schedule_entries as se'),
      'schedule_entry_assignees as sea',
      'se.entry_id',
      'sea.entry_id'
    )
    .andWhere('se.work_item_type', 'ad_hoc')
    .andWhere('sea.user_id', targetUserId)
    .whereNull('se.original_entry_id')
    .andWhere(function () {
      this.where('se.is_recurring', false).orWhereNull('se.is_recurring');
    })
    .select('se.*');

  if (rows.length === 0) return [];

  const entryIds = rows.map((r: any) => r.entry_id);
  const assigneeRows = (await scopedDb
    .table('schedule_entry_assignees')
    .whereIn('entry_id', entryIds)
    .select('entry_id', 'user_id')) as Array<{ entry_id: string; user_id: string }>;
  const assigneesByEntry = new Map<string, string[]>();
  for (const a of assigneeRows) {
    const list = assigneesByEntry.get(a.entry_id) ?? [];
    list.push(a.user_id);
    assigneesByEntry.set(a.entry_id, list);
  }

  const candidates: IScheduleEntry[] = rows.map((r: any) => ({
    ...r,
    assigned_user_ids: assigneesByEntry.get(r.entry_id) ?? [targetUserId],
  }));

  const access = await resolveCalendarAccess(trx, tenant, viewer, options.canViewAll);
  const visible = applyEntryAccess(candidates, access).filter((entry) =>
    entry.assigned_user_ids.includes(targetUserId)
  );
  if (visible.length === 0) return [];

  const readScope = await createScheduleEntryReadScope(trx, tenant, viewer, options.requestCache);
  return maskEntriesOutsideReadScope(trx, readScope, visible, access);
}
