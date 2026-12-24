import type { Knex } from 'knex';

const MEMBERSHIPS = 'client_portal_visibility_group_contacts';

/**
 * Makes `groupIds` the contact groups the contact is in; none takes it out of all. Writes the rows
 * directly, so a test can also store what the app refuses, such as a group of another client.
 */
export async function setContactGroups(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contactId: string,
  ...groupIds: string[]
): Promise<void> {
  await conn(MEMBERSHIPS).where({ tenant, contact_name_id: contactId }).del();
  if (groupIds.length > 0) {
    await conn(MEMBERSHIPS).insert(groupIds.map((group_id) => ({ tenant, group_id, contact_name_id: contactId })));
  }
}

/** The ids of the groups the contact is in, sorted. */
export async function contactGroupIds(conn: Knex | Knex.Transaction, tenant: string, contactId: string): Promise<string[]> {
  return conn(MEMBERSHIPS).where({ tenant, contact_name_id: contactId }).orderBy('group_id').pluck('group_id');
}
