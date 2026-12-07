import type { IScheduleEntry, IUser } from '@alga-psa/types';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import type { Knex } from 'knex';
import {
  readAdHocScheduleEntriesForViewer,
  readScheduleEntriesForViewer,
  type ScheduleViewer,
} from '../lib/scheduleReadPipeline';

export interface ScheduleActivityReadOptions {
  /** Pre-computed tenant-wide view capability (`user_schedule:update || user_schedule:read_all`). */
  canViewAll?: boolean;
  /** Shared per-request authorization cache so tenant probes and subjects resolve once. */
  requestCache?: RequestLocalAuthorizationCache;
}

async function resolveActivityCanViewAll(
  trx: Knex.Transaction,
  tenant: string,
  viewer: ScheduleViewer,
  targetUserId: string,
  explicitCanViewAll?: boolean
): Promise<boolean> {
  if (explicitCanViewAll !== undefined) return explicitCanViewAll;
  if (viewer.user_id === targetUserId) return false;
  const userWithTenant = {
    user_id: viewer.user_id,
    user_type: viewer.user_type ?? 'internal',
    tenant,
  } as IUser;
  const [canUpdate, canReadAll] = await Promise.all([
    hasPermission(userWithTenant, 'user_schedule', 'update', trx),
    hasPermission(userWithTenant, 'user_schedule', 'read_all', trx),
  ]);
  return canUpdate || canReadAll;
}

function normalizeViewer(viewer: ScheduleViewer | undefined, targetUserId: string): ScheduleViewer {
  if (viewer && viewer.user_id) return viewer;
  return { user_id: targetUserId, user_type: 'internal' };
}

/**
 * Identity-explicit, viewer-aware core for the user-activities schedule fetch.
 *
 * Fetches date-windowed schedule entries assigned to `targetUserId` (with recurrence/virtual-
 * occurrence expansion via the ScheduleEntry model) through the single shared viewer-aware
 * schedule read pipeline (`readScheduleEntriesForViewer`):
 *  - `viewer` is always the visibility and work-item read-scope principal.
 *  - `targetUserId` is strictly an assignment filter.
 *  - Private entries assigned to another user are masked to Busy even for `user_schedule:update` /
 *    `read_all` viewers.
 *  - Entries whose stored work item is outside the viewer's read scope are masked to Busy (including
 *    for the assignee themselves, and across all virtual `_` occurrences of a masked master).
 *
 * Deliberately NOT `'use server'` and NOT `withAuth`-wrapped so both web actions and API-key
 * callers (`/api/v1/activities`) pass their resolved authenticated viewer explicitly.
 */
export async function getScheduleActivityEntriesForUser(
  tenant: string,
  targetUserId: string,
  start: Date,
  end: Date,
  viewer?: ScheduleViewer,
  options: ScheduleActivityReadOptions = {}
): Promise<IScheduleEntry[]> {
  const effectiveViewer = normalizeViewer(viewer, targetUserId);
  const { knex } = await createTenantKnex(tenant);
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const canViewAll = await resolveActivityCanViewAll(
      trx,
      tenant,
      effectiveViewer,
      targetUserId,
      options.canViewAll
    );
    return readScheduleEntriesForViewer(trx, tenant, effectiveViewer, {
      start,
      end,
      canViewAll,
      assigneeUserId: targetUserId,
      requestCache: options.requestCache,
    });
  });
}

/**
 * Identity-explicit, viewer-aware core for dateless/non-recurring `ad_hoc` schedule entries
 * assigned to `targetUserId`. Routes through the same calendar-visibility and work-item/direct
 * schedule read-scope masking pipeline as windowed entries (`readAdHocScheduleEntriesForViewer`).
 */
export async function getAdHocActivityEntriesForUser(
  tenant: string,
  targetUserId: string,
  viewer?: ScheduleViewer,
  options: ScheduleActivityReadOptions = {}
): Promise<IScheduleEntry[]> {
  const effectiveViewer = normalizeViewer(viewer, targetUserId);
  const { knex } = await createTenantKnex(tenant);
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const canViewAll = await resolveActivityCanViewAll(
      trx,
      tenant,
      effectiveViewer,
      targetUserId,
      options.canViewAll
    );
    return readAdHocScheduleEntriesForViewer(trx, tenant, effectiveViewer, targetUserId, {
      canViewAll,
      requestCache: options.requestCache,
    });
  });
}
