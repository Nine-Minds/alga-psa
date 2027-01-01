import knexFactory from 'knex';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  tenantId: 'tenant-123',
  userId: 'user-123',
  createTenantKnex: vi.fn(),
  withTransaction: vi.fn(),
  getTaskById: vi.fn(),
  completeTask: vi.fn(),
  addTaskHistory: vi.fn(),
  getTasksAssignedToUser: vi.fn(),
  getTasksAssignedToRoles: vi.fn(),
  getFormRegistry: vi.fn(),
  revalidatePath: vi.fn(),
  trx: {} as any,
  execute: vi.fn(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('@alga-psa/db')),
  createTenantKnex: state.createTenantKnex,
  withTransaction: state.withTransaction,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (user: any, ctx: { tenant: string }, ...args: any[]) => Promise<any>) =>
    async (...args: any[]) => action(
      {
        user_id: state.userId,
        tenant: state.tenantId,
        user_type: 'internal',
        roles: [{ role_id: 'role-1' }],
      },
      { tenant: state.tenantId },
      ...args
    ),
}));

vi.mock('@shared/task-inbox', () => ({
  getFormRegistry: state.getFormRegistry,
}));

// The access rule stays real; only the model's writes and reads are stubbed.
vi.mock('@alga-psa/workflows/persistence', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('@alga-psa/workflows/persistence')),
  WorkflowTaskModel: {
    getTaskById: state.getTaskById,
    completeTask: state.completeTask,
    addTaskHistory: state.addTaskHistory,
    getTasksAssignedToUser: state.getTasksAssignedToUser,
    getTasksAssignedToRoles: state.getTasksAssignedToRoles,
  },
  WorkflowTaskStatus: {
    PENDING: 'pending',
    CLAIMED: 'claimed',
    COMPLETED: 'completed',
    CANCELED: 'canceled',
    EXPIRED: 'expired',
  },
}));

vi.mock('next/cache', () => ({
  revalidatePath: state.revalidatePath,
}));

const { dismissTask, getUserTasks, submitTaskForm } = await import(
  '../../../../packages/workflows/src/actions/workflow-actions/taskInboxActions'
);

describe('workflow task inbox actions', () => {
  beforeEach(() => {
    state.trx = knexFactory({ client: 'pg' });
    state.execute.mockReset();
    vi.spyOn(state.trx.client, 'runner').mockImplementation((builder: any) => ({
      run: () => state.execute(builder.toSQL()),
    }) as any);
    state.createTenantKnex.mockReset();
    state.withTransaction.mockReset();
    state.getTaskById.mockReset();
    state.completeTask.mockReset();
    state.addTaskHistory.mockReset();
    state.getTasksAssignedToUser.mockReset();
    state.getTasksAssignedToRoles.mockReset();
    state.getFormRegistry.mockReset();
    state.revalidatePath.mockReset();

    state.createTenantKnex.mockImplementation(async () => ({ knex: state.trx, tenant: state.tenantId }));
    state.withTransaction.mockImplementation(async (_knex: unknown, callback: (trx: unknown) => Promise<unknown>) => callback(state.trx));
  });

  it('submits tenant task forms through the workflow persistence surface and records completion history', async () => {
    const validateFormData = vi.fn(async () => ({ valid: true, errors: [] }));
    state.getFormRegistry.mockReturnValue({ validateFormData });

    const taskDefinition = {
      task_definition_id: 'tenant-definition-1',
      form_id: 'tenant-form-1',
    };
    const task = {
      task_id: 'task-1',
      task_definition_type: 'tenant',
      tenant_task_definition_id: taskDefinition.task_definition_id,
      status: 'pending',
      assigned_users: [state.userId],
    };
    state.execute.mockImplementation((query: { sql: string }) =>
      Promise.resolve(query.sql.includes('from "workflow_tasks"') ? task : taskDefinition));
    state.completeTask.mockResolvedValue(true);

    const result = await submitTaskForm({
      taskId: 'task-1',
      formData: { approved: true },
      comments: 'looks good',
    });

    expect(result).toEqual({ success: true });
    expect(validateFormData).toHaveBeenCalledWith(state.trx, state.tenantId, 'tenant-form-1', { approved: true });
    expect(state.completeTask).toHaveBeenCalledWith(
      state.trx,
      state.tenantId,
      'task-1',
      { approved: true, __comments: 'looks good' },
      'pending',
      state.userId
    );
    expect(state.addTaskHistory).toHaveBeenCalledWith(
      state.trx,
      state.tenantId,
      expect.objectContaining({
        task_id: 'task-1',
        action: 'complete',
        from_status: 'pending',
        to_status: 'completed',
        user_id: state.userId,
        details: {
          formData: { approved: true, __comments: 'looks good' },
        },
      })
    );
  });

  it('sorts and paginates the active inbox query while binding tenant and assignment identities', async () => {
    const directlyAssigned = [
      {
        task_id: 'task-a',
        execution_id: 'exec-a',
        title: 'Task A',
        description: 'direct assignment',
        status: 'pending',
        priority: 'medium',
        due_date: '2026-03-16T00:00:00.000Z',
        assigned_roles: [],
        assigned_users: [state.userId],
        context_data: { source: 'direct' },
        created_at: '2026-03-12T10:00:00.000Z',
        created_by: 'creator-a',
      },
      {
        task_id: 'task-b',
        execution_id: 'exec-b',
        title: 'Task B',
        description: 'direct assignment without due date',
        status: 'claimed',
        priority: 'low',
        due_date: null,
        assigned_roles: [],
        assigned_users: [state.userId],
        context_data: { source: 'direct' },
        created_at: '2026-03-13T09:00:00.000Z',
        created_by: 'creator-b',
      },
    ];
    const roleAssigned = [
      {
        task_id: 'task-c',
        execution_id: 'exec-c',
        title: 'Task C',
        description: 'role assignment',
        status: 'pending',
        priority: 'high',
        due_date: '2026-03-14T00:00:00.000Z',
        assigned_roles: ['role-1'],
        assigned_users: [],
        context_data: { source: 'role' },
        created_at: '2026-03-11T12:00:00.000Z',
        created_by: 'creator-c',
      },
    ];
    // The current inbox uses a single query, so a task matching two assignment
    // predicates is returned once by PostgreSQL. Exercise result projection here.
    state.execute.mockResolvedValue([...directlyAssigned, roleAssigned[0]]);

    const result = await getUserTasks({ page: 1, pageSize: 2 });

    expect(state.execute).toHaveBeenCalledOnce();
    expect(state.execute.mock.calls[0][0].bindings).toEqual(expect.arrayContaining([
      state.tenantId, false, 'pending', 'claimed', JSON.stringify([state.userId]), JSON.stringify(['role-1']),
    ]));
    expect(result.total).toBe(3);
    expect(result.totalPages).toBe(2);
    expect(result.tasks.map((task) => task.taskId)).toEqual(['task-c', 'task-a']);
    expect(result.tasks[0]).toMatchObject({
      taskId: 'task-c',
      status: 'pending',
      formId: '',
    });
  });

  it('dismisses pending tasks via the workflow persistence surface and revalidates the inbox route', async () => {
    state.execute.mockResolvedValue({
      task_id: 'task-9',
      status: 'pending',
      claimed_by: null,
    });
    state.completeTask.mockResolvedValue(true);

    const result = await dismissTask('task-9');

    expect(result).toEqual({ success: true });
    expect(state.completeTask).toHaveBeenCalledWith(
      state.trx,
      state.tenantId,
      'task-9',
      expect.objectContaining({
        dismissed: true,
        dismissedBy: state.userId,
        reason: 'dismissed_by_user',
      }),
      'pending',
      state.userId
    );
    expect(state.addTaskHistory).toHaveBeenCalledWith(
      state.trx,
      state.tenantId,
      expect.objectContaining({
        task_id: 'task-9',
        action: 'dismiss',
        from_status: 'pending',
        to_status: 'completed',
        user_id: state.userId,
      })
    );
    expect(state.revalidatePath).toHaveBeenCalledWith('/msp/user-activities');
  });
});
