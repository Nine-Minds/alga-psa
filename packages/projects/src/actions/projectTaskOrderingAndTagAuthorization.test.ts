import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decision: { allowed: true, redactedFields: [] as string[] },
  task: { task_id: 'task1', phase_id: 'phase1', project_status_mapping_id: 'map1', order_key: 'a0' } as Record<string, any>,
  phase: { phase_id: 'phase1', project_id: 'p1' },
  taskUpdates: [] as Array<Record<string, unknown>>,
  cleanupCalls: [] as unknown[][],
  tagApplications: [] as unknown[][],
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  localizeActionError: (value: unknown) => value,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ fn: { now: () => new Date() } }),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (name: string) => {
      const table = name.replace(/ as .*/, '');
      const alias = name.includes(' as ') ? name.split(' as ')[1] : table;
      const filters: Record<string, unknown> = {};
      const builder: any = {
        where(filter: Record<string, unknown> | string, value?: unknown) {
          if (typeof filter === 'string') filters[filter] = value;
          else Object.assign(filters, filter);
          return builder;
        },
        forUpdate() { return builder; },
        whereIn() { return builder; },
        select() { return builder; },
        orderBy() { return builder; },
        async first() {
          if (table === 'project_tasks' && alias === 'pt') return { project_id: 'p1' };
          if (table === 'project_tasks') return { ...state.task };
          if (table === 'project_phases') return { ...state.phase };
          return undefined;
        },
        async update(data: Record<string, unknown>) {
          state.taskUpdates.push({ ...data });
          Object.assign(state.task, data);
          return 1;
        },
        then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) {
          const rows = table === 'project_tasks' && alias === 'pt'
            ? [{ task_id: 'task1', phase_id: 'phase1', project_id: 'p1' }]
            : table === 'project_tasks'
              ? [{ task_id: 'task1' }]
              : [];
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return builder;
    },
  }),
}));
vi.mock('@alga-psa/shared/lib/projects/projectTaskWriteCore', () => ({
  reorderProjectTask: async (_trx: unknown, _tenant: string, _taskId: string, order_key: string) => { state.taskUpdates.push({ order_key }); },
  reorderProjectTasksByWbs: async (_trx: unknown, _tenant: string, tasks: Array<{ newWbsCode: string }>) => {
    state.taskUpdates.push(...tasks.map((task) => ({ wbs_code: task.newWbsCode })));
  },
}));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async () =>
    action === 'read' ? { allowed: true, redactedFields: [] } : state.decision,
}));
vi.mock('../services/projectOrderingService', () => ({
  repairTaskOrderKeys: async (...args: unknown[]) => { state.cleanupCalls.push(args); return true; },
}));
vi.mock('../lib/orderingUtils', () => ({ OrderingService: { generateKeyForPosition: () => 'a1' } }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  bulkApplyTagsToEntities: async (...args: unknown[]) => { state.tagApplications.push(args); return { appliedByEntity: { task1: ['priority'] } }; },
  findTagsByEntityIds: async () => [],
}));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { cleanupOrderKeysForStatus, reorderTask, reorderTasksInStatus, bulkAddTagsToTasks } from './projectTaskActions';

describe('task ordering, cleanup, and bulk tags authorize persisted changes', () => {
  beforeEach(() => {
    state.decision = { allowed: true, redactedFields: [] };
    state.task = { task_id: 'task1', phase_id: 'phase1', project_status_mapping_id: 'map1', order_key: 'a0' };
    state.taskUpdates = [];
    state.cleanupCalls = [];
    state.tagApplications = [];
  });

  const orderActions = {
    reorder: () => reorderTask('task1'),
    reorderLegacyBatch: () => reorderTasksInStatus([{ taskId: 'task1', newWbsCode: '1.2' }]),
    cleanup: () => cleanupOrderKeysForStatus('phase1', 'map1'),
  };

  it.each(Object.keys(orderActions) as Array<keyof typeof orderActions>)('%s blocks clean-read/denied-update before writes', async (action) => {
    state.decision = { allowed: false, redactedFields: [] };
    await orderActions[action]();
    expect(state.taskUpdates).toEqual([]);
    expect(state.cleanupCalls).toEqual([]);
  });

  it.each(Object.keys(orderActions) as Array<keyof typeof orderActions>)('%s blocks wildcard redaction before writes', async (action) => {
    state.decision = { allowed: true, redactedFields: ['project.*'] };
    await orderActions[action]();
    expect(state.taskUpdates).toEqual([]);
    expect(state.cleanupCalls).toEqual([]);
  });

  it.each(Object.keys(orderActions) as Array<keyof typeof orderActions>)('%s blocks its persisted ordering field redaction before writes', async (action) => {
    state.decision = { allowed: true, redactedFields: [action === 'reorderLegacyBatch' ? 'project_task.wbs_code' : 'project_task.order_key'] };
    await orderActions[action]();
    expect(state.taskUpdates).toEqual([]);
    expect(state.cleanupCalls).toEqual([]);
  });

  it.each(['project_task.wbs_code', 'project_task.updated_at'])('batch ordering blocks persisted field redaction %s', async (field) => {
    state.decision = { allowed: true, redactedFields: [field] };
    await reorderTasksInStatus([{ taskId: 'task1', newWbsCode: '1.2' }]);
    expect(state.taskUpdates).toEqual([]);
  });

  it.each(Object.keys(orderActions) as Array<keyof typeof orderActions>)('%s performs its persistence when unrestricted', async (action) => {
    await orderActions[action]();
    if (action === 'reorder') expect(state.taskUpdates).toEqual([{ order_key: 'a1' }]);
    if (action === 'reorderLegacyBatch') expect(state.taskUpdates).toEqual([{ wbs_code: '1.2' }]);
    if (action === 'cleanup') expect(state.cleanupCalls).toHaveLength(1);
  });

  it.each([
    ['denied update', { allowed: false, redactedFields: [] }, false],
    ['wildcard', { allowed: true, redactedFields: ['project.*'] }, false],
    ['tag field redaction', { allowed: true, redactedFields: ['project_task.tags'] }, false],
    ['unrestricted', { allowed: true, redactedFields: [] }, true],
  ])('bulkAddTagsToTasks applies %s decision before tag persistence', async (_name, decision, allowed) => {
    state.decision = decision;
    const result = await bulkAddTagsToTasks(['task1'], ['priority']);
    expect(state.tagApplications).toHaveLength(allowed ? 1 : 0);
    expect(result.updatedIds).toEqual(allowed ? ['task1'] : []);
    if (!allowed) expect(result.failed).toHaveLength(1);
  });
});
