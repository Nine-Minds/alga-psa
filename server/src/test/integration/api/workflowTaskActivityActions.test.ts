/**
 * The `@alga-psa/user-activities` session actions write `workflow_tasks` without going
 * through the inbox cores, so each must apply the same access rule. Real Postgres.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { IUserWithRoles } from '@alga-psa/types';
import { ActivityType } from '@alga-psa/types';

import { TestContext } from '../../../../test-utils/testContext';
import { createActor, createRole, seedWorkflowTask, snapshotTask } from '../../helpers/workflowTaskAccessFixtures';

const dbRef = vi.hoisted(() => ({ db: null as any, tenant: '' }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: dbRef.db, tenant: dbRef.tenant })),
    getConnection: vi.fn(async () => dbRef.db),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { getCurrentUser } from '@alga-psa/auth';
import * as taskActions from '../../../../../packages/user-activities/src/actions/workflowTaskActions';
import {
  updateActivityStatus,
  updateActivityStatusById,
  updateActivityPriority,
  reassignActivity,
} from '../../../../../packages/user-activities/src/actions/activityStatusActions';

import { fetchWorkflowTaskActivities } from '../../../../../ee/server/src/user-activities/workflowTasks.server';

const { fetchTaskFormData, cancelWorkflowTask, reassignWorkflowTask } = taskActions;
const TYPE = ActivityType.WORKFLOW_TASK;

describe('user-activities workflow task actions', () => {
  const testHelpers = TestContext.createHelpers();
  let ctx: TestContext;
  let tenantId = '';
  let adminRole = '';
  let admin: IUserWithRoles;
  let outsider: IUserWithRoles;
  let listed: IUserWithRoles;
  let client: IUserWithRoles;

  beforeAll(async () => {
    ctx = await testHelpers.beforeAll({ cleanupTables: ['workflow_task_history', 'workflow_tasks'] });
  }, 120_000);

  afterAll(async () => {
    await testHelpers.afterAll();
  });

  beforeEach(async () => {
    ctx = await testHelpers.beforeEach();
    tenantId = ctx.tenantId;
    dbRef.db = ctx.db;
    dbRef.tenant = tenantId;
    adminRole = await createRole(ctx.db, tenantId);
    admin = await createActor(ctx.db, tenantId, { roleIds: [adminRole] });
    outsider = await createActor(ctx.db, tenantId);
    listed = await createActor(ctx.db, tenantId);
    client = await createActor(ctx.db, tenantId, { userType: 'client', roleIds: [adminRole] });
  });

  afterEach(async () => {
    await testHelpers.afterEach();
  });

  const seed = (options: Parameters<typeof seedWorkflowTask>[2]) => seedWorkflowTask(ctx.db, tenantId, options);
  const row = (taskId: string) => ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).first();
  const as = (user: IUserWithRoles) => vi.mocked(getCurrentUser).mockResolvedValue(user as any);

  const actions: Record<string, (taskId: string) => Promise<unknown>> = {
    fetchTaskFormData: (id) => fetchTaskFormData(id),
    cancelWorkflowTask: (id) => cancelWorkflowTask(id),
    reassignWorkflowTask: (id) => reassignWorkflowTask(id, listed.user_id),
    updateActivityStatus: (id) => updateActivityStatus(id, TYPE, 'completed'),
    updateActivityStatusById: (id) => updateActivityStatusById(id, TYPE, 'cancelled'),
    updateActivityPriority: (id) => updateActivityPriority(id, TYPE, 'high'),
    reassignActivity: (id) => reassignActivity(id, TYPE, listed.user_id),
  };

  for (const [name, action] of Object.entries(actions)) {
    it(`${name} refuses outsiders and client users without changing the task`, async () => {
      const taskId = await seed({ roles: [adminRole] });
      for (const caller of [outsider, client]) {
        as(caller);
        const before = await snapshotTask(ctx.db, tenantId, taskId);
        const randomId = uuidv4();
        await expect.soft(action(taskId)).rejects.toThrow(`Task with ID ${taskId} not found`);
        await expect.soft(action(randomId)).rejects.toThrow(`Task with ID ${randomId} not found`);
        expect.soft(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);
      }
    });
  }

  it('the EE activity feed gives a client user no tasks, whether listed or holding the role', async () => {
    const listedClient = await seed({ users: [client.user_id] });
    const roleTask = await seed({ roles: [adminRole] });

    await expect(fetchWorkflowTaskActivities(client.user_id, tenantId, {})).resolves.toEqual([]);

    const forAdmin = await fetchWorkflowTaskActivities(admin.user_id, tenantId, {});
    expect(forAdmin.map((activity) => activity.id)).toEqual([roleTask]);
    expect(forAdmin.map((activity) => activity.id)).not.toContain(listedClient);
  });

  it('fetchTaskFormData returns the context to an eligible user', async () => {
    const taskId = await seed({ roles: [adminRole] });
    as(admin);
    await expect(fetchTaskFormData(taskId)).resolves.toEqual({ secret: 'context' });
  });

  it('no longer exposes the unvalidated submitTaskForm duplicate', () => {
    expect((taskActions as Record<string, unknown>).submitTaskForm).toBeUndefined();
  });

  it('cancelWorkflowTask cancels an open task and refuses a closed one', async () => {
    const taskId = await seed({ users: [listed.user_id] });
    as(listed);
    await expect(cancelWorkflowTask(taskId)).resolves.toBe(true);
    expect((await row(taskId)).status).toBe('cancelled');

    const closed = await seed({ users: [listed.user_id], status: 'completed' });
    const before = await snapshotTask(ctx.db, tenantId, closed);
    await expect(cancelWorkflowTask(closed)).rejects.toThrow(/cannot be cancelled/);
    expect(await snapshotTask(ctx.db, tenantId, closed)).toEqual(before);
  });

  it('reassignWorkflowTask and reassignActivity move a task to an internal user', async () => {
    as(admin);
    for (const reassign of [
      (id: string, to: string) => reassignWorkflowTask(id, to),
      (id: string, to: string) => reassignActivity(id, TYPE, to),
    ]) {
      const taskId = await seed({ roles: [adminRole] });
      await expect(reassign(taskId, listed.user_id)).resolves.toBe(true);
      expect((await row(taskId)).assigned_users).toEqual([listed.user_id]);
    }
  });

  it('refuses reassignment to a client, inactive or unknown user', async () => {
    const inactive = await createActor(ctx.db, tenantId, { inactive: true });
    const taskId = await seed({ roles: [adminRole] });
    as(admin);
    const before = await snapshotTask(ctx.db, tenantId, taskId);
    for (const assignee of [client.user_id, inactive.user_id, uuidv4()]) {
      await expect.soft(reassignWorkflowTask(taskId, assignee)).rejects.toThrow(/invalid assignee/i);
      await expect.soft(reassignActivity(taskId, TYPE, assignee)).rejects.toThrow(/invalid assignee/i);
    }
    expect(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);
  });

  it('the status actions complete or cancel an open task and record the completer', async () => {
    as(listed);
    for (const update of [updateActivityStatus, updateActivityStatusById]) {
      const completed = await seed({});
      await expect(update(completed, TYPE, 'completed')).resolves.toBe(true);
      expect(await row(completed)).toMatchObject({ status: 'completed', completed_by: listed.user_id });
      expect((await row(completed)).completed_at).not.toBeNull();

      const cancelled = await seed({ status: 'claimed', claimedBy: listed.user_id });
      await expect(update(cancelled, TYPE, 'cancelled')).resolves.toBe(true);
      expect((await row(cancelled)).status).toBe('cancelled');

      await expect(update(completed, TYPE, 'cancelled')).rejects.toThrow(/cannot be cancelled/);
      expect((await row(completed)).status).toBe('completed');
    }
  });

  it('the status actions accept only completed and cancelled', async () => {
    const taskId = await seed({ users: [listed.user_id] });
    as(listed);
    for (const status of ['pending', 'claimed', 'anything']) {
      await expect.soft(updateActivityStatus(taskId, TYPE, status)).rejects.toThrow(/invalid workflow task status/i);
      await expect.soft(updateActivityStatusById(taskId, TYPE, status)).rejects.toThrow(/invalid workflow task status/i);
    }
    expect((await row(taskId)).status).toBe('pending');
  });

  it('updateActivityPriority changes the priority for an eligible user', async () => {
    const taskId = await seed({ users: [listed.user_id] });
    as(listed);
    await expect(updateActivityPriority(taskId, TYPE, 'high')).resolves.toBe(true);
    expect((await row(taskId)).priority).toBe('high');
  });
});
