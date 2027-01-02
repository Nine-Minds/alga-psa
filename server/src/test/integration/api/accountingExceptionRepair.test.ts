/**
 * Real-Postgres integration tests for restoring missing accounting sync exception tasks
 * to the MSP Admin inbox (T1–T17).
 *
 * Visibility and authorization are verified through the real inbox functions
 * (`getUserTasksForApi`, `getTaskDetailsForApi`, `claimTaskForApi`, `submitTaskFormForApi`,
 * `dismissTask`), never solely by reading `assigned_roles`.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import type { IUserWithRoles } from '@alga-psa/types';

import { TestContext } from '../../../../test-utils/testContext';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant } from '../../../../test-utils/testDataFactory';
import { createActor, createRole, seedWorkflowTask, snapshotTask } from '../../helpers/workflowTaskAccessFixtures';

const dbRef = vi.hoisted(() => ({ db: null as any, tenant: '' }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: dbRef.db, tenant: tenant ?? dbRef.tenant })),
    getConnection: vi.fn(async () => dbRef.db),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const publisherMocks = vi.hoisted(() => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus/publishers', () => publisherMocks);

const notificationMocks = vi.hoisted(() => ({
  createNotificationFromTemplateInternal: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => notificationMocks);

import { getCurrentUser } from '@alga-psa/auth';
import {
  getUserTasksForApi,
  getTaskDetailsForApi,
  claimTaskForApi,
  submitTaskFormForApi,
} from '@alga-psa/workflows/actions/workflow-actions/taskInboxCore';
import { dismissTask } from '@alga-psa/workflows/actions/workflow-actions/taskInboxActions';
import {
  WorkflowTaskSyncExceptionService,
  SEALED_ROLE_ID,
} from '../../../../../packages/billing/src/services/accountingSync/syncExceptionService';
import { findAdminUserIds } from '../../../../../packages/billing/src/services/accountingSync/syncNotificationService';
import { repairTenant } from '../../../../../packages/billing/src/services/accountingSync/repairExceptionAssignments';
import type { SyncExceptionType } from '../../../../../packages/billing/src/services/accountingSync/syncExceptions.types';

async function seedExceptionTask(
  db: Knex,
  tenant: string,
  options: {
    taskId?: string;
    taskType?: SyncExceptionType;
    entityType?: string;
    entityId?: string;
    title?: string;
    status?: string;
    assignedRoles?: string[] | null | 'json-null';
    assignedUsers?: string[] | null;
    claimedBy?: string | null;
    claimedAt?: Date | string | null;
    isHidden?: boolean;
  } = {},
): Promise<string> {
  const taskId = options.taskId ?? uuidv4();
  const entityType = options.entityType ?? 'payment';
  const entityId = options.entityId ?? `pay-${taskId.slice(0, 8)}`;
  const taskType = options.taskType ?? 'accounting_sync_unmapped_payment';
  const title = options.title ?? `Synthetic exception ${entityId}`;

  const assignedRolesVal =
    options.assignedRoles === 'json-null'
      ? 'null'
      : options.assignedRoles === undefined || options.assignedRoles === null
        ? null
        : JSON.stringify(options.assignedRoles);

  await db('workflow_tasks').insert({
    task_id: taskId,
    tenant,
    execution_id: uuidv4(),
    task_definition_type: 'system',
    system_task_definition_task_type: taskType,
    title,
    description: 'Synthetic test exception',
    status: options.status ?? 'pending',
    priority: 'medium',
    assigned_roles: assignedRolesVal,
    assigned_users: options.assignedUsers ? JSON.stringify(options.assignedUsers) : null,
    claimed_by: options.claimedBy ?? null,
    claimed_at: options.claimedAt ?? null,
    is_hidden: options.isHidden ?? false,
    context_data: JSON.stringify({
      dedupe_key: `${entityType}:${entityId}`,
      entity_type: entityType,
      entity_id: entityId,
      message: title,
      realm: 'synthetic-realm',
      secret_marker: 'do-not-expose-in-report',
    }),
  });
  return taskId;
}

async function clearSeededAdminRoles(db: Knex, tenant: string): Promise<void> {
  await db('roles')
    .where({ tenant })
    .where(function () {
      this.whereRaw("LOWER(role_name) = 'admin'").orWhere({ system_role_key: 'msp_admin' });
    })
    .update({
      role_name: db.raw("role_name || ' (seeded)'"),
      system_role_key: null,
    });
}

async function runInSavepoint<T>(db: Knex, fn: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  return await db.transaction(fn);
}

describe('accounting sync exception assignment repair (T1–T15)', () => {
  const testHelpers = TestContext.createHelpers();
  let ctx: TestContext;
  let tenantId = '';
  let portalAdminRole = '';
  let mspAdminRole = '';
  let mspAdmin: IUserWithRoles;

  beforeAll(async () => {
    ctx = await testHelpers.beforeAll({
      cleanupTables: ['audit_logs', 'workflow_task_history', 'workflow_tasks'],
    });
  }, 120_000);

  afterAll(async () => {
    await testHelpers.afterAll();
  });

  beforeEach(async () => {
    ctx = await testHelpers.beforeEach();
    tenantId = ctx.tenantId;
    dbRef.db = ctx.db;
    dbRef.tenant = tenantId;

    vi.clearAllMocks();
    await clearSeededAdminRoles(ctx.db, tenantId);
    // Client-portal role inserted first to reproduce unordered name-lookup ambiguity.
    portalAdminRole = await createRole(ctx.db, tenantId, 'Admin', true);
    mspAdminRole = await createRole(ctx.db, tenantId, 'Admin', false, 'msp_admin');
    mspAdmin = await createActor(ctx.db, tenantId, { roleIds: [mspAdminRole] });
  });

  afterEach(async () => {
    await testHelpers.afterEach();
  });

  async function seedFourUnmappedPayments(): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      ids.push(
        await seedExceptionTask(ctx.db, tenantId, {
          taskType: 'accounting_sync_unmapped_payment',
          entityType: 'payment',
          entityId: `ext-pay-${i}`,
          title: `Unmapped payment #${i}`,
          assignedRoles: [portalAdminRole],
        }),
      );
    }
    return ids;
  }

  it('T1: previews cleanly without mutating, then restores 4 portal-assigned exceptions to the MSP Admin inbox', async () => {
    const taskIds = await seedFourUnmappedPayments();
    const svc = new WorkflowTaskSyncExceptionService(ctx.db, tenantId);

    // Before repair: countOpen is 4, but MSP Admin sees 0 and cannot open any.
    await expect(svc.countOpen()).resolves.toBe(4);
    await expect(getUserTasksForApi(mspAdmin, tenantId)).resolves.toMatchObject({ total: 0, tasks: [] });
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, taskIds[0])).rejects.toThrow(/not found/i);

    const beforeSnapshots = await Promise.all(taskIds.map((id) => snapshotTask(ctx.db, tenantId, id)));

    // Preview mode: reports 4 repairs and writes nothing.
    const preview = await runInSavepoint(ctx.db, (trx) => repairTenant(trx, { tenant: tenantId }));
    expect(preview).toMatchObject({
      tenant: tenantId,
      mode: 'preview',
      target_role_id: mspAdminRole,
      target_role_active_holders: 1,
      scanned: 4,
      keep: { total: 0 },
      repair: { total: 4, portal_admin: 4 },
      review: { total: 0 },
    });
    expect(JSON.stringify(preview)).not.toContain('Unmapped payment');
    expect(JSON.stringify(preview)).not.toContain('do-not-expose-in-report');

    const afterPreviewSnapshots = await Promise.all(taskIds.map((id) => snapshotTask(ctx.db, tenantId, id)));
    expect(afterPreviewSnapshots).toEqual(beforeSnapshots);
    const previewAudits = await ctx.db('audit_logs').where({ tenant: tenantId, table_name: 'workflow_tasks' });
    expect(previewAudits).toHaveLength(0);

    // Apply mode: restores all 4 tasks to MSP Admin inbox.
    const applied = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(applied).toMatchObject({
      mode: 'apply',
      repair: { total: 4, portal_admin: 4 },
      review: { total: 0 },
    });

    const inbox = await getUserTasksForApi(mspAdmin, tenantId);
    expect(inbox.total).toBe(4);
    expect(inbox.tasks.map((t) => t.taskId).sort()).toEqual([...taskIds].sort());

    for (const id of taskIds) {
      await expect(getTaskDetailsForApi(mspAdmin, tenantId, id)).resolves.toMatchObject({ taskId: id });
    }
  });

  it('T2: after repair, filing a new exception creates 1 task and the MSP Admin can open it', async () => {
    await seedFourUnmappedPayments();
    await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );

    const svc = new WorkflowTaskSyncExceptionService(ctx.db, tenantId);
    await expect(
      svc.createOrUpdate({
        type: 'accounting_sync_drift',
        entityType: 'invoice',
        entityId: 'inv-new-1',
        title: 'New synthetic drift',
        context: { realm: 'synthetic-realm' },
      }),
    ).resolves.toEqual({ created: true });

    await expect(svc.countOpen()).resolves.toBe(5);
    const inbox = await getUserTasksForApi(mspAdmin, tenantId);
    expect(inbox.total).toBe(5);
    const newTask = inbox.tasks.find((t) => t.title === 'New synthetic drift');
    expect(newTask).toBeDefined();
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, newTask!.taskId)).resolves.toMatchObject({
      taskId: newTask!.taskId,
    });
  });

  it('T3: after repair, recurring all 4 exceptions returns created=false each time and keeps 4 tasks', async () => {
    await seedFourUnmappedPayments();
    await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );

    const svc = new WorkflowTaskSyncExceptionService(ctx.db, tenantId);
    for (let i = 1; i <= 4; i++) {
      await expect(
        svc.createOrUpdate({
          type: 'accounting_sync_unmapped_payment',
          entityType: 'payment',
          entityId: `ext-pay-${i}`,
          title: `Unmapped payment #${i} (recurred)`,
          context: { realm: 'synthetic-realm' },
        }),
      ).resolves.toEqual({ created: false });
    }

    await expect(svc.countOpen()).resolves.toBe(4);
    const rows = await ctx.db('workflow_tasks').where({ tenant: tenantId });
    expect(rows).toHaveLength(4);
  });

  it('T4: second apply is idempotent and leaves tasks, history, and audit_logs identical', async () => {
    await seedFourUnmappedPayments();
    await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );

    const tasksAfterFirst = await ctx.db('workflow_tasks').where({ tenant: tenantId }).orderBy('task_id');
    const historyAfterFirst = await ctx.db('workflow_task_history').where({ tenant: tenantId }).orderBy('history_id');
    const auditsAfterFirst = await ctx.db('audit_logs').where({ tenant: tenantId }).orderBy('audit_id');
    expect(historyAfterFirst).toHaveLength(4);
    expect(auditsAfterFirst).toHaveLength(1);

    const second = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(second).toMatchObject({
      mode: 'apply',
      scanned: 4,
      keep: { total: 4, correct: 4 },
      repair: { total: 0 },
      review: { total: 0 },
    });

    const tasksAfterSecond = await ctx.db('workflow_tasks').where({ tenant: tenantId }).orderBy('task_id');
    const historyAfterSecond = await ctx.db('workflow_task_history').where({ tenant: tenantId }).orderBy('history_id');
    const auditsAfterSecond = await ctx.db('audit_logs').where({ tenant: tenantId }).orderBy('audit_id');
    expect(tasksAfterSecond).toEqual(tasksAfterFirst);
    expect(historyAfterSecond).toEqual(historyAfterFirst);
    expect(auditsAfterSecond).toEqual(auditsAfterFirst);
  });

  it('T5: renamed keyed MSP Admin role receives repaired tasks, newly filed exceptions, and alert notifications', async () => {
    await ctx.db('roles')
      .where({ tenant: tenantId, role_id: mspAdminRole })
      .update({ role_name: 'Platform Owners' });
    // Also add an unkeyed look-alike MSP "Admin" role with a holder to verify it is ignored.
    const decoyAdminRole = await createRole(ctx.db, tenantId, 'Admin', false, null);
    const decoyHolder = await createActor(ctx.db, tenantId, { roleIds: [decoyAdminRole] });

    const existingId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-renamed-1',
      assignedRoles: [portalAdminRole],
    });

    const applied = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(applied).toMatchObject({
      target_role_id: mspAdminRole,
      repair: { total: 1, portal_admin: 1 },
    });

    const svc = new WorkflowTaskSyncExceptionService(ctx.db, tenantId);
    await expect(
      svc.createOrUpdate({
        type: 'accounting_sync_export_error',
        entityType: 'invoice',
        entityId: 'inv-renamed-2',
        title: 'Export error on renamed role',
        context: { realm: 'synthetic-realm' },
      }),
    ).resolves.toEqual({ created: true });

    const inbox = await getUserTasksForApi(mspAdmin, tenantId);
    expect(inbox.total).toBe(2);
    expect(inbox.tasks.some((t) => t.taskId === existingId)).toBe(true);
    for (const task of inbox.tasks) {
      await expect(getTaskDetailsForApi(mspAdmin, tenantId, task.taskId)).resolves.toMatchObject({
        taskId: task.taskId,
      });
    }

    // Alert recipients target the renamed keyed role's active internal holders, never the decoy.
    const recipients = await findAdminUserIds(ctx.db, tenantId);
    expect(recipients).toEqual([mspAdmin.user_id]);
    expect(recipients).not.toContain(decoyHolder.user_id);
  });

  it('T6: handles missing keyed role via review:no_target_role, validates --target-role strictly, and refuses when keyed role exists', async () => {
    const taskId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-no-key-1',
      assignedRoles: [portalAdminRole],
    });

    // Refuses --target-role when a keyed role already exists.
    await expect(
      runInSavepoint(ctx.db, (trx) =>
        repairTenant(trx, {
          tenant: tenantId,
          apply: true,
          operator: 'test-operator',
          targetRoleId: mspAdminRole,
        }),
      ),
    ).rejects.toThrow(/already has a keyed MSP Admin role/i);

    // Remove the key so the tenant has no keyed MSP Admin role.
    await ctx.db('roles').where({ tenant: tenantId, role_id: mspAdminRole }).update({ system_role_key: null });

    const before = await snapshotTask(ctx.db, tenantId, taskId);
    const noTargetReport = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(noTargetReport).toMatchObject({
      target_role_id: null,
      repair: { total: 0 },
      review: { total: 1, no_target_role: 1 },
    });
    expect(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);

    // Refuses client-only role as --target-role.
    await expect(
      runInSavepoint(ctx.db, (trx) =>
        repairTenant(trx, { tenant: tenantId, targetRoleId: portalAdminRole }),
      ),
    ).rejects.toThrow(/MSP-only/i);

    // Refuses role belonging to another tenant.
    const otherTenant = await createTenant(ctx.db, 'Other Tenant T6');
    const otherTenantRole = await createRole(ctx.db, otherTenant, 'Admin', false, null);
    await createActor(ctx.db, otherTenant, { roleIds: [otherTenantRole] });
    await expect(
      runInSavepoint(ctx.db, (trx) =>
        repairTenant(trx, { tenant: tenantId, targetRoleId: otherTenantRole }),
      ),
    ).rejects.toThrow(/does not exist/i);

    // Refuses holderless MSP role.
    const emptyMspRole = await createRole(ctx.db, tenantId, 'Empty Admin', false, null);
    await expect(
      runInSavepoint(ctx.db, (trx) =>
        repairTenant(trx, { tenant: tenantId, targetRoleId: emptyMspRole }),
      ),
    ).rejects.toThrow(/no active internal holders/i);

    // Accepts valid unkeyed MSP role with active internal holder.
    const applied = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, {
        tenant: tenantId,
        apply: true,
        operator: 'test-operator',
        targetRoleId: mspAdminRole,
      }),
    );
    expect(applied).toMatchObject({
      target_role_id: mspAdminRole,
      target_role_active_holders: 1,
      repair: { total: 1, portal_admin: 1 },
      review: { total: 0 },
    });
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, taskId)).resolves.toMatchObject({ taskId });
  });

  it('T7: auto-repairs unused duplicate MSP Admin role; holds in-use duplicate for review until --accept-from-role', async () => {
    const unusedDupRole = await createRole(ctx.db, tenantId, 'Admin', false, null);
    const inUseDupRole = await createRole(ctx.db, tenantId, 'Admin', false, null);
    await createActor(ctx.db, tenantId, { roleIds: [inUseDupRole] });

    const unusedTaskId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-unused-dup',
      assignedRoles: [unusedDupRole],
    });
    const inUseTaskId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-inuse-dup',
      assignedRoles: [inUseDupRole],
    });

    const first = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(first).toMatchObject({
      repair: { total: 1, unused_duplicate: 1 },
      review: { total: 1, duplicate_in_use: 1 },
    });
    expect(first.review_items).toEqual([
      {
        task_id: inUseTaskId,
        task_type: 'accounting_sync_unmapped_payment',
        status: 'pending',
        reason: 'duplicate_in_use',
        role_ids: [inUseDupRole],
        active_holder_counts: { [inUseDupRole]: 1 },
      },
    ]);

    // MSP Admin can open unusedTaskId, but still not inUseTaskId.
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, unusedTaskId)).resolves.toMatchObject({
      taskId: unusedTaskId,
    });
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, inUseTaskId)).rejects.toThrow(/not found/i);

    // Passing --accept-from-role repairs the in-use duplicate task.
    const second = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, {
        tenant: tenantId,
        apply: true,
        operator: 'test-operator',
        acceptFromRoleIds: [inUseDupRole],
      }),
    );
    expect(second).toMatchObject({
      keep: { total: 1, correct: 1 },
      repair: { total: 1, duplicate_in_use: 1 },
      review: { total: 0 },
    });
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, inUseTaskId)).resolves.toMatchObject({
      taskId: inUseTaskId,
    });
  });

  it('T8: repairing tenant A leaves tenant B untouched and tenant B admin cannot read tenant A tasks', async () => {
    const tenantATaskId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-t8-a',
      assignedRoles: [portalAdminRole],
    });

    const tenantB = await createTenant(ctx.db, 'Tenant B T8');
    const tenantBPortalRole = await createRole(ctx.db, tenantB, 'Admin', true);
    const tenantBMspRole = await createRole(ctx.db, tenantB, 'Admin', false, 'msp_admin');
    const tenantBAdmin = await createActor(ctx.db, tenantB, { roleIds: [tenantBMspRole] });
    const tenantBTaskId = await seedExceptionTask(ctx.db, tenantB, {
      entityId: 'pay-t8-b',
      assignedRoles: [tenantBPortalRole],
    });

    const beforeB = await snapshotTask(ctx.db, tenantB, tenantBTaskId);

    const reportA = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(reportA.repair.total).toBe(1);

    // Tenant B is completely untouched.
    expect(await snapshotTask(ctx.db, tenantB, tenantBTaskId)).toEqual(beforeB);
    expect(await ctx.db('audit_logs').where({ tenant: tenantB })).toHaveLength(0);

    // Tenant B's admin cannot read Tenant A's repaired task.
    await expect(getTaskDetailsForApi(tenantBAdmin, tenantB, tenantATaskId)).rejects.toThrow(/not found/i);
    await expect(getUserTasksForApi(tenantBAdmin, tenantB)).resolves.toMatchObject({ total: 0, tasks: [] });
  });

  it('T9: unrelated users have empty inbox and are denied open/claim/submit/dismiss before and after repair', async () => {
    const taskId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-t9',
      assignedRoles: [portalAdminRole],
    });

    const otherMspRole = await createRole(ctx.db, tenantId, 'Technician', false, null);
    const noRoleUser = await createActor(ctx.db, tenantId, { userType: 'internal', roleIds: [] });
    const otherMspUser = await createActor(ctx.db, tenantId, { userType: 'internal', roleIds: [otherMspRole] });
    const portalAdminUser = await createActor(ctx.db, tenantId, { userType: 'client', roleIds: [portalAdminRole] });

    async function assertDeniedEverywhere(actor: IUserWithRoles) {
      const before = await snapshotTask(ctx.db, tenantId, taskId);
      await expect(getUserTasksForApi(actor, tenantId)).resolves.toMatchObject({ total: 0, tasks: [] });
      await expect(getTaskDetailsForApi(actor, tenantId, taskId)).rejects.toThrow(/not found/i);
      await expect(claimTaskForApi(actor, tenantId, taskId)).rejects.toThrow(/not found/i);
      await expect(submitTaskFormForApi(actor, tenantId, { taskId, formData: {} })).rejects.toThrow(/not found/i);
      vi.mocked(getCurrentUser).mockResolvedValue(actor as any);
      await expect(dismissTask(taskId)).rejects.toThrow(/not found/i);
      expect(await snapshotTask(ctx.db, tenantId, taskId)).toEqual(before);
    }

    // Before repair
    for (const actor of [noRoleUser, otherMspUser, portalAdminUser]) {
      await assertDeniedEverywhere(actor);
    }

    // Apply repair
    await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );

    // After repair: unrelated users are STILL denied everywhere, while MSP Admin can open.
    for (const actor of [noRoleUser, otherMspUser, portalAdminUser]) {
      await assertDeniedEverywhere(actor);
    }
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, taskId)).resolves.toMatchObject({ taskId });
  });

  it('T10: preserves direct assignment, custom role, multiple roles, and task claimed by non-MSP-Admin', async () => {
    const customRoleA = await createRole(ctx.db, tenantId, 'Billing Specialist', false, null);
    const customRoleB = await createRole(ctx.db, tenantId, 'Finance Reviewer', false, null);
    const nonAdminClaimant = await createActor(ctx.db, tenantId, { roleIds: [customRoleA] });

    const directId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-direct',
      assignedUsers: [nonAdminClaimant.user_id],
      assignedRoles: [portalAdminRole],
    });
    const customId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-custom',
      assignedRoles: [customRoleA],
    });
    const multiRoleId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-multi',
      assignedRoles: [customRoleA, customRoleB],
    });
    const claimedByOtherId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-claimed-other',
      status: 'claimed',
      claimedBy: nonAdminClaimant.user_id,
      claimedAt: new Date('2026-12-01T00:00:00.000Z'),
      assignedRoles: [portalAdminRole],
    });

    const ids = [directId, customId, multiRoleId, claimedByOtherId];
    const before = await Promise.all(ids.map((id) => snapshotTask(ctx.db, tenantId, id)));

    const report = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(report).toMatchObject({
      scanned: 4,
      keep: { total: 1, direct_assignment: 1, correct: 0 },
      repair: { total: 0 },
      review: { total: 3, claimed_by_other: 1, custom_assignment: 2, duplicate_in_use: 0, no_target_role: 0 },
    });

    const after = await Promise.all(ids.map((id) => snapshotTask(ctx.db, tenantId, id)));
    expect(after).toEqual(before);
    expect(await ctx.db('audit_logs').where({ tenant: tenantId })).toHaveLength(0);
  });

  it('T11: repairs assigned_roles for a task claimed by a target-role holder while keeping status and claim fields intact', async () => {
    const claimedAt = new Date('2026-12-15T12:30:00.000Z');
    const taskId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-claimed-admin',
      status: 'claimed',
      claimedBy: mspAdmin.user_id,
      claimedAt,
      assignedRoles: [portalAdminRole],
    });

    const report = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(report).toMatchObject({
      repair: { total: 1, portal_admin: 1 },
      review: { total: 0 },
    });

    const row = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).first();
    expect(row.assigned_roles).toEqual([mspAdminRole]);
    expect(row.status).toBe('claimed');
    expect(row.claimed_by).toBe(mspAdmin.user_id);
    expect(new Date(row.claimed_at).toISOString()).toBe(claimedAt.toISOString());

    await expect(getTaskDetailsForApi(mspAdmin, tenantId, taskId)).resolves.toMatchObject({
      taskId,
      status: 'claimed',
    });
  });

  it('T12: leaves completed, cancelled, and non-accounting tasks on the wrong role untouched', async () => {
    const completedId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-completed',
      status: 'completed',
      assignedRoles: [portalAdminRole],
    });
    const cancelledId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-cancelled',
      status: 'cancelled',
      assignedRoles: [portalAdminRole],
    });
    const nonAccountingId = await seedWorkflowTask(ctx.db, tenantId, {
      roles: [portalAdminRole],
      status: 'pending',
    });

    const ids = [completedId, cancelledId, nonAccountingId];
    const before = await Promise.all(ids.map((id) => snapshotTask(ctx.db, tenantId, id)));

    const report = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(report).toMatchObject({
      scanned: 0,
      keep: { total: 0 },
      repair: { total: 0 },
      review: { total: 0 },
    });

    const after = await Promise.all(ids.map((id) => snapshotTask(ctx.db, tenantId, id)));
    expect(after).toEqual(before);
  });

  it('T13: counts hidden tasks and duplicate open pairs, repairs their assignments, and never unhides or merges them', async () => {
    const hiddenId = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-hidden-1',
      assignedRoles: [portalAdminRole],
      isHidden: true,
    });
    const dupA = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-dup-1',
      status: 'pending',
      assignedRoles: [portalAdminRole],
    });
    const dupB = await seedExceptionTask(ctx.db, tenantId, {
      entityId: 'pay-dup-1',
      status: 'claimed',
      claimedBy: mspAdmin.user_id,
      assignedRoles: [portalAdminRole],
    });

    const report = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );
    expect(report).toMatchObject({
      scanned: 3,
      repair: { total: 3, portal_admin: 3 },
      hidden: 1,
      duplicate_open_groups: 1,
    });

    // Hidden task stayed hidden (not in default inbox, still openable by MSP Admin).
    const hiddenRow = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: hiddenId }).first();
    expect(hiddenRow.is_hidden).toBe(true);
    expect(hiddenRow.assigned_roles).toEqual([mspAdminRole]);
    await expect(getTaskDetailsForApi(mspAdmin, tenantId, hiddenId)).resolves.toMatchObject({ taskId: hiddenId });

    // Default inbox excludes hidden task and shows both unmerged duplicate rows.
    const inbox = await getUserTasksForApi(mspAdmin, tenantId);
    expect(inbox.total).toBe(2);
    expect(inbox.tasks.map((t) => t.taskId).sort()).toEqual([dupA, dupB].sort());

    const dupRows = await ctx.db('workflow_tasks').where({ tenant: tenantId }).whereIn('task_id', [dupA, dupB]);
    expect(dupRows).toHaveLength(2);
    expect(dupRows.every((r: any) => ['pending', 'claimed'].includes(r.status))).toBe(true);
  });

  it('T14: mutates only assigned_roles and updated_at across null/empty/sealed/deleted/portal variants, writing history and audit_logs', async () => {
    const deletedRoleId = uuidv4();
    const variants: Array<{ label: string; assignedRoles: string[] | null | 'json-null'; expectedReason: string }> = [
      { label: 'sql-null', assignedRoles: null, expectedReason: 'unassigned' },
      { label: 'json-null', assignedRoles: 'json-null', expectedReason: 'unassigned' },
      { label: 'empty-array', assignedRoles: [], expectedReason: 'unassigned' },
      { label: 'sealed', assignedRoles: [SEALED_ROLE_ID], expectedReason: 'sealed' },
      { label: 'deleted', assignedRoles: [deletedRoleId], expectedReason: 'role_deleted' },
      { label: 'portal', assignedRoles: [portalAdminRole], expectedReason: 'portal_admin' },
    ];

    const seeded: Array<{ taskId: string; expectedReason: string; before: any }> = [];
    for (const v of variants) {
      const taskId = await seedExceptionTask(ctx.db, tenantId, {
        entityId: `pay-t14-${v.label}`,
        assignedRoles: v.assignedRoles,
      });
      const before = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).first();
      seeded.push({ taskId, expectedReason: v.expectedReason, before });
    }

    const report = await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'audit-operator' }),
    );
    expect(report.repair).toMatchObject({
      total: 6,
      unassigned: 3,
      sealed: 1,
      role_deleted: 1,
      portal_admin: 1,
    });

    for (const item of seeded) {
      const after = await ctx.db('workflow_tasks').where({ tenant: tenantId, task_id: item.taskId }).first();
      expect(after.assigned_roles).toEqual([mspAdminRole]);

      const { assigned_roles: _ba, updated_at: _bu, ...beforeRest } = item.before;
      const { assigned_roles: _aa, updated_at: _au, ...afterRest } = after;
      expect(afterRest).toEqual(beforeRest);

      const history = await ctx.db('workflow_task_history').where({ tenant: tenantId, task_id: item.taskId });
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        task_id: item.taskId,
        tenant: tenantId,
        action: 'assignment_repaired',
        from_status: item.before.status,
        to_status: item.before.status,
        user_id: null,
        details: {
          run_id: report.run_id,
          operator: 'audit-operator',
          reason: item.expectedReason,
          from_roles: item.before.assigned_roles ?? null,
          to_roles: [mspAdminRole],
        },
      });
    }

    const audits = await ctx.db('audit_logs').where({ tenant: tenantId, table_name: 'workflow_tasks' });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenant: tenantId,
      table_name: 'workflow_tasks',
      record_id: report.run_id,
      details: expect.objectContaining({
        run_id: report.run_id,
        operator: 'audit-operator',
        target_role_id: mspAdminRole,
      }),
    });
  });

  it('T15: sends zero notifications and publishes zero events during preview and apply', async () => {
    await seedFourUnmappedPayments();

    await runInSavepoint(ctx.db, (trx) => repairTenant(trx, { tenant: tenantId }));
    await runInSavepoint(ctx.db, (trx) =>
      repairTenant(trx, { tenant: tenantId, apply: true, operator: 'test-operator' }),
    );

    expect(notificationMocks.createNotificationFromTemplateInternal).not.toHaveBeenCalled();
    for (const fn of Object.values(publisherMocks)) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});

async function blockedBackends(db: Knex): Promise<number> {
  const result = await db.raw(
    "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
  );
  return result.rows[0].count;
}

describe('accounting sync exception repair transactionality & concurrency (T16–T17)', () => {
  let db: Knex;
  const createdTenants: string[] = [];

  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
  }, 120_000);

  afterAll(async () => {
    for (const tenant of createdTenants) {
      await db('audit_logs').where({ tenant }).delete().catch(() => undefined);
      await db('workflow_task_history').where({ tenant }).delete().catch(() => undefined);
      await db('workflow_tasks').where({ tenant }).delete().catch(() => undefined);
      await db('user_roles').where({ tenant }).delete().catch(() => undefined);
      await db('users').where({ tenant }).delete().catch(() => undefined);
      await db('roles').where({ tenant }).delete().catch(() => undefined);
      await db('tenants').where({ tenant }).delete().catch(() => undefined);
    }
    await db?.destroy();
  });

  async function setupCommittedTenant(name: string) {
    const tenant = await createTenant(db, name);
    createdTenants.push(tenant);
    const portalAdminRole = await createRole(db, tenant, 'Admin', true);
    const mspAdminRole = await createRole(db, tenant, 'Admin', false, 'msp_admin');
    const mspAdmin = await createActor(db, tenant, { roleIds: [mspAdminRole] });
    return { tenant, portalAdminRole, mspAdminRole, mspAdmin };
  }

  it('T16: failure midway through a tenant rolls back that tenant completely', async () => {
    const { tenant, portalAdminRole } = await setupCommittedTenant('Rollback Test T16');
    const task1 = await seedExceptionTask(db, tenant, {
      entityId: 'pay-t16-1',
      assignedRoles: [portalAdminRole],
    });
    const task2 = await seedExceptionTask(db, tenant, {
      entityId: 'pay-t16-2',
      assignedRoles: [portalAdminRole],
    });

    await expect(
      db.transaction(async (trx) => {
        let historyInserts = 0;
        const failingTrx = new Proxy(trx, {
          apply(target, thisArg, args) {
            const builder = Reflect.apply(target, thisArg, args);
            if (String(args[0]) === 'workflow_task_history') {
              const origInsert = builder.insert.bind(builder);
              builder.insert = (...insertArgs: unknown[]) => {
                historyInserts += 1;
                if (historyInserts === 2) {
                  return Promise.reject(new Error('Simulated mid-tenant failure'));
                }
                return origInsert(...insertArgs);
              };
            }
            return builder;
          },
        });
        return repairTenant(failingTrx as Knex.Transaction, {
          tenant,
          apply: true,
          operator: 'test-operator',
        });
      }),
    ).rejects.toThrow(/Simulated mid-tenant failure/);

    const rows = await db('workflow_tasks').where({ tenant }).whereIn('task_id', [task1, task2]);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.assigned_roles).toEqual([portalAdminRole]);
    }
    expect(await db('workflow_task_history').where({ tenant })).toHaveLength(0);
    expect(await db('audit_logs').where({ tenant })).toHaveLength(0);
  });

  it('T17: concurrent completion in a second committed connection prevents reassigning the completed task', async () => {
    const { tenant, portalAdminRole, mspAdminRole } = await setupCommittedTenant('Concurrency Test T17');

    // Deterministic UUID ordering so task1 is locked first.
    const task1 = '00000000-0000-4000-8000-000000000001';
    const task2 = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    await seedExceptionTask(db, tenant, {
      taskId: task1,
      entityId: 'pay-t17-1',
      assignedRoles: [portalAdminRole],
    });
    await seedExceptionTask(db, tenant, {
      taskId: task2,
      entityId: 'pay-t17-2',
      assignedRoles: [portalAdminRole],
    });

    const conn2Trx = await db.transaction();
    let repairPromise: Promise<Awaited<ReturnType<typeof repairTenant>>>;
    try {
      // Connection 2 locks task1 and marks it completed without committing yet.
      await conn2Trx('workflow_tasks')
        .where({ tenant, task_id: task1 })
        .forUpdate()
        .first();
      await conn2Trx('workflow_tasks')
        .where({ tenant, task_id: task1 })
        .update({ status: 'completed', updated_at: new Date().toISOString() });

      // Connection 1 begins repair; its SELECT ... FOR UPDATE blocks on task1 until conn2 commits.
      repairPromise = db.transaction((trx1) =>
        repairTenant(trx1, {
          tenant,
          apply: true,
          operator: 'test-operator',
        }),
      );

      await vi.waitFor(async () => expect(await blockedBackends(db)).toBeGreaterThanOrEqual(1), {
        timeout: 10_000,
        interval: 50,
      });
    } finally {
      await conn2Trx.commit();
    }

    const report = await repairPromise!;
    // After conn2 committed status='completed', Postgres READ COMMITTED re-evaluates
    // the FOR UPDATE predicate and skips task1; only task2 is scanned and repaired.
    expect(report).toMatchObject({
      scanned: 1,
      repair: { total: 1, portal_admin: 1 },
      review: { total: 0 },
    });

    const row1 = await db('workflow_tasks').where({ tenant, task_id: task1 }).first();
    const row2 = await db('workflow_tasks').where({ tenant, task_id: task2 }).first();
    expect(row1.status).toBe('completed');
    expect(row1.assigned_roles).toEqual([portalAdminRole]);
    expect(row2.status).toBe('pending');
    expect(row2.assigned_roles).toEqual([mspAdminRole]);

    const history1 = await db('workflow_task_history').where({ tenant, task_id: task1 });
    const history2 = await db('workflow_task_history').where({ tenant, task_id: task2 });
    expect(history1).toHaveLength(0);
    expect(history2).toHaveLength(1);
  });
});
