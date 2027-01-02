import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isValidEmail } from '@alga-psa/core';
import {
  INVOICE_COPY_ONE_OFF_LIMIT,
  INVOICE_COPY_RECIPIENT_LIMIT,
  InvoiceCopyRecipientError,
  normalizeCopyAddress,
  type InvoiceCopy,
  type InvoiceCopyOverrides,
  type InvoiceCopyRecipientInput,
  type InvoiceCopySkipReason,
  type ResolvedInvoiceCopies,
} from './invoiceCopyRecipientRules';

export * from './invoiceCopyRecipientRules';

/**
 * Who gets a copy (Cc) of a client's invoice emails and payment receipts.
 *
 * This list never answers "who is the invoice addressed to": that stays with
 * `resolveInvoiceBillingRecipient`, which this module neither calls nor changes. A contact row uses
 * the contact's primary email unless somebody picked one of their additional addresses, and address
 * types (including "billing") are never consulted.
 */

export const INVOICE_COPY_RECIPIENTS_TABLE = 'client_invoice_copy_recipients';

type Db = Knex | Knex.Transaction;

interface StoredRow {
  recipient_id: string;
  client_id: string;
  billing_profile_id: string | null;
  contact_name_id: string | null;
  contact_email_address: string | null;
  email: string | null;
  name: string | null;
  display_order: number;
}

interface ContactFacts {
  contact_name_id: string;
  client_id: string | null;
  full_name: string | null;
  email: string | null;
  is_inactive: boolean | null;
  additional: string[];
}

export interface InvoiceCopyRecipientScope {
  clientId: string;
  /** Null for the client's own list. */
  billingProfileId?: string | null;
}

/** A stored row with the address it resolves to today. */
export interface InvoiceCopyRecipientRow extends InvoiceCopy {
  /** The additional address picked for the contact; null means their primary email. */
  contactEmailAddress: string | null;
}

const recipients = (db: Db, tenant: string): Knex.QueryBuilder =>
  tenantDb(db, tenant).table(INVOICE_COPY_RECIPIENTS_TABLE);

const inScope = (query: Knex.QueryBuilder, scope: InvoiceCopyRecipientScope): Knex.QueryBuilder => {
  query.where({ client_id: scope.clientId });
  return scope.billingProfileId
    ? query.where({ billing_profile_id: scope.billingProfileId })
    : query.whereNull('billing_profile_id');
};

const readRows = (query: Knex.QueryBuilder): Promise<StoredRow[]> =>
  query
    .orderBy('display_order', 'asc')
    .orderBy('recipient_id', 'asc')
    .select(
      'recipient_id', 'client_id', 'billing_profile_id', 'contact_name_id',
      'contact_email_address', 'email', 'name', 'display_order',
    ) as unknown as Promise<StoredRow[]>;

async function loadContacts(db: Db, tenant: string, contactIds: string[]): Promise<Map<string, ContactFacts>> {
  const byId = new Map<string, ContactFacts>();
  if (contactIds.length === 0) return byId;
  const scoped = tenantDb(db, tenant);
  const contacts = await scoped.table('contacts')
    .whereIn('contact_name_id', contactIds)
    .select('contact_name_id', 'client_id', 'full_name', 'email', 'is_inactive');
  for (const contact of contacts as Array<Omit<ContactFacts, 'additional'>>) {
    byId.set(contact.contact_name_id, { ...contact, additional: [] });
  }
  const addresses = await scoped.table('contact_additional_email_addresses')
    .whereIn('contact_name_id', contactIds)
    .select('contact_name_id', 'email_address');
  for (const row of addresses as Array<{ contact_name_id: string; email_address: string }>) {
    byId.get(row.contact_name_id)?.additional.push(row.email_address);
  }
  return byId;
}

/** The contact's own spelling of the address a row points at, or null when they no longer have it. */
const contactAddress = (contact: ContactFacts, chosen: string | null): string | null =>
  chosen
    ? contact.additional.find((address) => normalizeCopyAddress(address) === chosen) ?? null
    : contact.email;

function evaluateRows(
  rows: StoredRow[],
  contacts: Map<string, ContactFacts>,
  toEmail?: string | null,
): InvoiceCopyRecipientRow[] {
  const seen = new Set<string>();
  const to = normalizeCopyAddress(toEmail);

  return rows.map((row) => {
    const contact = row.contact_name_id ? contacts.get(row.contact_name_id) : undefined;
    const address = row.contact_name_id
      ? contact ? contactAddress(contact, row.contact_email_address) : null
      : row.email;
    const key = normalizeCopyAddress(address);

    let skipReason: InvoiceCopySkipReason | undefined;
    if (row.contact_name_id && contact?.client_id !== row.client_id) skipReason = 'contact_not_on_client';
    else if (contact?.is_inactive) skipReason = 'inactive_contact';
    else if (row.contact_email_address && !address) skipReason = 'address_removed';
    else if (!isValidEmail(address)) skipReason = 'invalid_email';
    else if (to && key === to) skipReason = 'same_as_to';
    else if (seen.has(key)) skipReason = 'duplicate';
    if (!skipReason) seen.add(key);

    return {
      recipientId: row.recipient_id,
      kind: row.contact_name_id ? 'contact' : 'address',
      contactNameId: row.contact_name_id,
      contactEmailAddress: row.contact_email_address,
      name: (row.contact_name_id ? contact?.full_name : row.name)?.trim() || null,
      email: address?.trim() || row.contact_email_address,
      status: skipReason ? 'skipped' : 'send',
      ...(skipReason ? { skipReason } : {}),
    };
  });
}

const contactIdsOf = (rows: Array<{ contact_name_id?: string | null }>): string[] =>
  [...new Set(rows.map((row) => row.contact_name_id).filter((id): id is string => Boolean(id)))];

/** One stored list as it stands, for the settings screens and the API. Not inherited. */
export async function listInvoiceCopyRecipients(
  db: Db,
  tenant: string,
  scope: InvoiceCopyRecipientScope,
): Promise<InvoiceCopyRecipientRow[]> {
  const rows = await readRows(inScope(recipients(db, tenant), scope));
  return evaluateRows(rows, await loadContacts(db, tenant, contactIdsOf(rows)));
}

/**
 * The copies that apply to an invoice. A profile that asks for no copies gets none; a profile with
 * people of its own uses them; anything else uses the client's list.
 */
export async function resolveInvoiceCopyRecipients(input: {
  knexOrTrx: Db;
  tenantId: string;
  clientId: string;
  billingProfileId?: string | null;
  toEmail?: string | null;
}): Promise<ResolvedInvoiceCopies> {
  const { knexOrTrx, tenantId, clientId, billingProfileId, toEmail } = input;

  if (billingProfileId) {
    const profile = await tenantDb(knexOrTrx, tenantId).table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId, client_id: clientId })
      .first('no_invoice_copies');
    if (profile?.no_invoice_copies) return { source: 'profile_none', copies: [] };
  }

  const all = await readRows(recipients(knexOrTrx, tenantId).where({ client_id: clientId }));
  const own = billingProfileId ? all.filter((row) => row.billing_profile_id === billingProfileId) : [];
  const rows = own.length > 0 ? own : all.filter((row) => row.billing_profile_id === null);
  const evaluated = evaluateRows(rows, await loadContacts(knexOrTrx, tenantId, contactIdsOf(rows)), toEmail);

  return {
    source: own.length > 0 ? 'profile' : 'client',
    copies: evaluated.map(({ contactEmailAddress: _chosen, ...copy }) => copy),
  };
}

/** Refuses a send whose one-off addresses are malformed or too many, before anything goes out. */
export function assertValidInvoiceCopyOverrides(overrides: InvoiceCopyOverrides | undefined): void {
  const extra = overrides?.extra ?? [];
  if (extra.length > INVOICE_COPY_ONE_OFF_LIMIT) {
    throw new InvoiceCopyRecipientError(
      'limit_exceeded',
      `At most ${INVOICE_COPY_ONE_OFF_LIMIT} addresses can be added to one invoice.`,
      { limit: INVOICE_COPY_ONE_OFF_LIMIT },
    );
  }
  const invalid = extra.find((entry) => !isValidEmail(entry.email));
  if (invalid) {
    throw new InvoiceCopyRecipientError(
      'invalid_email',
      `"${invalid.email}" is not a valid email address.`,
      { email: String(invalid.email ?? '') },
    );
  }
}

type PreparedRow = Pick<StoredRow, 'contact_name_id' | 'contact_email_address' | 'email' | 'name'>;

const rowKey = (row: PreparedRow): string =>
  row.contact_name_id
    ? `contact:${row.contact_name_id}:${row.contact_email_address ?? ''}`
    : `address:${normalizeCopyAddress(row.email)}`;

async function prepareRows(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  rows: InvoiceCopyRecipientInput[],
): Promise<PreparedRow[]> {
  if (rows.length > INVOICE_COPY_RECIPIENT_LIMIT) {
    throw new InvoiceCopyRecipientError(
      'limit_exceeded',
      `A list can hold at most ${INVOICE_COPY_RECIPIENT_LIMIT} people.`,
      { limit: INVOICE_COPY_RECIPIENT_LIMIT },
    );
  }

  const contacts = await loadContacts(trx, tenant, contactIdsOf(rows));
  const seen = new Set<string>();

  return rows.map((row) => {
    const chosen = normalizeCopyAddress(row.contact_email_address) || null;
    let prepared: PreparedRow;
    let address: string | null;

    if (row.contact_name_id) {
      if (row.email?.trim()) {
        throw new InvoiceCopyRecipientError('invalid_recipient', 'A recipient is either a contact or an email address, not both.');
      }
      const contact = contacts.get(row.contact_name_id);
      if (!contact || contact.client_id !== clientId) {
        throw new InvoiceCopyRecipientError('contact_not_on_client', 'One of the selected contacts does not belong to this client.');
      }
      address = contactAddress(contact, chosen);
      if (chosen && !address) {
        throw new InvoiceCopyRecipientError(
          'address_not_on_contact',
          `"${chosen}" is not one of the additional email addresses of ${contact.full_name ?? 'this contact'}.`,
          { email: chosen, name: contact.full_name ?? '' },
        );
      }
      prepared = { contact_name_id: row.contact_name_id, contact_email_address: chosen, email: null, name: null };
    } else {
      if (chosen || !row.email?.trim()) {
        throw new InvoiceCopyRecipientError('invalid_recipient', 'A recipient needs a contact or an email address.');
      }
      address = row.email.trim();
      if (!isValidEmail(address)) {
        throw new InvoiceCopyRecipientError('invalid_email', `"${address}" is not a valid email address.`, { email: address });
      }
      prepared = { contact_name_id: null, contact_email_address: null, email: address, name: row.name?.trim() || null };
    }

    // Compared on the address each row resolves to today, so the same inbox cannot be entered once
    // as a contact and once by hand. A contact with no email still counts once, through its key.
    for (const key of new Set([rowKey(prepared), `address:${normalizeCopyAddress(address)}`])) {
      if (key === 'address:') continue;
      if (seen.has(key)) {
        throw new InvoiceCopyRecipientError(
          'duplicate',
          address ? `"${address}" is already in the list.` : 'The same contact is in the list twice.',
          { email: address ?? '' },
        );
      }
      seen.add(key);
    }
    return prepared;
  });
}

/**
 * Replaces one list. Rows that stay keep their id, so a send dialog opened before the save still
 * drops the person its sender dropped. For a profile, `noCopies` stores "no copies for this
 * profile"; saving without it clears that switch.
 */
export async function replaceInvoiceCopyRecipients(
  trx: Knex.Transaction,
  tenant: string,
  input: InvoiceCopyRecipientScope & {
    rows: InvoiceCopyRecipientInput[];
    noCopies?: boolean;
    actorUserId?: string | null;
  },
): Promise<InvoiceCopyRecipientRow[]> {
  const { clientId, rows, noCopies = false, actorUserId } = input;
  const billingProfileId = input.billingProfileId ?? null;
  const scoped = tenantDb(trx, tenant);

  // Serializes two saves of the same client's lists, which the cap and the diff below rely on.
  const client = await scoped.table('clients').where({ client_id: clientId }).forUpdate().first('client_id');
  if (!client) throw new InvoiceCopyRecipientError('client_not_found', 'Client not found.');

  if (noCopies && (rows.length > 0 || !billingProfileId)) {
    throw new InvoiceCopyRecipientError(
      'no_copies_with_recipients',
      'Turning copies off applies to a billing profile and cannot be combined with recipients.',
    );
  }

  if (billingProfileId) {
    const updated = await scoped.table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId, client_id: clientId })
      .update({ no_invoice_copies: noCopies, updated_by: actorUserId ?? null, updated_at: trx.fn.now() });
    if (!updated) {
      throw new InvoiceCopyRecipientError('profile_not_on_client', 'That billing profile does not belong to this client.');
    }
  }

  const prepared = await prepareRows(trx, tenant, clientId, rows);
  const scope = { clientId, billingProfileId };
  const existing = new Map((await readRows(inScope(recipients(trx, tenant), scope))).map((row) => [rowKey(row), row]));

  const kept = new Set(prepared.map((row) => existing.get(rowKey(row))?.recipient_id).filter(Boolean));
  const removed = [...existing.values()].filter((row) => !kept.has(row.recipient_id)).map((row) => row.recipient_id);
  if (removed.length > 0) {
    await recipients(trx, tenant).whereIn('recipient_id', removed).delete();
  }

  const added: Array<Record<string, unknown>> = [];
  for (const [index, row] of prepared.entries()) {
    const current = existing.get(rowKey(row));
    if (!current) {
      added.push({
        tenant, client_id: clientId, billing_profile_id: billingProfileId, ...row,
        display_order: index, created_by: actorUserId ?? null,
      });
    } else if (current.display_order !== index || current.name !== row.name || current.email !== row.email) {
      await recipients(trx, tenant)
        .where({ recipient_id: current.recipient_id })
        .update({ email: row.email, name: row.name, display_order: index, updated_at: trx.fn.now() });
    }
  }
  if (added.length > 0) await recipients(trx, tenant).insert(added);

  return listInvoiceCopyRecipients(trx, tenant, scope);
}

/**
 * The contact is going away, or is leaving its client: every copy row that names it goes, except
 * those on `keepClientId`, the client it belongs to from now on.
 */
export async function removeInvoiceCopyRecipientsForContact(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  options: { keepClientId?: string } = {},
): Promise<number> {
  const query = recipients(trx, tenant).where({ contact_name_id: contactId });
  if (options.keepClientId) query.whereNot({ client_id: options.keepClientId });
  return query.delete();
}

export async function removeInvoiceCopyRecipientsForClient(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<number> {
  return recipients(trx, tenant).where({ client_id: clientId }).delete();
}

export async function removeInvoiceCopyRecipientsForProfile(
  trx: Knex.Transaction,
  tenant: string,
  billingProfileId: string,
): Promise<number> {
  return recipients(trx, tenant).where({ billing_profile_id: billingProfileId }).delete();
}

export interface ContactAddressRow {
  contact_additional_email_address_id: string;
  email_address: string;
}

/**
 * The contact's additional addresses as they are before a save rewrites them, or null when no copy
 * row points at one (the usual case, answered by one indexed lookup).
 */
export async function captureAddressesUsedByInvoiceCopies(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
): Promise<ContactAddressRow[] | null> {
  const used = await recipients(trx, tenant)
    .where({ contact_name_id: contactId })
    .whereNotNull('contact_email_address')
    .first('recipient_id');
  if (!used) return null;
  return tenantDb(trx, tenant).table('contact_additional_email_addresses')
    .where({ contact_name_id: contactId })
    .select('contact_additional_email_address_id', 'email_address');
}

/**
 * Keeps copy rows attached to the address somebody picked after a contact save has deleted and
 * re-inserted the contact's additional addresses:
 *
 *   - the address is still there: nothing changes, whatever its new row id is;
 *   - the same address row now holds other text: the copy follows the correction;
 *   - the address became the primary email: the copy becomes a primary-email row;
 *   - otherwise the address was removed, and so is the copy. It never moves to another address.
 *
 * A row that would repeat one already in its list is removed instead of moved.
 */
export async function reconcileInvoiceCopyRecipientsForContactEmails(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  change: {
    previousRows: ContactAddressRow[];
    nextRows: ContactAddressRow[];
    nextPrimaryEmail: string | null | undefined;
  },
): Promise<void> {
  const rows = await readRows(recipients(trx, tenant).where({ contact_name_id: contactId }));
  const nextAddresses = new Set(change.nextRows.map((row) => normalizeCopyAddress(row.email_address)));
  const nextById = new Map(change.nextRows.map((row) => [row.contact_additional_email_address_id, row]));
  const previousIdByAddress = new Map(
    change.previousRows.map((row) => [normalizeCopyAddress(row.email_address), row.contact_additional_email_address_id]),
  );
  const primary = normalizeCopyAddress(change.nextPrimaryEmail);
  const listKey = (row: StoredRow, address: string | null) => `${row.client_id}:${row.billing_profile_id ?? ''}:${address ?? ''}`;
  const taken = new Set(
    rows.filter((row) => !row.contact_email_address || nextAddresses.has(row.contact_email_address))
      .map((row) => listKey(row, row.contact_email_address)),
  );

  for (const row of rows) {
    const chosen = row.contact_email_address;
    if (!chosen || nextAddresses.has(chosen)) continue;

    const corrected = nextById.get(previousIdByAddress.get(chosen) ?? '');
    const target = chosen === primary ? null : normalizeCopyAddress(corrected?.email_address) || undefined;
    if (target === undefined || taken.has(listKey(row, target))) {
      await recipients(trx, tenant).where({ recipient_id: row.recipient_id }).delete();
      continue;
    }
    taken.add(listKey(row, target));
    await recipients(trx, tenant)
      .where({ recipient_id: row.recipient_id })
      .update({ contact_email_address: target, updated_at: trx.fn.now() });
  }
}

/**
 * A client is being absorbed into another. Its copies stay with the billing profiles that came from
 * it: a moved profile that was using the client's list gets that list as its own, because on the
 * target it would otherwise inherit the target's. Call after the profiles and contacts have moved.
 */
export async function moveInvoiceCopyRecipientsForClientMerge(
  trx: Knex.Transaction,
  tenant: string,
  input: { sourceClientId: string; targetClientId: string; movedProfileIds: string[] },
): Promise<number> {
  const { sourceClientId, targetClientId, movedProfileIds } = input;
  const rows = await readRows(recipients(trx, tenant).where({ client_id: sourceClientId }));
  if (rows.length === 0) return 0;

  const clientRows = rows.filter((row) => row.billing_profile_id === null);
  const profilesWithOwnRows = new Set(rows.map((row) => row.billing_profile_id).filter(Boolean));

  await recipients(trx, tenant)
    .where({ client_id: sourceClientId })
    .whereNotNull('billing_profile_id')
    .update({ client_id: targetClientId, updated_at: trx.fn.now() });

  if (clientRows.length > 0) {
    const inheriting = (await tenantDb(trx, tenant).table('client_billing_profiles')
      .whereIn('billing_profile_id', movedProfileIds)
      .where({ no_invoice_copies: false })
      .select('billing_profile_id') as Array<{ billing_profile_id: string }>)
      .map((profile) => profile.billing_profile_id)
      .filter((profileId) => !profilesWithOwnRows.has(profileId));
    const copies = inheriting.flatMap((billingProfileId) => clientRows.map((row) => ({
      tenant,
      client_id: targetClientId,
      billing_profile_id: billingProfileId,
      contact_name_id: row.contact_name_id,
      contact_email_address: row.contact_email_address,
      email: row.email,
      name: row.name,
      display_order: row.display_order,
    })));
    if (copies.length > 0) await recipients(trx, tenant).insert(copies);
    await recipients(trx, tenant).where({ client_id: sourceClientId }).delete();
  }

  return recipients(trx, tenant)
    .whereIn('billing_profile_id', movedProfileIds)
    .count<{ count: string }>('recipient_id as count')
    .first()
    .then((row) => Number(row?.count ?? 0));
}
