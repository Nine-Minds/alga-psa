/**
 * alga-2026-0003783: the Activities writers (`activityStatusActions`) must authorize the caller for the record
 * they change. Real Postgres, real roles and permissions, real authorization kernel and published bundles; only
 * the session seam (withAuth), the DB handle, cache revalidation and event publishing are stood in for.
 * `hasPermission` is deliberately not mocked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { createRequire } from 'node:module';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import {
  CO_MANAGED_SEAT_ROLE_GRANTS,
  createCoManagedSeatArrangement,
  setCoManagedSeatBoardScope,
  setCoManagedSeatProjectShared,
} from '@alga-psa/co-managed';
import { CO_MANAGED_SEAT_RESOLVER_ID, coManagedSeatResolver } from '@alga-psa/co-managed/seatAuthority';
import { registerBuiltinRuleResolver } from '@alga-psa/authorization/kernel';
import { coManagedSeatParticipants } from '@alga-psa/co-managed/seatCapability';
import { registerCapabilityParticipation } from '@alga-psa/core/capability';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));
const liveUpdate = vi.hoisted(() => vi.fn(async () => undefined));
const revalidate = vi.hoisted(() => vi.fn());
const taskEvent = vi.hoisted(() => vi.fn(async (_event: any) => undefined));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(ref.tenant, () => action(ref.user, { tenant: ref.tenant }, ...args));
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: revalidate, revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/ticket-live-updates', () => ({ publishTicketUpdate: liveUpdate }));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: taskEvent,
  publishWorkflowEvent: taskEvent,
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
}));

import { ActivityType } from '@alga-psa/types';
import { assignTicketToUser } from '../../../../../shared/services/tickets/ticketAssigneeCore';
import {
  getActivityStatusOptions,
  reassignActivity,
  updateActivityPriority,
  updateActivityPriorityById,
  updateActivityStatus,
  updateActivityStatusById,
} from '../../../../../packages/user-activities/src/actions/activityStatusActions';

const TICKET = ActivityType.TICKET;
const TASK = ActivityType.PROJECT_TASK;
const HOOK_TIMEOUT = 900_000;

type Who =
  | 'admin' | 'noUpdate' | 'restricted' | 'readOnly' | 'portal' | 'seatTech' | 'seatMember' | 'seatPeer'
  | 'agent' | 'agentTwo' | 'inactive' | 'service' | 'noRole';

describe('Activities writers authorize the record they change (real kernel, real DB)', () => {
  let db: Knex;
  let tenant: string;
  let otherTenant: string;
  const mark = uuidv4().slice(0, 8);
  const users = {} as Record<Who, string>;
  const ids = {
    client: uuidv4(), contact: uuidv4(), board: uuidv4(), open: uuidv4(), waiting: uuidv4(),
    high: uuidv4(), low: uuidv4(), otherTicket: uuidv4(),
    project: uuidv4(), excludedProject: uuidv4(), task: uuidv4(), excludedTask: uuidv4(),
  };

  const as = (who: Who) => {
    ref.tenant = tenant;
    ref.user = {
      user_id: users[who], tenant, first_name: who, last_name: 'Tester', email: `${who}-${mark}@example.com`,
      user_type: who === 'portal' ? 'client' : 'internal',
      // A client user's session carries their contact's client, as getUserWithRoles builds it.
      ...(who === 'portal' ? { contact_id: ids.contact, clientId: ids.client } : {}),
    };
  };

  async function seedTicket(overrides: Record<string, unknown> = {}): Promise<string> {
    const ticketId = uuidv4();
    await db('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: `T-${ticketId.slice(0, 13)}`, title: `Ticket ${mark}`,
      client_id: ids.client, board_id: ids.board, status_id: ids.open, priority_id: ids.high,
      contact_name_id: ids.contact, entered_by: users.agent, assigned_to: users.agent,
      updated_at: new Date('2020-01-01T00:00:00Z'), ...overrides,
    });
    return ticketId;
  }

  const addAgent = (ticketId: string, primary: string, additional: string) => db('ticket_resources').insert({
    tenant, assignment_id: uuidv4(), ticket_id: ticketId, assigned_to: primary, additional_user_id: additional,
    assigned_at: new Date(),
  });
  const ticketRow = (ticketId: string, forTenant = tenant) =>
    db('tickets').where({ tenant: forTenant, ticket_id: ticketId }).first();
  const agentsOf = (ticketId: string) => db('ticket_resources').where({ tenant, ticket_id: ticketId })
    .orderBy('assignment_id').select('assignment_id', 'assigned_to', 'additional_user_id', 'role');
  const snapshot = async (ticketId: string, forTenant = tenant) =>
    ({ ticket: await ticketRow(ticketId, forTenant), agents: await agentsOf(ticketId) });

  /** Every refusal: the error, the row (stamp included) and the additional agents untouched, nothing announced. */
  async function expectRefused(ticketId: string, run: () => Promise<unknown>, error: Record<string, unknown>) {
    const before = await snapshot(ticketId);
    liveUpdate.mockClear();
    await expect(run()).rejects.toMatchObject(error);
    expect(await snapshot(ticketId)).toEqual(before);
    expect(liveUpdate).not.toHaveBeenCalled();
  }

  async function grant(who: Who[], permissions: string[], client = false) {
    const roleId = uuidv4();
    await db('roles').insert({ tenant, role_id: roleId, role_name: `role-${roleId.slice(0, 8)}`, msp: !client, client });
    for (const key of permissions) {
      const [resource, action] = key.split(':');
      let row = await db('permissions').where({ tenant, resource, action }).first('permission_id');
      if (!row) {
        row = { permission_id: uuidv4() };
        await db('permissions').insert({ tenant, permission_id: row.permission_id, resource, action, msp: true, client: true });
      }
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: row.permission_id });
    }
    for (const name of who) await db('user_roles').insert({ tenant, role_id: roleId, user_id: users[name] });
  }

  async function bundle(name: string, userId: string, rules: Array<[resourceType: string, action: string]>) {
    const created = await createAuthorizationBundle(db, { tenant, name: `${name}-${mark}`, actorUserId: users.admin });
    const revision = { tenant, bundleId: created.bundleId, revisionId: created.revisionId, actorUserId: users.admin };
    for (const [resourceType, action] of rules) {
      await upsertBundleRule(db, { ...revision, resourceType, action, templateKey: 'own_or_assigned', config: {} });
    }
    await publishBundleRevision(db as any, revision);
    await createBundleAssignment(db, {
      tenant, bundleId: created.bundleId, targetType: 'user', targetId: userId, actorUserId: users.admin,
    });
  }

  async function seedProjects() {
    const projectStatus = uuidv4();
    const taskStatus = uuidv4();
    await db('statuses').insert([
      { tenant, status_id: projectStatus, name: `Planned ${mark}`, status_type: 'project', item_type: 'project', is_closed: false, order_number: 1, created_by: users.admin },
      { tenant, status_id: taskStatus, name: 'To Do', status_type: 'project_task', item_type: 'project_task', is_closed: false, order_number: 1, created_by: users.admin },
    ]);
    for (const [index, [projectId, taskId, owner]] of ([
      [ids.project, ids.task, users.restricted],
      [ids.excludedProject, ids.excludedTask, users.agent],
    ] as const).entries()) {
      const phaseId = uuidv4();
      const mappingId = uuidv4();
      await db('projects').insert({
        tenant, project_id: projectId, client_id: ids.client, project_name: `Project ${index} ${mark}`,
        wbs_code: `${index + 1}`, project_number: `P-${index}-${mark}`, status: projectStatus, assigned_to: owner,
        is_inactive: false,
      });
      await db('project_phases').insert({
        tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Phase', wbs_code: `${index + 1}.1`,
        status: 'active', order_number: 1, order_key: 'a0',
      });
      await db('project_status_mappings').insert({
        tenant, project_status_mapping_id: mappingId, project_id: projectId, status_id: taskStatus,
        is_standard: false, display_order: 1, is_visible: true,
      });
      await db('project_tasks').insert({
        tenant, task_id: taskId, phase_id: phaseId, project_status_mapping_id: mappingId, task_name: 'Task',
        wbs_code: `${index + 1}.1.1`, order_key: 'a0',
      });
    }
  }

  /**
   * 'service' users are an Enterprise schema value the Community test schema rejects. Apply the real
   * Enterprise migration that admits them, so R7 refuses a service user that can actually be stored.
   */
  async function admitServiceUsers() {
    const { database } = (db.client as any).config.connection;
    const admin = knexFactory({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database,
        user: process.env.DB_USER_ADMIN, password: process.env.DB_PASSWORD_ADMIN,
      },
    });
    try {
      await createRequire(import.meta.url)(
        '../../../../../ee/server/migrations/20261018090000_widen_users_user_type_check_for_service.cjs',
      ).up(admin);
    } finally {
      await admin.destroy();
    }
  }

  /** A project of the portal user's own client, shared with the seat arrangement, with two task statuses. */
  const writable = {
    projectId: uuidv4(), phaseId: uuidv4(), todo: uuidv4(), doing: uuidv4(), high: uuidv4(), low: uuidv4(),
  };

  async function seedWritableProject() {
    const projectStatus = await db('statuses').where({ tenant, item_type: 'project' }).first('status_id');
    const doingStatus = uuidv4();
    await db('statuses').insert({
      tenant, status_id: doingStatus, name: 'Doing', status_type: 'project_task', item_type: 'project_task',
      is_closed: false, order_number: 2, created_by: users.admin,
    });
    const todoStatus = await db('statuses').where({ tenant, item_type: 'project_task', name: 'To Do' }).first('status_id');
    await db('projects').insert({
      tenant, project_id: writable.projectId, client_id: ids.client, project_name: `Writable ${mark}`, wbs_code: '9',
      project_number: `P-W-${mark}`, status: projectStatus.status_id, assigned_to: users.agent, is_inactive: false,
    });
    await db('project_phases').insert({
      tenant, phase_id: writable.phaseId, project_id: writable.projectId, phase_name: 'Phase', wbs_code: '9.1',
      status: 'active', order_number: 1, order_key: 'a0',
    });
    await db('project_status_mappings').insert([
      [writable.todo, todoStatus.status_id, 1], [writable.doing, doingStatus, 2],
    ].map(([mappingId, statusId, order]) => ({
      tenant, project_status_mapping_id: mappingId, project_id: writable.projectId, status_id: statusId,
      is_standard: false, display_order: order, is_visible: true,
    })));
    await db('priorities').insert([
      { tenant, priority_id: writable.high, priority_name: 'Task High', item_type: 'project_task', color: '#EF4444', order_number: 30, created_by: users.admin },
      { tenant, priority_id: writable.low, priority_name: 'Task Low', item_type: 'project_task', color: '#22C55E', order_number: 40, created_by: users.admin },
    ]);
  }

  let taskSequence = 0;
  async function seedTask(): Promise<string> {
    const taskId = uuidv4();
    taskSequence += 1;
    await db('project_tasks').insert({
      tenant, task_id: taskId, phase_id: writable.phaseId, project_status_mapping_id: writable.todo, task_name: 'Task',
      wbs_code: `9.1.${taskSequence}`, order_key: `a${uuidv4().replace(/[^1-9]/g, '')}1`, priority_id: writable.high,
      assigned_to: users.agent, updated_at: new Date('2020-01-01T00:00:00Z'),
    });
    return taskId;
  }

  async function seedSeatTechnician() {
    registerCapabilityParticipation('co-managed-seat', ({ tenantIds }) => coManagedSeatParticipants(tenantIds, db));
    process.env.CAPABILITY_CACHE_TTL_MS = '0';
    const day = 86_400_000;
    await db('co_managed_entitlements').insert({
      tenant, source: 'hosted', source_reference: `sub_${uuidv4()}`, capacity: 5,
      verified_at: new Date(Date.now() - day), valid_until: new Date(Date.now() + 365 * day),
    });
    const arrangement = await createCoManagedSeatArrangement(db, {
      sponsorTenant: tenant, clientId: ids.client, operationId: uuidv4(), seats: 4,
    });
    await setCoManagedSeatProjectShared(db, {
      sponsorTenant: tenant, arrangementId: arrangement.arrangement_id, projectId: writable.projectId, shared: true,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: tenant, arrangementId: arrangement.arrangement_id, boards: [{ boardId: ids.board, canCreate: true }],
    });
    registerBuiltinRuleResolver(coManagedSeatResolver);
    await db.transaction(async (trx) => {
      for (const who of ['seatTech', 'seatMember', 'seatPeer'] as const) {
        await retainBuiltinResolverSubject(trx, { tenant, userId: users[who] }, CO_MANAGED_SEAT_RESOLVER_ID);
        await trx('co_managed_seat_assignments').insert({
          tenant, assignment_id: uuidv4(), arrangement_id: arrangement.arrangement_id, user_id: users[who], state: 'active',
        });
      }
    });
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Activity authz ${mark}`);
    otherTenant = await createTenant(db, `Activity authz other ${mark}`);
    ref.tenant = tenant;
    await admitServiceUsers();

    for (const who of ['admin', 'noUpdate', 'restricted', 'readOnly', 'seatTech', 'seatMember', 'seatPeer', 'agent', 'agentTwo', 'noRole'] as const) {
      users[who] = await createUser(db, tenant, { first_name: who, last_name: 'Tester' });
    }
    users.inactive = await createUser(db, tenant, { first_name: 'inactive', is_inactive: true });
    users.service = await createUser(db, tenant, { first_name: 'service', user_type: 'service' as any });

    await db('clients').insert({ tenant, client_id: ids.client, client_name: `Client ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false });
    await db('contacts').insert({ tenant, contact_name_id: ids.contact, full_name: `Portal ${mark}`, client_id: ids.client, email: `portal-${mark}@example.com` });
    users.portal = await createUser(db, tenant, { first_name: 'portal', user_type: 'client', contact_id: ids.contact });

    await db('boards').insert({ tenant, board_id: ids.board, board_name: `Support ${mark}`, is_default: true, is_inactive: false });
    await db('priorities').insert([
      { tenant, priority_id: ids.high, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: users.admin },
      { tenant, priority_id: ids.low, priority_name: 'Low', item_type: 'ticket', color: '#22C55E', order_number: 20, created_by: users.admin },
    ]);
    await db('statuses').insert([
      { tenant, status_id: ids.open, board_id: ids.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: users.admin },
      { tenant, status_id: ids.waiting, board_id: ids.board, name: 'Waiting', status_type: 'ticket', is_closed: false, is_default: false, order_number: 20, created_by: users.admin },
    ]);

    await grant(['admin', 'restricted', 'readOnly', 'seatTech'], ['ticket:read', 'ticket:update', 'project:read', 'project:update']);
    await grant(['noUpdate'], ['ticket:read']);
    await grant(['portal'], ['ticket:read', 'ticket:update', 'project:read', 'project:update'], true);
    // The seat role as shipped: project_task:update, and no project:update.
    await grant(['seatMember', 'seatPeer'], [...CO_MANAGED_SEAT_ROLE_GRANTS]);

    await bundle('own-or-assigned', users.restricted, [['ticket', 'read'], ['ticket', 'update'], ['project', 'read']]);
    await bundle('update-own-only', users.readOnly, [['ticket', 'update']]);

    await seedProjects();
    await seedWritableProject();
    await seedSeatTechnician();

    // A ticket of another tenant, for the cross-tenant case.
    const foreign = { client: uuidv4(), board: uuidv4(), status: uuidv4(), priority: uuidv4(), user: '' };
    foreign.user = await createUser(db, otherTenant, { first_name: 'foreign' });
    await db('clients').insert({ tenant: otherTenant, client_id: foreign.client, client_name: `Foreign ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false });
    await db('boards').insert({ tenant: otherTenant, board_id: foreign.board, board_name: 'Foreign', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant: otherTenant, priority_id: foreign.priority, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: foreign.user });
    await db('statuses').insert({ tenant: otherTenant, status_id: foreign.status, board_id: foreign.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: foreign.user });
    await db('tickets').insert({
      tenant: otherTenant, ticket_id: ids.otherTicket, ticket_number: `F-${mark}`, title: 'Foreign', client_id: foreign.client,
      board_id: foreign.board, status_id: foreign.status, priority_id: foreign.priority, entered_by: foreign.user, assigned_to: foreign.user,
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    delete process.env.CAPABILITY_CACHE_TTL_MS;
    await db?.destroy();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    liveUpdate.mockClear();
    revalidate.mockClear();
  });

  const denied = { message: 'Permission denied: Cannot update tickets' };
  const concealed = { message: 'Ticket not found' };
  const refusedCallers = [
    { id: 'R1', label: 'an internal user without ticket:update', who: 'noUpdate' as const, error: denied },
    { id: 'R2', label: 'a client portal user with ticket:update, on their own client', who: 'portal' as const, error: denied },
    { id: 'R3', label: 'a user whose bundle excludes the ticket', who: 'restricted' as const, error: concealed },
    { id: 'R4', label: 'a user whose bundle allows read but not update', who: 'readOnly' as const, error: concealed },
  ];

  describe('reassigning a ticket', () => {
    it.each(refusedCallers)('$id: refuses $label', async ({ who, error }) => {
      const ticketId = await seedTicket();
      as(who);
      await expectRefused(ticketId, () => reassignActivity(ticketId, TICKET, users.agentTwo), error);
    });

    it('R5: lets the bundled user reassign a ticket in their scope', async () => {
      const ticketId = await seedTicket({ assigned_to: users.restricted });
      as('restricted');
      await expect(reassignActivity(ticketId, TICKET, users.agentTwo)).resolves.toBe(true);
      expect((await ticketRow(ticketId)).assigned_to).toBe(users.agentTwo);
    });

    it('R6: lets an unrestricted user reassign, stamping the row and announcing it', async () => {
      const ticketId = await seedTicket();
      const before = await ticketRow(ticketId);
      as('admin');
      await expect(reassignActivity(ticketId, TICKET, users.agentTwo)).resolves.toBe(true);
      const after = await ticketRow(ticketId);
      expect(after.assigned_to).toBe(users.agentTwo);
      expect(after.updated_by).toBe(users.admin);
      expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
      expect(liveUpdate).toHaveBeenCalledTimes(1);
      expect(liveUpdate).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: tenant, ticketId, updatedFields: ['assigned_to'],
        updatedBy: { userId: users.admin, displayName: 'admin Tester' },
      }));
      expect(revalidate).toHaveBeenCalledWith('/activities');
    });

    it.each(['inactive', 'portal', 'service'] as const)('R7: refuses the %s user as assignee', async (assignee) => {
      const ticketId = await seedTicket();
      as('admin');
      await expectRefused(ticketId, () => reassignActivity(ticketId, TICKET, users[assignee]),
        { code: 'HUMAN_WORK_ASSIGNEE_INVALID', reason: 'invalid' });
    });

    it('R8: moves an additional agent to the new assignee', async () => {
      const ticketId = await seedTicket();
      await addAgent(ticketId, users.agent, users.noRole);
      as('admin');
      await reassignActivity(ticketId, TICKET, users.agentTwo);
      expect((await ticketRow(ticketId)).assigned_to).toBe(users.agentTwo);
      expect(await agentsOf(ticketId)).toEqual([
        expect.objectContaining({ assigned_to: users.agentTwo, additional_user_id: users.noRole }),
      ]);
    });

    it('R9: drops the duplicate when the new assignee was an additional agent', async () => {
      const ticketId = await seedTicket();
      await addAgent(ticketId, users.agent, users.agentTwo);
      as('admin');
      await reassignActivity(ticketId, TICKET, users.agentTwo);
      expect((await ticketRow(ticketId)).assigned_to).toBe(users.agentTwo);
      expect(await agentsOf(ticketId)).toEqual([]);
    });

    it('R10: refuses a child of a sync_updates bundle and allows a link_only child', async () => {
      const child = async (mode: 'sync_updates' | 'link_only') => {
        const master = await seedTicket();
        await db('ticket_bundle_settings').insert({ tenant, master_ticket_id: master, mode });
        return seedTicket({ master_ticket_id: master });
      };
      const locked = await child('sync_updates');
      const linked = await child('link_only');
      as('admin');
      await expectRefused(locked, () => reassignActivity(locked, TICKET, users.agentTwo),
        { code: 'TICKET_BUNDLE_ASSIGNMENT_LOCKED' });
      await reassignActivity(linked, TICKET, users.agentTwo);
      expect((await ticketRow(linked)).assigned_to).toBe(users.agentTwo);
    });

    it('R11: reports an unknown ticket and another tenant\'s ticket as not found', async () => {
      as('admin');
      const foreign = await ticketRow(ids.otherTicket, otherTenant);
      for (const ticketId of [uuidv4(), ids.otherTicket]) {
        await expectRefused(ticketId, () => reassignActivity(ticketId, TICKET, users.agentTwo), concealed);
      }
      expect(await ticketRow(ids.otherTicket, otherTenant)).toEqual(foreign);
    });

    it('R12: refuses a seat technician assigning outside their client', async () => {
      const ticketId = await seedTicket({ assigned_to: null });
      as('seatTech');
      await expectRefused(ticketId, () => reassignActivity(ticketId, TICKET, users.agentTwo),
        { code: 'HUMAN_WORK_ASSIGNEE_INVALID', reason: 'seat_out_of_scope' });
      // The same technician may take the ticket, so the refusal is about whom they chose.
      await reassignActivity(ticketId, TICKET, users.seatTech);
      expect((await ticketRow(ticketId)).assigned_to).toBe(users.seatTech);
    });
  });

  // No Activities action unassigns; card 2a891d21 adopts this command and does.
  it('assignTicketToUser clears the assignee and its additional agents when given null', async () => {
    const ticketId = await seedTicket();
    await addAgent(ticketId, users.agent, users.noRole);
    as('admin');
    await db.transaction((trx) => assignTicketToUser(trx, { tenant, user: ref.user, ticketId, assigneeUserId: null }));
    expect((await ticketRow(ticketId)).assigned_to).toBeNull();
    expect(await agentsOf(ticketId)).toEqual([]);
  });

  const writers = [
    { name: 'updateActivityStatus', column: 'status_id', value: () => ids.waiting, run: (id: string) => updateActivityStatus(id, TICKET, 'Waiting') },
    { name: 'updateActivityStatusById', column: 'status_id', value: () => ids.waiting, run: (id: string) => updateActivityStatusById(id, TICKET, ids.waiting) },
    { name: 'updateActivityPriority', column: 'priority_id', value: () => ids.low, run: (id: string) => updateActivityPriority(id, TICKET, 'Low') },
    { name: 'updateActivityPriorityById', column: 'priority_id', value: () => ids.low, run: (id: string) => updateActivityPriorityById(id, TICKET, ids.low) },
  ];

  describe.each(writers)('the ticket writer $name', ({ column, value, run }) => {
    it.each(refusedCallers)('S1/$id: refuses $label', async ({ who, error }) => {
      const ticketId = await seedTicket();
      as(who);
      await expectRefused(ticketId, () => run(ticketId), error);
    });

    it.each([
      { id: 'R5', who: 'restricted' as const },
      { id: 'R6', who: 'admin' as const },
    ])('S2/$id: succeeds for the $who user', async ({ who }) => {
      const ticketId = await seedTicket({ assigned_to: users.restricted });
      as(who);
      await expect(run(ticketId)).resolves.toBe(true);
      const after = await ticketRow(ticketId);
      expect(after[column]).toBe(value());
      expect(after.updated_by).toBe(users[who]);
      expect(liveUpdate).toHaveBeenCalledWith(expect.objectContaining({ ticketId, updatedFields: [column] }));
    });
  });

  describe('activity types with no authorized path here', () => {
    async function seedSchedule() {
      const entryId = uuidv4();
      await db('schedule_entries').insert({
        tenant, entry_id: entryId, title: 'Visit', status: 'scheduled', work_item_type: 'ad_hoc',
        scheduled_start: new Date(), scheduled_end: new Date(Date.now() + 3_600_000),
      });
      return { table: 'schedule_entries', key: 'entry_id', id: entryId };
    }
    async function seedTimeEntry(userId: string) {
      const entryId = uuidv4();
      await db('time_entries').insert({
        tenant, entry_id: entryId, user_id: userId, start_time: new Date(), end_time: new Date(Date.now() + 3_600_000),
        work_date: '2026-12-01', work_timezone: 'UTC', approval_status: 'DRAFT',
      });
      return { table: 'time_entries', key: 'entry_id', id: entryId };
    }
    async function seedWorkflowTask() {
      const taskId = uuidv4();
      const definition = await db('system_workflow_task_definitions').first('task_type');
      await db('workflow_tasks').insert({
        tenant, task_id: taskId, execution_id: uuidv4(), task_definition_type: 'system',
        system_task_definition_task_type: definition.task_type, title: 'Approve', status: 'pending', priority: 'low',
      });
      return { table: 'workflow_tasks', key: 'task_id', id: taskId };
    }

    type Seeded = Awaited<ReturnType<typeof seedSchedule>>;
    const stored = (row: Seeded) => db(row.table).where({ tenant, [row.key]: row.id }).first();

    async function expectUnsupported(row: Seeded, type: ActivityType, run: () => Promise<unknown>) {
      const before = await stored(row);
      await expect(run()).rejects.toThrow(new RegExp(`not supported for activity type: ${type}`));
      expect(await stored(row)).toEqual(before);
      expect(liveUpdate).not.toHaveBeenCalled();
      expect(revalidate).not.toHaveBeenCalled();
    }

    const cases: Array<[ActivityType, string, (id: string) => Promise<unknown>]> = [
      [ActivityType.SCHEDULE, 'updateActivityStatus', (id) => updateActivityStatus(id, ActivityType.SCHEDULE, 'completed')],
      [ActivityType.SCHEDULE, 'updateActivityStatusById', (id) => updateActivityStatusById(id, ActivityType.SCHEDULE, 'completed')],
      [ActivityType.SCHEDULE, 'reassignActivity', (id) => reassignActivity(id, ActivityType.SCHEDULE, users.agentTwo)],
      [ActivityType.WORKFLOW_TASK, 'updateActivityStatus', (id) => updateActivityStatus(id, ActivityType.WORKFLOW_TASK, 'completed')],
      [ActivityType.WORKFLOW_TASK, 'updateActivityStatusById', (id) => updateActivityStatusById(id, ActivityType.WORKFLOW_TASK, 'completed')],
      [ActivityType.WORKFLOW_TASK, 'updateActivityPriority', (id) => updateActivityPriority(id, ActivityType.WORKFLOW_TASK, 'high')],
      [ActivityType.WORKFLOW_TASK, 'reassignActivity', (id) => reassignActivity(id, ActivityType.WORKFLOW_TASK, users.agentTwo)],
      [ActivityType.TIME_ENTRY, 'updateActivityStatus', (id) => updateActivityStatus(id, ActivityType.TIME_ENTRY, 'SUBMITTED')],
    ];

    it.each(cases)('S4: %s through %s is refused for an administrator', async (type, _name, run) => {
      const row = type === ActivityType.SCHEDULE ? await seedSchedule()
        : type === ActivityType.TIME_ENTRY ? await seedTimeEntry(users.agent)
          : await seedWorkflowTask();
      as('admin');
      await expectUnsupported(row, type, () => run(row.id));
    });

    it('S5: a user cannot approve their own time entry', async () => {
      const row = await seedTimeEntry(users.admin);
      as('admin');
      await expectUnsupported(row, ActivityType.TIME_ENTRY, () => updateActivityStatus(row.id, ActivityType.TIME_ENTRY, 'APPROVED'));
      expect((await stored(row)).approval_status).toBe('DRAFT');
    });
  });

  describe('project task writes', () => {
    const taskRow = (taskId: string) => db('project_tasks').where({ tenant, task_id: taskId }).first();
    const taskDenied = { message: 'Permission denied: Cannot update project' };

    const statusByName = { name: 'updateActivityStatus', run: (id: string) => updateActivityStatus(id, TASK, 'Doing'), stored: () => ({ project_status_mapping_id: writable.doing }) };
    const statusById = { name: 'updateActivityStatusById', run: (id: string) => updateActivityStatusById(id, TASK, writable.doing), stored: () => ({ project_status_mapping_id: writable.doing }) };
    const priorityByName = { name: 'updateActivityPriority', run: (id: string) => updateActivityPriority(id, TASK, 'Task Low'), stored: () => ({ priority_id: writable.low }) };
    const priorityById = { name: 'updateActivityPriorityById', run: (id: string) => updateActivityPriorityById(id, TASK, writable.low), stored: () => ({ priority_id: writable.low }) };
    const reassign = (to: Who) => ({ name: 'reassignActivity', run: (id: string) => reassignActivity(id, TASK, users[to]), stored: () => ({ assigned_to: users[to] }) });
    const taskWriters = [statusByName, statusById, priorityByName, priorityById, reassign('agentTwo')];

    async function expectTaskRefused(taskId: string, run: () => Promise<unknown>) {
      const before = await taskRow(taskId);
      taskEvent.mockClear();
      await expect(run()).rejects.toMatchObject(taskDenied);
      expect(await taskRow(taskId)).toEqual(before);
      expect(taskEvent).not.toHaveBeenCalled();
      expect(revalidate).not.toHaveBeenCalled();
    }

    async function expectStored(taskId: string, who: Who, writer: { run: (id: string) => Promise<unknown>; stored: () => Record<string, unknown> }) {
      taskEvent.mockClear();
      as(who);
      await expect(writer.run(taskId)).resolves.toBe(true);
      expect(await taskRow(taskId)).toMatchObject(writer.stored());
      expect(taskEvent).toHaveBeenCalled();
    }

    it.each(taskWriters)('T1: refuses a client portal user on their own client\'s project through $name', async ({ run }) => {
      const taskId = await seedTask();
      as('portal');
      await expectTaskRefused(taskId, () => run(taskId));
    });

    it.each([
      { name: 'updateActivityStatus', run: (id: string) => updateActivityStatus(id, TASK, 'No such status') },
      { name: 'updateActivityPriority', run: (id: string) => updateActivityPriority(id, TASK, 'No such priority') },
    ])('T2: refuses the portal user before $name looks the name up', async ({ run }) => {
      const taskId = await seedTask();
      as('portal');
      await expectTaskRefused(taskId, () => run(taskId));
    });

    it.each(taskWriters)('T3: stores the change an MSP user with project:update makes through $name', async (writer) => {
      await expectStored(await seedTask(), 'admin', writer);
    });

    it.each([statusByName, statusById, reassign('seatPeer')])(
      'T4: lets a seat technician without project:update use $name on a shared project',
      async (writer) => {
        expect(CO_MANAGED_SEAT_ROLE_GRANTS).not.toContain('project:update');
        await expectStored(await seedTask(), 'seatMember', writer);
      },
    );

    it.each([priorityByName, priorityById])('T5: still refuses that seat technician through $name', async ({ run }) => {
      const taskId = await seedTask();
      as('seatMember');
      await expectTaskRefused(taskId, () => run(taskId));
    });
  });

  describe('S6: status options', () => {
    const names = async (id: string, type: ActivityType) =>
      ((await getActivityStatusOptions(id, type)) as Array<{ name: string }>).map((option) => option.name);

    it('offers ticket statuses only to a caller who may read the ticket', async () => {
      const excluded = await seedTicket();
      const allowed = await seedTicket({ assigned_to: users.restricted });
      as('restricted');
      expect(await names(excluded, TICKET)).toEqual([]);
      expect(await names(allowed, TICKET)).toEqual(['Open', 'Waiting']);
      as('noRole');
      expect(await names(allowed, TICKET)).toEqual([]);
      as('admin');
      expect(await names(uuidv4(), TICKET)).toEqual([]);
      expect(await names(ids.otherTicket, TICKET)).toEqual([]);
    });

    it('offers task statuses only to a caller who may read the project', async () => {
      as('restricted');
      expect(await names(ids.excludedTask, TASK)).toEqual([]);
      expect(await names(ids.task, TASK)).toEqual(['To Do']);
      as('noRole');
      expect(await names(ids.task, TASK)).toEqual([]);
      as('admin');
      expect(await names(uuidv4(), TASK)).toEqual([]);
    });

    it('lets an unexpected failure propagate instead of answering with no options', async () => {
      as('admin');
      await expect(getActivityStatusOptions('not-a-uuid', TICKET)).rejects.toThrow(/uuid/);
      await expect(getActivityStatusOptions('not-a-uuid', TASK)).rejects.toThrow(/uuid/);
    });
  });
});
