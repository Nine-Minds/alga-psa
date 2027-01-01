import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  tasks: [{
    task_id: 'request',
    phase_id: 'phase-request',
    task_name: 'Requested task',
    description: 'Plain task content',
    description_rich_text: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Private rich content' }] }]),
  }],
  phases: [{ phase_id: 'phase-request', project_id: 'p1', phase_name: 'Request phase', wbs_code: '1' }],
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
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ raw: (sql: string, bindings: unknown[]) => ({ sql, bindings }) }),
  tenantDb: () => ({ tenantJoin: () => undefined, table: (name: string) => {
    const table = name.replace(/ as .*/, '');
    const alias = name.includes(' as ') ? name.split(' as ')[1] : table;
    const query: any = {
      filters: {} as Record<string, unknown>,
      columns: [] as string[],
      where(filter: Record<string, unknown> | string, value?: unknown) {
        if (typeof filter === 'string') this.filters[filter] = value;
        else Object.assign(this.filters, filter);
        return this;
      },
      whereIn(field: string, values: unknown[]) { this.filters[field] = values; return this; },
      orderBy() { return this; },
      orderByRaw() { return this; },
      groupBy() { return this; },
      count() { return this; },
      select(...columns: string[]) { this.columns = columns; return this; },
      async first() {
        if (table === 'project_tasks' && alias === 'pt') {
          return { project_id: state.taskOwners[String(query.filters['pt.task_id'])] };
        }
        if (table === 'project_phases') return state.phases[0];
        return undefined;
      },
      then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) {
        let rows: unknown[] = [];
        if (table === 'project_task_dependencies') {
          if (query.filters['ptd.successor_task_id']) {
            rows = state.dependencies.predecessors.map((row) => ({ ...row, predecessor_wbs_code: row.predecessor_task_wbs_code }));
          } else {
            rows = state.dependencies.successors.map((row) => ({ ...row, successor_wbs_code: row.successor_task_wbs_code }));
          }
        } else if (table === 'project_phases') {
          rows = state.phases;
        } else if (table === 'project_tasks' && alias === 'pt') {
          const ids = query.filters['pt.task_id'] as string[];
          rows = ids.map(task_id => ({ task_id, project_id: state.taskOwners[task_id] }));
        } else if (table === 'project_tasks' && alias === 'project_tasks') {
          const tasks = [
            ...state.tasks,
            ...state.dependencies.predecessors.map(row => row.predecessor_task),
            ...state.dependencies.successors.map(row => row.successor_task),
          ];
          const ids = query.filters['project_tasks.task_id'] as string[] | undefined;
          rows = tasks.filter(task => (
            state.taskOwners[task.task_id] === query.filters['project_phases.project_id']
            && (!ids || ids.includes(task.task_id))
          )).map(task => {
            const projected = { ...task } as Record<string, unknown>;
            for (const expression of query.columns) {
              if (typeof expression !== 'object' || !expression) continue;
              const { sql, bindings } = expression as unknown as { sql: string; bindings: string[] };
              if (sql === '?::text as task_name') projected.task_name = bindings[0];
              if (sql === 'NULL::text as ??') projected[bindings[0]] = null;
            }
            return projected;
          });
        }
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return query;
  } }),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: null, assigned_to: null }),
  getPhaseById: async () => state.phases[0],
} }));
vi.mock('../models/taskDependency', () => ({ default: {
  getTaskDependencies: async () => structuredClone(state.dependencies),
} }));
vi.mock('../models/projectTask', () => ({ default: {
  getTasksByPhase: async () => state.tasks,
  getTaskTicketLinksForTasks: async () => [],
  getTaskResourcesForTasks: async () => [],
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  authorizeProjectsByIds: async (_trx: unknown, _tenant: string, _user: unknown, ids: string[]) =>
    ids.map(project_id => ({
      project: { project_id }, allowed: true, redactedFields: [], governed: false, ...state.decisions.get(project_id),
    })),
  createProjectReadAuthorizer: async () => async (project: { project_id?: string }) =>
    state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: async () => [] }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('./projectActions', () => ({ getProjectTaskStatuses: async () => [] }));

import { getAllProjectTasksForListView, getProjectTaskData, getTaskDependencies, getTasksForPhase } from './projectTaskActions';

describe('dependency endpoint project authorization and projection', () => {
  beforeEach(() => state.decisions.clear());

  it.each([
    { field: 'description', hidden: true },
    { field: 'fields.project_task.description', hidden: true },
    { field: 'fields.values.description_rich_text', hidden: true },
    { field: 'projects.description', hidden: false },
  ])('projects both description representations in task loaders for $field', async ({ field, hidden }) => {
    state.decisions.set('p1', { allowed: true, redactedFields: [field] });
    for (const result of [
      await getTasksForPhase('phase-request'),
      await getAllProjectTasksForListView('p1'),
      await getProjectTaskData('p1'),
    ]) {
      expect(result).toMatchObject({ tasks: [{ task_id: 'request', task_name: 'Requested task' }] });
      if (hidden) {
        expect((result as any).tasks[0].description ?? null).toBeNull();
        expect((result as any).tasks[0].description_rich_text ?? null).toBeNull();
        expect(JSON.stringify(result)).not.toContain('Private rich content');
      } else {
        expect(result).toMatchObject({ tasks: [state.tasks[0]] });
      }
    }
  });

  it('suppresses a denied endpoint and clears specifically protected endpoint fields', async () => {
    state.decisions.set('p2', { allowed: false, redactedFields: [] });
    state.decisions.set('p3', { allowed: true, redactedFields: ['project_tasks.task_name', 'project_tasks.wbs_code'] });

    const result = await getTaskDependencies('request');

    expect(result.predecessors).toHaveLength(1);
    expect(result.predecessors[0]).toMatchObject({
      predecessor_task_name: 'Project task',
      predecessor_task_wbs_code: null,
      predecessor_task: { task_name: 'Project task', wbs_code: null },
    });
  });

  it.each(['tasks.task_name', 'fields.project_tasks.task_name', 'fields.values.task_name'])(
    'masks names through the canonical %s alias',
    async (field) => {
      state.decisions.set('p3', { allowed: true, redactedFields: [field] });
      const result = await getTaskDependencies('request');
      expect(result.predecessors[1]).toMatchObject({
        predecessor_task_name: 'Project task',
        predecessor_task: { task_name: 'Project task', wbs_code: '1.8' },
      });
      expect(JSON.stringify(result)).not.toContain('Redact name');
    },
  );

  it('suppresses wildcard protected endpoints while retaining unrestricted endpoint metadata', async () => {
    state.decisions.set('p2', { allowed: true, redactedFields: ['*'] });

    const result = await getTaskDependencies('request');

    expect(result.predecessors).toHaveLength(1);
    expect((result as any).predecessors[0].predecessor_task.task_name).toBe('Redact name');
    expect((result as any).successors[0].successor_task).toMatchObject({ task_name: 'Visible task', wbs_code: '2.1' });
  });

  it.each([
    ['phase reader', () => getTasksForPhase('phase-request'), (result: any) => result.taskDependencies.request.predecessors],
    ['list reader', () => getAllProjectTasksForListView('p1'), (result: any) => result.taskDependencies.request.predecessors],
    ['task-data reader', () => getProjectTaskData('p1'), (result: any) => result.taskDependencies.request.predecessors],
  ])('projects endpoint metadata in the %s', async (_name, read, getDeps) => {
    state.decisions.set('p2', { allowed: false, redactedFields: [] });
    state.decisions.set('p3', { allowed: true, redactedFields: ['project_tasks.task_name', 'project_tasks.wbs_code'] });
    const result = await read();
    const dependencies = getDeps(result);
    expect(dependencies).toHaveLength(1);
    expect(dependencies[0].predecessor_task.task_name).toBe('Project task');
    expect(dependencies[0].predecessor_task.wbs_code).toBeNull();
  });

  it.each([
    ['phase reader', () => getTasksForPhase('phase-request'), (result: any) => result.taskDependencies.request.predecessors],
    ['list reader', () => getAllProjectTasksForListView('p1'), (result: any) => result.taskDependencies.request.predecessors],
    ['task-data reader', () => getProjectTaskData('p1'), (result: any) => result.taskDependencies.request.predecessors],
  ])('preserves allowed endpoint metadata in the %s', async (_name, read, getDeps) => {
    const result = await read();
    const dependencies = getDeps(result);
    expect(dependencies).toHaveLength(2);
    expect(dependencies[1].predecessor_task).toMatchObject({ task_name: 'Redact name', wbs_code: '1.8' });
  });

  it.each([
    ['phase reader', () => getTasksForPhase('phase-request'), (result: any) => result.taskDependencies.request.predecessors],
    ['list reader', () => getAllProjectTasksForListView('p1'), (result: any) => result.taskDependencies.request.predecessors],
    ['task-data reader', () => getProjectTaskData('p1'), (result: any) => result.taskDependencies.request.predecessors],
  ])('suppresses wildcard-redacted endpoint metadata in the %s', async (_name, read, getDeps) => {
    state.decisions.set('p2', { allowed: true, redactedFields: ['project_tasks.*'] });
    const result = await read();
    const dependencies = getDeps(result);
    expect(dependencies).toHaveLength(1);
    expect(dependencies[0].predecessor_task.task_name).toBe('Redact name');
  });
});
