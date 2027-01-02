// @vitest-environment node
/**
 * DB integration tests for time-entry write admission, destination checks, staffing gate,
 * caller-controlled approval_status invariant, and immutable-sheet delete guard:
 *  - T005 (F006, F011, F015, F019): REST create against out-of-scope ticket, project task, and interaction
 *    (client portfolio, closed bundle, API-key assignment, policy-hidden ticket) fails cleanly with no row,
 *    no staffing change, no time sheet, and no workflow event; in-scope create succeeds.
 *  - T006 (F002, F015): REST update and UI saveTimeEntry reassigning work_item_id/work_item_type to an
 *    out-of-scope destination fail leaving row unchanged; in-scope move & unchanged legacy edits succeed.
 *  - T007 (F011, F015): persistTimeEntry with read-only ticket/project authority records entry without
 *    altering ticket_resources/tickets.assigned_to or task_resources/project_tasks.assigned_to;
 *    with update authority staffing runs; stopwatch logSession passes explicit actor and enforces the same.
 *  - T008 (F010): saveTimeEntry rejects any caller approval_status (create stores nothing, edit preserves the
 *    stored status) while the same saves without lifecycle input succeed for ticket and project-task work
 *    items, directly and through the production save adapter. writeCoManagedTimeEntry ignores a stray
 *    approval_status. The entry stays ineligible for Quick Invoice until dedicated approval transitions it.
 *  - T010 (F012, F020): deleteTimeEntryCore (UI action, REST delete, REST bulk delete) locks parent sheet
 *    and rejects SUBMITTED/APPROVED sheets and invoiced entries (including Finance role deleting a SUBMITTED
 *    entry on an APPROVED sheet), while permitting DRAFT/CHANGES_REQUESTED.
 *
 * The "ticket auto-assignment" block covers PSA alga-2026-0003793: logging time may staff a ticket only with
 * update authority on a locked, current row and outside a bundle lock, on both the persistTimeEntry and the
 * workflow path. A fault while deciding fails the save.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';

const ref = vi.hoisted(() => ({
  knex: null as Knex | null,
  tenant: '',
  currentUser: null as any,
  grantsByUser: new Map<string, Set<string>>(),
  publishedWorkflowEvents: [] as any[],
  /** When set, the ticket record policy throws this for `update`, standing in for a failed policy load. */
  ticketUpdatePolicyFault: null as Error | null,
  /** When true, `ticket:update` is decided by the real RBAC check, on roles stored in the database. */
  realTicketUpdatePermission: false,
}));

vi.mock('@alga-psa/authorization/ticketRecordAuthorization', async (importOriginal) => {
  const real = await importOriginal<typeof import('@alga-psa/authorization/ticketRecordAuthorization')>();
  const faulting = <T extends (input: any) => Promise<any>>(authorize: T) =>
    (async (input: any) => {
      if (ref.ticketUpdatePolicyFault && input.action === 'update') throw ref.ticketUpdatePolicyFault;
      return authorize(input);
    }) as T;
  return {
    ...real,
    authorizeTicketRecordAccess: faulting(real.authorizeTicketRecordAccess),
    authorizeTicketRecordAccessConcealed: faulting(real.authorizeTicketRecordAccessConcealed),
    authorizeTicketRecordMutation: faulting(real.authorizeTicketRecordMutation),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));

const checkPerm = (user: any, resource: string, action: string) => {
  const userId = user?.user_id ?? user?.userId;
  const set = ref.grantsByUser.get(userId);
  return set ? set.has('*') || set.has(`${resource}:${action}`) : false;
};

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const real = await importOriginal<any>();
  const { runWithTenant: inTenant } = await import('@alga-psa/db');
  return {
    ...real,
    withAuth: (action: any) => (...args: any[]) => inTenant(ref.tenant, () => action(ref.currentUser, { tenant: ref.tenant }, ...args)),
    hasPermission: vi.fn(async (user: any, resource: string, action: string) => checkPerm(user, resource, action)),
    getApiKeyUserOverride: () => null,
    getSession: async () => null,
  };
});
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => checkPerm(user, resource, action)),
}));
vi.mock('server/src/lib/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => checkPerm(user, resource, action)),
}));
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => {
  const real = await importOriginal<typeof import('@alga-psa/authorization/rbac')>();
  return {
    hasPermission: vi.fn(async (user: any, resource: string, action: string, trx?: any) =>
      ref.realTicketUpdatePermission && resource === 'ticket' && action === 'update'
        ? real.hasPermission(user, resource, action, trx)
        : checkPerm(user, resource, action)),
  };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async (evt: any) => { ref.publishedWorkflowEvents.push(evt); }),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async (evt: any) => { ref.publishedWorkflowEvents.push(evt); }),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { TimeEntryService } from '@/lib/api/services/TimeEntryService';
import { ForbiddenError, ConflictError, NotFoundError } from '@/lib/api/middleware/apiMiddleware';
import {
  saveTimeEntry,
  deleteTimeEntry,
  updateTimeEntryApprovalStatus,
} from '../../../../../packages/scheduling/src/actions/timeEntryCrudActions';
import { persistTimeEntry } from '../../../../../packages/scheduling/src/lib/timeEntryWriteCore';
import { createTimeEntrySaveHandler } from '../../../../../packages/scheduling/src/lib/timeEntrySaveAdapter';
import { startSession, logSession } from '../../../../../packages/scheduling/src/lib/stopwatch/stopwatchCore';
import { getTicketBillableItems } from '../../../../../packages/billing/src/actions/ticketInvoiceActions';
import { writeCoManagedTimeEntry } from '@/lib/co-managed/timeEntryWrite';
import { createWorkflowTimeEntry } from '../../../../../shared/workflow/runtime/actions/businessOperations/timeDomain';
import { grantPermissions } from '../../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const HOOK_TIMEOUT = 120_000;

const isActionError = (value: unknown): boolean =>
  Boolean(value && typeof value === 'object' && ('permissionError' in value || 'actionError' in value));

describe('Time-entry write admission, staffing gate, approval_status invariant, and immutable-sheet delete (real Postgres)', () => {
  let db: Knex;
  let tenant: string;
  const mark = uuidv4().slice(0, 8);

  const ids = {
    admin: '',
    portfolioTech: '',
    closedNoCreateUser: '',
    keyOwner: '',
    boardRestrictedTech: '',
    readOnlyTicketTech: '',
    financeUser: '',
    restrictedApiKeyId: uuidv4(),
    clientA: uuidv4(),
    clientB: uuidv4(),
    boardA: uuidv4(),
    boardB: uuidv4(),
    status: uuidv4(),
    priority: uuidv4(),
    projectStatus: uuidv4(),
    ticketA: uuidv4(),
    ticketAHiddenBoard: uuidv4(),
    ticketB: uuidv4(),
    projectA: uuidv4(),
    phaseA: uuidv4(),
    taskA: uuidv4(),
    projectB: uuidv4(),
    phaseB: uuidv4(),
    taskB: uuidv4(),
    interactionA: uuidv4(),
    interactionB: uuidv4(),
    serviceType: uuidv4(),
    service: uuidv4(),
    period: uuidv4(),
  };

  const userObj = (userId: string) => ({
    user_id: userId,
    tenant,
    user_type: 'internal' as const,
    first_name: 'Test',
    last_name: 'User',
  });

  const ctxFor = (userId: string, opts: { apiKeyId?: string } = {}) => ({
    tenant,
    userId,
    ...(opts.apiKeyId ? { apiKeyId: opts.apiKeyId } : {}),
    user: userObj(userId),
  });

  const makeService = () => {
    const svc = new TimeEntryService();
    vi.spyOn(svc as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    return svc;
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;

    tenant = await createTenant(db, `TE Write Lifecycle ${mark}`);
    ref.tenant = tenant;

    ids.admin = await createUser(db, tenant, { user_type: 'internal', first_name: 'Ada', last_name: 'Admin' });
    ids.portfolioTech = await createUser(db, tenant, { user_type: 'internal', first_name: 'Pat', last_name: 'Portfolio' });
    ids.closedNoCreateUser = await createUser(db, tenant, { user_type: 'internal', first_name: 'Carl', last_name: 'Closed' });
    ids.keyOwner = await createUser(db, tenant, { user_type: 'internal', first_name: 'Kira', last_name: 'Owner' });
    ids.boardRestrictedTech = await createUser(db, tenant, { user_type: 'internal', first_name: 'Ben', last_name: 'Board' });
    ids.readOnlyTicketTech = await createUser(db, tenant, { user_type: 'internal', first_name: 'Rae', last_name: 'ReadOnly' });
    ids.financeUser = await createUser(db, tenant, { user_type: 'internal', first_name: 'Finn', last_name: 'Finance' });

    ref.grantsByUser.set(ids.admin, new Set(['*']));
    ref.grantsByUser.set(
      ids.portfolioTech,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:update', 'time_entry:delete', 'ticket:read', 'ticket:update', 'project:read', 'project:update', 'interaction:read']),
    );
    ref.grantsByUser.set(
      ids.closedNoCreateUser,
      new Set(['time_entry:read', 'time_entry:create', 'ticket:read', 'ticket:update']),
    );
    ref.grantsByUser.set(
      ids.keyOwner,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:update', 'time_entry:delete', 'ticket:read', 'ticket:update', 'project:read', 'project:update']),
    );
    ref.grantsByUser.set(
      ids.boardRestrictedTech,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:update', 'ticket:read', 'ticket:update']),
    );
    // Rae has ticket:read and project:read, NOT ticket:update or project:update!
    ref.grantsByUser.set(
      ids.readOnlyTicketTech,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:update', 'ticket:read', 'project:read']),
    );
    // Finance has time_entry:delete + time_entry:create + time_entry:read + time_sheet:read_all + ticket:read
    ref.grantsByUser.set(
      ids.financeUser,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:delete', 'time_sheet:read', 'time_sheet:read_all', 'ticket:read']),
    );

    // Seed clients, boards, statuses, priorities, tickets, projects/tasks, interactions, service, period
    await db('clients').insert([
      { tenant, client_id: ids.clientA, client_name: `Client A ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: ids.clientB, client_name: `Client B ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
    ]);
    await db('boards').insert([
      { tenant, board_id: ids.boardA, board_name: `Board A ${mark}`, is_default: true, is_inactive: false },
      { tenant, board_id: ids.boardB, board_name: `Board B ${mark}`, is_default: false, is_inactive: false },
    ]);
    await db('priorities').insert({ tenant, priority_id: ids.priority, priority_name: 'Normal', item_type: 'ticket', color: '#3B82F6', order_number: 1, created_by: ids.admin });
    await db('statuses').insert([
      { tenant, status_id: ids.status, board_id: ids.boardA, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 1, created_by: ids.admin },
      { tenant, status_id: ids.projectStatus, name: 'Active', status_type: 'project', is_closed: false, is_default: true, order_number: 1, created_by: ids.admin },
    ]);
    await db('tickets').insert([
      { tenant, ticket_id: ids.ticketA, ticket_number: `TA-${mark}`, title: `Ticket A ${mark}`, client_id: ids.clientA, board_id: ids.boardA, status_id: ids.status, priority_id: ids.priority, entered_by: ids.admin },
      { tenant, ticket_id: ids.ticketAHiddenBoard, ticket_number: `TAH-${mark}`, title: `Ticket A Board B ${mark}`, client_id: ids.clientA, board_id: ids.boardB, status_id: ids.status, priority_id: ids.priority, entered_by: ids.admin },
      { tenant, ticket_id: ids.ticketB, ticket_number: `TB-${mark}`, title: `Ticket B ${mark}`, client_id: ids.clientB, board_id: ids.boardA, status_id: ids.status, priority_id: ids.priority, entered_by: ids.admin },
    ]);
    await db('projects').insert([
      { tenant, project_id: ids.projectA, project_name: `Project A ${mark}`, client_id: ids.clientA, status: ids.projectStatus, wbs_code: '11', project_number: `PA-${mark}`, is_inactive: false },
      { tenant, project_id: ids.projectB, project_name: `Project B ${mark}`, client_id: ids.clientB, status: ids.projectStatus, wbs_code: '12', project_number: `PB-${mark}`, is_inactive: false },
    ]);
    await db('project_phases').insert([
      { tenant, phase_id: ids.phaseA, project_id: ids.projectA, phase_name: 'Phase A', status: 'active', order_number: 1, wbs_code: '11.1' },
      { tenant, phase_id: ids.phaseB, project_id: ids.projectB, phase_name: 'Phase B', status: 'active', order_number: 1, wbs_code: '12.1' },
    ]);
    await db('project_tasks').insert([
      { tenant, task_id: ids.taskA, phase_id: ids.phaseA, task_name: 'Task A', wbs_code: '11.1.1' },
      { tenant, task_id: ids.taskB, phase_id: ids.phaseB, task_name: 'Task B', wbs_code: '12.1.1' },
    ]);

    const interactionType = await db('system_interaction_types').first('type_id');
    await db('interactions').insert([
      { tenant, interaction_id: ids.interactionA, type_id: interactionType.type_id, client_id: ids.clientA, user_id: ids.admin, title: `Int A ${mark}`, notes: 'a', interaction_date: new Date('2026-01-06T10:00:00Z') },
      { tenant, interaction_id: ids.interactionB, type_id: interactionType.type_id, client_id: ids.clientB, user_id: ids.admin, title: `Int B ${mark}`, notes: 'b', interaction_date: new Date('2026-01-06T10:00:00Z') },
    ]);

    await db('service_types').insert({ id: ids.serviceType, tenant, name: `Hourly ${mark}`, is_active: true, order_number: 1 });
    await db('service_catalog').insert({
      service_id: ids.service,
      tenant,
      service_name: `Consulting ${mark}`,
      custom_service_type_id: ids.serviceType,
      billing_method: 'hourly',
      default_rate: 15000,
      unit_of_measure: 'hour',
    });

    await db('time_periods').insert({ tenant, period_id: ids.period, start_date: '2026-01-05', end_date: '2026-01-12' });

    // API key owned by keyOwner
    await db('api_keys').insert({
      api_key_id: ids.restrictedApiKeyId,
      api_key: `ak_write_${mark}_${uuidv4()}`,
      user_id: ids.keyOwner,
      tenant,
      description: 'Client A Only Write Key',
      active: true,
    });

    // Portfolio for portfolioTech: Client A only
    await setUserClientPortfolio(db, {
      tenant,
      userId: ids.portfolioTech,
      clientIds: [ids.clientA],
      actorUserId: ids.admin,
    });

    // Bundle 1: client_portfolio on time_entry, ticket, project, interaction for portfolioTech
    const portfolioBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Client Portfolio ${mark}`,
      bundleKey: `portfolio-${mark}`,
      actorUserId: ids.admin,
    });
    for (const resourceType of ['time_entry', 'ticket', 'project', 'interaction']) {
      for (const action of ['read', 'create', 'update']) {
        await upsertBundleRule(db, {
          tenant,
          bundleId: portfolioBundle.bundleId,
          revisionId: portfolioBundle.revisionId,
          resourceType,
          action,
          templateKey: 'client_portfolio',
          actorUserId: ids.admin,
        });
      }
    }
    await publishBundleRevision(db, {
      tenant,
      bundleId: portfolioBundle.bundleId,
      revisionId: portfolioBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: portfolioBundle.bundleId,
      targetType: 'user',
      targetId: ids.portfolioTech,
      actorUserId: ids.admin,
    });

    // Bundle 2: closed bundle that does NOT name time_entry:create (only ticket:read)
    const closedBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Closed No Create ${mark}`,
      bundleKey: `closed-no-create-${mark}`,
      actorUserId: ids.admin,
    });
    await db('authorization_bundle_revisions')
      .where({ tenant, revision_id: closedBundle.revisionId })
      .update({ baseline: 'closed' });
    await upsertBundleRule(db, {
      tenant,
      bundleId: closedBundle.bundleId,
      revisionId: closedBundle.revisionId,
      resourceType: 'ticket',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [ids.clientA] },
      actorUserId: ids.admin,
    });
    await publishBundleRevision(db, {
      tenant,
      bundleId: closedBundle.bundleId,
      revisionId: closedBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: closedBundle.bundleId,
      targetType: 'user',
      targetId: ids.closedNoCreateUser,
      actorUserId: ids.admin,
    });

    // Bundle 3: API-key-targeted selected_clients = [clientA] on keyOwner's restricted key
    const keyBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Key Client A Write ${mark}`,
      bundleKey: `key-client-a-write-${mark}`,
      actorUserId: ids.admin,
    });
    for (const resourceType of ['time_entry', 'ticket', 'project', 'interaction']) {
      for (const action of ['read', 'create', 'update']) {
        await upsertBundleRule(db, {
          tenant,
          bundleId: keyBundle.bundleId,
          revisionId: keyBundle.revisionId,
          resourceType,
          action,
          templateKey: 'selected_clients',
          config: { selectedClientIds: [ids.clientA] },
          actorUserId: ids.admin,
        });
      }
    }
    await publishBundleRevision(db, {
      tenant,
      bundleId: keyBundle.bundleId,
      revisionId: keyBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: keyBundle.bundleId,
      targetType: 'api_key',
      targetId: ids.restrictedApiKeyId,
      actorUserId: ids.admin,
    });

    // Bundle 4: board-restricted ticket:read (Board A only) for boardRestrictedTech
    // Note: time_entry has NO restriction on this bundle — only ticket:read hides Board B!
    const boardBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Board A Tickets ${mark}`,
      bundleKey: `board-a-tickets-${mark}`,
      actorUserId: ids.admin,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: boardBundle.bundleId,
      revisionId: boardBundle.revisionId,
      resourceType: 'ticket',
      action: 'read',
      templateKey: 'selected_boards',
      config: { selectedBoardIds: [ids.boardA] },
      actorUserId: ids.admin,
    });
    await publishBundleRevision(db, {
      tenant,
      bundleId: boardBundle.bundleId,
      revisionId: boardBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: boardBundle.bundleId,
      targetType: 'user',
      targetId: ids.boardRestrictedTech,
      actorUserId: ids.admin,
    });
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    ref.publishedWorkflowEvents.length = 0;
    await db('time_entries').where({ tenant }).delete();
    await db('time_sheets').where({ tenant }).delete();
    await db('ticket_resources').where({ tenant }).delete();
    await db('task_resources').where({ tenant }).delete();
    await db('tickets').where({ tenant }).update({ assigned_to: null });
    await db('project_tasks').where({ tenant }).update({ assigned_to: null });
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('T005: REST create against out-of-scope ticket, project task, interaction, closed bundle, API-key bundle, and policy-hidden ticket is denied with zero side effects; in-scope succeeds', async () => {
    const svc = makeService();

    // 1) client_portfolio user denied on Client B ticket, project task, and interaction
    for (const [work_item_type, work_item_id] of [
      ['ticket', ids.ticketB],
      ['project_task', ids.taskB],
      ['interaction', ids.interactionB],
    ] as const) {
      await expect(
        svc.create(
          {
            work_item_type,
            work_item_id,
            service_id: ids.service,
            start_time: '2026-01-06T09:00:00Z',
            end_time: '2026-01-06T10:00:00Z',
            notes: 'out-of-scope',
          } as any,
          ctxFor(ids.portfolioTech),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect(await db('time_entries').where({ tenant, user_id: ids.portfolioTech })).toHaveLength(0);
    expect(await db('time_sheets').where({ tenant, user_id: ids.portfolioTech })).toHaveLength(0);
    expect((await db('tickets').where({ tenant, ticket_id: ids.ticketB }).first()).assigned_to).toBeNull();
    expect(await db('ticket_resources').where({ tenant, ticket_id: ids.ticketB })).toHaveLength(0);
    expect((await db('project_tasks').where({ tenant, task_id: ids.taskB }).first()).assigned_to).toBeNull();
    expect(ref.publishedWorkflowEvents).toHaveLength(0);

    // 2) Closed bundle without time_entry:create denied even on Client A ticket
    await expect(
      svc.create(
        {
          work_item_type: 'ticket',
          work_item_id: ids.ticketA,
          service_id: ids.service,
          start_time: '2026-01-06T09:00:00Z',
          end_time: '2026-01-06T10:00:00Z',
        } as any,
        ctxFor(ids.closedNoCreateUser),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(await db('time_entries').where({ tenant, user_id: ids.closedNoCreateUser })).toHaveLength(0);

    // 3) API-key-targeted assignment narrows create even though keyOwner has no user bundle
    await expect(
      svc.create(
        {
          work_item_type: 'ticket',
          work_item_id: ids.ticketB,
          service_id: ids.service,
          start_time: '2026-01-06T09:00:00Z',
          end_time: '2026-01-06T10:00:00Z',
        } as any,
        ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(await db('time_entries').where({ tenant, user_id: ids.keyOwner })).toHaveLength(0);

    // 4) Policy-hidden ticket (Board B hidden by ticket:read selected_boards) denied even though time_entry itself is unnarrowed
    await expect(
      svc.create(
        {
          work_item_type: 'ticket',
          work_item_id: ids.ticketAHiddenBoard,
          service_id: ids.service,
          start_time: '2026-01-06T09:00:00Z',
          end_time: '2026-01-06T10:00:00Z',
        } as any,
        ctxFor(ids.boardRestrictedTech),
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await db('tickets').where({ tenant, ticket_id: ids.ticketAHiddenBoard }).first()).assigned_to).toBeNull();
    expect(await db('time_entries').where({ tenant, user_id: ids.boardRestrictedTech })).toHaveLength(0);
    expect(ref.publishedWorkflowEvents).toHaveLength(0);

    // 5) In-scope creates (ticket, project_task, interaction) succeed
    const createdTicket = await svc.create(
      {
        work_item_type: 'ticket',
        work_item_id: ids.ticketA,
        service_id: ids.service,
        start_time: '2026-01-06T09:00:00Z',
        end_time: '2026-01-06T09:30:00Z',
        notes: 'in-scope ticket',
      } as any,
      ctxFor(ids.portfolioTech),
    );
    expect(createdTicket?.entry_id).toBeTruthy();

    const createdTask = await svc.create(
      {
        work_item_type: 'project_task',
        work_item_id: ids.taskA,
        service_id: ids.service,
        start_time: '2026-01-06T10:00:00Z',
        end_time: '2026-01-06T10:30:00Z',
        notes: 'in-scope task',
      } as any,
      ctxFor(ids.portfolioTech),
    );
    expect(createdTask?.entry_id).toBeTruthy();

    const createdInt = await svc.create(
      {
        work_item_type: 'interaction',
        work_item_id: ids.interactionA,
        service_id: ids.service,
        start_time: '2026-01-06T11:00:00Z',
        end_time: '2026-01-06T11:30:00Z',
        notes: 'in-scope interaction',
      } as any,
      ctxFor(ids.portfolioTech),
    );
    expect(createdInt?.entry_id).toBeTruthy();
  });

  it('T006: REST update and UI saveTimeEntry reject reassigning to an out-of-scope destination while allowing in-scope moves and unchanged legacy associations', async () => {
    const svc = makeService();

    // Create an in-scope entry on ticketA via restricted API key
    const created = await svc.create(
      {
        work_item_type: 'ticket',
        work_item_id: ids.ticketA,
        service_id: ids.service,
        start_time: '2026-01-07T09:00:00Z',
        end_time: '2026-01-07T10:00:00Z',
        notes: 'original',
      } as any,
      ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId }),
    );

    // REST update trying to move entry to Client B ticket -> ForbiddenError, row untouched
    await expect(
      svc.update(
        created.entry_id,
        { work_item_type: 'ticket', work_item_id: ids.ticketB, notes: 'moved' } as any,
        ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const afterRestDeny = await db('time_entries').where({ tenant, entry_id: created.entry_id }).first();
    expect(afterRestDeny.work_item_id).toBe(ids.ticketA);
    expect(afterRestDeny.notes).toBe('original');

    // REST update moving to in-scope taskA -> succeeds
    const movedInScope = await svc.update(
      created.entry_id,
      { work_item_type: 'project_task', work_item_id: ids.taskA, notes: 'moved-in-scope' } as any,
      ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId }),
    );
    expect(movedInScope.work_item_id).toBe(ids.taskA);

    // UI saveTimeEntry trying to move portfolioTech's entry to Client B ticket -> denied
    const uiEntry = await svc.create(
      {
        work_item_type: 'ticket',
        work_item_id: ids.ticketA,
        service_id: ids.service,
        start_time: '2026-01-06T09:00:00Z',
        end_time: '2026-01-06T09:30:00Z',
        notes: 'ui-initial',
      } as any,
      ctxFor(ids.portfolioTech),
    );
    const sheetId = uiEntry.time_sheet_id;
    ref.currentUser = userObj(ids.portfolioTech);
    const uiDenied = await saveTimeEntry({
      entry_id: uiEntry.entry_id,
      work_item_type: 'ticket',
      work_item_id: ids.ticketB,
      service_id: ids.service,
      user_id: ids.portfolioTech,
      time_sheet_id: sheetId,
      start_time: '2026-01-06T09:00:00Z',
      end_time: '2026-01-06T09:30:00Z',
      billable_duration: 30,
      notes: 'ui-hijack',
      approval_status: 'DRAFT',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as any);
    expect(isActionError(uiDenied)).toBe(true);
    expect((await db('time_entries').where({ tenant, entry_id: uiEntry.entry_id }).first()).work_item_id).toBe(ids.ticketA);

    // Legacy association (boardRestrictedTech has an existing entry on Board B ticket, which is now hidden from ticket:read)
    // Editing notes WITHOUT changing work_item_id/work_item_type MUST still succeed!
    const legacySheetId = uuidv4();
    const legacyEntryId = uuidv4();
    await db('time_sheets').insert({ tenant, id: legacySheetId, user_id: ids.boardRestrictedTech, period_id: ids.period, approval_status: 'DRAFT' });
    await db('time_entries').insert({
      tenant,
      entry_id: legacyEntryId,
      user_id: ids.boardRestrictedTech,
      time_sheet_id: legacySheetId,
      work_item_type: 'ticket',
      work_item_id: ids.ticketAHiddenBoard,
      service_id: ids.service,
      start_time: new Date('2026-01-07T11:00:00Z'),
      end_time: new Date('2026-01-07T11:30:00Z'),
      work_date: '2026-01-07',
      work_timezone: 'UTC',
      billable_duration: 30,
      notes: 'legacy-before',
      approval_status: 'DRAFT',
      created_at: new Date(),
      updated_at: new Date(),
    });
    const legacyEdited = await svc.update(legacyEntryId, { notes: 'legacy-after' } as any, ctxFor(ids.boardRestrictedTech));
    expect(legacyEdited?.notes).toBe('legacy-after');
    expect(legacyEdited?.work_item_id).toBe(ids.ticketAHiddenBoard);
  });

  it('T007: persistTimeEntry skips ticket/task staffing for read-only callers, runs staffing with update authority, and stopwatch logSession enforces explicit actor', async () => {
    // Fresh unassigned ticket & task for staffing verification
    const freshTicketId = uuidv4();
    const freshTaskId = uuidv4();
    await db('tickets').insert({
      tenant,
      ticket_id: freshTicketId,
      ticket_number: `ST-${mark}`,
      title: 'Staffing Ticket',
      client_id: ids.clientA,
      board_id: ids.boardA,
      status_id: ids.status,
      priority_id: ids.priority,
      entered_by: ids.admin,
      assigned_to: null,
    });
    await db('project_tasks').insert({
      tenant,
      task_id: freshTaskId,
      phase_id: ids.phaseA,
      task_name: 'Staffing Task',
      wbs_code: '11.1.9',
      assigned_to: null,
    });

    const readOnlySheetId = uuidv4();
    await db('time_sheets').insert({ tenant, id: readOnlySheetId, user_id: ids.readOnlyTicketTech, period_id: ids.period, approval_status: 'DRAFT' });

    // 1) Read-only ticket caller records entry WITHOUT setting tickets.assigned_to or ticket_resources
    const persistedTicket = await db.transaction((trx) =>
      persistTimeEntry(trx, {
        tenant,
        actor: userObj(ids.readOnlyTicketTech),
        entry: {
          entry_id: null,
          work_item_type: 'ticket',
          work_item_id: freshTicketId,
          service_id: ids.service,
          user_id: ids.readOnlyTicketTech,
          time_sheet_id: readOnlySheetId,
          start_time: '2026-01-08T09:00:00Z',
          end_time: '2026-01-08T09:30:00Z',
          billable_duration: 30,
          notes: 'read-only ticket time',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as any,
      }),
    );
    expect(persistedTicket.entry.entry_id).toBeTruthy();
    expect((await db('tickets').where({ tenant, ticket_id: freshTicketId }).first()).assigned_to).toBeNull();
    expect(await db('ticket_resources').where({ tenant, ticket_id: freshTicketId })).toHaveLength(0);

    // 2) Read-only project caller records task entry WITHOUT setting project_tasks.assigned_to or task_resources
    const persistedTask = await db.transaction((trx) =>
      persistTimeEntry(trx, {
        tenant,
        actor: userObj(ids.readOnlyTicketTech),
        entry: {
          entry_id: null,
          work_item_type: 'project_task',
          work_item_id: freshTaskId,
          service_id: ids.service,
          user_id: ids.readOnlyTicketTech,
          time_sheet_id: readOnlySheetId,
          start_time: '2026-01-08T10:00:00Z',
          end_time: '2026-01-08T10:30:00Z',
          billable_duration: 30,
          notes: 'read-only task time',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as any,
      }),
    );
    expect(persistedTask.entry.entry_id).toBeTruthy();
    expect((await db('project_tasks').where({ tenant, task_id: freshTaskId }).first()).assigned_to).toBeNull();
    expect(await db('task_resources').where({ tenant, task_id: freshTaskId })).toHaveLength(0);

    // 3) Stopwatch logSession passes explicit actor (also skips staffing for read-only tech, and rejects missing actor)
    await expect(
      db.transaction((trx) => logSession(trx, tenant, null as any, uuidv4(), {})),
    ).rejects.toThrow(/Explicit actor/i);

    const session = await db.transaction((trx) =>
      startSession(trx, tenant, ids.readOnlyTicketTech, {
        workItemType: 'ticket',
        workItemId: freshTicketId,
        serviceId: ids.service,
        notes: 'stopwatch read-only',
      }),
    );
    const logged = await db.transaction((trx) =>
      logSession(trx, tenant, userObj(ids.readOnlyTicketTech), session.session_id, {
        start_time: '2026-01-08T11:00:00Z',
        end_time: '2026-01-08T11:30:00Z',
        time_sheet_id: readOnlySheetId,
      }),
    );
    expect(logged.persisted).toHaveLength(1);
    expect((await db('tickets').where({ tenant, ticket_id: freshTicketId }).first()).assigned_to).toBeNull();

    // 4) Actor WITH ticket:update authority DOES staff the ticket
    const adminSheetId = uuidv4();
    await db('time_sheets').insert({ tenant, id: adminSheetId, user_id: ids.admin, period_id: ids.period, approval_status: 'DRAFT' });
    await db.transaction((trx) =>
      persistTimeEntry(trx, {
        tenant,
        actor: userObj(ids.admin),
        entry: {
          entry_id: null,
          work_item_type: 'ticket',
          work_item_id: freshTicketId,
          service_id: ids.service,
          user_id: ids.admin,
          time_sheet_id: adminSheetId,
          start_time: '2026-01-08T12:00:00Z',
          end_time: '2026-01-08T12:30:00Z',
          billable_duration: 30,
          notes: 'with ticket:update',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as any,
      }),
    );
    expect((await db('tickets').where({ tenant, ticket_id: freshTicketId }).first()).assigned_to).toBe(ids.admin);
  });

  it('T008: saveTimeEntry rejects caller approval_status (no row on create, stored status preserved on edit), accepts the same saves without it, and keeps the entry ineligible for Quick Invoice until approved', async () => {
    const billingTicketId = uuidv4();
    await db('tickets').insert({
      tenant,
      ticket_id: billingTicketId,
      ticket_number: `INV-${mark}`,
      title: 'Quick Invoice Eligibility Ticket',
      client_id: ids.clientA,
      board_id: ids.boardA,
      status_id: ids.status,
      priority_id: ids.priority,
      entered_by: ids.admin,
    });

    let sheetRow = await db('time_sheets').where({ tenant, user_id: ids.portfolioTech, period_id: ids.period }).first();
    if (!sheetRow) {
      const [inserted] = await db('time_sheets')
        .insert({ tenant, id: uuidv4(), user_id: ids.portfolioTech, period_id: ids.period, approval_status: 'DRAFT' })
        .returning('*');
      sheetRow = inserted;
    }
    const sheetId = sheetRow.id;
    ref.currentUser = userObj(ids.portfolioTech);

    const entryFor = (extra: Record<string, unknown>) => ({
      work_item_type: 'ticket',
      work_item_id: billingTicketId,
      service_id: ids.service,
      user_id: ids.portfolioTech,
      time_sheet_id: sheetId,
      start_time: '2026-01-09T09:00:00Z',
      end_time: '2026-01-09T10:00:00Z',
      billable_duration: 60,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ...extra,
    });
    const entriesOnTicket = () => db('time_entries').where({ tenant, work_item_id: billingTicketId });

    // 1) Create with a spoofed approval_status is rejected and stores nothing
    const spoofedCreate: any = await saveTimeEntry(entryFor({ notes: 'spoofed create', approval_status: 'APPROVED' }) as any);
    expect(spoofedCreate?.actionError).toContain('approval_status is managed by the time-sheet lifecycle');
    expect(await entriesOnTicket()).toHaveLength(0);

    // ...while the same create without lifecycle input succeeds and starts in DRAFT
    const created: any = await saveTimeEntry(entryFor({ notes: 'plain create' }) as any);
    expect(created?.entry_id).toBeTruthy();
    expect((await db('time_entries').where({ tenant, entry_id: created.entry_id }).first()).approval_status).toBe('DRAFT');

    // A new entry may carry DRAFT (what every new entry is): accepted and ignored, never a way to pick a status
    const draftCreate: any = await saveTimeEntry(entryFor({
      notes: 'draft create', approval_status: 'DRAFT', start_time: '2026-01-09T11:00:00Z', end_time: '2026-01-09T11:30:00Z', billable_duration: 30,
    }) as any);
    expect(draftCreate?.entry_id).toBeTruthy();
    expect((await db('time_entries').where({ tenant, entry_id: draftCreate.entry_id }).first()).approval_status).toBe('DRAFT');

    // 2) Edit with a spoofed approval_status is rejected and leaves the stored 'CHANGES_REQUESTED' status and notes alone
    await db('time_entries').where({ tenant, entry_id: created.entry_id }).update({ approval_status: 'CHANGES_REQUESTED' });
    const spoofedEdit: any = await saveTimeEntry(entryFor({ entry_id: created.entry_id, notes: 'spoofed edit', approval_status: 'APPROVED' }) as any);
    expect(spoofedEdit?.actionError).toContain('approval_status is managed by the time-sheet lifecycle');
    const afterSpoof = await db('time_entries').where({ tenant, entry_id: created.entry_id }).first();
    expect(afterSpoof.approval_status).toBe('CHANGES_REQUESTED');
    expect(afterSpoof.notes).toBe('plain create');

    // ...and a plain edit preserves the stored lifecycle status
    const edited: any = await saveTimeEntry(entryFor({ entry_id: created.entry_id, notes: 'plain edit' }) as any);
    expect(edited?.entry_id).toBe(created.entry_id);
    const afterEdit = await db('time_entries').where({ tenant, entry_id: created.entry_id }).first();
    expect(afterEdit.approval_status).toBe('CHANGES_REQUESTED');
    expect(afterEdit.notes).toBe('plain edit');

    // ...and re-sending the entry's own current status is accepted and ignored
    const sameStatusEdit: any = await saveTimeEntry(entryFor({ entry_id: created.entry_id, notes: 'same-status edit', approval_status: 'CHANGES_REQUESTED' }) as any);
    expect(sameStatusEdit?.entry_id).toBe(created.entry_id);
    const afterSameStatus = await db('time_entries').where({ tenant, entry_id: created.entry_id }).first();
    expect(afterSameStatus.approval_status).toBe('CHANGES_REQUESTED');
    expect(afterSameStatus.notes).toBe('same-status edit');

    // 3) Quick Invoice eligibility does NOT select unapproved entry; after dedicated approval it DOES
    ref.currentUser = userObj(ids.admin);
    const beforeApprove: any = await (getTicketBillableItems as any)(billingTicketId);
    expect(beforeApprove.timeItems.map((i: any) => i.id)).not.toContain(created.entry_id);

    // The approver reviews an entry the owner submitted: put the sheet and entry through submission first.
    await db('time_sheets').where({ tenant, id: sheetId }).update({ approval_status: 'SUBMITTED' });
    await db('time_entries').where({ tenant, entry_id: created.entry_id }).update({ approval_status: 'SUBMITTED' });
    await updateTimeEntryApprovalStatus({ entryId: created.entry_id, approvalStatus: 'APPROVED' });
    expect((await db('time_entries').where({ tenant, entry_id: created.entry_id }).first()).approval_status).toBe('APPROVED');

    const afterApprove: any = await (getTicketBillableItems as any)(billingTicketId);
    expect(afterApprove.timeItems.map((i: any) => i.id)).toContain(created.entry_id);

    // 4) Co-managed contributed writer obeys the same invariant
    const coManagedSaved = await db.transaction((trx) =>
      writeCoManagedTimeEntry(trx, {
        tenant,
        actor: userObj(ids.admin),
        mode: 'operational',
        participates: true,
        entry: {
          work_item_type: 'ticket',
          work_item_id: billingTicketId,
          start_time: '2026-01-09T13:00:00Z',
          end_time: '2026-01-09T13:30:00Z',
          notes: 'co-managed spoofed',
          approval_status: 'APPROVED',
        } as any,
      }),
    );
    expect((await db('time_entries').where({ tenant, entry_id: coManagedSaved.entry.entry_id }).first()).approval_status).toBe('DRAFT');

    await db('time_entries').where({ tenant, entry_id: coManagedSaved.entry.entry_id }).update({ approval_status: 'CHANGES_REQUESTED' });
    await db.transaction((trx) =>
      writeCoManagedTimeEntry(trx, {
        tenant,
        actor: userObj(ids.admin),
        mode: 'operational',
        participates: true,
        entry: {
          entry_id: coManagedSaved.entry.entry_id,
          work_item_type: 'ticket',
          work_item_id: billingTicketId,
          start_time: '2026-01-09T13:00:00Z',
          end_time: '2026-01-09T13:45:00Z',
          notes: 'co-managed edit spoofed',
          approval_status: 'APPROVED',
        } as any,
      }),
    );
    expect((await db('time_entries').where({ tenant, entry_id: coManagedSaved.entry.entry_id }).first()).approval_status).toBe('CHANGES_REQUESTED');
  });

  it('T008b: ticket and project-task time entries save through the production save adapter, and a mobile-shaped REST create succeeds, with no lifecycle input', async () => {
    let sheetRow = await db('time_sheets').where({ tenant, user_id: ids.portfolioTech, period_id: ids.period }).first();
    if (!sheetRow) {
      const [inserted] = await db('time_sheets')
        .insert({ tenant, id: uuidv4(), user_id: ids.portfolioTech, period_id: ids.period, approval_status: 'DRAFT' })
        .returning('*');
      sheetRow = inserted;
    }
    ref.currentUser = userObj(ids.portfolioTech);

    // The adapter is what the entry dialog, the ticket and task launchers and the stopwatch drawer call.
    const save = createTimeEntrySaveHandler(undefined, async () => sheetRow.id);
    const dialogPayload = (workItemType: 'ticket' | 'project_task', workItemId: string, start: string, end: string) => ({
      work_item_id: workItemId,
      work_item_type: workItemType,
      service_id: ids.service,
      user_id: ids.portfolioTech,
      start_time: start,
      end_time: end,
      billable_duration: 30,
      notes: `adapter ${workItemType}`,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    await save(dialogPayload('ticket', ids.ticketA, '2026-01-08T09:00:00Z', '2026-01-08T09:30:00Z') as any);
    await save(dialogPayload('project_task', ids.taskA, '2026-01-08T10:00:00Z', '2026-01-08T10:30:00Z') as any);

    const saved = await db('time_entries').where({ tenant, user_id: ids.portfolioTech }).whereIn('work_item_id', [ids.ticketA, ids.taskA]);
    expect(saved.map((row) => row.work_item_type).sort()).toEqual(['project_task', 'ticket']);
    expect(saved.every((row) => row.approval_status === 'DRAFT' && row.time_sheet_id === sheetRow.id)).toBe(true);

    // A caller that still sends lifecycle state is refused rather than silently ignored.
    await expect(save({
      ...dialogPayload('project_task', ids.taskA, '2026-01-08T11:00:00Z', '2026-01-08T11:30:00Z'),
      approval_status: 'APPROVED',
    } as any)).rejects.toThrow('approval_status is managed by the time-sheet lifecycle');
    expect(await db('time_entries').where({ tenant, user_id: ids.portfolioTech, notes: 'adapter project_task' })).toHaveLength(1);

    // The mobile client's POST /api/v1/time-entries body: no timestamps or user, is_billable instead.
    const svc = makeService();
    const mobileTicket = await svc.create(
      { work_item_type: 'ticket', work_item_id: ids.ticketA, service_id: ids.service,
        start_time: '2026-01-08T13:00:00Z', end_time: '2026-01-08T13:30:00Z', notes: 'mobile ticket', is_billable: true } as any,
      ctxFor(ids.portfolioTech),
    );
    const mobileTask = await svc.create(
      { work_item_type: 'project_task', work_item_id: ids.taskA, service_id: ids.service,
        start_time: '2026-01-08T14:00:00Z', end_time: '2026-01-08T14:30:00Z', notes: 'mobile task', is_billable: true } as any,
      ctxFor(ids.portfolioTech),
    );
    for (const created of [mobileTicket, mobileTask]) {
      expect(created?.entry_id).toBeTruthy();
      expect((await db('time_entries').where({ tenant, entry_id: created.entry_id }).first()).approval_status).toBe('DRAFT');
    }
  });

  it('T010: deleteTimeEntryCore (UI, REST single, REST bulk) locks parent sheet and rejects SUBMITTED/APPROVED sheets and invoiced entries (including Finance role) while permitting DRAFT/CHANGES_REQUESTED', async () => {
    const svc = makeService();

    const mkPeriodSheetEntry = async (
      startDate: string,
      endDate: string,
      sheetStatus: string,
      entryStatus: string,
      invoiced: boolean,
    ) => {
      const periodId = uuidv4();
      const sheetId = uuidv4();
      const entryId = uuidv4();
      await db('time_periods').insert({ tenant, period_id: periodId, start_date: startDate, end_date: endDate });
      await db('time_sheets').insert({ tenant, id: sheetId, user_id: ids.financeUser, period_id: periodId, approval_status: sheetStatus });
      await db('time_entries').insert({
        tenant,
        entry_id: entryId,
        user_id: ids.financeUser,
        time_sheet_id: sheetId,
        work_item_type: 'ticket',
        work_item_id: ids.ticketA,
        service_id: ids.service,
        start_time: new Date(`${startDate}T09:00:00Z`),
        end_time: new Date(`${startDate}T10:00:00Z`),
        work_date: startDate,
        work_timezone: 'UTC',
        billable_duration: 60,
        notes: `del-${sheetStatus}-${entryStatus}`,
        approval_status: entryStatus,
        invoiced,
        created_at: new Date(),
        updated_at: new Date(),
      });
      return { sheetId, entryId };
    };

    const approvedSheetSubmittedEntry = await mkPeriodSheetEntry('2026-02-02', '2026-02-09', 'APPROVED', 'SUBMITTED', false);
    const submittedSheetEntry = await mkPeriodSheetEntry('2026-02-09', '2026-02-16', 'SUBMITTED', 'SUBMITTED', false);
    const invoicedDraftEntry = await mkPeriodSheetEntry('2026-02-16', '2026-02-23', 'DRAFT', 'DRAFT', true);
    const draftEntryUi = await mkPeriodSheetEntry('2026-02-23', '2026-03-02', 'DRAFT', 'DRAFT', false);
    const changesReqEntryRest = await mkPeriodSheetEntry('2026-03-02', '2026-03-09', 'CHANGES_REQUESTED', 'CHANGES_REQUESTED', false);

    // 1) Finance user CANNOT delete SUBMITTED entry on an APPROVED sheet via UI action, REST delete, or REST bulk delete
    ref.currentUser = userObj(ids.financeUser);
    const uiResApproved = await deleteTimeEntry(approvedSheetSubmittedEntry.entryId);
    expect(isActionError(uiResApproved)).toBe(true);
    expect(await db('time_entries').where({ tenant, entry_id: approvedSheetSubmittedEntry.entryId }).first()).toBeTruthy();

    await expect(svc.delete(approvedSheetSubmittedEntry.entryId, ctxFor(ids.financeUser))).rejects.toBeInstanceOf(ConflictError);
    expect(await db('time_entries').where({ tenant, entry_id: approvedSheetSubmittedEntry.entryId }).first()).toBeTruthy();

    // 2) SUBMITTED sheet rejected
    const uiResSubmitted = await deleteTimeEntry(submittedSheetEntry.entryId);
    expect(isActionError(uiResSubmitted)).toBe(true);
    await expect(svc.delete(submittedSheetEntry.entryId, ctxFor(ids.financeUser))).rejects.toBeInstanceOf(ConflictError);

    // 3) Invoiced entry on DRAFT sheet rejected
    const uiResInvoiced = await deleteTimeEntry(invoicedDraftEntry.entryId);
    expect(isActionError(uiResInvoiced)).toBe(true);
    await expect(svc.delete(invoicedDraftEntry.entryId, ctxFor(ids.financeUser))).rejects.toBeInstanceOf(ConflictError);

    // 4) REST bulkDelete reports failures on locked/invoiced entries and deletes editable CHANGES_REQUESTED entry
    const bulkRes = await svc.bulkDeleteTimeEntries(
      {
        entry_ids: [
          approvedSheetSubmittedEntry.entryId,
          submittedSheetEntry.entryId,
          invoicedDraftEntry.entryId,
          changesReqEntryRest.entryId,
        ],
      },
      ctxFor(ids.financeUser),
    );
    expect(bulkRes).toEqual([
      expect.objectContaining({ success: false, entry_id: approvedSheetSubmittedEntry.entryId }),
      expect.objectContaining({ success: false, entry_id: submittedSheetEntry.entryId }),
      expect.objectContaining({ success: false, entry_id: invoicedDraftEntry.entryId }),
      { success: true, entry_id: changesReqEntryRest.entryId },
    ]);
    expect(await db('time_entries').where({ tenant, entry_id: changesReqEntryRest.entryId }).first()).toBeUndefined();

    // 5) UI deleteTimeEntry permits DRAFT sheet deletion
    const uiDraftDel = await deleteTimeEntry(draftEntryUi.entryId);
    expect(isActionError(uiDraftDel)).toBe(false);
    expect(await db('time_entries').where({ tenant, entry_id: draftEntryUi.entryId }).first()).toBeUndefined();
  });

  describe('ticket auto-assignment (alga-2026-0003793)', () => {
    let day = 0;

    const insertTicket = async (overrides: Record<string, unknown> = {}) => {
      const ticketId = uuidv4();
      await db('tickets').insert({
        tenant,
        ticket_id: ticketId,
        ticket_number: `AA-${ticketId.slice(0, 8)}`,
        title: 'Auto-assign ticket',
        client_id: ids.clientA,
        board_id: ids.boardA,
        status_id: ids.status,
        priority_id: ids.priority,
        entered_by: ids.admin,
        ...overrides,
      });
      return ticketId;
    };
    const ticketRow = (ticketId: string) => db('tickets').where({ tenant, ticket_id: ticketId }).first();
    const resourcesOf = (ticketId: string) => db('ticket_resources').where({ tenant, ticket_id: ticketId });
    const entriesOn = (ticketId: string) => db('time_entries').where({ tenant, work_item_id: ticketId });

    const newUser = async (grants: string[]) => {
      const userId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Auto', last_name: 'Assign' });
      ref.grantsByUser.set(userId, new Set(grants));
      return userId;
    };

    // One sheet per user and period.
    const sheetFor = async (userId: string) => {
      const existing = await db('time_sheets').where({ tenant, user_id: userId, period_id: ids.period }).first('id');
      if (existing) return existing.id as string;
      const sheetId = uuidv4();
      await db('time_sheets').insert({ tenant, id: sheetId, user_id: userId, period_id: ids.period, approval_status: 'DRAFT' });
      return sheetId;
    };

    const entryFor = (userId: string, ticketId: string, sheetId: string) => {
      const minute = String((day++ % 50) + 1).padStart(2, '0');
      return {
        entry_id: null,
        work_item_type: 'ticket',
        work_item_id: ticketId,
        service_id: ids.service,
        user_id: userId,
        time_sheet_id: sheetId,
        start_time: `2026-01-08T09:00:00Z`,
        end_time: `2026-01-08T09:${minute}:00Z`,
        billable_duration: 30,
        notes: 'auto-assign',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as any;
    };

    const persist = (userId: string, ticketId: string, sheetId: string) =>
      db.transaction((trx) =>
        persistTimeEntry(trx, { tenant, actor: userObj(userId), entry: entryFor(userId, ticketId, sheetId) }),
      );

    const persistAs = async (userId: string, ticketId: string) => persist(userId, ticketId, await sheetFor(userId));

    const workflowLog = (userId: string, ticketId: string) =>
      db.transaction((trx) =>
        createWorkflowTimeEntry({
          trx,
          tenantId: tenant,
          actorUserId: userId,
          workflow: { workflowId: uuidv4(), lineage: [] } as any,
          input: {
            user_id: userId,
            service_id: ids.service,
            start: '2026-01-08T13:00:00Z',
            duration_minutes: 30,
            link: { type: 'ticket', id: ticketId },
          },
        }),
      );

    beforeEach(() => {
      ref.ticketUpdatePolicyFault = null;
      ref.realTicketUpdatePermission = false;
    });

    it('G1: a ticket assigned to someone else while the save waits keeps that assignee and gains the entry owner as an additional agent', async () => {
      const ticketId = await insertTicket();
      const sheetId = await sheetFor(ids.admin);

      let save!: Promise<unknown>;
      await db.transaction(async (holder) => {
        await holder('time_sheets').where({ tenant, id: sheetId }).forUpdate().first();
        save = persist(ids.admin, ticketId, sheetId);
        save.catch(() => undefined);
        // Admission has read the ticket once the save is queued on the sheet lock.
        await vi.waitFor(async () => {
          const waiting = await db.raw(
            `select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%time_sheets%'`,
          );
          expect(waiting.rows.length).toBeGreaterThan(0);
        }, { timeout: 15_000, interval: 50 });
        await db('tickets').where({ tenant, ticket_id: ticketId }).update({ assigned_to: ids.portfolioTech });
      });
      await save;

      expect((await ticketRow(ticketId)).assigned_to).toBe(ids.portfolioTech);
      expect(await resourcesOf(ticketId)).toEqual([
        expect.objectContaining({ assigned_to: ids.portfolioTech, additional_user_id: ids.admin }),
      ]);
      expect(await entriesOn(ticketId)).toHaveLength(1);
    });

    it('G2: a sync_updates bundle child stays unassigned while the entry saves; a link_only child is assigned', async () => {
      const children: Record<string, string> = {};
      for (const mode of ['sync_updates', 'link_only']) {
        const masterId = await insertTicket();
        await db('ticket_bundle_settings').insert({ tenant, master_ticket_id: masterId, mode });
        children[mode] = await insertTicket({ master_ticket_id: masterId });
      }

      await persistAs(ids.admin, children.sync_updates);
      await persistAs(ids.admin, children.link_only);

      expect(await entriesOn(children.sync_updates)).toHaveLength(1);
      expect((await ticketRow(children.sync_updates)).assigned_to).toBeNull();
      expect((await ticketRow(children.link_only)).assigned_to).toBe(ids.admin);

      // The workflow path honours the same lock.
      await workflowLog(ids.admin, children.sync_updates);
      expect((await ticketRow(children.sync_updates)).assigned_to).toBeNull();
      expect(await entriesOn(children.sync_updates)).toHaveLength(2);
    });

    it('G3: workflow create_entry staffs only with ticket update authority', async () => {
      const readOnly = await insertTicket();
      await workflowLog(ids.readOnlyTicketTech, readOnly);
      expect(await entriesOn(readOnly)).toHaveLength(1);
      expect((await ticketRow(readOnly)).assigned_to).toBeNull();

      // A refusal skips the additional-agent row as well as the assignment.
      const assigned = await insertTicket({ assigned_to: ids.admin });
      await workflowLog(ids.readOnlyTicketTech, assigned);
      expect(await resourcesOf(assigned)).toHaveLength(0);

      const allowed = await insertTicket();
      await workflowLog(ids.admin, allowed);
      expect(await ticketRow(allowed)).toMatchObject({ assigned_to: ids.admin, updated_by: ids.admin });
      expect(await entriesOn(allowed)).toHaveLength(1);
    });

    it('G4: time_entry:create without ticket:read cannot log time on a ticket', async () => {
      const userId = await newUser(['time_entry:create', 'time_entry:read']);
      const ticketId = await insertTicket();

      await expect(persistAs(userId, ticketId)).rejects.toThrow('Permission denied: Cannot access ticket');
      // Refused the same way for a ticket that does not exist.
      await expect(persistAs(userId, uuidv4())).rejects.toThrow('Permission denied: Cannot access ticket');

      expect(await db('time_entries').where({ tenant, user_id: userId })).toHaveLength(0);
    });

    it('G5: a hidden ticket and a missing ticket are refused with the same error', async () => {
      const hidden = await insertTicket({ board_id: ids.boardB });
      const failure = (ticketId: string) =>
        persistAs(ids.boardRestrictedTech, ticketId).then(
          () => 'saved',
          (error: Error) => error.message,
        );

      expect(await failure(hidden)).toBe('Ticket not found');
      expect(await failure(uuidv4())).toBe('Ticket not found');
      expect(await entriesOn(hidden)).toHaveLength(0);
    });

    it('case 6: saveTimeEntry on a policy-hidden unassigned ticket writes no entry and no assignment', async () => {
      const hidden = await insertTicket({ board_id: ids.boardB });
      const sheetId = await sheetFor(ids.boardRestrictedTech);
      ref.currentUser = userObj(ids.boardRestrictedTech);

      const result = await saveTimeEntry({
        ...entryFor(ids.boardRestrictedTech, hidden, sheetId),
        entry_id: undefined,
        approval_status: 'DRAFT',
      });

      expect(isActionError(result)).toBe(true);
      expect(await entriesOn(hidden)).toHaveLength(0);
      expect((await ticketRow(hidden)).assigned_to).toBeNull();
      expect(await resourcesOf(hidden)).toHaveLength(0);
    });

    it('case 8: ticket:update permission with a bundle that allows read but not update saves without staffing', async () => {
      const userId = await newUser(['time_entry:create', 'time_entry:read', 'ticket:read', 'ticket:update']);
      const bundle = await createAuthorizationBundle(db, {
        tenant,
        name: `Update Board A ${userId}`,
        bundleKey: `update-board-a-${userId}`,
        actorUserId: ids.admin,
      });
      await upsertBundleRule(db, {
        tenant,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        resourceType: 'ticket',
        action: 'update',
        templateKey: 'selected_boards',
        config: { selectedBoardIds: [ids.boardA] },
        actorUserId: ids.admin,
      });
      await publishBundleRevision(db, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.admin });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: ids.admin });

      const unassigned = await insertTicket({ board_id: ids.boardB });
      const assigned = await insertTicket({ board_id: ids.boardB, assigned_to: ids.admin });
      await persistAs(userId, unassigned);
      await persistAs(userId, assigned);

      expect(await entriesOn(unassigned)).toHaveLength(1);
      expect((await ticketRow(unassigned)).assigned_to).toBeNull();
      expect(await entriesOn(assigned)).toHaveLength(1);
      expect(await resourcesOf(assigned)).toHaveLength(0);

      // The workflow path applies the same record-level decision.
      const viaWorkflow = await insertTicket({ board_id: ids.boardB });
      await workflowLog(userId, viaWorkflow);
      expect((await ticketRow(viaWorkflow)).assigned_to).toBeNull();
      expect(await resourcesOf(viaWorkflow)).toHaveLength(0);
    });

    it('case 9: an allowed actor is assigned with updated_by set, and becomes an additional agent on an assigned ticket', async () => {
      const unassigned = await insertTicket();
      await persistAs(ids.admin, unassigned);
      expect(await ticketRow(unassigned)).toMatchObject({ assigned_to: ids.admin, updated_by: ids.admin });
      expect(await resourcesOf(unassigned)).toHaveLength(0);

      const assigned = await insertTicket({ assigned_to: ids.portfolioTech });
      await persistAs(ids.admin, assigned);
      await persistAs(ids.admin, assigned);
      expect((await ticketRow(assigned)).assigned_to).toBe(ids.portfolioTech);
      expect(await resourcesOf(assigned)).toEqual([
        expect.objectContaining({ assigned_to: ids.portfolioTech, additional_user_id: ids.admin }),
      ]);
    });

    it('an assignment leaves one timeline entry marked automatic, and a refused one leaves none', async () => {
      const timeline = (ticketId: string) => db('ticket_audit_logs').where({ tenant, ticket_id: ticketId });
      for (const [save, origin] of [
        [persistAs, { actor_type: 'user', source: 'ui' }],
        [workflowLog, { actor_type: 'workflow', source: 'workflow' }],
      ] as const) {
        const assigned = await insertTicket();
        await save(ids.admin, assigned);
        expect(await timeline(assigned)).toEqual([
          expect.objectContaining({
            ...origin,
            event_type: 'TICKET_ASSIGNED',
            actor_user_id: ids.admin,
            details: expect.objectContaining({ trigger: 'time_entry_auto_assign' }),
          }),
        ]);

        const refused = await insertTicket();
        await save(ids.readOnlyTicketTech, refused);
        expect(await timeline(refused)).toHaveLength(0);
      }
    });

    // The permission mock ignores tenants; the real check resolves roles in the user's tenant and throws without one.
    it('decides staffing with the real permission check for an actor that does not name its tenant', async () => {
      ref.realTicketUpdatePermission = true;
      const grants = ['time_entry:create', 'time_entry:read', 'ticket:read'];
      const readOnly = await newUser(grants);
      const updater = await newUser([...grants, 'ticket:update']);
      await grantPermissions(db, tenant, readOnly, [{ resource: 'ticket', action: 'read' }]);
      await grantPermissions(db, tenant, updater, [{ resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'update' }]);
      // The shape a REST service call builds when its context carries only ids and a user type.
      const persistWithoutTenant = async (userId: string, ticketId: string) => {
        const sheetId = await sheetFor(userId);
        return db.transaction((trx) =>
          persistTimeEntry(trx, {
            tenant,
            actor: { user_id: userId, user_type: 'internal' } as any,
            entry: entryFor(userId, ticketId, sheetId),
          }),
        );
      };

      for (const save of [persistWithoutTenant, workflowLog]) {
        const refused = await insertTicket();
        await save(readOnly, refused);
        expect(await entriesOn(refused)).toHaveLength(1);
        expect((await ticketRow(refused)).assigned_to).toBeNull();

        const allowed = await insertTicket();
        await save(updater, allowed);
        expect((await ticketRow(allowed)).assigned_to).toBe(updater);
      }
    });

    it('keeps the rules bound to an API key when deciding on staffing', async () => {
      const apiKeyId = uuidv4();
      await db('api_keys').insert({
        api_key_id: apiKeyId,
        api_key: `ak_staffing_${mark}_${uuidv4()}`,
        user_id: ids.keyOwner,
        tenant,
        description: 'Board A update only',
        active: true,
      });
      const bundle = await createAuthorizationBundle(db, {
        tenant,
        name: `Key update Board A ${mark}`,
        bundleKey: `key-update-board-a-${mark}`,
        actorUserId: ids.admin,
      });
      await upsertBundleRule(db, {
        tenant,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        resourceType: 'ticket',
        action: 'update',
        templateKey: 'selected_boards',
        config: { selectedBoardIds: [ids.boardA] },
        actorUserId: ids.admin,
      });
      await publishBundleRevision(db, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.admin });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'api_key', targetId: apiKeyId, actorUserId: ids.admin });

      const ticketId = await insertTicket({ board_id: ids.boardB });
      const sheetId = await sheetFor(ids.keyOwner);
      await db.transaction((trx) =>
        persistTimeEntry(trx, {
          tenant,
          actor: { ...userObj(ids.keyOwner), apiKeyId } as any,
          entry: entryFor(ids.keyOwner, ticketId, sheetId),
        }),
      );

      expect(await entriesOn(ticketId)).toHaveLength(1);
      expect((await ticketRow(ticketId)).assigned_to).toBeNull();
    });

    it('a fault while deciding on staffing fails the save and leaves no entry', async () => {
      for (const save of [persistAs, workflowLog]) {
        const ticketId = await insertTicket();
        ref.ticketUpdatePolicyFault = new Error('authorization policy load failed');

        await expect(save(ids.admin, ticketId)).rejects.toThrow('authorization policy load failed');

        expect(await entriesOn(ticketId)).toHaveLength(0);
        expect((await ticketRow(ticketId)).assigned_to).toBeNull();
      }
    });
  });
});
