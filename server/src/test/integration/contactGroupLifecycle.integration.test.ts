/**
 * Contact groups against the migrated schema: the MSP actions, group delete, client delete through every
 * path, and a contact leaving its groups when it changes client. Nothing may keep pointing at a group
 * that is gone.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { contactGroupIds, setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

const state = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any, denied: new Set<string>() }));
const allowed = (resource: string, action: string) => !state.denied.has(`${resource}:${action}`);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: state.knex, tenant: state.tenant })),
  getConnection: vi.fn(async () => state.knex),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(state.user, { tenant: state.tenant }, ...args),
  ...(await import('../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(async (_user: unknown, resource: string, action: string) => allowed(resource, action))),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { ContactModel, clearContactGroupForClientChange, deleteContactCascade } from '@alga-psa/shared/models/contactModel';
import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { getClientContactVisibilityContext } from '@alga-psa/tickets/lib/clientPortalVisibility.server';
import * as groups from '../../../../packages/clients/src/actions/contactGroupActions';
import * as portalGroups from '../../../../packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions';
import {
  getContactClientChangeImpact,
  getContactGroupIdsForContact,
  setContactGroupsForContact,
  updateContactsForClient,
} from '../../../../packages/clients/src/actions/contact-actions/contactActions';
import { deleteClient } from '../../../../packages/clients/src/actions/clientActions';
import { ClientService } from '../../lib/api/services/ClientService';
import { ContactService } from '../../lib/api/services/ContactService';
import { validateAudienceReferences } from '../../lib/service-requests/definitionAudience';

const HOOK_TIMEOUT = 300_000;
const GROUPS = 'client_portal_visibility_groups';
const GROUP_BOARDS = 'client_portal_visibility_group_boards';

let db: Knex;
const table = (name: string) => tenantDb(db, state.tenant).table(name);

async function insertClient(name = 'Client'): Promise<string> {
  const client_id = uuidv4();
  await table('clients').insert({ tenant: state.tenant, client_id, client_name: `${name} ${client_id.slice(0, 8)}`, billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false });
  return client_id;
}
async function insertContact(client_id: string | null, ...groupIds: string[]): Promise<string> {
  const contact_name_id = uuidv4();
  await table('contacts').insert({ tenant: state.tenant, contact_name_id, client_id, full_name: `Contact ${contact_name_id.slice(0, 8)}`, email: `${contact_name_id}@example.com` });
  await setContactGroups(db, state.tenant, contact_name_id, ...groupIds);
  return contact_name_id;
}
async function insertBoard(): Promise<string> {
  const board_id = uuidv4();
  await table('boards').insert({ tenant: state.tenant, board_id, board_name: `Board ${board_id.slice(0, 8)}`, is_inactive: false });
  return board_id;
}
/** Leaves `limits_portal_visibility` to the database, like a row that predates the column. */
async function insertGroup(client_id: string, boardIds: string[] = [], extra: Record<string, unknown> = {}): Promise<string> {
  const group_id = uuidv4();
  await table(GROUPS).insert({ tenant: state.tenant, group_id, client_id, name: `Group ${group_id.slice(0, 8)}`, ...extra });
  for (const board_id of boardIds) await table(GROUP_BOARDS).insert({ tenant: state.tenant, group_id, board_id });
  return group_id;
}
async function insertForm(name: string, audience: object): Promise<string> {
  const definition_id = uuidv4();
  await table('service_request_definitions').insert({
    tenant: state.tenant, definition_id, name, form_schema: { fields: [] }, execution_provider: 'store-only', execution_config: {},
    form_behavior_provider: 'basic', form_behavior_config: {}, visibility_provider: 'all-authenticated-client-users', visibility_config: {},
    lifecycle_state: 'draft', audience: JSON.stringify(audience),
  });
  return definition_id;
}
async function insertTicket(client_id: string, contact_group_id: string | null): Promise<string> {
  const ticket_id = uuidv4();
  await table('tickets').insert({
    tenant: state.tenant, ticket_id, ticket_number: `CG-${ticket_id.slice(0, 8)}`, title: 'Shared', client_id, contact_group_id, entered_at: db.fn.now(),
  });
  return ticket_id;
}
const inGroups = (...value: string[]) => ({ path: 'contact.group.id', operator: 'in' as const, value });
const forClient = (id: string) => ({ path: 'client.id', operator: 'in' as const, value: [id] });
const audienceOf = async (definition_id: string) => (await table('service_request_definitions').where({ definition_id }).first('audience')).audience;
const groupsOf = (contact_name_id: string) => contactGroupIds(db, state.tenant, contact_name_id);

async function expectNothingPointsAt(groupId: string) {
  expect(await table(GROUPS).where({ group_id: groupId })).toEqual([]);
  expect(await table(GROUP_BOARDS).where({ group_id: groupId })).toEqual([]);
  expect(await table('client_portal_visibility_group_contacts').where({ group_id: groupId })).toEqual([]);
  const forms = await table('service_request_definitions').select('audience');
  expect(JSON.stringify(forms)).not.toContain(groupId);
  expect(await table('tickets').where({ contact_group_id: groupId })).toEqual([]);
}

const serviceContext = () => ({ tenant: state.tenant, userId: state.user.user_id, user: state.user }) as any;

describe('contact group lifecycle (migrated database)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    state.knex = db;
    state.tenant = await createTenant(db, `Contact groups ${uuidv4().slice(0, 8)}`);
    const userId = await createUser(db, state.tenant, { user_type: 'internal', first_name: 'Glinda', last_name: 'Good' });
    state.user = { user_id: userId, user_type: 'internal', tenant: state.tenant, roles: [], email: 'glinda@example.com' };
  }, HOOK_TIMEOUT);

  beforeEach(() => state.denied.clear());

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  describe('portal limit', () => {
    it('a group stored without the setting still limits: only its boards, and none when it has none', async () => {
      const client = await insertClient();
      const board = await insertBoard();
      const limited = await insertGroup(client, [board]);
      const empty = await insertGroup(client);
      expect(await table(GROUPS).whereIn('group_id', [limited, empty]).pluck('limits_portal_visibility')).toEqual([true, true]);

      const seen = async (contactId: string) =>
        db.transaction(async (trx) => (await getClientContactVisibilityContext(trx, state.tenant, contactId)).visibleBoardIds);
      expect(await seen(await insertContact(client, limited))).toEqual([board]);
      expect(await seen(await insertContact(client, empty))).toEqual([]);
    });

    it('a group created by staff does not limit unless asked, and ignores boards and scopes', async () => {
      const client = await insertClient();
      const board = await insertBoard();
      const { group_id } = await groups.createClientContactGroup(client, {
        name: ' Approvers ', boardIds: [board], ticketScope: 'contact',
      }) as { group_id: string };

      const { groups: listed } = await groups.listClientContactGroups(client) as { groups: groups.ClientContactGroup[] };
      expect(listed).toEqual([expect.objectContaining({
        group_id, name: 'Approvers', limits_portal_visibility: false, ticket_scope: 'client', service_request_scope: 'contact', boards: [], members: [],
      })]);
    });

    it('saves the service request scope with the limit off, and keeps it when it is not sent', async () => {
      const client = await insertClient();
      const { group_id } = await groups.createClientContactGroup(client, { name: 'HR', serviceRequestScope: 'group' }) as { group_id: string };
      const stored = () => table(GROUPS).where({ group_id }).first('limits_portal_visibility', 'ticket_scope', 'service_request_scope');
      expect(await stored()).toEqual({ limits_portal_visibility: false, ticket_scope: 'client', service_request_scope: 'group' });

      await groups.updateClientContactGroup(group_id, { name: 'HR', limitsPortalVisibility: false });
      expect(await stored()).toMatchObject({ service_request_scope: 'group' });
      await groups.updateClientContactGroup(group_id, { name: 'HR', limitsPortalVisibility: false, serviceRequestScope: 'client' });
      expect(await stored()).toMatchObject({ service_request_scope: 'client' });
      expect(await groups.updateClientContactGroup(group_id, { name: 'HR', serviceRequestScope: 'everyone' as never })).toHaveProperty('actionError');
    });

    it('switching the limit off keeps the setup for switching it back on', async () => {
      const client = await insertClient();
      const board = await insertBoard();
      const id = await insertGroup(client, [board], { ticket_scope: 'contact' });

      await groups.updateClientContactGroup(id, { name: 'Named', limitsPortalVisibility: false });

      const { groups: listed } = await groups.listClientContactGroups(client) as { groups: groups.ClientContactGroup[] };
      expect(listed[0]).toMatchObject({ name: 'Named', limits_portal_visibility: false, ticket_scope: 'contact', boards: [{ board_id: board }] });
    });

    it('refuses an unknown board and a blank name', async () => {
      const client = await insertClient();
      expect(await groups.createClientContactGroup(client, { name: 'X', limitsPortalVisibility: true, boardIds: [uuidv4()] }))
        .toMatchObject({ messageKey: 'msp/contacts:errors.contact.boardsInvalid' });
      expect(await groups.createClientContactGroup(client, { name: '  ' }))
        .toMatchObject({ messageKey: 'msp/contacts:errors.contact.groupNameRequired' });
      expect(await table(GROUPS).where({ client_id: client })).toEqual([]);
    });
  });

  describe('members and permissions', () => {
    it('adds a contact to several groups, and removing it from one keeps the others', async () => {
      const client = await insertClient();
      const [first, second] = [await insertGroup(client), await insertGroup(client)].sort();
      const contact = await insertContact(client);

      expect(await groups.addContactToGroup(first, contact)).toEqual({ ok: true });
      expect(await groups.addContactToGroup(second, contact)).toEqual({ ok: true });
      expect(await groups.addContactToGroup(second, contact)).toEqual({ ok: true });
      expect(await groupsOf(contact)).toEqual([first, second]);
      expect(await groups.getClientContactGroupOptions(client)).toMatchObject({
        contacts: [{ contact_name_id: contact, group_ids: expect.arrayContaining([first, second]) }],
      });

      await groups.removeContactFromGroup(first, contact);
      expect(await groupsOf(contact)).toEqual([second]);
      await groups.removeContactFromGroup(second, contact);
      expect(await groupsOf(contact)).toEqual([]);
    });

    it('T031: the groups set on a contact decide at once what it sees in the portal', async () => {
      const client = await insertClient();
      const [boardOne, boardTwo] = [await insertBoard(), await insertBoard()];
      const all = await insertGroup(client, [boardOne]);
      const own = await insertGroup(client, [boardTwo], { ticket_scope: 'contact' });
      const contact = await insertContact(client, all);
      const visibility = () => db.transaction((trx) => getClientContactVisibilityContext(trx, state.tenant, contact));
      expect(await visibility()).toMatchObject({ visibleBoardIds: [boardOne], effectiveTicketScope: 'client' });

      expect(await setContactGroupsForContact(contact, [all, own])).toBeUndefined();
      const both = await visibility();
      expect([...both.visibleBoardIds!].sort()).toEqual([boardOne, boardTwo].sort());
      expect(both).toMatchObject({ effectiveTicketScope: 'contact', wholeClientBoardIds: [boardOne] });
      expect((await getContactGroupIdsForContact(contact) as { group_ids: string[] }).group_ids.sort()).toEqual([all, own].sort());

      expect(await setContactGroupsForContact(contact, [own])).toBeUndefined();
      expect(await visibility()).toMatchObject({ visibleBoardIds: [boardTwo], effectiveTicketScope: 'contact' });

      const foreign = await insertGroup(await insertClient());
      expect(await setContactGroupsForContact(contact, [own, foreign]))
        .toMatchObject({ messageKey: 'msp/contacts:errors.contact.assignedGroupInvalid' });
      expect(await groupsOf(contact)).toEqual([own]);
      expect(await setContactGroupsForContact(contact, [])).toBeUndefined();
      expect(await visibility()).toMatchObject({ visibleBoardIds: null, visibilityGroupIds: [] });
    });

    it('a stored membership in a group of another client neither grants nor restricts', async () => {
      const foreign = await insertGroup(await insertClient(), [await insertBoard()], { ticket_scope: 'contact' });
      const contact = await insertContact(await insertClient(), foreign);
      expect(await db.transaction((trx) => getClientContactVisibilityContext(trx, state.tenant, contact)))
        .toMatchObject({ visibleBoardIds: null, visibilityGroupIds: [], effectiveTicketScope: 'client' });
      expect(await getContactGroupIdsForContact(contact)).toEqual({ group_ids: [] });
    });

    it('a client admin of the portal adds and removes members of its own client', async () => {
      const client = await insertClient();
      const [first, second] = [await insertGroup(client), await insertGroup(client)].sort();
      const contact = await insertContact(client, first);
      const admin = await insertContact(client);
      const stranger = await insertContact(await insertClient());
      await table('contacts').where({ contact_name_id: admin }).update({ is_client_admin: true });
      const staff = state.user;
      state.user = { ...staff, user_type: 'client', contact_id: admin };
      try {
        expect(await portalGroups.addClientPortalVisibilityGroupMember({ groupId: second, contactId: contact })).toBeUndefined();
        expect(await groupsOf(contact)).toEqual([first, second]);
        expect(await portalGroups.getClientPortalVisibilityContacts()).toEqual(expect.arrayContaining([
          expect.objectContaining({ contact_name_id: contact, group_ids: expect.arrayContaining([first, second]) }),
        ]));
        expect(await portalGroups.removeClientPortalVisibilityGroupMember({ groupId: first, contactId: contact })).toBeUndefined();
        expect(await groupsOf(contact)).toEqual([second]);
        expect(await portalGroups.addClientPortalVisibilityGroupMember({ groupId: first, contactId: stranger })).toHaveProperty('permissionError');
        expect(await groupsOf(stranger)).toEqual([]);
      } finally {
        state.user = staff;
      }
    });

    it('never adds a contact of another client', async () => {
      const group = await insertGroup(await insertClient());
      const stranger = await insertContact(await insertClient());
      expect(await groups.addContactToGroup(group, stranger)).toMatchObject({ messageKey: 'msp/contacts:errors.contact.notFound' });
      expect(await groupsOf(stranger)).toEqual([]);
    });

    it('view-only staff can list groups and change nothing', async () => {
      const client = await insertClient();
      const group = await insertGroup(client);
      const contact = await insertContact(client, group);
      state.denied.add('contact:update');

      expect(await groups.listClientContactGroups(client)).toMatchObject({
        canManage: false, groups: [{ group_id: group, members: [{ contact_name_id: contact }] }],
      });
      for (const attempt of [
        groups.getClientContactGroupOptions(client),
        groups.createClientContactGroup(client, { name: 'X' }),
        groups.updateClientContactGroup(group, { name: 'X' }),
        groups.getContactGroupDeleteImpact(group),
        groups.deleteClientContactGroup(group, { confirmed: true }),
        groups.addContactToGroup(group, contact),
        groups.removeContactFromGroup(group, contact),
      ]) expect(await attempt).toHaveProperty('permissionError');
      expect(await groupsOf(contact)).toEqual([group]);

      state.denied.add('contact:read');
      expect(await groups.listClientContactGroups(client)).toHaveProperty('permissionError');
    });
  });

  describe('delete', () => {
    it('names members and forms first, then leaves nothing pointing at the group', async () => {
      const client = await insertClient();
      const group = await insertGroup(client, [await insertBoard()]);
      const kept = await insertGroup(client);
      const member = await insertContact(client, group, kept);
      const bystander = await insertContact(client, kept);
      const onlyThis = await insertForm('A only this group', { join: 'or', clauses: [inGroups(group)] });
      const mixed = await insertForm('B mixed', { join: 'or', clauses: [inGroups(group, kept)] });

      expect(await groups.deleteClientContactGroup(group)).toMatchObject({
        ok: false,
        code: 'CONFIRMATION_REQUIRED',
        usage: {
          limitsPortalVisibility: true,
          serviceRequestScope: 'contact',
          members: [{ contact_name_id: member }],
          serviceRequests: [
            { definition_id: onlyThis, leftWithoutAudience: true },
            { definition_id: mixed, leftWithoutAudience: false },
          ],
        },
      });
      expect(await groupsOf(member)).toEqual([group, kept].sort());

      expect(await groups.deleteClientContactGroup(group, { confirmed: true })).toEqual({ ok: true });

      await expectNothingPointsAt(group);
      // Only this group goes: the member keeps its other one.
      expect(await groupsOf(member)).toEqual([kept]);
      expect(await table('contacts').where({ contact_name_id: member }).first('client_id')).toEqual({ client_id: client });
      expect(await groupsOf(bystander)).toEqual([kept]);
      // Offered to nobody, never to everybody.
      expect(await audienceOf(onlyThis)).toEqual({ join: 'or', clauses: [] });
      expect(await audienceOf(mixed)).toEqual({ join: 'or', clauses: [inGroups(kept)] });
      for (const id of [onlyThis, mixed]) expect(await validateAudienceReferences(db, state.tenant, await audienceOf(id))).toEqual([]);
      expect(await table('audit_logs').where({ operation: 'contact_group_deleted', record_id: group }).first())
        .toMatchObject({ user_id: state.user.user_id, changed_data: { removed_contact_ids: [member] } });
    });

    it('counts the tickets that carry the group, then takes it off them and off no other', async () => {
      const client = await insertClient();
      const group = await insertGroup(client);
      const kept = await insertGroup(client);
      const shared = [await insertTicket(client, group), await insertTicket(client, group)];
      const other = await insertTicket(client, kept);

      expect(await groups.getContactGroupDeleteImpact(group)).toMatchObject({ ticketCount: 2, members: [] });
      expect(await groups.deleteClientContactGroup(group)).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED', usage: { ticketCount: 2 } });
      expect(await table('tickets').where({ contact_group_id: group }).pluck('ticket_id')).toHaveLength(2);

      expect(await groups.deleteClientContactGroup(group, { confirmed: true })).toEqual({ ok: true });
      await expectNothingPointsAt(group);
      expect(await table('tickets').whereIn('ticket_id', shared).select('client_id', 'contact_group_id'))
        .toEqual(shared.map(() => ({ client_id: client, contact_group_id: null })));
      expect(await table('tickets').where({ ticket_id: other }).first('contact_group_id')).toEqual({ contact_group_id: kept });
      expect(await table('audit_logs').where({ operation: 'contact_group_deleted', record_id: group }).first())
        .toMatchObject({ changed_data: { cleared_ticket_count: 2 } });
    });

    // A row that no write path leaves behind: the contact is of another client than the group.
    it('never names a contact that now belongs to another client, and still clears it', async () => {
      const client = await insertClient();
      const group = await insertGroup(client);
      const member = await insertContact(client, group);
      const stray = await insertContact(await insertClient('Other'), group);
      const admin = await insertContact(client);
      await table('contacts').where({ contact_name_id: admin }).update({ is_client_admin: true });
      const staff = state.user;

      expect(await groups.getContactGroupDeleteImpact(group)).toMatchObject({
        members: [{ contact_name_id: member }], hiddenMemberCount: 0,
      });
      state.user = { ...staff, user_type: 'client', contact_id: admin };
      try {
        const named = { members: [{ contact_name_id: member }], hiddenMemberCount: 0 };
        expect(await portalGroups.getClientPortalVisibilityGroupDeleteImpact(group)).toMatchObject(named);
        expect(await portalGroups.deleteClientPortalVisibilityGroup(group)).toMatchObject({ code: 'CONFIRMATION_REQUIRED', impact: named });
        expect(await portalGroups.getClientPortalVisibilityGroups()).toMatchObject([{ group_id: group, assigned_contact_count: 1 }]);
        expect(await portalGroups.getClientPortalVisibilityGroup(group)).toMatchObject({ assigned_contact_count: 1 });
        expect(await portalGroups.deleteClientPortalVisibilityGroup(group, { confirmed: true })).toEqual({ ok: true });
      } finally {
        state.user = staff;
      }
      await expectNothingPointsAt(group);
      expect(await groupsOf(stray)).toEqual([]);
    });

    it('deletes an unused group without asking', async () => {
      const group = await insertGroup(await insertClient());
      expect(await groups.deleteClientContactGroup(group)).toEqual({ ok: true });
      await expectNothingPointsAt(group);
    });
  });

  describe('client delete', () => {
    const clientWithGroup = async () => {
      const client = await insertClient('Doomed');
      const other = await insertClient('Kept');
      const group = await insertGroup(client, [await insertBoard()]);
      const form = await insertForm('Form', { join: 'or', clauses: [inGroups(group), forClient(other)] });
      return { client, group, form, other };
    };

    it.each([
      ['the web action', async (id: string) => { expect(await runWithTenant(state.tenant, () => deleteClient(id))).toMatchObject({ success: true, deleted: true }); }],
      ['the REST service', async (id: string) => {
        const service = new ClientService();
        vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
        await service.delete(id, serviceContext());
      }],
      // The workflow action's own path: the shared delete seam with a bare client delete.
      ['the shared delete seam', async (id: string) => {
        const result = await deleteEntityWithValidation('client', id, db, state.tenant, async (trx, tenant) => {
          await tenantDb(trx, tenant).table('clients').where({ client_id: id }).delete();
        });
        expect(result).toMatchObject({ deleted: true });
      }],
    ])('%s takes the client\'s groups with it', async (_label, remove) => {
      const { client, group, form, other } = await clientWithGroup();

      await remove(client);

      expect(await table('clients').where({ client_id: client })).toEqual([]);
      await expectNothingPointsAt(group);
      expect(await audienceOf(form)).toEqual({ join: 'or', clauses: [forClient(other)] });
    }, 60_000);
  });

  describe('contact changes client', () => {
    const auditOf = (contactId: string) =>
      table('audit_logs').where({ operation: 'contact_group_removed_on_client_change', record_id: contactId });

    const member = async () => {
      const from = await insertClient('From');
      const to = await insertClient('To');
      const held = [await insertGroup(from), await insertGroup(from)].sort();
      return { from, to, held, contact: await insertContact(from, ...held) };
    };

    it('tells the UI which groups the move removes', async () => {
      const { contact, held } = await member();
      const impact = await getContactClientChangeImpact(contact) as { locationCount: number; groups: Array<{ group_id: string }> };
      expect(impact.locationCount).toBe(0);
      expect(impact.groups.map((group) => group.group_id).sort()).toEqual(held);
    });

    it('the model clears every group and records who, from where and to where', async () => {
      const { from, to, held, contact } = await member();
      const updated = await withTransaction(db, (trx) =>
        ContactModel.updateContact(contact, { client_id: to }, state.tenant, trx, { actorUserId: state.user.user_id, source: 'ui' }));

      expect((updated as any).removedGroups.map((group: any) => group.group_id).sort()).toEqual(held);
      expect(await groupsOf(contact)).toEqual([]);
      expect(await auditOf(contact)).toEqual([expect.objectContaining({
        user_id: state.user.user_id,
        changed_data: { contact_group_ids: { from: expect.arrayContaining(held), to: [] } },
        details: expect.objectContaining({ previous_client_id: from, new_client_id: to, source: 'ui' }),
      })]);
    });

    it('keeps the group when the client does not change', async () => {
      const { from, held, contact } = await member();
      await withTransaction(db, async (trx) => {
        await ContactModel.updateContact(contact, { client_id: from, role: 'CFO' }, state.tenant, trx);
        await ContactModel.updateContact(contact, { role: 'CEO' }, state.tenant, trx);
      });
      expect(await groupsOf(contact)).toEqual(held);
      expect(await auditOf(contact)).toEqual([]);
    });

    it('losing the client altogether clears it too', async () => {
      const { contact } = await member();
      await withTransaction(db, (trx) => ContactModel.updateContact(contact, { client_id: null } as any, state.tenant, trx));
      expect(await groupsOf(contact)).toEqual([]);
    });

    it('the REST service clears it and names itself as the source', async () => {
      const { to, contact } = await member();
      const service = new ContactService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
      await service.update(contact, { client_id: to } as any, serviceContext());
      expect(await groupsOf(contact)).toEqual([]);
      expect((await auditOf(contact).first()).details).toMatchObject({ source: 'rest_api' });
    });

    it('a bulk move clears the groups of every member and records it; other bulk edits keep it', async () => {
      const { from, to, held, contact } = await member();
      const second = await insertContact(from, held[0]);
      const ungrouped = await insertContact(from);

      await updateContactsForClient(from, { role: 'CFO' });
      expect(await groupsOf(contact)).toEqual(held);

      await updateContactsForClient(from, { client_id: to });
      for (const id of [contact, second]) {
        expect(await table('contacts').where({ contact_name_id: id }).first('client_id')).toEqual({ client_id: to });
        expect(await groupsOf(id)).toEqual([]);
        expect(await auditOf(id)).toEqual([expect.objectContaining({
          user_id: state.user.user_id,
          details: expect.objectContaining({ previous_client_id: from, new_client_id: to, source: 'bulk_update' }),
        })]);
      }
      expect(await auditOf(ungrouped)).toEqual([]);
    });

    it('a rolled-back move leaves the group and no record', async () => {
      const { from, to, held, contact } = await member();
      await expect(withTransaction(db, async (trx) => {
        await clearContactGroupForClientChange(trx, state.tenant, { contactId: contact, previousClientId: from, nextClientId: to });
        throw new Error('later step failed');
      })).rejects.toThrow('later step failed');
      expect(await groupsOf(contact)).toEqual(held);
      expect(await auditOf(contact)).toEqual([]);
    });
  });

  describe('portal access to a ticket shared with the group', () => {
    /** A contact that only reads its own tickets, and a ticket of nobody that is shared with its group. */
    const sharedTicket = async () => {
      const client = await insertClient();
      const board = await insertBoard();
      const own = await insertGroup(client, [board], { ticket_scope: 'contact' });
      const group = await insertGroup(client, [], { limits_portal_visibility: false });
      const contact = await insertContact(client, own);
      const user = await createUser(db, state.tenant, { user_type: 'client', first_name: 'Dorothy', last_name: 'Gale' });
      await table('users').where({ user_id: user }).update({ contact_id: contact });
      const ticket = await insertTicket(client, group);
      await table('tickets').where({ ticket_id: ticket }).update({ board_id: board });
      const reads = () => canReadTicket(db, state.tenant, user, ticket);
      expect(await reads()).toBe(false);
      expect(await groups.addContactToGroup(group, contact)).toEqual({ ok: true });
      expect(await reads()).toBe(true);
      return { group, contact, reads };
    };

    it.each<[string, (ids: { group: string; contact: string }) => Promise<unknown>]>([
      ['the contact leaves the group', ({ group, contact }) => groups.removeContactFromGroup(group, contact)],
      ['the group is deleted', ({ group }) => groups.deleteClientContactGroup(group, { confirmed: true })],
      ['the contact moves to another client', async ({ contact }) => {
        const client_id = await insertClient('To');
        await withTransaction(db, (trx) => ContactModel.updateContact(contact, { client_id }, state.tenant, trx));
      }],
    ])('ends when %s', async (_label, end) => {
      const { reads, ...ids } = await sharedTicket();
      await end(ids);
      expect(await reads()).toBe(false);
    });
  });

  it('deleting a contact takes its memberships with it', async () => {
    const client = await insertClient();
    const group = await insertGroup(client);
    const contact = await insertContact(client, group);
    await withTransaction(db, (trx) => deleteContactCascade(trx, state.tenant, contact, { deleteTags: async () => undefined }));
    expect(await groupsOf(contact)).toEqual([]);
    expect(await table(GROUPS).where({ group_id: group })).toHaveLength(1);
  });
});
