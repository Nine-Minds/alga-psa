// These helpers take a caller-owned transaction. Only authenticated actions
// and services should call them.
import type { Knex } from 'knex';
import type { IUser, IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { assertMspResourcePermission, MspPermissionError } from '@alga-psa/authorization/rbac';
import { assertContractLineClientScope } from './contractLineClientScope';
import { lockMembershipTarget, type MembershipTarget, type MembershipTargetMode } from './contractLineMembershipTarget';

export { lockMembershipTarget };

type TenantScopedKnex = Knex | Knex.Transaction;

export function tenantScopedTable(
  conn: TenantScopedKnex,
  tenant: string,
  table: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export interface MembershipWriteState {
  membershipExists: boolean;
  configurationExists: boolean;
}

export async function authorizeMembershipWrite(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  contractLineId: string,
  serviceId: string,
  mode: MembershipTargetMode = 'auto',
): Promise<MembershipWriteState> {
  const target = await lockMembershipTarget(trx, tenant, contractLineId, mode);
  if (target.kind === 'live') await assertContractLineClientScope(trx, tenant, user as IUserWithRoles, contractLineId);
  return authorizeLockedMembershipWrite(trx, tenant, user, contractLineId, serviceId, target);
}

/**
 * The one authorization rule for writes to a line's service membership.
 *
 * Permission is decided from the rows the transaction is about to write, read
 * under a lock on the line, never from a list the caller declared:
 *   - the membership row or the service's configuration row is missing, so the
 *     write creates one of them: `billing:create`;
 *   - both exist, so the write only modifies them: `billing:update`.
 *
 * The configuration row is `contract_line_service_configuration` for a live
 * line (what addServiceToLiveContractLine creates/updates) and
 * `contract_template_line_service_configuration` for a template line.
 *
 * Call this before the first row is written. The `FOR UPDATE` on the line
 * serializes membership writes per line, so the existence read is a fact held
 * until commit rather than a check-then-act observation.
 */
export async function authorizeLockedMembershipWrite(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  contractLineId: string,
  serviceId: string,
  target: MembershipTarget,
): Promise<MembershipWriteState> {
  const template = target.kind === 'template';
  const membershipTable = template ? 'contract_template_line_services' : 'contract_line_services';
  const configurationTable = template ? 'contract_template_line_service_configuration' : 'contract_line_service_configuration';
  const lineKey = template ? 'template_line_id' : 'contract_line_id';

  const membership = await tenantScopedTable(trx, tenant, membershipTable)
    .where({ [lineKey]: contractLineId, service_id: serviceId })
    .first();
  const configuration = await tenantScopedTable(trx, tenant, configurationTable)
    .where({ [lineKey]: contractLineId, service_id: serviceId })
    .first();
  const state: MembershipWriteState = {
    membershipExists: Boolean(membership),
    configurationExists: Boolean(configuration),
  };

  const action = state.membershipExists && state.configurationExists ? 'update' : 'create';
  try {
    await assertMspResourcePermission(user, tenant, 'billing', action, 'Permission denied', trx, false);
  } catch (error) {
    if (!(error instanceof MspPermissionError)) throw error;
    const service = await tenantScopedTable(trx, tenant, 'service_catalog')
      .where({ service_id: serviceId })
      .first('service_name') as { service_name?: string } | undefined;
    const label = service?.service_name ? `"${service.service_name}" (${serviceId})` : serviceId;
    throw new MspPermissionError(
      `Permission denied: billing:${action} required to ${action === 'create' ? 'attach' : 'modify'} service ${label} on contract line ${contractLineId}`,
    );
  }
  return state;
}
