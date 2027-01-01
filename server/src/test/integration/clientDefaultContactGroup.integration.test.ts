/**
 * A client's default contact group against the migrated schema: who may set it, that a client has at
 * most one, and which create paths give it to a new ticket.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { useNativeCoManagedVerdict } from '../../../../shared/workflow/runtime/actions/__tests__/helpers/nativeCoManagedVerdict';

const ref = vi.hoisted(() => {
  const denied = new Set<string>();
  return {
    knex: null as Knex | null, tenant: '', user: null as any, denied,
    allowed: async (_user: unknown, resource: string, action: string) => !denied.has(`${resource}:${action}`),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
  withAdminTransaction: vi.fn(async (work: any) => ref.knex!.transaction(work)),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  ...(await import('../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(ref.allowed)),
}));
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  ...(await import('../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(ref.allowed)),
}));
vi.mock('../../lib/auth/rbac', async (importOriginal) => ({ ...(await importOriginal<any>()), hasPermission: vi.fn(ref.allowed) }));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('../../../../shared/workflow/runtime/actions/businessOperations/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../shared/workflow/runtime/actions/businessOperations/shared')>()),
  requirePermission: async () => undefined,
}));
// Telephony is an enterprise feature; whether the tenant has it is not under test.
vi.mock('../../../../packages/integrations/src/lib/telephonyAvailability', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getTelephonyAvailability: vi.fn(async () => ({ enabled: true, reason: 'enabled' })),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { tenantDb } from '@alga-psa/db';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { silentTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { createTicketFromEmail } from '@alga-psa/shared/workflow/actions/emailWorkflowActions';
import { createRenewalTicket } from '@alga-psa/shared/billingClients/renewalTicket';
import { createTicketForAlert } from '@alga-psa/shared/rmm/alerts/ticketCreator';
import { addTicket, createTicketFromAsset, duplicateTicketBatch } from '@alga-psa/tickets/actions/ticketActions';
import { listTicketContactGroupOptions } from '@alga-psa/tickets/actions/clientLookupActions';
import { createBoard, updateBoard } from '@alga-psa/tickets/actions/board-actions/boardActions';
import { updateTicketWithCache } from '@alga-psa/tickets/actions/optimizedTicketActions';
import * as groups from '../../../../packages/clients/src/actions/contactGroupActions';
import { executeClientMerge } from '@alga-psa/clients/lib/clientMergeEngine';
import {
  deleteClientPortalVisibilityGroup, getClientPortalVisibilityGroupDeleteImpact,
} from '../../../../packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions';
import { createClientTicket } from '../../../../packages/client-portal/src/actions/client-portal-actions/client-tickets';
import { instantiateTicketTemplate } from '@alga-psa/tickets/lib/instantiateTicketTemplate';
import { ticketInboundActions } from '../../../../packages/tickets/src/actions/inboundActions';
import { createTicketRowImporter } from '../../../../packages/tickets/src/lib/recordsImport/ticketRowImporter';
import { autoCreateTicketForCall } from '../../../../packages/telephony/src/services/autoTicketFromCall';
import { createTicketFromTelephonyCall } from '../../../../packages/integrations/src/actions/integrations/telephonyActions';
import { TicketMigrationApplier } from '../../../../packages/jobs/src/lib/migrations/apply/entityAppliers';
import { TicketService } from '../../lib/api/services/TicketService';
import { ClientService } from '../../lib/api/services/ClientService';
import { ticketOnlyExecutionProvider } from '../../lib/service-requests/providers/builtins/ticketOnlyExecutionProvider';

const HOOK_TIMEOUT = 900_000;
const GROUPS = 'client_portal_visibility_groups';

let db: Knex;
let runId: string;
let staff: any;
let portalUser: any;
const fx = { acme: '', globex: '', board: '', quietBoard: '', status: '', quietStatus: '', priority: '', approvers: '', night: '', foreign: '', ann: '', asset: '' };
const table = (name: string) => tenantDb(db, ref.tenant).table(name);
const inTransaction = <T>(work: (trx: Knex.Transaction) => Promise<T>) => db.transaction(work);

async function insertGroup(client_id: string, name: string): Promise<string> {
  const group_id = uuidv4();
  await table(GROUPS).insert({ tenant: ref.tenant, group_id, client_id, name, limits_portal_visibility: false });
  return group_id;
}
const defaultsOf = (client_id: string): Promise<string[]> => table(GROUPS).where({ client_id, is_client_default: true }).pluck('group_id');
const groupOf = async (ticket_id: string): Promise<string | null> => {
  const row = await table('tickets').where({ ticket_id }).first('contact_group_id');
  expect(row, `ticket ${ticket_id}`).toBeTruthy();
  return row.contact_group_id;
};
const base = () => ({ title: 'New ticket', board_id: fx.board, status_id: fx.status, priority_id: fx.priority, client_id: fx.acme });
const onQuietBoard = () => ({ board_id: fx.quietBoard, status_id: fx.quietStatus });
const ticketForm = (fields: Record<string, string> = {}) => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...base(), contact_name_id: fx.ann, description: '', ...fields })) form.append(key, value);
  return form;
};
const idOf = (created: any): string => {
  expect(created?.ticket_id, JSON.stringify(created)).toBeTruthy();
  return created.ticket_id;
};

describe('client default contact group (migrated database)', () => {
  useNativeCoManagedVerdict();

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    ref.tenant = await createTenant(db, `Default groups ${uuidv4().slice(0, 8)}`);
    const user_id = await createUser(db, ref.tenant, { user_type: 'internal', first_name: 'Dorothy', last_name: 'Gale' });
    // The locked ticket authorizer reads persisted permissions in the write transaction.
    await grantUserPermissions(db, ref.tenant, user_id, ['create', 'read', 'update'].map(action => ({ resource: 'ticket', action })));
    staff = { user_id, user_type: 'internal', tenant: ref.tenant, roles: [], email: 'dorothy@example.com' };
    ref.user = staff;
    fx.acme = await createClient(db, ref.tenant, 'Acme');
    fx.globex = await createClient(db, ref.tenant, 'Globex');
    fx.board = uuidv4();
    fx.quietBoard = uuidv4();
    // The setting is left to the database, as on a board that predates the column.
    await table('boards').insert({ tenant: ref.tenant, board_id: fx.board, board_name: 'Support', is_default: true, client_portal_visible: true });
    await table('boards').insert({ tenant: ref.tenant, board_id: fx.quietBoard, board_name: 'HR', use_client_default_contact_group: false });
    fx.status = uuidv4();
    fx.quietStatus = uuidv4();
    await table('statuses').insert([[fx.status, fx.board], [fx.quietStatus, fx.quietBoard]].map(([status_id, board_id]) => ({
      tenant: ref.tenant, status_id, board_id, name: 'New', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
    })));
    fx.priority = uuidv4();
    await table('priorities').insert({
      tenant: ref.tenant, priority_id: fx.priority, priority_name: 'Medium', item_type: 'ticket', order_number: 1, color: '#ccc', created_by: user_id,
    });
    fx.ann = uuidv4();
    await table('contacts').insert({ tenant: ref.tenant, contact_name_id: fx.ann, client_id: fx.acme, full_name: 'Ann', email: 'ann@example.com' });
    const portalId = await createUser(db, ref.tenant, { user_type: 'client', first_name: 'Ann', last_name: 'Portal' });
    await grantUserPermissions(db, ref.tenant, portalId, [{ resource: 'ticket', action: 'create' }], 'client');
    await table('users').where({ user_id: portalId }).update({ contact_id: fx.ann });
    portalUser = { user_id: portalId, user_type: 'client', tenant: ref.tenant, roles: [], email: 'ann@example.com', contact_id: fx.ann, clientId: fx.acme };
    fx.approvers = await insertGroup(fx.acme, 'Approvers');
    fx.night = await insertGroup(fx.acme, 'Night shift');
    fx.foreign = await insertGroup(fx.globex, 'Approvers');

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
    const { registerAssetMaintenanceActions } = await import('../../../../shared/workflow/runtime/actions/businessOperations/assetMaintenance');
    registerAssetMaintenanceActions();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    ref.user = staff;
    ref.denied.clear();
    await table(GROUPS).update({ is_client_default: false });
    await table(GROUPS).where({ group_id: fx.approvers }).update({ is_client_default: true });
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  describe('setting it', () => {
    it('moves from one group to another and clears, and records who changed what', async () => {
      expect(await groups.setClientDefaultContactGroup(fx.acme, fx.night)).toEqual({ group_id: fx.night });
      expect(await defaultsOf(fx.acme)).toEqual([fx.night]);
      expect(await groups.setClientDefaultContactGroup(fx.acme, null)).toEqual({ group_id: null });
      expect(await defaultsOf(fx.acme)).toEqual([]);

      const audit = await table('audit_logs').where({ operation: 'contact_group_default_changed', record_id: fx.acme }).orderBy('timestamp').select('user_id', 'changed_data');
      const parsed = audit.map((row: any) => ({ user: row.user_id, ...(typeof row.changed_data === 'string' ? JSON.parse(row.changed_data) : row.changed_data) }));
      expect(parsed.slice(-2)).toEqual([
        { user: staff.user_id, previous_group_id: fx.approvers, group_id: fx.night },
        { user: staff.user_id, previous_group_id: fx.night, group_id: null },
      ]);
    });

    it('shows one value on both client screens and in the ticket form', async () => {
      await groups.setClientDefaultContactGroup(fx.acme, fx.night);
      const tab = await groups.listClientContactGroups(fx.acme) as any;
      const details = await groups.listClientContactGroupOptions(fx.acme) as any;
      const form = await listTicketContactGroupOptions(fx.acme);
      for (const list of [tab.groups, details.groups, form]) {
        expect(list.filter((group: any) => group.is_client_default).map((group: any) => group.group_id)).toEqual([fx.night]);
      }
    });

    it('refuses a group of another client and one that does not exist, and keeps the default', async () => {
      for (const id of [fx.foreign, uuidv4()]) {
        expect(await groups.setClientDefaultContactGroup(fx.acme, id)).toHaveProperty('actionError');
      }
      expect(await defaultsOf(fx.acme)).toEqual([fx.approvers]);
      expect(await defaultsOf(fx.globex)).toEqual([]);
    });

    it('two people choosing at the same time leave exactly one default', async () => {
      const results = await Promise.all([fx.night, fx.approvers, fx.night, fx.approvers]
        .map((id) => groups.setClientDefaultContactGroup(fx.acme, id)));
      for (const result of results) expect(result).toHaveProperty('group_id');
      expect(await defaultsOf(fx.acme)).toHaveLength(1);
    });

    it('needs permission to edit the client’s groups; reading does not', async () => {
      ref.denied.add('contact:update');
      expect(await groups.setClientDefaultContactGroup(fx.acme, fx.night)).toHaveProperty('permissionError');
      expect(await defaultsOf(fx.acme)).toEqual([fx.approvers]);
      expect(await groups.listClientContactGroupOptions(fx.acme)).toMatchObject({ canManage: false });
    });

    it('asks before deleting a default group that nothing else uses, then leaves no default', async () => {
      const lonely = await insertGroup(fx.acme, 'Lonely');
      await groups.setClientDefaultContactGroup(fx.acme, lonely);
      expect(await groups.deleteClientContactGroup(lonely)).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED', usage: { isClientDefault: true } });
      expect(await groups.deleteClientContactGroup(lonely, { confirmed: true })).toEqual({ ok: true });
      expect(await defaultsOf(fx.acme)).toEqual([]);
      expect(await groupOf(idOf(await addTicket(ticketForm())))).toBeNull();
    });
  });

  it('a client admin is told and asked before deleting it in the portal', async () => {
    ref.user = portalUser;
    await table('contacts').where({ contact_name_id: fx.ann }).update({ is_client_admin: true });
    const lonely = await insertGroup(fx.acme, 'Portal default');
    await table(GROUPS).where({ client_id: fx.acme }).update({ is_client_default: false });
    await table(GROUPS).where({ group_id: lonely }).update({ is_client_default: true });
    expect(await getClientPortalVisibilityGroupDeleteImpact(lonely)).toMatchObject({ isClientDefault: true, members: [], ticketCount: 0 });
    expect(await deleteClientPortalVisibilityGroup(lonely)).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED', impact: { isClientDefault: true } });
    expect(await deleteClientPortalVisibilityGroup(lonely, { confirmed: true })).toEqual({ ok: true });
    expect(await defaultsOf(fx.acme)).toEqual([]);
  });

  it('a merge keeps the surviving client’s default and brings none along', async () => {
    const [target, source] = [await createClient(db, ref.tenant, 'Target'), await createClient(db, ref.tenant, 'Source')];
    const [kept, moved] = [await insertGroup(target, 'Kept'), await insertGroup(source, 'Moved')];
    await table(GROUPS).whereIn('group_id', [kept, moved]).update({ is_client_default: true });
    await inTransaction((trx) => executeClientMerge(trx, ref.tenant, staff.user_id, { sourceClientId: source, targetClientId: target }));
    expect(await table(GROUPS).where({ group_id: moved }).first('client_id', 'is_client_default')).toEqual({ client_id: target, is_client_default: false });
    expect(await defaultsOf(target)).toEqual([kept]);
  });

  it('a new board shares with the default group, and the setting is saved from the board screen', async () => {
    const created = await createBoard({
      board_name: 'Projects', ticket_statuses: [{ name: 'New', is_closed: false, is_default: true, order_number: 10 }, { name: 'Done', is_closed: true, is_default: false, order_number: 20 }],
    } as any) as any;
    expect(created.board_id, JSON.stringify(created)).toBeTruthy();
    const setting = async () => (await table('boards').where({ board_id: created.board_id }).first()).use_client_default_contact_group;
    expect(await setting()).toBe(true);
    for (const use_client_default_contact_group of [false, true]) {
      await updateBoard(created.board_id, { use_client_default_contact_group } as any);
      expect(await setting()).toBe(use_client_default_contact_group);
    }
  });

  describe('staff create paths', () => {
    it('a ticket nobody chose a group for takes the default and says so in the timeline', async () => {
      const ticketId = idOf(await addTicket(ticketForm()));
      expect(await groupOf(ticketId)).toBe(fx.approvers);
      const logs = await table('ticket_audit_logs').where({ ticket_id: ticketId }).select('changes');
      expect(JSON.stringify(logs)).toContain(fx.approvers);
    });

    it('a chosen group wins, and choosing none is kept', async () => {
      expect(await groupOf(idOf(await addTicket(ticketForm({ contact_group_id: fx.night }))))).toBe(fx.night);
      expect(await groupOf(idOf(await addTicket(ticketForm({ contact_group_id: 'none' }))))).toBeNull();
    });

    it('a board that does not share gives no default, and still takes a chosen group', async () => {
      expect(await groupOf(idOf(await addTicket(ticketForm(onQuietBoard()))))).toBeNull();
      expect(await groupOf(idOf(await addTicket(ticketForm({ ...onQuietBoard(), contact_group_id: fx.approvers }))))).toBe(fx.approvers);
    });

    it('a client without a default gets tickets without a group', async () => {
      expect(await groupOf(idOf(await addTicket(ticketForm({ client_id: fx.globex, contact_name_id: '' }))))).toBeNull();
    });

    it('a ticket from a device takes it', async () => {
      fx.asset = uuidv4();
      await table('assets').insert({
        tenant: ref.tenant, asset_id: fx.asset, client_id: fx.acme, asset_type: 'workstation', name: 'Laptop', asset_tag: 'LT-1', status: 'active',
      });
      const created = await createTicketFromAsset({
        title: 'Broken', description: 'Broken', priority_id: fx.priority, status_id: fx.status, board_id: fx.board, asset_id: fx.asset, client_id: fx.acme,
      } as any);
      expect(await groupOf(idOf(created))).toBe(fx.approvers);
    });

    it('batch copies carry what the source carries, never a default of their own', async () => {
      const target = { key: 'copy-1', title: 'Copy', contactId: fx.ann } as any;
      for (const [contact_group_id, expected] of [['none', null], [fx.night, fx.night]] as const) {
        const source = idOf(await addTicket(ticketForm({ contact_group_id })));
        const before = await table('tickets').pluck('ticket_id');
        const result = await duplicateTicketBatch(source, [target], { copyChecklist: false }) as any;
        const copies = await table('tickets').whereNotIn('ticket_id', before).pluck('ticket_id');
        expect(copies, JSON.stringify(result)).toHaveLength(1);
        expect(await groupOf(copies[0])).toBe(expected);
      }
    });

    it('existing tickets keep their group when the default changes, and a move to another client brings no new one', async () => {
      await table(GROUPS).where({ group_id: fx.foreign }).update({ is_client_default: true });
      const ticketId = idOf(await addTicket(ticketForm()));
      await groups.setClientDefaultContactGroup(fx.acme, fx.night);
      expect(await groupOf(ticketId)).toBe(fx.approvers);
      expect(await updateTicketWithCache(ticketId, { client_id: fx.globex, contact_name_id: null })).toBe('success');
      expect(await groupOf(ticketId)).toBeNull();
    });
  });

  describe('REST', () => {
    const service = new TicketService();
    const context = (user = staff) => ({ tenant: ref.tenant, userId: user.user_id, user }) as any;
    const create = (fields: Record<string, unknown> = {}, user = staff) => service.create({ ...base(), contact_name_id: fx.ann, ...fields } as any, context(user));

    it('omitted takes the default, null means none, a named group wins', async () => {
      expect(await groupOf(idOf(await create()))).toBe(fx.approvers);
      expect(await groupOf(idOf(await create({ contact_group_id: null })))).toBeNull();
      expect(await groupOf(idOf(await create({ contact_group_id: fx.night })))).toBe(fx.night);
      expect(await groupOf(idOf(await create(onQuietBoard())))).toBeNull();
    });

    it('a historical import never takes it', async () => {
      expect(await groupOf(idOf(await create({ entered_at: '2020-01-01T00:00:00.000Z' })))).toBeNull();
    });

    it('client responses carry the default on get and list', async () => {
      const clients = new ClientService();
      expect(await clients.getById(fx.acme, context())).toMatchObject({ default_contact_group_id: fx.approvers });
      const { data } = await clients.list({ page: 1, limit: 50 } as any, context());
      const byId = new Map(data.map((client: any) => [client.client_id, client.default_contact_group_id]));
      expect(byId.get(fx.acme)).toBe(fx.approvers);
      expect(byId.get(fx.globex)).toBeNull();
    });
  });

  describe('automatic creators', () => {
    const alert = (boardId: string) => inTransaction((trx) => createTicketForAlert(trx, {
      event: {
        tenantId: ref.tenant, integrationId: uuidv4(), provider: 'ninjaone', kind: 'alert', externalAlertId: uuidv4(),
        severity: 'critical', occurredAt: new Date().toISOString(), raw: {},
      } as any,
      actions: { boardId } as any,
      clientId: fx.acme,
    }));

    it('an RMM alert takes it, unless the board does not share', async () => {
      expect(await groupOf(idOf(await alert(fx.board)))).toBe(fx.approvers);
      expect(await groupOf(idOf(await alert(fx.quietBoard)))).toBeNull();
    });

    it('a Huntress incident takes it', async () => {
      const { createHuntressTicket } = await import('../../../../ee/server/src/lib/integrations/huntress/incidents/ticketCreator');
      const created = await inTransaction((trx) => createHuntressTicket(trx, ref.tenant, {
        clientId: fx.acme, boardId: fx.board, priorityId: fx.priority, title: 'Incident', body: 'body', note: 'note', sourceReference: uuidv4(),
      } as any));
      expect(await groupOf(idOf(created))).toBe(fx.approvers);
    });

    it('an inbound email takes it, with or without a known sender', async () => {
      for (const contact_id of [fx.ann, undefined]) {
        expect(await groupOf(idOf(await createTicketFromEmail({ ...base(), description: 'Help', contact_id }, ref.tenant)))).toBe(fx.approvers);
      }
    });

    it('an inbound webhook takes it', async () => {
      const create = ticketInboundActions.find((action) => action.name === 'createTicket')!;
      const result = await create.handle(
        { tenant: ref.tenant, webhookSlug: 'monitoring', deliveryId: uuidv4(), headers: {}, rawBody: {}, idempotencyKey: null } as any, base() as any,
      );
      expect(await groupOf(result.entityId as string)).toBe(fx.approvers);
    });

    it('a ticket from a call takes it, automatic or made by hand', async () => {
      const call = async () => {
        const call_record_id = uuidv4();
        await table('telephony_call_records').insert({
          tenant: ref.tenant, call_record_id, provider: 'test', provider_call_id: uuidv4(), direction: 'inbound',
          caller_number_e164: '+15555550100', callee_number_e164: '+15555550199', match_status: 'matched', matched_client_id: fx.acme,
        });
        return call_record_id;
      };
      const automatic = await autoCreateTicketForCall({
        tenantId: ref.tenant, callRecordId: await call(), defaults: { boardId: fx.board, statusId: fx.status, priorityId: fx.priority }, knex: db,
      });
      const byHand = await createTicketFromTelephonyCall({ callRecordId: await call() });
      for (const outcome of [automatic, byHand]) {
        expect(outcome, JSON.stringify(outcome)).toHaveProperty('ticketId');
        expect(await groupOf((outcome as { ticketId: string }).ticketId)).toBe(fx.approvers);
      }
    });

    it('a ticket from a template, as recurring schedules create it, takes it', async () => {
      const template_id = uuidv4();
      await table('ticket_templates').insert({
        tenant: ref.tenant, template_id, name: 'Patching', title: 'Patching', board_id: fx.board, priority_id: fx.priority,
        tags: JSON.stringify([]), custom_fields: JSON.stringify({}),
      });
      const { ticketId } = await inTransaction((trx) => instantiateTicketTemplate(trx, ref.tenant, {
        templateId: template_id, client: { client_id: fx.acme }, overrides: [],
        dispatch: { status_id: fx.status, assigned_to: null, assigned_team_id: null, additional_agent_ids: [] },
        actor: { type: 'system' }, titleContext: { clientName: 'Acme', contactName: null, dueDate: null } as any,
        origin: { ticket_origin: 'recurring', source: 'recurring_ticket' },
      }));
      expect(await groupOf(ticketId)).toBe(fx.approvers);
    });

    it('a renewal reminder is internal and never takes it', async () => {
      const created = await inTransaction((trx) => createRenewalTicket(trx, ref.tenant, {
        row: { client_contract_id: uuidv4(), contract_id: uuidv4(), client_id: fx.acme, client_name: 'Acme', contract_name: 'Gold' },
        normalized: {}, decisionDueDate: '2026-10-06', cycleKey: 'cycle-1', actor: { type: 'system' },
        routing: { clientId: fx.acme, boardId: fx.board, statusId: fx.status, priorityId: fx.priority, assignedTo: null },
      } as any));
      expect(await groupOf(created.ticketId)).toBeNull();
    });

    it('imported and migrated tickets never take it, but keep a group they name', async () => {
      const imported = (contact_group_id?: string) => inTransaction((trx) => TicketModel.createTicket(
        { ...base(), contact_group_id, entered_by: staff.user_id } as any, ref.tenant, trx, {}, silentTicketCreation('test import'), undefined, staff.user_id,
      ));
      expect(await groupOf(idOf(await imported()))).toBeNull();
      expect(await groupOf(idOf(await imported(fx.night)))).toBe(fx.night);
    });

    it('a CSV row never takes it', async () => {
      const importer = createTicketRowImporter({ boardId: fx.board, create: { statuses: [], priorities: [], categories: [] } });
      const { recordId } = await inTransaction((trx) => importer.importRow(
        { trx, tenant: ref.tenant, user: staff, existing: 'skip' }, { title: 'Row', client_id: fx.acme, priority_id: fx.priority },
      ));
      expect(await groupOf(recordId as string)).toBeNull();
    });

    it('a migrated ticket never takes it, with or without a source date', async () => {
      const context = {
        tenant: ref.tenant, actorUserId: staff.user_id, boardSelectionErrors: async () => [],
        configuration: { tickets: {
          boardId: fx.board, defaultRequesterClientId: fx.acme, defaultStatusId: fx.status, defaultPriorityId: fx.priority, statusMapping: {}, priorityMapping: {},
        } },
      } as any;
      for (const created_at of [undefined, '2020-01-01T00:00:00.000Z']) {
        const { targetEntityId } = await inTransaction((trx) => new TicketMigrationApplier().apply(trx, context, { title: 'Migrated', created_at }));
        expect(await groupOf(targetEntityId)).toBeNull();
      }
    });
  });

  describe('client people', () => {
    it('a ticket opened in the portal never takes it', async () => {
      ref.user = portalUser;
      const form = new FormData();
      for (const [key, value] of Object.entries({ title: 'From the portal', description: 'Help', priority_id: fx.priority, board_id: fx.board })) form.append(key, value);
      expect(await groupOf(idOf(await createClientTicket(form)))).toBeNull();
    });

    it('nor does one a client’s own user creates through the staff action or the API', async () => {
      const service = new TicketService();
      const created = await service.create(
        { ...base(), contact_name_id: fx.ann } as any, { tenant: ref.tenant, userId: portalUser.user_id, user: portalUser } as any,
      );
      expect(await groupOf(idOf(created))).toBeNull();
    });

    it('nor does a service request', async () => {
      const [definition_id, version_id, submission_id] = [uuidv4(), uuidv4(), uuidv4()];
      await table('service_request_definitions').insert({ tenant: ref.tenant, definition_id, name: 'Request' });
      await table('service_request_definition_versions').insert({
        tenant: ref.tenant, version_id, definition_id, version_number: 1, name: 'Request', form_schema_snapshot: {}, execution_provider: 'ticket-only',
        form_behavior_provider: 'basic', visibility_provider: 'all-authenticated-client-users',
      });
      await table('service_request_submissions').insert({
        tenant: ref.tenant, submission_id, definition_id, definition_version_id: version_id, client_id: fx.acme, requester_user_id: portalUser.user_id,
        request_name: 'Request', submitted_payload: {},
      });
      const result = await ticketOnlyExecutionProvider.execute({
        knex: db, tenant: ref.tenant, definitionId: definition_id, definitionVersionId: version_id, submissionId: submission_id,
        requesterUserId: portalUser.user_id, clientId: fx.acme, contactId: fx.ann, payload: {},
        config: { boardId: fx.board, statusId: fx.status, priorityId: fx.priority },
      } as any);
      expect(result.status, JSON.stringify(result)).toBe('succeeded');
      expect(await groupOf(result.createdTicketId as string)).toBeNull();
    });
  });

  describe('workflow actions', () => {
    const run = async (actionId: string, input: Record<string, unknown>) => {
      const { getActionRegistryV2 } = await import('../../../../shared/workflow/runtime/registries/actionRegistry');
      const action = getActionRegistryV2().get(actionId, 1)!;
      return action.outputSchema.parse(await action.handler(action.inputSchema.parse(input), {
        runId, stepPath: `steps.${uuidv4()}`, idempotencyKey: uuidv4(), attempt: 1, nowIso: () => new Date().toISOString(),
        env: {}, tenantId: ref.tenant, knex: db,
      } as any)) as any;
    };
    const create = (fields: Record<string, unknown> = {}) => run('tickets.create', { ...base(), ...fields });

    it('tickets.create stays without a group unless the author asks for the default', async () => {
      expect(await groupOf(idOf(await create()))).toBeNull();
      expect(await groupOf(idOf(await create({ use_client_default_contact_group: true })))).toBe(fx.approvers);
      expect(await groupOf(idOf(await create({ use_client_default_contact_group: true, contact_group_id: fx.night })))).toBe(fx.night);
      expect(await groupOf(idOf(await create({ use_client_default_contact_group: true, ...onQuietBoard() })))).toBeNull();
      expect(await groupOf(idOf(await create({ use_client_default_contact_group: true, client_id: fx.globex })))).toBeNull();
    });

    it('assets.create_maintenance_ticket takes the default without being asked', async () => {
      const [asset_id, schedule_id, occurrence_id] = [uuidv4(), uuidv4(), uuidv4()];
      const due = new Date().toISOString();
      await table('assets').insert({
        tenant: ref.tenant, asset_id, client_id: fx.acme, asset_type: 'workstation', name: 'Server', asset_tag: 'SV-1', status: 'active',
      });
      await table('asset_maintenance_schedules').insert({
        tenant: ref.tenant, schedule_id, asset_id, schedule_name: 'Inspection', maintenance_type: 'inspection', frequency: 'monthly',
        frequency_interval: 1, schedule_config: {}, next_maintenance: due, created_by: staff.user_id,
      });
      await table('asset_maintenance_occurrences').insert({ tenant: ref.tenant, occurrence_id, schedule_id, asset_id, due_date: due });
      const { board_id, status_id, priority_id } = base();
      expect(await groupOf(idOf(await run('assets.create_maintenance_ticket', { occurrence_id, board_id, status_id, priority_id })))).toBe(fx.approvers);
    });

    it('clients.find returns the default group when asked, and a later step can use it', async () => {
      expect(await run('clients.find', { client_id: fx.acme })).toMatchObject({ default_contact_group: null });
      const found = await run('clients.find', { client_id: fx.acme, include_default_contact_group: true });
      expect(found.default_contact_group).toEqual({ group_id: fx.approvers, name: 'Approvers' });
      expect(await groupOf(idOf(await create({ contact_group_id: found.default_contact_group.group_id })))).toBe(fx.approvers);
      expect(await run('clients.find', { client_id: fx.globex, include_default_contact_group: true })).toMatchObject({ default_contact_group: null });
    });

    it('clients.find returns the stored default contact, not the client’s first one', async () => {
      const later = uuidv4();
      await table('contacts').insert({ tenant: ref.tenant, contact_name_id: later, client_id: fx.acme, full_name: 'Zed', email: 'zed@example.com' });
      const find = () => run('clients.find', { client_id: fx.acme, include_primary_contact: true });
      expect((await find()).primary_contact).toBeNull();

      await table('clients').where({ client_id: fx.acme }).update({ properties: JSON.stringify({ primary_contact_id: later }) });
      expect((await find()).primary_contact).toMatchObject({ contact_name_id: later, full_name: 'Zed' });
      await table('contacts').where({ contact_name_id: later }).update({ is_inactive: true });
      expect((await find()).primary_contact).toBeNull();
    });

    it('clients.set_default_contact_group sets, clears and refuses another client’s group', async () => {
      expect(await run('clients.set_default_contact_group', { client_id: fx.acme, contact_group_id: fx.night })).toEqual({
        client_id: fx.acme, previous_contact_group: { group_id: fx.approvers, name: 'Approvers' }, default_contact_group: { group_id: fx.night, name: 'Night shift' },
      });
      await expect(run('clients.set_default_contact_group', { client_id: fx.acme, contact_group_id: fx.foreign })).rejects.toMatchObject({ category: 'ValidationError' });
      await expect(run('clients.set_default_contact_group', { client_id: uuidv4(), contact_group_id: null })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await defaultsOf(fx.acme)).toEqual([fx.night]);
      await table(GROUPS).where({ group_id: fx.foreign }).update({ is_client_default: true });
      expect(await run('clients.set_default_contact_group', { client_id: fx.acme, contact_group_id: null })).toMatchObject({ default_contact_group: null });
      expect(await defaultsOf(fx.acme)).toEqual([]);

      const copy = await run('clients.duplicate', { source_client_id: fx.globex, client_name: 'Globex copy' });
      expect(await defaultsOf(copy.duplicate_client.client_id)).toEqual([]);
      // Leaving the group out is a mistake, not a request to clear.
      await expect(run('clients.set_default_contact_group', { client_id: fx.acme })).rejects.toThrow();
    });
  });
});
