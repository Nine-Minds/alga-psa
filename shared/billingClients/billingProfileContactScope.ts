import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { canonicalUuid } from '@alga-psa/types';
import type { AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';

/** The parent client must already be authorized and locked on this transaction. */
export async function authorizeBillingProfileContactWrites(
  trx: Knex.Transaction,
  tenant: string,
  user: Parameters<typeof authorizeRecordMutation>[1]['user'],
  clientId: string,
  profileId: string,
  requestedIds: string[],
  requestCache: AuthorizationRequestCache,
): Promise<void> {
  const current: string[] = await tenantDb(trx, tenant).table('billing_profile_contacts')
    .where({ billing_profile_id: profileId }).pluck('contact_name_id');
  // Stored IDs are lower-case; a caller's may not be.
  const ownerClientId = canonicalUuid(clientId);
  const requested = new Set(requestedIds.map((id) => canonicalUuid(id)));
  for (const recordId of [...new Set([...current, ...requested])].sort()) {
    const contact = await authorizeRecordMutation(trx, {
      tenant, user, resourceType: 'contact', action: 'update', recordId, requestCache,
    });
    if (requested.has(recordId) && contact.client_id !== ownerClientId) {
      throw new RecordMutationNotFoundError('contact');
    }
  }
}
