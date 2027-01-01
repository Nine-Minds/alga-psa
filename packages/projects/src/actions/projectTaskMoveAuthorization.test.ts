import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  projectChecks: [] as string[],
  task: { task_id: 'task1', phase_id: 'source-phase', project_status_mapping_id: 'source-map', task_name: 'Move me', description: 'body', assigned_to: null, estimated_hours: 1, actual_hours: 0, due_date: null, wbs_code: '1.1', order_key: 'a0' } as Record<string, any>,
  phases: {
    'source-phase': { phase_id: 'source-phase', project_id: 'p1', wbs_code: '1' },
    'dest-phase': { phase_id: 'dest-phase', project_id: 'p2', wbs_code: '2' },
  } as Record<string, any>,
  mappings: {
    'source-map': { project_status_mapping_id: 'source-map', project_id: 'p1', phase_id: null },
    'dest-map': { project_status_mapping_id: 'dest-map', project_id: 'p2', phase_id: 'dest-phase' },
  } as Record<string, any>,
  writes: [] as Array<{ table: string; data: Record<string, unknown> }>,
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ fn: { now: () => new Date() }, raw: () => '' }),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({ tenantJoin: () => undefined, table: (name: string) => {
    const table = name.replace(/ as .*/, '');
    const filters: Record<string, unknown> = {};
    const builder: any = {
      where(filter: Record<string, unknown> | string, value?: unknown) { if (typeof filter === 'string') filters[filter] = value; else Object.assign(filters, filter); return builder; },
      select() { return builder; },
      andWhere(field: string, value: unknown) { return builder.where(field, value); },
      orderBy() {
        if (table === 'project_status_mappings') {
          return Object.values(state.mappings).filter(mapping =>
            mapping.project_id === filters['psm.project_id'] && mapping.phase_id === filters['psm.phase_id']);
        }
        return builder;
      },
      async first() {
        if (table === 'project_phases') return state.phases[String(filters.phase_id)];
        return null;
      },
      update(data: Record<string, unknown>) {
        state.writes.push({ table, data: { ...data } });
        if (table === 'project_tasks') Object.assign(state.task, data);
        return builder;
      },
      async returning() { return [{ ...state.task }]; },
    };
    return builder;
  } }),
}));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
  getPhaseById: async (_trx: unknown, _tenant: string, phaseId: string) => state.phases[phaseId] ?? null,
  getProjectStatusMapping: async (_trx: unknown, _tenant: string, mappingId: string) => state.mappings[mappingId] ?? null,
} }));
vi.mock('@alga-psa/shared/lib/projects/projectTaskWriteCore', () => ({
  moveProjectTaskToPhase: async (_trx: unknown, _tenant: string, _actor: unknown, move: { phaseId: string; statusMappingId: string }) => {
    const data = { phase_id: move.phaseId, project_status_mapping_id: move.statusMappingId, wbs_code: '2.1' };
    state.writes.push({ table: 'project_tasks', data });
    Object.assign(state.task, data);
    return { task: { ...state.task } };
  },
}));
vi.mock('../models/projectTask', () => ({ default: {
  getTaskById: async () => ({ ...state.task }),
  getTaskTicketLinks: async () => [],
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  authorizeProjectsByIds: async (_trx: unknown, _tenant: string, _user: unknown, ids: string[]) =>
    ids.map(project_id => ({ project: { project_id }, allowed: true, redactedFields: [], governed: false })),
  createProjectReadAuthorizer: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string }) => {
    if (action === 'update') state.projectChecks.push(project.project_id ?? '');
    return action === 'read' ? { allowed: true, redactedFields: [] } : state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] };
  },
}));
vi.mock('../lib/projectTaskReadProjection', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/projectTaskReadProjection')>(),
  loadAuthorizedProjectTasks: async () => [{ ...state.task }],
}));
vi.mock('../lib/orderingUtils', () => ({ OrderingService: { generateKeyForPosition: () => 'b0' } }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: async () => [] }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));

import { moveTaskToPhase } from './projectTaskActions';

describe('cross-project task move authorization', () => {
  beforeEach(() => {
    state.decisions.clear();
    state.projectChecks = [];
    state.task = { task_id: 'task1', phase_id: 'source-phase', project_status_mapping_id: 'source-map', task_name: 'Move me', description: 'body', assigned_to: null, estimated_hours: 1, actual_hours: 0, due_date: null, wbs_code: '1.1', order_key: 'a0' };
    state.writes = [];
  });

  it.each(['p1', 'p2'])('denies before task and link writes when affected parent %s denies update', async (projectId) => {
    state.decisions.set(projectId, { allowed: false, redactedFields: [] });
    await moveTaskToPhase('task1', 'dest-phase', 'dest-map');
    if (projectId === 'p2') {
      expect(state.projectChecks).toContain('p1');
      expect(state.projectChecks).toContain('p2');
    }
    expect(state.writes).toEqual([]);
    expect(state.task.phase_id).toBe('source-phase');
  });

  it.each([
    ['wildcard', ['project.*']],
    ['phase field', ['project_task.phase_id']],
  ])('denies source-to-destination move under %s redaction', async (_label, redactedFields) => {
    state.decisions.set('p2', { allowed: true, redactedFields });
    await moveTaskToPhase('task1', 'dest-phase', 'dest-map');
    expect(state.writes).toEqual([]);
    expect(state.task.phase_id).toBe('source-phase');
  });

  it('moves the task when both parents allow', async () => {
    const result = await moveTaskToPhase('task1', 'dest-phase', 'dest-map');
    expect(result).toMatchObject({ phase_id: 'dest-phase', project_status_mapping_id: 'dest-map', wbs_code: '2.1' });
    expect(state.task.phase_id).toBe('dest-phase');
    expect(state.writes.map((write) => write.table)).toEqual(['project_tasks']);
  });
});
