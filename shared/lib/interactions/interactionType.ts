import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

// Mirrors validate_interaction_type_trigger, which Citus cannot run on distributed interactions.
export async function isValidInteractionType(
  db: Knex | Knex.Transaction,
  tenant: string,
  typeId: string | null | undefined,
): Promise<boolean> {
  if (!typeId) return false;
  const scoped = tenantDb(db, tenant);
  const system = await scoped.table('system_interaction_types').where({ type_id: typeId }).first('type_id');
  if (system) return true;
  return Boolean(await scoped.table('interaction_types').where({ type_id: typeId }).first('type_id'));
}
