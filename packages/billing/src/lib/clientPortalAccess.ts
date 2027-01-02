import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';

// Kept dependency-light on purpose: the client portal's billing actions import these
// directly, and quoteDecisionService uses the same rule for portal-user authorisation.

import { getClientIdFromPortalUser } from '@alga-psa/db';
export { getClientIdFromPortalUser };

export async function hasClientBillingReadPermission(
  connection: Knex | Knex.Transaction,
  user: Pick<IUserWithRoles, 'user_id'>,
  tenant: string,
): Promise<boolean> {
  const scopedDb = tenantDb(connection, tenant);
  const query = scopedDb.table('role_permissions as rp')
    .where({
      'ur.user_id': user.user_id,
      'p.resource': 'billing',
      'p.action': 'read',
    })
    .first();
  scopedDb.tenantJoin(query, 'permissions as p', 'rp.permission_id', 'p.permission_id');
  scopedDb.tenantJoin(query, 'user_roles as ur', 'rp.role_id', 'ur.role_id');
  return Boolean(await query);
}

export async function resolvePortalBillingAccess(
  connection: Knex | Knex.Transaction,
  user: Pick<IUserWithRoles, 'user_id' | 'contact_id' | 'user_type'>,
  tenant: string,
): Promise<{ clientId: string } | { reason: 'no_client' | 'no_billing_permission' }> {
  const clientId = await getClientIdFromPortalUser(connection, user, tenant);
  if (!clientId) return { reason: 'no_client' };
  if (!await hasClientBillingReadPermission(connection, user, tenant)) {
    return { reason: 'no_billing_permission' };
  }
  return { clientId };
}

export {
  getPermittedBillingProfileIdsForPortalUser,
  resolveEffectiveInvoiceBillingProfileId,
} from '@alga-psa/db';
