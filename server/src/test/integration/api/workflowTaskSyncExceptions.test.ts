/**
 * Accounting sync exceptions are inbox tasks assigned to a role. They must go to the MSP
 * Admin role, or no MSP user can open them under the task access rule. Real Postgres.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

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
import { dismissTask } from '@alga-psa/workflows/actions/workflow-actions/taskInboxActions';
import { WorkflowTaskSyncExceptionService } from '../../../../../packages/billing/src/services/accountingSync/syncExceptionService';

const exception = {
  type: 'accounting_sync_drift' as const,
  entityType: 'invoice',
  entityId: 'invoice-1',
  title: 'Invoice drifted',
  context: { realm: 'realm-1' },
};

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
      .whereRaw("LOWER(role_name) = 'admin'")
      .update({ role_name: ctx.db.raw("role_name || ' (seeded)'") });
    // Client-portal role first: an unordered lookup by name alone picks it.
    portalAdminRole = await createRole(ctx.db, tenantId, 'Admin', true);
    mspAdminRole = await createRole(ctx.db, tenantId, 'Admin');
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
});
