import { beforeEach, describe, expect, it, vi } from 'vitest';

const baseRow = () => ({
  project_id: 'p1', project_name: 'Visible', description: 'secret', budgeted_hours: 5400,
  client_id: 'c1', client_name: 'Private client', assigned_to: 'u1',
});
const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, any>>,
  loadMasked: vi.fn(),
  loadUnrestricted: vi.fn(),
  decision: { allowed: true, redactedFields: ['*'] },
  update: vi.fn(),
  findUser: vi.fn(),
  decide: vi.fn(),
  tenant: 'tenant',
  taskName: 'Private task name',
  taskDescription: {
    description: 'Private task markdown',
    description_rich_text: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Private task rich text' }] }]),
  },
}));
const directoryContact = { contact_name_id: 'linked-contact', full_name: 'Linked contact', client_id: 'c1' };

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1', user_type: 'internal' }, { tenant: h.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1', user_type: 'internal' }, { tenant: h.tenant }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  tenantDb: () => ({
    table: (table: string) => {
      if (table === 'contacts') {
        const query = {
          modify: () => query,
          orderBy: () => query,
          select: async () => [directoryContact, { contact_name_id: 'other-contact', full_name: 'Other contact', client_id: 'c2' }],
        };
        return query;
      }
      if (table === 'clients') {
        return { select: () => ({ whereIn: async () => [
          { client_id: 'c1', client_name: 'Private client' },
          { client_id: 'c2', client_name: 'Other client' },
        ] }) };
      }
      if (table === 'project_phases') {
        return { orderBy() { return this; }, select: async () => h.rows.map(({ project_id }) => ({ project_id })) };
      }
      const builder: any = {
        orderBy() { return builder; },
        where: () => builder,
        whereIn: () => builder,
        select: () => Promise.resolve(
          table === 'time_entries' ? [{ billable_duration: 60 }]
            : table === 'project_tasks' ? [{ is_closed: true }]
              : h.rows.map(({ project_id }) => ({ project_id }))),
      };
      return builder;
    },
    tenantJoin: vi.fn(),
  }),
  registerAfterCommit: vi.fn(),
}));
vi.mock('../models/project', () => ({ default: {
  getById: async () => h.rows[0],
  getPhases: async () => [],
  getEffectiveStatusMappings: async () => [],
  getByIds: h.loadUnrestricted,
  getMaskedByIds: h.loadMasked,
  update: h.update,
} }));
// One call per read: the tests count how often the reader's decision is evaluated.
async function authorizeProjectsByIds(_trx: unknown, tenant: string, _user: unknown, ids: string[]) {
  h.decide();
  return h.rows
    .filter(({ project_id }) => tenant === 'tenant' && ids.includes(project_id))
    .map(project => ({ project, ...h.decision, governed: false }));
}
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({ authorizeProjectsByIds }));
vi.mock('../lib/projectReadAuthorization', () => ({
  authorizeProjectsByIds,
  createProjectReadAuthorizer: async () => async () => h.decision,
}));
vi.mock('@alga-psa/formatting/avatarUtils', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/formatting/avatarUtils')>(),
  getContactAvatarUrlsBatch: async () => new Map(),
  getClientLogoUrlsBatch: async () => new Map(),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntities: async () => [] } }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: async () => [],
  findUserById: h.findUser,
}));
vi.mock('../models/projectTask', () => ({ default: {
  getAllTaskChecklistItems: async () => ({}),
  getAllTaskTicketLinks: async () => ({}),
  getAllTaskResources: async () => ({}),
} }));
// Task rows are masked by the real column decision, so the canonical aliases are exercised end to end.
vi.mock('../lib/projectTaskReadProjection', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/projectTaskReadProjection')>();
  return {
    ...original,
    loadAuthorizedProjectTasks: async (_trx: unknown, _tenant: string, _project: string, redactedFields: string[]) => {
      const hidden = original.projectTaskHiddenFields(redactedFields);
      const row: Record<string, unknown> = {
        task_id: 'task-1', phase_id: 'phase-1', task_name: h.taskName, is_closed: hidden.has('is_closed') ? null : true, ...h.taskDescription,
      };
      for (const field of ['description', 'description_rich_text']) if (hidden.has(field)) row[field] = null;
      return [row];
    },
  };
});
vi.mock('../lib/projectPhaseReadProjection', () => ({ loadAuthorizedProjectPhases: async () => [] }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('../../../clients/src/lib/authHelpers', () => ({ hasPermissionAsync: async () => true }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ narrowing: async () => ({ apply: (query: unknown) => query }) }),
}));
vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: { hydrateContactsWithPhoneNumbers: async (rows: unknown[]) => rows },
}));
vi.mock('../../../clients/src/lib/contactLocations', () => ({
  attachContactLocations: async (_db: unknown, _tenant: string, rows: unknown[]) => rows,
}));
vi.mock('../../../clients/src/lib/displayTags', () => ({
  attachDisplayTags: async (_db: unknown, _tenant: string, _user: unknown, _type: string, rows: unknown[]) => rows,
}));

import { getAllContacts } from '../../../clients/src/actions/queryActions';
import { nativeProjectDataSource } from '../lib/nativeProjectDataSource';
import { calculateProjectCompletion } from '../lib/projectUtils';
import { getProject, getProjectDetails, getProjectMetadata, getProjects, loadProjectListItemsByIds, updateProject } from './projectActions';

const hides = (fields: string[], name: string) => fields.includes('*') || fields.some(field => field === name || field.endsWith(`.${name}`));

describe('project list/detail authorization and enrichment', () => {
  beforeEach(() => {
    h.rows = [baseRow()];
    h.tenant = 'tenant';
    h.decide.mockReset();
    h.findUser.mockReset().mockResolvedValue({ user_id: 'u1', first_name: 'Private manager' });
    h.loadUnrestricted.mockReset().mockImplementation(async () => h.rows);
    h.loadMasked.mockReset().mockImplementation(async (_trx, _tenant, _ids, fields: string[]) =>
      h.rows.map(project => ({
        ...project,
        ...(fields.includes('*') || fields.some(field => ['description', 'projects.description', 'fields.projects.description'].includes(field)) ? { description: null } : {}),
        ...(hides(fields, 'budgeted_hours') ? { budgeted_hours: null } : {}),
        ...(hides(fields, 'client_id') || hides(fields, 'client_name') ? { client_id: null, client_name: null, contact_name_id: null } : {}),
        ...(hides(fields, 'assigned_user_name') || hides(fields, 'first_name') ? { assigned_to: null } : {}),
        ...(hides(fields, 'project_name') ? { project_name: 'Project' } : {}),
      })));
    h.decision = { allowed: true, redactedFields: ['*'] };
    h.update.mockReset().mockImplementation(async (_trx, _tenant, _id, data) => {
      h.rows[0] = { ...h.rows[0], ...data };
      return h.rows[0];
    });
  });

  it('list, detail, and by-id readers mask hidden description and client fields in the display projection', async () => {
    h.decision.redactedFields = ['description', 'client_id'];
    const list = await getProjects();
    const detail = await getProject('p1');
    const byId = await loadProjectListItemsByIds(['p1']);
    for (const project of [list[0], detail, 'projects' in byId ? byId.projects[0] : null]) {
      expect(project).toMatchObject({ project_id: 'p1', project_name: 'Visible' });
      expect(project).toMatchObject({ client_name: null });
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

  it.each(['assigned_user_name', 'users.first_name'])('guards the assignee lookup for %s', async (field) => {
    for (const read of [getProjectMetadata, getProjectDetails]) {
      h.decision.redactedFields = [field];
      h.findUser.mockClear();
      const hidden = await read('p1');
      expect(hidden).toMatchObject({ assignedUser: null, project: { assigned_to: null } });
      expect(JSON.stringify(hidden)).not.toContain('Private manager');
      expect(h.findUser).not.toHaveBeenCalled();

      h.decision.redactedFields = [];
      expect(await read('p1')).toMatchObject({ assignedUser: { user_id: 'u1', first_name: 'Private manager' } });
      expect(h.findUser).toHaveBeenCalledWith('u1');
    }
  });

  it('applies the current policy once per metadata or detail read, before the record is loaded', async () => {
    h.decision.redactedFields = ['fields.projects.description', 'clients.client_name', 'projects.budgeted_hours', 'project_tasks.task_name'];
    for (const read of [getProjectMetadata, getProjectDetails]) {
      h.decide.mockClear();
      h.loadMasked.mockClear();
      const result = await read('p1');
      expect(h.decide).toHaveBeenCalledTimes(1);
      // The masked loader is asked for exactly the decision's redactions: nothing is fetched and stripped afterwards.
      expect(h.loadMasked).toHaveBeenCalledTimes(1);
      expect(h.loadMasked.mock.calls[0][3]).toEqual(expect.arrayContaining(h.decision.redactedFields));
      expect(h.loadUnrestricted).not.toHaveBeenCalled();
      expect(result).toMatchObject({ project: { project_id: 'p1', project_name: 'Visible' } });
      expect(result.project).not.toHaveProperty('description');
      expect(result.project).not.toHaveProperty('budgeted_hours');
      const serialized = JSON.stringify(result);
      for (const hidden of ['secret', 'c1', 'Private client', '5400']) expect(serialized).not.toContain(hidden);
    }
    h.decision.redactedFields = [];
    expect(await getProjectMetadata('p1')).toMatchObject({
      project: { description: 'secret', client_id: 'c1', client_name: 'Private client', budgeted_hours: 5400 },
    });
    expect(await getProjectDetails('p1')).toMatchObject({ tasks: [{ task_id: 'task-1', task_name: h.taskName }] });
  });

  it.each(['fields.projects.client_id', 'clients.client_name'])(
    'removes the serialized client association on the next metadata read under %s',
    async (alias) => {
      h.decision.redactedFields = [];
      const visible = JSON.parse(JSON.stringify(await getProjectMetadata('p1')));
      expect(visible.project).toMatchObject({ project_id: 'p1', client_id: 'c1', client_name: 'Private client' });

      h.decision.redactedFields = [alias];
      const hidden = JSON.stringify(await getProjectMetadata('p1'));
      expect(JSON.parse(hidden).project).toMatchObject({ project_id: 'p1', project_name: 'Visible', client_name: null });
      for (const identity of ['"c1"', 'Private client']) expect(hidden).not.toContain(identity);

      h.decision.redactedFields = [];
      expect(JSON.parse(JSON.stringify(await getProjectMetadata('p1')))).toEqual(visible);
    },
  );

  it('keeps the Projects directory independent of the project metadata loaded on navigation', async () => {
    // Projects starts its contact filter read before its link opens the native detail loader.
    Object.assign(h.rows[0], { contact_name_id: directoryContact.contact_name_id });
    h.decision.redactedFields = ['fields.projects.client_id'];
    const loadDirectory = () => getAllContacts('all');
    const loadDetail = () => nativeProjectDataSource.project.metadata('p1');
    const list = await getProjects();
    const [directory, detail] = await Promise.all([loadDirectory(), loadDetail()]);
    const hidden = JSON.stringify({ list, detail });
    expect(detail).toMatchObject({ project: { project_id: 'p1', project_name: 'Visible' } });
    for (const identity of ['"c1"', 'Private client', 'linked-contact', 'Linked contact']) {
      expect(hidden).not.toContain(identity);
    }
    const serializedDirectory = JSON.parse(JSON.stringify(directory));
    expect(serializedDirectory).toEqual([
      { ...directoryContact, client_name: 'Private client', avatarUrl: null, client_logo_url: null },
      { contact_name_id: 'other-contact', full_name: 'Other contact', client_id: 'c2', client_name: 'Other client', avatarUrl: null, client_logo_url: null },
    ]);

    h.decision.redactedFields = [];
    expect(await loadDetail()).toMatchObject({
      project: { client_id: 'c1', contact_name_id: 'linked-contact', client_name: 'Private client' },
    });
    // The directory answer does not change with the project's policy.
    expect(JSON.parse(JSON.stringify(await loadDirectory()))).toEqual(serializedDirectory);
  });

  it.each(['description', 'fields.project_tasks.description', 'fields.tasks.description_rich_text', 'fields.values.description_rich_text'])(
    'hides both task description representations under %s',
    async (field) => {
      h.decision.redactedFields = [field];
      const result: any = await getProjectDetails('p1');
      expect(result).toMatchObject({ tasks: [{ task_id: 'task-1', task_name: h.taskName, description: null, description_rich_text: null }] });
      expect(JSON.stringify(result)).not.toContain('Private task rich text');
      expect(JSON.stringify(result)).not.toContain('Private task markdown');
      if (field !== 'description') expect(result.project.description).toBe('secret');
    },
  );

  it.each([
    { fields: [] },
    { fields: ['fields.projects.description'] },
  ])('retains both task description representations for policy %j', async ({ fields }) => {
    h.decision.redactedFields = fields;
    expect(await getProjectDetails('p1')).toMatchObject({ tasks: [h.taskDescription] });
  });

  it('keeps budget-derived metrics out of the response when the reader cannot see the budget', async () => {
    h.decision.redactedFields = ['projects.budgeted_hours'];
    const closed = await calculateProjectCompletion('p1');
    expect(closed).toEqual({ taskCompletionPercentage: 100, completedTasks: 1, totalTasks: 1 });
    for (const key of ['budgetedHours', 'spentHours', 'remainingHours']) expect(closed).not.toHaveProperty(key);
    expect(h.decide).toHaveBeenCalledTimes(1);
    h.decision.redactedFields = ['projects.description'];
    expect(await calculateProjectCompletion('p1')).toMatchObject({ budgetedHours: 90, spentHours: 1, remainingHours: 89 });
  });

  it('rejects denied and cross-tenant detail and completion reads', async () => {
    h.decision = { allowed: false, redactedFields: [] };
    expect(await getProjectMetadata('p1')).toHaveProperty('actionError');
    expect(await getProjectDetails('p1')).toHaveProperty('actionError');
    await expect(calculateProjectCompletion('p1')).rejects.toThrow('Permission denied');
    h.decision.allowed = true;
    h.tenant = 'other-tenant';
    expect(await getProject('p1')).toBeNull();
    expect(await getProjectDetails('p1')).toHaveProperty('actionError');
    // The masked loader cannot tell a foreign project from a hidden one, so completion now reports a denial
    // ('Permission denied'), not 'Project not found'; the two are deliberately indistinguishable.
    await expect(calculateProjectCompletion('p1')).rejects.toThrow('Permission denied');
  });

  it('projects the returned record when an unredacted field is updated', async () => {
    h.decision.redactedFields = ['description', 'client_name', 'budgeted_hours'];
    const result: any = await updateProject('p1', { project_name: 'Renamed' });
    expect(result).toMatchObject({ project_name: 'Renamed' });
    for (const field of ['description', 'client_name', 'client_id', 'budgeted_hours']) {
      expect(result[field] ?? null).toBeNull();
    }
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('Private client');
  });
});
