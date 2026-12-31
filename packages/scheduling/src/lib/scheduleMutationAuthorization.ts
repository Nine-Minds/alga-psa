import type { Knex } from 'knex';
import type { IScheduleEntry } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import {
  createScheduleEntryReadScope,
  unreadableScheduleEntryIds,
  type ScheduleEntryReadScope,
} from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import {
  assertEditableGroupCalendar,
  canAssignUser,
  evaluateEntryAccess,
  resolveCalendarAccess,
  type CalendarAccess,
} from './calendarAccess';
import { resolveMasterScheduleEntryId } from './scheduleEntryReadMask';
import type { ScheduleViewer } from './scheduleReadPipeline';

export type ScheduleMutationAction = 'update' | 'delete';

export type ScheduleMutationDenyCode =
  | 'NOT_FOUND'
  | 'PRIVATE_ENTRY'
  | 'ARCHIVED_CALENDAR'
  | 'PERMISSION_DENIED'
  | 'MASKED_ENTRY'
  | 'ASSIGNEE_DENIED'
  | 'CALENDAR_DENIED';

export type ScheduleMutationAuthorizationResult =
  | {
      allowed: true;
      masterEntryId: string;
      existingEntry: IScheduleEntry;
      access: CalendarAccess;
      readScope: ScheduleEntryReadScope;
      code?: undefined;
      error?: undefined;
      isPrivateError?: undefined;
    }
  | {
      allowed: false;
      code: ScheduleMutationDenyCode;
      error: string;
      isPrivateError?: boolean;
      masterEntryId: string;
      existingEntry?: IScheduleEntry;
      access?: CalendarAccess;
      readScope?: undefined;
    };

export interface AuthorizeScheduleEntryMutationInput {
  tenant: string;
  entryId: string;
  action: ScheduleMutationAction;
  principal: ScheduleViewer;
  /** True when the principal holds global schedule edit authority (`user_schedule:update`). */
  canViewAll: boolean;
  /** Pre-resolved CalendarAccess (e.g., from inbound calendar sync). */
  access?: CalendarAccess;
  /** Pre-loaded stored master entry (optional; loaded inside `trx` if omitted). */
  existingEntry?: IScheduleEntry;
  /** Proposed mutation fields to check against assignee and target-calendar rules. */
  proposed?: {
    assigned_user_ids?: string[];
    calendar_id?: string | null;
  };
  /** When true (e.g., inbound calendar sync), reject mutations to entries on archived group calendars even for managers. */
  rejectArchivedCalendar?: boolean;
  requestCache?: RequestLocalAuthorizationCache;
}

/**
 * Single transaction-scoped mutation authorization for schedule entries, shared by
 * `updateScheduleEntry` (native and delegated), `deleteScheduleEntry`, sibling by-id
 * schedule mutations, and EE inbound calendar sync (`CalendarSyncService`).
 *
 * Evaluates on the STORED master entry, derived from `entryId` alone (resolving virtual `_`
 * recurrence occurrence IDs), so the row checked is always the row the caller goes on to write:
 *  1. Master entry existence.
 *  2. Private-entry rule (private personal entries may only be mutated by their sole assignee).
 *  3. Optional archived-calendar freeze check (for inbound sync and conflict resolution).
 *  4. Calendar edit access (`evaluateEntryAccess(...).canEdit`).
 *  5. Stored work-item read scope (`createScheduleEntryReadScope` / `unreadableScheduleEntryIds`):
 *     an entry masked as Busy to this principal is immutable.
 *  6. For updates: `canAssignUser` for every ADDED assignee, and `assertEditableGroupCalendar`
 *     when moving onto a (different) group calendar.
 */
export async function authorizeScheduleEntryMutation(
  trx: Knex | Knex.Transaction,
  input: AuthorizeScheduleEntryMutationInput
): Promise<ScheduleMutationAuthorizationResult> {
  const { tenant, action, principal, canViewAll, proposed, requestCache } = input;
  const masterEntryId = resolveMasterScheduleEntryId(input.entryId);

  const existingEntry = input.existingEntry ?? (await ScheduleEntry.get(trx, tenant, masterEntryId));
  if (!existingEntry) {
    return {
      allowed: false,
      code: 'NOT_FOUND',
      error: 'Schedule entry not found.',
      masterEntryId,
    };
  }

  const isPrivateEntry =
    action === 'delete'
      ? Boolean(existingEntry.is_private)
      : Boolean(existingEntry.is_private) && !existingEntry.calendar_id;
  const isSoleAssignee =
    existingEntry.assigned_user_ids.length === 1 &&
    existingEntry.assigned_user_ids[0] === principal.user_id;

  if (isPrivateEntry && !isSoleAssignee) {
    return {
      allowed: false,
      code: 'PRIVATE_ENTRY',
      isPrivateError: true,
      error:
        action === 'delete'
          ? 'This is a private entry. Only the creator can delete it.'
          : 'Permission denied to edit a private schedule entry.',
      masterEntryId,
      existingEntry,
    };
  }

  if (input.rejectArchivedCalendar && existingEntry.calendar_id) {
    const calendar = await tenantDb(trx, tenant)
      .table('calendars')
      .where({ calendar_id: existingEntry.calendar_id })
      .first('is_archived');
    if (calendar?.is_archived) {
      return {
        allowed: false,
        code: 'ARCHIVED_CALENDAR',
        error: 'Calendar is archived and read-only.',
        masterEntryId,
        existingEntry,
      };
    }
  }

  const access = input.access ?? (await resolveCalendarAccess(trx, tenant, principal, canViewAll));
  const decision = evaluateEntryAccess(existingEntry, access);
  if (decision.access === 'none' || !decision.canEdit) {
    return {
      allowed: false,
      code: 'PERMISSION_DENIED',
      error:
        action === 'delete'
          ? 'Permission denied to delete this schedule entry.'
          : 'Permission denied to update this schedule entry.',
      masterEntryId,
      existingEntry,
      access,
    };
  }

  // Stored work-item read scope: an entry the read path masks as Busy cannot be mutated.
  const readScope = await createScheduleEntryReadScope(trx, tenant, principal, requestCache);
  if (readScope.restricted) {
    const unreadable = await unreadableScheduleEntryIds(trx, readScope, [masterEntryId]);
    if (unreadable.has(masterEntryId)) {
      return {
        allowed: false,
        code: 'MASKED_ENTRY',
        error:
          action === 'delete'
            ? 'Permission denied to delete this schedule entry.'
            : 'Permission denied to update this schedule entry.',
        masterEntryId,
        existingEntry,
        access,
      };
    }
  }

  if (action === 'update' && proposed) {
    if (proposed.assigned_user_ids) {
      const addedAssignees = proposed.assigned_user_ids.filter(
        (id) => !existingEntry.assigned_user_ids.includes(id)
      );
      if (addedAssignees.some((id) => !canAssignUser(id, access))) {
        return {
          allowed: false,
          code: 'ASSIGNEE_DENIED',
          error: 'Permission denied to assign schedule entries to other users.',
          masterEntryId,
          existingEntry,
          access,
        };
      }
    }

    if (proposed.calendar_id !== undefined) {
      const targetCalendarId = proposed.calendar_id || null;
      if (targetCalendarId && targetCalendarId !== existingEntry.calendar_id) {
        const calendarError = await assertEditableGroupCalendar(trx, tenant, targetCalendarId, access);
        if (calendarError) {
          return {
            allowed: false,
            code: 'CALENDAR_DENIED',
            error: calendarError,
            masterEntryId,
            existingEntry,
            access,
          };
        }
      }
    }
  }

  return {
    allowed: true,
    masterEntryId,
    existingEntry,
    access,
    readScope,
  };
}
