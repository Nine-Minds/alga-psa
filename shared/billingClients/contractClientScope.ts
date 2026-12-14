/**
 * The one gate in front of a contract's client calendar.
 *
 * Reading `clients.billing_cycle` to decide a client-cadence frequency turns
 * that cycle into user-visible output: the typed refusal names it ("this client
 * bills monthly"). So every writer that reaches the cycle has to authorize the
 * owning and assigned clients FIRST, or a caller whose bundle rules narrow them
 * to a portfolio learns a hidden client's schedule from a 400.
 *
 * Lives in `shared/` beside `getOwnerClientBillingCycleForContract` so the
 * billing package, the clients package and the REST services all gate the read
 * with the same check rather than three copies of it.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';

/** Gate client-calendar reads reached by line edits before resolving any dates. */
export async function assertContractLineClientScope(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: Parameters<typeof createClientScopeContext>[2],
  lineId: string,
): Promise<void> {
  const db = tenantDb(knex, tenant);
  const line = await db.table('contract_lines').where({ contract_line_id: lineId }).first('contract_id');
  // Templates and unattached authoring lines have no client calendar.
  if (!line?.contract_id) return;
  await assertContractClientScope(knex, tenant, user, line.contract_id);
}

export async function assertContractClientScope(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: Parameters<typeof createClientScopeContext>[2],
  contractId: string,
): Promise<void> {
  const db = tenantDb(knex, tenant);
  const contract = await db.table('contracts').where({ contract_id: contractId }).first('owner_client_id');
  const assignments = await db.table('client_contracts').where({ contract_id: contractId }).select('client_id');
  const clientIds = new Set<string>(assignments.map((row) => row.client_id));
  if (contract?.owner_client_id) clientIds.add(contract.owner_client_id);
  if (clientIds.size === 0) return;
  const scope = await createClientScopeContext(knex, tenant, user);
  for (const clientId of clientIds) {
    if (!await scope.permits('client', clientId)) {
      throw Object.assign(new Error('Permission denied: Contract line is outside your client scope.'), {
        statusCode: 403, code: 'FORBIDDEN',
        messageKey: 'msp/contracts:errors.contract.lineClientScopeDenied',
      });
    }
  }
}

export async function assertContractConfigurationClientScope(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: Parameters<typeof createClientScopeContext>[2],
  configId: string,
): Promise<void> {
  const config = await tenantDb(knex, tenant).table('contract_line_service_configuration')
    .where({ config_id: configId }).first('contract_line_id');
  if (config) await assertContractLineClientScope(knex, tenant, user, config.contract_line_id);
}
