import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasPermission = vi.hoisted(() => vi.fn(async () => true));
const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  linkedTasks: [
    { link_id: 'l1', task_id: 'task1', task_name: 'Visible task', project_id: 'p1', project_name: 'Project one', phase_id: 'phase1', phase_name: 'Phase one', status_name: 'Active', is_closed: false, bill_under_project: true },
    { link_id: 'l2', task_id: 'task2', task_name: 'Protected task', project_id: 'p2', project_name: 'Project two', phase_id: 'phase2', phase_name: 'Phase two', status_name: 'Blocked', is_closed: true, bill_under_project: true },
  ],
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  tenantDb: () => ({ tenantJoin: () => undefined, table: (name: string) => {
    const table = name.replace(/ as .*/, '');
    const alias = name.includes(' as ') ? name.split(' as ')[1] : table;
    const query: any = {
      filters: {} as Record<string, unknown>,
      where(filter: Record<string, unknown>) { Object.assign(this.filters, filter); return this; },
      whereIn() { return this; },
      whereNotNull() { return this; },
      async select() {
        if (table === 'project_tasks' && alias === 'project_tasks') return state.linkedTasks.map((task) => ({ task_id: task.task_id, assigned_to: task.task_id === 'task2' ? 'u1' : null, assigned_team_id: null }));
        if (table === 'tickets') return [{ ticket_id: 'ticket1', assigned_to: 'u1', assigned_team_id: null }];
        return [];
      },
      async first() {
        if (table === 'project_tasks' && alias === 'pt') {
          const taskId = String(this.filters['pt.task_id']);
          const row = state.linkedTasks.find((task) => task.task_id === taskId);
          return row ? { project_id: row.project_id } : undefined;
        }
        return undefined;
      },
    };
    return query;
  } }),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: null, assigned_to: null }),
} }));
vi.mock('../models/projectTask', () => ({ default: {
  getLinkedTasksForTicket: async () => structuredClone(state.linkedTasks),
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async () => async (project: { project_id?: string }) =>
    state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));

import { getLinkedTasksForTicketAction } from './projectTaskActions';

describe('linked tasks returned for tickets', () => {
  beforeEach(() => {
    state.decisions.clear();
    hasPermission.mockReset();
    hasPermission.mockResolvedValue(true);
  });

  it('applies the owning project decision for administrators', async () => {
    state.decisions.set('p2', { allowed: false, redactedFields: [] });

    const result = await getLinkedTasksForTicketAction('ticket1');

    expect(result[0]).toMatchObject({ task_name: 'Visible task', project_name: 'Project one', restricted: false });
    expect(result[1]).toMatchObject({ task_name: '', project_name: null, phase_name: null, status_name: null, is_closed: null, restricted: true });
  });

  it('applies project decisions in the assigned-user path and projects protected fields', async () => {
    hasPermission.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    state.decisions.set('p2', { allowed: true, redactedFields: ['project_phases.phase_name', 'statuses.name'] });

    const result = await getLinkedTasksForTicketAction('ticket1');

    expect(result[1]).toMatchObject({ task_name: 'Protected task', project_name: 'Project two', phase_name: null, status_name: null, is_closed: null, restricted: true });
  });

  it.each([
    ['status.name', null],
    ['status.*', null],
    ['standard_status.name', null],
    ['standard_status.*', null],
    ['project.*', 'restricted'],
  ])('projects linked-task labels for administrator decisions with %s redaction', async (field, expected) => {
    state.decisions.set('p2', { allowed: true, redactedFields: [field] });
    const result = await getLinkedTasksForTicketAction('ticket1');
    if (expected === 'restricted') {
      expect(result[1]).toMatchObject({ task_name: '', project_name: null, restricted: true });
    } else {
      expect(result[1].status_name).toBeNull();
    }
  });

  it.each([
    ['denied', { allowed: false, redactedFields: [] }, true],
    ['specific', { allowed: true, redactedFields: ['project_phases.phase_name', 'status.name'] }, false],
    ['wildcard', { allowed: true, redactedFields: ['*'] }, true],
    ['unrestricted', { allowed: true, redactedFields: [] }, false],
  ])('uses the assigned-user parent decision for %s access', async (_case, decision, restricted) => {
    hasPermission.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    state.decisions.set('p2', decision);
    const result = await getLinkedTasksForTicketAction('ticket1');
    if (restricted) {
      expect(result[1]).toMatchObject({ task_name: '', project_name: null, restricted: true });
    } else if (_case === 'specific') {
      expect(result[1]).toMatchObject({ task_name: 'Protected task', project_name: 'Project two', phase_name: null, status_name: null });
    } else {
      expect(result[1]).toMatchObject({ task_name: 'Protected task', project_name: 'Project two', phase_name: 'Phase two', status_name: 'Blocked', restricted: false });
    }
  });
});
