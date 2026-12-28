import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from './tenantDb';

/**
 * Returns the set of billing profile IDs a portal user is restricted to within `clientId`,
 * or `null` when unrestricted (no rows in `client_portal_user_billing_profiles`).
 */
export async function getPermittedBillingProfileIdsForPortalUser(
  connection: Knex | Knex.Transaction,
  tenant: string,
  user: Pick<IUserWithRoles, 'user_id'>,
  clientId: string,
): Promise<Set<string> | null> {
  const db = tenantDb(connection, tenant);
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

/** Prepare a query modifier for invoices already bound to the authenticated portal client's ID. */
export async function portalInvoiceProfileFilter(
  connection: Knex | Knex.Transaction,
  tenant: string,
  user: Pick<IUserWithRoles, 'user_id'>,
  clientId: string,
  profileColumn: string,
): Promise<(query: Knex.QueryBuilder) => void> {
  const permitted = await getPermittedBillingProfileIdsForPortalUser(connection, tenant, user, clientId);
  if (permitted === null) return () => {};

  const defaultProfileId = await resolveEffectiveInvoiceBillingProfileId(connection, tenant, { client_id: clientId });
  return (query) => {
    query.andWhere((profile) => {
      profile.whereIn(profileColumn, [...permitted]);
      if (defaultProfileId && permitted.has(defaultProfileId)) profile.orWhereNull(profileColumn);
    });
  };
}
