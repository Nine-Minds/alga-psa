import { isClientUserType, isLicensedUserType, isMspPrincipalUserType } from '@alga-psa/types';
import type { IUser, IRole, IPermission, IRoleWithPermissions } from '@alga-psa/types';
import User from '@alga-psa/db/models/user';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { Knex } from 'knex';

export class Role implements IRole {
  role_id: string;
  role_name: string;
  description?: string;
  msp: boolean;
  client: boolean;

  constructor(
    role_id: string,
    role_name: string,
    description: string | undefined = undefined,
    msp: boolean = true,
    client: boolean = false,
  ) {
    this.role_id = role_id;
    this.role_name = role_name;
    this.description = description;
    this.msp = msp;
    this.client = client;
  }
}

export class RoleWithPermissions implements IRoleWithPermissions {
  role_id: string;
  role_name: string;
  description?: string;
  permissions: IPermission[];
  msp: boolean;
  client: boolean;

  constructor(role: IRole, permissions: IPermission[]) {
    this.role_id = role.role_id;
    this.role_name = role.role_name;
    this.description = role.description;
    this.permissions = permissions;
    this.msp = role.msp;
    this.client = role.client;
  }

  addPermission(permission: IPermission) {
    this.permissions.push(permission);
  }

  removePermission(permission: IPermission) {
    this.permissions = this.permissions.filter(p => p.permission_id !== permission.permission_id);
  }
}

export class Permission implements IPermission {
  permission_id: string;
  resource: string;
  action: string;
  msp: boolean;
  client: boolean;

  constructor(permission_id: string, resource: string, action: string, msp: boolean = true, client: boolean = false) {
    this.permission_id = permission_id;
    this.resource = resource;
    this.action = action;
    this.msp = msp;
    this.client = client;
  }
}

export async function hasPermission(user: IUser, resource: string, action: string, knexConnection?: Knex | Knex.Transaction): Promise<boolean> {
  if (!user.tenant) {
    throw new Error('Tenant is required');
  }

  return runWithTenant(user.tenant, async () => {
    let rolesWithPermissions: IRoleWithPermissions[];

    if (knexConnection) {
      // Use provided connection (transaction or regular knex instance)
      rolesWithPermissions = await User.getUserRolesWithPermissions(knexConnection, user.user_id);
    } else {
      // Create new connection if none provided
      const { knex } = await createTenantKnex(user.tenant);
      rolesWithPermissions = await User.getUserRolesWithPermissions(knex, user.user_id);
    }

    // Determine portal type based on user type
    const isClientPortal = isClientUserType(user.user_type);
    const isMspPrincipal = isMspPrincipalUserType(user.user_type);

    for (const role of rolesWithPermissions) {
      // Filter roles based on portal type
      if (isClientPortal && !role.client) continue;
      if (!isClientPortal && !(isMspPrincipal && role.msp)) continue;

      for (const permission of role.permissions) {
        // Filter permissions based on portal type
        if (isClientPortal && !permission.client) continue;
        if (!isClientPortal && !(isMspPrincipal && permission.msp)) continue;

        if (permission.resource === resource && permission.action === action) {
          return true;
        }
      }
    }
    return false;
  });
}

export interface PermissionCheck {
  resource: string;
  action: string;
}

export interface PermissionResult {
  resource: string;
  action: string;
  granted: boolean;
}


// Check multiple permissions for a user in a single operation

export async function checkMultiplePermissions(
  user: IUser,
  permissionChecks: PermissionCheck[],
  knexConnection?: Knex | Knex.Transaction
): Promise<PermissionResult[]> {
  if (!user.tenant) {
    throw new Error('Tenant is required');
  }

  return runWithTenant(user.tenant, async () => {
    let rolesWithPermissions: IRoleWithPermissions[];

    if (knexConnection) {
      // Use provided connection (transaction or regular knex instance)
      rolesWithPermissions = await User.getUserRolesWithPermissions(knexConnection, user.user_id);
    } else {
      // Create new connection if none provided
      const { knex } = await createTenantKnex(user.tenant);
      rolesWithPermissions = await User.getUserRolesWithPermissions(knex, user.user_id);
    }

    // Determine portal type based on user type
    const isClientPortal = isClientUserType(user.user_type);
    const isMspPrincipal = isMspPrincipalUserType(user.user_type);

    const userPermissions = new Set<string>();

    for (const role of rolesWithPermissions) {
      // Filter roles based on portal type
      if (isClientPortal && !role.client) continue;
      if (!isClientPortal && !(isMspPrincipal && role.msp)) continue;

      for (const permission of role.permissions) {
        // Filter permissions based on portal type
        if (isClientPortal && !permission.client) continue;
        if (!isClientPortal && !(isMspPrincipal && permission.msp)) continue;

        userPermissions.add(`${permission.resource}:${permission.action}`);
      }
    }

    return permissionChecks.map(check => ({
      resource: check.resource,
      action: check.action,
      granted: userPermissions.has(`${check.resource}:${check.action}`)
    }));
  });
}

/** Status settings use the permission of the surface that administers the type. */
export function statusMutationPermission(
  statusType: string | undefined,
  operation: 'create' | 'update' | 'delete',
  user: Pick<IUser, 'user_type'>,
): { resource: string; action: string } | null {
  if (statusType === 'project' || statusType === 'project_task') {
    return { resource: 'project', action: 'update' };
  }
  if (statusType === 'interaction' && isLicensedUserType(user.user_type)) {
    return { resource: 'settings', action: operation };
  }
  return null;
}

/** Ticket status deletion through onboarding is a board settings update. */
export function statusDeletionPermissions(
  status: { status_type: string; item_type?: string | null; board_id?: string | null },
  user: Pick<IUser, 'user_type'>,
): PermissionCheck[] | null {
  if (status.status_type === 'ticket' && (!status.item_type || status.item_type === 'ticket')) {
    return status.board_id && isLicensedUserType(user.user_type)
      ? [{ resource: 'ticket_settings', action: 'update' }]
      : null;
  }

  const permissions: PermissionCheck[] = [];
  for (const type of new Set([status.status_type, status.item_type ?? status.status_type])) {
    const permission = statusMutationPermission(type, 'delete', user);
    if (!permission) return null;
    if (!permissions.some(existing => existing.resource === permission.resource && existing.action === permission.action)) {
      permissions.push(permission);
    }
  }
  return permissions;
}
