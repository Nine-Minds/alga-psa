/**
 * Accounting sync exceptions are inbox tasks assigned to a role. They must go to the MSP
 * Admin role, or no MSP user can open them under the task access rule. When that role cannot
 * be resolved they must not be left unassigned, which would open them to every internal user.
 * Real Postgres.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { TestContext } from '../../../../test-utils/testContext';
import { createActor, createRole, snapshotTask } from '../../helpers/workflowTaskAccessFixtures';

const dbRef = vi.hoisted(() => ({ db: null as any, tenant: '' }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: dbRef.db, tenant: dbRef.tenant })) };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { getCurrentUser } from '@alga-psa/auth';
import logger from '@alga-psa/core/logger';
import {
  claimTask,
  dismissTask,
  getTaskDetails,
  submitTaskForm,
} from '@alga-psa/workflows/actions/workflow-actions/taskInboxActions';
import { WorkflowTaskSyncExceptionService } from '../../../../../packages/billing/src/services/accountingSync/syncExceptionService';

const exception = {
  type: 'accounting_sync_drift' as const,
  entityType: 'invoice',
  entityId: 'invoice-1',
  title: 'Invoice drifted',
  context: { realm: 'realm-1' },
};

/**
 * The connection with the `roles` lookup rejecting in JavaScript. A real SQL error would
 * abort the test's transaction and hide what the service writes afterwards.
 */
function withFailingRoleLookup(db: any, failures = Infinity): any {
  let remaining = failures;
  return new Proxy(db, {
    apply(target, thisArg, args) {
      const builder = Reflect.apply(target, thisArg, args);
      if (String(args[0]) === 'roles' && remaining > 0) {
        remaining -= 1;
        builder.then = (onFulfilled: any, onRejected: any) =>
          Promise.reject(new Error('role lookup unavailable')).then(onFulfilled, onRejected);
      }
      return builder;
    },
  });
}

describe('accounting sync exception tasks', () => {
  const testHelpers = TestContext.createHelpers();
  let ctx: TestContext;
  let tenantId = '';
  let portalAdminRole = '';
  let mspAdminRole = '';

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
    await ctx.db('roles')
      .where({ tenant: tenantId })
      .where(function () {
        this.whereRaw("LOWER(role_name) = 'admin'").orWhere({ system_role_key: 'msp_admin' });
      })
      .update({
        role_name: ctx.db.raw("role_name || ' (seeded)'"),
        system_role_key: null,
      });
    // Client-portal role first: an unordered lookup by name alone picks it.
    portalAdminRole = await createRole(ctx.db, tenantId, 'Admin', true);
    mspAdminRole = await createRole(ctx.db, tenantId, 'Admin', false, 'msp_admin');
  });

  afterEach(async () => {
    await testHelpers.afterEach();
  });

  const service = () => new WorkflowTaskSyncExceptionService(ctx.db, tenantId);
  const onlyTask = async () => {
    const rows = await ctx.db('workflow_tasks').where({ tenant: tenantId });
    expect(rows).toHaveLength(1);
    return rows[0];
  };

  it('assigns a new exception to the MSP Admin role', async () => {
    await service().createOrUpdate(exception);
    expect((await onlyTask()).assigned_roles).toEqual([mspAdminRole]);
  });

  it('repairs the assignment when an open exception recurs', async () => {
    await service().createOrUpdate(exception);
    await ctx.db('workflow_tasks')
      .where({ tenant: tenantId })
      .update({ assigned_roles: JSON.stringify([portalAdminRole]) });

    await expect(service().createOrUpdate(exception)).resolves.toEqual({ created: false });
    expect((await onlyTask()).assigned_roles).toEqual([mspAdminRole]);
  });

  it('cannot be removed from the open count by a non-admin', async () => {
    await service().createOrUpdate(exception);
    const { task_id: taskId } = await onlyTask();
    const outsider = await createActor(ctx.db, tenantId);
    vi.mocked(getCurrentUser).mockResolvedValue(outsider as any);
    const before = await snapshotTask(ctx.db, tenantId, taskId);

    await expect(dismissTask(taskId)).rejects.toThrow(/not found/i);

    expect(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);
    await expect(service().countOpen()).resolves.toBe(1);
  });

  const allTasks = () => ctx.db('workflow_tasks').where({ tenant: tenantId });
  const removeMspAdminRole = () => ctx.db('roles')
    .where({ tenant: tenantId, role_id: mspAdminRole })
    .update({ system_role_key: null });
  const restoreMspAdminRole = () => ctx.db('roles')
    .where({ tenant: tenantId, role_id: mspAdminRole })
    .update({ system_role_key: 'msp_admin' });

  /** A non-admin internal user can neither read nor change the task, and it stays open. */
  async function expectClosedToNonAdmin(taskId: string) {
    const outsider = await createActor(ctx.db, tenantId);
    vi.mocked(getCurrentUser).mockResolvedValue(outsider as any);
    const before = await snapshotTask(ctx.db, tenantId, taskId);

    await expect(getTaskDetails(taskId)).rejects.toThrow(/not found/i);
    await expect(claimTask(taskId)).rejects.toThrow(/not found/i);
    await expect(submitTaskForm({ taskId, formData: {} })).rejects.toThrow(/not found/i);
    await expect(dismissTask(taskId)).rejects.toThrow(/not found/i);

    expect(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);
    await expect(service().countOpen()).resolves.toBe(1);
  }

  const unresolved = [
    {
      name: 'the role is missing',
      cause: /no MSP Admin role/i,
      arrange: async () => {
        await removeMspAdminRole();
        return service();
      },
    },
    {
      name: 'the role lookup fails',
      cause: /role lookup unavailable/,
      arrange: async () => new WorkflowTaskSyncExceptionService(withFailingRoleLookup(ctx.db), tenantId),
    },
  ];

  describe.each(unresolved)('when $name', ({ arrange, cause }) => {
    it('files a new exception closed to non-admins and logs an error', async () => {
      const unresolvedService = await arrange();
      const errorLog = vi.spyOn(logger, 'error');

      await expect(unresolvedService.createOrUpdate({
        ...exception,
        context: { realm: 'realm-1', secret: 'not-for-logs' },
      })).resolves.toEqual({ created: true });

      expect(errorLog).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        tenantId,
        type: exception.type,
        entityType: exception.entityType,
        entityId: exception.entityId,
        cause: expect.stringMatching(cause),
      }));
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('not-for-logs');
      errorLog.mockRestore();

      await expectClosedToNonAdmin((await onlyTask()).task_id);
    });

    it.each([
      ['SQL NULL', null],
      ['JSON null', 'null'],
      ['an empty array', '[]'],
    ])('closes an existing exception whose roles are %s', async (_label, roles) => {
      await service().createOrUpdate(exception);
      await allTasks().update({ assigned_roles: roles });
      const unresolvedService = await arrange();

      await expect(unresolvedService.createOrUpdate(exception)).resolves.toEqual({ created: false });

      await expectClosedToNonAdmin((await onlyTask()).task_id);
    });
  });

  it('closes an exception assigned to another role when the Admin role is missing', async () => {
    await service().createOrUpdate(exception);
    await allTasks().update({ assigned_roles: JSON.stringify([portalAdminRole]) });
    await removeMspAdminRole();

    await service().createOrUpdate(exception);

    const task = await onlyTask();
    expect(task.assigned_roles).toHaveLength(1);
    expect(task.assigned_roles).not.toContain(portalAdminRole);
    await expectClosedToNonAdmin(task.task_id);
  });

  it('keeps the assignment when the lookup fails for an assigned exception', async () => {
    await service().createOrUpdate(exception);
    const failing = new WorkflowTaskSyncExceptionService(withFailingRoleLookup(ctx.db), tenantId);

    await failing.createOrUpdate({ ...exception, title: 'Drifted again' });

    const task = await onlyTask();
    expect(task.assigned_roles).toEqual([mspAdminRole]);
    expect(task.context_data.message).toBe('Drifted again');
  });

  it.each(unresolved)('hands the exception to Admins once the role resolves after $name', async ({ name }) => {
    // One service throughout: an unresolved role must not be remembered.
    const missing = name === 'the role is missing';
    if (missing) await removeMspAdminRole();
    const recovering = new WorkflowTaskSyncExceptionService(
      missing ? ctx.db : withFailingRoleLookup(ctx.db, 1),
      tenantId,
    );
    await recovering.createOrUpdate(exception);
    expect((await onlyTask()).assigned_roles).not.toEqual([mspAdminRole]);
    if (missing) await restoreMspAdminRole();

    await expect(recovering.createOrUpdate(exception)).resolves.toEqual({ created: false });

    const task = await onlyTask();
    expect(task.assigned_roles).toEqual([mspAdminRole]);
    const admin = await createActor(ctx.db, tenantId, { roleIds: [mspAdminRole] });
    vi.mocked(getCurrentUser).mockResolvedValue(admin as any);
    await expect(getTaskDetails(task.task_id)).resolves.toMatchObject({ taskId: task.task_id });
  });

  describe('a claimed exception', () => {
    beforeEach(async () => {
      await service().createOrUpdate(exception);
      const claimant = await createActor(ctx.db, tenantId);
      await allTasks().update({
        status: 'claimed',
        claimed_by: claimant.user_id,
        assigned_roles: JSON.stringify([portalAdminRole]),
      });
    });

    it('is repaired on recurrence instead of being filed again', async () => {
      await expect(service().createOrUpdate(exception)).resolves.toEqual({ created: false });
      expect((await onlyTask()).assigned_roles).toEqual([mspAdminRole]);
    });

    it('is counted as open', async () => {
      await expect(service().countOpen()).resolves.toBe(1);
    });

    it('is closed by resolve', async () => {
      await service().resolve(exception.type, exception.entityType, exception.entityId);
      expect((await onlyTask()).status).toBe('completed');
    });
  });

  it('updates every open row left for one entity', async () => {
    await service().createOrUpdate(exception);
    const first = await onlyTask();
    await ctx.db('workflow_tasks').insert({
      ...first,
      task_id: uuidv4(),
      status: 'claimed',
      assigned_roles: JSON.stringify([portalAdminRole]),
      context_data: JSON.stringify(first.context_data),
    });
    await allTasks().where({ task_id: first.task_id })
      .update({ assigned_roles: JSON.stringify([portalAdminRole]) });

    await expect(service().createOrUpdate(exception)).resolves.toEqual({ created: false });

    const rows = await allTasks();
    expect(rows.map((row: any) => row.assigned_roles)).toEqual([[mspAdminRole], [mspAdminRole]]);
  });

  /** Accumulates evidence across occurrences, as the accounting reconciliation caller does. */
  const appendEvidence = (previous: Record<string, unknown>, incoming: Record<string, unknown>) => ({
    ...previous,
    ...incoming,
    evidence: [...(previous.evidence as string[]), ...(incoming.evidence as string[])],
  });
  const withEvidence = (...evidence: string[]) => ({ ...exception, context: { realm: 'realm-1', evidence } });

  it('merges the incoming context into an open exception', async () => {
    await service().createOrUpdate(withEvidence('first'), appendEvidence);

    await expect(service().createOrUpdate(withEvidence('second'), appendEvidence))
      .resolves.toEqual({ created: false });

    expect((await onlyTask()).context_data.evidence).toEqual(['first', 'second']);
  });

  it('merges each open row with its own context and repairs its role', async () => {
    await service().createOrUpdate(withEvidence('pending-row'));
    const first = await onlyTask();
    const secondId = uuidv4();
    await ctx.db('workflow_tasks').insert({
      ...first,
      task_id: secondId,
      status: 'claimed',
      assigned_roles: JSON.stringify(first.assigned_roles),
      context_data: JSON.stringify({ ...first.context_data, evidence: ['claimed-row'] }),
    });
    await allTasks().update({ assigned_roles: JSON.stringify([portalAdminRole]) });

    await service().createOrUpdate(withEvidence('incoming'), appendEvidence);

    const rows = new Map((await allTasks()).map((row: any) => [row.task_id, row]));
    expect(rows.size).toBe(2);
    expect(rows.get(first.task_id)).toMatchObject({
      status: 'pending',
      assigned_roles: [mspAdminRole],
      context_data: { evidence: ['pending-row', 'incoming'] },
    });
    expect(rows.get(secondId)).toMatchObject({
      status: 'claimed',
      assigned_roles: [mspAdminRole],
      context_data: { evidence: ['claimed-row', 'incoming'] },
    });
  });

  it('resolves the context of a claimed exception', async () => {
    await service().createOrUpdate(withEvidence('first', 'second'));
    const claimant = await createActor(ctx.db, tenantId);
    await allTasks().update({ status: 'claimed', claimed_by: claimant.user_id });
    const settle = (complete: boolean, evidence: string[]) =>
      service().resolve(exception.type, exception.entityType, exception.entityId, (current) => ({
        complete,
        context: { ...current, evidence },
      }));

    await settle(false, ['second']);
    expect(await onlyTask()).toMatchObject({ status: 'claimed', context_data: { evidence: ['second'] } });

    await settle(true, []);
    expect(await onlyTask()).toMatchObject({ status: 'completed', context_data: { evidence: [] } });
  });
});
