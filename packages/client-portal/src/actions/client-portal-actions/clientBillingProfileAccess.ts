import type { Knex } from 'knex';
import { getPermittedBillingProfileIdsForPortalUser as getPermittedBillingProfileIds, tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';

export { getPermittedBillingProfileIds };

export function restrictToPermittedProfiles<T extends { billing_profile_id: string }>(
  profiles: T[],
  permitted: Set<string> | null,
): T[] {
  if (!permitted) return profiles;
  return profiles.filter((profile) => permitted.has(profile.billing_profile_id));
}

export async function assertPermittedBillingProfile(
  connection: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  billingProfileId: string,
  notFoundMessage: string,
  activeOnly = false,
): Promise<void> {
  const profile = await tenantDb(connection, tenant).table('client_billing_profiles')
    .where({ billing_profile_id: billingProfileId, client_id: clientId })
    .modify((query) => {
      if (activeOnly) query.where('is_active', true);
    })
    .first('billing_profile_id');
  if (!profile) throw new Error(notFoundMessage);
  const permitted = await getPermittedBillingProfileIds(connection, tenant, user, clientId);
  if (permitted && !permitted.has(billingProfileId)) {
    throw new Error('You do not have access to that billing profile.');
  }
}
