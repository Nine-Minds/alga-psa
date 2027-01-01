import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Contact group membership (`client_portal_visibility_group_contacts`): a contact can be in several
 * groups of its own client. The staff screens, the client portal and the REST API all write through
 * here, so the one rule lives in one place: contact and group belong to the same client.
 */

type Conn = Knex | Knex.Transaction;

const MEMBERSHIPS = 'client_portal_visibility_group_contacts';
const GROUPS = 'client_portal_visibility_groups';

export interface ContactGroupSummary {
  group_id: string;
  name: string;
  limits_portal_visibility: boolean;
}

export interface ContactGroupMemberRow {
  group_id: string;
  contact_name_id: string;
  full_name: string;
  email: string | null;
  is_inactive: boolean;
}

export type ContactGroupMembershipErrorCode = 'GROUP_NOT_FOUND' | 'CONTACT_NOT_FOUND';

/** The group does not exist, or a contact or group is not of the client it is being linked in. */
export class ContactGroupMembershipError extends Error {
  constructor(readonly code: ContactGroupMembershipErrorCode, readonly ids: string[]) {
    super(code === 'GROUP_NOT_FOUND' ? 'Contact group not found' : 'Contact not found');
    this.name = 'ContactGroupMembershipError';
  }
}

export function isContactGroupMembershipError(error: unknown): error is ContactGroupMembershipError {
  return error instanceof Error && error.name === 'ContactGroupMembershipError';
}

const unique = (ids: readonly string[]): string[] => [...new Set(ids.filter(Boolean))];

/** The groups each contact is in, by name. A contact with none is absent; another client's group is never listed. */
export async function listGroupsForContacts(
  conn: Conn,
  tenant: string,
  contacts: ReadonlyArray<{ contact_name_id: string; client_id?: string | null }>
): Promise<Map<string, ContactGroupSummary[]>> {
  const result = new Map<string, ContactGroupSummary[]>();
  const clientByContact = new Map(contacts.map((contact) => [contact.contact_name_id, contact.client_id ?? null]));
  if (clientByContact.size === 0) return result;

  const db = tenantDb(conn, tenant);
  const query = db.table(`${MEMBERSHIPS} as m`);
  db.tenantJoin(query, `${GROUPS} as g`, 'g.group_id', 'm.group_id');
  const rows: Array<ContactGroupSummary & { contact_name_id: string; client_id: string }> = await query
    .whereIn('m.contact_name_id', [...clientByContact.keys()])
    .select('m.contact_name_id', 'g.client_id', 'g.group_id', 'g.name', 'g.limits_portal_visibility')
    .orderBy('g.name');
  for (const { contact_name_id, client_id, group_id, name, limits_portal_visibility } of rows) {
    if (clientByContact.get(contact_name_id) !== client_id) continue;
    const groups = result.get(contact_name_id) ?? [];
    groups.push({ group_id, name, limits_portal_visibility: limits_portal_visibility !== false });
    result.set(contact_name_id, groups);
  }
  return result;
}

/** Members of groups of one client, by name. `narrow` limits them to the contacts the caller may see (alias `c`). */
export async function listMembersForGroups(
  conn: Conn,
  tenant: string,
  { clientId, groupIds, narrow }: {
    clientId: string;
    groupIds: readonly string[];
    narrow?: <T extends Knex.QueryBuilder>(query: T) => T;
  }
): Promise<ContactGroupMemberRow[]> {
  if (groupIds.length === 0) return [];
  const db = tenantDb(conn, tenant);
  const query = db.table(`${MEMBERSHIPS} as m`);
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
  query.where('c.client_id', clientId).whereIn('m.group_id', [...groupIds]);
  narrow?.(query);
  const rows: ContactGroupMemberRow[] = await query
    .select('m.group_id', 'c.contact_name_id', 'c.full_name', 'c.email', 'c.is_inactive')
    .orderBy('c.full_name');
  return rows.map((row) => ({ ...row, is_inactive: Boolean(row.is_inactive) }));
}

/** Number of members of each group of one client; a group without members is absent. */
export async function countMembersForGroups(
  conn: Conn,
  tenant: string,
  { clientId, groupIds }: { clientId: string; groupIds: readonly string[] }
): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const db = tenantDb(conn, tenant);
  const query = db.table(`${MEMBERSHIPS} as m`);
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
  const rows = await query
    .where('c.client_id', clientId)
    .whereIn('m.group_id', [...groupIds])
    .groupBy('m.group_id')
    .select('m.group_id')
    .count('m.contact_name_id as member_count') as unknown as Array<{ group_id: string; member_count: string | number }>;
  return new Map(rows.map((row) => [row.group_id, Number(row.member_count)]));
}

/**
 * The boards the contact's limiting groups allow together, or null when no group limits the contact.
 * Boards only: ticket access as the portal decides it lives in @alga-psa/authorization/portal/visibility.
 */
export async function resolveContactBoardRestriction(
  conn: Conn,
  tenant: string,
  contact: { contact_name_id: string; client_id: string | null }
): Promise<string[] | null> {
  const groups = (await listGroupsForContacts(conn, tenant, [contact])).get(contact.contact_name_id) ?? [];
  const limiting = groups.filter((group) => group.limits_portal_visibility).map((group) => group.group_id);
  if (limiting.length === 0) return null;
  const boardIds: string[] = await tenantDb(conn, tenant).table('client_portal_visibility_group_boards')
    .whereIn('group_id', limiting)
    .pluck('board_id');
  return unique(boardIds);
}

/** Locks the contacts, so one that is being moved to another client cannot keep a group of the old one. */
async function assertContactsOfClient(trx: Conn, tenant: string, clientId: string, contactIds: string[]): Promise<void> {
  if (contactIds.length === 0) return;
  const found: string[] = await tenantDb(trx, tenant).table('contacts')
    .where({ client_id: clientId })
    .whereIn('contact_name_id', contactIds)
    .orderBy('contact_name_id')
    .forUpdate()
    .pluck('contact_name_id');
  const missing = contactIds.filter((id) => !found.includes(id));
  if (missing.length > 0) throw new ContactGroupMembershipError('CONTACT_NOT_FOUND', missing);
}

async function clientOfGroup(trx: Conn, tenant: string, groupId: string): Promise<string> {
  const group = await tenantDb(trx, tenant).table(GROUPS).where({ group_id: groupId }).first('client_id');
  if (!group) throw new ContactGroupMembershipError('GROUP_NOT_FOUND', [groupId]);
  return group.client_id;
}

async function insertMemberships(
  trx: Conn,
  tenant: string,
  links: Array<{ group_id: string; contact_name_id: string }>,
  createdBy: string | null | undefined
): Promise<void> {
  if (links.length === 0) return;
  await tenantDb(trx, tenant).table(MEMBERSHIPS)
    .insert(links.map((link) => ({ tenant, ...link, created_by: createdBy ?? null })))
    .onConflict(['tenant', 'group_id', 'contact_name_id'])
    .ignore();
}

/** Idempotent: a contact that is already a member stays one. */
export async function addContactsToGroup(
  trx: Knex.Transaction,
  tenant: string,
  { groupId, contactIds, createdBy }: { groupId: string; contactIds: readonly string[]; createdBy?: string | null }
): Promise<void> {
  const ids = unique(contactIds);
  await assertContactsOfClient(trx, tenant, await clientOfGroup(trx, tenant, groupId), ids);
  await insertMemberships(trx, tenant, ids.map((contact_name_id) => ({ group_id: groupId, contact_name_id })), createdBy);
}

export async function removeContactFromGroup(
  trx: Knex.Transaction,
  tenant: string,
  { groupId, contactId }: { groupId: string; contactId: string }
): Promise<boolean> {
  const removed = await tenantDb(trx, tenant).table(MEMBERSHIPS)
    .where({ group_id: groupId, contact_name_id: contactId })
    .delete();
  return removed > 0;
}

/** Makes `groupIds` the contact's whole set of groups. Memberships that stay are not rewritten. */
export async function replaceContactGroups(
  trx: Knex.Transaction,
  tenant: string,
  { contactId, groupIds, createdBy }: { contactId: string; groupIds: readonly string[]; createdBy?: string | null }
): Promise<void> {
  const ids = unique(groupIds);
  const db = tenantDb(trx, tenant);
  const contact = await db.table('contacts').where({ contact_name_id: contactId }).forUpdate().first('client_id');
  if (!contact) throw new ContactGroupMembershipError('CONTACT_NOT_FOUND', [contactId]);
  if (ids.length > 0) {
    const found: string[] = contact.client_id
      ? await db.table(GROUPS).where({ client_id: contact.client_id }).whereIn('group_id', ids).pluck('group_id')
      : [];
    const missing = ids.filter((id) => !found.includes(id));
    if (missing.length > 0) throw new ContactGroupMembershipError('GROUP_NOT_FOUND', missing);
  }
  await db.table(MEMBERSHIPS).where({ contact_name_id: contactId }).whereNotIn('group_id', ids).delete();
  await insertMemberships(trx, tenant, ids.map((group_id) => ({ group_id, contact_name_id: contactId })), createdBy);
}

/**
 * Makes `contactIds` the group's whole set of members. Memberships that stay are not rewritten, and
 * `keepContactIds` stay whatever the caller asked: the members it is not allowed to see.
 */
export async function replaceGroupMembers(
  trx: Knex.Transaction,
  tenant: string,
  { groupId, contactIds, keepContactIds = [], createdBy }: {
    groupId: string;
    contactIds: readonly string[];
    keepContactIds?: readonly string[];
    createdBy?: string | null;
  }
): Promise<void> {
  const ids = unique(contactIds);
  await assertContactsOfClient(trx, tenant, await clientOfGroup(trx, tenant, groupId), ids);
  await tenantDb(trx, tenant).table(MEMBERSHIPS)
    .where({ group_id: groupId })
    .whereNotIn('contact_name_id', unique([...ids, ...keepContactIds]))
    .delete();
  await insertMemberships(trx, tenant, ids.map((contact_name_id) => ({ group_id: groupId, contact_name_id })), createdBy);
}

/** Takes the contact out of every group and says which ones, whatever client they belong to. */
export async function removeAllForContact(
  conn: Conn,
  tenant: string,
  contactId: string
): Promise<Array<{ group_id: string; name: string }>> {
  const db = tenantDb(conn, tenant);
  const query = db.table(`${MEMBERSHIPS} as m`);
  db.tenantJoin(query, `${GROUPS} as g`, 'g.group_id', 'm.group_id');
  const groups: Array<{ group_id: string; name: string }> = await query
    .where('m.contact_name_id', contactId)
    .select('g.group_id', 'g.name')
    .orderBy('g.name');
  await db.table(MEMBERSHIPS).where({ contact_name_id: contactId }).delete();
  return groups;
}
