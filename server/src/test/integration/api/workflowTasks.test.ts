/**
 * Real-DB integration tests for the EE workflow task-inbox `*ForApi` cores that back the
 * v1 `/workflows/tasks` API (`getUserTasksForApi`, `getTaskDetailsForApi`,
 * `submitTaskFormForApi`, `claimTaskForApi`/`unclaimTaskForApi`).
 *
 * Why call the cores directly instead of the routes: under Vitest the route's
 * `@alga-psa/user-activities/server/workflow-task-actions` import resolves to the CE stub
 * (the EE alias is a next.config concern, not a Vitest one), so route-level workflow-task
 * tests only ever see CE behavior. The real EE logic lives in `taskInboxCore`, exercised
 * here directly under the test transaction.
 *
 * Schema notes (verified against server/migrations):
 *  - `workflow_tasks` was dropped + recreated by the 2025-05-11 consolidation migration with
 *    `task_definition_type` + (`system_task_definition_task_type` | `tenant_task_definition_id`)
 *    and a CHECK constraint. The system task definitions `qbo_mapping_error` / `workflow_error`
 *    are seeded globally by that migration, so list/claim tasks can reference them without
 *    seeding a tenant definition.
 *  - The 2025-05-11 consolidation migration dropped `claimed_at` / `claimed_by`, which
 *    `WorkflowTaskModel.updateTaskStatus(CLAIMED)` still writes;
 *    20260626120000_readd_claimed_columns_to_workflow_tasks restores them, so the
 *    claim/unclaim round-trip below is active.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { v4 as uuidv4 } from 'uuid';

import { TestContext } from '../../../../test-utils/testContext';

if (typeof (globalThis as any).AsyncLocalStorage === 'undefined') {
  (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;
}

const dbRef = vi.hoisted(() => ({ db: null as any, tenant: '' }));

// Route the EE cores' createTenantKnex at the per-test transaction (the cores import it
// from @alga-psa/db, which TestContext does not mock).
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: dbRef.db, tenant: dbRef.tenant })),
    getConnection: vi.fn(async () => dbRef.db),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

// The task model publishes search events through the event bus; keep it off Redis.
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import {
  getUserTasksForApi,
  getTaskDetailsForApi,
  submitTaskFormForApi,
  claimTaskForApi,
  unclaimTaskForApi,
} from '@alga-psa/workflows/actions/workflow-actions/taskInboxCore';
import { dismissTask, hideTask, unhideTask } from '@alga-psa/workflows/actions/workflow-actions/taskInboxActions';
import { getCurrentUser } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { createActor, createRole, seedWorkflowTask, snapshotTask } from '../../helpers/workflowTaskAccessFixtures';
import { WorkflowTaskStatus, FormStatus } from '@alga-psa/workflows/persistence';
import { getFormRegistry } from '@shared/task-inbox';

const SYSTEM_TASK_TYPE = 'qbo_mapping_error'; // seeded globally by the consolidation migration

describe('Workflow task-inbox EE cores (v1 /workflows/tasks backend)', () => {
  const testHelpers = TestContext.createHelpers();

  let ctx: TestContext;
  let tenantId = '';
  let userId = '';

  beforeAll(async () => {
    ctx = await testHelpers.beforeAll({
      cleanupTables: [
        'workflow_task_history',
        'workflow_tasks',
        'workflow_task_definitions',
        'workflow_form_schemas',
        'workflow_form_definitions',
      ],
    });
    tenantId = ctx.tenantId;
    userId = ctx.userId;
    dbRef.db = ctx.db;
    dbRef.tenant = tenantId;
  }, 120_000);

  afterAll(async () => {
    await testHelpers.afterAll();
  });

  beforeEach(async () => {
    ctx = await testHelpers.beforeEach();
    tenantId = ctx.tenantId;
    userId = ctx.userId;
    dbRef.db = ctx.db;
    dbRef.tenant = tenantId;
  });

  afterEach(async () => {
    await testHelpers.afterEach();
  });

  // ── Helpers ────────────────────────────────────────────────────────────────

  /** Seed a workflow_tasks row backed by the global SYSTEM task definition. */
  async function seedSystemTask(overrides: Record<string, unknown> = {}): Promise<string> {
    const taskId = uuidv4();
    await ctx.db('workflow_tasks').insert({
      task_id: taskId,
      tenant: tenantId,
      execution_id: uuidv4(),
      task_definition_type: 'system',
      system_task_definition_task_type: SYSTEM_TASK_TYPE,
      tenant_task_definition_id: null,
      title: 'System task',
      status: WorkflowTaskStatus.PENDING,
      priority: 'medium',
      assigned_users: JSON.stringify([userId]),
      ...overrides,
    });
    return taskId;
  }

  /**
   * Seed a tenant form (via the production FormRegistry), a tenant task definition that
   * references it, and a workflow_tasks row bound to that definition. Returns the ids.
   */
  async function seedTenantTaskWithForm(jsonSchema: Record<string, any>): Promise<{
    taskId: string;
    formId: string;
    taskDefinitionId: string;
  }> {
    const formId = `test-form-${uuidv4()}`;
    await getFormRegistry().register(
      ctx.db,
      tenantId,
      {
        formId,
        name: `Test Form ${formId}`,
        version: '1.0',
        status: FormStatus.ACTIVE,
        jsonSchema,
      },
      userId,
    );

    const taskDefinitionId = uuidv4();
    await ctx.db('workflow_task_definitions').insert({
      task_definition_id: taskDefinitionId,
      tenant: tenantId,
      name: `Test Task Def ${taskDefinitionId}`,
      task_type: `test-task-type-${taskDefinitionId}`, // NOT NULL on workflow_task_definitions
      description: 'tenant task definition for tests',
      form_id: formId,
      form_type: 'tenant',
      default_priority: 'medium',
      default_sla_days: 3,
      created_by: userId,
    });

    const taskId = uuidv4();
    await ctx.db('workflow_tasks').insert({
      task_id: taskId,
      tenant: tenantId,
      execution_id: uuidv4(),
      task_definition_type: 'tenant',
      tenant_task_definition_id: taskDefinitionId,
      system_task_definition_task_type: null,
      title: 'Tenant task',
      status: WorkflowTaskStatus.PENDING,
      priority: 'medium',
      assigned_users: JSON.stringify([userId]),
    });

    return { taskId, formId, taskDefinitionId };
  }

  // ── getUserTasksForApi ───────────────────────────────────────────────────────

  it('returns a pending task assigned to the user', async () => {
    const taskId = await seedSystemTask({ title: 'Assigned to me' });

    const result = await getUserTasksForApi(ctx.user, tenantId, {
      status: [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED],
    });

    const ids = result.tasks.map((t) => t.taskId);
    expect(ids).toContain(taskId);
    const seeded = result.tasks.find((t) => t.taskId === taskId)!;
    expect(seeded.title).toBe('Assigned to me');
    expect(seeded.status).toBe(WorkflowTaskStatus.PENDING);
    expect(seeded.assignedUsers).toEqual([userId]);
  });

  // ── claimable pool: workflow `human.task` nodes create UNASSIGNED tasks; the inbox must
  //    surface them (and tasks the user has claimed) alongside directly-assigned ones. ──
  it('returns an unassigned pending task (the open claimable pool)', async () => {
    const taskId = await seedSystemTask({
      title: 'Unassigned pool',
      assigned_users: null,
      assigned_roles: null,
    });

    const result = await getUserTasksForApi(ctx.user, tenantId, {
      status: [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED],
    });

    expect(result.tasks.map((t) => t.taskId)).toContain(taskId);
  });

  it('excludes a pending task assigned to another user (not me, my roles, or the pool)', async () => {
    const taskId = await seedSystemTask({
      title: 'Someone else',
      assigned_users: JSON.stringify([uuidv4()]),
      assigned_roles: null,
    });

    const result = await getUserTasksForApi(ctx.user, tenantId, {
      status: [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED],
    });

    expect(result.tasks.map((t) => t.taskId)).not.toContain(taskId);
  });

  it('returns a task the user has claimed even when it carries no assignment', async () => {
    // A pool task claimed by the user: status CLAIMED, no assigned_users, claimed_by = me.
    const taskId = await seedSystemTask({
      title: 'Claimed from the pool',
      assigned_users: null,
      assigned_roles: null,
      status: WorkflowTaskStatus.CLAIMED,
      claimed_by: userId,
    });

    const result = await getUserTasksForApi(ctx.user, tenantId, {
      status: [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED],
    });

    expect(result.tasks.map((t) => t.taskId)).toContain(taskId);
  });

  it('excludes a hidden (dismissed) unassigned task from the pool', async () => {
    const taskId = await seedSystemTask({
      title: 'Hidden pool task',
      assigned_users: null,
      assigned_roles: null,
      is_hidden: true,
    });

    const result = await getUserTasksForApi(ctx.user, tenantId, {
      status: [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED],
    });

    expect(result.tasks.map((t) => t.taskId)).not.toContain(taskId);
  });

  // ── getTaskDetailsForApi ──────────────────────────────────────────────────────

  it('returns full task details including the resolved form schema', async () => {
    const jsonSchema = {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
    };
    const { taskId, formId } = await seedTenantTaskWithForm(jsonSchema);

    const details = await getTaskDetailsForApi(ctx.user, tenantId, taskId);

    expect(details.taskId).toBe(taskId);
    expect(details.title).toBe('Tenant task');
    expect(details.formId).toBe(formId);
    expect(details.formSchema).toBeTruthy();
    expect(details.formSchema!.jsonSchema).toMatchObject({ type: 'object' });
  });

  it('throws when the task does not exist', async () => {
    await expect(getTaskDetailsForApi(ctx.user, tenantId, uuidv4())).rejects.toThrow(/not found/i);
  });

  // ── submitTaskFormForApi (validation failure path) ───────────────────────────

  it('rejects a form submission whose data violates the form schema', async () => {
    // Schema requires `reason`; submit empty data → FormRegistry.validateFormData fails.
    const jsonSchema = {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
    };
    const { taskId } = await seedTenantTaskWithForm(jsonSchema);

    await expect(
      submitTaskFormForApi(ctx.user, tenantId, { taskId, formData: {} }),
    ).rejects.toThrow(/validation failed/i);

    // The task must remain not-completed since submission was rejected.
    const row = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).first();
    expect(row.status).toBe(WorkflowTaskStatus.PENDING);
  });

  // ── claim / unclaim round-trip ───────────────────────────────────────────────
  // `WorkflowTaskModel.updateTaskStatus(CLAIMED)` writes `claimed_at`/`claimed_by`; the
  // 2025-05-11 consolidation migration had dropped those columns, and
  // 20260626120000_readd_claimed_columns_to_workflow_tasks restores them.
  it('claims then unclaims a task', async () => {
    const taskId = await seedSystemTask({ title: 'Claimable' });

    await claimTaskForApi(ctx.user, tenantId, taskId);
    let row = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).first();
    expect(row.status).toBe(WorkflowTaskStatus.CLAIMED);
    expect(row.claimed_by).toBe(userId);

    await unclaimTaskForApi(ctx.user, tenantId, taskId);
    row = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).first();
    expect(row.status).toBe(WorkflowTaskStatus.PENDING);
  });

  // ── Access rule ──────────────────────────────────────────────────────────────
  // A task id is not a capability: every read and write applies the same rule.
  describe('access rule', () => {
    const ALL_STATUSES = [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED, WorkflowTaskStatus.COMPLETED];

    let adminRole = '';
    let admin: IUserWithRoles;
    let tech: IUserWithRoles;
    let listed: IUserWithRoles;
    let client: IUserWithRoles;

    beforeEach(async () => {
      adminRole = await createRole(ctx.db, tenantId);
      admin = await createActor(ctx.db, tenantId, { roleIds: [adminRole] });
      tech = await createActor(ctx.db, tenantId);
      listed = await createActor(ctx.db, tenantId);
      // Deliberately holds the role too: a client is refused whatever the assignment says.
      client = await createActor(ctx.db, tenantId, { userType: 'client', roleIds: [adminRole] });
    });

    const seed = (options: Parameters<typeof seedWorkflowTask>[2]) => seedWorkflowTask(ctx.db, tenantId, options);

    function asSessionUser(user: IUserWithRoles) {
      vi.mocked(getCurrentUser).mockResolvedValue(user as any);
    }

    type Operation = (user: IUserWithRoles, taskId: string, principal?: string) => Promise<unknown>;

    const operations: Record<string, Operation> = {
      read: (user, taskId, principal) => (getTaskDetailsForApi as any)(user, tenantId, taskId, principal),
      submit: (user, taskId, principal) =>
        (submitTaskFormForApi as any)(user, tenantId, { taskId, formData: {} }, principal),
      claim: (user, taskId, principal) => (claimTaskForApi as any)(user, tenantId, taskId, principal),
      unclaim: (user, taskId, principal) => (unclaimTaskForApi as any)(user, tenantId, taskId, principal),
      dismiss: (user, taskId) => (asSessionUser(user), dismissTask(taskId)),
      hide: (user, taskId) => (asSessionUser(user), hideTask(taskId)),
      unhide: (user, taskId) => (asSessionUser(user), unhideTask(taskId)),
    };

    const failureMessage = async (run: Promise<unknown>): Promise<string | null> =>
      run.then(() => null, (error: Error) => error.message);

    /** Refused exactly like a random id, leaving the row and its history alone. */
    async function expectRefused(name: string, user: IUserWithRoles, taskId: string, principal?: string) {
      const before = await snapshotTask(ctx.db, tenantId, taskId);
      const randomId = uuidv4();
      const forTask = await failureMessage(operations[name](user, taskId, principal));
      const forRandom = await failureMessage(operations[name](user, randomId, principal));
      const after = await snapshotTask(ctx.db, tenantId, taskId);
      expect.soft(forTask, `${name} must be refused`).toBe(`Task with ID ${taskId} not found`);
      expect.soft(forRandom, `${name} of a random id`).toBe(`Task with ID ${randomId} not found`);
      expect.soft(after, `${name} must not change the task`).toEqual(before);
    }

    for (const name of ['read', 'submit', 'claim', 'dismiss', 'hide', 'unhide']) {
      it(`refuses ${name} of an Admin-role task to a non-admin`, async () => {
        await expectRefused(name, tech, await seed({ roles: [adminRole] }));
      });

      it(`refuses ${name} of a task assigned to another user`, async () => {
        await expectRefused(name, tech, await seed({ users: [listed.user_id] }));
      });
    }

    for (const [label, assignment] of [
      ['directly assigned', () => ({ users: [client.user_id] })],
      ['role-matched', () => ({ roles: [adminRole] })],
      ['unassigned', () => ({})],
    ] as const) {
      it(`gives a client user nothing for a ${label} task`, async () => {
        const taskId = await seed(assignment());
        for (const name of ['read', 'submit', 'claim', 'dismiss', 'hide', 'unhide']) {
          await expectRefused(name, client, taskId);
        }
        const list = await getUserTasksForApi(client, tenantId, { status: ALL_STATUSES });
        expect(list.tasks).toEqual([]);
        expect(list.total).toBe(0);
      });
    }

    it('refuses an outsider claim, and a stale claimed_by grants nothing', async () => {
      const taskId = await seed({ roles: [adminRole] });
      await expectRefused('claim', tech, taskId);

      // Claims taken before the fix, both still claimed and released.
      for (const status of [WorkflowTaskStatus.CLAIMED, WorkflowTaskStatus.PENDING]) {
        const stale = await seed({ roles: [adminRole], status, claimedBy: tech.user_id });
        await expectRefused('read', tech, stale);
        await expectRefused('submit', tech, stale);
        await expectRefused('unclaim', tech, stale);
        const list = await getUserTasksForApi(tech, tenantId, { status: ALL_STATUSES });
        expect(list.tasks.map((t) => t.taskId)).not.toContain(stale);
      }
    });

    it('keeps the first response when a task is submitted twice', async () => {
      const taskId = await seed({ users: [listed.user_id] });
      await submitTaskFormForApi(listed, tenantId, { taskId, formData: { answer: 'first' } });
      const before = await snapshotTask(ctx.db, tenantId, taskId);

      await expect(
        submitTaskFormForApi(listed, tenantId, { taskId, formData: { answer: 'second' } }),
      ).rejects.toThrow(/cannot be completed/);
      expect(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);
      expect(before.task.response_data).toEqual({ answer: 'first' });
      expect(before.task.completed_by).toBe(listed.user_id);
    });

    it('refuses dismiss and claim on a closed task without changing it', async () => {
      const taskId = await seed({ users: [listed.user_id], status: 'cancelled' });
      const before = await snapshotTask(ctx.db, tenantId, taskId);
      asSessionUser(listed);
      await expect(dismissTask(taskId)).rejects.toThrow(/cannot be dismissed/);
      await expect(claimTaskForApi(listed, tenantId, taskId)).rejects.toThrow(/cannot be claimed/);
      await expect(
        submitTaskFormForApi(listed, tenantId, { taskId, formData: {} }),
      ).rejects.toThrow(/cannot be completed/);
      expect(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);
    });

    it('requires an acting principal to hold the role of a role-assigned task', async () => {
      const without = await createActor(ctx.db, tenantId);
      const inactive = await createActor(ctx.db, tenantId, { roleIds: [adminRole], inactive: true });
      const withRole = await createActor(ctx.db, tenantId, { roleIds: [adminRole] });
      const taskId = await seed({ roles: [adminRole] });

      for (const principal of [without.user_id, inactive.user_id, uuidv4()]) {
        for (const name of ['read', 'submit', 'claim']) {
          await expectRefused(name, admin, taskId, principal);
        }
        const list = await (getUserTasksForApi as any)(admin, tenantId, { status: ALL_STATUSES }, principal);
        expect(list.tasks.map((t: any) => t.taskId)).not.toContain(taskId);
      }

      await expect(operations.read(admin, taskId, withRole.user_id)).resolves.toMatchObject({ taskId });
    });

    it('lets the effective user decide for direct and unassigned tasks under act-as', async () => {
      const principal = await createActor(ctx.db, tenantId);
      for (const taskId of [await seed({ users: [listed.user_id] }), await seed({})]) {
        await expect(operations.read(listed, taskId, principal.user_id)).resolves.toMatchObject({ taskId });
      }
    });

    it('treats a service principal using its own key as an eligible caller', async () => {
      const service = { ...tech, user_type: 'service' } as unknown as IUserWithRoles;
      await expect(operations.read(service, await seed({}))).resolves.toBeTruthy();
      await expect(operations.read(service, await seed({ roles: [adminRole] }))).rejects.toThrow(/not found/);
    });

    it('allows an MSP Admin to read and submit an Admin-role task', async () => {
      const taskId = await seed({ roles: [adminRole] });
      await expect(getTaskDetailsForApi(admin, tenantId, taskId)).resolves.toMatchObject({ taskId });
      await expect(submitTaskFormForApi(admin, tenantId, { taskId, formData: {} })).resolves.toEqual({ success: true });
    });

    it('allows a directly assigned user to read and submit', async () => {
      const taskId = await seed({ users: [listed.user_id] });
      await expect(getTaskDetailsForApi(listed, tenantId, taskId)).resolves.toMatchObject({ taskId });
      await expect(submitTaskFormForApi(listed, tenantId, { taskId, formData: {} })).resolves.toEqual({ success: true });
    });

    it('lets another eligible user complete an assigned task someone has claimed', async () => {
      const taskId = await seed({ roles: [adminRole], status: 'claimed', claimedBy: tech.user_id });
      await expect(submitTaskFormForApi(admin, tenantId, { taskId, formData: {} })).resolves.toEqual({ success: true });
    });

    it('allows an internal user to claim, release and submit an unassigned task', async () => {
      const taskId = await seed({ users: [], roles: [] });
      await claimTaskForApi(tech, tenantId, taskId);
      await unclaimTaskForApi(tech, tenantId, taskId);
      await claimTaskForApi(tech, tenantId, taskId);
      await expect(submitTaskFormForApi(tech, tenantId, { taskId, formData: {} })).resolves.toEqual({ success: true });
    });

    it('clears the claim on release and records who completed the task', async () => {
      const taskId = await seed({});
      await claimTaskForApi(tech, tenantId, taskId);
      await expect(getTaskDetailsForApi(listed, tenantId, taskId)).rejects.toThrow(/not found/);
      await unclaimTaskForApi(tech, tenantId, taskId);
      const released = await snapshotTask(ctx.db, tenantId, taskId);
      expect(released.task.claimed_by).toBeNull();
      expect(released.task.claimed_at).toBeNull();

      await submitTaskFormForApi(tech, tenantId, { taskId, formData: {} });
      await expect(getTaskDetailsForApi(tech, tenantId, taskId)).resolves.toMatchObject({ completedBy: tech.user_id });
      await expect(getTaskDetailsForApi(listed, tenantId, taskId)).rejects.toThrow(/not found/);
    });

    it('lists exactly the tasks it lets the caller open, across the full matrix', async () => {
      const assignments = {
        direct: { users: [listed.user_id] },
        role: { roles: [adminRole] },
        directAndRole: { users: [listed.user_id], roles: [adminRole] },
        clientListed: { users: [client.user_id] },
        unassignedNull: {},
        unassignedEmpty: { users: [], roles: [] },
      };
      const states = {
        pending: {},
        pendingStaleClaim: { claimedBy: tech.user_id },
        claimedByTech: { status: 'claimed', claimedBy: tech.user_id },
        completedByTech: { status: 'completed', completedBy: tech.user_id },
      };
      const without = await createActor(ctx.db, tenantId);
      const actors: Record<string, { user: IUserWithRoles; as: string; principal?: string }> = {
        admin: { user: admin, as: 'admin' },
        adminViaOutsider: { user: admin, as: 'admin', principal: without.user_id },
        tech: { user: tech, as: 'tech' },
        listed: { user: listed, as: 'listed' },
        client: { user: client, as: 'client' },
      };
      const eligible: Record<string, string[]> = {
        direct: ['listed'],
        role: ['admin'],
        directAndRole: ['listed', 'admin'],
        clientListed: [],
      };
      const unassigned: Record<string, string[]> = {
        pending: ['admin', 'tech', 'listed'],
        pendingStaleClaim: ['admin', 'tech', 'listed'],
        claimedByTech: ['tech'],
        completedByTech: ['tech'],
      };

      const rows: { label: string; taskId: string; allowed: string[] }[] = [];
      for (const [assignment, assigned] of Object.entries(assignments)) {
        for (const [state, stateOptions] of Object.entries(states)) {
          rows.push({
            label: `${assignment}/${state}`,
            taskId: await seed({ ...assigned, ...stateOptions }),
            allowed: eligible[assignment] ?? unassigned[state],
          });
        }
      }

      for (const [actorName, { user, as, principal }] of Object.entries(actors)) {
        const expected = rows
          .filter((row) => row.allowed.includes(as))
          // A principal without the role cannot borrow it from the user it acts as.
          .filter((row) => !(principal && row.label.match(/^(role|directAndRole)\//)))
          .map((row) => row.label)
          .sort();
        const list = await (getUserTasksForApi as any)(user, tenantId, { status: ALL_STATUSES, pageSize: 100 }, principal);
        const listedIds = new Set(list.tasks.map((t: any) => t.taskId));
        const inList = rows.filter((row) => listedIds.has(row.taskId)).map((row) => row.label).sort();
        const opened: string[] = [];
        for (const row of rows) {
          if ((await failureMessage(operations.read(user, row.taskId, principal))) === null) {
            opened.push(row.label);
          }
        }
        expect.soft(inList, `list for ${actorName}`).toEqual(expected);
        expect.soft(opened.sort(), `detail for ${actorName}`).toEqual(expected);
      }
    });
  });
});
