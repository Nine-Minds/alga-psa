import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

// Both interaction commands own authorization and the surrounding transaction.
// The local engagement's FK cannot cascade a delete routed to a Citus shard.
export async function deleteInteractionRow(trx: Knex.Transaction, tenant: string, interactionId: string) {
  const db = tenantDb(trx, tenant);
  const deleted = await db.table('interactions').where({ interaction_id: interactionId }).del();
  if (deleted) {
    await db.table('marketing_engagements').where({ interaction_id: interactionId }).del();
  }
  return deleted;
}
