import { tenantDb } from '@alga-psa/db';
import type { IContractTemplateLine } from '@alga-psa/types';
import type { Knex } from 'knex';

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
