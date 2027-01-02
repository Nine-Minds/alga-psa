import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import type { IUser, IRole, IPermission, IRoleWithPermissions } from '@alga-psa/types';
import User from '@alga-psa/db/models/user';
import { createTenantKnex, runWithTenant, requireTenantId } from '@alga-psa/db';
import type { Knex } from 'knex';
import { billingAreaFenceAllows, type BillingAreaPermissionOptions } from './bundles/billingAreaFence';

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
  knexConnection?: Knex | Knex.Transaction,
  options?: BillingAreaPermissionOptions
): Promise<boolean> {
  const knex = knexConnection ?? (await createTenantKnex()).knex;
  const rolesWithPermissions: IRoleWithPermissions[] = user.tenant
    ? await runWithTenant(user.tenant, () => User.getUserRolesWithPermissions(knex, user.user_id))
    : await User.getUserRolesWithPermissions(knex, user.user_id);

  const isClientPortal = isClientUserType(user.user_type);

  const isMspPrincipal = isMspPrincipalUserType(user.user_type);

  let granted = false;
  for (const role of rolesWithPermissions) {
    if (isClientPortal && !role.client) continue;
    if (!isClientPortal && !(isMspPrincipal && role.msp)) continue;

    for (const permission of role.permissions) {
      if (isClientPortal && !permission.client) continue;
      if (!isClientPortal && !(isMspPrincipal && permission.msp)) continue;

      if (permission.resource === resource && permission.action === action) {
        granted = true;
        break;
      }
    }
    if (granted) break;
  }

  if (!granted) return false;
  if (resource !== 'billing') return true;
  // A granted billing permission may be narrowed to named billing areas by a published bundle rule.
  const tenant = user.tenant ?? await requireTenantId(knex);
  return billingAreaFenceAllows(
    knex,
    { tenant, userId: user.user_id },
    action,
    options?.billingAreas,
    options?.requestCache
  );
}
