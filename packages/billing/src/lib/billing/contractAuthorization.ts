import type { Knex } from 'knex';
import { assertContractLineClientScope } from './contractLineClientScope';
import { lockTenantBilling } from './billingMutationLock';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { isClientUserType, isMspPrincipalUserType, type IUser, type IUserWithRoles } from '@alga-psa/types';

export class ContractScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractScopeError';
  }
}

type BillingResource = 'billing' | 'billing_settings';
export type BillingPermissionAction = 'read' | 'create' | 'update' | 'delete';

function isTenantMspPrincipal(user: IUser | null | undefined, tenant: string): user is IUser {
  return Boolean(tenant && user?.user_id && user.tenant === tenant && isMspPrincipalUserType(user.user_type));
}

export function assertMspBillingPrincipal(user: IUser | null | undefined, tenant: string): asserts user is IUser {
  if (!isTenantMspPrincipal(user, tenant)) {
    throw new ContractScopeError('Permission denied: MSP billing access required');
  }
}

export async function hasMspBillingPermission(
  user: IUser | null | undefined,
  tenant: string,
  resource: BillingResource,
  action: BillingPermissionAction,
  trx?: Knex,
  // Only for checks that honoured E2E_AUTH_BYPASS before they used this helper.
  options?: { allowE2EBypass: boolean },
): Promise<boolean> {
  if (!isTenantMspPrincipal(user, tenant)) return false;
  if (options?.allowE2EBypass && process.env.E2E_AUTH_BYPASS === 'true') return true;
  return hasPermission(user, resource, action, trx);
}

export async function assertMspBillingPermission(
  user: IUser | null | undefined,
  tenant: string,
  resource: BillingResource,
  action: BillingPermissionAction,
  context: string,
  trx?: Knex,
): Promise<void> {
  if (!await hasMspBillingPermission(user, tenant, resource, action, trx)) {
    throw new ContractScopeError(`Permission denied: Cannot ${context}`);
  }
}

export async function assertMspContractBillingPermission(
  user: IUser,
  tenant: string,
  action: BillingPermissionAction,
  context: string,
  trx?: Knex.Transaction,
): Promise<void> {
  if (!await hasMspBillingPermission(user, tenant, 'billing', action, trx, { allowE2EBypass: true })) {
    throw new ContractScopeError(`Permission denied: Cannot ${context}`);
  }
}

export async function mspBillingPermissionError(
  user: IUser,
  tenant: string,
  resource: BillingResource,
  action: BillingPermissionAction,
  message: string,
  messageKey?: string,
) {
  if (await hasMspBillingPermission(user, tenant, resource, action)) return null;
  return permissionError(message, messageKey);
}

export async function lockLiveContractOwner(trx: Knex.Transaction, tenant: string, contractId: string) {
  await lockTenantBilling(trx, tenant);
  const owner = await tenantDb(trx, tenant).table('contracts')
    .where({ contract_id: contractId }).forShare().first('contract_id');
  if (!owner) throw new ContractScopeError('Contract not found for the selected tenant.');
}

/** Resolve the owner and recheck exact membership under the write locks. */
export async function lockContractLineOwner(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  mode: 'auto' | 'live' | 'template' = 'auto',
) {
  const db = tenantDb(trx, tenant);
  if (mode !== 'live') {
    const lookup = { template_line_id: contractLineId };
    const candidate = await db.table('contract_template_lines').where(lookup).first('template_id');
    if (candidate) {
      const owner = await db.table('contract_templates').where({ template_id: candidate.template_id })
        .forShare().first('template_id');
      const line = owner && await db.table('contract_template_lines')
        .where({ ...lookup, template_id: owner.template_id }).forUpdate().first();
      if (!line) throw new ContractScopeError('Contract line not found.');
      return { kind: 'template' as const, line };
    }
  }

  if (mode === 'template') throw new ContractScopeError('Contract line not found.');

  await lockTenantBilling(trx, tenant);
  const line = await db.table('contract_lines')
    .where({ contract_line_id: contractLineId }).forUpdate().first('contract_id');
  if (!line) throw new ContractScopeError('Contract line not found.');
  // Standalone live lines have no contract until they are attached.
  if (line.contract_id) await lockLiveContractOwner(trx, tenant, line.contract_id);
  return { kind: 'live' as const };
}

export async function assertContractLineMutationById(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  tenant: string,
  contractLineId: string,
  action: BillingPermissionAction,
  mode: 'auto' | 'live' | 'template' = 'auto',
) {
  await assertMspContractBillingPermission(user, tenant, action, 'modify contract lines', trx);
  const target = await lockContractLineOwner(trx, tenant, contractLineId, mode);
  if (target.kind === 'live') await assertContractLineClientScope(trx, tenant, user, contractLineId);
  return target;
}

/** Authorize the actual owner and line in the transaction that will write them. */
export async function assertContractLineMutationAuthorized(
  trx: Knex.Transaction,
  user: IUser,
  tenant: string,
  contractId: string,
  contractLineId: string,
): Promise<void> {
  if (isClientUserType(user?.user_type)) {
    throw new ContractScopeError('Permission denied: Contract is outside your client scope.');
  }
  await assertMspContractBillingPermission(user, tenant, 'update', 'modify contract lines', trx);

  const scoped = tenantDb(trx, tenant);
  // Hold the owning record through the write so its scope cannot change after authorization.
  const template = await scoped.table('contract_templates')
    .where({ template_id: contractId }).forShare().first('template_id');
  if (template) {
    const line = await scoped.table('contract_template_lines')
      .where({ template_id: contractId, template_line_id: contractLineId }).forUpdate().first('template_line_id');
    if (!line) throw new ContractScopeError('Template contract line not found for the selected contract.');
    return;
  }

  await lockTenantBilling(trx, tenant);
  const contract = await scoped.table('contracts')
    .where({ contract_id: contractId }).forShare().first('contract_id', 'owner_client_id');
  if (!contract) throw new ContractScopeError('Contract not found for the selected tenant.');
  const line = await scoped.table('contract_lines')
    .where({ contract_id: contractId, contract_line_id: contractLineId }).forUpdate().first('contract_line_id');
  if (!line) throw new ContractScopeError('Contract line not found for the selected contract.');
}
