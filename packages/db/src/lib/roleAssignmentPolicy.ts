import type { Knex } from 'knex';
import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import User from '../models/user';
import { runWithTenant } from './tenant';
import { tenantDb } from './tenantDb';

/**
 * Shared role-assignment authorization policy (mechanism D).
 *
 * Every role-set mutation (policyActions.assignRoleToUser, roleActions.assignRoleToUser,
 * UserService.assignRoles) decides through `authorizeRoleAssignment`:
 *
 *  - `security_settings:update` holders may assign any role (they can already edit role
 *    permissions, so this grants nothing further);
 *  - everyone else (delegated assignment) needs `user:update` — or `client:update` when
 *    every role being added is a pure client-portal role — AND every role being added must
 *    have effective permissions that are a subset of the actor's own. A user can therefore
 *    never raise their own (or anyone's) authority above what they already hold, which
 *    rejects the "user:update-only user assigns themselves MSP Admin" escalation;
 *  - exception: an MSP principal's keys only cover MSP-flagged permissions, so the subset
 *    check is skipped for PURE client-portal roles (client && !msp) when the holder is an MSP
 *    principal. This lets MSP staff with `user:update` / `client:update` manage contacts'
 *    portal roles. MSP roles, mixed roles and every role assigned by a client user stay
 *    subset-checked; client users never get the exemption.
 *
 * The subject is the effective user plus, for act-as API calls, the via principal; BOTH must
 * satisfy the policy (same intersection semantics as hasApiContextPermission).
 */

export interface RoleAssignmentSubject {
  userId: string;
  viaPrincipalUserId?: string | null;
}

export type RoleAssignmentDecision =
  | { allowed: true }
  | { allowed: false; reason: 'permission_denied' | 'exceeds_authority'; roleId?: string; subjectUserId?: string };

interface Holder {
  keys: Set<string>;
  isMspPrincipal: boolean;
}

async function loadHolder(trx: Knex | Knex.Transaction, tenant: string, userId: string): Promise<Holder | null> {
  const user = await tenantDb(trx, tenant).table('users').where({ user_id: userId }).first();
  // An unknown or inactive user holds nothing.
  if (!user || user.is_inactive) return null;
  const roles = await runWithTenant(tenant, () => User.getUserRolesWithPermissions(trx, userId));
  const isClient = isClientUserType(user.user_type);
  const isMsp = isMspPrincipalUserType(user.user_type);
  const keys = new Set<string>();
  for (const role of roles) {
    if (isClient && !role.client) continue;
    if (!isClient && !(isMsp && role.msp)) continue;
    for (const p of role.permissions) {
      if (!p?.resource) continue;
      if (isClient && !p.client) continue;
      if (!isClient && !(isMsp && p.msp)) continue;
      keys.add(`${p.resource}:${p.action}`);
    }
  }
  return { keys, isMspPrincipal: isMsp };
}

async function decideForSubject(
  trx: Knex | Knex.Transaction,
  tenant: string,
  subjectUserId: string,
  addedRoles: Array<{ role_id: string; msp?: boolean; client?: boolean }>,
  rolePermissionKeys: Map<string, Set<string>>,
): Promise<RoleAssignmentDecision> {
  const holder = await loadHolder(trx, tenant, subjectUserId);
  if (!holder) return { allowed: false, reason: 'permission_denied', subjectUserId };
  if (holder.keys.has('security_settings:update')) return { allowed: true };

  const allPureClient = addedRoles.length > 0 && addedRoles.every((r) => r.client && !r.msp);
  const canDelegate =
    holder.keys.has('user:update') || (allPureClient && holder.keys.has('client:update'));
  if (!canDelegate) return { allowed: false, reason: 'permission_denied', subjectUserId };

  for (const role of addedRoles) {
    // MSP principals' keys exclude client-only permissions, so pure client roles are exempt.
    if (holder.isMspPrincipal && role.client && !role.msp) continue;
    const needed = rolePermissionKeys.get(role.role_id) ?? new Set<string>();
    for (const key of needed) {
      if (!holder.keys.has(key)) {
        return { allowed: false, reason: 'exceeds_authority', roleId: role.role_id, subjectUserId };
      }
    }
  }
  return { allowed: true };
}

/**
 * Decide whether `subject` may add `addedRoleIds` to `targetUserId`. Roles the target already
 * holds should be filtered out by the caller (nothing is added).
 */
export async function authorizeRoleAssignment(
  trx: Knex | Knex.Transaction,
  tenant: string,
  subject: RoleAssignmentSubject,
  addedRoleIds: string[],
): Promise<RoleAssignmentDecision> {
  const ids = Array.from(new Set(addedRoleIds));
  const db = tenantDb(trx, tenant);
  const roles: Array<{ role_id: string; msp?: boolean; client?: boolean }> = ids.length
    ? await db.table('roles').whereIn('role_id', ids).select('role_id', 'msp', 'client')
    : [];

  const rolePermissionKeys = new Map<string, Set<string>>();
  for (const id of ids) rolePermissionKeys.set(id, new Set());
  if (ids.length) {
    const query = db.table('role_permissions').whereIn('role_permissions.role_id', ids);
    db.tenantJoin(query, 'permissions', 'role_permissions.permission_id', 'permissions.permission_id');
    const rows: Array<{ role_id: string; resource: string; action: string }> = await query.select(
      'role_permissions.role_id as role_id',
      'permissions.resource as resource',
      'permissions.action as action',
    );
    for (const r of rows) rolePermissionKeys.get(r.role_id)?.add(`${r.resource}:${r.action}`);
  }

  const subjects = [subject.userId];
  if (subject.viaPrincipalUserId && subject.viaPrincipalUserId !== subject.userId) {
    subjects.push(subject.viaPrincipalUserId);
  }
  for (const userId of subjects) {
    const decision = await decideForSubject(trx, tenant, userId, roles, rolePermissionKeys);
    if (!decision.allowed) return decision;
  }
  return { allowed: true };
}

/**
 * Which of `roles` the caller may be shown / may pick from. Holders of `security_settings:read`
 * or `:update` manage roles and see all of them. MSP principals holding `user:update` or
 * `client:update` also see every pure client-portal role (client && !msp). Everything else
 * (MSP roles, mixed roles, and all roles for client users) is limited to roles whose effective
 * permissions are a subset of the caller's own, so ids of privileged roles are not handed out.
 */
export async function filterRolesVisibleToUser<T extends { role_id: string }>(
  trx: Knex | Knex.Transaction,
  tenant: string,
  userId: string,
  roles: T[],
): Promise<T[]> {
  const holder = await loadHolder(trx, tenant, userId);
  if (!holder) return [];
  if (holder.keys.has('security_settings:read') || holder.keys.has('security_settings:update')) return roles;
  const ids = roles.map((r) => r.role_id);
  if (!ids.length) return [];
  const db = tenantDb(trx, tenant);
  const exemptPureClient = new Set<string>();
  if (holder.isMspPrincipal && (holder.keys.has('user:update') || holder.keys.has('client:update'))) {
    const flags: Array<{ role_id: string; msp?: boolean; client?: boolean }> = await db
      .table('roles')
      .whereIn('role_id', ids)
      .select('role_id', 'msp', 'client');
    for (const f of flags) if (f.client && !f.msp) exemptPureClient.add(f.role_id);
  }
  const query = db.table('role_permissions').whereIn('role_permissions.role_id', ids);
  db.tenantJoin(query, 'permissions', 'role_permissions.permission_id', 'permissions.permission_id');
  const rows: Array<{ role_id: string; resource: string; action: string }> = await query.select(
    'role_permissions.role_id as role_id',
    'permissions.resource as resource',
    'permissions.action as action',
  );
  const exceeds = new Set<string>();
  for (const r of rows) {
    if (exemptPureClient.has(r.role_id)) continue;
    if (!holder.keys.has(`${r.resource}:${r.action}`)) exceeds.add(r.role_id);
  }
  return roles.filter((r) => !exceeds.has(r.role_id));
}
