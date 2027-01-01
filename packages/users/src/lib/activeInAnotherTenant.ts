import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';

/**
 * Whether somebody signs in to another tenant with this internal user's email.
 *
 * Sign-in finds an internal user by email alone, so an address may be active in one tenant only.
 * Creating a user checks that; so must switching on one that exists already, because a tenant
 * import brings people in inactive under whatever address they had.
 */
export async function isActiveInAnotherTenant(tenant: string, email: string | null | undefined): Promise<boolean> {
  if (!email) return false;
  const db = await getAdminConnection();
  return Boolean(await tenantDb(db, tenant)
    .unscoped('users', 'internal user emails are unique across tenants while they are active')
    .where({ user_type: 'internal', is_inactive: false, email: email.toLowerCase() })
    .whereNot({ tenant }).first('user_id'));
}
