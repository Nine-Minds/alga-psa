import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

/** The caller holds the tenant billing lock and has already removed or moved the configuration. */
export async function removeUnconfiguredLiveServiceMembership(
  trx: Knex.Transaction,
  tenant: string,
  identity: { contract_line_id: string; service_id: string },
): Promise<void> {
  const db = tenantDb(trx, tenant);
  if (await db.table('contract_line_service_configuration').where(identity).first('config_id')) return;

  // Detach current coverage. The pool and its usage ledger retain their history.
  await db.table('contract_line_bucket_services').where(identity).delete();
  await db.table('contract_line_services').where(identity).delete();
}
