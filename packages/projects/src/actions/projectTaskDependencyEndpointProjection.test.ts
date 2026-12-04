import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  taskOwners: { request: 'p1', denied: 'p2', redacted: 'p3', visible: 'p4' } as Record<string, string>,
  dependencies: {
    predecessors: [
      { dependency_id: 'd1', predecessor_task_id: 'denied', successor_task_id: 'request', dependency_type: 'blocks', predecessor_task_name: 'Private task', predecessor_task_wbs_code: '1.9', predecessor_task: { task_id: 'denied', task_name: 'Private task', wbs_code: '1.9', task_type_key: 'task' } },
      { dependency_id: 'd2', predecessor_task_id: 'redacted', successor_task_id: 'request', dependency_type: 'blocks', predecessor_task_name: 'Redact name', predecessor_task_wbs_code: '1.8', predecessor_task: { task_id: 'redacted', task_name: 'Redact name', wbs_code: '1.8', task_type_key: 'task' } },
    ],
    successors: [
      { dependency_id: 'd3', predecessor_task_id: 'request', successor_task_id: 'visible', dependency_type: 'blocks', successor_task_name: 'Visible task', successor_task_wbs_code: '2.1', successor_task: { task_id: 'visible', task_name: 'Visible task', wbs_code: '2.1', task_type_key: 'task' } },
    ],
  },
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  tenantDb: () => ({ tenantJoin: () => undefined, table: (name: string) => {
    const query: any = {
      filters: {} as Record<string, unknown>,
      where(filter: Record<string, unknown>) { Object.assign(this.filters, filter); return this; },
      first: async () => ({ project_id: state.taskOwners[String(query.filters['pt.task_id'])] }),
    };
    return query;
  } }),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: null, assigned_to: null }),
} }));
vi.mock('../models/taskDependency', () => ({ default: {
  getTaskDependencies: async () => structuredClone(state.dependencies),
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async () => async (project: { project_id?: string }) =>
    state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));

import { getTaskDependencies } from './projectTaskActions';

describe('dependency endpoint project authorization and projection', () => {
  beforeEach(() => state.decisions.clear());

  it('suppresses a denied endpoint and clears specifically protected endpoint fields', async () => {
    state.decisions.set('p2', { allowed: false, redactedFields: [] });
    state.decisions.set('p3', { allowed: true, redactedFields: ['project_tasks.task_name', 'project_tasks.wbs_code'] });

    const result = await getTaskDependencies('request');

    expect(result.predecessors).toHaveLength(1);
    expect(result.predecessors[0]).toMatchObject({
      predecessor_task_name: '',
      predecessor_task_wbs_code: '',
      predecessor_task: { task_name: '', wbs_code: '' },
    });
  });

  it('suppresses wildcard protected endpoints while retaining unrestricted endpoint metadata', async () => {
    state.decisions.set('p2', { allowed: true, redactedFields: ['*'] });

    const result = await getTaskDependencies('request');

    expect(result.predecessors).toHaveLength(1);
    expect((result as any).predecessors[0].predecessor_task.task_name).toBe('Redact name');
    expect((result as any).successors[0].successor_task).toMatchObject({ task_name: 'Visible task', wbs_code: '2.1' });
  });
});
