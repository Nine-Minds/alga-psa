import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * The client's default contact (`clients.properties.primary_contact_id`), or null when it is
 * unset or no longer an active contact of that client.
 */
export async function findValidClientDefaultContactId(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<string | null> {
  if (!clientId) return null;
  const db = tenantDb(knexOrTrx, tenant);
  const client = await db.table('clients')
    .select('properties')
    .where({ client_id: clientId })
    .first<{ properties?: unknown } | undefined>();
  let properties = client?.properties;
  if (typeof properties === 'string') {
    try {
      properties = JSON.parse(properties);
    } catch {
      console.warn('[clientDefaultContact] Invalid JSON in client properties; ignoring default contact.');
      return null;
    }
  }
  const defaultContactId = properties && typeof properties === 'object'
    ? (properties as { primary_contact_id?: unknown }).primary_contact_id
    : undefined;
  if (typeof defaultContactId !== 'string' || !defaultContactId) return null;
  return findActiveClientContactId(knexOrTrx, tenant, clientId, defaultContactId);
}

/** The contact id when it is an active contact of the client, otherwise null. */
export async function findActiveClientContactId(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  contactId: string
): Promise<string | null> {
  const contact = await tenantDb(knexOrTrx, tenant).table('contacts')
    .select('contact_name_id')
    .where({ client_id: clientId, contact_name_id: contactId, is_inactive: false })
    .first<{ contact_name_id?: string } | undefined>();
  return typeof contact?.contact_name_id === 'string' && contact.contact_name_id ? contact.contact_name_id : null;
}
