import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { canonicalUuid } from '@alga-psa/types';

export class TicketContactClientMismatchError extends Error {
  constructor() {
    super('The selected contact does not belong to the ticket client');
    this.name = 'TicketContactClientMismatchError';
  }
}

export async function assertTicketContactOnClient(
  trx: Knex.Transaction, tenant: string, clientId: string | null | undefined, contactId: string | null | undefined,
): Promise<void> {
  if (!contactId) return;
  if (!clientId) throw new TicketContactClientMismatchError();
  const contact = await tenantDb(trx, tenant).table('contacts')
    .where({ contact_name_id: contactId, client_id: clientId }).forKeyShare().first('contact_name_id');
  if (!contact) throw new TicketContactClientMismatchError();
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
