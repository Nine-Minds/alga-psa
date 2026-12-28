import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  decision: { allowed: true, redactedFields: [] as string[] },
  readRedactions: [] as string[],
  actionsDecided: [] as string[],
  decisionsByProject: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  task: { task_id: 'task1', phase_id: 'phase1', project_status_mapping_id: 'mapping1', order_key: 'a0', wbs_code: '1.1' } as Record<string, any>,
  phase: { phase_id: 'phase1', project_id: 'p1' } as Record<string, any>,
  mapping: { project_status_mapping_id: 'mapping2', project_id: 'p1' } as Record<string, any>,
  checklist: { checklist_item_id: 'item1', task_id: 'task1', item_name: 'before', description: null, assigned_to: null, completed: false, due_date: null, created_at: new Date(), updated_at: new Date(), order_number: 0 } as Record<string, any>,
  link: { link_id: 'link1', project_id: 'p1', phase_id: 'phase1', task_id: 'task1', ticket_id: 'ticket1', bill_under_project: true } as Record<string, any>,
  writes: [] as string[],
  callbacks: [] as Array<() => unknown>,
  missingChecklist: false,
  missingLink: false,
  foreignPhase: false,
  foreignTask: false,
  ticketProjects: ['p1'],
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({ user_id: 'u1', user_type: 'internal', roles: [] }, { tenant: 't1' }, ...args),
  localizeActionError: (value: unknown) => value,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => unknown) => fn({ fn: { now: () => new Date() }, raw: () => '' }),
  registerAfterCommit: (_trx: unknown, callback: () => unknown) => { state.callbacks.push(callback); },
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (tableName: string) => {
      const table = tableName.replace(/ as .*/, '');
      const alias = tableName.includes(' as ') ? tableName.split(' as ')[1] : table;
      const query: any = {
        conditions: {} as Record<string, unknown>,
        where(condition: Record<string, unknown> | string, value?: unknown) {
          if (typeof condition === 'string') this.conditions[condition] = value;
          else Object.assign(this.conditions, condition);
          return this;
        },
        whereIn() { return this; },
        forUpdate() { return this; },
        select() { return this; },
        orderBy() { return this; },
        async first(column?: string) {
          let row: Record<string, any> | undefined;
          if (table === 'project_tasks') row = state.foreignTask ? undefined : state.task;
          if (table === 'project_phases') row = state.foreignPhase ? undefined : state.phase;
          if (table === 'task_resources') row = { assignment_id: 'assignment1', task_id: 'task1', additional_user_id: 'u2' };
          if (table === 'project_status_mappings') row = state.mapping;
          if (table === 'task_checklist_items') row = state.missingChecklist ? undefined : state.checklist;
          if (table === 'project_ticket_links') row = state.missingLink ? undefined : state.link;
          if (!row) return undefined;
          if (column && !column.includes(' as ')) {
            const field = column.split('.').at(-1)!;
            if (field in row) return { [field]: row[field] };
            if (field === 'project_id' && table === 'project_phases') return { project_id: row.project_id };
          }
          if (table === 'project_tasks' && alias === 'pt' && column === 'pp.project_id') return { project_id: state.phase.project_id };
          if (table === 'task_checklist_items' && alias === 'tci') return { project_id: state.phase.project_id };
          if (table === 'task_resources' && alias === 'tr' && column === 'pp.project_id') return { project_id: 'p1' };
          return { ...row };
        },
        async update(changes: Record<string, unknown>) {
          state.writes.push(`${table}:update`);
          if (table === 'project_tasks') Object.assign(state.task, changes);
          if (table === 'project_ticket_links') Object.assign(state.link, changes);
          return 1;
        },
        insert() { state.writes.push(`${table}:insert`); return query; },
        async del() { state.writes.push(`${table}:delete`); return 1; },
        then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) {
          const rows = table === 'project_ticket_links' ? state.ticketProjects.map((project_id) => ({ project_id })) : [];
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/shared/lib/projects/projectTaskWriteCore', () => ({
  moveProjectTaskStatus: async (_trx: unknown, _tenant: string, _actor: unknown, move: { statusMappingId: string }) => {
    state.writes.push('project_tasks:update');
    Object.assign(state.task, { project_status_mapping_id: move.statusMappingId, order_key: 'a1' });
    return { task: { ...state.task } };
  },
  addProjectTaskChecklistItems: async (_trx: unknown, _tenant: string, _actor: unknown, { taskId, items }: { taskId: string; items: Record<string, unknown>[] }) => {
    state.writes.push('task_checklist_items:insert');
    state.checklist = { ...items[0], task_id: taskId, checklist_item_id: 'item2' };
    return [state.checklist];
  },
  updateProjectTaskChecklistItem: async (_trx: unknown, _tenant: string, _actor: unknown, { patch }: { patch: Record<string, unknown> }) => {
    state.writes.push('task_checklist_items:update');
    Object.assign(state.checklist, patch);
    return state.checklist;
  },
}));
vi.mock('../models/projectTask', () => ({ default: {
  getTaskById: async () => ({ ...state.task, assigned_to: 'u1' }),
  getTaskResources: async () => [],
  addTaskResource: async () => { state.writes.push('task_resources:insert'); },
  addTaskTicketLink: async (_trx: unknown, _tenant: string, projectId: string, taskId: string | null, ticketId: string, phaseId: string, billUnderProject = true) => {
    state.writes.push('project_ticket_links:insert');
    state.link = { link_id: 'link2', project_id: projectId, task_id: taskId, ticket_id: ticketId, phase_id: phaseId, bill_under_project: billUnderProject };
    return state.link;
  },
  setTicketLinkBilling: async (_trx: unknown, _tenant: string, _id: string, billUnderProject: boolean) => {
    state.writes.push('project_ticket_links:update');
    state.link.bill_under_project = billUnderProject;
  },
  deleteTaskTicketLink: async () => { state.writes.push('project_ticket_links:delete'); state.link = {}; },
  deleteTaskTicketLinksByTicketId: async () => { state.writes.push('project_ticket_links:delete-by-ticket'); state.link = {}; },
  removeTaskResource: async () => { state.writes.push('task_resources:delete'); },
} }));
vi.mock('@alga-psa/projects/models/project', () => ({ default: {
  getById: async (_trx: unknown, _tenant: string, project_id: string) => ({ project_id, client_id: 'c1', assigned_to: 'u1' }),
  getPhaseById: async () => ({ ...state.phase }),
} }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string }) =>
    {
      state.actionsDecided.push(action);
      return action === 'read'
        ? { allowed: true, redactedFields: state.readRedactions }
        : state.decisionsByProject.get(project.project_id ?? '') ?? state.decision;
    },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: async () => undefined }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ bulkApplyTagsToEntities: vi.fn(), findTagsByEntityIds: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('../lib/orderingUtils', () => ({ OrderingService: { generateKeyForPosition: () => 'a1' } }));

import {
  addChecklistItemToTask,
  addTicketLinkAction,
  setTicketLinkBillingAction,
  addTaskResourceAction,
  addTaskResourcesAction,
  removeTaskResourceAction,
  deleteTaskTicketLinkAction,
  deleteTaskTicketLinksByTicketIdAction,
  updateChecklistItem,
  updateTaskStatus,
} from './projectTaskActions';

const checklistInput = { item_name: 'after', description: null, assigned_to: null, completed: false, due_date: null, order_number: 2 };
const calls = {
  status: () => updateTaskStatus('task1', 'mapping2'),
  checklistAdd: () => addChecklistItemToTask('task1', checklistInput as any),
  checklistUpdate: () => updateChecklistItem('item1', { item_name: 'after' }),
  linkAdd: () => addTicketLinkAction('p1', 'task1', 'ticket1', 'phase1'),
  billing: () => setTicketLinkBillingAction('link1', false),
  resourceAdd: () => addTaskResourceAction('task1', 'u2'),
  resourcesAdd: () => addTaskResourcesAction('task1', ['u2']),
  resourceRemove: () => removeTaskResourceAction('assignment1'),
  linkDelete: () => deleteTaskTicketLinkAction('link1'),
  ticketLinksDelete: () => deleteTaskTicketLinksByTicketIdAction('ticket1'),
} as const;
const persistedState = () => structuredClone({ task: state.task, checklist: state.checklist, link: state.link });

describe('remaining task mutation routes enforce effective project update authorization', () => {
  beforeEach(() => {
    state.decision = { allowed: true, redactedFields: [] };
    state.decisionsByProject.clear();
    state.readRedactions = [];
    state.actionsDecided = [];
    state.task = { task_id: 'task1', phase_id: 'phase1', project_status_mapping_id: 'mapping1', order_key: 'a0', wbs_code: '1.1' };
    state.phase = { phase_id: 'phase1', project_id: 'p1' };
    state.mapping = { project_status_mapping_id: 'mapping2', project_id: 'p1' };
    state.checklist = { checklist_item_id: 'item1', task_id: 'task1', item_name: 'before', description: null, assigned_to: null, completed: false, due_date: null, created_at: new Date(), updated_at: new Date(), order_number: 0 };
    state.link = { link_id: 'link1', project_id: 'p1', phase_id: 'phase1', task_id: 'task1', ticket_id: 'ticket1', bill_under_project: true };
    state.writes = [];
    state.callbacks = [];
    state.missingChecklist = state.missingLink = state.foreignPhase = state.foreignTask = false;
    state.ticketProjects = ['p1'];
  });

  it.each(Object.keys(calls) as Array<keyof typeof calls>)('%s rejects denied effective update access after a clean parent read', async (route) => {
    state.decision = { allowed: false, redactedFields: [] };
    const before = persistedState();
    await calls[route]();
    expect(state.writes).toEqual([]);
    expect(state.callbacks).toEqual([]);
    expect(persistedState()).toEqual(before);
  });

  it.each(Object.keys(calls) as Array<keyof typeof calls>)('%s rejects whole-project wildcard redaction', async (route) => {
    state.decision = { allowed: true, redactedFields: ['project.*'] };
    const before = persistedState();
    await calls[route]();
    expect(state.writes).toEqual([]);
    expect(state.callbacks).toEqual([]);
    expect(persistedState()).toEqual(before);
  });

  it.each([
    ['status', 'project_tasks.*'], ['checklistAdd', 'task_checklist_items.*'],
    ['checklistUpdate', 'task_checklist_items.*'], ['linkAdd', 'project_ticket_link.*'],
    ['billing', 'project_ticket_link.*'], ['resourceAdd', 'task_resources.*'], ['resourcesAdd', 'task_resources.*'],
    ['resourceRemove', 'task_resources.*'], ['linkDelete', 'project_ticket_links.*'], ['ticketLinksDelete', 'project_ticket_links.*'],
  ] as const)('%s rejects child-resource wildcard redaction %s', async (route, wildcard) => {
    state.decision = { allowed: true, redactedFields: [wildcard] };
    const before = persistedState();
    await calls[route]();
    expect(state.writes).toEqual([]);
    expect(persistedState()).toEqual(before);
  });

  it.each([
    ['status', 'project_tasks.project_status_mapping_id'], ['status', 'project_tasks.order_key'],
    ['checklistAdd', 'task_checklist_items.task_id'], ['checklistAdd', 'task_checklist_items.item_name'],
    ['checklistUpdate', 'task_checklist_items.item_name'],
    ['linkAdd', 'project_ticket_links.project_id'], ['linkAdd', 'project_ticket_links.phase_id'], ['linkAdd', 'project_ticket_links.task_id'], ['linkAdd', 'project_ticket_links.ticket_id'], ['linkAdd', 'project_ticket_links.bill_under_project'],
    ['billing', 'project_ticket_link.bill_under_project'],
    ['resourceAdd', 'task_resources.additional_user_id'],
    ['resourceAdd', 'task_resources.assigned_to'],
    ['resourcesAdd', 'task_resources.additional_user_id'],
    ['resourcesAdd', 'task_resources.assigned_to'],
    ['resourceRemove', 'task_resources.additional_user_id'],
    ['linkDelete', 'project_ticket_links.ticket_id'],
    ['ticketLinksDelete', 'project_ticket_links.ticket_id'],
  ] as const)('%s rejects persisted field redaction %s', async (route, field) => {
    state.decision = { allowed: true, redactedFields: [field] };
    if (route === 'checklistAdd') state.checklist = {};
    const before = persistedState();
    await calls[route]();
    expect(state.writes).toEqual([]);
    expect(state.callbacks).toEqual([]);
    expect(persistedState()).toEqual(before);
  });

  it.each([
    ['status', 'project_tasks.description'], ['checklistAdd', 'project_tasks.task_name'], ['checklistUpdate', 'project_tasks.task_name'],
    ['linkAdd', 'project_tasks.task_name'], ['billing', 'project_tasks.task_name'],
  ] as const)('%s keeps unrelated field redaction precise', async (route, field) => {
    state.decision = { allowed: true, redactedFields: [field] };
    await calls[route]();
    expect(state.writes.length).toBeGreaterThan(0);
  });

  it('projects a status edit response with both redaction sets from one decision', async () => {
    state.task.task_name = 'Read-protected title';
    state.task.description = 'Update-protected description';
    state.readRedactions = ['project_tasks.task_name'];
    state.decision = { allowed: true, redactedFields: ['project_tasks.description'] };

    const result = await calls.status();

    expect(result).toMatchObject({ project_status_mapping_id: 'mapping2' });
    expect(result).not.toHaveProperty('task_name');
    expect(result).not.toHaveProperty('description');
    expect(state.actionsDecided).toEqual(['read', 'update']);
  });

  it.each(Object.keys(calls) as Array<keyof typeof calls>)('%s writes the intended persisted value when unrestricted', async (route) => {
    await calls[route]();
    expect(state.writes.length).toBeGreaterThan(0);
    if (route === 'status') expect(state.task).toMatchObject({ project_status_mapping_id: 'mapping2', order_key: 'a1' });
    if (route === 'checklistAdd') expect(state.checklist).toMatchObject({ task_id: 'task1', item_name: 'after' });
    if (route === 'checklistUpdate') expect(state.checklist.item_name).toBe('after');
    if (route === 'linkAdd') expect(state.link).toMatchObject({ project_id: 'p1', phase_id: 'phase1', task_id: 'task1', ticket_id: 'ticket1', bill_under_project: true });
    if (route === 'billing') expect(state.link.bill_under_project).toBe(false);
  });

  it('checks checklist task_id on insertion even with no existing items', async () => {
    state.checklist = {};
    state.decision = { allowed: true, redactedFields: ['task_checklist_items.task_id'] };
    await calls.checklistAdd();
    expect(state.writes).toEqual([]);
  });

  it('uses the default bill_under_project value in the ticket-link authorization set', async () => {
    state.decision = { allowed: true, redactedFields: ['project_ticket_links.bill_under_project'] };
    await addTicketLinkAction('p1', 'task1', 'ticket1', 'phase1', undefined as any);
    expect(state.writes).toEqual([]);
  });

  it('does not update status through a mapping owned by another project', async () => {
    state.mapping.project_id = 'p2';
    const before = persistedState();
    await calls.status();
    expect(state.writes).toEqual([]);
    expect(state.callbacks).toEqual([]);
    expect(persistedState()).toEqual(before);
  });

  it('rejects ticket links whose supplied task and phase do not belong to the requested project', async () => {
    state.phase.project_id = 'p2';
    const before = persistedState();
    await calls.linkAdd();
    expect(state.writes).toEqual([]);
    expect(persistedState()).toEqual(before);
  });

  it('rejects missing tenant-scoped checklist and link ownership', async () => {
    state.missingChecklist = true;
    await calls.checklistUpdate();
    expect(state.writes).toEqual([]);
    state.missingLink = true;
    await calls.billing();
    expect(state.writes).toEqual([]);
  });

  it('authorizes every parent before deleting links for a ticket', async () => {
    state.ticketProjects = ['p1', 'p2'];
    state.decisionsByProject.set('p2', { allowed: false, redactedFields: [] });
    const before = persistedState();

    await calls.ticketLinksDelete();

    expect(state.writes).toEqual([]);
    expect(persistedState()).toEqual(before);
  });
});
