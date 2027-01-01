'use server'

// TODO: Consolidate with @alga-psa/auth/actions/policyActions after circular dependency is resolved
// This is a temporary duplication to break the auth <-> users cycle.
// The client-portal scope policy itself is shared: @alga-psa/auth/lib/clientPortalRoleScope.

import { IRole, IUserRole, getRoleAssignmentViolation, isManagedRoleOwnershipError, MANAGED_ROLE_ERROR_LOCALE_KEY } from '@alga-psa/types';
import { authorizeRoleAssignment, filterRolesVisibleToUser, addUserRoles, assertSeatTechnicianWrite, assertUserRoleFloor, createTenantKnex, isSeatTechnicianGuardError, isUserRoleFloorRejected, removeUserRoles, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { checkClientPortalRoleScope, CLIENT_ONLY_ROLE_FILTER } from '@alga-psa/auth/lib/clientPortalRoleScope';
import { isClientUserType } from '@alga-psa/types';
import {
    actionError,
    permissionError,
    type ActionMessageError,
    type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type UserRoleActionError = ActionMessageError | ActionPermissionError;

function userRoleFloorActionError(
    violation: 'last_msp_admin' | 'last_role',
    message: string
): ActionMessageError {
    return violation === 'last_msp_admin'
        ? actionError(message, 'msp/settings:errors.roles.lastMspAdmin')
        : actionError(message, 'msp/settings:errors.roles.lastRole');
}

function userRoleActionErrorFrom(error: unknown): UserRoleActionError | null {
    // A capability-owned role changes only through its owner's lifecycle.
    // LEVERAGE: pattern managed-role-error-mapping — same mapping as auth policyActions and users userActions
    if (isManagedRoleOwnershipError(error)) return actionError(error.message, MANAGED_ROLE_ERROR_LOCALE_KEY);
    if (error instanceof Error) {
        const message = error.message;
        if (message.startsWith('Permission denied') || message === 'user is not logged in') {
            return permissionError(message);
        }
        if (message === 'User not found') {
            return actionError('User not found. Refresh the user list and try again.', 'msp/settings:errors.roles.userNotFound');
        }
        if (message === 'Role not found') {
            return actionError('Role not found. Refresh the role list and try again.', 'msp/settings:errors.roles.roleNotFound');
        }
        if (message === 'Cannot assign client portal role to MSP user') {
            return actionError('Cannot assign a client portal role to an MSP user.', 'msp/settings:errors.roles.portalRoleOnMspUser');
        }
        if (message === 'Cannot assign MSP role to client portal user') {
            return actionError('Cannot assign an MSP role to a client portal user.', 'msp/settings:errors.roles.mspRoleOnPortalUser');
        }
    }

    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '22P02') {
        return actionError('One of the selected user or role values is invalid. Please refresh and try again.', 'msp/settings:errors.roles.invalidValue');
    }
    if (dbError?.code === '23502') {
        return dbError.column
          ? actionError(
              `Missing required user role field: ${dbError.column}.`,
              'msp/settings:errors.roles.missingFieldNamed',
              { field: dbError.column },
            )
          : actionError('Missing required user role field.', 'msp/settings:errors.roles.missingField');
    }
    if (dbError?.code === '23503') {
        return actionError('The selected user or role no longer exists. Please refresh and try again.', 'msp/settings:errors.roles.referenceMissing');
    }
    if (dbError?.code === '23505') {
        return actionError('That user already has the selected role.', 'msp/settings:errors.roles.duplicate');
    }

    return null;
}

export const getRoles = withAuth(async (
    user,
    { tenant }
): Promise<IRole[]> => {
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
        // Client-portal callers never see MSP roles, whatever they hold (portal Admin/Finance carry a
        // client-flagged `user:read`): they get client-only roles with `user:read` or `client:update`, else [].
        // MSP callers: `user:read` sees every role; `client:update` alone sees only the pure client roles,
        // as the assign path allows; anyone else gets [].
        const clientCaller = isClientUserType(user.user_type);
        const canReadUsers = await hasPermission(user, 'user', 'read', trx);
        const canManageClients = !canReadUsers && await hasPermission(user, 'client', 'update', trx);
        if (!canReadUsers && !canManageClients) return [];

        // A capability-owned role is never a manual choice.
        // LEVERAGE: pattern role-picker-omit-managed — every role picker data source repeats `managed_by IS NULL` (auth getRoles, users getRoles, getAllRoles, MCP agents, service principals, bundles)
        const query = tenantDb(trx, tenant).table('roles').whereNull('managed_by');
        if (clientCaller || canManageClients) query.where(CLIENT_ONLY_ROLE_FILTER);
        const all = await query.select('role_id', 'role_name', 'description', 'tenant', 'msp', 'client');
        // Privileged roles are not listed to callers who could not hold or assign them.
        return filterRolesVisibleToUser<IRole>(trx, tenant, user.user_id, all as IRole[]);
    });
});

export const assignRoleToUser = withAuth(async (
    currentUser,
    { tenant },
    userId: string,
    roleId: string
): Promise<IUserRole | UserRoleActionError> => {
    try {
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const [user, role] = await Promise.all([
                tenantDb(trx, tenant).table('users').where({ user_id: userId }).first(),
                tenantDb(trx, tenant).table('roles').where({ role_id: roleId }).first()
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

            // Shared role-assignment policy (mechanism D): security_settings:update, or delegated
            // assignment of roles whose permissions are a subset of the caller's own.
            const assignment = await authorizeRoleAssignment(trx, tenant, { userId: currentUser.user_id }, [roleId]);
            if (!assignment.allowed) {
                return permissionError('Permission denied: You cannot assign a role with more access than you hold.', 'msp/settings:errors.roles.changePermission');
            }

            // Client-portal callers: only client roles on client users of their own company,
            // never a role beyond their own permissions. Internal callers are unaffected.
            const clientScopeError = await checkClientPortalRoleScope(currentUser, tenant, trx, user, role, { checkElevation: true });
            if (clientScopeError) {
                return permissionError(clientScopeError.permissionError, clientScopeError.messageKey);
            }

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

            return userRole as IUserRole;
        });
    } catch (error) {
        const expected = userRoleActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const removeRoleFromUser = withAuth(async (
    currentUser,
    { tenant },
    userId: string,
    roleId: string
): Promise<void | UserRoleActionError> => {
    try {
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const role = await tenantDb(trx, tenant).table('roles').where({ role_id: roleId }).first();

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

            // Client-portal callers: only client roles on client users of their own company.
            const targetUser = isClientUserType(currentUser.user_type)
                ? await tenantDb(trx, tenant).table('users').where({ user_id: userId }).first()
                : undefined;
            const clientScopeError = await checkClientPortalRoleScope(currentUser, tenant, trx, targetUser, role);
            if (clientScopeError) {
                return permissionError(clientScopeError.permissionError, clientScopeError.messageKey);
            }

            // LEVERAGE: pattern user-role-floor — the same guard runs in policyActions.removeRoleFromUser and every other role/user write path
            const floor = await assertUserRoleFloor(trx, tenant, { kind: 'remove_roles', userId, roleIds: [roleId] });
            if (isUserRoleFloorRejected(floor)) {
                return userRoleFloorActionError(floor.violation, floor.message);
            }

            // The shared write re-derives contacts.is_client_admin from what is left
            // in this transaction (client users only).
            // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
            await removeUserRoles(trx, tenant, userId, [roleId]);
        });
    } catch (error) {
        const expected = userRoleActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});
