/**
 * T011 (alga-2026-0003206, S9): a user under a bundle that narrows clients by `selected_clients` sees only those
 * clients and the contacts that belong to them. Lists, pages, counts, pickers and detail reads all come from the
 * narrowed SQL; a contact with no client is hidden from a narrowed subject. Real authorization kernel and real
 * bundle service; only the session seam (withAuth), the DB handle and the coarse RBAC grant are stood in for.
 */
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { setClientContactsInactiveAs } from '@alga-psa/shared/models/contactMutationCommands';
import { v4 as uuidv4 } from 'uuid';
import { setContactGroups } from '../../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  ensureDraftBundleRevision,
  listBundleRulesForRevision,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

const ref = vi.hoisted(() => ({ ticketRead: true, deniedReads: [] as string[], knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
// The REST service resolves its connection from this path.
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(ref.tenant, () => action(ref.user, { tenant: ref.tenant }, ...args));
  },
  // The coarse grant, also for actions that answer several permissions from one roles load.
  ...(await import('../../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(async (_user, resource, action) =>
    action !== 'read' || (!ref.deniedReads.includes(resource) && (ref.ticketRead || resource !== 'ticket')))),
}));

vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const images = vi.hoisted(() => ({
  upload: vi.fn(async () => ({ success: true, imageUrl: '/fixture-logo.png' })),
  recrop: vi.fn(async () => ({ success: true, imageUrl: '/fixture-logo.png' })),
  remove: vi.fn(async () => ({ success: true })),
}));
vi.mock('@alga-psa/storage', async (original) => ({
  ...(await original<typeof import('@alga-psa/storage')>()),
  uploadEntityImage: images.upload,
  recropEntityLogo: images.recrop,
  deleteEntityImage: images.remove,
}));

// Ticket updates read the coarse grant from this path.
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  ...(await import('../../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(async () => true)),
}));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishStoredWorkflowEvent: vi.fn(),
}));

import { getClientById, getAllClients, getContactsByClient, getAllContacts, searchContactListIds }
  from '../../../../../packages/clients/src/actions/queryActions';
import { getAllClientsPaginated, getAllClientIds } from '../../../../../packages/clients/src/actions/clientActions';
import { searchClientsForPicker } from '../../../../../packages/clients/src/actions/clientPickerActions';
import { getContactByContactNameId, getContactByEmail, getContactsEligibleForInvitation, setContactGroupsForContact }
  from '../../../../../packages/clients/src/actions/contact-actions/contactActions';

import { createClient, updateClient, deleteClient, deactivateClientContacts,
  markClientInactiveWithContacts, markClientActiveWithContacts, reactivateClientContacts,
  uploadClientLogo, recropClientLogo, deleteClientLogo }
  from '../../../../../packages/clients/src/actions/clientActions';
import { deleteContact, updateContact, updateContactsForClient }
  from '../../../../../packages/clients/src/actions/contact-actions/contactActions';
import { getClientPulse } from '../../../../../packages/clients/src/actions/clientPulseActions';
import { getContactPortalSummary, getContactRelatedWork, getContactStats } from '../../../../../packages/clients/src/actions/contact-actions/contactBentoActions';
import { createClientLocation, updateClientLocation, deleteClientLocation, setDefaultClientLocation }
  from '../../../../../packages/clients/src/actions/clientLocationActions';
import { mergeClientIntoParent } from '../../../../../packages/clients/src/actions/clientMergeActions';
import { setClientTemplateAsync, updateClientBillingScheduleAsync, updateClientTaxExemptStatusAsync } from '../../../../../packages/clients/src/lib/billingHelpers';
import { createClientRowImporter } from '../../../../../packages/clients/src/lib/recordsImport/clientRowImporter';
import * as ticketLookups from '../../../../../packages/tickets/src/actions/clientLookupActions';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';
import * as contactGroups from '../../../../../packages/clients/src/actions/contactGroupActions';
import { ContactGroupService } from '../../../lib/api/services/ContactGroupService';
import * as portalGroups from '../../../../../packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions';
import { addTicket } from '../../../../../packages/tickets/src/actions/ticketActions';
import { updateTicketWithCache } from '../../../../../packages/tickets/src/actions/optimizedTicketActions';
import { TicketService } from '../../../lib/api/services/TicketService';
import { handleApiError } from '../../../lib/api/middleware/apiMiddleware';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { getClientById as getClientByIdModel } from '@alga-psa/shared/ticketClients/clients';
import {
  getAllActiveContacts as getAllActiveContactsModel,
  getContactsByClient as getContactsByClientModel,
} from '@alga-psa/shared/ticketClients/contacts';
import { searchClientsForPicker as searchClientsForPickerModel } from '@alga-psa/shared/ticketClients/clientPicker';
import { attachDisplayTags } from '@alga-psa/tags/lib/displayTags';
import { getClientLogoUrl } from '@alga-psa/formatting/avatarUtils';

const HOOK_TIMEOUT = 900_000;

describe('client and contact reads narrowed by a client-scoped bundle (real kernel, real DB)', () => {
  let db: Knex;
  let tenant: string;
  let plainTenant: string;
  const mark = uuidv4().slice(0, 8);
  const clients = { a: uuidv4(), b: uuidv4(), c: uuidv4() };
  const contacts = { a1: uuidv4(), b1: uuidv4(), c1: uuidv4(), orphan: uuidv4() };
  const locations = { a: uuidv4(), b: uuidv4(), c: uuidv4() };
  const deletableClient = uuidv4();
  const lifecycleClient = uuidv4();
  let restrictedId = '';
  let unrestrictedId = '';
  let adminId = '';

  const asUser = (userId: string, forTenant = tenant) => {
    ref.tenant = forTenant;
    ref.user = { user_id: userId, user_type: 'internal', tenant: forTenant, roles: [], email: `${userId}@example.com` };
  };
  const emailOf = (key: keyof typeof contacts) => `${key}-${mark}@example.com`;

  async function insertClient(forTenant: string, id: string, name: string) {
    await db('clients').insert({ tenant: forTenant, client_id: id, client_name: name, billing_cycle: 'monthly', is_tax_exempt: false, is_inactive: false });
  }
  async function insertContact(forTenant: string, id: string, name: string, clientId: string | null, email: string) {
    await db('contacts').insert({ tenant: forTenant, contact_name_id: id, full_name: name, client_id: clientId, email, is_inactive: false });
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Client scope ${mark}`);
    plainTenant = await createTenant(db, `Client scope plain ${mark}`);
    adminId = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    restrictedId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Rhea', last_name: 'Restricted' });
    unrestrictedId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Una', last_name: 'Unrestricted' });

    await insertClient(tenant, clients.a, `Alpha ${mark}`);
    await insertClient(tenant, clients.b, `Bravo ${mark}`);
    await insertClient(tenant, clients.c, `Charlie ${mark}`);
    await insertContact(tenant, contacts.a1, `Ann Alpha ${mark}`, clients.a, emailOf('a1'));
    await insertContact(tenant, contacts.b1, `Bob Bravo ${mark}`, clients.b, emailOf('b1'));
    await insertContact(tenant, contacts.c1, `Cy Charlie ${mark}`, clients.c, emailOf('c1'));
    await insertContact(tenant, contacts.orphan, `Olive Orphan ${mark}`, null, emailOf('orphan'));

    // The plain tenant has no bundles at all: the S2 fast path.
    const plainClient = uuidv4();
    await insertClient(plainTenant, plainClient, `Plain ${mark}`);
    await insertContact(plainTenant, uuidv4(), `Plain Contact ${mark}`, plainClient, `plain-${mark}@example.com`);
    await insertContact(plainTenant, uuidv4(), `Plain Orphan ${mark}`, null, `plain-orphan-${mark}@example.com`);

    for (const [key, id] of Object.entries(clients)) {
      await db('client_locations').insert({
        tenant, location_id: locations[key as keyof typeof clients], client_id: id, location_name: `Office ${key} ${mark}`,
        address_line1: '1 Main St', city: 'Town', country_code: 'US', country_name: 'United States', is_active: true,
      });
    }

    const bundle = await createAuthorizationBundle(db, { tenant, name: `two-clients-${mark}`, actorUserId: adminId });
    for (const resourceType of ['client', 'contact']) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
        resourceType, action: 'read', templateKey: 'selected_clients',
        config: { selectedClientIds: [clients.a, clients.b, deletableClient, lifecycleClient] }, actorUserId: adminId,
      });
    }
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const t of [tenant, plainTenant]) {
      await db('contacts').where({ tenant: t }).del().catch(() => undefined);
    }
    await db.destroy();
  }, HOOK_TIMEOUT);

  const mine = <T extends Record<string, any>>(rows: T[], key: string) => rows.filter((row) => String(row[key]).includes(mark));
  const names = (rows: any[], key: string) => mine(rows, key).map((row) => row[key]).sort();

  describe('restricted to two of three clients', () => {
    it('lists, pages and counts only the two clients', async () => {
      asUser(restrictedId);
      expect(names(await getAllClients(), 'client_name')).toEqual([`Alpha ${mark}`, `Bravo ${mark}`]);

      const page = await getAllClientsPaginated({ page: 1, pageSize: 1, sortBy: 'client_name', sortDirection: 'asc' } as any);
      expect(page.totalCount).toBe(2);
      expect(page.totalPages).toBe(2);
      expect(page.clients.map((c: any) => c.client_name)).toEqual([`Alpha ${mark}`]);
      const second = await getAllClientsPaginated({ page: 2, pageSize: 1 } as any);
      expect(second.clients.map((c: any) => c.client_name)).toEqual([`Bravo ${mark}`]);

      const ids = (await getAllClientIds()) as string[];
      expect([...ids].sort()).toEqual([clients.a, clients.b].sort());
    }, HOOK_TIMEOUT);

    it('reports the same total for a short, a full and a past-the-end page', async () => {
      asUser(restrictedId);
      // Short first page (2 in scope, room for 10): the total comes from the rows, not a count query.
      const short = await getAllClientsPaginated({ page: 1, pageSize: 10, sortBy: 'client_name', sortDirection: 'asc' } as any);
      expect(short.clients.map((c: any) => c.client_name)).toEqual([`Alpha ${mark}`, `Bravo ${mark}`]);
      expect(short.totalCount).toBe(2);
      expect(short.totalPages).toBe(1);
      // Exactly full first page: counted.
      const full = await getAllClientsPaginated({ page: 1, pageSize: 2, sortBy: 'client_name', sortDirection: 'asc' } as any);
      expect(full.totalCount).toBe(2);
      // Past the end: counted, no rows.
      const past = await getAllClientsPaginated({ page: 5, pageSize: 2 } as any);
      expect(past.clients).toEqual([]);
      expect(past.totalCount).toBe(2);
      // A filter that matches nothing yields an empty first page and a zero total.
      const none = await getAllClientsPaginated({ page: 1, pageSize: 10, searchTerm: `no-such-${mark}` } as any);
      expect(none.clients).toEqual([]);
      expect(none.totalCount).toBe(0);
    }, HOOK_TIMEOUT);

    it('denies detail for the third client and returns the in-scope ones', async () => {
      asUser(restrictedId);
      expect(await getClientById(clients.c)).toBeNull();
      expect((await getClientById(clients.a))?.client_id).toBe(clients.a);
    }, HOOK_TIMEOUT);

    it('manages contact groups of an in-scope client only; another client\'s group reads as not found', async () => {
      const groupC = uuidv4();
      await db('client_portal_visibility_groups').insert({ tenant, group_id: groupC, client_id: clients.c, name: 'Out of scope' });
      const notFound = { messageKey: 'msp/contacts:errors.contact.groupNotFound' };
      const noClient = { messageKey: 'msp/contacts:errors.contact.clientInvalid' };

      asUser(restrictedId);
      expect(await contactGroups.listClientContactGroups(clients.a)).toEqual({ groups: [], canManage: true });
      expect(await contactGroups.listClientContactGroups(clients.c)).toMatchObject(noClient);
      expect(await contactGroups.getClientContactGroupOptions(clients.c)).toMatchObject(noClient);
      expect(await contactGroups.createClientContactGroup(clients.c, { name: 'Mine' })).toMatchObject(noClient);
      expect(await contactGroups.updateClientContactGroup(groupC, { name: 'Renamed' })).toMatchObject(notFound);
      expect(await contactGroups.getContactGroupDeleteImpact(groupC)).toMatchObject(notFound);
      expect(await contactGroups.deleteClientContactGroup(groupC, { confirmed: true })).toMatchObject(notFound);
      expect(await contactGroups.addContactToGroup(groupC, contacts.c1)).toMatchObject(notFound);
      expect(await contactGroups.removeContactFromGroup(groupC, contacts.c1)).toMatchObject(notFound);

      expect(await db('client_portal_visibility_groups').where({ tenant, client_id: clients.c }).select('name')).toEqual([{ name: 'Out of scope' }]);
      asUser(unrestrictedId);
      expect(await contactGroups.listClientContactGroups(clients.c)).toMatchObject({ groups: [{ group_id: groupC }] });
    }, HOOK_TIMEOUT);

    it('deleting a group counts the members outside the contact scope without naming them', async () => {
      const contactOnlyId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Cora', last_name: 'Contacts' });
      const bundle = await createAuthorizationBundle(db, { tenant, name: `contacts-of-a-${mark}`, actorUserId: adminId });
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
        resourceType: 'contact', action: 'read', templateKey: 'selected_clients',
        config: { selectedClientIds: [clients.a] }, actorUserId: adminId,
      });
      await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: contactOnlyId, actorUserId: adminId });
      const group = uuidv4();
      await db('client_portal_visibility_groups').insert({ tenant, group_id: group, client_id: clients.b, name: 'Bravo group' });
      await setContactGroups(db, tenant, contacts.b1, group);

      const hidden = { members: [], hiddenMemberCount: 1 };
      asUser(contactOnlyId);
      expect(await contactGroups.getContactGroupDeleteImpact(group)).toMatchObject(hidden);
      expect(await contactGroups.deleteClientContactGroup(group)).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED', usage: hidden });
      expect(await portalGroups.getClientPortalVisibilityGroupDeleteImpact(group)).toMatchObject(hidden);
      asUser(restrictedId);
      expect(await contactGroups.getContactGroupDeleteImpact(group)).toMatchObject({ members: [{ contact_name_id: contacts.b1 }], hiddenMemberCount: 0 });
      expect(await contactGroups.deleteClientContactGroup(group, { confirmed: true })).toEqual({ ok: true });
    }, HOOK_TIMEOUT);

    it('picker returns only the two clients, including the lookup-by-id path', async () => {
      asUser(restrictedId);
      const result = await searchClientsForPicker({ search: mark, status: 'all' });
      expect(result.total).toBe(2);
      expect(result.clients.map((c) => c.client_id).sort()).toEqual([clients.a, clients.b].sort());

      const lookup = await searchClientsForPicker({ ids: [clients.a, clients.c] });
      expect(lookup.clients.map((c) => c.client_id)).toEqual([clients.a]);
      expect(lookup.total).toBe(1);
    }, HOOK_TIMEOUT);

    it('lists only contacts of the two clients and hides the client-less contact', async () => {
      asUser(restrictedId);
      const all = await getAllContacts('all');
      expect(names(all, 'full_name')).toEqual([`Ann Alpha ${mark}`, `Bob Bravo ${mark}`]);
      expect(mine(all, 'full_name').map((c: any) => c.contact_name_id)).not.toContain(contacts.orphan);

      expect((await getContactsByClient(clients.a, 'all')).map((c) => c.contact_name_id)).toEqual([contacts.a1]);
      await expect(getContactsByClient(clients.c, 'all')).rejects.toThrow(/does not exist/);

      const eligible = await getContactsEligibleForInvitation(undefined, 'all');
      expect(names(eligible, 'full_name')).toEqual([`Ann Alpha ${mark}`, `Bob Bravo ${mark}`]);

      expect([...(await searchContactListIds(mark))].sort()).toEqual([contacts.a1, contacts.b1].sort());
    }, HOOK_TIMEOUT);

    it('denies contact detail for a contact of the third client and for the client-less contact', async () => {
      asUser(restrictedId);
      expect(await getContactByContactNameId(contacts.c1)).toBeNull();
      expect(await getContactByContactNameId(contacts.orphan)).toBeNull();
      expect((await getContactByContactNameId(contacts.a1))?.contact_name_id).toBe(contacts.a1);
      expect(await getContactByEmail(emailOf('c1'), clients.c)).toBeNull();
      expect((await getContactByEmail(emailOf('a1'), clients.a))?.contact_name_id).toBe(contacts.a1);
    }, HOOK_TIMEOUT);
  });

  describe('restricted to two of three clients: the tickets-package lookups', () => {
    it('picker returns only the two clients and total matches', async () => {
      asUser(restrictedId);
      const result = await ticketLookups.searchClientsForPicker({ search: mark, status: 'all' });
      expect(result.total).toBe(2);
      expect(result.clients.map((c) => c.client_id).sort()).toEqual([clients.a, clients.b].sort());
      const lookup = await ticketLookups.searchClientsForPicker({ ids: [clients.a, clients.c] });
      expect(lookup.clients.map((c) => c.client_id)).toEqual([clients.a]);
      expect(lookup.total).toBe(1);
    }, HOOK_TIMEOUT);

    it('lists and reads clients in scope only', async () => {
      asUser(restrictedId);
      // Tickets lists clients only through the server-searched picker (it no longer loads every client).
      expect(names((await ticketLookups.searchClientsForPicker({ search: mark, status: 'all' })).clients, 'client_name')).toEqual([`Alpha ${mark}`, `Bravo ${mark}`]);
      expect(await ticketLookups.getClientById(clients.c)).toBeNull();
      expect((await ticketLookups.getClientById(clients.a))?.client_id).toBe(clients.a);
    }, HOOK_TIMEOUT);

    it('getContactsByClient throws "does not exist" out of scope and returns rows in scope', async () => {
      asUser(restrictedId);
      await expect(ticketLookups.getContactsByClient(clients.c, 'all')).rejects.toThrow(/VALIDATION_ERROR: The specified client does not exist/);
      expect((await ticketLookups.getContactsByClient(clients.a, 'all')).map((c) => c.contact_name_id)).toEqual([contacts.a1]);
    }, HOOK_TIMEOUT);

    it('contact reads hide out-of-scope and client-less contacts', async () => {
      asUser(restrictedId);
      expect(await ticketLookups.getContactByContactNameId(contacts.c1)).toBeNull();
      expect(await ticketLookups.getContactByContactNameId(contacts.orphan)).toBeNull();
      expect((await ticketLookups.getContactByContactNameId(contacts.a1))?.contact_name_id).toBe(contacts.a1);
      expect(names(await ticketLookups.getAllActiveContacts(), 'full_name')).toEqual([`Ann Alpha ${mark}`, `Bob Bravo ${mark}`]);
    }, HOOK_TIMEOUT);

    it('locations, billing profiles and contact locations do not leak out of scope', async () => {
      asUser(restrictedId);
      expect(await ticketLookups.getClientLocations(clients.c)).toEqual([]);
      expect((await ticketLookups.getClientLocations(clients.a)).map((l) => l.location_id)).toEqual([locations.a]);
      expect(await ticketLookups.getClientBillingProfiles(clients.c)).toEqual([]);
      expect((await ticketLookups.getClientBillingProfiles(clients.a)).length).toBeGreaterThan(0);
      expect(await ticketLookups.getContactEffectiveLocation(contacts.c1)).toEqual({ locationId: null, locations: [], workArrangement: null });
      expect(await ticketLookups.getContactEffectiveLocation(contacts.orphan)).toEqual({ locationId: null, locations: [], workArrangement: null });

      const mineLocs = (rows: any[]) => rows.filter((r) => String(r.location_name).includes(mark)).map((r) => r.location_id).sort();
      expect(mineLocs(await ticketLookups.listTicketFilterLocations())).toEqual([locations.a, locations.b].sort());
      expect(await ticketLookups.listTicketFilterLocations(clients.c)).toEqual([]);
      expect(mineLocs(await ticketLookups.listTicketFilterLocations(clients.a))).toEqual([locations.a]);
    }, HOOK_TIMEOUT);

    it('a ticket can only be shared with a contact group of a client in scope, on create and on update', async () => {
      const ids = { board: uuidv4(), status: uuidv4(), priority: uuidv4(), groupA: uuidv4(), groupC: uuidv4() };
      await db('boards').insert({ tenant, board_id: ids.board, board_name: `Board ${mark}`, is_default: true });
      await db('statuses').insert({
        tenant, status_id: ids.status, board_id: ids.board, name: 'New', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
      });
      await db('priorities').insert({ tenant, priority_id: ids.priority, priority_name: 'Medium', item_type: 'ticket', order_number: 1, color: '#ccc', created_by: adminId });
      await db('client_portal_visibility_groups').insert([
        { tenant, group_id: ids.groupA, client_id: clients.a, name: `Group a ${mark}` },
        { tenant, group_id: ids.groupC, client_id: clients.c, name: `Group c ${mark}` },
      ]);
      // Tests run in random order and others list the groups of these clients.
      onTestFinished(async () => {
        const groupIds = [ids.groupA, ids.groupC];
        await db('tickets').where({ tenant }).whereIn('contact_group_id', groupIds).update({ contact_group_id: null });
        await db('client_portal_visibility_groups').where({ tenant }).whereIn('group_id', groupIds).del();
      });
      const create = (client_id: string, contact_group_id: string) => {
        const form = new FormData();
        const fields = { title: 'Scoped', description: '', board_id: ids.board, status_id: ids.status, priority_id: ids.priority, client_id, contact_group_id };
        for (const [key, value] of Object.entries(fields)) form.append(key, value);
        return addTicket(form) as Promise<any>;
      };
      const unavailable = { messageKey: 'features/tickets:errors.action.contactGroupUnavailable' };
      const groupOf = async (ticket_id: string) => (await db('tickets').where({ tenant, ticket_id }).first('contact_group_id')).contact_group_id;

      asUser(unrestrictedId);
      const ofC = (await create(clients.c, '')).ticket_id as string;
      expect(await updateTicketWithCache(ofC, { contact_group_id: ids.groupC })).toBe('success');
      expect(await updateTicketWithCache(ofC, { contact_group_id: null })).toBe('success');

      asUser(restrictedId);
      expect(await create(clients.c, ids.groupC)).toMatchObject(unavailable);
      expect(await updateTicketWithCache(ofC, { contact_group_id: ids.groupC })).toMatchObject(unavailable);
      expect(await groupOf(ofC)).toBeNull();
      const ofA = (await create(clients.a, ids.groupA)).ticket_id as string;
      expect(await groupOf(ofA)).toBe(ids.groupA);
      expect(await updateTicketWithCache(ofA, { contact_group_id: null })).toBe('success');

      // REST answers the same refusals with a 400 on the field.
      const service = new TicketService();
      const context = { tenant, userId: restrictedId, user: ref.user } as any;
      const restCreate = (client_id: string, contact_group_id: string) => service.create({
        title: 'Scoped REST', board_id: ids.board, status_id: ids.status, priority_id: ids.priority, client_id, contact_group_id,
      } as any, context) as Promise<any>;
      const restUpdate = (ticket_id: string, contact_group_id: string) => service.update(ticket_id, { contact_group_id } as any, context);
      const refusal = async (run: Promise<unknown>) => {
        const response = handleApiError(await run.then(() => { throw new Error('was not refused'); }, (error) => error));
        return { status: response.status, details: (await response.json()).error.details };
      };
      const badGroup = { status: 400, details: [{ path: ['contact_group_id'] }] };
      const written = await db('tickets').where({ tenant }).count('* as n').first();
      expect(await refusal(restCreate(clients.c, ids.groupC))).toMatchObject(badGroup);
      expect(await refusal(restCreate(clients.a, uuidv4()))).toMatchObject(badGroup);
      expect(await db('tickets').where({ tenant }).count('* as n').first()).toEqual(written);
      const restOfA = (await restCreate(clients.a, ids.groupA)).ticket_id as string;
      for (const unavailableGroup of [ids.groupC, uuidv4()]) {
        expect(await refusal(restUpdate(restOfA, unavailableGroup))).toMatchObject(badGroup);
      }
      expect(await groupOf(restOfA)).toBe(ids.groupA);
      await db('tickets').where({ tenant, ticket_id: restOfA }).update({ contact_group_id: null });
      await restUpdate(restOfA, ids.groupA);
      expect(await groupOf(restOfA)).toBe(ids.groupA);

      expect(await ticketLookups.listTicketContactGroupOptions(clients.c)).toEqual([]);
      expect((await ticketLookups.listTicketContactGroupOptions(clients.a)).map((group) => group.group_id)).toContain(ids.groupA);
      const offered = (await ticketLookups.listTicketFilterContactGroups()).map((group) => group.group_id);
      expect(offered).toContain(ids.groupA);
      expect(offered).not.toContain(ids.groupC);
    }, HOOK_TIMEOUT);

    it('a user outside the bundle gets the unnarrowed answers', async () => {
      asUser(unrestrictedId);
      expect((await ticketLookups.searchClientsForPicker({ search: mark, status: 'all' })).total).toBe(3);
      expect((await ticketLookups.getClientById(clients.c))?.client_id).toBe(clients.c);
      expect((await ticketLookups.getContactsByClient(clients.c, 'all')).map((c) => c.contact_name_id)).toEqual([contacts.c1]);
      expect((await ticketLookups.getContactByContactNameId(contacts.orphan))?.contact_name_id).toBe(contacts.orphan);
      expect((await ticketLookups.getClientLocations(clients.c)).length).toBe(1);
    }, HOOK_TIMEOUT);
  });

  describe('control: no narrowing', () => {
    it('a user the bundle is not assigned to sees all three clients and every contact, including the client-less one', async () => {
      asUser(unrestrictedId);
      expect(names(await getAllClients(), 'client_name')).toEqual([`Alpha ${mark}`, `Bravo ${mark}`, `Charlie ${mark}`]);
      const page = await getAllClientsPaginated({ page: 1, pageSize: 1 } as any);
      expect(page.totalCount).toBeGreaterThanOrEqual(3);
      expect((await searchClientsForPicker({ search: mark, status: 'all' })).total).toBe(3);
      expect((await getClientById(clients.c))?.client_id).toBe(clients.c);
      expect(names(await getAllContacts('all'), 'full_name')).toEqual(
        [`Ann Alpha ${mark}`, `Bob Bravo ${mark}`, `Cy Charlie ${mark}`, `Olive Orphan ${mark}`].sort()
      );
      expect((await getContactByContactNameId(contacts.orphan))?.contact_name_id).toBe(contacts.orphan);
      expect((await getContactByContactNameId(contacts.c1))?.contact_name_id).toBe(contacts.c1);
    }, HOOK_TIMEOUT);

    it('a tenant with no bundles at all behaves as before (fast path)', async () => {
      const plainUser = await createUser(db, plainTenant, { user_type: 'internal' });
      asUser(plainUser, plainTenant);
      expect(names(await getAllClients(), 'client_name')).toEqual([`Plain ${mark}`]);
      expect(names(await getAllContacts('all'), 'full_name')).toEqual([`Plain Contact ${mark}`, `Plain Orphan ${mark}`]);
    }, HOOK_TIMEOUT);

    it('a tenant with no bundles: the tickets lookups add exactly the tenant probe to what the model alone costs', async () => {
      const plainUser = await createUser(db, plainTenant, { user_type: 'internal' });
      asUser(plainUser, plainTenant);
      const plainClient = (await db('clients').where({ tenant: plainTenant }).first('client_id')).client_id as string;
      const user = ref.user;

      // Every statement the connection sends, minus transaction control.
      const record = async (run: () => Promise<unknown>): Promise<string[]> => {
        const sqls: string[] = [];
        const onQuery = (q: { sql: string }) => { sqls.push(q.sql); };
        db.on('query', onQuery);
        try { await run(); } finally { db.removeListener('query', onQuery); }
        return sqls.filter((sql) => !/^\s*(begin|commit|rollback|savepoint|release)/i.test(sql)).sort();
      };

      const probe = await record(() => createClientScopeContext(db, plainTenant, user));
      expect(probe).toHaveLength(1);

      const expectProbeOnly = async (label: string, action: () => Promise<unknown>, baseline: () => Promise<unknown>) => {
        const without = await record(baseline);
        const withScope = await record(action);
        expect({ label, extra: withScope.length - without.length }).toEqual({ label, extra: 1 });
        expect([...without, ...probe].sort()).toEqual(withScope);
      };

      await expectProbeOnly('getClientById', () => ticketLookups.getClientById(plainClient), async () => {
        await getClientByIdModel(db, plainTenant, plainClient);
        await getClientLogoUrl(plainClient, plainTenant);
      });
      await expectProbeOnly('getContactsByClient', () => ticketLookups.getContactsByClient(plainClient, 'all'),
        () => getContactsByClientModel(db, plainTenant, plainClient, 'all'));
      await expectProbeOnly('getAllActiveContacts', () => ticketLookups.getAllActiveContacts(), () => getAllActiveContactsModel(db, plainTenant));
      await expectProbeOnly('searchClientsForPicker', () => ticketLookups.searchClientsForPicker({ search: mark, status: 'all' }), async () => {
        const { clients: found } = await searchClientsForPickerModel(db, plainTenant, user, { search: mark, status: 'all' }, { requireClientName: true });
        await attachDisplayTags(db, plainTenant, user, 'client', found, (c: { client_id: string }) => c.client_id);
      });
    }, HOOK_TIMEOUT);
  });
  describe('record scope on CRM actions', () => {
    it('T001 denies client update and deletion outside scope, and updates a visible client', async () => {
      asUser(restrictedId);
      expect(await updateClient(clients.c, { client_name: 'Out of scope' })).toMatchObject({ actionError: expect.any(String) });
      expect(await deleteClient(clients.c)).toMatchObject({ code: 'NOT_FOUND', success: false });
      await expect(db('clients').where({ tenant, client_id: clients.c }).first())
        .resolves.toMatchObject({ client_name: `Charlie ${mark}` });
      expect(await updateClient(clients.a, { url: 'https://example.test' })).toMatchObject({ client_id: clients.a });
      await insertClient(tenant, deletableClient, 'Disposable scoped client');
      const sql: Array<{ sql: string; __knexTxId?: string }> = [];
      const capture = (query: typeof sql[number]) => sql.push(query);
      db.on('query', capture);
      try {
        expect(await deleteClient(deletableClient)).toMatchObject({ success: true, deleted: true });
      } finally {
        db.off('query', capture);
      }
      const locked = sql.find(({ sql }) => /from "clients".*for update/i.test(sql));
      const deleted = sql.find(({ sql }) => /^delete from "clients"/i.test(sql));
      expect(locked?.__knexTxId).toBeTruthy();
      expect(deleted?.__knexTxId).toBe(locked?.__knexTxId);
    });

    it('T001 and T025 apply a closed single-client portfolio to client and location writes', async () => {
      const userId = await createUser(db, tenant, { user_type: 'internal' });
      const clientId = uuidv4();
      await insertClient(tenant, clientId, 'Single-client technician fixture');
      await setUserClientPortfolio(db, { tenant, userId, clientIds: [clientId] });
      const bundle = await createAuthorizationBundle(db, { tenant, name: 'Single-client technician', actorUserId: adminId });
      for (const action of ['read', 'update']) {
        await upsertBundleRule(db, {
          tenant, ...bundle, resourceType: 'client', action, templateKey: 'client_portfolio', actorUserId: adminId,
        });
      }
      await publishBundleRevision(db, { tenant, ...bundle, baseline: 'closed', actorUserId: adminId });
      await createBundleAssignment(db, {
        tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: adminId,
      });
      asUser(userId);
      try {
        expect(await updateClient(clients.c, { client_name: 'Hidden' })).toMatchObject({ actionError: expect.any(String) });
        expect(await deleteClient(clients.c)).toMatchObject({ code: 'NOT_FOUND', success: false });
        expect(await updateClientLocation(locations.c, { location_name: 'Hidden' })).toMatchObject({ actionError: expect.any(String) });
        expect(await updateClient(clientId, { url: 'https://portfolio.example.test' })).toMatchObject({ client_id: clientId });
        const location = await createClientLocation(clientId, {
          client_id: clientId, location_name: 'Portfolio office', address_line1: '1 Main St', city: 'Town',
          country_code: 'US', country_name: 'United States', is_active: true,
        } as any);
        expect(location).toMatchObject({ client_id: clientId });
        expect(await deleteClientLocation((location as { location_id: string }).location_id)).toBeUndefined();
        expect(await deleteClient(clientId)).toMatchObject({ success: true, deleted: true });
      } finally {
        await db('user_client_portfolios').where({ tenant, user_id: userId }).del();
        await db('client_locations').where({ tenant, client_id: clientId }).del();
        await db('clients').where({ tenant, client_id: clientId }).del();
      }
    });

    it('T002 allows the same update and delete through ordinary MSP permissions in an unscoped tenant', async () => {
      const plainUser = await createUser(db, plainTenant, { user_type: 'internal' });
      asUser(plainUser, plainTenant);
      const id = uuidv4();
      await insertClient(plainTenant, id, `Disposable ${mark}`);
      expect(await updateClient(id, { url: 'https://example.test' })).toMatchObject({ client_id: id });
      expect(await deleteClient(id)).toMatchObject({ success: true, deleted: true });
      expect(await db('clients').where({ tenant: plainTenant, client_id: id }).first()).toBeUndefined();
    });

    it('T002 locks the client and contact set once in both lifecycle directions', async () => {
      asUser(await createUser(db, plainTenant, { user_type: 'internal' }), plainTenant);
      const counts = [];
      for (const size of [1, 16]) {
        const clientId = uuidv4();
        await insertClient(plainTenant, clientId, `Lifecycle SQL ${clientId}`);
        for (let i = 0; i < size; i++) {
          const id = uuidv4();
          await insertContact(plainTenant, id, 'Lifecycle contact', clientId, `${id}@example.test`);
        }
        const contacts = () => db('contacts').where({ tenant: plainTenant, client_id: clientId });
        await contacts().update({ is_inactive: null });
        try {
          for (const [run, expected] of [
            [() => markClientInactiveWithContacts(clientId), { success: true, contactsDeactivated: size }],
            [() => markClientActiveWithContacts(clientId, true), { success: true, contactsReactivated: size }],
          ] as const) {
            const queries: Array<{ sql: string; __knexTxId?: string }> = [];
            const capture = (query: typeof queries[number]) => queries.push(query);
            db.on('query', capture);
            try {
              expect(await run()).toMatchObject(expected);
            } finally {
              db.off('query', capture);
            }
            // Event work is separate from the read and lock cost under test.
            const probes = queries.filter(({ sql }) => sql.includes('as "publishedAssignments"'));
            const clientLocks = queries.filter(({ sql }) => /from "clients".*for update/i.test(sql));
            const contactReads = queries.filter(({ sql }) => /^select .*from "contacts"/i.test(sql));
            expect(probes).toHaveLength(1);
            expect(clientLocks).toHaveLength(1);
            expect(contactReads).toHaveLength(1);
            expect(contactReads[0].sql).toMatch(/"client_id" = .*order by "contact_name_id" asc for update/i);
            expect(contactReads[0].sql).not.toMatch(/"contact_name_id"\s*=/);
            expect(contactReads[0].__knexTxId).toBeTruthy();
            expect(clientLocks[0].__knexTxId).toBe(contactReads[0].__knexTxId);
            expect(queries.filter(({ sql }) => /authorization_bundle|user_client_portfolios/.test(sql)
              && !sql.includes('as "publishedAssignments"'))).toEqual([]);
            counts.push([probes.length, clientLocks.length, contactReads.length]);
          }
        } finally {
          await contacts().del();
          await db('clients').where({ tenant: plainTenant, client_id: clientId }).del();
        }
      }
      expect(counts.slice(0, 2)).toEqual(counts.slice(2));
    });

    it.each(['scoped', 'unscoped'] as const)(
      'T013 bulk reactivation leaves an independently disabled portal user alone (%s)',
      async (scope) => {
        const forTenant = scope === 'scoped' ? tenant : plainTenant;
        const clientId = scope === 'scoped' ? lifecycleClient : uuidv4();
        asUser(scope === 'scoped' ? restrictedId : await createUser(db, forTenant), forTenant);
        const user = ref.user;
        const contactId = uuidv4();
        await insertClient(forTenant, clientId, `Concurrent lifecycle ${clientId}`);
        await insertContact(forTenant, contactId, 'Concurrent contact', clientId, `${contactId}@example.test`);
        const contactKey = { tenant: forTenant, contact_name_id: contactId };
        const userId = await createUser(db, forTenant, { user_type: 'client', contact_id: contactId, is_inactive: false });
        const portalKey = { tenant: forTenant, user_id: userId };
        await db('contacts').where(contactKey).update({ is_inactive: true });
        let bulk: Promise<string[]> | undefined;
        const workflow = vi.mocked(publishWorkflowEvent);
        workflow.mockClear();
        try {
          await withTransaction(db, async (individual) => {
            const { rows: [owner] } = await individual.raw('select pg_backend_pid() as pid');
            await individual('contacts').where(contactKey).forUpdate().first();
            let signalPid!: (pid: number) => void;
            const bulkPid = new Promise<number>((resolve) => { signalPid = resolve; });
            bulk = withTransaction(db, async (trx) => {
              const { rows: [worker] } = await trx.raw('select pg_backend_pid() as pid');
              signalPid(worker.pid);
              return setClientContactsInactiveAs(trx, { tenant: forTenant, user, clientId, inactive: false });
            });
            const pid = await Promise.race([bulkPid, bulk.then(() => { throw new Error('Bulk did not get a transaction'); })]);
            // A lock wait proves bulk found the inactive contact and reached FOR UPDATE.
            await vi.waitFor(async () => {
              const { rows: [row] } = await individual.raw('select pg_blocking_pids(?) as blockers', [pid]);
              expect(row.blockers).toContain(owner.pid);
            }, { timeout: 5_000 });
            const { updateContactAs } = await import('@alga-psa/shared/models/contactMutationCommands');
            await updateContactAs(individual, {
              tenant: forTenant, user, contactId, prepare: () => ({ is_inactive: false }), updatedFieldKeys: ['is_inactive'],
            });
            // This independent account write must survive once bulk resumes.
            await individual('users').where(portalKey).update({ is_inactive: true });
            expect(workflow).not.toHaveBeenCalled();
          });

          await expect(bulk).resolves.toEqual([]);
          await expect(db('contacts').where(contactKey).first()).resolves.toMatchObject({ is_inactive: false });
          await expect(db('users').where(portalKey).first()).resolves.toMatchObject({ is_inactive: true });
          const events = workflow.mock.calls.map(([event]) => event).filter((event) =>
            'contactId' in event.payload && event.payload.contactId === contactId);
          expect(events).toEqual([expect.objectContaining({
            eventType: 'CONTACT_UPDATED', payload: expect.objectContaining({ updatedFields: ['isInactive'], changes: { isInactive: { previous: true, new: false } } }),
          })]);
        } finally {
          await bulk?.catch(() => undefined);
          await db('users').where(portalKey).del();
          await db('contacts').where(contactKey).del();
          await db('clients').where({ tenant: forTenant, client_id: clientId }).del();
        }
      },
      30_000,
    );

    it('T005 admits the client before a profile read can provision the system default', async () => {
      const { getClientBillingProfiles } = await import('../../../../../packages/clients/src/actions/clientBillingProfileActions');
      const { getPortalUserBillingProfileAccess } = await import('../../../../../packages/clients/src/actions/portalBillingProfileAccessActions');
      const hidden = uuidv4();
      asUser(restrictedId);
      const rollback = new Error('Discard profile read fixtures');
      await expect(db.transaction(async (trx) => {
        ref.knex = trx;
        try {
          for (const clientId of [hidden, lifecycleClient]) {
            await trx('clients').insert({ tenant, client_id: clientId, client_name: `Profile read ${clientId}` });
          }
          const profiles = (clientId: string) => trx('client_billing_profiles').where({ tenant, client_id: clientId });
          const readPortalProfiles = (clientId: string) => getPortalUserBillingProfileAccess({ clientId, portalUserId: uuidv4() });
          expect(await getClientBillingProfiles(hidden)).toMatchObject({ actionError: expect.any(String) });
          expect(await readPortalProfiles(hidden)).toMatchObject({ actionError: expect.any(String) });
          await expect(profiles(hidden)).resolves.toEqual([]);
          expect(await readPortalProfiles(lifecycleClient)).toMatchObject({ profiles: [expect.objectContaining({ isDefault: true })] });
          expect(await getClientBillingProfiles(lifecycleClient)).toEqual([expect.objectContaining({ is_system_managed_default: true })]);
          await expect(profiles(lifecycleClient)).resolves.toHaveLength(1);
          throw rollback;
        } finally {
          ref.knex = db;
        }
      })).rejects.toBe(rollback);
    });

    it('T028 refuses a merge when either side is hidden', async () => {
      asUser(restrictedId);
      for (const [sourceClientId, targetClientId] of [[clients.c, clients.a], [clients.a, clients.c]]) {
        expect(await mergeClientIntoParent({ sourceClientId, targetClientId })).toMatchObject({ actionError: expect.any(String) });
      }
      await expect(db('clients').where({ tenant }).whereIn('client_id', [clients.a, clients.c])).resolves.toHaveLength(2);
    });

    it('T028 applies the bundle to each background client import row', async () => {
      const importer = await createClientRowImporter(db, tenant);
      const candidate = { client_name: `Imported client ${mark}` };
      const row = (values: Record<string, unknown>) => db.transaction((trx) =>
        importer.importRow({ trx, tenant, user: ref.user, existing: 'update' }, values)
      );
      const count = () => db('clients').where({ tenant, client_name: candidate.client_name }).pluck('client_id');
      asUser(restrictedId);
      for (const denied of [candidate, { client_name: `Charlie ${mark}`, url: 'https://denied.example.test' }]) {
        await row(denied).then(
          () => { throw new Error('Expected a per-row permission error'); },
          (error) => expect(importer.describeError(error)).toMatchObject({ key: 'common:recordsImport.rowNotPermitted' }),
        );
      }
      expect(await count()).toEqual([]);
      await expect(row({ client_name: `Alpha ${mark}`, url: 'https://imported.example.test' }))
        .resolves.toMatchObject({ outcome: 'updated', recordId: clients.a });
      asUser(unrestrictedId);
      try {
        await expect(row(candidate)).resolves.toMatchObject({ outcome: 'created' });
        expect(await count()).toHaveLength(1);
      } finally {
        for (const id of await count()) expect(await deleteClient(id)).toMatchObject({ deleted: true });
      }
    });

    it('T003 refuses a new client candidate for a selected-client user', async () => {
      asUser(restrictedId);
      const client = { client_name: `Candidate ${mark}`, client_type: 'company' } as const;
      expect(await createClient(client as any)).toMatchObject({ success: false });
      expect(await db('clients').where({ tenant, client_name: client.client_name }).first()).toBeUndefined();
      asUser(unrestrictedId);
      expect(await createClient({ ...client, billing_cycle: 'monthly' } as any)).toMatchObject({ success: true });
      const created = await db('clients').where({ tenant, client_name: client.client_name }).first('client_id');
      expect(created?.client_id).toBeTruthy();
      expect(await deleteClient(created.client_id)).toMatchObject({ success: true, deleted: true });
    });

    it('T003 keeps own-client portal edits while refusing a different client', async () => {
      asUser(await createUser(db, tenant, { user_type: 'client' }));
      ref.user = { ...ref.user, user_type: 'client', clientId: clients.a, contact_id: contacts.a1 };
      expect(await updateClient(clients.a, { url: 'https://portal.example.test' })).toMatchObject({ client_id: clients.a });
      expect(await updateClient(clients.b, { url: 'https://denied.example.test' })).toMatchObject({ permissionError: expect.any(String) });
    });

    it('T004 denies out-of-scope client lifecycle and contact bulk writes', async () => {
      asUser(restrictedId);
      images.upload.mockClear();
      images.recrop.mockClear();
      images.remove.mockClear();
      const logo = new FormData();
      logo.set('logo', new File(['fixture'], 'logo.png', { type: 'image/png' }));
      expect(await uploadClientLogo(clients.c, logo)).toMatchObject({ success: false });
      expect(await recropClientLogo(clients.c, { x: 0, y: 0, width: 1, height: 1 })).toMatchObject({ success: false });
      expect(await deleteClientLogo(clients.c)).toMatchObject({ success: false });
      expect(images.upload).not.toHaveBeenCalled();
      expect(images.recrop).not.toHaveBeenCalled();
      expect(images.remove).not.toHaveBeenCalled();
      expect(await uploadClientLogo(clients.a, logo)).toMatchObject({ success: true });
      expect(await recropClientLogo(clients.a, { x: 0, y: 0, width: 1, height: 1 })).toMatchObject({ success: true });
      expect(await deleteClientLogo(clients.a)).toMatchObject({ success: true });
      expect(await deactivateClientContacts(clients.c)).toMatchObject({ success: false });
      expect(await reactivateClientContacts(clients.c)).toMatchObject({ success: false });
      expect(await markClientInactiveWithContacts(clients.c)).toMatchObject({ success: false });
      expect(await markClientActiveWithContacts(clients.c, true)).toMatchObject({ success: false });
      expect(await updateContactsForClient(clients.c, { role: 'Changed' })).toMatchObject({ actionError: expect.any(String) });
      await expect(db('contacts').where({ tenant, contact_name_id: contacts.c1 }).first())
        .resolves.toMatchObject({ is_inactive: false, role: null });
    });

    it('T013 shares contact deactivation between individual and bulk web writes', async () => {
      asUser(restrictedId);
      const contactId = uuidv4();
      await insertClient(tenant, lifecycleClient, 'Disposable lifecycle client');
      await insertContact(tenant, contactId, 'Disposable lifecycle contact', lifecycleClient, `${contactId}@example.test`);
      const userId = await createUser(db, tenant, { user_type: 'client', contact_id: contactId, is_inactive: false });
      try {
        expect(await updateContact({ contact_name_id: contactId, is_inactive: true })).toMatchObject({ is_inactive: true });
        await expect(db('contacts').where({ tenant, contact_name_id: contactId }).first()).resolves.toMatchObject({ is_inactive: true });
        await expect(db('users').where({ tenant, user_id: userId }).first()).resolves.toMatchObject({ is_inactive: true });
        expect(await reactivateClientContacts(lifecycleClient)).toMatchObject({ success: true, contactsReactivated: 1 });
        await expect(db('users').where({ tenant, user_id: userId }).first()).resolves.toMatchObject({ is_inactive: false });
        expect(await deactivateClientContacts(lifecycleClient)).toMatchObject({ success: true, contactsDeactivated: 1 });
        await expect(db('users').where({ tenant, user_id: userId }).first()).resolves.toMatchObject({ is_inactive: true });
      } finally {
        await db('users').where({ tenant, user_id: userId }).del();
        await db('contacts').where({ tenant, contact_name_id: contactId }).del();
        await db('clients').where({ tenant, client_id: lifecycleClient }).del();
      }
    });

    it.each([
      ['deactivateClientContacts', deactivateClientContacts, false],
      ['markClientInactiveWithContacts', markClientInactiveWithContacts, true],
    ] as const)('T013 %s deactivates contacts with a NULL lifecycle flag', async (_name, deactivate, archivesClient) => {
      asUser(restrictedId);
      const contactId = uuidv4();
      await insertClient(tenant, lifecycleClient, 'Disposable lifecycle client');
      await insertContact(tenant, contactId, 'Legacy active contact', lifecycleClient, `${contactId}@example.test`);
      const contact = () => db('contacts').where({ tenant, contact_name_id: contactId });
      await contact().update({ is_inactive: null });
      const userId = await createUser(db, tenant, { user_type: 'client', contact_id: contactId, is_inactive: false });
      const portalUser = () => db('users').where({ tenant, user_id: userId });
      try {
        expect(await reactivateClientContacts(lifecycleClient)).toMatchObject({ success: true, contactsReactivated: 0 });
        await expect(contact().first()).resolves.toMatchObject({ is_inactive: null });

        expect(await deactivate(lifecycleClient)).toMatchObject({ success: true, contactsDeactivated: 1 });
        await expect(contact().first()).resolves.toMatchObject({ is_inactive: true });
        await expect(portalUser().first()).resolves.toMatchObject({ is_inactive: true });
        await expect(db('clients').where({ tenant, client_id: lifecycleClient }).first())
          .resolves.toMatchObject({ is_inactive: archivesClient });

        expect(await reactivateClientContacts(lifecycleClient)).toMatchObject({ success: true, contactsReactivated: 1 });
        await expect(contact().first()).resolves.toMatchObject({ is_inactive: false });
        await expect(portalUser().first()).resolves.toMatchObject({ is_inactive: false });
      } finally {
        await portalUser().del();
        await contact().del();
        await db('clients').where({ tenant, client_id: lifecycleClient }).del();
      }
    });

    it('T025 denies every location mutation outside scope and accepts the same operations in scope', async () => {
      asUser(restrictedId);
      const input = { location_name: 'Scope test location', address_line1: '1 Main St', city: 'Town',
        country_code: 'US', country_name: 'United States', is_active: true };
      const denied = { actionError: expect.any(String) };
      expect(await createClientLocation(clients.c, { ...input, client_id: clients.c } as any)).toMatchObject(denied);
      expect(await updateClientLocation(locations.c, { location_name: 'Out of scope' })).toMatchObject(denied);
      expect(await setDefaultClientLocation(locations.c)).toMatchObject(denied);
      expect(await deleteClientLocation(locations.c)).toMatchObject(denied);
      expect(await db('client_locations').where({ tenant, client_id: clients.c }).pluck('location_id')).toEqual([locations.c]);
      const created = await createClientLocation(clients.a, { ...input, client_id: clients.a } as any);
      expect(created).toMatchObject({ client_id: clients.a });
      const id = (created as { location_id: string }).location_id;
      expect(await updateClientLocation(id, { location_name: 'Renamed location' })).toMatchObject({ location_name: 'Renamed location' });
      expect(await setDefaultClientLocation(id)).toBeUndefined();
      expect(await deleteClientLocation(id)).toBeUndefined();
      const plainUser = await createUser(db, plainTenant, { user_type: 'internal' });
      asUser(plainUser, plainTenant);
      const plain = await db('clients').where({ tenant: plainTenant }).first('client_id');
      const plainLocation = await createClientLocation(plain.client_id, { ...input, client_id: plain.client_id } as any);
      expect(plainLocation).toMatchObject({ client_id: plain.client_id });
      expect(await deleteClientLocation((plainLocation as { location_id: string }).location_id)).toBeUndefined();
    });

    it('T004 denies the client billing schedule, invoice template and tax exemption writes outside scope', async () => {
      asUser(restrictedId);
      const before = await db('clients').where({ tenant, client_id: clients.c }).first();
      const schedule = { billingCycle: 'quarterly' as const, anchor: { dayOfMonth: 1, monthOfYear: 1 } };
      await expect(setClientTemplateAsync(clients.c, null)).rejects.toThrow(/not found/i);
      await expect(updateClientBillingScheduleAsync({ clientId: clients.c, ...schedule })).rejects.toThrow(/not found/i);
      await expect(updateClientTaxExemptStatusAsync(clients.c, true, 'CERT-1')).rejects.toThrow(/not found/i);
      expect(await db('clients').where({ tenant, client_id: clients.c }).first()).toEqual(before);
      await expect(setClientTemplateAsync(clients.a, null)).resolves.toBeUndefined();
      await expect(updateClientTaxExemptStatusAsync(clients.a, false)).resolves.toMatchObject({ is_tax_exempt: false });
    });

    it('T006 refuses Client Pulse before sending any section query', async () => {
      asUser(restrictedId);
      const sql: string[] = [];
      const capture = (query: { sql: string }) => sql.push(query.sql);
      db.on('query', capture);
      try {
        expect(await getClientPulse(clients.c)).toMatchObject({ actionError: expect.any(String) });
        expect(sql.join('\n')).not.toMatch(/"(contacts|client_locations|tickets|documents|assets)"/);
      } finally {
        db.off('query', capture);
      }
      expect(await getClientPulse(clients.a)).toMatchObject({
        record: { clientName: `Alpha ${mark}` }, people: expect.any(Object), locations: expect.any(Object),
      });
    });

    it('T009 and T024 deny hidden contact stats and keep a stable payload without ticket:read', async () => {
      asUser(restrictedId);
      const ticketId = uuidv4();
      await db('tickets').insert({
        tenant, ticket_id: ticketId, ticket_number: ticketId, client_id: clients.a, contact_name_id: contacts.a1,
      });
      const queries: string[] = [];
      const capture = (query: { sql: string }) => queries.push(query.sql);
      db.on('query', capture);
      try {
        await expect(getContactStats(contacts.c1)).rejects.toThrow('Contact not found');
        expect(queries.join('\n')).not.toMatch(/"(interactions|survey_responses|tickets)"/);
        queries.length = 0;
        ref.ticketRead = false;
        expect(await getContactStats(contacts.a1)).toEqual({
          openTickets: 0, urgentTickets: 0, totalTickets: 0, lastInteraction: null,
          satisfaction: { average: null, count: 0 },
        });
        expect(queries.join('\n')).not.toMatch(/from "tickets"/);
        ref.ticketRead = true;
        expect(await getContactStats(contacts.a1)).toMatchObject({ totalTickets: 1 });
      } finally {
        db.off('query', capture);
        ref.ticketRead = true;
        await db('tickets').where({ tenant, ticket_id: ticketId }).del();
      }
    });

    it('T009 conceals the portal and related-work summaries of a hidden contact', async () => {
      asUser(restrictedId);
      const queries: string[] = [];
      const capture = (query: { sql: string }) => queries.push(query.sql);
      db.on('query', capture);
      try {
        await expect(getContactPortalSummary(contacts.c1)).rejects.toThrow('Contact not found');
        await expect(getContactRelatedWork(contacts.c1)).rejects.toThrow('Contact not found');
        expect(queries.join('\n')).not.toMatch(/from "(portal_invitations|projects( as "p")?|quotes)"/);
        expect(await getContactPortalSummary(contacts.a1)).toMatchObject({ hasAccount: false, invitationState: 'none' });

        for (const [denied, table] of [['project', /from "projects"/], ['billing', /from "quotes"/]] as const) {
          ref.deniedReads = [];
          queries.length = 0;
          await getContactRelatedWork(contacts.a1);
          expect(queries.join('\n')).toMatch(table);
          ref.deniedReads = [denied];
          queries.length = 0;
          expect(await getContactRelatedWork(contacts.a1)).toEqual({ projects: [], quotes: [] });
          expect(queries.join('\n')).not.toMatch(table);
        }
      } finally {
        db.off('query', capture);
        ref.deniedReads = [];
      }
    });

    it('T007 preserves children on denied deletes and cascades admitted deletes', async () => {
      asUser(restrictedId);
      for (const [clientId, admitted] of [[clients.c, false], [clients.a, true]] as const) {
        const contactId = uuidv4();
        const ticketId = uuidv4();
        const threadId = uuidv4();
        const commentId = uuidv4();
        await insertContact(tenant, contactId, 'Disposable contact', clientId, `${contactId}@example.test`);
        const phone = { tenant, contact_name_id: contactId, phone_number: '+12025550100', canonical_type: 'work' };
        const email = { tenant, contact_name_id: contactId, email_address: `alt-${contactId}@example.test`, canonical_type: 'work' };
        const invitation = { tenant, contact_id: contactId, token: uuidv4(), email: `${contactId}@example.test`, expires_at: db.fn.now() };
        await db('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: ticketId, client_id: clientId });
        await db('comment_threads').insert({
          tenant, thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId,
        });
        const children = [
          ['contact_phone_numbers', phone, 'contact_name_id'],
          ['contact_additional_email_addresses', email, 'contact_name_id'],
          ['portal_invitations', invitation, 'contact_id'],
          ['comments', {
            tenant, ticket_id: ticketId, thread_id: threadId, comment_id: commentId, contact_id: contactId,
            note: '[]', author_type: 'client', is_internal: false, is_resolution: false,
          }, 'contact_id'],
        ] as const;
        try {
          for (const [table, fixture] of children) await db(table).insert(fixture);
          const queries: Array<{ sql: string; __knexTxId?: string }> = [];
          const capture = (query: typeof queries[number]) => queries.push(query);
          db.on('query', capture);
          try {
            expect(await deleteContact(contactId)).toMatchObject(admitted
              ? { success: true, deleted: true }
              : { success: false, code: 'NOT_FOUND' });
          } finally {
            db.off('query', capture);
          }
          if (admitted) {
            const locked = queries.find(({ sql }) => /from "contacts".*for update/i.test(sql));
            const deleted = queries.find(({ sql }) => /^delete from "contacts"/i.test(sql));
            expect(locked?.__knexTxId).toBeTruthy();
            expect(deleted?.__knexTxId).toBe(locked?.__knexTxId);
          } else {
            for (const [table] of children) {
              expect(queries.some(({ sql }) => sql.includes(`"${table}"`))).toBe(false);
            }
          }
          for (const [table, , column] of children) {
            expect(await db(table).where({ tenant, [column]: contactId })).toHaveLength(admitted ? 0 : 1);
          }
        } finally {
          for (const [table, , column] of children) await db(table).where({ tenant, [column]: contactId }).del();
          await db('comment_threads').where({ tenant, thread_id: threadId }).del();
          await db('tickets').where({ tenant, ticket_id: ticketId }).del();
          await db('contacts').where({ tenant, contact_name_id: contactId }).del();
        }
      }
    });

    it('T031 gates every contact group write on update of the owning client and contact', async () => {
      // Client a is writable, client b only readable, client c hidden: a read check alone would admit b.
      const userId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Ola', last_name: 'OneClient' });
      const bundle = await createAuthorizationBundle(db, { tenant, name: `writes-one-client-${mark}`, actorUserId: adminId });
      for (const resourceType of ['client', 'contact']) {
        for (const [action, selectedClientIds] of [['read', [clients.a, clients.b]], ['update', [clients.a]]] as const) {
          await upsertBundleRule(db, {
            tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType, action,
            templateKey: 'selected_clients', config: { selectedClientIds: [...selectedClientIds] }, actorUserId: adminId,
          });
        }
      }
      await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: adminId });

      const groups = { a: uuidv4(), b: uuidv4(), c: uuidv4(), bSpare: uuidv4(), cSpare: uuidv4() };
      await db('client_portal_visibility_groups').insert(Object.entries(groups).map(([key, group_id]) => ({
        tenant, group_id, client_id: clients[key[0] as keyof typeof clients], name: `T031 ${key} ${mark}`,
      })));
      await setContactGroups(db, tenant, contacts.b1, groups.b);
      await setContactGroups(db, tenant, contacts.c1, groups.c);
      // Tests run in random order and others list the groups of these clients.
      onTestFinished(async () => {
        for (const contactId of [contacts.a1, contacts.b1, contacts.c1]) await setContactGroups(db, tenant, contactId);
        await db('client_portal_visibility_groups').where({ tenant }).whereLike('name', `T031%${mark}`).del();
      });
      const groupRows = async () => ({
        groups: await db('client_portal_visibility_groups').where({ tenant }).whereLike('name', `T031%${mark}`)
          .orderBy('name').select('group_id', 'name'),
        memberships: await db('client_portal_visibility_group_contacts').where({ tenant })
          .whereIn('contact_name_id', [contacts.b1, contacts.c1]).orderBy('contact_name_id').select('group_id', 'contact_name_id'),
      });
      const before = await groupRows();
      const noContact = { actionError: 'Contact not found' };
      const noGroup = { messageKey: 'msp/contacts:errors.contact.groupNotFound' };
      const noClient = { messageKey: 'msp/contacts:errors.contact.clientInvalid' };

      asUser(userId);
      const rest = new ContactGroupService();
      const context = { tenant, userId };
      for (const key of ['b', 'c'] as const) {
        const contactId = contacts[`${key}1`];
        const spare = groups[`${key}Spare`];
        expect(await setContactGroupsForContact(contactId, [spare])).toMatchObject(noContact);
        expect(await setContactGroupsForContact(contactId, [])).toMatchObject(noContact);
        expect(await contactGroups.createClientContactGroup(clients[key], { name: `T031 new ${mark}` })).toMatchObject(noClient);
        expect(await contactGroups.updateClientContactGroup(groups[key], { name: 'Renamed' })).toMatchObject(noGroup);
        expect(await contactGroups.deleteClientContactGroup(spare, { confirmed: true })).toMatchObject(noGroup);
        expect(await contactGroups.addContactToGroup(spare, contactId)).toMatchObject(noGroup);
        expect(await contactGroups.removeContactFromGroup(groups[key], contactId)).toMatchObject(noGroup);

        const client = clients[key];
        for (const write of [
          () => rest.create(client, { name: `T031 new ${mark}` }, context),
          () => rest.create(client, { name: `T031 new ${mark}`, contact_ids: [contactId] }, context),
          () => rest.update(client, groups[key], { name: 'Renamed' }, context),
          () => rest.delete(client, spare, true, context),
          () => rest.addMembers(client, spare, [contactId], context),
          () => rest.replaceMembers(client, groups[key], [], context),
          () => rest.removeMember(client, groups[key], contactId, context),
          () => rest.replaceForContact(contactId, [spare], context),
          () => rest.replaceForContact(contactId, [], context),
        ]) {
          await expect(write()).rejects.toMatchObject({ statusCode: 404 });
        }
      }
      expect(await groupRows()).toEqual(before);

      const memberships = () => db('client_portal_visibility_group_contacts')
        .where({ tenant, contact_name_id: contacts.a1 }).pluck('group_id');
      expect(await setContactGroupsForContact(contacts.a1, [groups.a])).toBeUndefined();
      expect(await memberships()).toEqual([groups.a]);
      expect(await setContactGroupsForContact(contacts.a1, [])).toBeUndefined();
      expect(await memberships()).toEqual([]);
      const created = await contactGroups.createClientContactGroup(clients.a, { name: `T031 new ${mark}` }) as { group_id: string };
      expect(await contactGroups.updateClientContactGroup(created.group_id, { name: `T031 renamed ${mark}` }))
        .toEqual({ group_id: created.group_id });
      expect(await contactGroups.addContactToGroup(created.group_id, contacts.a1)).toEqual({ ok: true });
      expect(await memberships()).toEqual([created.group_id]);
      expect(await contactGroups.removeContactFromGroup(created.group_id, contacts.a1)).toEqual({ ok: true });
      expect(await memberships()).toEqual([]);
      expect(await contactGroups.deleteClientContactGroup(created.group_id, { confirmed: true })).toEqual({ ok: true });

      const viaRest = await rest.create(clients.a, { name: `T031 rest ${mark}`, contact_ids: [contacts.a1] }, context);
      expect(await memberships()).toEqual([viaRest.group_id]);
      expect(await rest.update(clients.a, viaRest.group_id, { name: `T031 rest renamed ${mark}` }, context))
        .toMatchObject({ name: `T031 rest renamed ${mark}` });
      await rest.removeMember(clients.a, viaRest.group_id, contacts.a1, context);
      expect(await memberships()).toEqual([]);
      await rest.addMembers(clients.a, viaRest.group_id, [contacts.a1], context);
      expect(await memberships()).toEqual([viaRest.group_id]);
      await rest.replaceMembers(clients.a, viaRest.group_id, [], context);
      expect(await memberships()).toEqual([]);
      await rest.replaceForContact(contacts.a1, [viaRest.group_id], context);
      expect(await memberships()).toEqual([viaRest.group_id]);
      await rest.delete(clients.a, viaRest.group_id, true, context);
      expect(await memberships()).toEqual([]);
    }, HOOK_TIMEOUT);

    it('T035 requires update on the contact\'s client, not only the contact, to replace its groups', async () => {
      const userId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Nia', last_name: 'Narrow' });
      const bundle = await createAuthorizationBundle(db, { tenant, name: `narrow-client-writes-${mark}`, actorUserId: adminId });
      const key = { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId };
      const rule = (resourceType: 'client' | 'contact', action: 'read' | 'update', selectedClientIds: string[], ruleId?: string) =>
        upsertBundleRule(db, {
          ...key, ruleId, resourceType, action, templateKey: 'selected_clients', config: { selectedClientIds },
          actorUserId: adminId,
        });
      await rule('client', 'read', [clients.a]);
      await rule('contact', 'read', [clients.a]);
      await rule('contact', 'update', [clients.a]);
      await rule('client', 'update', [clients.b]);
      await publishBundleRevision(db as any, { ...key, actorUserId: adminId });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: adminId });

      const groups = { held: uuidv4(), next: uuidv4() };
      await db('client_portal_visibility_groups').insert(Object.entries(groups).map(([name, group_id]) => ({
        tenant, group_id, client_id: clients.a, name: `T035 ${name} ${mark}`,
      })));
      onTestFinished(async () => {
        await setContactGroups(db, tenant, contacts.a1);
        await db('client_portal_visibility_groups').where({ tenant }).whereLike('name', `T035%${mark}`).del();
      });
      await setContactGroups(db, tenant, contacts.a1, groups.held);
      const memberships = () => db('client_portal_visibility_group_contacts')
        .where({ tenant, contact_name_id: contacts.a1 }).select('group_id', 'contact_name_id', 'created_at');
      const before = await memberships();

      asUser(userId);
      const notFound = { actionError: 'Contact not found', messageKey: 'msp/contacts:errors.contact.notFound' };
      expect(await setContactGroupsForContact(contacts.a1, [groups.next])).toMatchObject(notFound);
      expect(await setContactGroupsForContact(contacts.a1, [])).toMatchObject(notFound);
      expect(await memberships()).toEqual(before);

      // The same user and contact, now also allowed to update the client.
      const draft = await ensureDraftBundleRevision(db, { tenant, bundleId: bundle.bundleId, actorUserId: adminId });
      key.revisionId = draft.revisionId;
      // Rules on the same action intersect, so widen the existing client update rule.
      const [clientUpdate] = (await listBundleRulesForRevision(db, key))
        .filter((row) => row.resourceType === 'client' && row.action === 'update');
      await rule('client', 'update', [clients.a], clientUpdate.ruleId);
      await publishBundleRevision(db as any, { ...key, actorUserId: adminId });

      const queries: Array<{ sql: string; __knexTxId?: string }> = [];
      const capture = (query: typeof queries[number]) => queries.push(query);
      db.on('query', capture);
      try {
        expect(await setContactGroupsForContact(contacts.a1, [groups.next])).toBeUndefined();
      } finally {
        db.off('query', capture);
      }
      expect((await memberships()).map((row) => row.group_id)).toEqual([groups.next]);
      const clientLock = queries.findIndex(({ sql }) => /from "clients".*for update/i.test(sql));
      const contactLock = queries.findIndex(({ sql }) => /from "contacts".*for update/i.test(sql));
      const write = queries.findIndex(({ sql }) => /^(insert into|delete from) "client_portal_visibility_group_contacts"/i.test(sql));
      expect(clientLock).toBeGreaterThanOrEqual(0);
      expect(contactLock).toBeGreaterThan(clientLock);
      expect(write).toBeGreaterThan(contactLock);
      expect(queries[write].__knexTxId).toBeTruthy();
      expect(queries[clientLock].__knexTxId).toBe(queries[write].__knexTxId);
      expect(queries[contactLock].__knexTxId).toBe(queries[write].__knexTxId);
    }, HOOK_TIMEOUT);

    it('T035 refuses a contact moved to another client while its first client was being locked', async () => {
      const userId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Mo', last_name: 'Mover' });
      const contactId = uuidv4();
      const groupId = uuidv4();
      await insertContact(tenant, contactId, `Moving contact ${mark}`, clients.a, `moving-${contactId}@example.com`);
      await db('client_portal_visibility_groups').insert({ tenant, group_id: groupId, client_id: clients.a, name: `T035 move ${mark}` });
      onTestFinished(async () => {
        await setContactGroups(db, tenant, contactId);
        await db('client_portal_visibility_groups').where({ tenant, group_id: groupId }).del();
        await db('contacts').where({ tenant, contact_name_id: contactId }).del();
      });
      // No bundle or portfolio narrows this user, so both clients are writable.
      asUser(userId);

      let pending: ReturnType<typeof setContactGroupsForContact> | undefined;
      try {
        await withTransaction(db, async (mover) => {
          const { rows: [owner] } = await mover.raw('select pg_backend_pid() as pid');
          await mover('clients').where({ tenant, client_id: clients.a }).forUpdate().first();
          pending = setContactGroupsForContact(contactId, [groupId]);
          await vi.waitFor(async () => {
            // Not on `mover`: a transaction keeps its first snapshot of pg_stat_activity.
            const { rows } = await db.raw(
              'select query from pg_stat_activity where ? = any(pg_blocking_pids(pid))', [owner.pid]);
            expect(rows.map((row: { query: string }) => row.query))
              .toEqual([expect.stringMatching(/from "clients".*for update/i)]);
          }, { timeout: 10_000 });
          await mover('contacts').where({ tenant, contact_name_id: contactId }).update({ client_id: clients.b });
        });
        expect(await pending).toMatchObject({ messageKey: 'msp/contacts:errors.contact.notFound' });
      } finally {
        await pending?.catch(() => undefined);
      }
      expect(await db('client_portal_visibility_group_contacts').where({ tenant, contact_name_id: contactId })).toEqual([]);
    }, HOOK_TIMEOUT);

    it('T007 and T008 conceal hidden contacts and require a readable destination on move', async () => {
      asUser(restrictedId);
      expect(await deleteContact(contacts.c1)).toMatchObject({ success: false, code: 'NOT_FOUND' });
      expect(await updateContact({ contact_name_id: contacts.c1, role: 'Out of scope' })).toMatchObject({ actionError: expect.any(String) });
      const id = uuidv4();
      await insertContact(tenant, id, 'Disposable move contact', clients.a, `${id}@example.test`);
      expect(await updateContact({ contact_name_id: id, client_id: clients.c })).toMatchObject({ actionError: expect.any(String) });
      expect(await updateContact({ contact_name_id: id, client_id: clients.b })).toMatchObject({ client_id: clients.b });
      expect(await deleteContact(id)).toMatchObject({ success: true, deleted: true });
      await expect(db('contacts').where({ tenant, contact_name_id: contacts.c1 }).first())
        .resolves.toMatchObject({ client_id: clients.c, role: null });
    });
  });

});
