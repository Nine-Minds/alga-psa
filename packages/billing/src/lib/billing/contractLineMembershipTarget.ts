import { tenantDb } from '@alga-psa/db';
import type { IContractTemplateLine } from '@alga-psa/types';
import type { Knex } from 'knex';
import { lockTenantBilling } from './billingMutationLock';

export type MembershipTargetMode = 'auto' | 'live' | 'template';

export type MembershipTarget =
  | { kind: 'live' }
  | { kind: 'template'; line: IContractTemplateLine };

export async function resolveMembershipTarget(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
  mode: MembershipTargetMode = 'auto',
  lock = false,
): Promise<MembershipTarget | undefined> {
  const db = tenantDb(conn, tenant);
  if (mode !== 'template') {
    const live = db.table('contract_lines').where({ contract_line_id: contractLineId });
    if (lock) live.forUpdate();
    if (await live.first('contract_line_id')) return { kind: 'live' };
  }
  if (mode !== 'live') {
    const template = db.table<IContractTemplateLine>('contract_template_lines').where({ template_line_id: contractLineId });
    if (lock) template.forUpdate();
    const line = await template.first();
    if (line) return { kind: 'template', line };
  }
}

// Every live writer takes the tenant billing lock first, matching other billing
// writers that can attach or replace a line. Both line types then use the same
// parent row lock before inspecting their membership and configuration rows.
export async function lockMembershipTarget(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  mode: MembershipTargetMode = 'auto',
): Promise<MembershipTarget> {
  if (mode !== 'template') await lockTenantBilling(trx, tenant);
  const target = await resolveMembershipTarget(trx, tenant, contractLineId, mode, true);
  if (target) return target;
  throw new Error(`Contract line ${contractLineId} not found`);
}
