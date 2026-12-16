import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

// These children stay local on Citus. Deleting a shard row cannot run
// the coordinator's ON DELETE CASCADE. Call only for locked, owned lines.
export async function deleteTemplateLineDependents(
  trx: Knex.Transaction,
  tenant: string,
  lineIds: string[],
): Promise<void> {
  const db = tenantDb(trx, tenant);
  for (const table of [
    'contract_template_prices',
    'contract_template_line_bucket_services',
    'contract_template_line_buckets',
  ]) {
    await db.table(table).whereIn('template_line_id', lineIds).delete();
  }
}
