/**
 * Ad-hoc activity core logic.
 *
 * Plain functions that take an explicit `(user, tenant, …)` identity. They contain the
 * full business logic + permission gates for ad-hoc to-do CRUD and are shared by two
 * callers:
 *   - the web app, via the `withAuth`-wrapped exports in `activityServerActions.ts`
 *     (which resolve the user from the NextAuth session), and
 *   - the v1 REST API, which resolves the user from an API key and calls these `*ForApi`
 *     functions directly under `runWithTenant`.
 *
 * IMPORTANT: this module deliberately has NO `'use server'` directive. These functions
 * are unauthenticated by design (the caller supplies the already-resolved identity), so
 * they must never be registered as client-callable server actions.
 */

import type { Knex } from "knex";
import { createTenantKnex, tenantDb, withTransaction } from "@alga-psa/db";
import {
  scheduleEntryToActivity,
  ScheduleActivity,
  IScheduleEntry,
  IUserWithRoles,
} from "@alga-psa/types";
import { hasPermission } from "@alga-psa/auth";
import { projectStoredScheduleEntryForViewer } from "@alga-psa/scheduling/lib/scheduleReadPipeline";
import { authorizeScheduleEntryMutation } from "@alga-psa/scheduling/lib/scheduleMutationAuthorization";

export interface CreateAdHocActivityInput {
  title: string;
  notes?: string;
  /** Optional ISO timestamps — ad-hoc items may have no scheduled time. */
  scheduledStart?: string | null;
  scheduledEnd?: string | null;
}

export interface UpdateAdHocActivityInput {
  title?: string;
  notes?: string | null;
  /** Optional ISO timestamps. Pass null to clear; omit to leave unchanged. */
  scheduledStart?: string | null;
  scheduledEnd?: string | null;
}

export interface AdHocActivityDetails {
  entry_id: string;
  title: string;
  notes: string | null;
  scheduled_start: string | null;
  scheduled_end: string | null;
  status: string;
  assigned_user_ids: string[];
}

/**
 * Parse an optional ISO timestamp from client input. Returns null for an empty value,
 * a valid Date otherwise, and throws on an unparseable string so we never persist an
 * Invalid Date (which the pg driver would otherwise reject with an opaque error).
 */
function parseOptionalTimestamp(value: string | null | undefined, field: string): Date | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${field}`);
  }
  return date;
}

/**
 * Load the STORED ad-hoc entry with all its assignees. The `work_item_type` filter is on the
 * stored row on purpose: a masked projection of a ticket entry also says `ad_hoc`.
 */
async function loadStoredAdHocEntry(
  conn: Knex | Knex.Transaction,
  tenant: string,
  entryId: string
): Promise<IScheduleEntry> {
  const scopedDb = tenantDb(conn, tenant);
  const entry = await scopedDb.table("schedule_entries")
    .where({ entry_id: entryId, work_item_type: "ad_hoc" })
    .first();
  if (!entry) {
    throw new Error("Ad-hoc item not found");
  }

  const assigned_user_ids: string[] = await scopedDb.table("schedule_entry_assignees")
    .where({ entry_id: entryId })
    .pluck("user_id");

  return { ...entry, assigned_user_ids };
}

/**
 * The ad-hoc entry as `user` may see it, under the same calendar visibility and schedule read
 * scope as the schedule. A private or unreadable entry comes back as the Busy projection; one
 * the viewer has no calendar access to is "not found". As in the activity feed, both
 * user_schedule:update and read_all let the viewer see other users' calendars.
 */
async function loadAdHocEntryForViewer(
  user: IUserWithRoles,
  tenant: string,
  entryId: string
): Promise<IScheduleEntry> {
  const { knex } = await createTenantKnex(tenant);
  const stored = await loadStoredAdHocEntry(knex, tenant, entryId);
  const [canUpdate, canReadAll] = await Promise.all([
    hasPermission(user, "user_schedule", "update", knex),
    hasPermission(user, "user_schedule", "read_all", knex),
  ]);
  const shown = await projectStoredScheduleEntryForViewer(knex, tenant, user, stored, {
    canViewAll: canUpdate || canReadAll,
  });
  if (!shown) {
    throw new Error("Ad-hoc item not found");
  }
  return shown;
}

/**
 * Ensure the caller may change the given ad-hoc entry, using the shared schedule mutation
 * rules. Only user_schedule:update grants edit on other users' entries (read_all does not).
 * An assignee needs no schedule permission for their own item; anyone else needs at least
 * user_schedule:read, the floor `updateScheduleEntry` applies.
 */
async function assertCanModifyAdHoc(
  trx: Knex.Transaction,
  tenant: string,
  entryId: string,
  user: IUserWithRoles,
  action: "update" | "delete"
): Promise<void> {
  const existingEntry = await loadStoredAdHocEntry(trx, tenant, entryId);
  const denied = `Permission denied: cannot ${action === "delete" ? "delete" : "modify"} this ad-hoc item`;

  const isAssignee = existingEntry.assigned_user_ids.includes(user.user_id);
  if (!isAssignee && !(await hasPermission(user, "user_schedule", "read", trx))) {
    throw new Error(denied);
  }

  const authorization = await authorizeScheduleEntryMutation(trx, {
    tenant,
    entryId,
    action,
    principal: user,
    canViewAll: await hasPermission(user, "user_schedule", "update", trx),
    existingEntry,
  });
  if (!authorization.allowed) {
    // The route picks the HTTP status from the message, so don't pass the authorizer's wording on.
    throw new Error(denied);
  }
}

/**
 * Create an ad-hoc item (a schedule entry with work_item_type='ad_hoc', assigned to the
 * given user). Times are optional — an ad-hoc item is a lightweight personal to-do.
 */
export async function createAdHocActivityForApi(
  user: IUserWithRoles,
  tenant: string,
  input: CreateAdHocActivityInput
): Promise<ScheduleActivity> {
  const title = (input?.title || "").trim();
  if (!title) {
    throw new Error("Title is required");
  }

  // Validate optional times up front so a bad value fails with a clear message instead
  // of an opaque driver error at insert time.
  const scheduledStart = parseOptionalTimestamp(input.scheduledStart, "start time");
  const scheduledEnd = parseOptionalTimestamp(input.scheduledEnd, "end time");
  if (scheduledStart && scheduledEnd && scheduledEnd <= scheduledStart) {
    throw new Error("End time must be after start time");
  }

  const { knex } = await createTenantKnex(tenant);

  // Mirror addScheduleEntry's gate: creating your own schedule entry requires at least
  // user_schedule:read. (Assigning to others needs user_schedule:update, but an ad-hoc
  // item is always self-assigned.)
  if (!(await hasPermission(user, "user_schedule", "read", knex))) {
    throw new Error("Permission denied: cannot create ad-hoc items");
  }

  const created = await withTransaction(knex, async (trx) => {
    const scopedDb = tenantDb(trx, tenant);
    const [entry] = await scopedDb.table("schedule_entries")
      .insert({
        tenant,
        title,
        notes: input.notes?.trim() || null,
        work_item_id: null,
        work_item_type: "ad_hoc",
        status: "scheduled",
        scheduled_start: scheduledStart,
        scheduled_end: scheduledEnd,
        recurrence_pattern: null,
        is_recurring: false,
        is_private: false,
      })
      .returning("*");

    await scopedDb.table("schedule_entry_assignees").insert({
      tenant,
      entry_id: entry.entry_id,
      user_id: user.user_id,
    });

    return { ...entry, assigned_user_ids: [user.user_id] };
  });

  return scheduleEntryToActivity(created) as ScheduleActivity;
}

/**
 * Fetch a single ad-hoc item by id, independent of any schedule date window.
 * Used by the detail drawer, which can't locate dateless ad-hoc items through the
 * normal date-ranged schedule fetch.
 */
export async function getAdHocActivityForApi(
  user: IUserWithRoles,
  tenant: string,
  entryId: string
): Promise<AdHocActivityDetails> {
  if (!entryId) {
    throw new Error("Entry id is required");
  }

  const entry = await loadAdHocEntryForViewer(user, tenant, entryId);

  return {
    entry_id: entry.entry_id,
    title: entry.title,
    notes: entry.notes || null,
    scheduled_start: entry.scheduled_start ? new Date(entry.scheduled_start).toISOString() : null,
    scheduled_end: entry.scheduled_end ? new Date(entry.scheduled_end).toISOString() : null,
    status: entry.status,
    assigned_user_ids: entry.assigned_user_ids,
  };
}

/**
 * Fetch a single ad-hoc item by id and render it as a unified `ScheduleActivity` (the same
 * shape returned by the activity list and by `createAdHocActivityForApi`). Used by the v1
 * API to return the fresh resource after an update / done-toggle so the client gets one
 * consistent Activity shape across all ad-hoc endpoints.
 */
export async function getAdHocActivityAsActivityForApi(
  user: IUserWithRoles,
  tenant: string,
  entryId: string
): Promise<ScheduleActivity> {
  if (!entryId) {
    throw new Error("Entry id is required");
  }

  const entry = await loadAdHocEntryForViewer(user, tenant, entryId);
  return scheduleEntryToActivity(entry) as ScheduleActivity;
}

/**
 * Update an ad-hoc item's title, notes and optional start/end times. Times remain
 * optional for ad-hoc items, but when both are supplied the end must be after the
 * start. Who may do this is decided by the shared schedule mutation rules.
 */
export async function updateAdHocActivityForApi(
  user: IUserWithRoles,
  tenant: string,
  entryId: string,
  input: UpdateAdHocActivityInput
): Promise<void> {
  if (!entryId) {
    throw new Error("Entry id is required");
  }

  const start = parseOptionalTimestamp(input.scheduledStart, "start time");
  const end = parseOptionalTimestamp(input.scheduledEnd, "end time");
  if (start && end && end <= start) {
    throw new Error("End time must be after start time");
  }

  const { knex } = await createTenantKnex(tenant);
  await withTransaction(knex, async (trx) => {
    await assertCanModifyAdHoc(trx, tenant, entryId, user, "update");
    const scopedDb = tenantDb(trx, tenant);

    const patch: Record<string, unknown> = { updated_at: trx.fn.now() };
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) {
        throw new Error("Title is required");
      }
      patch.title = title;
    }
    if (input.notes !== undefined) {
      patch.notes = input.notes?.trim() || null;
    }
    if (input.scheduledStart !== undefined) {
      patch.scheduled_start = start;
    }
    if (input.scheduledEnd !== undefined) {
      patch.scheduled_end = end;
    }

    await scopedDb.table("schedule_entries").where({ entry_id: entryId }).update(patch);
  });
}

/**
 * Mark an ad-hoc item Done (status='closed') or not done (status='scheduled').
 * Who may do this is decided by the shared schedule mutation rules.
 */
export async function setAdHocActivityDoneForApi(
  user: IUserWithRoles,
  tenant: string,
  entryId: string,
  done: boolean
): Promise<void> {
  if (!entryId) {
    throw new Error("Entry id is required");
  }

  const { knex } = await createTenantKnex(tenant);
  await withTransaction(knex, async (trx) => {
    await assertCanModifyAdHoc(trx, tenant, entryId, user, "update");
    const scopedDb = tenantDb(trx, tenant);

    await scopedDb.table("schedule_entries")
      .where({ entry_id: entryId })
      .update({ status: done ? "closed" : "scheduled", updated_at: trx.fn.now() });
  });
}

/**
 * Permanently delete an ad-hoc item (and its assignees). Who may do this is decided by the
 * shared schedule mutation rules.
 */
export async function deleteAdHocActivityForApi(
  user: IUserWithRoles,
  tenant: string,
  entryId: string
): Promise<void> {
  if (!entryId) {
    throw new Error("Entry id is required");
  }

  const { knex } = await createTenantKnex(tenant);
  await withTransaction(knex, async (trx) => {
    await assertCanModifyAdHoc(trx, tenant, entryId, user, "delete");
    const scopedDb = tenantDb(trx, tenant);

    await scopedDb.table("schedule_entry_assignees").where({ entry_id: entryId }).delete();
    await scopedDb.table("schedule_entries").where({ entry_id: entryId }).delete();
  });
}
