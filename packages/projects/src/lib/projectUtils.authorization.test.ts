import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  permission: true,
  decision: { allowed: true, governed: false, redactedFields: [] as string[] },
  queriedTables: [] as string[],
  projectIdentity: { project_id: 'p1', client_id: 'c1', assigned_to: null },
}));

function query(table: string) {
  let selected: string[] = [];
  const builder: any = {
    where: () => builder,
    select: (...columns: string[]) => { selected = columns; return builder; },
    first: async () => {
      if (table !== 'projects') return undefined;
      return selected.includes('budgeted_hours')
        ? (state.queriedTables.push('project_budget'), { budgeted_hours: 731 })
        : state.projectIdentity;
    },
    then: (resolve: (value: any[]) => unknown, reject: (error: unknown) => unknown) => {
      state.queriedTables.push(table);
      const rows = table === 'project_tasks' ? [{ is_closed: true }, { is_closed: false }] : [{ billable_duration: 60 }];
      return Promise.resolve(rows).then(resolve, reject);
    },
  };
  return builder;
}

vi.mock('@alga-psa/auth', () => ({ withAuth: (handler: Function) => (...args: any[]) => handler({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => state.permission }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table: (table: string) => query(table), tenantJoin: () => undefined }),
  withTransaction: async (_db: unknown, run: Function) => run({ raw: () => ({}) }),
}));
vi.mock('./projectReadAuthorization', () => ({
  createProjectReadDecider: async () => async () => state.decision,
}));

import { calculateProjectCompletion } from './projectUtils';

describe('calculateProjectCompletion authorization', () => {
  beforeEach(() => {
    state.permission = true;
    state.decision = { allowed: true, governed: false, redactedFields: [] };
    state.queriedTables = [];
  });

  it('denies coarse permission before project or metric reads', async () => {
    state.permission = false;
    await expect(calculateProjectCompletion('p1')).rejects.toThrow('Permission denied');
    expect(state.queriedTables).toEqual([]);
  });

  it('denies excluded records before loading task and time metrics', async () => {
    state.decision = { allowed: false, governed: false, redactedFields: [] };
    await expect(calculateProjectCompletion('p1')).rejects.toThrow('Permission denied');
    expect(state.queriedTables).toEqual([]);
  });

  it.each([
    ['wildcard', '*'],
    ['whole project resource', 'projects'],
    ['prefixed whole project resource', 'fields.projects'],
    ['global fields redaction', 'fields'],
    ['project identifier', 'project_id'],
    ['prefixed project identifier', 'fields.project_id'],
    ['project identifier alias', 'projectId'],
    ['table-qualified project identifier', 'projects.project_id'],
    ['project reference alias', 'project'],
  ])('denies completion metrics when %s redaction hides the project', async (_label, redaction) => {
    state.decision = { allowed: true, governed: false, redactedFields: [redaction] };

    await expect(calculateProjectCompletion('p1')).rejects.toThrow('Permission denied: Cannot read project');
    expect(state.queriedTables).toEqual([]);
  });

  it.each([
    'budgeted_hours', 'fields.budgeted_hours', 'projects.budgeted_hours',
    'values.budgeted_hours', 'fields.values.budgeted_hours',
  ])('omits budget and derived metrics for redaction %s', async (redaction) => {
    state.decision = { allowed: true, governed: false, redactedFields: [redaction] };
    const result = await calculateProjectCompletion('p1');
    expect(state.queriedTables).toEqual(['project_tasks', 'time_entries']);
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      taskCompletionPercentage: 50,
      hoursCompletionPercentage: null,
      totalTasks: 2,
      completedTasks: 1,
      budgetedHours: null,
      spentHours: 1,
      remainingHours: null,
    });
  });

  it.each(['budgeted_hours', 'fields.values.budgeted_hours'])('returns only task metrics for a governed reader with %s closed', async (redaction) => {
    state.decision = { allowed: true, governed: true, redactedFields: [redaction] };
    const result = await calculateProjectCompletion('p1');

    expect(state.queriedTables).toEqual(['project_tasks']);
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      taskCompletionPercentage: 50,
      totalTasks: 2,
      completedTasks: 1,
    });
  });

  it('preserves authorized visible metric values', async () => {
    await expect(calculateProjectCompletion('p1')).resolves.toEqual({
      taskCompletionPercentage: 50,
      hoursCompletionPercentage: (1 / (731 / 60)) * 100,
      totalTasks: 2,
      completedTasks: 1,
      budgetedHours: 731 / 60,
      spentHours: 1,
      remainingHours: 731 / 60 - 1,
    });
    expect(state.queriedTables).toEqual(['project_budget', 'project_tasks', 'time_entries']);
  });
});
