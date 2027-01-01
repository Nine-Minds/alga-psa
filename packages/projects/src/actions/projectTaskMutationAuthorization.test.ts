import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decision: { allowed: true, redactedFields: [] as string[] },
  readDecision: { allowed: true, redactedFields: [] as string[] },
  task: { task_id: 'task1', phase_id: 'phase1', task_name: 'before', description: 'before', assigned_to: null },
  checklist: [{ item_name: 'before item', description: 'before description', assigned_to: null, completed: false, due_date: null, order_number: 1 }],
  persistedNewTaskPhase: null as string | null,
  persistedChecklistTaskIds: [] as string[],
  writes: [] as string[],
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  localizeActionError: (value: unknown) => value,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ raw: () => '' }),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({ tenantJoin: () => undefined, table: (name: string) => {
    const builder: any = {
      where: () => builder,
      first: async () => name.includes('project_phases') || name === 'project_tasks as pt' ? { project_id: 'p1' } : undefined,
      select: () => ({ first: async () => undefined }),
    };
    return builder;
  } }),
}));
vi.mock('../models/projectTask', () => ({ default: {
  getTaskById: async () => ({ ...state.task }),
  updateTask: async (_trx: unknown, _tenant: string, _id: string, changes: Record<string, unknown>) => {
    state.writes.push('task');
    Object.assign(state.task, changes);
    return { ...state.task };
  },
  getChecklistItems: async () => state.checklist.map((item) => ({ ...item })),
} }));
vi.mock('@alga-psa/shared/lib/projects/projectTaskWriteCore', () => ({
  createProjectTask: async (_trx: unknown, _tenant: string, _actor: unknown, input: { phaseId: string; data: Record<string, unknown> }, options: { beforeInsert: (row: Record<string, unknown>) => Promise<void> }) => {
    const row = {
      ...input.data,
      task_id: 'generated-task-id',
      tenant: 't1',
      phase_id: input.phaseId,
      wbs_code: '1.1.1',
      order_key: 'a0',
      task_type_key: input.data.task_type_key || 'task',
      actual_hours: 0,
      service_id: input.data.service_id || null,
      created_at: new Date('2026-12-04T00:00:00.000Z'),
      updated_at: new Date('2026-12-04T00:00:00.000Z'),
    };
    await options.beforeInsert(row);
    state.writes.push('task');
    state.persistedNewTaskPhase = input.phaseId;
    Object.assign(state.task, row);
    return { ...state.task };
  },
  deleteProjectTasks: async () => { state.writes.push('task-delete'); },
  saveProjectTaskChecklist: async (_trx: unknown, _tenant: string, _actor: unknown, { taskId, items }: { taskId: string; items: typeof state.checklist }) => {
    state.writes.push('checklist-save');
    state.persistedChecklistTaskIds.push(taskId);
    state.checklist = items.map((item) => ({ ...item }));
  },
  addProjectTaskChecklistItems: async (_trx: unknown, _tenant: string, _actor: unknown, { taskId, items }: { taskId: string; items: typeof state.checklist }) => {
    state.writes.push('checklist-add');
    state.persistedChecklistTaskIds.push(taskId);
    state.checklist.push(...items);
  },
}));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
  getPhaseById: async () => ({ phase_id: 'phase1', project_id: 'p1' }),
  getProjectTaskStatuses: async () => [{ project_status_mapping_id: 'mapping1', is_visible: true, is_closed: false }],
} }));
vi.mock('../lib/projectReadAuthorization', () => ({
  authorizeProjectsByIds: async (_trx: unknown, _tenant: string, _user: unknown, ids: string[]) =>
    ids.map(project_id => ({ project: { project_id }, ...state.readDecision, governed: false })),
  createProjectReadAuthorizer: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async () =>
    action === 'read' ? state.readDecision : state.decision,
}));
vi.mock('../lib/projectTaskReadProjection', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/projectTaskReadProjection')>(),
  loadAuthorizedProjectTasks: async () => [{ ...state.task }],
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));

import { addTaskToPhase, deleteTask, updateTaskWithChecklist } from './projectTaskActions';

const item = (name: string) => ({ item_name: name, description: 'item description', assigned_to: null, completed: false, due_date: null, order_number: 1 });

describe('task mutations enforce effective project update authorization before persistence', () => {
  beforeEach(() => {
    state.decision = { allowed: true, redactedFields: [] };
    state.readDecision = { allowed: true, redactedFields: [] };
    state.task = { task_id: 'task1', phase_id: 'phase1', task_name: 'before', description: 'before', assigned_to: null };
    state.checklist = [item('before item')];
    state.persistedNewTaskPhase = null;
    state.persistedChecklistTaskIds = [];
    state.writes = [];
  });

  const mutations = [
    ['updateTaskWithChecklist', () => updateTaskWithChecklist('task1', { task_name: 'after', checklist_items: [item('after item')] } as any)],
    ['addTaskToPhase', () => addTaskToPhase('phase1', { task_name: 'after', description: 'after', assigned_to: null, estimated_hours: null, project_status_mapping_id: 'mapping1', due_date: null } as any, [item('after item')] as any)],
  ] as const;

  it.each(mutations)('%s rejects a denied update decision while read access remains clean', async (_name, mutate) => {
    state.decision = { allowed: false, redactedFields: [] };
    await mutate();
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it.each(mutations)('%s rejects a wildcard update redaction before persistence', async (_name, mutate) => {
    state.decision = { allowed: true, redactedFields: ['*'] };
    await mutate();
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it.each(mutations)('%s rejects an applicable specific task field redaction before persistence', async (_name, mutate) => {
    state.decision = { allowed: true, redactedFields: ['project_tasks.task_name'] };
    await mutate();
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it.each(mutations)('%s rejects an applicable checklist field redaction before persistence', async (_name, mutate) => {
    state.decision = { allowed: true, redactedFields: ['task_checklist_items.item_name'] };
    await mutate();
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it.each(mutations)('%s persists normalized task and checklist changes when unrestricted', async (_name, mutate) => {
    await mutate();
    expect(state.writes).toContain('task');
    expect(state.task.task_name).toBe('after');
    expect(state.checklist).toContainEqual(expect.objectContaining({ item_name: 'after item' }));
    expect(state.persistedChecklistTaskIds).toContain(state.task.task_id);
  });

  it.each([
    ['wildcard', ['task_checklist_items.*']],
    ['specific item field', ['task_checklist_items.item_name']],
  ])('updateTaskWithChecklist cannot clear existing items under %s redaction', async (_name, redactedFields) => {
    state.decision = { allowed: true, redactedFields };
    await updateTaskWithChecklist('task1', { task_name: 'after', checklist_items: [] } as any);
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it('updateTaskWithChecklist clears the checklist when unrestricted', async () => {
    await updateTaskWithChecklist('task1', { task_name: 'after', checklist_items: [] } as any);
    expect(state.task.task_name).toBe('after');
    expect(state.checklist).toEqual([]);
    expect(state.writes).toContain('checklist-save');
  });

  it('updateTaskWithChecklist passes the stored item ids on, so the items can keep them', async () => {
    await updateTaskWithChecklist('task1', { checklist_items: [{ ...item('kept'), checklist_item_id: 'item1' }, item('new')] } as any);
    expect(state.checklist).toEqual([{ ...item('kept'), checklist_item_id: 'item1' }, item('new')]);
  });

  it('updateTaskWithChecklist leaves checklist rows untouched when checklist_items is omitted', async () => {
    await updateTaskWithChecklist('task1', { task_name: 'after' } as any);
    expect(state.task.task_name).toBe('after');
    expect(state.checklist).toEqual([item('before item')]);
    expect(state.writes).toEqual(['task']);
  });

  it('addTaskToPhase blocks the separately persisted phase association when that task field is redacted', async () => {
    state.decision = { allowed: true, redactedFields: ['project_tasks.phase_id'] };
    await mutations[1][1]();
    expect(state.writes).toEqual([]);
    expect(state.persistedNewTaskPhase).toBeNull();
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it.each(['task_id', 'wbs_code', 'actual_hours'] as const)('addTaskToPhase blocks generated %s writes when that field is redacted', async (field) => {
    state.decision = { allowed: true, redactedFields: [`project_tasks.${field}`] };
    await mutations[1][1]();
    expect(state.writes).toEqual([]);
    expect(state.persistedNewTaskPhase).toBeNull();
  });

  it.each(['task_id', 'wbs_code', 'actual_hours'] as const)('addTaskToPhase blocks a read-restricted generated %s field before persistence', async (field) => {
    state.readDecision = { allowed: true, redactedFields: [`project_tasks.${field}`] };
    await mutations[1][1]();
    expect(state.writes).toEqual([]);
    expect(state.persistedNewTaskPhase).toBeNull();
  });

  it.each(['wbs_code', 'project_tasks.wbs_code', 'tasks.*.wbs_code'])('addTaskToPhase explains a creation refused because %s numbering is read-restricted', async (field) => {
    state.readDecision = { allowed: true, redactedFields: [field] };
    const result = await mutations[1][1]();
    expect(result).toEqual({
      permissionError: 'You don’t have permission to create tasks in this project because task numbering is restricted. Contact your administrator for access.',
      messageKey: 'projects:errors.permissions.createTaskNumbering',
    });
    expect(state.writes).toEqual([]);
    expect(state.persistedNewTaskPhase).toBeNull();
    expect(state.checklist).toEqual([item('before item')]);
  });

  it('updateTaskWithChecklist blocks its persisted updated_at write when that field is redacted', async () => {
    state.decision = { allowed: true, redactedFields: ['project_tasks.updated_at'] };
    await mutations[0][1]();
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
  });

  it('updateTaskWithChecklist blocks a read-restricted persisted updated_at field before task or checklist writes', async () => {
    state.readDecision = { allowed: true, redactedFields: ['project_tasks.updated_at'] };
    await mutations[0][1]();
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it('addTaskToPhase persists the separately supplied phase association when unrestricted', async () => {
    await mutations[1][1]();
    expect(state.persistedNewTaskPhase).toBe('phase1');
    expect(state.writes).toContain('task');
  });

  it('addTaskToPhase blocks omitted service_id normalized to null before task or checklist writes', async () => {
    state.decision = { allowed: true, redactedFields: ['project_tasks.service_id'] };
    const { service_id: _omitted, ...taskData } = {
      task_name: 'after', description: 'after', assigned_to: null, estimated_hours: null,
      project_status_mapping_id: 'mapping1', due_date: null, service_id: null,
    };
    await addTaskToPhase('phase1', taskData as any, [item('after item')] as any);
    expect(state.writes).toEqual([]);
    expect(state.persistedNewTaskPhase).toBeNull();
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([item('before item')]);
  });

  it.each(mutations)('%s blocks task and checklist persistence when checklist task_id is redacted and no old rows exist', async (_name, mutate) => {
    state.decision = { allowed: true, redactedFields: ['task_checklist_items.task_id'] };
    state.checklist = [];
    await mutate();
    expect(state.writes).toEqual([]);
    expect(state.task.task_name).toBe('before');
    expect(state.checklist).toEqual([]);
    expect(state.persistedChecklistTaskIds).toEqual([]);
  });

  it('deleteTask removes the task when unrestricted', async () => {
    await deleteTask('task1');
    expect(state.writes).toEqual(['task-delete']);
  });

  it('deleteTask is refused when the tags it removes are redacted', async () => {
    state.decision = { allowed: true, redactedFields: ['tag_mappings.tag_id'] };
    await deleteTask('task1');
    expect(state.writes).toEqual([]);
  });
});
