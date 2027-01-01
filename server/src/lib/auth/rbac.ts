import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import { IUser, IRole, IPermission, IRoleWithPermissions } from 'server/src/interfaces/auth.interfaces';
import User from '@alga-psa/db/models/user';
import { createTenantKnex, runWithTenant } from 'server/src/lib/db';
import { requireTenantId } from '@alga-psa/db';
import {
  billingAreaFenceAllows,
  isBillingActionAllowedForAreas,
  loadBillingAreaRulesForUser,
  type BillingAreaPermissionOptions,
} from '@alga-psa/authorization/bundles/billingAreaFence';
import { Knex } from 'knex';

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
  user: Pick<IUser, 'user_id' | 'user_type'>,
  resource: string,
  action: string,
  knexConnection?: Knex | Knex.Transaction,
  options?: BillingAreaPermissionOptions
): Promise<boolean> {
  const userTenant = (user as IUser & { tenant?: string }).tenant;
  // Use provided connection (transaction or regular knex instance), else create one.
  const knex = knexConnection ?? (await createTenantKnex()).knex;
  const rolesWithPermissions: IRoleWithPermissions[] = userTenant
    ? await runWithTenant(userTenant, () => User.getUserRolesWithPermissions(knex, user.user_id))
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
  const tenant = userTenant ?? await requireTenantId(knex);
  return billingAreaFenceAllows(
    knex,
    { tenant, userId: user.user_id },
    action,
    options?.billingAreas,
    options?.requestCache
  );
}

export interface PermissionCheck {
  resource: string;
  action: string;
  /** For `billing` checks: the billing areas the check guards (see `BillingAreaPermissionOptions`). */
  billingAreas?: readonly string[];
}

export interface PermissionResult {
  resource: string;
  action: string;
  granted: boolean;
}

export async function checkMultiplePermissions(
  user: Pick<IUser, 'user_id' | 'user_type'>,
  permissionChecks: PermissionCheck[],
  knexConnection?: Knex | Knex.Transaction
): Promise<PermissionResult[]> {
  const userTenant = (user as IUser & { tenant?: string }).tenant;
  // Use provided connection (transaction or regular knex instance), else create one.
  const knex = knexConnection ?? (await createTenantKnex()).knex;
  const rolesWithPermissions: IRoleWithPermissions[] = userTenant
    ? await runWithTenant(userTenant, () => User.getUserRolesWithPermissions(knex, user.user_id))
    : await User.getUserRolesWithPermissions(knex, user.user_id);

  const isClientPortal = isClientUserType(user.user_type);

  const isMspPrincipal = isMspPrincipalUserType(user.user_type);

  const userPermissions = new Set<string>();

  for (const role of rolesWithPermissions) {
    if (isClientPortal && !role.client) continue;
    if (!isClientPortal && !(isMspPrincipal && role.msp)) continue;

    for (const permission of role.permissions) {
      if (isClientPortal && !permission.client) continue;
      if (!isClientPortal && !(isMspPrincipal && permission.msp)) continue;

      userPermissions.add(`${permission.resource}:${permission.action}`);
    }
  }

  const results = permissionChecks.map(check => ({
    resource: check.resource,
    action: check.action,
    granted: userPermissions.has(`${check.resource}:${check.action}`)
  }));

  // Granted billing checks may be narrowed to named billing areas; load the rules once for the whole batch.
  if (results.some((result) => result.granted && result.resource === 'billing')) {
    const tenant = userTenant ?? await requireTenantId(knex);
    const billingAreaRules = await loadBillingAreaRulesForUser(knex, { tenant, userId: user.user_id });
    results.forEach((result, index) => {
      if (result.granted && result.resource === 'billing') {
        result.granted = isBillingActionAllowedForAreas(
          billingAreaRules,
          result.action,
          permissionChecks[index].billingAreas
        );
      }
    });
  }

  return results;
}
