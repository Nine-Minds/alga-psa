import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { assertContactGroupBelongsToClient } from './contactGroups';

/**
 * A client's default contact lives in `clients.properties`: either an
 * individual (`primary_contact_id`) or a contact group
 * (`primary_contact_group_id`) — never both. Automatic ticket creation (RMM
 * alerts, inbound email) reads it through here so every surface applies the
 * same validity rules.
 */
export interface ClientDefaultContactRefs {
  contactId: string | null;
  contactGroupId: string | null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function readClientDefaultContactRefs(properties: unknown): ClientDefaultContactRefs {
  let parsed: unknown = properties;
  if (typeof properties === 'string') {
    try {
      parsed = JSON.parse(properties);
    } catch {
      console.warn('[clientDefaultContact] Invalid JSON in client properties; ignoring default contact.');
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { contactId: null, contactGroupId: null };
  }
  const { primary_contact_id: contactId, primary_contact_group_id: contactGroupId } = parsed as {
    primary_contact_id?: unknown;
    primary_contact_group_id?: unknown;
  };
  return {
    contactId: nonEmptyString(contactId) ? contactId : null,
    contactGroupId: nonEmptyString(contactGroupId) ? contactGroupId : null,
  };
}

async function readStoredClientDefaultContactRefs(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<ClientDefaultContactRefs> {
  const client = await tenantDb(trx, tenant).table('clients')
    .select('properties')
    .where({ client_id: clientId })
    .first<{ properties?: unknown } | undefined>();
  return readClientDefaultContactRefs(client?.properties);
}

/**
 * The client's default contact (`primary_contact_id`), or null when it is unset or no longer an
 * active contact of that client.
 */
export async function findValidClientDefaultContactId(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<string | null> {
  if (!clientId) return null;
  const { contactId } = await readStoredClientDefaultContactRefs(trx, tenant, clientId);
  return contactId ? findActiveClientContactId(trx, tenant, clientId, contactId) : null;
}

/**
 * The client's default contact group (`primary_contact_group_id`), or null when it is unset or no
 * longer an active group of that client.
 */
export async function findValidClientDefaultContactGroupId(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<string | null> {
  if (!clientId) return null;
  const { contactGroupId } = await readStoredClientDefaultContactRefs(trx, tenant, clientId);
  return contactGroupId ? findActiveClientContactGroupId(trx, tenant, clientId, contactGroupId) : null;
}

/**
 * Who a ticket for this client is addressed to by default: the valid default contact, else the
 * valid default contact group. Both are null when the client has neither (or it went stale).
 */
export async function findValidClientDefaultContactRefs(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<ClientDefaultContactRefs> {
  const none: ClientDefaultContactRefs = { contactId: null, contactGroupId: null };
  if (!clientId) return none;
  const stored = await readStoredClientDefaultContactRefs(trx, tenant, clientId);
  if (stored.contactId) {
    const contactId = await findActiveClientContactId(trx, tenant, clientId, stored.contactId);
    if (contactId) return { contactId, contactGroupId: null };
  }
  if (stored.contactGroupId) {
    const contactGroupId = await findActiveClientContactGroupId(trx, tenant, clientId, stored.contactGroupId);
    if (contactGroupId) return { contactId: null, contactGroupId };
  }
  return none;
}

/** The contact id when it is an active contact of the client, otherwise null. */
export async function findActiveClientContactId(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  contactId: string,
): Promise<string | null> {
  const row = await tenantDb(trx, tenant).table('contacts')
    .select('contact_name_id')
    .where({ client_id: clientId, contact_name_id: contactId, is_inactive: false })
    .first();
  const validatedId = (row as { contact_name_id?: unknown } | undefined)?.contact_name_id;
  return nonEmptyString(validatedId) ? validatedId : null;
}

/** The group id when it exists, is active, and belongs to `clientId`; otherwise null. */
export async function findActiveClientContactGroupId(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  groupId: string,
): Promise<string | null> {
  const row = await tenantDb(trx, tenant).table('contact_groups')
    .select('group_id')
    .where({ group_id: groupId, client_id: clientId, is_inactive: false })
    .first();
  const validatedId = (row as { group_id?: unknown } | undefined)?.group_id;
  return nonEmptyString(validatedId) ? validatedId : null;
}

/**
 * Write-side rule for client properties, applied only when the write touches a
 * default contact key. merged is the properties object about to be stored and
 * is updated in place: setting one default clears the other (the UI's
 * exclusivity), setting both in one write is rejected, and a default group must
 * be this client's.
 */
export async function applyClientDefaultContactProperties(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  incoming: unknown,
  merged: Record<string, unknown> | null | undefined,
): Promise<void> {
  if (!incoming || typeof incoming !== 'object' || !merged) return;
  const incomingRefs = readClientDefaultContactRefs(incoming);
  const touchesContact = Object.prototype.hasOwnProperty.call(incoming, 'primary_contact_id');
  const touchesGroup = Object.prototype.hasOwnProperty.call(incoming, 'primary_contact_group_id');
  if (!touchesContact && !touchesGroup) return;

  if (incomingRefs.contactId && incomingRefs.contactGroupId) {
    throw new Error(
      'A client default contact and default contact group are mutually exclusive; set either primary_contact_id or primary_contact_group_id, not both.',
    );
  }
  if (incomingRefs.contactId) {
    merged.primary_contact_group_id = '';
  } else if (incomingRefs.contactGroupId) {
    merged.primary_contact_id = '';
    merged.primary_contact_name = '';
  }

  const { contactGroupId } = readClientDefaultContactRefs(merged);
  if (contactGroupId) {
    await assertContactGroupBelongsToClient(trx, tenant, contactGroupId, clientId);
  }
}
