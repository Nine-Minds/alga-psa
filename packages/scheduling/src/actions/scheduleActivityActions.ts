'use server';

import type { IScheduleEntry } from '@alga-psa/types';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import { getScheduleActivityEntriesForUser } from './scheduleActivityCore';
import {
  permissionError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

/**
 * Fetch schedule entries (with recurrence/virtual-occurrence expansion) for the
 * user-activities dashboard.
 *
 * This action owns ScheduleEntry model access on behalf of `@alga-psa/user-activities`,
 * so that feature package never imports the schedule model (which lives in
 * `@alga-psa/shared`). It is the schedule-domain equivalent of the cross-feature
 * `getConsolidatedTicketData` / `getTaskWithDetails` seams the dashboard already uses.
 *
 * Viewer-aware masked semantics (shared with `getScheduleEntries` via `readScheduleEntriesForViewer`):
 * - The authenticated caller (`user`) is always the visibility and read-scope principal;
 *   `targetUserId` is only an assignment filter (self is allowed; viewing another user
 *   requires `user_schedule:update` OR `user_schedule:read_all`).
 * - Returns only entries assigned to `targetUserId`. Unassigned `appointment_request`
 *   entries (empty assignee list) are therefore excluded.
 * - Full calendar privacy and stored work-item read-scope masking apply to every call,
 *   including the self case: entries whose stored work item is outside the caller's read
 *   scope and another user's private entries are returned as Busy blocks (`title: 'Busy'`,
 *   empty notes, null work item). For recurring series, the decision is made on the stored
 *   master row and applied to every expanded virtual occurrence.
 *
 * Date-windowed by [start, end]; dateless ad-hoc items are surfaced through the matching
 * viewer-aware ad-hoc reader (`getAdHocActivityEntriesForUser`).
 */
export const getScheduleActivityEntries = withAuth(async (
  user,
  { tenant },
  targetUserId: string,
  start: Date,
  end: Date
): Promise<IScheduleEntry[] | ActionPermissionError> => {
  let canViewAll = false;
  if (targetUserId !== user.user_id) {
    const { knex } = await createTenantKnex();
    const [canUpdate, canReadAll] = await Promise.all([
      hasPermission(user, 'user_schedule', 'update', knex),
      hasPermission(user, 'user_schedule', 'read_all', knex),
    ]);
    if (!canUpdate && !canReadAll) {
      return permissionError("Permission denied: cannot view another user's schedule activities", 'msp/schedule:errors.activities.otherUserForbidden');
    }
    canViewAll = true;
  }

  // Pass the authenticated viewer into the shared viewer-aware schedule read pipeline
  // so calendar privacy and stored work-item read-scope masking apply to both self and cross-user reads.
  return getScheduleActivityEntriesForUser(tenant, targetUserId, start, end, user, { canViewAll });
});
