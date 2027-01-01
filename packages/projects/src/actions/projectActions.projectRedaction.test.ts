import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [{ project_id: 'p1', project_name: 'Visible', description: 'secret', budgeted_hours: 5400, client_id: 'c1', assigned_to: 'u1' }],
  enrichedInput: [] as any[],
  resources: [] as any[],
  checklist: [] as any[],
  decision: { allowed: true, redactedFields: ['*'] },
  permission: true,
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
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ raw: vi.fn() }),
  tenantDb: () => ({
    table: (table: string) => {
      let id: string | undefined;
      let ids: string[] | undefined;
      let columns: string[] = [];
      const rows = () => {
        if (table === 'projects') return h.tenant === 'tenant' ? h.rows : [];
        if (table === 'contacts') return [directoryContact, { contact_name_id: 'other-contact', full_name: 'Other contact', client_id: 'c2' }];
        if (table === 'clients' || table === 'clients as c') return [{ client_id: 'c1', client_name: 'restored client' }, { client_id: 'c2', client_name: 'Other client' }];
        if (table === 'time_entries') return [{ billable_duration: 60 }];
        if (table === 'project_tasks') return [{ is_closed: true }];
        return [];
      };
      const builder = {
        where: (filters: any) => { id = filters?.project_id; return builder; },
        whereRaw: () => builder, modify: () => builder, orderBy: () => builder,
        select: (...fields: string[]) => { columns = fields; return builder; },
        whereIn: (_field: string, values: string[]) => { ids = values; return builder; },
        first: async () => rows().find((row: any) => !id || row.project_id === id),
        then: (resolve: (rows: any[]) => unknown, reject: (error: unknown) => unknown) =>
          Promise.resolve(rows().filter((row: any) => !ids || ids.includes(row.project_id ?? row.contact_name_id ?? row.client_id))).then(resolve, reject),
      };
      return builder;
    },
    tenantJoin: vi.fn(),
  }), registerAfterCommit: vi.fn(),
}));
vi.mock('../models/project', () => ({ default: {
  getAllRecords: async () => h.rows,
  getByIdRecord: async (_trx: unknown, tenant: string, id: string) =>
    tenant === 'tenant' ? h.rows.find(record => record.project_id === id) : undefined,
  getPhases: async () => [],
  getEffectiveStatusMappings: async () => [],
  getByIds: async (_trx: unknown, _tenant: string, ids: string[]) => h.rows.filter(row => ids.includes(row.project_id)),
  getMaskedByIds: async (_trx: unknown, _tenant: string, ids: string[], fields: string[]) => {
    const { projectReadProjection } = await import('../lib/projectListProjection');
    const rows = h.rows.filter(row => ids.includes(row.project_id));
    h.enrichedInput = rows.map(row => projectReadProjection(row as never, fields)).filter(Boolean);
    return h.enrichedInput.map(row => ({ ...row, description: 'restored secret', client_name: 'restored client' }));
  },
  getById: async () => h.rows[0],
  update: h.update,
  enrichDisplayData: async (_trx: unknown, _tenant: string, records: any[]) => {
    h.enrichedInput = records;
    return records.map((record) => ({
      ...record,
      ...(record.project_name === undefined ? { project_name: 'restored hidden name' } : {}),
      ...(record.contact_name_id === directoryContact.contact_name_id ? { contact_name: directoryContact.full_name } : {}),
      description: 'restored secret',
      client_name: 'restored client',
    }));
  },
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async () => h.decide,
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: async () => [],
  getAllUsersBasic: async () => [],
  findUserById: h.findUser,
}));
vi.mock('../models/projectTask', () => ({ default: {
  getTasks: async () => [{ task_id: 'task-1', task_name: h.taskName, ...h.taskDescription }],
  getAllTaskChecklistItems: async () => ({ 'task-1': h.checklist }),
  getAllTaskTicketLinks: async () => ({}),
  getAllTaskResources: async () => ({ 'task-1': h.resources }),
} }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/tags/actions/tagActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tags/actions/tagActions')>()),
  findTagsByEntityIds: async () => [],
}));
vi.mock('../../../clients/src/lib/authHelpers', () => ({ hasPermissionAsync: async () => true }));
vi.mock('@alga-psa/authorization/clientReadAuthorization', () => ({
  createClientAccessDecider: async () => async () => ({ allowed: true, redactedFields: [] }),
  createContactReadDecider: async () => async () => ({ allowed: true, redactedFields: [] }),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async () => ({ apply: (query: unknown) => query }),
  }),
}));
vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: { hydrateContactsWithPhoneNumbers: async (rows: unknown[]) => rows },
}));
vi.mock('@alga-psa/formatting/avatarUtils', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/formatting/avatarUtils')>(),
  getContactAvatarUrlsBatch: async () => new Map(),
  getClientLogoUrlsBatch: async () => new Map(),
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

describe('project list/detail authorization and enrichment', () => {
  beforeEach(() => {
    h.enrichedInput = [];
    h.resources = [];
    h.checklist = [];
    h.decision = { allowed: true, redactedFields: ['*'] };
    h.update.mockReset();
    h.findUser.mockReset().mockResolvedValue({ user_id: 'u1', first_name: 'Private manager' });
    h.tenant = 'tenant';
    h.decide.mockReset().mockImplementation(async () => h.decision);
  });

  it('list, detail, and by-id readers omit hidden description and client fields after enrichment', async () => {
    h.decision.redactedFields = ['description', 'client_id'];
    const list = await getProjects();
    const detail = await getProject('p1');
    const byId = await loadProjectListItemsByIds(['p1']);
    for (const project of [list[0], detail, 'projects' in byId ? byId.projects[0] : null]) {
      expect(project).toMatchObject({ project_id: 'p1', project_name: 'Visible' });
      expect(project).not.toHaveProperty('description');
      expect(project).not.toHaveProperty('client_id');
      expect(project).not.toHaveProperty('client_name');
    }
  });

  it.each(['assigned_user_name', 'users.first_name'])('guards the assignee lookup for %s', async (field) => {
    for (const read of [getProjectMetadata, getProjectDetails]) {
      h.decision.redactedFields = [field];
      h.findUser.mockClear();
      const hidden = await read('p1');
      expect(hidden).toMatchObject({ assignedUser: null });
      expect(hidden).not.toHaveProperty('project.assigned_to');
      expect(JSON.stringify(hidden)).not.toContain('Private manager');
      expect(h.findUser).not.toHaveBeenCalled();
      expect(h.enrichedInput[0]).not.toHaveProperty('assigned_to');

      h.decision.redactedFields = [];
      expect(await read('p1')).toMatchObject({ assignedUser: { user_id: 'u1', first_name: 'Private manager' } });
      expect(h.findUser).toHaveBeenCalledWith('u1');
    }
  });

  it('denied records are absent from list and detail results', async () => {
    h.decision = { allowed: false, redactedFields: [] };
    expect(await getProjects()).toEqual([]);
    expect(await getProject('p1')).toBeNull();
  });

  it('applies the current policy once per metadata or detail read, before client enrichment', async () => {
    h.decision.redactedFields = ['fields.projects.description', 'clients.client_name', 'projects.budgeted_hours', 'project_tasks.task_name'];
    for (const read of [getProjectMetadata, getProjectDetails]) {
      h.decide.mockClear();
      const result = await read('p1');
      expect(h.decide).toHaveBeenCalledTimes(1);
      expect(h.enrichedInput[0]).not.toHaveProperty('client_id');
      expect(result).toMatchObject({ project: { project_id: 'p1', project_name: 'Visible' } });
      expect(result).not.toHaveProperty('project.description');
      const serialized = JSON.stringify(result);
      for (const hidden of ['restored secret', 'client_id', 'client_name', 'budgeted_hours', h.taskName]) {
        expect(serialized).not.toContain(hidden);
      }
    }
    h.decision.redactedFields = [];
    expect(await getProjectMetadata('p1')).toMatchObject({
      project: { description: 'restored secret', client_id: 'c1', client_name: 'restored client', budgeted_hours: 5400 },
    });
    expect(await getProjectDetails('p1')).toMatchObject({ tasks: [{ task_id: 'task-1', task_name: h.taskName }] });
  });

  it.each(['fields.projects.client_id', 'clients.client_name'])(
    'removes the serialized client association on the next metadata read under %s',
    async (alias) => {
      h.decision.redactedFields = [];
      const visible = JSON.parse(JSON.stringify(await getProjectMetadata('p1')));
      expect(visible.project).toMatchObject({ project_id: 'p1', client_id: 'c1', client_name: 'restored client' });

      h.decision.redactedFields = [alias];
      const hidden = JSON.stringify(await getProjectMetadata('p1'));
      expect(JSON.parse(hidden).project).toMatchObject({ project_id: 'p1', project_name: 'Visible' });
      for (const identity of ['"c1"', 'restored client', 'client_id', 'client_name']) {
        expect(hidden).not.toContain(identity);
      }
      expect(h.enrichedInput[0]).not.toHaveProperty('client_id');

      h.decision.redactedFields = [];
      expect(JSON.parse(JSON.stringify(await getProjectMetadata('p1')))).toEqual(visible);
    },
  );

  it('keeps the Projects directory independent of the project metadata loaded on navigation', async () => {
    // Projects starts its contact filter read before its link opens the native detail loader.
    Object.assign(h.rows[0], { contact_name_id: directoryContact.contact_name_id });
    try {
      h.decision.redactedFields = ['fields.projects.client_id'];
      const loadDirectory = () => getAllContacts('all');
      const loadDetail = () => nativeProjectDataSource.project.metadata('p1');
      const list = await getProjects();
      const [directory, detail] = await Promise.all([loadDirectory(), loadDetail()]);
      const hidden = JSON.stringify({ list, detail });
      expect(detail).toMatchObject({ project: { project_id: 'p1', project_name: 'Visible' } });
      for (const identity of ['"c1"', 'restored client', 'linked-contact', 'Linked contact', 'contact_name_id']) {
        expect(hidden).not.toContain(identity);
      }
      expect(h.enrichedInput[0]).not.toHaveProperty('contact_name_id');
      const serializedDirectory = JSON.parse(JSON.stringify(directory));
      expect(serializedDirectory).toEqual([
        { ...directoryContact, client_name: 'restored client', avatarUrl: null, client_logo_url: null },
        { contact_name_id: 'other-contact', full_name: 'Other contact', client_id: 'c2', client_name: 'Other client', avatarUrl: null, client_logo_url: null },
      ]);

      h.decision.redactedFields = [];
      expect(await loadDetail()).toMatchObject({
        project: { client_id: 'c1', contact_name_id: 'linked-contact', client_name: 'restored client' },
        contact: { full_name: 'Linked contact' },
      });
      expect(JSON.parse(JSON.stringify(await loadDirectory()))).toEqual(serializedDirectory);
    } finally {
      // Other fixtures in this suite have no designated project contact.
      Reflect.deleteProperty(h.rows[0], 'contact_name_id');
    }
  });

  it.each(['description', 'fields.project_tasks.description', 'fields.tasks.description_rich_text'])(
    'omits both task description representations under %s',
    async (field) => {
      h.decision.redactedFields = [field];
      const result = await getProjectDetails('p1');
      expect(result).toMatchObject({ tasks: [{ task_id: 'task-1', task_name: h.taskName }] });
      expect(result).not.toHaveProperty('tasks.0.description');
      expect(result).not.toHaveProperty('tasks.0.description_rich_text');
      expect(JSON.stringify(result)).not.toContain('Private task rich text');
      if (field !== 'description') expect(result).toHaveProperty('project.description', 'restored secret');
    },
  );

  it.each([
    { fields: [] },
    { fields: ['fields.projects.description'] },
  ])(
    'retains both task description representations for policy %j',
    async ({ fields }) => {
      h.decision.redactedFields = fields;
      expect(await getProjectDetails('p1')).toMatchObject({ tasks: [h.taskDescription] });
    },
  );

  it('projects checklist fields and assignment identities out of nested detail rows', async () => {
    h.checklist = [{ checklist_item_id: 'check-1', task_id: 'task-1', item_name: 'Visible step', description: 'Private checklist text' }];
    h.resources = [{ assignment_id: 'assignment-1', task_id: 'task-1', additional_user_id: 'private-assignee', first_name: 'Private assignee' }];
    h.decision.redactedFields = ['fields.task_checklist_items.description', 'task_resources.additional_user_id'];

    const restricted = await getProjectDetails('p1');
    expect(restricted).toHaveProperty('tasks.0.checklist_items', [{
      checklist_item_id: 'check-1', task_id: 'task-1', item_name: 'Visible step',
    }]);
    expect(restricted).toHaveProperty('tasks.0.resources', [{ assignment_id: 'assignment-1', task_id: 'task-1' }]);
    expect(JSON.stringify(restricted)).not.toMatch(/private checklist|private.assignee/i);

    h.decision.redactedFields = [];
    expect(await getProjectDetails('p1')).toMatchObject({
      tasks: [{ checklist_items: h.checklist, resources: h.resources }],
    });
  });

  it('keeps budget-derived metrics out of the response when the reader cannot see the budget', async () => {
    h.decision.redactedFields = ['projects.budgeted_hours'];
    expect(await calculateProjectCompletion('p1')).toEqual({
      taskCompletionPercentage: 100, completedTasks: 1, totalTasks: 1,
    });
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
    h.decide.mockClear();
    expect(await getProject('p1')).toBeNull();
    expect(await getProjectDetails('p1')).toHaveProperty('actionError');
    await expect(calculateProjectCompletion('p1')).rejects.toThrow('Project not found');
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('projects the returned record when an unredacted field is updated', async () => {
    h.decision.redactedFields = ['description', 'client_name', 'budgeted_hours'];
    h.update.mockResolvedValue({ ...h.rows[0], project_name: 'Renamed', client_name: 'Private client' });
    const result = await updateProject('p1', { project_name: 'Renamed' });
    expect(result).toMatchObject({ project_name: 'Renamed' });
    for (const field of ['description', 'client_name', 'client_id', 'budgeted_hours']) {
      expect(result).not.toHaveProperty(field);
    }
  });

  it('rejects updating a redacted field before persisting changes', async () => {
    h.decision.redactedFields = ['description'];
    await expect(updateProject('p1', { description: 'replacement' })).resolves.toMatchObject({
      messageKey: 'projects:errors.project.restrictedFields', messageParams: { fields: 'description' },
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('wildcard redaction suppresses list and detail records before display enrichment', async () => {
    const projects = await getProjects();
    expect(projects).toEqual([]);
    expect(h.enrichedInput).toEqual([]);
    const project = await getProject('p1');
    expect(project).toBeNull();
    expect(h.enrichedInput).toEqual([]);
  });

  it('project name redaction remains absent in action results after enrichment', async () => {
    h.decision.redactedFields = ['project_name'];
    const projects = await getProjects();
    const detail = await getProject('p1');
    expect(projects).toHaveLength(1);
    expect(projects[0]).not.toHaveProperty('project_name');
    expect(detail).not.toHaveProperty('project_name');
  });
});
