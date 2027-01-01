import type { Knex } from 'knex';
import User from '@alga-psa/db/models/user';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { isPermissionSubset } from './permissionSubset';

export class MspRoleGrantDeniedError extends Error {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN';
}

/**
 * Resolve grants from tenant-owned role data and prevent an actor from giving
 * an MSP account permissions the actor does not effectively hold.
 */
export async function assertMspRoleGrantsWithinActorPermissions(
  actorUserId: string,
  tenant: string,
  db: Knex | Knex.Transaction,
  roleIds: readonly string[],
  targetUserId?: string,
): Promise<void> {
  if (roleIds.length === 0) return;

  const scopedDb = tenantDb(db, tenant);
  const currentRoles = targetUserId
    ? new Set(await scopedDb.table('user_roles').where({ user_id: targetUserId }).pluck('role_id'))
    : new Set<string>();
  const newRoleIds = [...new Set(roleIds)].filter((id) => !currentRoles.has(id));
  if (newRoleIds.length === 0) return;

  const roles = await scopedDb.table('roles')
    .whereIn('role_id', newRoleIds)
    .select('role_id', 'msp');
  if (roles.length !== newRoleIds.length) {
    throw new Error('Invalid role');
  }
  const mspRoleIds = roles.filter((role) => role.msp).map((role) => role.role_id);
  if (mspRoleIds.length === 0) return;

  const actor = actorUserId && await scopedDb.table('users')
    .where({ user_id: actorUserId, is_inactive: false })
    .first('user_type');
  if (!actor || !isMspPrincipalUserType(actor.user_type)) {
    throw new MspRoleGrantDeniedError('Permission denied: MSP role grants require an active MSP principal');
  }
  const actorRoles = await User.getUserRolesWithPermissions(db, actorUserId, tenant);
  const actorPermissions = new Set(
    actorRoles
      .filter((role) => role.msp)
      .flatMap((role) => role.permissions
        .filter((permission) => permission.msp)
        .map((permission) => `${permission.resource}:${permission.action}`)),
  );

  const targetPermissionQuery = scopedDb.table('role_permissions as rp')
    .whereIn('rp.role_id', mspRoleIds)
    .where('p.msp', true)
    .select('rp.role_id', 'p.resource', 'p.action');
  scopedDb.tenantJoin(targetPermissionQuery, 'permissions as p', 'rp.permission_id', 'p.permission_id');
  const targetPermissionRows = await targetPermissionQuery;

  const targetPermissionKeys = targetPermissionRows.map(
    (permission) => `${permission.resource}:${permission.action}`,
  );
  if (!isPermissionSubset(targetPermissionKeys, actorPermissions)) {
    throw new MspRoleGrantDeniedError('Permission denied: Cannot assign an MSP role with permissions you do not hold');
  }
}
