import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveAssetTicketContactOptions } from '../../models/assetTicketContactModel';
import { findActiveClientContactGroupId, readClientDefaultContactRefs } from '../../models/clientDefaultContact';

interface ResolveRmmTicketContactArgs {
  clientId?: string | null;
  mappingDefaultContactId?: string | null;
  /** FR-E8: the alert's device, so a shared workspace can supply its user. */
  assetId?: string | null;
}

/**
 * Who an alert ticket is filed for: an individual requester, or — when the
 * client's default contact is a contact group — that group as the ticket's
 * audience with no individual requester. At most one of the two is set.
 */
export interface ResolvedRmmTicketContact {
  contactId: string | null;
  contactGroupId: string | null;
}

const NO_CONTACT: ResolvedRmmTicketContact = { contactId: null, contactGroupId: null };

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

async function findValidContactId(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  contactId: string,
): Promise<string | null> {
  const db = tenantDb(trx, tenant);
  const contactRow = await db.table('contacts')
    .select('contact_name_id')
    .where({
      client_id: clientId,
      contact_name_id: contactId,
      is_inactive: false,
    })
    .first();

  const validatedId = (contactRow as { contact_name_id?: unknown } | undefined)?.contact_name_id;
  return nonEmptyString(validatedId) ? validatedId : null;
}

export async function resolveRmmTicketContact(
  trx: Knex.Transaction,
  tenant: string,
  args: ResolveRmmTicketContactArgs,
): Promise<ResolvedRmmTicketContact> {
  const { clientId, mappingDefaultContactId } = args;
  if (!nonEmptyString(clientId)) {
    return NO_CONTACT;
  }

  if (nonEmptyString(mappingDefaultContactId)) {
    const mappingContactId = await findValidContactId(trx, tenant, clientId, mappingDefaultContactId);
    if (mappingContactId) {
      return { contactId: mappingContactId, contactGroupId: null };
    }
  }

  // FR-E8: a shared workspace with exactly one user tells us who to file for;
  // several users is ambiguous, so we fall through to the client's default.
  if (nonEmptyString(args.assetId)) {
    const options = await resolveAssetTicketContactOptions(trx, tenant, args.assetId);
    if (options.length === 1) {
      const workspaceContactId = await findValidContactId(trx, tenant, clientId, options[0].contact_name_id);
      if (workspaceContactId) return { contactId: workspaceContactId, contactGroupId: null };
    }
  }

  const db = tenantDb(trx, tenant);
  const clientRow = await db.table('clients')
    .select('properties')
    .where({ client_id: clientId })
    .first();
  const defaults = readClientDefaultContactRefs(
    (clientRow as { properties?: unknown } | undefined)?.properties,
  );

  if (defaults.contactId) {
    const primaryContactId = await findValidContactId(trx, tenant, clientId, defaults.contactId);
    if (primaryContactId) return { contactId: primaryContactId, contactGroupId: null };
  }

  if (defaults.contactGroupId) {
    const groupId = await findActiveClientContactGroupId(trx, tenant, clientId, defaults.contactGroupId);
    if (groupId) return { contactId: null, contactGroupId: groupId };
  }

  return NO_CONTACT;
}

/** The individual requester only; see `resolveRmmTicketContact` for the group-aware result. */
export async function resolveRmmTicketContactId(
  trx: Knex.Transaction,
  tenant: string,
  args: ResolveRmmTicketContactArgs,
): Promise<string | null> {
  return (await resolveRmmTicketContact(trx, tenant, args)).contactId;
}