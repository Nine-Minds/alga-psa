'use server'

import { lockClientPortalMutations, syncContactClientAdminFlagsForRole } from '@alga-psa/db';
import { getRoleAssignmentViolation, isManagedRoleOwnershipError, ManagedRoleOwnershipError, isMspPrincipalUserType, MANAGED_ROLE_ERROR_LOCALE_KEY } from '@alga-psa/types';
import { IPermission, IRole, IPolicy, IUserRole, IUserWithRoles, ICondition, DeletionValidationResult } from '@alga-psa/types';
import { ITicket } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { PolicyEngine } from '../lib/policy/PolicyEngine';
import { USER_ATTRIBUTES, TICKET_ATTRIBUTES } from '../lib/attributes/EntityAttributes';
import { authorizeRoleAssignment, filterRolesVisibleToUser, addUserRoles, assertSeatTechnicianWrite, assertUserRoleFloor, createTenantKnex, isSeatTechnicianGuardError, isUserRoleFloorRejected, removeUserRoles, tenantDb, withTransaction, type UserRoleFloorViolation } from '@alga-psa/db';
import { Knex } from 'knex';
import { withAuth } from '../lib/withAuth';
import { isManagedRole } from '../lib/managedRoles';
import { filterPermissionsByServedCapabilities, filterRolesByServedCapabilities, omitManagedRoles } from '../lib/permissionCapabilities';
import { hasPermission } from '../lib/rbac';
import { assertSecuritySettingsPermission } from '../lib/securitySettingsPermission';
import { isBuiltInRoleName } from '../lib/policy/builtInRoles';
import { deleteEntityWithValidation } from '@alga-psa/core/server';

const policyEngine = new PolicyEngine();

export interface AuthActionPermissionError {
  readonly permissionError: string;
  readonly messageKey?: string;
  readonly messageParams?: Record<string, string | number>;
}

export interface AuthActionMessageError {
  readonly actionError: string;
  readonly messageKey?: string;
  readonly messageParams?: Record<string, string | number>;
}

export type AuthActionError = AuthActionPermissionError | AuthActionMessageError;

function permissionError(message: string, messageKey?: string): AuthActionPermissionError {
  return { permissionError: message, ...(messageKey ? { messageKey } : {}) };
}

function actionError(message: string, messageKey?: string, messageParams?: Record<string, string | number>): AuthActionMessageError {
  return {
    actionError: message,
    ...(messageKey ? { messageKey } : {}),
    ...(messageParams ? { messageParams } : {}),
  };
}

function isAuthActionError(value: unknown): value is AuthActionError {
  return (
    typeof value === 'object' &&
    value !== null &&
    (
      (typeof (value as { permissionError?: unknown }).permissionError === 'string') ||
      (typeof (value as { actionError?: unknown }).actionError === 'string')
    )
  );
}

function authActionErrorFrom(error: unknown): AuthActionError | null {
  if (isAuthActionError(error)) {
    return error;
  }

  // A capability-owned role: its definition, grants and membership are not general administration.
  // LEVERAGE: pattern managed-role-error-mapping — each action module maps the guard's refusal to its own error shape (policyActions, users roleActions, userActions)
  if (isManagedRoleOwnershipError(error)) {
    return actionError(error.message, MANAGED_ROLE_ERROR_LOCALE_KEY);
  }

  if (error instanceof Error) {
    const message = error.message;
    if (message.startsWith('Permission denied') || message === 'user is not logged in') {
      return permissionError(message);
    }
    if (message === 'Role not found') {
      return actionError('Role not found. Refresh the role list and try again.', 'msp/settings:errors.roles.roleNotFound');
    }
    if (message === 'User not found') {
      return actionError('User not found. Refresh the user list and try again.', 'msp/settings:errors.roles.userNotFound');
    }
    if (message === 'Ticket not found') {
      return actionError('Ticket not found. Refresh the ticket and try again.', 'msp/settings:errors.security.ticketNotFound');
    }
    if (message === 'Role or permission not found for this tenant') {
      return actionError('Role or permission not found. Refresh the permissions list and try again.', 'msp/settings:errors.security.roleNotFound');
    }
  }

  const dbError = error as { code?: string; column?: string; constraint?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected role, permission, or policy values is invalid. Please refresh and try again.', 'msp/settings:errors.security.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required security field: ${dbError.column}.`,
          'msp/settings:errors.security.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required security field.', 'msp/settings:errors.security.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('One of the selected security records no longer exists. Please refresh and try again.', 'msp/settings:errors.security.referenceMissing');
  }
  if (dbError?.code === '23505') {
    if (dbError.constraint?.includes('role_permissions')) {
      return actionError('That permission is already assigned to this role.', 'msp/settings:errors.security.permissionAlreadyAssigned');
    }
    return actionError('A security record with these details already exists.', 'msp/settings:errors.security.duplicate');
  }

  return null;
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

/**
 * Client-portal callers may only assign/remove client-flagged roles on client
 * users of their own company. The role.msp/user_type compatibility checks
 * alone are not sufficient: the client portal 'Admin' role holds
 * client-flagged 'user:update'/'client:update' permissions, and without a
 * caller-type + same-company check a portal admin could re-role MSP staff or
 * users of other companies. Internal callers are unaffected (RBAC-gated by
 * the callers). Returns an error to propagate, or null when in scope.
 */
async function checkClientPortalRoleScope(
  currentUser: IUserWithRoles,
  tenant: string,
  trx: Knex.Transaction,
  targetUser: { user_type?: string; contact_id?: string | null } | undefined,
  role: IRole | undefined
): Promise<AuthActionError | null> {
  if (isMspPrincipalUserType(currentUser.user_type)) {
    return null;
  }

  if (!targetUser || !role) {
    return null; // existence errors are reported by the caller
  }

  if (!role.client) {
    return permissionError('Permission denied: Client portal admins may only manage client portal roles.', 'msp/settings:errors.security.permissions.portalRolesOnly');
  }

  if (!isClientUserType(targetUser.user_type)) {
    return permissionError('Permission denied: Client portal admins may only manage client portal users.', 'msp/settings:errors.security.permissions.portalUsersOnly');
  }

  if (!currentUser.contact_id) {
    return permissionError('Permission denied: Client portal admin access is required.', 'msp/settings:errors.security.permissions.portalAdminRequired');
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
    return permissionError('Permission denied: Client portal admin access is required.', 'msp/settings:errors.security.permissions.portalAdminRequired');
  }

  if (!targetContact?.client_id || targetContact.client_id !== actorContact.client_id) {
    return permissionError('Permission denied: Cannot manage users for another client.', 'msp/settings:errors.security.permissions.otherClientUsers');
  }

  return null;
}

/**
 * Role-floor refusals are reported in the caller's own namespace: a client
 * portal admin never sees msp/settings copy.
 */
function userRoleFloorActionError(
  currentUser: IUserWithRoles,
  violation: UserRoleFloorViolation,
  message: string
): AuthActionMessageError {
  const namespace = isClientUserType(currentUser.user_type) ? 'client-portal:errors' : 'msp/settings:errors';
  const key = violation === 'last_msp_admin' ? 'roles.lastMspAdmin' : 'roles.lastRole';
  return actionError(message, `${namespace}.${key}`);
}

// Role actions
export const createRole = withAuth(async (user, { tenant }, roleName: string, description: string, msp: boolean = true, client: boolean = false): Promise<IRole | AuthActionError> => {
  try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
        await assertSecuritySettingsPermission(user, 'create', trx);
        await lockClientPortalMutations(trx, tenant);
        const name = typeof roleName === 'string' ? roleName.trim() : '';
        if (!name) {
            return actionError('Role name is required.', 'msp/settings:errors.roles.nameRequired');
        }
        // Built-in names are reserved: the real MSP Admin is identified by system_role_key, and a
        // look-alike role must not be creatable (alga-2026-0003730).
        if (isBuiltInRoleName(name)) {
            return actionError('Built-in role names are reserved.', 'msp/settings:errors.roles.builtInReserved');
        }
        // Names are unique per portal: MSP "Admin" and client-portal "Admin" coexist.
        const duplicate = await tenantScopedTable(trx, 'roles', tenant)
            .whereRaw('LOWER(role_name) = ?', [name.toLowerCase()])
            .andWhere((portals) => {
                if (msp) portals.orWhere('msp', true);
                if (client) portals.orWhere('client', true);
            })
            // A managed role's identity is refused by the write-admission guard (managedRole message).
            .whereNull('managed_by')
            .first();
        if (duplicate) {
            return actionError(
                `A role named "${name}" already exists for this portal.`,
                'msp/settings:errors.roles.duplicateName',
                { name }
            );
        }
        // system_role_key is never taken from the caller: custom roles are always keyless.
        const [role] = await tenantScopedTable(trx, 'roles', tenant).insert({
            role_name: name,
            description,
            tenant,
            msp,
            client
        }).returning('*');
        return role;
    });
  } catch (error) {
    const expected = authActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateRole = withAuth(async (
  user,
  { tenant },
  roleId: string,
  changes: { role_name?: string; description?: string }
): Promise<IRole | AuthActionError> => {
  try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
        await assertSecuritySettingsPermission(user, 'update', trx);
        await lockClientPortalMutations(trx, tenant);
        const existing = await tenantScopedTable(trx, 'roles', tenant)
            .where({ role_id: roleId })
            .first();
        if (!existing) {
            return actionError('Role not found. Refresh the role list and try again.', 'msp/settings:errors.roles.roleNotFound');
        }

        const update: Partial<Pick<IRole, 'role_name' | 'description'>> = {};
        const roleName = changes.role_name?.trim();
        if (roleName !== undefined && roleName !== existing.role_name) {
            if (!roleName) {
                return actionError('Role name is required.', 'msp/settings:errors.roles.nameRequired');
            }
            if (existing.system_role_key || isBuiltInRoleName(existing.role_name)) {
                return actionError('Built-in roles cannot be renamed.', 'msp/settings:errors.roles.builtInRename');
            }
            // The new name must not be a reserved built-in name either (no look-alike via rename).
            if (isBuiltInRoleName(roleName)) {
                return actionError('Built-in role names are reserved.', 'msp/settings:errors.roles.builtInReserved');
            }
            // Names are unique per portal: MSP "Admin" and client-portal "Admin" coexist.
            const duplicate = await tenantScopedTable(trx, 'roles', tenant)
                .whereNot({ role_id: roleId })
                .whereRaw('LOWER(role_name) = ?', [roleName.toLowerCase()])
                .andWhere((portals) => {
                    if (existing.msp) portals.orWhere('msp', true);
                    if (existing.client) portals.orWhere('client', true);
                })
                .first();
            if (duplicate) {
                return actionError(
                    `A role named "${roleName}" already exists for this portal.`,
                    'msp/settings:errors.roles.duplicateName',
                    { name: roleName }
                );
            }
            update.role_name = roleName;
        }
        if (changes.description !== undefined) {
            update.description = changes.description.trim();
        }
        if (Object.keys(update).length === 0) {
            return existing;
        }

        const [updatedRole] = await tenantScopedTable(trx, 'roles', tenant)
            .where({ role_id: roleId })
            .update(update)
            .returning('*');
        await syncContactClientAdminFlagsForRole(trx, tenant, roleId);
        return updatedRole;
    });
  } catch (error) {
    const expected = authActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteRole = withAuth(async (
  user,
  { tenant },
  roleId: string
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> => {
  try {
    const { knex: db } = await createTenantKnex();

    await assertSecuritySettingsPermission(user, 'delete', db);

    const role = await tenantScopedTable(db, 'roles', tenant)
      .where({ role_id: roleId })
      .first();

    if (!role) {
      return {
        success: false,
        canDelete: false,
        code: 'NOT_FOUND',
        message: 'Role not found',
        dependencies: [],
        alternatives: []
      };
    }

    // A capability-owned role has no delete path here; answer before validation, as the guard would refuse the delete.
    if (isManagedRole(role)) {
      return {
        success: false,
        canDelete: false,
        code: 'PERMISSION_DENIED',
        message: new ManagedRoleOwnershipError('MANAGED_ROLE_DEFINITION', role.managed_by).message,
        dependencies: [],
        alternatives: []
      };
    }

    if (role.system_role_key || role.role_name.toLowerCase() === 'admin') {
      return {
        success: false,
        canDelete: false,
        code: 'PERMISSION_DENIED',
        message: role.system_role_key ? 'System roles cannot be deleted' : 'Admin roles cannot be deleted',
        dependencies: [],
        alternatives: []
      };
    }

    const result = await deleteEntityWithValidation('role', roleId, db, tenant, async (trx, tenantId) => {
      // Clean up child records owned by the role
      await tenantScopedTable(trx, 'role_permissions', tenantId).where({ role_id: roleId }).del();

      await tenantScopedTable(trx, 'roles', tenantId).where({ role_id: roleId }).del();
    });

    return {
      ...result,
      success: result.deleted === true,
      deleted: result.deleted
    };
  } catch (error) {
    const expected = authActionErrorFrom(error);
    const isPermission = !!expected && 'permissionError' in expected;
    const message = expected
      ? ('permissionError' in expected ? expected.permissionError : expected.actionError)
      : error instanceof Error ? error.message : 'Failed to delete role';
    return {
      success: false,
      canDelete: false,
      code: isPermission ? 'PERMISSION_DENIED' : 'VALIDATION_FAILED',
      message,
      dependencies: [],
      alternatives: []
    };
  }
});

const ROLE_LIST_COLUMNS = ['role_id', 'role_name', 'description', 'tenant', 'msp', 'client', 'managed_by', 'system_role_key'] as const;

/**
 * The roles an administrator may edit or assign by hand: every ordinary role. A capability-owned
 * role (`managed_by`) is never offered here, served or not; see `getInspectableRoles`.
 * Privileged roles are not listed to callers who could not hold or assign them.
 */
export const getRoles = withAuth(async (user, { tenant }): Promise<IRole[]> => {
    const { knex: db } = await createTenantKnex();
    const roles = await withTransaction(db, async (trx: Knex.Transaction) => {
        const all = await tenantScopedTable(trx, 'roles', tenant).select(...ROLE_LIST_COLUMNS);
        return filterRolesVisibleToUser<IRole>(trx, tenant, user.user_id, all as IRole[]);
    });
    return omitManagedRoles(roles);
});

/**
 * The roles an administrator may inspect: every ordinary role, plus a capability-owned role
 * (marked by `managed_by`, to be shown read-only) in tenants served for its capability. Never
 * feed this to a picker or an editable list.
 */
export const getInspectableRoles = withAuth(async (user, { tenant }): Promise<IRole[]> => {
    const { knex: db } = await createTenantKnex();
    const roles = await withTransaction(db, async (trx: Knex.Transaction) => {
        const all = await tenantScopedTable(trx, 'roles', tenant).select(...ROLE_LIST_COLUMNS);
        return filterRolesVisibleToUser<IRole>(trx, tenant, user.user_id, all as IRole[]);
    });
    return filterRolesByServedCapabilities(tenant, roles);
});

// Role-Permission actions
export const assignPermissionToRole = withAuth(async (user, { tenant }, roleId: string, permissionId: string): Promise<void | AuthActionError> => {
    try {
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {

        await assertSecuritySettingsPermission(user, 'update', trx);

        // First, verify both the role and permission exist for this tenant
        const [role, permission] = await Promise.all([
            tenantScopedTable(trx, 'roles', tenant).where({ role_id: roleId }).first(),
            tenantScopedTable(trx, 'permissions', tenant).where({ permission_id: permissionId }).first()
        ]);

        if (!role || !permission) {
            return actionError('Role or permission not found. Refresh the permissions list and try again.', 'msp/settings:errors.security.roleNotFound');
        }

        // Then insert the role permission
        await tenantScopedTable(trx, 'role_permissions', tenant)
            .insert({
                role_id: roleId,
                permission_id: permissionId,
                tenant
            })
            .onConflict(['role_id', 'permission_id', 'tenant'])
              .ignore();
        });
    } catch (error) {
        console.error('Error assigning permission to role:', error);
        const expected = authActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const removePermissionFromRole = withAuth(async (user, { tenant }, roleId: string, permissionId: string): Promise<void | AuthActionError> => {
    try {
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
        await assertSecuritySettingsPermission(user, 'update', trx);
        const [role, permission] = await Promise.all([
            tenantScopedTable(trx, 'roles', tenant).where({ role_id: roleId }).first(),
            tenantScopedTable(trx, 'permissions', tenant).where({ permission_id: permissionId }).first()
        ]);

        if (!role || !permission) {
            return actionError('Role or permission not found. Refresh the permissions list and try again.', 'msp/settings:errors.security.roleNotFound');
        }

        await tenantScopedTable(trx, 'role_permissions', tenant)
            .where({
                role_id: roleId,
                permission_id: permissionId
            })
              .del();
        });
    } catch (error) {
        console.error('Error removing permission from role:', error);
        const expected = authActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

// User-Role actions
export const assignRoleToUser = withAuth(async (currentUser, { tenant }, userId: string, roleId: string): Promise<IUserRole | AuthActionError> => {
    try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
        // Validate that the role and user exist and are compatible
        const [user, role] = await Promise.all([
            tenantScopedTable(trx, 'users', tenant).where({ user_id: userId }).first(),
            tenantScopedTable(trx, 'roles', tenant).where({ role_id: roleId }).first()
        ]);

        // Authorization: assigning an MSP role requires 'user:update'.
        // Pure client-portal roles may also be managed with 'client:update'
        // (mirrors the client/contact portal admin model).
        const canUpdateUsers = await hasPermission(currentUser, 'user', 'update', trx);
        const canManageClientRole = role?.client && !role?.msp
            ? await hasPermission(currentUser, 'client', 'update', trx)
            : false;
        const canAssignAsSecurityAdmin = !canUpdateUsers && !canManageClientRole
            ? await hasPermission(currentUser, 'security_settings', 'update', trx)
            : false;
        if (!canUpdateUsers && !canManageClientRole && !canAssignAsSecurityAdmin) {
            return permissionError('Permission denied: You do not have permission to change user roles.', 'msp/settings:errors.roles.changePermission');
        }

        if (!user) {
            return actionError('User not found. Refresh the user list and try again.', 'msp/settings:errors.roles.userNotFound');
        }

        if (!role) {
            return actionError('Role not found. Refresh the role list and try again.', 'msp/settings:errors.roles.roleNotFound');
        }

        // Shared role-assignment policy: security_settings:update, or delegated assignment of
        // roles whose permissions are a subset of the caller's own (no self-elevation).
        const assignment = await authorizeRoleAssignment(trx, tenant, { userId: currentUser.user_id }, [roleId]);
        if (!assignment.allowed) {
            return permissionError('Permission denied: You cannot assign a role with more access than you hold.', 'msp/settings:errors.roles.changePermission');
        }

        // Client-portal callers: only client-flagged roles on client users of
        // their own company. Internal callers are unaffected.
        const clientScopeError = await checkClientPortalRoleScope(currentUser, tenant, trx, user, role);
        if (clientScopeError) {
            return clientScopeError;
        }

        // Validate role compatibility based on user type
        // LEVERAGE: pattern role-assignment-user-type — same decision in policyActions.assignRoleToUser and users roleActions.assignRoleToUser
        const roleViolation = getRoleAssignmentViolation(user.user_type, role);
        if (roleViolation === 'portal_role_on_msp_user') {
            return actionError('Cannot assign a client portal role to an MSP user.', 'msp/settings:errors.roles.portalRoleOnMspUser');
        }

        if (roleViolation === 'msp_role_on_portal_user') {
            return actionError('Cannot assign an MSP role to a client portal user.', 'msp/settings:errors.roles.mspRoleOnPortalUser');
        }

        // A live seat technician holds the seat role and no other. No message key: the refusal has no locale string yet.
        try {
            await assertSeatTechnicianWrite(trx, tenant, [userId], { roleIds: [roleId] });
        } catch (error) {
            if (isSeatTechnicianGuardError(error)) return actionError(error.message);
            throw error;
        }

        // The shared write re-derives contacts.is_client_admin from the role set
        // in this transaction (client users only).
        // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
        const [userRole] = await addUserRoles(trx, tenant, userId, [roleId]);

        return userRole;
    });
    } catch (error) {
        const expected = authActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const removeRoleFromUser = withAuth(async (currentUser, { tenant }, userId: string, roleId: string): Promise<void | AuthActionError> => {
    try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
        const role = await tenantScopedTable(trx, 'roles', tenant).where({ role_id: roleId }).first();

        // Authorization mirrors assignRoleToUser: removing an MSP role requires
        // 'user:update'; pure client-portal roles may also use 'client:update'.
        const canUpdateUsers = await hasPermission(currentUser, 'user', 'update', trx);
        const canManageClientRole = role?.client && !role?.msp
            ? await hasPermission(currentUser, 'client', 'update', trx)
            : false;
        if (!canUpdateUsers && !canManageClientRole) {
            return permissionError('Permission denied: You do not have permission to change user roles.', 'msp/settings:errors.roles.changePermission');
        }

        if (!role) {
            return actionError('Role not found. Refresh the role list and try again.', 'msp/settings:errors.roles.roleNotFound');
        }

        // Client-portal callers: only client-flagged roles on client users of
        // their own company. Internal callers are unaffected.
        const targetUser = currentUser.user_type === 'client'
            ? await tenantScopedTable(trx, 'users', tenant).where({ user_id: userId }).first()
            : undefined;
        const clientScopeError = await checkClientPortalRoleScope(currentUser, tenant, trx, targetUser, role);
        if (clientScopeError) {
            return clientScopeError;
        }

        // LEVERAGE: pattern user-role-floor — the same guard runs in users roleActions.removeRoleFromUser and every other role/user write path
        const floor = await assertUserRoleFloor(trx, tenant, { kind: 'remove_roles', userId, roleIds: [roleId] });
        if (isUserRoleFloorRejected(floor)) {
            return userRoleFloorActionError(currentUser, floor.violation, floor.message);
        }

        // The shared write re-derives contacts.is_client_admin from what is left
        // in this transaction (client users only).
        // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
        await removeUserRoles(trx, tenant, userId, [roleId]);
    });
    } catch (error) {
        const expected = authActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const getUserRoles = withAuth(async (_user, { tenant }, userId: string): Promise<IRole[]> => {
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
        const scopedDb = tenantDb(trx, tenant);
        const query = scopedDb.table('user_roles');
        scopedDb.tenantJoin(query, 'roles', 'user_roles.role_id', 'roles.role_id');

        return await query
            .where({
                'user_roles.user_id': userId
            })
            .select('roles.*');
    });
});

export const getUserRolesBatch = withAuth(
    async (_user, { tenant }, userIds: string[]): Promise<Record<string, IRole[]>> => {
        if (userIds.length === 0) {
            return {};
        }

        const uniqueUserIds = Array.from(new Set(userIds));
        const { knex: db } = await createTenantKnex();

        return withTransaction(db, async (trx: Knex.Transaction) => {
            const scopedDb = tenantDb(trx, tenant);
            const query = scopedDb.table('user_roles');
            scopedDb.tenantJoin(query, 'roles', 'user_roles.role_id', 'roles.role_id');

            const rows = await query
                .whereIn('user_roles.user_id', uniqueUserIds)
                .select<Array<IRole & { user_id: string }>>('roles.*', 'user_roles.user_id');

            const grouped: Record<string, IRole[]> = {};
            for (const userId of uniqueUserIds) {
                grouped[userId] = [];
            }
            for (const row of rows) {
                const { user_id, ...role } = row;
                grouped[user_id].push(role as IRole);
            }
            return grouped;
        });
    },
);

// User-Attribute actions
export const getUserAttributes = withAuth(async (_user, { tenant }, userId: string): Promise<Partial<IUserWithRoles>> => {
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
        const user = await tenantScopedTable(trx, 'users', tenant).where({ user_id: userId }).first();

    if (!user) {
        throw new Error('User not found');
    }

    // Ensure that roles is a Set
    if (typeof user.roles === 'string') {
        user.roles = new Set(JSON.parse(user.roles));
    } else if (Array.isArray(user.roles)) {
        user.roles = new Set(user.roles);
    }

        return Object.fromEntries(
            Object.entries(USER_ATTRIBUTES).map(([key, attr]):[string, string|boolean|IRole[]] => [key, attr.getValue(user)])
        );
    });
});

// Ticket-Attribute actions
export const getTicketAttributes = withAuth(async (_user, { tenant }, ticketId: string): Promise<Partial<ITicket>> => {
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
        const ticket = await tenantScopedTable(trx, 'tickets', tenant).where({ ticket_id: ticketId }).first();

    if (!ticket) {
        throw new Error('Ticket not found');
    }

        return Object.fromEntries(
            Object.entries(TICKET_ATTRIBUTES).map(([key, attr]):[string, string|boolean|IRole[]] => [key, attr.getValue(ticket)])
        );
    });
});

// Policy actions
export const createPolicy = withAuth(async (user, { tenant }, policyName: string, resource: string, action: string, conditions: ICondition[]): Promise<IPolicy | AuthActionError> => {
    try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
        await assertSecuritySettingsPermission(user, 'create', trx);
        const [policy] = await tenantScopedTable(trx, 'policies', tenant).insert({
            tenant,
            policy_name: policyName,
            resource,
            action,
            conditions
        }).returning('*');
        policyEngine.addPolicy(policy);
        return policy;
    });
    } catch (error) {
        const expected = authActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const updatePolicy = withAuth(async (user, { tenant }, policyId: string, policyName: string, resource: string, action: string, conditions: ICondition[]): Promise<IPolicy | AuthActionError> => {
    try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
        await assertSecuritySettingsPermission(user, 'update', trx);
        const [updatedPolicy] = await tenantScopedTable(trx, 'policies', tenant)
            .where({ policy_id: policyId })
            .update({
                policy_name: policyName,
                resource,
                action,
                conditions
            })
            .returning('*');
        if (!updatedPolicy) {
            return actionError('Policy not found. Refresh the policy list and try again.', 'msp/settings:errors.security.policyNotFound');
        }
        policyEngine.removePolicy(updatedPolicy);
        policyEngine.addPolicy(updatedPolicy);
        return updatedPolicy;
    });
    } catch (error) {
        const expected = authActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const deletePolicy = withAuth(async (user, { tenant }, policyId: string): Promise<void | AuthActionError> => {
    try {
    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
        await assertSecuritySettingsPermission(user, 'delete', trx);
        const deletedPolicy = await tenantScopedTable(trx, 'policies', tenant).where({ policy_id: policyId }).first();
        if (!deletedPolicy) {
            return actionError('Policy not found. Refresh the policy list and try again.', 'msp/settings:errors.security.policyNotFound');
        }
        await tenantScopedTable(trx, 'policies', tenant).where({ policy_id: policyId }).del();
        policyEngine.removePolicy(deletedPolicy);
    });
    } catch (error) {
        const expected = authActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const getPolicies = withAuth(async (_user, { tenant }): Promise<IPolicy[]> => {
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
        const policies = await tenantScopedTable(trx, 'policies', tenant);
        return policies.map((policy: any): IPolicy => ({
            ...policy,
            conditions: policy.conditions
        }));
    });
});

export async function evaluateAccess(user: IUserWithRoles, resource: any, action: string): Promise<boolean> {
    return policyEngine.evaluateAccess(user, resource, action);
}

// Role-permission management
export const getRolePermissions = withAuth(async (_user, { tenant }, roleId: string): Promise<IPermission[]> => {
    try {
        const { knex: db } = await createTenantKnex();
        const granted = await withTransaction(db, async (trx: Knex.Transaction) => {
            const scopedDb = tenantDb(trx, tenant);
            const query = scopedDb.table('role_permissions');
            scopedDb.tenantJoin(query, 'permissions', 'role_permissions.permission_id', 'permissions.permission_id');

            return await query
                .where({
                    'role_permissions.role_id': roleId
                })
                .select('permissions.permission_id', 'permissions.resource', 'permissions.action', 'permissions.tenant', 'permissions.msp', 'permissions.client', 'permissions.description');
        });
        return filterPermissionsByServedCapabilities(tenant, granted);
    } catch (error) {
        console.error('Error fetching role permissions:', error);
        throw error;
    }
});

export const getPermissions = withAuth(async (_user, { tenant }): Promise<IPermission[]> => {
    try {
        const { knex: db } = await createTenantKnex();
        const permissions = await withTransaction(db, async (trx: Knex.Transaction) => {
            return tenantScopedTable(trx, 'permissions', tenant)
                .select('permission_id', 'resource', 'action', 'tenant', 'msp', 'client', 'description');
        });
        // The role editor never lists a capability the tenant is not served for.
        return filterPermissionsByServedCapabilities(tenant, permissions);
    } catch (error) {
        console.error('Error fetching permissions:', error);
        throw error;
    }
});
