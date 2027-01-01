import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import type { IRole, IUserWithRoles } from '@alga-psa/types';

/**
 * Refusal shape shared with the `permissionError` results of the role actions in
 * @alga-psa/auth and @alga-psa/users (structurally identical in both).
 */
export interface ClientPortalRoleScopeError {
  readonly permissionError: string;
  readonly messageKey: string;
}

function refuse(message: string, messageKey: string): ClientPortalRoleScopeError {
  return { permissionError: message, messageKey };
}

/**
 * Whether a caller may see the full role list (`user:read`), or only the client-portal
 * roles. Shared by both getRoles implementations.
 */
export const CLIENT_ONLY_ROLE_FILTER = { client: true, msp: false } as const;

/**
 * Client-portal callers may only assign/remove client-flagged roles on client
 * users of their own company, and may not hand out a role that grants permissions
 * they do not hold themselves. The role.msp/user_type compatibility checks alone are
 * not sufficient: portal User and Finance roles carry `client:update`, so without a
 * caller-type, client-admin and same-company check any portal user could assign
 * themselves (or users of other companies) the Client Admin role. Internal (MSP)
 * callers are unaffected (RBAC-gated by the callers). Returns an error to propagate,
 * or null when in scope.
 *
 * LEVERAGE: pattern client-portal-role-scope — single policy used by auth policyActions and users roleActions assign/remove
 */
export async function checkClientPortalRoleScope(
  currentUser: IUserWithRoles,
  tenant: string,
  trx: Knex.Transaction,
  targetUser: { user_type?: string; contact_id?: string | null } | undefined,
  role: IRole | undefined,
  options: { checkElevation?: boolean } = {}
): Promise<ClientPortalRoleScopeError | null> {
  if (isMspPrincipalUserType(currentUser.user_type)) {
    return null;
  }

  if (!targetUser || !role) {
    return null; // existence errors are reported by the caller
  }

  if (!role.client) {
    return refuse('Permission denied: Client portal admins may only manage client portal roles.', 'msp/settings:errors.security.permissions.portalRolesOnly');
  }

  const targetError = await checkClientPortalTargetScope(currentUser, tenant, trx, targetUser);
  if (targetError) {
    return targetError;
  }

  const scopedDb = tenantDb(trx, tenant);

  if (options.checkElevation) {
    // No privilege elevation: the role may not grant a permission the caller lacks.
    const callerRoleRows: Array<{ role_id: string }> = await scopedDb.table('user_roles')
      .where({ user_id: currentUser.user_id })
      .select('role_id');
    const callerRoleIds = callerRoleRows.map((r) => r.role_id);
    const [callerPermRows, rolePermRows]: Array<Array<{ permission_id: string }>> = await Promise.all([
      callerRoleIds.length > 0
        ? scopedDb.table('role_permissions').whereIn('role_id', callerRoleIds).select('permission_id')
        : Promise.resolve([]),
      scopedDb.table('role_permissions').where({ role_id: role.role_id }).select('permission_id'),
    ]);
    const callerPerms = new Set(callerPermRows.map((p) => p.permission_id));
    if (rolePermRows.some((p) => !callerPerms.has(p.permission_id))) {
      return refuse('Permission denied: You cannot assign a role that grants permissions you do not have.', 'msp/settings:errors.roles.changePermission');
    }
  }

  return null;
}

/**
 * The target half of the policy above, for callers that check the user on its
 * own: client-portal callers must be a client admin, and may only manage client
 * users of their own company.
 */
export async function checkClientPortalTargetScope(
  currentUser: IUserWithRoles,
  tenant: string,
  trx: Knex.Transaction,
  targetUser: { user_type?: string; contact_id?: string | null } | undefined
): Promise<ClientPortalRoleScopeError | null> {
  if (isMspPrincipalUserType(currentUser.user_type)) {
    return null;
  }

  if (!targetUser) {
    return null; // existence errors are reported by the caller
  }

  if (!isClientUserType(targetUser.user_type)) {
    return refuse('Permission denied: Client portal admins may only manage client portal users.', 'msp/settings:errors.security.permissions.portalUsersOnly');
  }

  if (!currentUser.contact_id) {
    return refuse('Permission denied: Client portal admin access is required.', 'msp/settings:errors.security.permissions.portalAdminRequired');
  }

  const scopedDb = tenantDb(trx, tenant);
  const [actorContact, targetContact] = await Promise.all([
    scopedDb.table('contacts')
      .where({ contact_name_id: currentUser.contact_id })
      .select('client_id', 'is_client_admin')
      .first(),
    targetUser.contact_id
      ? scopedDb.table('contacts')
          .where({ contact_name_id: targetUser.contact_id })
          .select('client_id')
          .first()
      : Promise.resolve(undefined),
  ]);

  if (!actorContact?.is_client_admin || !actorContact.client_id) {
    return refuse('Permission denied: Client portal admin access is required.', 'msp/settings:errors.security.permissions.portalAdminRequired');
  }

  if (!targetContact?.client_id || targetContact.client_id !== actorContact.client_id) {
    return refuse('Permission denied: Cannot manage users for another client.', 'msp/settings:errors.security.permissions.otherClientUsers');
  }

  return null;
}
