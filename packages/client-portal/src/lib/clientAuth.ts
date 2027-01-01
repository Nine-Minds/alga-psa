import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { ContactVisibilityContext } from '@alga-psa/authorization/portal/visibility';
import { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';
import { isClientUserType } from '@alga-psa/types';

/**
 * Resolves the authenticated client user's client_id.
 * Follows the chain: user -> contact -> client.
 * Reusable across all client portal actions.
 */
export async function getAuthenticatedClientId(
  trx: Knex.Transaction,
  userId: string,
  tenant: string
): Promise<string> {
  const lookup = await lookupClientIdForUser(trx, userId, tenant);
  if (lookup.status === 'no_contact') throw new Error('User not associated with a contact');
  if (lookup.status === 'no_client') throw new Error('Contact not associated with a client');
  return lookup.clientId;
}

type ClientIdLookup =
  | { status: 'ok'; clientId: string }
  | { status: 'no_contact' }
  | { status: 'no_client' };


/** contact -> client, tenant-scoped; shared by the throwing and null-returning helpers. An inactive contact has none. */
async function lookupClientIdForContact(trx: Knex | Knex.Transaction, contactId: string, tenant: string): Promise<ClientIdLookup> {
  const contact = await tenantDb(trx, tenant).table('contacts').where({ contact_name_id: contactId }).first();
  if (!contact?.client_id || contact.is_inactive) return { status: 'no_client' };
  return { status: 'ok', clientId: contact.client_id };
}

/** user -> contact -> client lookup, tenant-scoped. */
async function lookupClientIdForUser(trx: Knex.Transaction, userId: string, tenant: string): Promise<ClientIdLookup> {
  const userRecord = await tenantDb(trx, tenant).table('users')
    .where({ user_id: userId, user_type: 'client' })
    .first();
  if (!userRecord?.contact_id || userRecord.is_inactive) return { status: 'no_contact' };
  return lookupClientIdForContact(trx, userRecord.contact_id, tenant);
}

/**
 * Gate for portal-only actions: is this session an authenticated client-portal user (not an
 * internal/MSP user)? Authorization for the own-client portal surface is "being a portal user";
 * what the user may see is then narrowed to their own client by getClientIdFromPortalSession.
 */
export function canAccessClientPortal(user: { user_type?: string | null }): boolean {
  return isClientUserType(user.user_type);
}

/**
 * The session user's own client, or null for an internal or inactive user, a user with no contact, or a
 * contact that is inactive or has no client (contact comes from the session user). Never throws for those
 * cases and takes no client id from the request.
 */
export async function getClientIdFromPortalSession(
  trx: Knex | Knex.Transaction,
  user: { user_type?: string | null; contact_id?: string | null; is_inactive?: boolean | null },
  tenant: string
): Promise<string | null> {
  if (!isClientUserType(user.user_type) || user.is_inactive || !user.contact_id) return null;
  const lookup = await lookupClientIdForContact(trx, user.contact_id, tenant);
  return lookup.status === 'ok' ? lookup.clientId : null;
}

/**
 * The authenticated portal user's visibility context (client, group scopes and
 * reports-to subtree): the one way portal project / device reads learn who the
 * user is and what they may see, instead of a hand-rolled contact -> client_id
 * lookup. Returns null for a non-client or inactive user, a user with no contact, or a
 * contact that is inactive or has no client; resolver errors (bad group assignment) propagate so
 * the caller fails closed.
 */
export async function getPortalVisibilityForUser(
  trx: Knex.Transaction,
  user: { user_type?: string | null; contact_id?: string | null; is_inactive?: boolean | null },
  tenant: string
): Promise<ContactVisibilityContext | null> {
  if (!isClientUserType(user.user_type) || user.is_inactive || !user.contact_id) return null;
  try {
    return await getClientContactVisibilityContext(trx, tenant, user.contact_id);
  } catch (error) {
    if (error instanceof Error && error.message === 'Contact not associated with a client') return null;
    throw error;
  }
}

/** As `getAuthenticatedClientId`, but returns the full visibility context (loads the contact from the user record). */
export async function getAuthenticatedPortalVisibility(
  trx: Knex.Transaction,
  userId: string,
  tenant: string
): Promise<ContactVisibilityContext> {
  const userRecord = await tenantDb(trx, tenant).table('users')
    .where({ user_id: userId, user_type: 'client' })
    .first();
  if (!userRecord?.contact_id || userRecord.is_inactive) {
    throw new Error('User not associated with a contact');
  }
  return getClientContactVisibilityContext(trx, tenant, userRecord.contact_id);
}
