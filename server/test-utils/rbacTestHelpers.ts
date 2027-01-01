import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

/**
 * Gives `userId` a fresh role (MSP by default) holding exactly `perms` (creating any missing permission rows) and returns the
 * role id, so a suite can remove it again. Use it where the code under test runs RBAC itself, e.g. the contact
 * create command's `contact:create` check, which a real REST or workflow caller has already passed.
 */
export async function grantUserPermissions(
  connection: Knex,
  tenant: string,
  userId: string,
  perms: Array<{ resource: string; action: string }>,
  principal: 'internal' | 'client' = 'internal',
): Promise<string> {
  const msp = principal === 'internal';
  const scopedDb = tenantDb(connection, tenant);
  const roleId = uuidv4();
  await scopedDb.table('roles').insert({
    tenant,
    role_id: roleId,
    role_name: `Test role ${roleId.slice(0, 8)}`,
    description: 'Integration test role',
    msp,
    client: !msp,
    created_at: connection.fn.now(),
    updated_at: connection.fn.now(),
  });
  for (const perm of perms) {
    const existing = await scopedDb.table('permissions')
      .where({ resource: perm.resource, action: perm.action, [msp ? 'msp' : 'client']: true })
      .first('permission_id');
    const permissionId = existing?.permission_id ?? uuidv4();
    if (!existing) {
      await scopedDb.table('permissions').insert({
        tenant,
        permission_id: permissionId,
        resource: perm.resource,
        action: perm.action,
        msp,
        client: !msp,
        created_at: connection.fn.now(),
      });
    }
    await scopedDb.table('role_permissions')
      .insert({ tenant, role_id: roleId, permission_id: permissionId, created_at: connection.fn.now() })
      .onConflict(['tenant', 'role_id', 'permission_id'])
      .ignore();
  }
  await scopedDb.table('user_roles')
    .insert({ tenant, user_id: userId, role_id: roleId, created_at: connection.fn.now() })
    .onConflict(['tenant', 'user_id', 'role_id'])
    .ignore();
  return roleId;
}

/** Removes a role made by `grantUserPermissions` (its user and permission links first). */
export async function revokeTestRole(connection: Knex, tenant: string, roleId: string): Promise<void> {
  const scopedDb = tenantDb(connection, tenant);
  await scopedDb.table('user_roles').where({ role_id: roleId }).delete();
  await scopedDb.table('role_permissions').where({ role_id: roleId }).delete();
  await scopedDb.table('roles').where({ role_id: roleId }).delete();
}
