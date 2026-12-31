/**
 * Who may change a stored schedule entry from the activities surfaces (ad-hoc items and the
 * generic status / assignment actions).
 *
 * Deliberately has NO `'use server'` directive: it trusts the identity it is given.
 */

import type { Knex } from "knex";
import type { IScheduleEntry, IUserWithRoles } from "@alga-psa/types";
import { hasPermission } from "@alga-psa/auth";
import { authorizeScheduleEntryMutation } from "@alga-psa/scheduling/lib/scheduleMutationAuthorization";

/**
 * Ensure the caller may change the given entry, using the shared schedule mutation rules. Only
 * user_schedule:update grants edit on other users' entries (read_all does not). An assignee
 * needs no schedule permission for their own entry; anyone else needs at least
 * user_schedule:read, the floor `updateScheduleEntry` applies.
 *
 * Call inside the transaction that writes, with `existingEntry` loaded by the id being written.
 */
export async function assertCanModifyScheduleEntry(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  existingEntry: IScheduleEntry,
  options: {
    action: "update" | "delete";
    /** The "Permission denied: …" message to throw; REST picks the HTTP status from it. */
    denied: string;
    proposed?: { assigned_user_ids?: string[] };
  }
): Promise<void> {
  const isAssignee = existingEntry.assigned_user_ids.includes(user.user_id);
  if (!isAssignee && !(await hasPermission(user, "user_schedule", "read", trx))) {
    throw new Error(options.denied);
  }

  const authorization = await authorizeScheduleEntryMutation(trx, {
    tenant,
    entryId: existingEntry.entry_id,
    action: options.action,
    principal: user,
    canViewAll: await hasPermission(user, "user_schedule", "update", trx),
    existingEntry,
    proposed: options.proposed,
  });
  if (!authorization.allowed) {
    throw new Error(options.denied);
  }
}
