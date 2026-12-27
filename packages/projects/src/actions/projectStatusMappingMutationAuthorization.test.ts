import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decision: { allowed: true, redactedFields: [] as string[] },
  fault: null as 'subject' | 'rules' | null,
  writes: [] as Array<{ table: string; data?: Record<string, unknown> }>,
  mapping: { project_status_mapping_id: 'm1', project_id: 'p1', phase_id: 'phase1', status_id: 's1', standard_status_id: null, is_standard: false, custom_name: 'Phase status', display_order: 1, is_visible: true, status_name: 'Open', is_closed: false } as Record<string, any>,
  replacement: { project_status_mapping_id: 'm2', project_id: 'p1', phase_id: 'phase1', status_id: 's2', standard_status_id: null, is_standard: false, custom_name: 'Open', display_order: 2, is_visible: true, status_name: 'Open', is_closed: false } as Record<string, any>,
  phaseMappings: [] as any[],
  defaultMappings: [] as any[],
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ raw: async () => undefined }),
  tenantDb: () => ({ tenantJoin: () => undefined, table: (name: string) => {
    const table = name.replace(/ as .*/, '');
    const filters: Record<string, unknown> = {};
    let inserted: Record<string, unknown> = {};
    const builder: any = {
      where(filter: Record<string, unknown> | string, value?: unknown) { if (typeof filter === 'string') filters[filter] = value; else Object.assign(filters, filter); return builder; },
      andWhere() { return builder; }, whereIn() { return builder; }, whereNull() { return builder; }, whereNot() { return builder; },
      orderBy() { return builder; }, distinct() { return builder; }, count() { filters.__count = true; return builder; }, max() { filters.__max = true; return builder; },
      select() { return Promise.resolve([]); },
      async first() {
        if (filters.__count) return { count: '1' };
        if (filters.__max) return { max: 0 };
        if (table === 'project_phases') return { phase_id: 'phase1', project_id: 'p1' };
        if (table === 'project_status_mappings') return String(filters.project_status_mapping_id) === 'm2' ? { ...state.replacement } : { ...state.mapping };
        return undefined;
      },
      insert(data: Record<string, unknown>) { inserted = data; state.writes.push({ table, data }); return builder; },
      async returning() { return [inserted]; },
      async update(data: Record<string, unknown>) { state.writes.push({ table, data }); return 1; },
      async del() { state.writes.push({ table }); return 1; },
      then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) { return Promise.resolve([]).then(resolve, reject); },
    };
    return builder;
  } }),
}));
vi.mock('@alga-psa/shared/lib/projects/projectTaskWriteCore', () => ({
  remapProjectTaskStatuses: async () => { state.writes.push({ table: 'project_tasks' }); return 1; },
}));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
  addProjectStatusMapping: async (_trx: unknown, _tenant: string, projectId: string, data: Record<string, unknown>) => {
    state.writes.push({ table: 'project_status_mappings', data: { ...data, project_id: projectId } });
    return { ...data, project_id: projectId };
  },
  copyProjectStatusMappingsToPhase: async () => { state.writes.push({ table: 'mapping-copy' }); state.writes.push({ table: 'task-status-remap' }); return []; },
  getProjectStatusMappings: async (_trx: unknown, _tenant: string, _projectId: string, phaseId?: string | null) => phaseId ? state.phaseMappings : state.defaultMappings,
  statusMappingSemanticKey: (mapping: Record<string, unknown>) => String(mapping.status_id ?? mapping.standard_status_id),
}, statusMappingSemanticKey: (mapping: Record<string, unknown>) => String(mapping.status_id ?? mapping.standard_status_id) }));
vi.mock('../lib/projectStatusMappingUtils', () => ({
  getScopedProjectStatusMappings: async (_trx: unknown, _tenant: string, _projectId: string, phaseId?: string | null) => phaseId ? state.phaseMappings : state.defaultMappings,
}));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => {
    if (state.fault === 'subject') throw new Error('Subject lookup failed');
    return async () => {
      if (state.fault === 'rules') throw new Error('Rule lookup failed');
      return action === 'read' ? { allowed: true, redactedFields: [] } : state.decision;
    };
  },
}));
vi.mock('@alga-psa/authorization/kernel', () => ({
  BuiltinAuthorizationKernelProvider: class {}, BundleAuthorizationKernelProvider: class {}, RequestLocalAuthorizationCache: class {},
  createAuthorizationKernel: () => ({ authorizeResource: async () => ({ allowed: true, redactedFields: [] }) }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: async () => [] }));

import { addStatusToProject, copyProjectStatusesToPhase, deleteProjectStatusMapping, removePhaseStatuses, reorderProjectStatuses, getProjectStatusMappings, updateProjectStatusMapping } from './projectTaskStatusActions';

const actions = {
  create: () => addStatusToProject('p1', { status_id: 's3', custom_name: 'New', is_visible: true }),
  copy: () => copyProjectStatusesToPhase('p1', 'phase1'),
  removePhase: () => removePhaseStatuses('phase1'),
  delete: () => deleteProjectStatusMapping('m1', 'm2'),
  reorder: () => reorderProjectStatuses('p1', [{ mapping_id: 'm1', display_order: 4 }]),
};

describe('status mapping mutations authorize all writes before persistence', () => {
  beforeEach(() => {
    state.decision = { allowed: true, redactedFields: [] };
    state.fault = null;
    state.writes = [];
    state.mapping = { project_status_mapping_id: 'm1', project_id: 'p1', phase_id: 'phase1', status_id: 's1', standard_status_id: null, is_standard: false, custom_name: 'Phase status', display_order: 1, is_visible: true, status_name: 'Open', is_closed: false };
    state.replacement = { project_status_mapping_id: 'm2', project_id: 'p1', phase_id: 'phase1', status_id: 's2', standard_status_id: null, is_standard: false, custom_name: 'Open', display_order: 2, is_visible: true, status_name: 'Open', is_closed: false };
    state.phaseMappings = [state.mapping];
    state.defaultMappings = [state.replacement];
  });

  it.each(['subject', 'rules'] as const)('T003 aborts all scoped status operations on %s lookup failure', async (fault) => {
    state.fault = fault;
    for (const invoke of [
      ...Object.values(actions),
      () => updateProjectStatusMapping('m1', { custom_name: 'Denied' }),
      () => getProjectStatusMappings('p1'),
    ]) {
      await expect(invoke()).rejects.toThrow(/lookup failed/i);
    }
    expect(state.writes).toEqual([]);
  });

  it.each(Object.keys(actions) as Array<keyof typeof actions>)('%s blocks a clean-read/denied-update before primary or secondary writes', async (action) => {
    state.decision = { allowed: false, redactedFields: [] };
    await actions[action]();
    expect(state.writes).toEqual([]);
  });

  it.each(Object.keys(actions) as Array<keyof typeof actions>)('%s blocks wildcard update redaction before writes', async (action) => {
    state.decision = { allowed: true, redactedFields: ['project.*'] };
    await actions[action]();
    expect(state.writes).toEqual([]);
  });

  it.each(Object.keys(actions) as Array<keyof typeof actions>)('%s blocks applicable specific child-field redaction before writes', async (action) => {
    state.decision = { allowed: true, redactedFields: [action === 'reorder' ? 'project_status_mapping.display_order' : 'project_status_mapping.custom_name'] };
    await actions[action]();
    expect(state.writes).toEqual([]);
  });

  it.each(Object.keys(actions) as Array<keyof typeof actions>)('%s persists its mapping and any task-status side effects when unrestricted', async (action) => {
    await actions[action]();
    expect(state.writes.length).toBeGreaterThan(0);
    if (action === 'copy' || action === 'removePhase') expect(state.writes.some((write) => write.table === 'task-status-remap' || write.table === 'project_tasks')).toBe(true);
    if (action === 'delete') expect(state.writes.some((write) => write.table === 'project_tasks')).toBe(true);
  });
});
