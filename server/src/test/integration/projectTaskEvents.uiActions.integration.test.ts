/** Every project task write in the web app announces what it stored, once, after it committed. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  seedTaskTimeEntry,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const session = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: session.knex, tenant: session.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: session.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { withTransaction } from '@alga-psa/db';
import { createProjectTask, deleteProjectTasks, updateProjectTask } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import {
  addTaskToPhase,
  assignTeamToProjectTask,
  cleanupOrderKeysForStatus,
  deleteTask,
  duplicateTaskToPhase,
  moveTaskToPhase,
  removeTeamFromProjectTask,
  reorderTask,
  reorderTasksInStatus,
  updateTaskStatus,
  updateTaskWithChecklist,
} from '../../../../packages/projects/src/actions/projectTaskActions';

describe('project task events from the web actions', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;

  const types = () => events.map((event) => event.eventType);
  const only = (type: string) => events.find((event) => event.eventType === type)!;
  const stored = (taskId: string) => db('project_tasks').where({ tenant: world.tenant, task_id: taskId }).first();
  const newTask = (overrides: Record<string, unknown> = {}) => ({
    task_name: 'Paint the roses', description: 'Red, not white', assigned_to: null, estimated_hours: 60, start_date: null, due_date: null,
    project_status_mapping_id: world.todo, task_type_key: 'task', ...overrides,
  }) as any;

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.knex = db;
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    session.user = world.user;
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(() => { events.length = 0; });

  it('announces a new task and its assignee', async () => {
    const task: any = await addTaskToPhase(world.phaseA, newTask({ assigned_to: world.bob }), []);
    expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[0]).toMatchObject({
      payload: { taskId: task.task_id, projectId: world.projectId, title: 'Paint the roses', status: 'To Do', createdByUserId: world.alice },
      ctx: { tenantId: world.tenant, actor: { actorType: 'USER', actorUserId: world.alice } },
    });
    expect(events[1].payload).toMatchObject({ assignedToId: world.bob, assignedToType: 'user', assignedByName: 'Alice Liddell' });
  });

  it('reports an edit with the previous and new values', async () => {
    const taskId = await seedProjectTask(db, world);
    await updateTaskWithChecklist(taskId, { task_name: 'Paint them red' });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events[0].payload).toMatchObject({
      phaseId: world.phaseA, userId: world.alice, changes: { task_name: { previous: 'Paint the roses', new: 'Paint them red' } },
    });
  });

  it('writes and announces nothing when the form is saved unchanged', async () => {
    const taskId = await seedProjectTask(db, world, { estimated_hours: 60, due_date: new Date('2026-12-31T00:00:00.000Z') });
    const before = await stored(taskId);
    await updateTaskWithChecklist(taskId, {
      task_name: 'Paint the roses', estimated_hours: 60, due_date: new Date('2026-12-31T00:00:00.000Z'), project_status_mapping_id: world.todo,
    });
    expect(events).toEqual([]);
    expect(await stored(taskId)).toEqual(before);
  });

  it('announces a reassignment and an unassignment', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob });
    await updateTaskWithChecklist(taskId, { assigned_to: world.alice });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    events.length = 0;
    await updateTaskWithChecklist(taskId, { assigned_to: null });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_UNASSIGNED']);
    expect(events[1].payload).toMatchObject({ previousAssignedToId: world.alice, previousAssignedToType: 'user', unassignedByUserId: world.alice });
  });

  it('announces an update, a status change and a completion when a card is dropped on Done', async () => {
    const taskId = await seedProjectTask(db, world);
    const result: any = await updateTaskStatus(taskId, world.done);
    expect(result.project_status_mapping_id).toBe(world.done);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
    expect(only('PROJECT_TASK_STATUS_CHANGED').payload).toMatchObject({ previousStatus: 'To Do', newStatus: 'Done' });
  });

  it('stays quiet when a card is reordered inside its column', async () => {
    const [first, second, third] = [
      await seedProjectTask(db, world, { project_status_mapping_id: world.progress, order_key: 'a0' }),
      await seedProjectTask(db, world, { project_status_mapping_id: world.progress, order_key: 'a1' }),
      await seedProjectTask(db, world, { project_status_mapping_id: world.progress, order_key: 'a2' }),
    ];
    await updateTaskStatus(first, world.progress, second, third);
    await reorderTask(third, null, second);
    await reorderTasksInStatus([{ taskId: first, newWbsCode: '1.1.77' }]);
    expect(events).toEqual([]);
    expect((await stored(first)).order_key > 'a1').toBe(true);
    expect((await stored(first)).wbs_code).toBe('1.1.77');
  });

  it('keeps the selected cards together at the end when they are dropped at the bottom of their own column', async () => {
    const seedCard = (order_key: string) => seedProjectTask(db, world, { phase_id: world.phaseB, project_status_mapping_id: world.progress, order_key });
    const [a, b, c, d] = [await seedCard('a0'), await seedCard('a1'), await seedCard('a2'), await seedCard('a3')];
    // What the board sends for A and D: no neighbour for the first card, then each card after the one before.
    await updateTaskStatus(a, world.progress, null, null);
    await updateTaskStatus(d, world.progress, a, null);
    const column = await db('project_tasks')
      .where({ tenant: world.tenant, phase_id: world.phaseB, project_status_mapping_id: world.progress })
      .orderByRaw('order_key COLLATE "C"')
      .select('task_id', 'order_key');
    expect(column.map((row) => row.task_id)).toEqual([b, c, a, d]);
    expect(new Set(column.map((row) => row.order_key)).size).toBe(4);
    expect(events).toEqual([]);
  });

  it('reads a long column in the order the board shows it, when it appends and when it checks the keys', async () => {
    const seedCard = (order_key: string) => seedProjectTask(db, world, { phase_id: world.phaseB, project_status_mapping_id: world.done, order_key });
    const cards = [await seedCard('aZ'), await seedCard('aa'), await seedCard('ab')];
    const dropped = await seedProjectTask(db, world, { phase_id: world.phaseB });
    await updateTaskStatus(dropped, world.done, null, null);
    expect((await stored(dropped)).order_key).toBe('ac');
    expect(await cleanupOrderKeysForStatus(world.phaseB, world.done)).toEqual({
      success: true, message: 'Order keys are already valid, no changes needed',
    });
    expect(await Promise.all([...cards, dropped].map(async (taskId) => (await stored(taskId)).order_key))).toEqual(['aZ', 'aa', 'ab', 'ac']);
  });

  it('reports a move to another phase as an update of the phase', async () => {
    const taskId = await seedProjectTask(db, world);
    const result: any = await moveTaskToPhase(taskId, world.phaseB);
    expect(result).toMatchObject({ phase_id: world.phaseB, wbs_code: expect.stringMatching(/^1\.2\.\d+$/) });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events[0].payload).toMatchObject({ phaseId: world.phaseB, changes: { phase_id: { previous: world.phaseA, new: world.phaseB } } });
  });

  it('announces a status change when a move also changes the column', async () => {
    const taskId = await seedProjectTask(db, world);
    await moveTaskToPhase(taskId, world.phaseB, world.done);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
  });

  it('announces a duplicate as a new task', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob });
    const copy: any = await duplicateTaskToPhase(taskId, world.phaseB, { duplicatePrimaryAssignee: true });
    expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[0].payload).toMatchObject({ taskId: copy.task_id, title: 'Paint the roses (Copy)' });
  });

  it('announces a team, not its lead, and an unassignment when the team leaves with its lead', async () => {
    const teamId = uuidv4();
    await db('teams').insert({ tenant: world.tenant, team_id: teamId, team_name: 'Gardeners', manager_id: world.bob });
    const taskId = await seedProjectTask(db, world);
    await assignTeamToProjectTask(taskId, teamId);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[1].payload).toMatchObject({ assignedToId: teamId, assignedToType: 'team' });
    events.length = 0;
    await removeTeamFromProjectTask(taskId, { mode: 'remove_all' });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_UNASSIGNED']);
    expect(events[1].payload).toMatchObject({ previousAssignedToId: teamId, previousAssignedToType: 'team' });
  });

  it('sends the task as it was with its deletion', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob, estimated_hours: 90, project_status_mapping_id: world.done });
    await db('task_checklist_items').insert({ tenant: world.tenant, checklist_item_id: uuidv4(), task_id: taskId, item_name: 'Brush', completed: false, order_number: 1 });
    expect(await deleteTask(taskId)).toBeUndefined();
    expect(await stored(taskId)).toBeUndefined();
    expect(types()).toEqual(['PROJECT_TASK_DELETED']);
    expect(events[0].payload).toMatchObject({
      tenantId: world.tenant, taskId, projectId: world.projectId, userId: world.alice,
      task: {
        taskName: 'Paint the roses', phaseId: world.phaseA, statusName: 'Done', isClosed: true, assignedTo: world.bob, assignedToName: 'Bob Hatter',
        clientId: world.clientId, estimatedHours: 90,
      },
    });
  });

  it('refuses to delete a task with logged time and announces nothing', async () => {
    const taskId = await seedProjectTask(db, world);
    await seedTaskTimeEntry(db, world, taskId);
    expect(await deleteTask(taskId)).toMatchObject({ actionError: 'Cannot delete task: 1 associated time entries exist.' });
    expect(await stored(taskId)).toBeDefined();
    expect(events).toEqual([]);
  });

  it('refuses a status of another phase', async () => {
    const foreign = uuidv4();
    const own = await db('project_status_mappings').where({ project_status_mapping_id: world.todo }).first();
    await db('project_status_mappings').insert({ ...own, project_status_mapping_id: foreign, phase_id: world.phaseB, display_order: 9 });
    const taskId = await seedProjectTask(db, world);
    expect(await updateTaskStatus(taskId, foreign)).toHaveProperty('actionError');
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.todo);
    expect(events).toEqual([]);
    await db('project_status_mappings').where({ project_status_mapping_id: foreign }).del();
  });

  it('publishes nothing until the outer transaction commits, and nothing at all when it rolls back', async () => {
    const taskId = await seedProjectTask(db, world);
    const writes = async (trx: Knex.Transaction) => {
      const actor = { userId: world.alice };
      const created = await createProjectTask(trx, world.tenant, actor, { phaseId: world.phaseA, data: newTask({ assigned_to: world.bob }) });
      await updateProjectTask(trx, world.tenant, actor, { taskId, patch: { project_status_mapping_id: world.done, assigned_to: world.bob } });
      await deleteProjectTasks(trx, world.tenant, actor, [created.task_id]);
      expect(events).toEqual([]);
    };
    await expect(withTransaction(db, async (trx) => {
      await writes(trx);
      throw new Error('off with its head');
    })).rejects.toThrow('off with its head');
    expect(events).toEqual([]);
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.todo);

    await withTransaction(db, writes);
    expect(types()).toEqual([
      'PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED',
      'PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED',
      'PROJECT_TASK_DELETED',
    ]);
  });
});
