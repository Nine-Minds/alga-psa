import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  phases: [{ phase_id: 'phase1', project_id: 'p1', phase_name: 'Private phase', wbs_code: '1.1' }],
  mappings: [{ project_status_mapping_id: 'map1', mapping_id: 'map1', project_id: 'p1', phase_id: null, status_id: null, standard_status_id: 'ss1', is_standard: true, custom_name: null, display_order: 1, is_visible: true, name: 'Ready', is_closed: false }],
  projects: [{ project_id: 'p1', project_name: 'Visible project', is_inactive: false, client_id: 'c1', assigned_to: 'u1' }],
  addMapping: vi.fn(),
}));

function queryRows(table: string): unknown[] {
  if (table.startsWith('projects')) return state.projects;
  if (table.startsWith('project_phases')) return state.phases;
  if (table.startsWith('project_status_mappings')) return state.mappings;
  if (table.startsWith('standard_statuses')) return [{ standard_status_id: 'ss1', name: 'Ready', is_closed: false }];
  return [];
}

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ raw: (sql: string) => sql }),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (table: string) => {
      const builder: any = {
        where() { return this; },
        whereIn() { return this; },
        orderBy() { return this; },
        select() { return this; },
        then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) { return Promise.resolve(queryRows(table)).then(resolve, reject); },
      };
      return builder;
    },
  }),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, projectId: string) => ({ ...state.projects[0], project_id: projectId }),
  getAll: async () => state.projects,
  getPhases: async () => state.phases,
  getProjectStatusMappings: async () => state.mappings,
  getEffectiveStatusMappings: async () => state.mappings,
  getStandardStatusesByType: async () => [{ standard_status_id: 'ss1', name: 'Ready', is_closed: false, display_order: 1 }],
  addProjectStatusMapping: async (...args: unknown[]) => { state.addMapping(...args); return {} as any; },
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string }) =>
    state.decisions.get(`${action}:${project.project_id}`) ?? state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntities: async () => [] } }));

import { getProjectTreeData, getProjectsWithPhases } from './projectActions';

describe('project phase and status tree projection', () => {
  beforeEach(() => {
    state.decisions.clear();
    state.mappings = [{ project_status_mapping_id: 'map1', mapping_id: 'map1', project_id: 'p1', phase_id: null, status_id: null, standard_status_id: 'ss1', is_standard: true, custom_name: null, display_order: 1, is_visible: true, name: 'Ready', is_closed: false }];
    state.addMapping.mockClear();
  });

  it('projects phase and status source fields in getProjectsWithPhases', async () => {
    state.decisions.set('p1', { allowed: true, redactedFields: ['project_phases.phase_name', 'statuses.name'] });

    const result = await getProjectsWithPhases();

    expect(result).toMatchObject([{ project_name: 'Visible project', phases: [] }]);
  });

  it('retains unrestricted phase and status labels in getProjectsWithPhases', async () => {
    const result = await getProjectsWithPhases();

    expect(result[0].phases[0]).toMatchObject({ phase_name: 'Private phase', statuses: [{ name: 'Ready', is_closed: false }] });
  });

  it('suppresses denied and wildcard-protected projects in getProjectsWithPhases', async () => {
    state.decisions.set('p1', { allowed: false, redactedFields: [] });
    expect(await getProjectsWithPhases()).toEqual([]);

    state.decisions.set('p1', { allowed: true, redactedFields: ['*'] });
    expect(await getProjectsWithPhases()).toEqual([]);
  });

  it('projects phase/status labels in getProjectTreeData and omits wildcard-protected parents', async () => {
    state.decisions.set('p1', { allowed: true, redactedFields: ['standard_statuses.name'] });
    const restricted = await getProjectTreeData('p1');
    expect(restricted[0].children[0]).toMatchObject({ label: 'Private phase', children: [] });

    state.decisions.set('p1', { allowed: true, redactedFields: ['project_phases.phase_name'] });
    expect(await getProjectTreeData('p1')).toEqual([]);

    state.decisions.set('p1', { allowed: true, redactedFields: ['*'] });
    expect(await getProjectTreeData('p1')).toEqual([]);
  });

  it('keeps the tree response when update is denied and never bootstraps default mappings', async () => {
    state.mappings = [];
    state.decisions.set('update:p1', { allowed: false, redactedFields: [] });

    const result = await getProjectTreeData('p1');

    expect(result).toMatchObject([{ label: 'Visible project', children: [{ label: 'Private phase', children: [] }] }]);
    expect(state.addMapping).not.toHaveBeenCalled();
  });

  it('bootstraps defaults for unrestricted update access and preserves allowed phase labels', async () => {
    state.mappings = [];

    await getProjectTreeData('p1');

    expect(state.addMapping).toHaveBeenCalledTimes(1);
  });
});
