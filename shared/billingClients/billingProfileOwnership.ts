import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export class BillingProfileOwnershipError extends Error {
  constructor(message: string) {
    super(`Invalid billing profile: ${message}`);
    this.name = 'BillingProfileOwnershipError';
  }
}

export async function assertOwnedActiveBillingProfile(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined,
  profileId: string,
): Promise<void> {
  if (!clientId) throw new BillingProfileOwnershipError('Profile requires a client');
  const query = tenantDb(conn, tenant).table('client_billing_profiles')
    .where({ client_id: clientId, billing_profile_id: profileId });
  const profile = await (conn.isTransaction ? query.forShare() : query).first('is_active');
  if (!profile) throw new BillingProfileOwnershipError('Profile does not belong to the selected client');
  if (!profile.is_active) throw new BillingProfileOwnershipError('Profile is archived');
}

type ProfileAssignment = { client_id?: unknown; billing_profile_id?: unknown };

/** Check explicit assignments. A move with an omitted profile clears the former client's assignment. */
export async function prepareBillingProfilePatch(
  trx: Knex.Transaction,
  tenant: string,
  current: ProfileAssignment,
  patch: ProfileAssignment,
): Promise<void> {
  const clientId = patch.client_id === undefined ? current.client_id : patch.client_id;
  const profileId = patch.billing_profile_id;
  if (profileId != null && typeof profileId !== 'string') {
    throw new BillingProfileOwnershipError('Profile ID must be a valid identifier');
  }
  if (typeof profileId === 'string' && profileId) {
    await assertOwnedActiveBillingProfile(trx, tenant, typeof clientId === 'string' ? clientId : null, profileId);
  } else if (profileId !== undefined || (clientId !== current.client_id && current.billing_profile_id != null)) {
    patch.billing_profile_id = null;
  }
}
