import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  phases: [{ phase_id: 'phase1', project_id: 'p1', phase_name: 'Private phase', wbs_code: '1.1' }],
  mappings: [{ project_status_mapping_id: 'map1', mapping_id: 'map1', project_id: 'p1', phase_id: null, status_id: null, standard_status_id: 'ss1', is_standard: true, custom_name: null, display_order: 1, is_visible: true, name: 'Ready', is_closed: false }],
  projects: [{ project_id: 'p1', project_name: 'Visible project', is_inactive: false, client_id: 'c1', assigned_to: 'u1' }],
  addMapping: vi.fn((_trx: unknown, _tenant: string, _projectId: string, mapping: Record<string, unknown>) => {
    state.mappings.push({ project_status_mapping_id: 'map-created', project_id: 'p1', ...mapping } as any);
  }),
  authorizationInputs: [] as Array<{ action: string; client_id?: string | null; assigned_to?: string | null }>,
  coarseUpdateAllowed: true,
  statusWrites: [] as string[],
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
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_user: unknown, _resource: string, action: string) => action !== 'update' || state.coarseUpdateAllowed }));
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
        whereNull() { return this; },
        andWhere() { return this; },
        then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) { return Promise.resolve(queryRows(table)).then(resolve, reject); },
      };
      return builder;
    },
  }),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, projectId: string) => ({ ...state.projects[0], project_id: projectId }),
  getAll: async () => state.projects,
  getByIds: async () => state.projects,
  getMaskedByIds: async (_trx: unknown, _tenant: string, _ids: string[], fields: string[]) =>
    state.projects.map(project => Object.fromEntries(
      Object.entries(project).map(([field, value]) => [field, fields.includes(field) ? null : value]),
    )),
  getPhases: async () => state.phases,
  getProjectStatusMappings: async () => state.mappings,
  getEffectiveStatusMappings: async () => state.mappings,
  getStandardStatusesByType: async () => [{ standard_status_id: 'ss1', name: 'Ready', is_closed: false, display_order: 1 }],
  addProjectStatusMapping: async (...args: unknown[]) => {
    state.addMapping(args[0], args[1] as string, args[2] as string, args[3] as Record<string, unknown>);
    return {} as any;
  },
  addStatusToProject: async () => {
    state.statusWrites.push('statuses');
    state.statusWrites.push('project_status_mappings');
    return { status_id: 'status-new' };
  },
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  authorizeProjectsByIds: async (_trx: unknown, _tenant: string, _user: unknown, ids: string[]) =>
    state.projects.filter(project => ids.includes(project.project_id)).map(project => {
      state.authorizationInputs.push({ action: 'read', client_id: project.client_id, assigned_to: project.assigned_to });
      const decision = state.decisions.get(`read:${project.project_id}`) ?? state.decisions.get(project.project_id);
      return { project, allowed: true, redactedFields: [], governed: false, ...decision };
    }),
}));
vi.mock('../lib/projectReadAuthorization', () => ({
  createProjectReadAuthorizer: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string; client_id?: string | null; assigned_to?: string | null }) => {
    state.authorizationInputs.push({ action, client_id: project.client_id, assigned_to: project.assigned_to });
    return state.decisions.get(`${action}:${project.project_id}`) ?? state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] };
  },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntities: async () => [] } }));

import { getProjectTreeData, getProjectsWithPhases } from './projectActions';

describe('project phase and status tree projection', () => {
  beforeEach(() => {
    state.decisions.clear();
    state.authorizationInputs = [];
    state.coarseUpdateAllowed = true;
    state.statusWrites = [];
    state.mappings = [{ project_status_mapping_id: 'map1', mapping_id: 'map1', project_id: 'p1', phase_id: null, status_id: null, standard_status_id: 'ss1', is_standard: true, custom_name: null, display_order: 1, is_visible: true, name: 'Ready', is_closed: false }];
    state.addMapping.mockClear();
  });

  it('projects phase and status source fields in getProjectsWithPhases', async () => {
    state.decisions.set('p1', { allowed: true, redactedFields: ['project_phases.phase_name', 'statuses.name'] });

    const result = await getProjectsWithPhases();

    // A phase whose name is hidden is left out of the picker; the tree shows it under the neutral title instead.
    expect(result).toMatchObject([{ project_name: 'Visible project', phases: [] }]);
  });

  it.each(['status.name', 'status.*', 'standard_status.name', 'standard_status.*'])(
    'honors the canonical %s status alias in phase lists', async (field) => {
      state.decisions.set('p1', { allowed: true, redactedFields: [field] });
      const result = await getProjectsWithPhases();
      expect(result[0].phases[0].statuses).toEqual([]);
    },
  );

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
    expect(await getProjectTreeData('p1')).toMatchObject([{ children: [{ label: 'Project phase' }] }]);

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

  it('keeps read-only tree responses and skips bootstrap without coarse project:update permission', async () => {
    state.mappings = [];
    state.coarseUpdateAllowed = false;

    const result = await getProjectTreeData('p1');

    expect(result).toMatchObject([{ label: 'Visible project', children: [{ label: 'Private phase' }] }]);
    expect(state.addMapping).not.toHaveBeenCalled();
  });

  it('bootstraps defaults for unrestricted update access and preserves allowed phase labels', async () => {
    state.mappings = [];

    await getProjectTreeData('p1');

    expect(state.addMapping).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['wildcard', ['project_status_mappings.*']],
    ['mapping custom name', ['project_status_mappings.custom_name']],
    ['status label', ['status.name']],
    ['status wildcard', ['status.*']],
    ['standard status label', ['standard_status.name']],
    ['standard status wildcard', ['standard_status.*']],
  ])('does not bootstrap defaults under %s update redaction', async (_name, redactedFields) => {
    state.mappings = [];
    state.decisions.set('update:p1', { allowed: true, redactedFields });

    await getProjectTreeData('p1');

    expect(state.addMapping).not.toHaveBeenCalled();
  });

  it.each([
    ['read mapping custom name', ['project_status_mappings.custom_name'], []],
    ['read mapping wildcard', ['project_status_mappings.*'], []],
    ['update generated id', [], ['project_status_mappings.project_status_mapping_id']],
    ['update tenant', [], ['project_status_mappings.tenant']],
  ])('does not bootstrap when %s restricts a persisted mapping field', async (_name, readFields, updateFields) => {
    state.mappings = [];
    state.decisions.set('p1', { allowed: true, redactedFields: readFields });
    state.decisions.set('update:p1', { allowed: true, redactedFields: updateFields });

    await getProjectTreeData('p1');

    expect(state.addMapping).not.toHaveBeenCalled();
  });

  it.each([
    ['mapping identifier', 'project_status_mappings.project_status_mapping_id'],
    ['mapping tenant', 'project_status_mappings.tenant'],
  ])('does not create custom statuses when %s is update-redacted', async (_name, field) => {
    const { addStatusToProject } = await import('./projectActions');
    state.decisions.set('update:p1', { allowed: true, redactedFields: [field] });

    await addStatusToProject('p1', { name: 'New', status_type: 'project_task' } as any);

    expect(state.statusWrites).toEqual([]);
  });

  it('creates a custom status and mapping when all persisted fields are writable', async () => {
    const { addStatusToProject } = await import('./projectActions');

    await addStatusToProject('p1', { name: 'New', status_type: 'project_task' } as any);

    expect(state.statusWrites).toEqual(['statuses', 'project_status_mappings']);
  });

  it.each(['client_id', 'assigned_to'])('retains the original project decision when %s is also redacted', async (parentField) => {
    state.projects[0].client_id = 'client-original';
    state.decisions.set('p1', { allowed: true, redactedFields: [parentField, 'project_tasks.task_name'] });
    state.decisions.set('update:p1', { allowed: true, redactedFields: [] });
    state.mappings = [];

    await getProjectTreeData('p1');

    expect(state.addMapping).toHaveBeenCalledTimes(1);
    expect(state.authorizationInputs).toEqual([
      { action: 'read', client_id: 'client-original', assigned_to: 'u1' },
      { action: 'update', client_id: 'client-original', assigned_to: 'u1' },
    ]);
  });
});
