import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { AsyncLocalStorage } from 'node:async_hooks';
import { TestContext } from '../../../../test-utils/testContext';
import { createClient, createUser } from '../../../../test-utils/testDataFactory';
import { createTestApiKey } from '../../e2e/utils/apiTestHelpers';
import { setupTestUserWithPermissions } from '../../e2e/utils/simpleRoleSetup';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { ActivityType } from '@alga-psa/types';
import {
  RESTRICTED_WORK_ITEM_ID,
  RESTRICTED_WORK_ITEM_TYPE,
} from '../../../../../packages/scheduling/src/lib/restrictedTimeEntry';

if (typeof (globalThis as any).AsyncLocalStorage === 'undefined') {
  (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;
}

const harness = vi.hoisted(() => ({
  user: null as any,
  db: null as any,
  tenant: '',
  deniedPermissions: new Set<string>(),
}));

// The package's default workflow-task source is the CE stub, which always returns nothing. Use the
// EE source the app build aliases in, so the cross-user exclusion is tested against real rows.
vi.mock('@alga-psa/user-activities/server/workflow-tasks', () =>
  import('../../../../../ee/server/src/user-activities/workflowTasks.server'));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: any) => async (...args: unknown[]) =>
      action(harness.user, { tenant: harness.user.tenant }, ...args),
    hasPermission: vi.fn(async (_user: any, resource: string, action: string) =>
      !harness.deniedPermissions.has(`${resource}:${action}`)
    ),
    getCurrentUser: vi.fn(async () => harness.user),
  };
});

// The delegation check for another user's sheet reads permissions from this entry point.
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth/rbac')>(),
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) =>
    !harness.deniedPermissions.has(`${resource}:${action}`)
  ),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: harness.db, tenant: harness.tenant })),
    getConnection: vi.fn(async () => harness.db),
  };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: harness.db, tenant: harness.tenant })),
  };
});

vi.mock('@/lib/api/rateLimit/enforce', () => ({
  enforceApiRateLimit: vi.fn(async () => null),
  shouldBypassRateLimit: () => true,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 120_000;

describe('activity feeds, work-item lookups, timesheets, client/interaction lookups & ICS signing (T005–T009, T012–T015)', () => {
  let ctx: TestContext;
  let clientA: string;
  let clientB: string;
  let boardA: string;
  let boardB: string;
  let colleague: string;
  let ticketStatusOpen: string;
  let projectStatusOpen: string;
  let projectHeaderStatusOpen: string;
  let interactionTypeId: string;

  const day = new Date('2032-06-15T10:00:00.000Z');
  const rangeStart = new Date('2032-06-15T00:00:00.000Z');
  const rangeEnd = new Date('2032-06-18T00:00:00.000Z');

  beforeAll(async () => {
    ctx = await helpers.beforeAll({
      cleanupTables: [
        'time_entries',
        'time_sheets',
        'time_periods',
        'schedule_entry_assignees',
        'schedule_entries',
        'ticket_resources',
        'tickets',
        'boards',
        'task_resources',
        'project_tasks',
        'project_status_mappings',
        'project_phases',
        'projects',
        'interactions',
        'interaction_types',
        'opportunity_steps',
        'opportunities',
        'api_keys',
        'user_client_portfolios',
        'authorization_bundle_assignments',
        'authorization_bundles',
      ],
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await helpers.afterAll();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    ctx = await helpers.beforeEach();
    harness.db = ctx.db;
    harness.tenant = ctx.tenantId;
    harness.deniedPermissions.clear();

    clientA = await createClient(ctx.db, ctx.tenantId, 'Feed Client A');
    clientB = await createClient(ctx.db, ctx.tenantId, 'Feed Client B');

    boardA = randomUUID();
    boardB = randomUUID();
    await ctx.db('boards').insert([
      { tenant: ctx.tenantId, board_id: boardA, board_name: 'Feed Board A' },
      { tenant: ctx.tenantId, board_id: boardB, board_name: 'Feed Board B' },
    ]);

    ticketStatusOpen = randomUUID();
    projectStatusOpen = randomUUID();
    projectHeaderStatusOpen = randomUUID();
    await ctx.db('statuses').insert([
      { tenant: ctx.tenantId, status_id: ticketStatusOpen, name: `Open-${ticketStatusOpen.slice(0, 6)}`, status_type: 'ticket', order_number: 1, is_closed: false },
      { tenant: ctx.tenantId, status_id: projectStatusOpen, name: `Open-${projectStatusOpen.slice(0, 6)}`, status_type: 'project_task', order_number: 1, is_closed: false },
      { tenant: ctx.tenantId, status_id: projectHeaderStatusOpen, name: `Open-${projectHeaderStatusOpen.slice(0, 6)}`, status_type: 'project', order_number: 1, is_closed: false },
    ]);

    interactionTypeId = randomUUID();
    await ctx.db('interaction_types').insert({
      tenant: ctx.tenantId,
      type_id: interactionTypeId,
      type_name: 'Call',
    });

    colleague = await createUser(ctx.db, ctx.tenantId);

    harness.user = {
      ...ctx.user,
      tenant: ctx.tenantId,
      user_type: 'internal',
      client_id: clientA,
      roles: [],
    };
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await helpers.afterEach();
  }, HOOK_TIMEOUT);

  async function assignBundle(
    targetUserId: string,
    rules: Array<{
      resourceType: string;
      action: string;
      templateKey: string;
      constraintKey?: string;
      config?: Record<string, unknown>;
    }>,
    baseline: 'open' | 'closed' = 'open'
  ) {
    const created = await createAuthorizationBundle(ctx.db, {
      tenant: ctx.tenantId,
      name: `FeedBundle-${randomUUID()}`,
      actorUserId: ctx.userId,
    });
    for (const rule of rules) {
      await upsertBundleRule(ctx.db, {
        tenant: ctx.tenantId,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        resourceType: rule.resourceType,
        action: rule.action,
        templateKey: rule.templateKey,
        ...(rule.constraintKey ? { constraintKey: rule.constraintKey } : {}),
        config: rule.config ?? {},
        actorUserId: ctx.userId,
      });
    }
    await publishBundleRevision(ctx.db as any, {
      tenant: ctx.tenantId,
      bundleId: created.bundleId,
      revisionId: created.revisionId,
      baseline,
      actorUserId: ctx.userId,
    });
    await createBundleAssignment(ctx.db, {
      tenant: ctx.tenantId,
      bundleId: created.bundleId,
      targetType: 'user',
      targetId: targetUserId,
      actorUserId: ctx.userId,
    });
  }

  async function seedTicket(opts: {
    title: string;
    clientId: string;
    boardId?: string;
    assignedTo?: string | null;
    enteredBy?: string | null;
  }) {
    const ticketId = randomUUID();
    await ctx.db('tickets').insert({
      tenant: ctx.tenantId,
      ticket_id: ticketId,
      ticket_number: `T-${ticketId.slice(0, 8)}`,
      title: opts.title,
      client_id: opts.clientId,
      board_id: opts.boardId ?? boardA,
      status_id: ticketStatusOpen,
      assigned_to: opts.assignedTo ?? null,
      entered_by: opts.enteredBy ?? null,
    });
    return ticketId;
  }

  async function seedProjectTask(opts: {
    projectName: string;
    taskName: string;
    clientId: string;
    assignedTo?: string | null;
  }) {
    const projectId = randomUUID();
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await ctx.db('projects').insert({
      tenant: ctx.tenantId,
      project_id: projectId,
      project_name: opts.projectName,
      project_number: `PRJ-${projectId.slice(0, 6)}`,
      status: projectHeaderStatusOpen,
      wbs_code: `P-${projectId.slice(0, 8)}`,
      client_id: opts.clientId,
      assigned_to: opts.assignedTo ?? null,
    });
    await ctx.db('project_phases').insert({
      tenant: ctx.tenantId,
      phase_id: phaseId,
      project_id: projectId,
      phase_name: 'Phase 1',
      status: 'in_progress',
      order_number: 1,
      wbs_code: '1.1',
    });
    const psmId = randomUUID();
    await ctx.db('project_status_mappings').insert({
      tenant: ctx.tenantId,
      project_status_mapping_id: psmId,
      project_id: projectId,
      status_id: projectStatusOpen,
      display_order: 1,
      is_visible: true,
      is_standard: false,
    });
    await ctx.db('project_tasks').insert({
      tenant: ctx.tenantId,
      task_id: taskId,
      phase_id: phaseId,
      task_name: opts.taskName,
      wbs_code: '1.1.1',
      status_id: projectStatusOpen,
      project_status_mapping_id: psmId,
      assigned_to: opts.assignedTo ?? null,
    });
    return { projectId, phaseId, taskId };
  }

  async function seedInteraction(opts: { title: string; clientId: string; notes?: string }) {
    const interactionId = randomUUID();
    await ctx.db('interactions').insert({
      tenant: ctx.tenantId,
      interaction_id: interactionId,
      type_id: interactionTypeId,
      user_id: ctx.userId,
      client_id: opts.clientId,
      title: opts.title,
      notes: opts.notes ?? 'Confidential interaction notes',
      interaction_date: day,
    });
    return interactionId;
  }

  async function seedScheduleEntry(opts: {
    title: string;
    notes?: string;
    workItemType?: string | null;
    workItemId?: string | null;
    assignees: string[];
    start?: Date | null;
    end?: Date | null;
    isPrivate?: boolean;
    isRecurring?: boolean;
    recurrencePattern?: Record<string, unknown> | null;
  }) {
    const [row] = await ctx.db('schedule_entries')
      .insert({
        tenant: ctx.tenantId,
        title: opts.title,
        notes: opts.notes ?? `Private notes for ${opts.title}`,
        status: 'scheduled',
        work_item_type: opts.workItemType === undefined ? 'ad_hoc' : opts.workItemType,
        work_item_id: opts.workItemId ?? null,
        scheduled_start: opts.start === undefined ? day : opts.start,
        scheduled_end: opts.end === undefined ? new Date(day.getTime() + 3_600_000) : opts.end,
        is_private: opts.isPrivate ?? false,
        is_recurring: opts.isRecurring ?? false,
        recurrence_pattern: opts.recurrencePattern ? JSON.stringify(opts.recurrencePattern) : null,
      })
      .returning('entry_id');
    const entryId = String(row.entry_id);
    for (const userId of opts.assignees) {
      await ctx.db('schedule_entry_assignees').insert({
        tenant: ctx.tenantId,
        entry_id: entryId,
        user_id: userId,
      });
    }
    return entryId;
  }

  it('T005: getScheduleActivityEntries masks caller own out-of-scope ticket entries & recurring virtual occurrences and doc comment reflects masked semantics', async () => {
    // Repo check on doc comment
    const actionSource = fs.readFileSync(
      path.resolve(process.cwd(), '../packages/scheduling/src/actions/scheduleActivityActions.ts'),
      'utf8'
    );
    expect(actionSource).not.toContain('No caller-private masking');
    expect(actionSource.toLowerCase()).toContain('mask');

    const deniedTicket = await seedTicket({ title: 'Out of Scope Ticket B', clientId: clientB });
    const allowedTicket = await seedTicket({ title: 'In Scope Ticket A', clientId: clientA });

    const deniedEntry = await seedScheduleEntry({
      title: 'Secret Assigned Entry',
      notes: 'Secret Assigned Notes',
      workItemType: 'ticket',
      workItemId: deniedTicket,
      assignees: [ctx.userId],
    });
    const allowedEntry = await seedScheduleEntry({
      title: 'Allowed Assigned Entry',
      notes: 'Allowed Assigned Notes',
      workItemType: 'ticket',
      workItemId: allowedTicket,
      assignees: [ctx.userId],
    });
    const maskedSeries = await seedScheduleEntry({
      title: 'Masked Recurring Master',
      notes: 'Masked Recurring Notes',
      workItemType: 'ticket',
      workItemId: deniedTicket,
      assignees: [ctx.userId],
      isRecurring: true,
      recurrencePattern: { frequency: 'daily', interval: 1, count: 3, startDate: day.toISOString() },
    });
    const allowedSeries = await seedScheduleEntry({
      title: 'Allowed Recurring Master',
      notes: 'Allowed Recurring Notes',
      workItemType: 'ticket',
      workItemId: allowedTicket,
      assignees: [ctx.userId],
      isRecurring: true,
      recurrencePattern: { frequency: 'daily', interval: 1, count: 3, startDate: day.toISOString() },
    });

    await assignBundle(ctx.userId, [
      { resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    const { getScheduleActivityEntries } = await import('@alga-psa/scheduling/actions/scheduleActivityActions');
    const entries: any[] = await getScheduleActivityEntries(ctx.userId, rangeStart, rangeEnd);
    expect(Array.isArray(entries)).toBe(true);

    const deniedView = entries.find((e) => e.entry_id === deniedEntry);
    expect(deniedView).toBeDefined();
    expect(deniedView.title).toBe('Busy');
    expect(deniedView.notes).toBe('');
    expect(deniedView.work_item_id).toBeNull();
    expect(deniedView.access).toBe('busy');

    const allowedView = entries.find((e) => e.entry_id === allowedEntry);
    expect(allowedView).toBeDefined();
    expect(allowedView.title).toBe('Allowed Assigned Entry');
    expect(allowedView.work_item_id).toBe(allowedTicket);

    // Recurring series: EVERY expanded occurrence of maskedSeries is Busy; EVERY expanded occurrence of allowedSeries is full.
    const maskedOccurrences = entries.filter(
      (e) => e.entry_id === maskedSeries || String(e.entry_id).startsWith(`${maskedSeries}_`)
    );
    expect(maskedOccurrences.length).toBeGreaterThanOrEqual(2);
    for (const occ of maskedOccurrences) {
      expect(occ.title).toBe('Busy');
      expect(occ.notes).toBe('');
      expect(occ.work_item_id).toBeNull();
      expect(occ.access).toBe('busy');
    }

    const allowedOccurrences = entries.filter(
      (e) => e.entry_id === allowedSeries || String(e.entry_id).startsWith(`${allowedSeries}_`)
    );
    expect(allowedOccurrences.length).toBeGreaterThanOrEqual(2);
    for (const occ of allowedOccurrences) {
      expect(occ.title).toBe('Allowed Recurring Master');
      expect(occ.work_item_id).toBe(allowedTicket);
    }
  });

  it('T006 & T007: viewing targetUserId masks private windowed & dateless ad-hoc entries across web AND API-key paths', async () => {
    // Colleague has both a windowed private entry and a dateless private ad-hoc entry.
    const windowedPrivateId = await seedScheduleEntry({
      title: 'Colleague Secret Doctor Appointment',
      notes: 'Confidential medical notes',
      workItemType: 'ad_hoc',
      assignees: [colleague],
      start: new Date(Date.now() + 2 * 3_600_000),
      end: new Date(Date.now() + 3 * 3_600_000),
      isPrivate: true,
    });
    const datelessPrivateId = await seedScheduleEntry({
      title: 'Colleague Secret Personal Todo',
      notes: 'Confidential personal notes',
      workItemType: 'ad_hoc',
      assignees: [colleague],
      start: null,
      end: null,
      isPrivate: true,
    });
    const publicColleagueId = await seedScheduleEntry({
      title: 'Colleague Public Task',
      notes: 'Public notes',
      workItemType: 'ad_hoc',
      assignees: [colleague],
      start: null,
      end: null,
      isPrivate: false,
    });

    const { fetchActivities } = await import('@alga-psa/user-activities/actions');
    const { fetchUserActivitiesForApi, fetchUserActivitiesGroupedForApi } =
      await import('@alga-psa/user-activities/server/activity-actions');

    // 1. Viewer with user_schedule:update/read_all viewing colleague's activities sees Busy for BOTH private entries.
    const viewerWebRes: any = await fetchActivities({
      targetUserId: colleague,
      types: [ActivityType.SCHEDULE],
    } as any, 1, 50);
    const viewerItems: any[] = viewerWebRes.activities ?? [];

    const windowedAsViewer = viewerItems.find((i) => i.sourceId === windowedPrivateId);
    const datelessAsViewer = viewerItems.find((i) => i.sourceId === datelessPrivateId);
    const publicAsViewer = viewerItems.find((i) => i.sourceId === publicColleagueId);

    expect(windowedAsViewer).toBeDefined();
    expect(windowedAsViewer.title).toBe('Busy');
    expect(JSON.stringify(windowedAsViewer)).not.toContain('Doctor Appointment');
    expect(JSON.stringify(windowedAsViewer)).not.toContain('Confidential medical');

    expect(datelessAsViewer).toBeDefined();
    expect(datelessAsViewer.title).toBe('Busy');
    expect(JSON.stringify(datelessAsViewer)).not.toContain('Personal Todo');
    expect(JSON.stringify(datelessAsViewer)).not.toContain('Confidential personal');

    expect(publicAsViewer).toBeDefined();
    expect(publicAsViewer.title).toBe('Colleague Public Task');

    // 2. Target user viewing their OWN activities sees full details.
    const prevUser = harness.user;
    harness.user = { user_id: colleague, tenant: ctx.tenantId, user_type: 'internal', roles: [] };
    const selfRes: any = await fetchActivities({
      targetUserId: colleague,
      types: [ActivityType.SCHEDULE],
    } as any, 1, 50);
    harness.user = prevUser;
    const selfItems: any[] = selfRes.activities ?? [];
    expect(selfItems.find((i) => i.sourceId === windowedPrivateId)?.title).toBe('Colleague Secret Doctor Appointment');
    expect(selfItems.find((i) => i.sourceId === datelessPrivateId)?.title).toBe('Colleague Secret Personal Todo');

    // 3. T007: API-key direct helpers (fetchUserActivitiesForApi + fetchUserActivitiesGroupedForApi)
    const apiListRes: any = await fetchUserActivitiesForApi(harness.user, ctx.tenantId, {
      targetUserId: colleague,
      types: [ActivityType.SCHEDULE],
    } as any, 1, 50);
    const apiWindowed = (apiListRes.activities ?? []).find((i: any) => i.sourceId === windowedPrivateId);
    const apiDateless = (apiListRes.activities ?? []).find((i: any) => i.sourceId === datelessPrivateId);
    expect(apiWindowed?.title).toBe('Busy');
    expect(apiDateless?.title).toBe('Busy');

    const apiGroupedRes: any = await fetchUserActivitiesGroupedForApi(
      harness.user,
      ctx.tenantId,
      {
        targetUserId: colleague,
        types: [ActivityType.SCHEDULE],
      } as any,
      'type'
    );
    const groupedFlat = (apiGroupedRes.groups ?? []).flatMap((g: any) => g.activities ?? []);
    expect(groupedFlat.find((i: any) => i.sourceId === windowedPrivateId)?.title).toBe('Busy');
    expect(groupedFlat.find((i: any) => i.sourceId === datelessPrivateId)?.title).toBe('Busy');

    // 4. T007: Real GET /api/v1/activities with x-api-key header resolves key owner as viewer and masks out-of-scope ticket entries.
    const outOfScopeTicket = await seedTicket({ title: 'API Secret Ticket B', clientId: clientB });
    const ownMaskedEntryId = await seedScheduleEntry({
      title: 'API Masked Assigned Entry',
      notes: 'API Secret Notes',
      workItemType: 'ticket',
      workItemId: outOfScopeTicket,
      assignees: [ctx.userId],
      start: new Date(Date.now() + 2 * 3_600_000),
      end: new Date(Date.now() + 3 * 3_600_000),
    });
    await assignBundle(ctx.userId, [
      { resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);
    await setupTestUserWithPermissions(ctx.db, ctx.userId, ctx.tenantId);
    const { apiKey } = await createTestApiKey(ctx.db, ctx.userId, ctx.tenantId, ['*']);
    const { GET: listActivitiesHandler } = await import('../../../app/api/v1/activities/route');
    const req = new NextRequest(
      new Request('http://127.0.0.1/api/v1/activities?type=schedule&pageSize=50', {
        method: 'GET',
        headers: { 'x-api-key': apiKey },
      })
    );
    const httpRes = await listActivitiesHandler(req);
    expect(httpRes.status).toBe(200);
    const httpBody: any = await httpRes.json();
    const routeItems: any[] = httpBody.data ?? httpBody.activities ?? [];
    const maskedViaApi = routeItems.find((i) => i.sourceId === ownMaskedEntryId);
    expect(maskedViaApi).toBeDefined();
    expect(maskedViaApi.title).toBe('Busy');
    expect(JSON.stringify(maskedViaApi)).not.toContain('API Masked Assigned Entry');
    expect(JSON.stringify(maskedViaApi)).not.toContain(outOfScopeTicket);
  });

  it('T008: fetchActivities ticket feed enforces ticket:read & ticket row policy; ticket_resources.additional_user_id never grants read', async () => {
    const allowedTicket = await seedTicket({
      title: 'Allowed Ticket Feed Item',
      clientId: clientA,
      assignedTo: ctx.userId,
    });
    const deniedAssignedTicket = await seedTicket({
      title: 'Denied Assigned Ticket',
      clientId: clientB,
      assignedTo: ctx.userId,
    });
    const deniedAdditionalTicket = await seedTicket({
      title: 'Denied Additional Resource Ticket',
      clientId: clientB,
      assignedTo: colleague,
    });
    await ctx.db('ticket_resources').insert({
      tenant: ctx.tenantId,
      ticket_id: deniedAdditionalTicket,
      assigned_to: colleague,
      additional_user_id: ctx.userId,
    });

    await assignBundle(ctx.userId, [
      { resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    const { fetchActivities } = await import('@alga-psa/user-activities/actions');

    // Policy-scoped viewer sees only clientA ticket; neither assigned clientB nor additional_user_id clientB leaks.
    const scopedRes: any = await fetchActivities({ types: [ActivityType.TICKET] } as any, 1, 50);
    const scopedIds = (scopedRes.activities ?? []).map((i: any) => i.sourceId);
    expect(scopedIds).toContain(allowedTicket);
    expect(scopedIds).not.toContain(deniedAssignedTicket);
    expect(scopedIds).not.toContain(deniedAdditionalTicket);

    // Without ticket:read permission, NO tickets are returned at all.
    harness.deniedPermissions.add('ticket:read');
    const noPermRes: any = await fetchActivities({ types: [ActivityType.TICKET] } as any, 1, 50);
    expect(noPermRes.activities ?? []).toHaveLength(0);
  });

  it('T009: sibling activity feeds enforce project, opportunity, time_entry permissions/scope and exclude WORKFLOW_TASK when viewing another user', async () => {
    const allowedProj = await seedProjectTask({
      projectName: 'Allowed Project A',
      taskName: 'Allowed Task A',
      clientId: clientA,
      assignedTo: ctx.userId,
    });
    const deniedProj = await seedProjectTask({
      projectName: 'Denied Project B',
      taskName: 'Denied Task B',
      clientId: clientB,
      assignedTo: colleague,
    });
    await ctx.db('task_resources').insert({
      tenant: ctx.tenantId,
      task_id: deniedProj.taskId,
      assigned_to: colleague,
      additional_user_id: ctx.userId,
    });

    const allowedOppId = randomUUID();
    const deniedOppId = randomUUID();
    const now = new Date();
    await ctx.db('opportunities').insert([
      {
        tenant: ctx.tenantId,
        opportunity_id: allowedOppId,
        opportunity_number: `OPP-A-${allowedOppId.slice(0, 6)}`,
        client_id: clientA,
        title: 'Allowed Opp A',
        opportunity_type: 'new_logo',
        owner_id: ctx.userId,
        status: 'open',
        stage: 'qualified',
        currency_code: 'USD',
        last_activity_at: now,
        created_by: ctx.userId,
      },
      {
        tenant: ctx.tenantId,
        opportunity_id: deniedOppId,
        opportunity_number: `OPP-B-${deniedOppId.slice(0, 6)}`,
        client_id: clientB,
        title: 'Denied Opp B',
        opportunity_type: 'new_logo',
        owner_id: ctx.userId,
        status: 'open',
        stage: 'qualified',
        currency_code: 'USD',
        last_activity_at: now,
        created_by: ctx.userId,
      },
    ]);

    const allowedStepId = randomUUID();
    const deniedStepId = randomUUID();
    await ctx.db('opportunity_steps').insert([
      {
        tenant: ctx.tenantId,
        step_id: allowedStepId,
        opportunity_id: allowedOppId,
        title: 'Allowed Opp Step A',
        assigned_to: ctx.userId,
        status: 'current',
        due_at: now,
        created_by: ctx.userId,
      },
      {
        tenant: ctx.tenantId,
        step_id: deniedStepId,
        opportunity_id: deniedOppId,
        title: 'Denied Opp Step B',
        assigned_to: ctx.userId,
        status: 'current',
        due_at: now,
        created_by: ctx.userId,
      },
    ]);

    const allowedTicketForTe = await seedTicket({ title: 'TE Ticket A', clientId: clientA });
    const deniedTicketForTe = await seedTicket({ title: 'TE Ticket B', clientId: clientB });
    const allowedTeId = randomUUID();
    const deniedTeId = randomUUID();
    await ctx.db('time_entries').insert([
      {
        tenant: ctx.tenantId,
        entry_id: allowedTeId,
        user_id: ctx.userId,
        start_time: new Date(now.getTime() - 3_600_000),
        end_time: now,
        notes: 'Allowed time entry',
        work_item_type: 'ticket',
        work_item_id: allowedTicketForTe,
        work_date: now.toISOString().slice(0, 10),
        work_timezone: 'UTC',
      },
      {
        tenant: ctx.tenantId,
        entry_id: deniedTeId,
        user_id: ctx.userId,
        start_time: new Date(now.getTime() - 3_600_000),
        end_time: now,
        notes: 'Denied time entry',
        work_item_type: 'ticket',
        work_item_id: deniedTicketForTe,
        work_date: now.toISOString().slice(0, 10),
        work_timezone: 'UTC',
      },
    ]);

    await assignBundle(ctx.userId, [
      { resourceType: 'project', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      { resourceType: 'client', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      { resourceType: 'time_entry', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    const { fetchActivities } = await import('@alga-psa/user-activities/actions');

    // Project feed: allowed project task returned; denied project task excluded despite task_resources.additional_user_id.
    const projRes: any = await fetchActivities({ types: [ActivityType.PROJECT_TASK] } as any, 1, 50);
    const projIds = (projRes.activities ?? []).map((i: any) => i.sourceId);
    expect(projIds).toContain(allowedProj.taskId);
    expect(projIds).not.toContain(deniedProj.taskId);

    // Opportunity feed (surfaced under SCHEDULE): scoped to clientA.
    const oppRes: any = await fetchActivities({ types: [ActivityType.SCHEDULE] } as any, 1, 50);
    const oppIds = (oppRes.activities ?? []).map((i: any) => i.sourceId);
    expect(oppIds).toContain(allowedStepId);
    expect(oppIds).not.toContain(deniedStepId);

    // Time entry feed: scoped to clientA.
    const teRes: any = await fetchActivities({ types: [ActivityType.TIME_ENTRY] } as any, 1, 50);
    const teIds = (teRes.activities ?? []).map((i: any) => i.sourceId);
    expect(teIds).toContain(allowedTeId);
    expect(teIds).not.toContain(deniedTeId);

    // Coarse permission denials return empty feeds.
    harness.deniedPermissions.add('project:read');
    harness.deniedPermissions.add('opportunities:read');
    harness.deniedPermissions.add('time_entry:read');
    const deniedProjTe: any = await fetchActivities(
      { types: [ActivityType.PROJECT_TASK, ActivityType.TIME_ENTRY] } as any,
      1,
      50
    );
    expect(deniedProjTe.activities ?? []).toHaveLength(0);
    const deniedOpp: any = await fetchActivities({ types: [ActivityType.SCHEDULE] } as any, 1, 50);
    const deniedOppIds = (deniedOpp.activities ?? []).map((i: any) => i.sourceId);
    expect(deniedOppIds).not.toContain(allowedStepId);
    expect(deniedOppIds).not.toContain(deniedStepId);

    // Viewing another user excludes WORKFLOW_TASK items, including ones that colleague really has.
    harness.deniedPermissions.clear();
    const systemTaskType = await ctx.db('system_workflow_task_definitions').first('task_type');
    const seedWorkflowTask = async (assignee: string) => {
      const taskId = randomUUID();
      await ctx.db('workflow_tasks').insert({
        tenant: ctx.tenantId,
        task_id: taskId,
        execution_id: randomUUID(),
        task_definition_type: 'system',
        system_task_definition_task_type: systemTaskType.task_type,
        title: 'Seeded workflow task',
        status: 'pending',
        priority: 'medium',
        assigned_users: JSON.stringify([assignee]),
      });
      return taskId;
    };
    const ownTaskId = await seedWorkflowTask(ctx.userId);
    const colleagueTaskId = await seedWorkflowTask(colleague);
    // The source itself returns the colleague's task, so only the feed's exclusion can hide it.
    const { fetchWorkflowTaskActivities } = await import('@alga-psa/user-activities/server/workflow-tasks');
    expect((await fetchWorkflowTaskActivities(colleague, ctx.tenantId, {} as any)).map((i: any) => i.id))
      .toContain(colleagueTaskId);
    const ownWfRes: any = await fetchActivities({ types: [ActivityType.WORKFLOW_TASK] } as any, 1, 50);
    expect((ownWfRes.activities ?? []).map((i: any) => i.id)).toEqual([ownTaskId]);

    const otherWfRes: any = await fetchActivities(
      { targetUserId: colleague, types: [ActivityType.WORKFLOW_TASK] } as any,
      1,
      50
    );
    expect(otherWfRes.activities ?? []).toHaveLength(0);
  });

  it('T012: searchPickerWorkItems with empty search term narrows tickets, project tasks, interactions, and ad_hoc entries before count/pagination', async () => {
    const ticketA = await seedTicket({ title: 'Picker Ticket A', clientId: clientA });
    const ticketB = await seedTicket({ title: 'Picker Ticket B', clientId: clientB });
    const projA = await seedProjectTask({ projectName: 'Picker Proj A', taskName: 'Picker Task A', clientId: clientA });
    const projB = await seedProjectTask({ projectName: 'Picker Proj B', taskName: 'Picker Task B', clientId: clientB });
    const interA = await seedInteraction({ title: 'Picker Interaction A', clientId: clientA });
    const interB = await seedInteraction({ title: 'Picker Interaction B', clientId: clientB });
    const ownAdHoc = await seedScheduleEntry({ title: 'Own AdHoc Picker', workItemType: 'ad_hoc', assignees: [ctx.userId] });
    const otherPrivateAdHoc = await seedScheduleEntry({
      title: 'Other Private AdHoc Picker',
      workItemType: 'ad_hoc',
      assignees: [colleague],
      isPrivate: true,
    });

    const { searchPickerWorkItems } = await import('@alga-psa/scheduling/actions/workItemActions');

    // Unrestricted user sees all readable items (including tickets, tasks, interactions, own ad hoc).
    const unrestrictedRes: any = await searchPickerWorkItems({ searchTerm: '', type: 'all', statusFilter: 'all_open', pageSize: 100 } as any);
    const unrestrictedIds = new Set((unrestrictedRes.items ?? []).map((i: any) => i.work_item_id));
    expect(unrestrictedIds.has(ticketA)).toBe(true);
    expect(unrestrictedIds.has(ticketB)).toBe(true);
    expect(unrestrictedIds.has(projA.taskId)).toBe(true);
    expect(unrestrictedIds.has(projB.taskId)).toBe(true);
    expect(unrestrictedIds.has(interA)).toBe(true);
    expect(unrestrictedIds.has(interB)).toBe(true);
    expect(unrestrictedIds.has(ownAdHoc)).toBe(true);
    // Even for unrestricted user, another user's private ad_hoc entry is hidden by calendar visibility!
    expect(unrestrictedIds.has(otherPrivateAdHoc)).toBe(false);

    // Policy-restricted user (clientA across ticket/project/interaction/client + assigned schedule_entry).
    await assignBundle(ctx.userId, [
      { resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      { resourceType: 'project', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      { resourceType: 'interaction', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      { resourceType: 'client', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      { resourceType: 'schedule_entry', action: 'read', templateKey: 'assigned' },
    ]);

    const restrictedRes: any = await searchPickerWorkItems({ searchTerm: '', type: 'all', statusFilter: 'all_open', pageSize: 100 } as any);
    const restrictedIds = (restrictedRes.items ?? []).map((i: any) => i.work_item_id);
    expect(restrictedRes.total).toBe(restrictedRes.items.length);
    expect(restrictedIds).toContain(ticketA);
    expect(restrictedIds).not.toContain(ticketB);
    expect(restrictedIds).toContain(projA.taskId);
    expect(restrictedIds).not.toContain(projB.taskId);
    expect(restrictedIds).toContain(interA);
    expect(restrictedIds).not.toContain(interB);
    expect(restrictedIds).toContain(ownAdHoc);
    expect(restrictedIds).not.toContain(otherPrivateAdHoc);

    // Coarse RBAC gates: lacking project:read omits project tasks; lacking interaction:read omits interactions.
    harness.deniedPermissions.add('project:read');
    const noProjPermRes: any = await searchPickerWorkItems({ searchTerm: '', type: 'all', statusFilter: 'all_open', pageSize: 100 } as any);
    const noProjPermIds = (noProjPermRes.items ?? []).map((i: any) => i.work_item_id);
    expect(noProjPermRes.total).toBe(noProjPermRes.items.length);
    expect(noProjPermIds).not.toContain(projA.taskId);
    expect(noProjPermIds).not.toContain(projB.taskId);
    expect(noProjPermIds).toContain(ticketA);
    expect(noProjPermIds).toContain(interA);
    harness.deniedPermissions.delete('project:read');

    harness.deniedPermissions.add('interaction:read');
    const noInterPermRes: any = await searchPickerWorkItems({ searchTerm: '', type: 'all', statusFilter: 'all_open', pageSize: 100 } as any);
    const noInterPermIds = (noInterPermRes.items ?? []).map((i: any) => i.work_item_id);
    expect(noInterPermRes.total).toBe(noInterPermRes.items.length);
    expect(noInterPermIds).not.toContain(interA);
    expect(noInterPermIds).not.toContain(interB);
    expect(noInterPermIds).toContain(ticketA);
    expect(noInterPermIds).toContain(projA.taskId);
    harness.deniedPermissions.delete('interaction:read');
  });

  it('T013: time sheet readers show unreadable entries as anonymous placeholders, and submitting covers every entry', async () => {
    const allowedTicket = await seedTicket({ title: 'TS Allowed Ticket', clientId: clientA, boardId: boardA });
    const deniedTicket = await seedTicket({ title: 'TS Denied Ticket', clientId: clientB, boardId: boardB });
    const allowedProj = await seedProjectTask({ projectName: 'TS Allowed Proj', taskName: 'TS Allowed Task', clientId: clientA });
    const deniedProj = await seedProjectTask({ projectName: 'TS Denied Proj', taskName: 'TS Denied Task', clientId: clientB });

    const periodId = randomUUID();
    await ctx.db('time_periods').insert({
      tenant: ctx.tenantId,
      period_id: periodId,
      start_date: '2032-06-14',
      end_date: '2032-06-20',
      is_closed: false,
    });

    const ownSheetId = randomUUID();
    const colleagueSheetId = randomUUID();
    await ctx.db('time_sheets').insert([
      { tenant: ctx.tenantId, id: ownSheetId, user_id: ctx.userId, period_id: periodId, approval_status: 'DRAFT' },
      { tenant: ctx.tenantId, id: colleagueSheetId, user_id: colleague, period_id: periodId, approval_status: 'DRAFT' },
    ]);

    const insertTe = async (
      sheetId: string,
      ownerId: string,
      workItemType: string | null,
      workItemId: string | null
    ) => {
      const id = randomUUID();
      await ctx.db('time_entries').insert({
        tenant: ctx.tenantId,
        entry_id: id,
        user_id: ownerId,
        time_sheet_id: sheetId,
        start_time: day,
        end_time: new Date(day.getTime() + 3_600_000),
        billable_duration: 60,
        notes: '',
        work_item_type: workItemType,
        work_item_id: workItemId,
        work_date: '2032-06-15',
        work_timezone: 'UTC',
      });
      return id;
    };

    const ownAllowedTicketTe = await insertTe(ownSheetId, ctx.userId, 'ticket', allowedTicket);
    const ownDeniedTicketTe = await insertTe(ownSheetId, ctx.userId, 'ticket', deniedTicket);
    const ownAllowedTaskTe = await insertTe(ownSheetId, ctx.userId, 'project_task', allowedProj.taskId);
    const ownDeniedTaskTe = await insertTe(ownSheetId, ctx.userId, 'project_task', deniedProj.taskId);
    const ownNullWorkItemTe = await insertTe(ownSheetId, ctx.userId, null, null);

    const colAllowedTicketTe = await insertTe(colleagueSheetId, colleague, 'ticket', allowedTicket);
    const colDeniedTicketTe = await insertTe(colleagueSheetId, colleague, 'ticket', deniedTicket);

    // Restrict caller to boardA for tickets and clientA for projects.
    await assignBundle(ctx.userId, [
      { resourceType: 'ticket', action: 'read', templateKey: 'selected_boards', config: { selectedBoardIds: [boardA] } },
      { resourceType: 'project', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    const { fetchWorkItemsForTimeSheet } = await import('@alga-psa/scheduling/actions/timeEntryWorkItemActions');
    const { fetchTimeEntriesForTimeSheet } = await import('@alga-psa/scheduling/actions/timeEntryCrudActions');

    // 1. Caller's own sheet
    const ownWorkItems: any = await fetchWorkItemsForTimeSheet(ownSheetId);
    expect(Array.isArray(ownWorkItems)).toBe(true);
    const ownWorkIds = ownWorkItems.map((w: any) => w.work_item_id);
    expect(ownWorkIds).toContain(allowedTicket);
    expect(ownWorkIds).toContain(allowedProj.taskId);
    expect(ownWorkIds).not.toContain(deniedTicket);
    expect(ownWorkIds).not.toContain(deniedProj.taskId);
    // One anonymous item stands for everything hidden.
    expect(ownWorkIds.filter((id: string) => id === RESTRICTED_WORK_ITEM_ID)).toHaveLength(1);

    const ownEntries: any = await fetchTimeEntriesForTimeSheet(ownSheetId);
    const ownEntryIds = ownEntries.map((e: any) => e.entry_id);
    expect(ownEntryIds).toContain(ownAllowedTicketTe);
    expect(ownEntryIds).toContain(ownAllowedTaskTe);
    expect(ownEntryIds).toContain(ownNullWorkItemTe);
    expect(ownEntryIds).not.toContain(ownDeniedTicketTe);
    expect(ownEntryIds).not.toContain(ownDeniedTaskTe);

    // The two hidden entries come back as placeholders that carry hours and nothing else.
    const expectPlaceholders = (entries: any[], count: number, secrets: string[]) => {
      const hidden = entries.filter((e: any) => e.work_item_type === RESTRICTED_WORK_ITEM_TYPE);
      expect(hidden).toHaveLength(count);
      for (const placeholder of hidden) {
        expect(placeholder.work_item_id).toBe(RESTRICTED_WORK_ITEM_ID);
        expect(placeholder.notes).toBe('');
        expect(placeholder.billable_duration).toBe(60);
        expect(placeholder.service_id).toBeUndefined();
        expect(placeholder.change_requests).toBeUndefined();
      }
      const serialized = JSON.stringify(hidden);
      for (const secret of secrets) expect(serialized).not.toContain(secret);
    };
    expect(ownEntries).toHaveLength(5);
    expectPlaceholders(ownEntries, 2, [deniedTicket, deniedProj.taskId, ownDeniedTicketTe, ownDeniedTaskTe, 'TS Denied']);
    // Hidden hours count in the totals.
    expect(ownEntries.reduce((sum: number, e: any) => sum + e.billable_duration, 0)).toBe(300);
    expect(JSON.stringify(ownWorkItems)).not.toContain('TS Denied');

    // 2. Approver viewing colleague's sheet
    await ctx.db('users')
      .where({ tenant: ctx.tenantId, user_id: colleague })
      .update({ reports_to: ctx.userId });
    const colWorkItems: any = await fetchWorkItemsForTimeSheet(colleagueSheetId);
    const colWorkIds = colWorkItems.map((w: any) => w.work_item_id);
    expect(colWorkIds).toContain(allowedTicket);
    expect(colWorkIds).not.toContain(deniedTicket);

    const colEntries: any = await fetchTimeEntriesForTimeSheet(colleagueSheetId);
    const colEntryIds = colEntries.map((e: any) => e.entry_id);
    expect(colEntryIds).toContain(colAllowedTicketTe);
    expect(colEntryIds).not.toContain(colDeniedTicketTe);
    expect(colEntries.filter((e: any) => e.work_item_type === RESTRICTED_WORK_ITEM_TYPE)).toHaveLength(1);
    expect(colWorkIds).toContain(RESTRICTED_WORK_ITEM_ID);
    // The time sheet actions reader masks the same way.
    const { fetchTimeEntriesForTimeSheet: fetchSheetEntries } =
      await import('@alga-psa/scheduling/actions/timeSheetActions');
    const colSheetEntries: any = await fetchSheetEntries(colleagueSheetId);
    expect(colSheetEntries).toHaveLength(2);
    expectPlaceholders(colSheetEntries, 1, [deniedTicket, colDeniedTicketTe]);

    // 3. Submitting covers every entry on the sheet, including the ones the submitter can't read.
    const { submitTimeSheet } = await import('@alga-psa/scheduling/actions/timeSheetOperations');
    const submitted: any = await submitTimeSheet(ownSheetId);
    expect(submitted?.actionError ?? submitted?.permissionError).toBeUndefined();
    const stored = await ctx.db('time_entries')
      .where({ tenant: ctx.tenantId, time_sheet_id: ownSheetId })
      .select('approval_status');
    expect(stored).toHaveLength(5);
    expect(stored.every((row: any) => row.approval_status === 'SUBMITTED')).toBe(true);
  });

  it('T014: getSchedulingClientById & getSchedulingInteractionById enforce client/interaction scope, redact fields, return not-found when denied, and reject client-portal callers', async () => {
    await ctx.db('clients')
      .where({ tenant: ctx.tenantId, client_id: clientA })
      .update({ notes: 'Sensitive client A notes' });
    const interA = await seedInteraction({ title: 'In-Scope Interaction A', clientId: clientA, notes: 'Sensitive interaction notes' });
    const interB = await seedInteraction({ title: 'Out-of-Scope Interaction B', clientId: clientB, notes: 'Secret client B notes' });

    await assignBundle(ctx.userId, [
      {
        resourceType: 'client',
        action: 'read',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['client.notes'] },
      },
      {
        resourceType: 'interaction',
        action: 'read',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['interaction.notes'] },
      },
    ]);

    const { getSchedulingClientById, getSchedulingInteractionById } =
      await import('@alga-psa/scheduling/actions/clientInteractionLookupActions');

    // In-scope client A returned with redacted notes field stripped/nulled.
    const foundClientA: any = await getSchedulingClientById(clientA);
    expect(foundClientA).not.toBeNull();
    expect(foundClientA.client_id).toBe(clientA);
    expect(foundClientA.notes ?? null).toBeNull();

    // Out-of-scope client B returns null (same as missing client).
    expect(await getSchedulingClientById(clientB)).toBeNull();
    expect(await getSchedulingClientById(randomUUID())).toBeNull();

    // In-scope interaction A returned with redacted notes field stripped/nulled.
    const foundInterA: any = await getSchedulingInteractionById(interA);
    expect(foundInterA.interaction_id).toBe(interA);
    expect(foundInterA.notes ?? null).toBeNull();

    // Out-of-scope interaction B throws same 'Interaction not found' error as missing ID.
    await expect(getSchedulingInteractionById(interB)).rejects.toThrow('Interaction not found');
    await expect(getSchedulingInteractionById(randomUUID())).rejects.toThrow('Interaction not found');

    // Client-portal caller remains rejected.
    const prevUser = harness.user;
    harness.user = { ...prevUser, user_type: 'client' };
    await expect(getSchedulingClientById(clientA)).rejects.toThrow(/Permission denied/i);
    await expect(getSchedulingInteractionById(interA)).rejects.toThrow(/Permission denied/i);
    harness.user = prevUser;
  });

  it('T014: an interaction with no client fails closed for a client-narrowed reader and stays readable otherwise', async () => {
    const interactionId = await seedInteraction({ title: 'Clientless Interaction', clientId: clientA });
    await ctx.db('interactions')
      .where({ tenant: ctx.tenantId, interaction_id: interactionId })
      .update({ client_id: null });
    const { getSchedulingInteractionById } =
      await import('@alga-psa/scheduling/actions/clientInteractionLookupActions');

    expect(((await getSchedulingInteractionById(interactionId)) as any).interaction_id).toBe(interactionId);

    await assignBundle(ctx.userId, [
      { resourceType: 'client', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);
    await expect(getSchedulingInteractionById(interactionId)).rejects.toThrow('Interaction not found');
  });

  it('T015: generateICSLink is not exported from a use server module and public ICS route verifies minted tokens while rejecting unsigned/tampered ones', async () => {
    const actionsFile = fs.readFileSync(
      path.resolve(process.cwd(), '../packages/scheduling/src/actions/appointmentHelpers.ts'),
      'utf8'
    );
    expect(actionsFile).toContain("'use server'");
    expect(actionsFile).not.toMatch(/export\s+(async\s+)?(function|const)\s+generateICSLink\b/);

    const helperFile = fs.readFileSync(
      path.resolve(process.cwd(), '../packages/scheduling/src/lib/appointmentIcsLink.ts'),
      'utf8'
    );
    expect(helperFile).not.toMatch(/^\s*['"]use server['"]/m);

    // Seed an appointment schedule entry and mint a link via the trusted server-only helper.
    const entryId = await seedScheduleEntry({
      title: 'Approved Client Consultation',
      notes: 'Appointment details',
      workItemType: 'appointment_request',
      workItemId: randomUUID(),
      assignees: [ctx.userId],
    });

    const prevSecret = process.env.APPOINTMENT_ICS_SIGNING_SECRET;
    const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
    process.env.APPOINTMENT_ICS_SIGNING_SECRET = 'test-ics-signing-secret-at-least-32-bytes-long!';
    process.env.NEXT_PUBLIC_APP_URL = 'http://127.0.0.1:3000';
    try {
      const { generateICSLink } = await import('@alga-psa/scheduling/lib/appointmentIcsLink');
      const signedUrl = await generateICSLink({
        entry_id: entryId,
        scheduled_start: day.toISOString(),
        scheduled_end: new Date(day.getTime() + 3_600_000).toISOString(),
        title: 'Approved Client Consultation',
      });
      expect(signedUrl).toContain(`/api/calendar/appointment/${entryId}.ics?token=`);

      const { GET: getIcsRoute } = await import('../../../app/api/calendar/appointment/[id]/route');

      // Valid signed link succeeds.
      const okRes = await getIcsRoute(new NextRequest(new Request(signedUrl)), {
        params: { id: `${entryId}.ics` },
      });
      expect(okRes.status).toBe(200);
      const icsBody = await okRes.text();
      expect(icsBody).toContain('BEGIN:VCALENDAR');

      // Unsigned request fails with 401.
      const unsignedRes = await getIcsRoute(
        new NextRequest(new Request(`http://127.0.0.1:3000/api/calendar/appointment/${entryId}.ics`)),
        { params: { id: `${entryId}.ics` } }
      );
      expect(unsignedRes.status).toBe(401);

      // Tampered token fails with 401.
      const tamperedRes = await getIcsRoute(
        new NextRequest(new Request(`http://127.0.0.1:3000/api/calendar/appointment/${entryId}.ics?token=bad-token`)),
        { params: { id: `${entryId}.ics` } }
      );
      expect(tamperedRes.status).toBe(401);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.APPOINTMENT_ICS_SIGNING_SECRET;
      } else {
        process.env.APPOINTMENT_ICS_SIGNING_SECRET = prevSecret;
      }
      if (prevAppUrl === undefined) {
        delete process.env.NEXT_PUBLIC_APP_URL;
      } else {
        process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
      }
    }
  });
});
