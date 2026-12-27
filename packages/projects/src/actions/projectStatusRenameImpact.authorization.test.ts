import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  rows: [
    { status_id: 's1', custom_name: null, project_id: 'p1', project_name: 'Visible' },
    { status_id: 's1', custom_name: null, project_id: 'p2', project_name: 'Denied' },
    { status_id: 's1', custom_name: null, project_id: 'p3', project_name: 'Private name' },
  ],
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (tableName: string) => {
      const builder: any = {
        where(_filter: unknown) { return this; },
        distinct() { return this; },
        orWhereRaw() { return this; },
        select: async () => state.rows,
        first: async () => tableName.includes('statuses') ? { status_id: 's1', name: 'Working' } : undefined,
      };
      return builder;
    },
  }),
}));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: null }),
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async () => async (project: { project_id?: string }) =>
    state.decisions.get(project.project_id ?? '') ?? { allowed: true, redactedFields: [] },
}));

import { getProjectStatusRenameImpact } from './projectTaskStatusActions';

describe('project status rename impact authorization', () => {
  beforeEach(() => {
    state.decisions.clear();
  });

  it('excludes denied projects and projects whose names or mapping labels are protected', async () => {
    state.decisions.set('p2', { allowed: false, redactedFields: [] });
    state.decisions.set('p3', { allowed: true, redactedFields: ['projects.project_name'] });

    const result = await getProjectStatusRenameImpact('s1');

    expect(result).toEqual({
      statusName: 'Working',
      following: { columns: 1, projects: ['Visible'] },
      keeping: { columns: 0, projects: [] },
    });
  });

  it('keeps unrestricted project impact details intact', async () => {
    state.decisions.set('p3', { allowed: true, redactedFields: [] });

    const result = await getProjectStatusRenameImpact('s1');

    expect(result).toMatchObject({ following: { columns: 3, projects: ['Denied', 'Private name', 'Visible'] } });
  });

  it('suppresses wildcard-redacted projects', async () => {
    state.decisions.set('p3', { allowed: true, redactedFields: ['*'] });

    const result = await getProjectStatusRenameImpact('s1');

    expect(result).toMatchObject({ following: { columns: 2, projects: ['Denied', 'Visible'] } });
  });

  it('does not count projects whose status display source is protected', async () => {
    state.decisions.set('p3', { allowed: true, redactedFields: ['project_status_mappings.custom_name'] });

    const result = await getProjectStatusRenameImpact('s1');

    expect(result).toMatchObject({ following: { columns: 2, projects: ['Denied', 'Visible'] } });
  });

  it.each(['status.name', 'status.*', 'standard_status.name', 'standard_status.*'])(
    'does not expose rename impact for a project with %s redaction', async (field) => {
      state.decisions.set('p3', { allowed: true, redactedFields: [field] });
      const result = await getProjectStatusRenameImpact('s1');
      expect(result.following.projects).not.toContain('Private name');
      expect(result.following.columns).toBe(2);
    },
  );
});
