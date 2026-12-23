import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [{ project_id: 'p1', project_name: 'Visible', description: 'secret', client_id: 'c1', assigned_to: 'u1' }],
  loadMasked: vi.fn(),
  loadUnrestricted: vi.fn(),
  decision: { allowed: true, redactedFields: ['*'] },
  update: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: 'tenant' }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: 'tenant' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  tenantDb: () => ({
    table: () => ({
      orderBy() { return this; },
      select: async () => h.rows.map(({ project_id }) => ({ project_id })),
    }),
  }),
  registerAfterCommit: vi.fn(),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async () => h.rows[0],
  getByIds: h.loadUnrestricted,
  getMaskedByIds: h.loadMasked,
  update: h.update,
} }));
async function authorizeProjectsByIds(_trx: unknown, _tenant: string, _user: unknown, ids: string[]) {
  return h.rows.filter(({ project_id }) => ids.includes(project_id)).map(project => ({ project, ...h.decision, governed: false }));
}
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({ authorizeProjectsByIds }));
vi.mock('../lib/projectReadAuthorization', () => ({
  authorizeProjectsByIds,
  createProjectReadAuthorizer: async () => async () => h.decision,
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientLogoUrlsBatch: async () => new Map() }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntities: async () => [] } }));

import { getProject, getProjects, loadProjectListItemsByIds, updateProject } from './projectActions';

describe('project list/detail authorization and enrichment', () => {
  beforeEach(() => {
    h.loadUnrestricted.mockReset().mockResolvedValue(h.rows);
    h.loadMasked.mockReset().mockImplementation(async (_trx, _tenant, _ids, fields: string[]) =>
      h.rows.map(project => ({
        ...project,
        ...(fields.includes('description') ? { description: null } : {}),
        ...(fields.includes('client_id') ? { client_id: null, client_name: null } : {}),
        ...(fields.includes('project_name') ? { project_name: 'Project' } : {}),
      })));
    h.decision = { allowed: true, redactedFields: ['*'] };
    h.update.mockClear();
  });

  it('list, detail, and by-id readers mask hidden description and client fields in the display projection', async () => {
    h.decision.redactedFields = ['description', 'client_id'];
    const list = await getProjects();
    const detail = await getProject('p1');
    const byId = await loadProjectListItemsByIds(['p1']);
    for (const project of [list[0], detail, 'projects' in byId ? byId.projects[0] : null]) {
      expect(project).toMatchObject({ project_id: 'p1', project_name: 'Visible' });
      expect(project).toMatchObject({ description: null, client_id: null, client_name: null });
    }
  });

  it('denied records are absent from list and detail results', async () => {
    h.decision = { allowed: false, redactedFields: [] };
    expect(await getProjects()).toEqual([]);
    expect(await getProject('p1')).toBeNull();
  });

  it('rejects updating a redacted field before persisting changes', async () => {
    h.decision.redactedFields = ['description'];
    await expect(updateProject('p1', { description: 'replacement' })).resolves.toEqual({
      permissionError: 'Permission denied: Cannot update redacted project field',
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('wildcard redaction suppresses list and detail records before loading a display projection', async () => {
    const projects = await getProjects();
    expect(projects).toEqual([]);
    expect(h.loadUnrestricted).not.toHaveBeenCalled();
    expect(h.loadMasked).not.toHaveBeenCalled();
    const project = await getProject('p1');
    expect(project).toBeNull();
    expect(h.loadUnrestricted).not.toHaveBeenCalled();
    expect(h.loadMasked).not.toHaveBeenCalled();
  });

  it('project name redaction gives a neutral title in list and detail', async () => {
    h.decision.redactedFields = ['project_name'];
    const projects = await getProjects();
    const detail = await getProject('p1');
    expect(projects).toHaveLength(1);
    expect(projects[0]).toHaveProperty('project_name', 'Project');
    expect(detail).toHaveProperty('project_name', 'Project');
  });
});
