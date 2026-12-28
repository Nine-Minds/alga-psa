import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { canonicalUuid } from '@alga-psa/types';

export class TicketContactClientMismatchError extends Error {
  constructor() {
    super('The selected contact does not belong to the ticket client');
    this.name = 'TicketContactClientMismatchError';
  }
}

/**
 * What a create or update does with a requester who is not on the ticket's client (or when the
 * ticket has no client): `refuse` when a person or API caller is waiting for the error, `drop`
 * when nobody is, so the ticket is kept without that requester and the drop is written on it.
 */
export type TicketRequesterPolicy = 'refuse' | 'drop';

/** Locks the contact's ownership until the transaction ends, so it cannot be moved in between. */
export async function isTicketContactOnClient(
  trx: Knex.Transaction, tenant: string, clientId: string | null | undefined, contactId: string,
): Promise<boolean> {
  if (!clientId) return false;
  const contact = await tenantDb(trx, tenant).table('contacts')
    .where({ contact_name_id: contactId, client_id: clientId }).forKeyShare().first('contact_name_id');
  return Boolean(contact);
}

export async function assertTicketContactOnClient(
  trx: Knex.Transaction, tenant: string, clientId: string | null | undefined, contactId: string | null | undefined,
): Promise<void> {
  if (!contactId) return;
  if (!await isTicketContactOnClient(trx, tenant, clientId, contactId)) throw new TicketContactClientMismatchError();
}

export async function prepareTicketContactPatch(
  trx: Knex.Transaction, tenant: string, current: { client_id: string },
  patch: { client_id?: string | null; contact_name_id?: string | null },
): Promise<void> {
  const clientId = patch.client_id === undefined ? current.client_id : patch.client_id;
  if (patch.contact_name_id === undefined && canonicalUuid(current.client_id) !== canonicalUuid(clientId)) {
    // The previous requester belonged to the old client. Selecting the new
    // client alone clears it; selecting an explicit requester validates it.
    patch.contact_name_id = null;
  }
  await assertTicketContactOnClient(trx, tenant, clientId, patch.contact_name_id);
}
