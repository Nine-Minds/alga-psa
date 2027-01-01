import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decision: { allowed: true, redactedFields: [] as string[] },
  task: { task_id: 'task1', phase_id: 'phase1', assigned_to: null as string | null, assigned_team_id: null as string | null },
  phase: { phase_id: 'phase1', project_id: 'p1' },
  writes: [] as Array<{ table: string; data?: Record<string, unknown> }>,
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ fn: { now: () => new Date() } }),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({ tenantJoin: () => undefined, table: (name: string) => {
    const table = name.replace(/ as .*/, '');
    const alias = name.includes(' as ') ? name.split(' as ')[1] : table;
    const builder: any = {
      where() { return builder; }, whereIn() { return builder; }, whereNotIn() { return builder; }, andWhere() { return builder; },
      select() {
        if (table === 'team_members') return Promise.resolve([]);
        if (table === 'task_resources') return Promise.resolve([]);
        return builder;
      },
      async first() {
        if (table === 'project_tasks' && alias === 'pt') return { project_id: 'p1' };
        if (table === 'project_tasks') return { ...state.task };
        if (table === 'project_phases') return { ...state.phase };
        if (table === 'teams') return { team_id: 'team1', manager_id: 'lead1' };
        return undefined;
      },
      async update(data: Record<string, unknown>) {
        state.writes.push({ table, data: { ...data } });
        if (table === 'project_tasks') Object.assign(state.task, data);
        return 1;
      },
      async delete() { state.writes.push({ table }); return 1; },
      async insert(data: Record<string, unknown>) { state.writes.push({ table, data: Array.isArray(data) ? { count: data.length } : { ...data } }); return 1; },
    };
    return builder;
  } }),
}));
vi.mock('@alga-psa/shared/lib/projects/projectTaskWriteCore', () => ({
  assignProjectTask: async (_trx: unknown, _tenant: string, _actor: unknown, assignment: Record<string, unknown>) => {
    state.writes.push({ table: 'project_tasks', data: assignment });
  },
}));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  authorizeProjectsByIds: async (_trx: unknown, _tenant: string, _user: unknown, ids: string[]) =>
    ids.map(project_id => ({ project: { project_id }, allowed: true, redactedFields: [], governed: false })),
  createProjectReadAuthorizer: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async () =>
    action === 'read' ? { allowed: true, redactedFields: [] } : state.decision,
}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: async () => undefined }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: async () => [] }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));

import { assignTeamToProjectTask, removeTeamFromProjectTask } from './projectTaskActions';

const actions = {
  assign: () => assignTeamToProjectTask('task1', 'team1'),
  remove: () => removeTeamFromProjectTask('task1', { mode: 'remove_all' }),
};

describe('team assignment routes authorize the task and resource writes', () => {
  beforeEach(() => {
    state.decision = { allowed: true, redactedFields: [] };
    state.task = { task_id: 'task1', phase_id: 'phase1', assigned_to: 'lead1', assigned_team_id: 'team1' };
    state.writes = [];
  });

  it.each(Object.keys(actions) as Array<keyof typeof actions>)('%s leaves primary and resource rows unchanged on denied update access', async (action) => {
    state.decision = { allowed: false, redactedFields: [] };
    await actions[action]();
    expect(state.writes).toEqual([]);
  });

  it.each(Object.keys(actions) as Array<keyof typeof actions>)('%s leaves secondary rows unchanged on wildcard redaction', async (action) => {
    state.decision = { allowed: true, redactedFields: ['project.*'] };
    await actions[action]();
    expect(state.writes).toEqual([]);
  });

  it.each([
    ['assign', 'project_tasks.assigned_to'], ['assign', 'task_resource.additional_user_id'],
    ['remove', 'project_tasks.assigned_team_id'], ['remove', 'task_resource.role'],
  ] as const)('%s blocks its specific child field %s before cleanup', async (action, field) => {
    state.decision = { allowed: true, redactedFields: [field] };
    await actions[action]();
    expect(state.writes).toEqual([]);
  });

  it.each(Object.keys(actions) as Array<keyof typeof actions>)('%s persists task and secondary resource changes when unrestricted', async (action) => {
    await actions[action]();
    expect(state.writes.some((write) => write.table === 'project_tasks')).toBe(true);
    expect(state.writes.some((write) => write.table === 'task_resources')).toBe(true);
  });
});
