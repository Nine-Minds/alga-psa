import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** Correlated origin lookup; callers keep their ticket authorization and field masks. */
export function ticketOriginSearch(
  conn: Knex | Knex.Transaction,
  tenant: string,
  pattern: string,
  publicOnly = false,
  ticketAlias = 't',
): Knex.QueryBuilder {
  const query = tenantDb(conn, tenant).table('external_entity_links as origin')
    .select('origin.link_id')
    .whereRaw('origin.tenant = ??.tenant', [ticketAlias])
    .whereRaw('origin.ticket_id = ??.ticket_id', [ticketAlias])
    .whereRaw('origin.entity_id = ??.ticket_id', [ticketAlias])
    .where({ 'origin.entity_type': 'ticket', 'origin.relationship': 'origin' })
    .whereILike('origin.external_id', pattern);
  if (publicOnly) query.where('origin.portal_visible', true);
  return query;
}
