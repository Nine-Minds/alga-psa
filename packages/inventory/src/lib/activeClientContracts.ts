import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export interface ActiveClientContract {
  contract_id: string;
  contract_name: string;
}

/**
 * The single definition of "a contract a client is actively covered by", shared by the
 * ticket-material validator (addMaterial / updateTicketMaterial) and the contract picker action.
 *
 * Decision: a contract qualifies when `client_contracts.is_active = true` and
 * `contracts.status = 'active'`. `cc.start_date` / `cc.end_date` are deliberately NOT checked:
 * the PRD and the existing ticket-bento lookup define "actively assigned" by `is_active`, and
 * start/end dates drive billing service periods (recurringApprovalBlockers) rather than whether
 * a technician may attribute work to the agreement today. Both tables are tenant-scoped.
 */
export async function queryActiveClientContracts(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<ActiveClientContract[]> {
  const scoped = tenantDb(trx, tenant);
  const query = scoped.table('client_contracts as cc')
    .where({ 'cc.client_id': clientId, 'cc.is_active': true })
    .andWhere('c.status', 'active')
    .distinct('c.contract_id', 'c.contract_name')
    .orderBy('c.contract_name', 'asc')
    .orderBy('c.contract_id', 'asc');
  scoped.tenantJoin(query, 'contracts as c', 'cc.contract_id', 'c.contract_id');
  return (await query) as ActiveClientContract[];
}
