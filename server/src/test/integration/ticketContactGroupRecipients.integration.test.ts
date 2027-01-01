/**
 * Whom a ticket's contact group reaches by email, against the migrated schema, and that the answer
 * rests on the same membership the client portal grants access by.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import {
  getTicketContactGroupRecipients,
  listTicketContactGroupRecipients,
} from '@alga-psa/shared/lib/tickets/ticketContactGroupRecipients';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

let db: Knex;
let tenant: string;
let acme: string;
let globex: string;
let board: string;
const table = (name: string) => tenantDb(db, tenant).table(name);

async function insertGroup(client_id: string, name: string): Promise<string> {
  const group_id = uuidv4();
  await table('client_portal_visibility_groups').insert({ tenant, group_id, client_id, name, limits_portal_visibility: false });
  return group_id;
}
async function insertContact(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const contact_name_id = uuidv4();
  await table('contacts').insert({ tenant, contact_name_id, client_id: acme, full_name: name, email: `${contact_name_id}@example.com`, ...extra });
  return contact_name_id;
}
async function insertTicket(contact_group_id: string | null, client_id = acme): Promise<string> {
  const ticket_id = uuidv4();
  await table('tickets').insert({ tenant, ticket_id, ticket_number: ticket_id.slice(0, 8), title: 'Printer offline', client_id, board_id: board, contact_group_id });
  return ticket_id;
}
const names = async (ticketId: string) =>
  (await getTicketContactGroupRecipients(db, tenant, ticketId))?.members.map((member) => member.fullName);

describe('ticket contact group recipients (migrated database)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = await createTenant(db, `Group mail ${uuidv4().slice(0, 8)}`);
    acme = await createClient(db, tenant, 'Acme');
    globex = await createClient(db, tenant, 'Globex');
    board = uuidv4();
    await table('boards').insert({ tenant, board_id: board, board_name: 'Support', is_default: true, client_portal_visible: true });
  }, 900_000);

  afterAll(async () => { await db?.destroy(); });

  it('returns the active members that have an email address, in name order', async () => {
    const group = await insertGroup(acme, 'Approvers');
    const [bob, ann, gone, silent] = [
      await insertContact('Bob'), await insertContact('Ann'),
      await insertContact('Gone', { is_inactive: true }), await insertContact('Silent', { email: null }),
    ];
    for (const contact of [bob, ann, gone, silent]) await setContactGroups(db, tenant, contact, group);
    await insertContact('Outsider');

    expect(await getTicketContactGroupRecipients(db, tenant, await insertTicket(group))).toEqual({
      groupId: group,
      groupName: 'Approvers',
      members: [
        { contactId: ann, email: `${ann}@example.com`, fullName: 'Ann' },
        { contactId: bob, email: `${bob}@example.com`, fullName: 'Bob' },
      ],
    });
  });

  it('leaves out a contact who moved to another client, and a group of another client', async () => {
    const group = await insertGroup(acme, 'Movers');
    const stayed = await insertContact('Stayed');
    const moved = await insertContact('Moved');
    await setContactGroups(db, tenant, stayed, group);
    await setContactGroups(db, tenant, moved, group);
    const ticket = await insertTicket(group);
    expect(await names(ticket)).toEqual(['Moved', 'Stayed']);

    await table('contacts').where({ contact_name_id: moved }).update({ client_id: globex });
    expect(await names(ticket)).toEqual(['Stayed']);

    await table('tickets').where({ ticket_id: ticket }).update({ client_id: globex });
    expect(await getTicketContactGroupRecipients(db, tenant, ticket)).toBeNull();
  });

  it('tells an empty group from no group', async () => {
    const empty = await insertGroup(acme, 'Nobody yet');
    expect(await getTicketContactGroupRecipients(db, tenant, await insertTicket(empty)))
      .toEqual({ groupId: empty, groupName: 'Nobody yet', members: [] });
    expect(await getTicketContactGroupRecipients(db, tenant, await insertTicket(null))).toBeNull();
  });

  it('answers any number of tickets in one statement, and none for no ticket', async () => {
    const [first, second] = [await insertGroup(acme, 'First'), await insertGroup(acme, 'Second')];
    await setContactGroups(db, tenant, await insertContact('Both'), first, second);
    const tickets = [await insertTicket(first), await insertTicket(second), await insertTicket(null)];
    const statements: string[] = [];
    const record = (query: { sql: string }) => statements.push(query.sql);
    db.on('query', record);
    try {
      const groups = await listTicketContactGroupRecipients(db, tenant, tickets);
      expect([...groups.values()].map((group) => group.groupName).sort()).toEqual(['First', 'Second']);
      expect(statements).toHaveLength(1);
      expect((await listTicketContactGroupRecipients(db, tenant, [])).size).toBe(0);
      expect(statements).toHaveLength(1);
    } finally {
      db.removeListener('query', record);
    }
  });

  it('agrees with portal access on who is a member', async () => {
    // Members see only their own tickets, so nothing but the ticket's group can open it for them.
    const [group, own] = [await insertGroup(acme, 'Shared'), await insertGroup(acme, 'Own tickets')];
    await table('client_portal_visibility_groups').where({ group_id: own }).update({ limits_portal_visibility: true, ticket_scope: 'contact' });
    await table('client_portal_visibility_group_boards').insert({ tenant, group_id: own, board_id: board });
    const login = async (contact_id: string) => {
      const user_id = await createUser(db, tenant, { user_type: 'client' });
      await table('users').where({ user_id }).update({ contact_id });
      return user_id;
    };
    const [member, former] = [await insertContact('Member'), await insertContact('Former')];
    const logins = [await login(member), await login(former)];
    await setContactGroups(db, tenant, member, own, group);
    await setContactGroups(db, tenant, former, own, group);
    const ticket = await insertTicket(group);
    const opens = () => Promise.all(logins.map((user) => canReadTicket(db, tenant, user, ticket)));

    expect(await names(ticket)).toEqual(['Former', 'Member']);
    expect(await opens()).toEqual([true, true]);

    await setContactGroups(db, tenant, former, own);
    expect(await names(ticket)).toEqual(['Member']);
    expect(await opens()).toEqual([true, false]);
  });
});
