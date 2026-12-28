import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [{ project_id: 'p1', project_name: 'Visible', description: 'secret', budgeted_hours: 5400, client_id: 'c1', assigned_to: 'u1' }],
  enrichedInput: [] as any[],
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

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: h.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: h.tenant }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({}),
  tenantDb: () => ({
    table: (table: string) => {
      const builder = { where: () => builder, select: () => Promise.resolve(
        table === 'time_entries' ? [{ billable_duration: 60 }] : [{ is_closed: true }]
      ) };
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
  getByIdsRecords: async () => h.rows,
  getById: async () => h.rows[0],
  update: h.update,
  enrichDisplayData: async (_trx: unknown, _tenant: string, records: any[]) => {
    h.enrichedInput = records;
    return records.map((record) => ({ ...record, ...(record.project_name === undefined ? { project_name: 'restored hidden name' } : {}), description: 'restored secret', client_name: 'restored client' }));
  },
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async () => h.decide,
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: async () => [],
  findUserById: h.findUser,
}));
vi.mock('../models/projectTask', () => ({ default: {
  getTasks: async () => [{ task_id: 'task-1', task_name: h.taskName, ...h.taskDescription }],
  getAllTaskChecklistItems: async () => ({}),
  getAllTaskTicketLinks: async () => ({}),
  getAllTaskResources: async () => ({}),
} }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntities: async () => [] } }));

import { calculateProjectCompletion } from '../lib/projectUtils';
import { getProject, getProjectDetails, getProjectMetadata, getProjects, loadProjectListItemsByIds, updateProject } from './projectActions';

describe('project list/detail authorization and enrichment', () => {
  beforeEach(() => {
    h.enrichedInput = [];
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
    await expect(updateProject('p1', { description: 'replacement' })).resolves.toEqual({
      permissionError: 'Permission denied: Cannot update redacted project field',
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
