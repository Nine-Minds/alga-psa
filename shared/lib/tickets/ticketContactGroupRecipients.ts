import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { contactGroupMembershipQuery } from '@alga-psa/authorization/portal/contactGroupMembers.server';

export interface TicketContactGroupMember {
  contactId: string;
  email: string;
  fullName: string;
}

export interface TicketContactGroupRecipients {
  groupId: string;
  groupName: string;
  /** Active members with an email address. Empty when nobody in the group can be mailed. */
  members: TicketContactGroupMember[];
}

/** The members an email can reach: active, with an address. Aliases as in `contactGroupMembershipQuery`. */
function mailableMembersQuery(conn: Knex | Knex.Transaction, tenant: string): Knex.QueryBuilder {
  return contactGroupMembershipQuery(conn, tenant)
    .whereRaw('c.is_inactive IS NOT TRUE')
    .whereRaw("btrim(coalesce(c.email, '')) <> ''");
}

/** Number of members of each group an email about a ticket would reach; a group that reaches nobody is absent. */
export async function countMailableMembersForGroups(
  conn: Knex | Knex.Transaction,
  tenant: string,
  groupIds: readonly string[]
): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const rows = await mailableMembersQuery(conn, tenant)
    .whereIn('cvgc.group_id', [...groupIds])
    .groupBy('cvgc.group_id')
    .select('cvgc.group_id')
    .count('c.contact_name_id as mailable_count') as unknown as Array<{ group_id: string; mailable_count: string | number }>;
  return new Map(rows.map((row) => [row.group_id, Number(row.mailable_count)]));
}

/**
 * Whom each ticket's contact group reaches by email, in one statement for any number of tickets. A
 * ticket without a group, or whose stored group is not of its client, is absent from the map.
 */
export async function listTicketContactGroupRecipients(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ticketIds: readonly string[]
): Promise<Map<string, TicketContactGroupRecipients>> {
  const recipients = new Map<string, TicketContactGroupRecipients>();
  if (ticketIds.length === 0) return recipients;

  const db = tenantDb(conn, tenant);
  const mailable = mailableMembersQuery(conn, tenant)
    .select('cvgc.tenant', 'cvgc.group_id', 'c.contact_name_id', 'c.email', 'c.full_name')
    .as('m');
  const query = db.table('tickets as t');
  db.tenantJoin(query, 'client_portal_visibility_groups as g', 'g.group_id', 't.contact_group_id', {
    on: (join) => { join.andOn('g.client_id', '=', 't.client_id'); },
  });
  db.tenantJoinSubquery(query, mailable, 'm.group_id', 'g.group_id', {
    type: 'left',
    rootTenantColumn: 't.tenant',
    joinedTenantColumn: 'm.tenant',
  });

  const rows: Array<{
    ticket_id: string; group_id: string; group_name: string;
    contact_name_id: string | null; email: string | null; full_name: string | null;
  }> = await query
    .whereIn('t.ticket_id', [...ticketIds])
    .select('t.ticket_id', 'g.group_id', 'g.name as group_name', 'm.contact_name_id', 'm.email', 'm.full_name')
    .orderBy([{ column: 'm.full_name' }, { column: 'm.contact_name_id' }]);

  for (const row of rows) {
    let group = recipients.get(row.ticket_id);
    if (!group) {
      group = { groupId: row.group_id, groupName: row.group_name, members: [] };
      recipients.set(row.ticket_id, group);
    }
    if (row.contact_name_id && row.email) {
      group.members.push({ contactId: row.contact_name_id, email: row.email.trim(), fullName: row.full_name ?? '' });
    }
  }
  return recipients;
}

/** {@link listTicketContactGroupRecipients} for one ticket. */
export async function getTicketContactGroupRecipients(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string
): Promise<TicketContactGroupRecipients | null> {
  return (await listTicketContactGroupRecipients(conn, tenant, [ticketId])).get(ticketId) ?? null;
}
