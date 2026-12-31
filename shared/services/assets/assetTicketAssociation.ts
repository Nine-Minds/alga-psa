import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export type AssetTicketRelationship = 'related' | 'affected';

export async function associateAssetWithTicket(
  trx: Knex.Transaction,
  tenantId: string,
  assetId: string,
  ticketId: string,
  now: string,
  relationshipType: AssetTicketRelationship = 'related',
  /**
   * Who the link is recorded as. A workflow run has an acting user and should
   * be named; leave it out for a system-created link and the tenant's earliest
   * user stands in, as it always has.
   */
  createdByUserId?: string
): Promise<void> {
  const db = tenantDb(trx, tenantId);
  // created_by is required. Use the tenant's earliest user for system-created links.
  const createdBy = createdByUserId
    ?? (await db.table('users').orderBy('created_at', 'asc').first('user_id'))?.user_id;
  if (!createdBy) return;
  // Anything that re-runs — a scheduled workflow's monthly pass, a retried
  // alert — must be able to repeat the link. Let the primary key absorb it: a
  // unique violation would abort the caller's whole transaction whatever JS
  // then did with the error.
  await db.table('asset_associations')
    .insert({
      tenant: tenantId,
      asset_id: assetId,
      entity_id: ticketId,
      entity_type: 'ticket',
      relationship_type: relationshipType,
      created_by: createdBy,
      created_at: now,
    })
    .onConflict(['tenant', 'asset_id', 'entity_id', 'entity_type'])
    .ignore();
}
