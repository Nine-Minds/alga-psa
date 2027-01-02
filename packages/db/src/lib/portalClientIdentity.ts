import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from './tenantDb';

/** Resolve a portal principal through its tenant-local session contact. */
export async function getClientIdFromPortalUser(
  connection: Knex | Knex.Transaction,
  user: Pick<IUserWithRoles, 'contact_id' | 'user_type'>,
  tenant: string,
): Promise<string | null> {
  if (user.user_type !== 'client' || !user.contact_id) return null;
  const contact = await tenantDb(connection, tenant).table('contacts')
    .where({ contact_name_id: user.contact_id })
    .select('client_id')
    .first<{ client_id: string | null }>();
  return contact?.client_id ?? null;
}
