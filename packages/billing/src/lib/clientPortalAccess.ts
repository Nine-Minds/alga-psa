import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';

// Kept dependency-light on purpose: the client portal's billing actions import these
// directly, and quoteDecisionService uses the same rule for portal-user authorisation.

export async function getClientIdFromPortalUser(
  connection: Knex | Knex.Transaction,
  user: Pick<IUserWithRoles, 'contact_id'>,
  tenant: string,
): Promise<string | null> {
  if (!user.contact_id) return null;
  const contact = await tenantDb(connection, tenant).table('contacts')
    .where({ contact_name_id: user.contact_id })
    .select('client_id')
    .first<{ client_id: string | null }>();
  return contact?.client_id ?? null;
}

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

/**
 * Returns the set of billing profile IDs a portal user is restricted to within `clientId`,
 * or `null` when unrestricted (no rows in `client_portal_user_billing_profiles`).
 * Mirrors `getPermittedBillingProfileIds` in `@alga-psa/client-portal` so `@alga-psa/billing`
 * server actions enforce the exact same profile restriction without a circular dependency.
 */
export async function getPermittedBillingProfileIdsForPortalUser(
  connection: Knex | Knex.Transaction,
  tenant: string,
  user: Pick<IUserWithRoles, 'user_id'>,
  clientId: string,
): Promise<Set<string> | null> {
  const db = tenantDb(connection, tenant);
  if (typeof db.tenantJoin !== 'function') {
    return null;
  }
  const query = db.table('client_portal_user_billing_profiles as access');
  db.tenantJoin(
    query,
    'client_billing_profiles as p',
    'p.billing_profile_id',
    'access.billing_profile_id',
  );
  const rows = await query
    .where('access.user_id', user.user_id)
    .where('p.client_id', clientId)
    .select('access.billing_profile_id');

  if (!Array.isArray(rows) || rows.length === 0) return null;
  return new Set(rows.map((row: { billing_profile_id: string }) => row.billing_profile_id));
}

export async function resolveEffectiveInvoiceBillingProfileId(
  connection: Knex | Knex.Transaction,
  tenant: string,
  invoice: { billing_profile_id?: string | null; client_id?: string | null },
): Promise<string | null> {
  if (invoice.billing_profile_id) return invoice.billing_profile_id;
  if (!invoice.client_id) return null;
  const def = await tenantDb(connection, tenant)
    .table('client_billing_profiles')
    .where({ client_id: invoice.client_id, is_default: true })
    .first<{ billing_profile_id?: string | null }>('billing_profile_id');
  return def?.billing_profile_id ?? null;
}
