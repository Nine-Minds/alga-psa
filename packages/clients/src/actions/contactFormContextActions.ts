'use server';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { hasMspPermission } from '../lib/authHelpers';

export interface ContactFormContext {
  /** Whether the viewer may create a client, which decides if the form offers "add new client". */
  canCreateClient: boolean;
  /**
   * The one client the viewer's client scope resolves to, or null when the scope is not narrowed or
   * resolves to anything other than exactly one client. The contact form preselects and fixes it.
   */
  fixedClient: { client_id: string; client_name: string } | null;
}

/**
 * Context for the quick-add contact form. Uses the same client narrowing as `searchClientsForPicker`,
 * so the client offered here is always one the picker could show.
 */
export const getContactFormContext = withAuth(async (
  user,
  { tenant }
): Promise<ContactFormContext> => {
  const { knex: db } = await createTenantKnex();

  const canCreateClient = await hasMspPermission(user, 'client', 'create', db);

  const narrowing = await (await createClientScopeContext(db, tenant, user)).narrowing('client', 'c');
  if (!narrowing.narrowed) {
    return { canCreateClient, fixedClient: null };
  }

  // Two rows are enough to tell "exactly one" from "several".
  const rows = await narrowing
    .apply(tenantDb(db, tenant).table('clients as c'))
    .select('c.client_id', 'c.client_name')
    .limit(2);

  const fixedClient = rows.length === 1
    ? { client_id: rows[0].client_id as string, client_name: rows[0].client_name as string }
    : null;

  return { canCreateClient, fixedClient };
});
