import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

export class TaxComponentInUseError extends Error {
  constructor() {
    super('Remove this component from composite tax rates before deleting it.');
  }
}

export async function deleteUnmappedTaxComponents(
  trx: Knex.Transaction,
  tenant: string,
  filter: { tax_component_id: string } | { tax_rate_id: string },
): Promise<number> {
  const db = tenantDb(trx, tenant);
  // Mapping writers hold FOR SHARE until commit. Check mappings in a new
  // statement after acquiring the lock so a concurrent insert is visible.
  const ids = await db.table('tax_components').where(filter)
    .orderBy('tax_component_id').forUpdate().pluck('tax_component_id');
  if (!ids.length) return 0;
  const mapping = await db.parentScopedTable('composite_tax_mappings')
    .whereIn('tax_component_id', ids).first('tax_component_id');
  if (mapping) throw new TaxComponentInUseError();
  return db.table('tax_components').whereIn('tax_component_id', ids).del();
}
