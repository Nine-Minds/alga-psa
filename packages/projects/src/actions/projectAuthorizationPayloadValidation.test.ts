import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  taskOwners: new Map<string, string>([['pred', 'p1'], ['succ', 'p1'], ['denied-endpoint', 'p2']]),
  dependency: { dependency_id: 'd1', tenant: 't1', predecessor_task_id: 'pred', successor_task_id: 'succ', dependency_type: 'blocks', lead_lag_days: 0, notes: 'before' } as Record<string, any>,
  mapping: { project_status_mapping_id: 'm1', project_id: 'p1', phase_id: null, status_id: 's1', standard_status_id: null, is_standard: false, custom_name: 'before', display_order: 1, is_visible: true } as Record<string, any>,
  writes: [] as Array<{ table: string; data: Record<string, unknown> }>,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (tableName: string) => {
      const table = tableName.replace(/ as .*/, '');
      const filters: Record<string, unknown> = {};
      const builder: any = {
        where(filter: Record<string, unknown> | string, value?: unknown) {
          if (typeof filter === 'string') filters[filter] = value;
          else Object.assign(filters, filter);
          return builder;
        },
        forUpdate() { return builder; },
        async first() {
          if (table === 'project_task_dependencies') return { ...state.dependency };
          if (table === 'project_status_mappings') return { ...state.mapping };
          if (table === 'project_tasks') {
            const taskId = String(filters['pt.task_id'] ?? filters.task_id);
            const projectId = state.taskOwners.get(taskId) ?? 'p1';
            return { task_id: taskId, phase_id: `ph-${projectId}`, project_id: projectId };
          }
          if (table === 'project_phases') return { phase_id: filters.phase_id, project_id: String(filters.phase_id).slice(3) };
          return undefined;
        },
        select: async () => [],
        async update(data: Record<string, unknown>) {
          state.writes.push({ table, data: { ...data } });
          if (table === 'project_status_mappings') Object.assign(state.mapping, data);
          return 1;
        },
      };
      return builder;
    },
  }),
}));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
} }));
vi.mock('../models/taskDependency', () => ({ default: {
  addDependency: async (_trx: unknown, _tenant: string, predecessor: string, successor: string, type: string, leadLag: number, notes?: string) => {
    const dependency = { dependency_id: 'd2', tenant: 't1', predecessor_task_id: predecessor, successor_task_id: successor, dependency_type: type, lead_lag_days: leadLag, notes };
    state.writes.push({ table: 'project_task_dependencies', data: dependency });
    return dependency;
  },
  removeDependency: async () => { state.writes.push({ table: 'project_task_dependencies', data: { deleted: true } }); },
  updateDependency: async (_trx: unknown, _tenant: string, _id: string, data: Record<string, unknown>) => {
    state.writes.push({ table: 'project_task_dependencies', data: { ...data } });
    Object.assign(state.dependency, data);
    return { ...state.dependency };
  },
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string }) =>
    action === 'read' ? { allowed: true, redactedFields: [] } : state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/authorization/kernel', () => ({
  BuiltinAuthorizationKernelProvider: class {},
  BundleAuthorizationKernelProvider: class {},
  RequestLocalAuthorizationCache: class {},
  createAuthorizationKernel: () => ({ authorizeResource: async () => ({ allowed: true, redactedFields: [] }) }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: async () => [] }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));

import { addTaskDependency, removeTaskDependency, updateTaskDependency } from './projectTaskActions';
import { updateProjectStatusMapping } from './projectTaskStatusActions';

const initialDependency = () => ({ dependency_id: 'd1', tenant: 't1', predecessor_task_id: 'pred', successor_task_id: 'succ', dependency_type: 'blocks', lead_lag_days: 0, notes: 'before' });
const initialMapping = () => ({ project_status_mapping_id: 'm1', project_id: 'p1', phase_id: null, status_id: 's1', standard_status_id: null, is_standard: false, custom_name: 'before', display_order: 1, is_visible: true });

describe('server action payload allowlists and authorization', () => {
  beforeEach(() => {
    state.decisions.clear();
    state.taskOwners = new Map([['pred', 'p1'], ['succ', 'p1'], ['denied-endpoint', 'p2']]);
    state.dependency = initialDependency();
    state.mapping = initialMapping();
    state.writes = [];
  });

  it('rejects dependency endpoint ownership changes from extra runtime payload fields', async () => {
    state.taskOwners.set('denied-endpoint', 'p2');
    state.decisions.set('p2', { allowed: false, redactedFields: [] });
    await updateTaskDependency('d1', { notes: 'changed', predecessor_task_id: 'denied-endpoint' } as any);
    expect(state.dependency).toEqual(initialDependency());
    expect(state.writes).toEqual([]);
  });

  it.each([
    ['denied update', { allowed: false, redactedFields: [] }, null],
    ['wildcard', { allowed: true, redactedFields: ['project.*'] }, null],
    ['field redaction', { allowed: true, redactedFields: ['project_task_dependency.notes'] }, null],
    ['unrestricted', { allowed: true, redactedFields: [] }, 'changed'],
  ])('applies effective update decisions to supported dependency fields: %s', async (_label, decision, expected) => {
    state.decisions.set('p1', decision);
    await updateTaskDependency('d1', { notes: 'changed' });
    expect(state.dependency.notes).toBe(expected ?? 'before');
    expect(state.writes).toHaveLength(expected ? 1 : 0);
  });

  it.each([
    ['lead_lag_days', 'project_task_dependency.lead_lag_days', 4],
    ['notes', 'project_task_dependency.notes', 'changed'],
  ])('blocks a supported dependency field when specifically redacted: %s', async (field, redaction, value) => {
    state.decisions.set('p1', { allowed: true, redactedFields: [redaction] });
    await updateTaskDependency('d1', { [field]: value } as any);
    expect(state.dependency).toEqual(initialDependency());
    expect(state.writes).toEqual([]);
  });

  const dependencyWrites = {
    add: () => addTaskDependency('pred', 'succ', 'related_to', 0, 'new relation'),
    remove: () => {
      state.dependency.dependency_type = 'related_to';
      return removeTaskDependency('d1');
    },
  };

  it.each(Object.keys(dependencyWrites) as Array<keyof typeof dependencyWrites>)('%s requires effective update and child field access', async (action) => {
    state.decisions.set('p1', { allowed: false, redactedFields: [] });
    await dependencyWrites[action]();
    expect(state.writes).toEqual([]);
    state.decisions.set('p1', { allowed: true, redactedFields: ['*'] });
    await dependencyWrites[action]();
    expect(state.writes).toEqual([]);
    state.decisions.set('p1', { allowed: true, redactedFields: ['project_task_dependency.predecessor_task_id'] });
    await dependencyWrites[action]();
    expect(state.writes).toEqual([]);
    state.decisions.set('p1', { allowed: true, redactedFields: [] });
    await dependencyWrites[action]();
    expect(state.writes).toHaveLength(1);
  });

  it('checks the decision for both endpoint projects before a dependency write', async () => {
    state.taskOwners.set('succ', 'p2');
    state.decisions.set('p2', { allowed: false, redactedFields: [] });
    await addTaskDependency('pred', 'succ', 'related_to', 0, 'new relation');
    expect(state.writes).toEqual([]);
  });

  it('rejects status mapping ownership changes from extra runtime payload fields', async () => {
    await expect(updateProjectStatusMapping('m1', { custom_name: 'changed', project_id: 'p2' } as any)).rejects.toThrow();
    expect(state.mapping).toEqual(initialMapping());
    expect(state.writes).toEqual([]);
  });

  it.each([
    ['denied update', { allowed: false, redactedFields: [] }, false],
    ['wildcard', { allowed: true, redactedFields: ['project.*'] }, false],
    ['field redaction', { allowed: true, redactedFields: ['project_status_mapping.custom_name'] }, false],
    ['unrestricted', { allowed: true, redactedFields: [] }, true],
  ])('applies effective update decisions to supported mapping fields: %s', async (_label, decision, allowed) => {
    state.decisions.set('p1', decision);
    await updateProjectStatusMapping('m1', { custom_name: 'changed' });
    expect(state.mapping.custom_name).toBe(allowed ? 'changed' : 'before');
    expect(state.writes).toHaveLength(allowed ? 1 : 0);
  });

  it.each([
    ['custom_name', 'project_status_mapping.custom_name', { custom_name: 'changed' }],
    ['display_order', 'project_status_mapping.display_order', { display_order: 3 }],
    ['is_visible', 'project_status_mapping.is_visible', { is_visible: false }],
  ])('blocks a supported mapping field when specifically redacted: %s', async (_field, redaction, update) => {
    state.decisions.set('p1', { allowed: true, redactedFields: [redaction] });
    await updateProjectStatusMapping('m1', update);
    expect(state.mapping).toEqual(initialMapping());
    expect(state.writes).toEqual([]);
  });
});
