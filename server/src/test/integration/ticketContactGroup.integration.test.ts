/**
 * `tickets.contact_group_id` against the migrated schema, through every writer: the MSP actions, the
 * REST service and the workflow actions. A ticket may only carry a group of its own client, and
 * moving it to another client drops the group; the requester is never touched.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { useNativeCoManagedVerdict } from '../../../../shared/workflow/runtime/actions/__tests__/helpers/nativeCoManagedVerdict';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  ...(await import('../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(async () => true)),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  ...(await import('../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(async () => true)),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('../../../../shared/workflow/runtime/actions/businessOperations/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../shared/workflow/runtime/actions/businessOperations/shared')>()),
  requirePermission: async () => undefined,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { tenantDb } from '@alga-psa/db';
import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { addTicket, getTicketById, updateTicket } from '@alga-psa/tickets/actions/ticketActions';
import { fetchBundleChildrenForMaster, getConsolidatedTicketData, getTicketChangeCounts, updateTicketWithCache } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { exportTicketsToCSV } from '@alga-psa/tickets/actions/ticketExportActions';
import { listTicketContactGroupOptions } from '@alga-psa/tickets/actions/clientLookupActions';
import { getTicketContactGroupRecipients } from '@alga-psa/shared/lib/tickets/ticketContactGroupRecipients';
import { TicketService } from '../../lib/api/services/TicketService';

const HOOK_TIMEOUT = 900_000;
const UNAVAILABLE = 'features/tickets:errors.action.contactGroupUnavailable';

let db: Knex;
let runId: string;
const fx = {
  acme: '', globex: '', board: '', hiddenBoard: '', status: '', priority: '',
  approvers: '', empty: '', foreign: '', ann: '', bob: '',
};
const table = (name: string) => tenantDb(db, ref.tenant).table(name);

async function insertGroup(client_id: string, name: string): Promise<string> {
  const group_id = uuidv4();
  await table('client_portal_visibility_groups').insert({ tenant: ref.tenant, group_id, client_id, name, limits_portal_visibility: false });
  return group_id;
}
async function insertContact(client_id: string, name: string): Promise<string> {
  const contact_name_id = uuidv4();
  await table('contacts').insert({ tenant: ref.tenant, contact_name_id, client_id, full_name: name, email: `${contact_name_id}@example.com` });
  return contact_name_id;
}
const stored = (ticket_id: string) => table('tickets').where({ ticket_id }).first('client_id', 'contact_name_id', 'contact_group_id');
const groupChanges = async (ticket_id: string) =>
  (await table('ticket_audit_logs').where({ ticket_id }).orderBy('occurred_at').select('changes', 'source'))
    .map((row: any) => ({ source: row.source, change: (typeof row.changes === 'string' ? JSON.parse(row.changes) : row.changes)?.contact_group_id }))
    .filter((row: any) => row.change);

const ticketForm = (fields: Record<string, string>) => {
  const form = new FormData();
  const all = { title: 'Shared ticket', board_id: fx.board, status_id: fx.status, priority_id: fx.priority, client_id: fx.acme, contact_name_id: fx.ann, description: '', ...fields };
  for (const [key, value] of Object.entries(all)) form.append(key, value);
  return form;
};
async function addSharedTicket(contact_group_id = fx.approvers): Promise<string> {
  const created = await addTicket(ticketForm({ contact_group_id })) as any;
  expect(created?.ticket_id, JSON.stringify(created)).toBeTruthy();
  return created.ticket_id;
}

describe('ticket contact group (migrated database)', () => {
  useNativeCoManagedVerdict();

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    ref.tenant = await createTenant(db, `Ticket groups ${uuidv4().slice(0, 8)}`);
    const user_id = await createUser(db, ref.tenant, { user_type: 'internal', first_name: 'Dorothy', last_name: 'Gale' });
    ref.user = { user_id, user_type: 'internal', tenant: ref.tenant, roles: [], email: 'dorothy@example.com' };
    fx.acme = await createClient(db, ref.tenant, 'Acme');
    fx.globex = await createClient(db, ref.tenant, 'Globex');
    fx.board = uuidv4();
    fx.hiddenBoard = uuidv4();
    await table('boards').insert([
      { tenant: ref.tenant, board_id: fx.board, board_name: 'Support', is_default: true, client_portal_visible: true },
      { tenant: ref.tenant, board_id: fx.hiddenBoard, board_name: 'Back office', client_portal_visible: false },
    ]);
    fx.status = uuidv4();
    await table('statuses').insert({
      tenant: ref.tenant, status_id: fx.status, board_id: fx.board, name: 'New', status_type: 'ticket',
      item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
    });
    fx.priority = uuidv4();
    await table('priorities').insert({
      tenant: ref.tenant, priority_id: fx.priority, priority_name: 'Medium', item_type: 'ticket', order_number: 1, color: '#ccc', created_by: user_id,
    });
    fx.ann = await insertContact(fx.acme, 'Ann');
    fx.bob = await insertContact(fx.acme, 'Bob');
    fx.approvers = await insertGroup(fx.acme, 'Approvers');
    fx.empty = await insertGroup(fx.acme, 'Nobody yet');
    fx.foreign = await insertGroup(fx.globex, 'Approvers');
    await setContactGroups(db, ref.tenant, fx.ann, fx.approvers);
    await setContactGroups(db, ref.tenant, fx.bob, fx.approvers);

    const workflow_id = uuidv4();
    const now = new Date().toISOString();
    await table('workflow_definitions').insert({
      workflow_id, tenant: ref.tenant, name: 'Share', payload_schema_ref: 'schema://test', trigger: {}, draft_definition: { id: workflow_id },
      draft_version: 1, status: 'published', created_by: user_id, updated_by: user_id, created_at: now, updated_at: now,
    });
    await table('workflow_definition_versions').insert({
      version_id: uuidv4(), workflow_id, tenant: ref.tenant, version: 1, definition_json: { id: workflow_id }, payload_schema_json: {},
      published_by: user_id, published_at: now, created_at: now, updated_at: now,
    });
    runId = uuidv4();
    await table('workflow_runs').insert({
      run_id: runId, workflow_id, workflow_version: 1, tenant: ref.tenant, status: 'running', trigger_metadata_json: '{}', started_at: now, updated_at: now,
    });
    const { registerTicketActions } = await import('../../../../shared/workflow/runtime/actions/businessOperations/tickets');
    registerTicketActions();
    const { registerClientActions } = await import('../../../../shared/workflow/runtime/actions/businessOperations/clients');
    registerClientActions();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  describe('MSP actions', () => {
    it('creates a ticket shared with a group next to its requester, and says so in the timeline', async () => {
      const ticketId = await addSharedTicket();
      expect(await stored(ticketId)).toEqual({ client_id: fx.acme, contact_name_id: fx.ann, contact_group_id: fx.approvers });
      expect(await groupChanges(ticketId)).toMatchObject([{ change: { new: fx.approvers } }]);
      const data = await getConsolidatedTicketData(ticketId);
      expect(data.ticket).toMatchObject({ contact_group_id: fx.approvers, contact_group_name: 'Approvers', contact_name_id: fx.ann });
    });

    it('refuses another client’s group and a group that does not exist with the same answer, writing nothing', async () => {
      const before = await table('tickets').count('* as n').first();
      for (const contact_group_id of [fx.foreign, uuidv4()]) {
        expect(await addTicket(ticketForm({ contact_group_id }))).toMatchObject({ messageKey: UNAVAILABLE });
      }
      expect(await table('tickets').count('* as n').first()).toEqual(before);

      const ticketId = await addSharedTicket();
      for (const contact_group_id of [fx.foreign, uuidv4()]) {
        expect(await updateTicketWithCache(ticketId, { contact_group_id })).toMatchObject({ messageKey: UNAVAILABLE });
        expect(await updateTicket(ticketId, { contact_group_id })).toMatchObject({ messageKey: UNAVAILABLE });
      }
      expect((await stored(ticketId)).contact_group_id).toBe(fx.approvers);
    });

    it('sets, changes and removes the group, leaving the requester alone', async () => {
      const ticketId = await addSharedTicket('');
      for (const contact_group_id of [fx.approvers, fx.empty, null]) {
        expect(await updateTicketWithCache(ticketId, { contact_group_id })).toBe('success');
        expect(await stored(ticketId)).toMatchObject({ contact_name_id: fx.ann, contact_group_id });
      }
      expect((await groupChanges(ticketId)).map((row: any) => [row.change.old ?? null, row.change.new ?? null])).toEqual([
        [null, fx.approvers], [fx.approvers, fx.empty], [fx.empty, null],
      ]);
    });

    it('returns the action error for another client’s requester and writes no ticket change', async () => {
      const refused = { actionError: expect.any(String), messageKey: 'features/tickets:errors.action.contactClientMismatch' };
      const outsider = await insertContact(fx.globex, 'Gus Globex');
      const count = async () => Number((await table('tickets').count('* as n').first() as any).n);

      const before = await count();
      expect(await addTicket(ticketForm({ contact_name_id: outsider }))).toMatchObject(refused);
      expect(await count()).toBe(before);

      const ticketId = await addSharedTicket();
      const unchanged = await stored(ticketId);
      for (const write of [updateTicketWithCache, updateTicket]) {
        expect(await write(ticketId, { contact_name_id: outsider, title: 'Changed' })).toMatchObject(refused);
      }
      expect(await stored(ticketId)).toEqual(unchanged);
      expect((await table('tickets').where({ ticket_id: ticketId }).first('title')).title).toBe('Shared ticket');
    });

    it.each([['updateTicketWithCache', updateTicketWithCache], ['updateTicket', updateTicket]] as const)(
      '%s drops the group when the ticket moves to another client, and accepts one of the new client in the same write',
      async (_name, update) => {
        const dropped = await addSharedTicket();
        expect(await update(dropped, { client_id: fx.globex, contact_name_id: null })).toBe('success');
        expect(await stored(dropped)).toMatchObject({ client_id: fx.globex, contact_group_id: null });

        const replaced = await addSharedTicket();
        expect(await update(replaced, { client_id: fx.globex, contact_name_id: null, contact_group_id: fx.foreign })).toBe('success');
        expect(await stored(replaced)).toMatchObject({ client_id: fx.globex, contact_group_id: fx.foreign });

        const kept = await addSharedTicket();
        expect(await update(kept, { title: 'Renamed' })).toBe('success');
        expect(await stored(kept)).toMatchObject({ contact_group_id: fx.approvers });
      }
    );

    it('names the group on an expanded bundle child, in the CSV export and on a re-read ticket', async () => {
      const master = await addSharedTicket('');
      const shared = await addSharedTicket();
      const plain = await addSharedTicket('');
      await table('tickets').whereIn('ticket_id', [shared, plain]).update({ master_ticket_id: master });

      const children = await fetchBundleChildrenForMaster(master) as any;
      expect(new Map(children.tickets.map((row: any) => [row.ticket_id, row.contact_group_name])))
        .toEqual(new Map([[shared, 'Approvers'], [plain, null]]));

      const exported = await exportTicketsToCSV({ boardFilterState: 'all', bundleView: 'individual' } as any, ['title', 'contact_group'], [shared, plain]) as any;
      expect(exported.csv.split('\n').sort()).toEqual(['Shared ticket,', 'Shared ticket,Approvers', 'Title,Contact Group']);

      expect(await getTicketById(shared)).toMatchObject({ contact_group_id: fx.approvers, contact_group_name: 'Approvers' });
    });

    it.each([['updateTicketWithCache', updateTicketWithCache], ['updateTicket', updateTicket]] as const)(
      '%s names the group change in the update event, and marks it only when nothing else changed',
      async (_name, update) => {
        const published = async (patch: Record<string, unknown>) => {
          const ticketId = await addSharedTicket();
          vi.mocked(publishWorkflowEvent).mockClear();
          expect(await update(ticketId, patch as any)).toBe('success');
          const events = vi.mocked(publishWorkflowEvent).mock.calls.map(([event]) => event as any).filter((event) => event.eventType === 'TICKET_UPDATED');
          expect(events).toHaveLength(1);
          expect(events[0].payload.changes).toMatchObject({ contact_group_id: { old: fx.approvers } });
          // Later cases count the tickets that carry a group.
          await table('tickets').where({ ticket_id: ticketId }).update({ contact_group_id: null });
          return events[0].payload;
        };
        const removed = await published({ contact_group_id: null });
        expect(removed.changes.contact_group_id.new).toBeNull();

        // Only an update of nothing but the group is marked as one nobody is notified of.
        expect(removed.contactGroupOnly).toBe(true);
        for (const patch of [
          { client_id: fx.globex, contact_name_id: null, location_id: null },
          { contact_name_id: fx.bob, contact_group_id: fx.empty },
          { attributes: { description: 'New text' }, contact_group_id: fx.empty },
        ]) {
          expect(await published(patch)).not.toHaveProperty('contactGroupOnly');
        }
      }
    );

    it('an email round to the group does not mark the ticket as changed in the list', async () => {
      const ticketId = await addSharedTicket();
      const past = new Date(Date.now() - 60 * 60_000);
      await table('tickets').where({ ticket_id: ticketId }).update({ updated_at: past });
      await table('ticket_audit_logs').where({ ticket_id: ticketId }).update({ occurred_at: past });
      const changed = async () => ((await getTicketChangeCounts({ boardFilterState: 'all' } as any, [ticketId], Date.now() - 30 * 60_000)) as any).loadedChanged;
      const log = (event_type: string) => table('ticket_audit_logs').insert({
        tenant: ref.tenant, ticket_id: ticketId, event_type, entity_type: 'ticket', actor_type: 'system', source: 'system',
        occurred_at: new Date(Date.now() - 60_000), changes: '{}', details: '{}',
      });
      await log('TICKET_CONTACT_GROUP_NOTIFIED');
      expect(await changed()).toEqual([false]);
      await log('TICKET_CLOSED');
      expect(await changed()).toEqual([true]);
      // Later cases count the tickets that carry a group.
      await table('tickets').where({ ticket_id: ticketId }).update({ contact_group_id: null });
    });

    it('offers the client’s groups with members, and counts only portal users who cannot open the board', async () => {
      const portalUser = await createUser(db, ref.tenant, { user_type: 'client', first_name: 'Ann', last_name: 'Portal' });
      await table('users').where({ user_id: portalUser }).update({ contact_id: fx.ann });
      const option = (portal_blocked_count: number) => [
        { group_id: fx.approvers, name: 'Approvers', member_count: 2, mailable_count: 2, portal_blocked_count, is_client_default: false },
        { group_id: fx.empty, name: 'Nobody yet', member_count: 0, mailable_count: 0, portal_blocked_count: 0, is_client_default: false },
      ];
      // Bob has no portal login, so he is never counted.
      expect(await listTicketContactGroupOptions(fx.acme, fx.board)).toEqual(option(0));
      expect(await listTicketContactGroupOptions(fx.acme, fx.hiddenBoard)).toEqual(option(1));
      expect(await listTicketContactGroupOptions(fx.acme)).toEqual(option(0));

      // A group that limits Ann to other boards blocks her here too; a login that is off never counts.
      const limiting = await insertGroup(fx.acme, 'Limited');
      await table('client_portal_visibility_groups').where({ group_id: limiting }).update({ limits_portal_visibility: true });
      await setContactGroups(db, ref.tenant, fx.ann, fx.approvers, limiting);
      const blockedInApprovers = async () => (await listTicketContactGroupOptions(fx.acme, fx.board)).find((group) => group.group_id === fx.approvers)?.portal_blocked_count;
      expect(await blockedInApprovers()).toBe(1);
      await table('users').where({ user_id: portalUser }).update({ is_inactive: true });
      expect(await blockedInApprovers()).toBe(0);
      await setContactGroups(db, ref.tenant, fx.ann, fx.approvers);
    });

    it('counts apart the members an email reaches, by the same rule the emails use', async () => {
      // A client of its own: other cases list every group of Acme.
      const client_id = await createClient(db, ref.tenant, 'Initech');
      const contact = async (name: string, change: Record<string, unknown> | null, group: string) => {
        const contact_name_id = await insertContact(client_id, name);
        if (change) await table('contacts').where({ contact_name_id }).update(change);
        await setContactGroups(db, ref.tenant, contact_name_id, group);
      };
      const [left, silent, mixed] = [await insertGroup(client_id, 'Left'), await insertGroup(client_id, 'Silent'), await insertGroup(client_id, 'Mixed')];
      await contact('Gone', { is_inactive: true }, left);
      await contact('No email', { email: null }, silent);
      await contact('Reachable', null, mixed);
      await contact('Also gone', { is_inactive: true }, mixed);

      const options = new Map((await listTicketContactGroupOptions(client_id)).map((option) => [option.group_id, option]));
      for (const [group, member_count, mailable_count] of [[left, 1, 0], [silent, 1, 0], [mixed, 2, 1]] as const) {
        expect(options.get(group)).toMatchObject({ member_count, mailable_count });
        const { ticket_id: ticketId } = await addTicket(ticketForm({ client_id, contact_name_id: '', contact_group_id: group })) as any;
        expect((await getTicketContactGroupRecipients(db, ref.tenant, ticketId))?.members).toHaveLength(mailable_count);
        // Later cases count the tickets that carry a group.
        await table('tickets').where({ ticket_id: ticketId }).update({ contact_group_id: null });
      }
    });

    it('sharing opens the ticket to a member who only sees its own tickets, and unsharing closes it at once', async () => {
      const own = await insertGroup(fx.acme, 'Own tickets');
      await table('client_portal_visibility_groups').where({ group_id: own }).update({ limits_portal_visibility: true, ticket_scope: 'contact' });
      await table('client_portal_visibility_group_boards').insert({ tenant: ref.tenant, group_id: own, board_id: fx.board });
      const portalUser = await createUser(db, ref.tenant, { user_type: 'client', first_name: 'Bob', last_name: 'Portal' });
      await table('users').where({ user_id: portalUser }).update({ contact_id: fx.bob });
      await setContactGroups(db, ref.tenant, fx.bob, own, fx.approvers);
      const ticketId = (await addTicket(ticketForm({})) as any).ticket_id;
      const reads = () => canReadTicket(db, ref.tenant, portalUser, ticketId);
      try {
        expect(await reads()).toBe(false);
        for (const [contact_group_id, allowed] of [[fx.approvers, true], [fx.empty, false], [fx.approvers, true], [null, false]] as const) {
          expect(await updateTicketWithCache(ticketId, { contact_group_id })).toBe('success');
          expect(await reads()).toBe(allowed);
        }
      } finally {
        // Other cases count the members with an active portal login.
        await table('users').where({ user_id: portalUser }).update({ is_inactive: true });
        await setContactGroups(db, ref.tenant, fx.bob, fx.approvers);
        for (const name of ['client_portal_visibility_group_boards', 'client_portal_visibility_groups']) await table(name).where({ group_id: own }).delete();
      }
    });
  });

  describe('REST service', () => {
    const service = new TicketService();
    const context = () => ({ tenant: ref.tenant, userId: ref.user.user_id, user: ref.user }) as any;
    const create = (fields: Record<string, unknown>) => service.create({
      title: 'REST ticket', board_id: fx.board, status_id: fx.status, priority_id: fx.priority, client_id: fx.acme, contact_name_id: fx.ann, ...fields,
    } as any, context()) as Promise<any>;
    const refusal = (run: Promise<unknown>) => run.then(() => { throw new Error('was not refused'); }, (error: any) => JSON.stringify(error.details ?? error.message));

    it('creates, reads, lists and filters by group', async () => {
      const { ticket_id } = await create({ contact_group_id: fx.empty });
      expect(await service.getById(ticket_id, context())).toMatchObject({ contact_group_id: fx.empty, contact_group_name: 'Nobody yet', contact_name_id: fx.ann });
      const listed = await service.list({ page: 1, limit: 50, filters: { contact_group_id: fx.empty } } as any, context());
      expect(listed.data).toMatchObject([{ ticket_id, contact_group_id: fx.empty, contact_group_name: 'Nobody yet' }]);
      expect(listed.total).toBe(1);
    });

    it('refuses another client’s group against the field on create and update', async () => {
      expect(await refusal(create({ contact_group_id: fx.foreign }))).toContain('contact_group_id');
      const { ticket_id } = await create({ contact_group_id: fx.approvers });
      expect(await refusal(service.update(ticket_id, { contact_group_id: fx.foreign } as any, context()))).toContain('contact_group_id');
      expect((await stored(ticket_id)).contact_group_id).toBe(fx.approvers);
    });

    it('drops the group on a client change', async () => {
      const { ticket_id } = await create({ contact_group_id: fx.approvers });
      await service.update(ticket_id, { client_id: fx.globex, contact_name_id: null } as any, context());
      expect(await stored(ticket_id)).toMatchObject({ client_id: fx.globex, contact_group_id: null });
    });
  });

  describe('workflow actions', () => {
    const run = async (actionId: string, input: Record<string, unknown>) => {
      const { getActionRegistryV2 } = await import('../../../../shared/workflow/runtime/registries/actionRegistry');
      const action = getActionRegistryV2().get(actionId, 1)!;
      return action.handler(action.inputSchema.parse(input), {
        runId, stepPath: `steps.${uuidv4()}`, idempotencyKey: uuidv4(), attempt: 1, nowIso: () => new Date().toISOString(),
        env: {}, tenantId: ref.tenant, knex: db,
      } as any) as Promise<any>;
    };
    const create = (contact_group_id?: string) => run('tickets.create', {
      title: 'Workflow ticket', client_id: fx.acme, contact_id: fx.ann, board_id: fx.board, status_id: fx.status, priority_id: fx.priority, contact_group_id,
    });

    it('creates a ticket shared with a group', async () => {
      const { ticket_id } = await create(fx.approvers);
      expect(await stored(ticket_id)).toEqual({ client_id: fx.acme, contact_name_id: fx.ann, contact_group_id: fx.approvers });
      expect(await groupChanges(ticket_id)).toMatchObject([{ source: 'workflow', change: { new: fx.approvers } }]);
    });

    it('sets and removes the group on an existing ticket', async () => {
      const { ticket_id } = await create();
      await run('tickets.update_fields', { ticket_id, patch: { contact_group_id: fx.empty } });
      expect((await stored(ticket_id)).contact_group_id).toBe(fx.empty);
      await run('tickets.update_fields', { ticket_id, patch: { contact_group_id: null } });
      expect((await stored(ticket_id)).contact_group_id).toBeNull();
      expect(await groupChanges(ticket_id)).toHaveLength(2);
    });

    it('refuses another client’s group as a validation error', async () => {
      const refused = { category: 'ValidationError' };
      await expect(create(fx.foreign)).rejects.toMatchObject(refused);
      const { ticket_id } = await create(fx.approvers);
      await expect(run('tickets.update_fields', { ticket_id, patch: { contact_group_id: fx.foreign } })).rejects.toMatchObject(refused);
      expect((await stored(ticket_id)).contact_group_id).toBe(fx.approvers);
    });

    it('drops the group when a workflow assigns the ticket to another client, and keeps it for the same client', async () => {
      const { ticket_id } = await create(fx.approvers);
      await run('clients.assign_to_ticket', { ticket_id, client_id: fx.acme });
      expect((await stored(ticket_id)).contact_group_id).toBe(fx.approvers);
      expect(await groupChanges(ticket_id)).toHaveLength(1);

      await run('clients.assign_to_ticket', { ticket_id, client_id: fx.globex, contact_id: null });
      expect(await stored(ticket_id)).toEqual({ client_id: fx.globex, contact_name_id: null, contact_group_id: null });
      const changes = await groupChanges(ticket_id);
      expect(changes).toHaveLength(2);
      expect(changes[1]).toMatchObject({ source: 'workflow', change: { old: fx.approvers, new: null } });
    });
  });
});
