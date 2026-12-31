/**
 * Who may change a schedule somebody else owns.
 *
 * The owner, and an MSP Admin. Nobody else — not even another user who can see
 * the same report — because an edit decides what gets mailed under the owner's
 * access, and ownership never transfers on edit.
 *
 * The role check insists on the `msp` flag: the client portal has its own role
 * named 'Admin', and a name-only check would let a portal admin manage MSP
 * staff schedules (the same trap documented on the password-reset flow).
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export async function isMspAdmin(
  knex: Knex | Knex.Transaction,
  tenant: string,
  userId: string,
): Promise<boolean> {
  const db = tenantDb(knex, tenant);
  const query = db.table('user_roles as ur');
  db.tenantJoin(query, 'roles as r', 'ur.role_id', 'r.role_id');
  const row = await query
    .where('ur.user_id', userId)
    .where('r.msp', true)
    .whereRaw('LOWER(r.role_name) = ?', ['admin'])
    .first('ur.user_id');
  return Boolean(row);
}

export async function canManageSchedule(
  knex: Knex | Knex.Transaction,
  tenant: string,
  schedule: { owner_user_id: string },
  user: { user_id: string; user_type?: string },
): Promise<boolean> {
  if (user.user_type && user.user_type !== 'internal') return false;
  if (schedule.owner_user_id === user.user_id) return true;
  return isMspAdmin(knex, tenant, user.user_id);
}
