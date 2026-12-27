import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkflowPayload, EventSchemas } from '@alga-psa/event-schemas';
import type { IProjectTask } from '@alga-psa/types';

const published = vi.hoisted(() => [] as Array<{ eventType: string; payload: any; ctx?: any }>);
const hooks = vi.hoisted(() => [] as Array<() => unknown>);

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { published.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { published.push(event); }),
}));
vi.mock('@alga-psa/db', () => ({ registerAfterCommit: (_trx: unknown, hook: () => unknown) => { hooks.push(hook); } }));

import { queueTaskChanged, queueTaskChecklistChanged, queueTaskCreated, queueTaskDeleted } from '../projectTaskEvents';

const TENANT = '7e8a6f60-7a47-4f20-b2ac-5b77a3b5c9fd';
const PROJECT = '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
const TASK = '2e9caa74-0d09-4a3f-8b57-b73f81b8de31';
const USER_A = 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0';
const USER_B = '3b99a3a6-85b7-4c8f-bd37-4b6b5c7d0d2d';
const TEAM = '5d1f3f0e-7f0b-4b52-9a0c-2a5b5a8c1d11';
const actor = { userId: USER_A, name: 'Alice Liddell' };
const trx = {} as any;

const open = { name: 'To Do', isClosed: false };
const progress = { name: 'In Progress', isClosed: false };
const done = { name: 'Done', isClosed: true };

const base = {
  tenant: TENANT,
  task_id: TASK,
  phase_id: 'phase-1',
  task_name: 'Paint the roses',
  description: null,
  assigned_to: null,
  assigned_team_id: null,
  estimated_hours: 60,
  actual_hours: 0,
  project_status_mapping_id: 'open',
  wbs_code: '1.1.1',
  order_key: 'a0',
  start_date: null,
  due_date: new Date('2026-12-01T00:00:00.000Z'),
  task_type_key: 'task',
  created_at: new Date('2026-11-01T00:00:00.000Z'),
  updated_at: new Date('2026-11-02T00:00:00.000Z'),
} as IProjectTask;

async function commit() {
  for (const hook of hooks.splice(0)) await hook();
  return published.map((event) => event.eventType);
}

function change(after: Partial<IProjectTask>, options: Partial<Parameters<typeof queueTaskChanged>[2]> = {}, before: Partial<IProjectTask> = {}) {
  queueTaskChanged(trx, TENANT, {
    before: { ...base, ...before },
    after: { ...base, ...before, ...after },
    projectId: PROJECT,
    actor,
    statusBefore: open,
    statusAfter: open,
    assignment: 'publish',
    ...options,
  });
}

beforeEach(() => {
  published.length = 0;
  hooks.length = 0;
});

describe('project task change events', () => {
  it('publishes nothing before the transaction commits', async () => {
    change({ task_name: 'Paint them red' });
    expect(published).toEqual([]);
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED']);
  });

  it('reports each tracked field with its previous and new value', async () => {
    change({ task_name: 'Paint them red', due_date: new Date('2026-12-24T00:00:00.000Z') });
    await commit();
    expect(published[0].payload).toMatchObject({
      projectId: PROJECT,
      taskId: TASK,
      userId: USER_A,
      updatedFields: ['task_name', 'due_date'],
      changes: {
        task_name: { previous: 'Paint the roses', new: 'Paint them red' },
        due_date: { previous: '2026-12-01T00:00:00.000Z', new: '2026-12-24T00:00:00.000Z' },
      },
    });
  });

  it('stays quiet when only bookkeeping columns change', async () => {
    change({ order_key: 'a5', wbs_code: '1.1.9', actual_hours: 90, description_rich_text: '[]', updated_at: new Date() });
    expect(await commit()).toEqual([]);
  });

  it('sends an update, a status change and a completion when the task is finished', async () => {
    change({ project_status_mapping_id: 'done' }, { statusAfter: done });
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
    expect(published[1].payload).toMatchObject({ previousStatus: 'To Do', newStatus: 'Done' });
  });

  it('does not complete a task that was already closed, or one that is only in progress', async () => {
    change({ project_status_mapping_id: 'closed-2' }, { statusBefore: done, statusAfter: { name: 'Cancelled', isClosed: true } });
    change({ project_status_mapping_id: 'progress' }, { statusAfter: progress });
    expect(await commit()).not.toContain('PROJECT_TASK_COMPLETED');
  });

  it('treats another mapping of the same status as an update only', async () => {
    change({ project_status_mapping_id: 'open-in-phase-2' });
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED']);
  });

  it('announces a new user, a new team instead of its lead, and an emptied assignment', async () => {
    change({ assigned_to: USER_B });
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    expect(published[1].payload).toMatchObject({ assignedToId: USER_B, assignedToType: 'user', assignedByName: 'Alice Liddell' });

    published.length = 0;
    change({ assigned_to: USER_B, assigned_team_id: TEAM });
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    expect(published[1].payload).toMatchObject({ assignedToId: TEAM, assignedToType: 'team' });

    published.length = 0;
    change({ assigned_to: null }, {}, { assigned_to: USER_B });
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_UNASSIGNED']);
    expect(published[1].payload).toMatchObject({ previousAssignedToId: USER_B, previousAssignedToType: 'user', unassignedByUserId: USER_A });
  });

  it('does not call a task unassigned while someone is still on it', async () => {
    change({ assigned_team_id: null }, {}, { assigned_to: USER_B, assigned_team_id: TEAM });
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED']);
  });

  it('keeps assignment notices quiet on request but still reports the change', async () => {
    change({ assigned_to: USER_B }, { assignment: 'none' });
    change({ assigned_to: null }, { assignment: 'none' }, { assigned_to: USER_B });
    expect(await commit()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_UPDATED']);
  });

  it('leaves the actor out when no user made the change', async () => {
    change({ task_name: 'From outside' }, { actor: null });
    await commit();
    expect(published[0].ctx).not.toHaveProperty('actor');
    expect(published[0].payload).not.toHaveProperty('userId');
  });
});

describe('checklist events', () => {
  const nothing = { added: [], changed: [], completed: [], removed: [] };

  it('names the items after the commit, in a payload the bus accepts', async () => {
    const checklist = { ...nothing, changed: [USER_A, USER_B], completed: [USER_B] };
    queueTaskChecklistChanged(trx, TENANT, { ...base, phase_id: TEAM }, PROJECT, actor, checklist);
    expect(published).toEqual([]);
    expect(await commit()).toEqual(['PROJECT_TASK_CHECKLIST_UPDATED']);
    const [{ eventType, payload, ctx }] = published;
    expect(payload).toMatchObject({ projectId: PROJECT, taskId: TASK, phaseId: TEAM, updatedByUserId: USER_A, checklist });
    const event = { id: TASK, eventType, timestamp: ctx.occurredAt, payload: buildWorkflowPayload(payload, ctx) };
    expect(EventSchemas.PROJECT_TASK_CHECKLIST_UPDATED.safeParse(event).error).toBeUndefined();
  });

  it('stays quiet when nothing changed', async () => {
    queueTaskChecklistChanged(trx, TENANT, base, PROJECT, actor, nothing);
    expect(await commit()).toEqual([]);
  });
});

describe('the workflow run behind a change', () => {
  const workflow = {
    workflowRunId: '6f3a1f4e-8a2f-4c53-9d0a-1f5d5e1f2a11',
    workflowLineage: ['0c5b8a52-1c1e-4f0e-8a38-6a6b2a7a9b01', '4be0a0f5-9e0c-4d5f-b7a4-2f4a0a3b8c02'],
  };
  const snapshot = {
    taskId: TASK, taskName: 'Paint the roses', description: null, wbsCode: '1.1.1', projectId: PROJECT, projectName: 'Garden',
    clientId: null, clientName: null, phaseId: null, phaseName: null, statusId: null, statusName: 'To Do', isClosed: false,
    assignedTo: null, assignedToName: null, assignedTeamId: null, estimatedHours: 60, actualHours: 0, startDate: null, dueDate: null,
    priorityId: null, priorityName: null,
  };
  function queueEveryEvent(by: typeof actor & { workflow?: typeof workflow }) {
    queueTaskCreated(trx, TENANT, { ...base, assigned_to: USER_B }, PROJECT, by, { status: open, assignment: 'publish' });
    change({ assigned_to: null, project_status_mapping_id: 'done' }, { actor: by, statusAfter: done }, { assigned_to: USER_B });
    queueTaskChecklistChanged(trx, TENANT, base, PROJECT, by, { added: [TEAM], changed: [], completed: [], removed: [] });
    queueTaskDeleted(trx, TENANT, snapshot, by);
  }
  const everyType = [
    'PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED', 'PROJECT_TASK_UPDATED', 'PROJECT_TASK_UNASSIGNED',
    'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED', 'PROJECT_TASK_CHECKLIST_UPDATED', 'PROJECT_TASK_DELETED',
  ];

  it('is named on every event, so the trigger loop guard can stop a workflow already in the chain', async () => {
    queueEveryEvent({ ...actor, workflow });
    expect(await commit()).toEqual(everyType);
    for (const event of published) expect(event.payload).toMatchObject(workflow);
  });

  it('is left out when a person made the change', async () => {
    queueEveryEvent(actor);
    expect(await commit()).toEqual(everyType);
    for (const event of published) {
      expect(event.payload).not.toHaveProperty('workflowRunId');
      expect(event.payload).not.toHaveProperty('workflowLineage');
    }
  });
});

describe('project task created and deleted events', () => {
  it('announces a created task and its assignee', async () => {
    queueTaskCreated(trx, TENANT, { ...base, assigned_to: USER_B }, PROJECT, actor, { status: open, assignment: 'publish' });
    expect(await commit()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED']);
    expect(published[0].payload).toMatchObject({ title: 'Paint the roses', status: 'To Do', createdByUserId: USER_A });
  });

  it('creates quietly for by-product tasks', async () => {
    queueTaskCreated(trx, TENANT, { ...base, assigned_to: USER_B }, PROJECT, actor, { status: open, assignment: 'none' });
    expect(await commit()).toEqual(['PROJECT_TASK_CREATED']);
  });

  it('sends the task as it was with the deletion', async () => {
    const snapshot = {
      taskId: TASK, taskName: 'Paint the roses', description: null, wbsCode: '1.1.1', projectId: PROJECT, projectName: 'Garden',
      clientId: null, clientName: null, phaseId: TEAM, phaseName: 'Spring', statusId: null, statusName: 'To Do', isClosed: false,
      assignedTo: null, assignedToName: null, assignedTeamId: null, estimatedHours: 60, actualHours: 0, startDate: null, dueDate: null,
      priorityId: null, priorityName: null,
    };
    queueTaskDeleted(trx, TENANT, snapshot, null);
    expect(await commit()).toEqual(['PROJECT_TASK_DELETED']);
    const event = { id: TASK, eventType: 'PROJECT_TASK_DELETED', timestamp: '2026-11-02T00:00:00.000Z', payload: published[0].payload };
    expect(EventSchemas.PROJECT_TASK_DELETED.safeParse(event).error).toBeUndefined();
    expect(published[0].payload.task).toEqual(snapshot);
  });
});
