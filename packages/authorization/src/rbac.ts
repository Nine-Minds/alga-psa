import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import type { IUser, IRole, IPermission, IRoleWithPermissions } from '@alga-psa/types';
import User from '@alga-psa/db/models/user';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import type { Knex } from 'knex';

export class Role implements IRole {
  role_id: string;
  role_name: string;
  description?: string;
  msp: boolean;
  client: boolean;

  constructor(role_id: string, role_name: string, description: string = '', msp: boolean = true, client: boolean = false) {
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

export async function hasPermission(
  user: Pick<IUser, 'user_id' | 'user_type'> & { tenant?: string },
  resource: string,
  action: string,
  knexConnection?: Knex | Knex.Transaction
): Promise<boolean> {
  let rolesWithPermissions: IRoleWithPermissions[];

  if (knexConnection) {
    rolesWithPermissions = user.tenant
      ? await runWithTenant(user.tenant, () => User.getUserRolesWithPermissions(knexConnection, user.user_id))
      : await User.getUserRolesWithPermissions(knexConnection, user.user_id);
  } else {
    const { knex } = await createTenantKnex();
    rolesWithPermissions = user.tenant
      ? await runWithTenant(user.tenant, () => User.getUserRolesWithPermissions(knex, user.user_id))
      : await User.getUserRolesWithPermissions(knex, user.user_id);
  }

  const isClientPortal = isClientUserType(user.user_type);

  const isMspPrincipal = isMspPrincipalUserType(user.user_type);

  for (const role of rolesWithPermissions) {
    if (isClientPortal && !role.client) continue;
    if (!isClientPortal && !(isMspPrincipal && role.msp)) continue;

    for (const permission of role.permissions) {
      if (isClientPortal && !permission.client) continue;
      if (!isClientPortal && !(isMspPrincipal && permission.msp)) continue;

      if (permission.resource === resource && permission.action === action) {
        return true;
      }
    }
  }
  return false;
}

export class MspPermissionError extends Error {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN';

  constructor(message: string) {
    super(message);
    this.name = 'MspPermissionError';
  }
}

type MspPermissionSubject = Pick<IUser, 'user_id' | 'user_type'> & { tenant?: string };

export async function assertMspResourcePermission<User extends MspPermissionSubject>(
  user: User | null | undefined,
  tenant: string,
  resource: string,
  action: string,
  message = 'Permission denied',
  connection?: Knex | Knex.Transaction,
  allowTestBypass = true,
  checkPermission: (user: User, resource: string, action: string, connection?: Knex | Knex.Transaction) => Promise<boolean> = hasPermission,
): Promise<void> {
  if (!tenant || user?.tenant !== tenant || !isMspPrincipalUserType(user.user_type)) {
    throw new MspPermissionError(message);
  }
  // A service identity must still hold the permission through an MSP role.
  if (allowTestBypass && user.user_type === 'internal' && process.env.E2E_AUTH_BYPASS === 'true') return;
  if (!await checkPermission(user, resource, action, connection)) {
    throw new MspPermissionError(message);
  }
}
