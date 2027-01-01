/** A task changed from My Activities follows the board's rules and announces what the board announces. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  seedTaskTag,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const session = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any, allowed: true }));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: session.knex, tenant: session.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(session.tenant, () => action(session.user, { tenant: session.tenant }, ...args));
  },
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => session.allowed),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { ActivityType } from '@alga-psa/types';
import {
  getActivityStatusOptions,
  reassignActivity,
  updateActivityPriority,
  updateActivityPriorityById,
  updateActivityStatus,
  updateActivityStatusById,
} from '../../../../packages/user-activities/src/actions/activityStatusActions';
import {
  fetchProjectActivities,
  fetchTicketActivities,
} from '../../../../packages/user-activities/src/actions/activityAggregationActions';

const TASK = ActivityType.PROJECT_TASK;

describe('project task events from My Activities', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;

  const types = () => events.map((event) => event.eventType);
  const stored = (taskId: string) => db('project_tasks').where({ tenant: world.tenant, task_id: taskId }).first();

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.knex = db;
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    session.user = world.user;
    session.allowed = true;
    events.length = 0;
  });

  const seedPriority = async (name: string) => {
    const priorityId = uuidv4();
    await db('priorities').insert({ tenant: world.tenant, priority_id: priorityId, priority_name: name, item_type: 'project_task', order_number: 50, color: '#aa0000', created_by: world.alice });
    return priorityId;
  };

  it('announces a status change made by name or by id', async () => {
    const taskId = await seedProjectTask(db, world);
    await updateActivityStatus(taskId, TASK, 'In Progress');
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED']);
    expect(events[1]).toMatchObject({ payload: { previousStatus: 'To Do', newStatus: 'In Progress' }, ctx: { actor: { actorUserId: world.alice } } });
    events.length = 0;
    await updateActivityStatusById(taskId, TASK, world.done);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.done);
  });

  it('leaves a card where it is when it already has the chosen status', async () => {
    const taskId = await seedProjectTask(db, world);
    await seedProjectTask(db, world);
    const before = await stored(taskId);
    await updateActivityStatus(taskId, TASK, 'To Do');
    await updateActivityStatusById(taskId, TASK, world.todo);
    expect(await stored(taskId)).toEqual(before);
    expect(events).toEqual([]);
  });

  it('resolves a status name inside the project of the task, never another one', async () => {
    const other = uuidv4();
    const project = await db('projects').where({ tenant: world.tenant, project_id: world.projectId }).first();
    await db('projects').insert({ tenant: world.tenant, project_id: other, client_id: world.clientId, project_name: 'Other', wbs_code: '2', project_number: `O-${other.slice(0, 8)}`, status: project.status, is_inactive: false });
    const mapping = await db('project_status_mappings').where({ tenant: world.tenant, project_status_mapping_id: world.todo }).first();
    await db('project_status_mappings').insert({ tenant: world.tenant, project_status_mapping_id: uuidv4(), project_id: other, status_id: mapping.status_id, custom_name: 'Elsewhere', is_standard: false, display_order: 1, is_visible: true });
    const taskId = await seedProjectTask(db, world);
    await expect(updateActivityStatus(taskId, TASK, 'Elsewhere')).rejects.toThrow();
    expect((await getActivityStatusOptions(taskId, TASK) as any[]).map((option) => option.name)).toEqual(['To Do', 'In Progress', 'Done']);
    expect(events).toEqual([]);
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.todo);
  });

  it('announces a priority change with its previous value', async () => {
    const [low, high] = [await seedPriority('Low'), await seedPriority('High')];
    const taskId = await seedProjectTask(db, world, { priority_id: low });
    await updateActivityPriorityById(taskId, TASK, high);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events[0].payload.changes).toEqual({ priority_id: { previous: low, new: high } });
    events.length = 0;
    await updateActivityPriority(taskId, TASK, 'Low');
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
  });

  it('announces a reassignment', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.alice });
    await reassignActivity(taskId, TASK, world.bob);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[1].payload).toMatchObject({ assignedToId: world.bob, assignedByUserId: world.alice });
  });

  it('refuses every edit without the project permission, storing and announcing nothing', async () => {
    const priorityId = await seedPriority('High');
    const taskId = await seedProjectTask(db, world, { assigned_to: world.alice });
    const before = await stored(taskId);
    session.allowed = false;
    await expect(updateActivityStatus(taskId, TASK, 'Done')).rejects.toThrow();
    await expect(updateActivityStatusById(taskId, TASK, world.done)).rejects.toThrow();
    await expect(updateActivityPriorityById(taskId, TASK, priorityId)).rejects.toThrow();
    await expect(updateActivityPriority(taskId, TASK, 'High')).rejects.toThrow();
    await expect(reassignActivity(taskId, TASK, world.bob)).rejects.toThrow();
    await expect(getActivityStatusOptions(taskId, TASK)).resolves.toEqual([]);
    expect(events).toEqual([]);
    expect(await stored(taskId)).toEqual(before);

    // The same calls go through once the permission is there, so the refusals were about it.
    session.allowed = true;
    await updateActivityStatus(taskId, TASK, 'In Progress');
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.progress);
    await updateActivityStatusById(taskId, TASK, world.done);
    expect((await stored(taskId)).project_status_mapping_id).toBe(world.done);
    await updateActivityPriorityById(taskId, TASK, priorityId);
    expect((await stored(taskId)).priority_id).toBe(priorityId);
    const lowId = await seedPriority('Low');
    await updateActivityPriority(taskId, TASK, 'Low');
    expect((await stored(taskId)).priority_id).toBe(lowId);
    await reassignActivity(taskId, TASK, world.bob);
    expect((await stored(taskId)).assigned_to).toBe(world.bob);
  });

  it('filters tasks and tickets by tag definition id', async () => {
    const taggedTask = await seedProjectTask(db, world, { assigned_to: world.alice });
    await seedProjectTask(db, world, { assigned_to: world.alice });
    await seedTaskTag(db, world, taggedTask, 'roses');
    const { tag_id: taskTagId } = await db('tag_definitions').where({ tenant: world.tenant, tagged_type: 'project_task' }).first();

    const [taggedTicket, plainTicket, ticketTagId, ticketStatusId] = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
    await db('statuses').insert({ tenant: world.tenant, status_id: ticketStatusId, name: 'Open', status_type: 'ticket', item_type: 'ticket', is_closed: false, order_number: 1 });
    await db('tickets').insert([taggedTicket, plainTicket].map((ticketId, index) => ({
      tenant: world.tenant, ticket_id: ticketId, ticket_number: `TAG-${index}`, title: `Ticket ${index}`,
      client_id: world.clientId, status_id: ticketStatusId, assigned_to: world.alice,
    })));
    await db('tag_definitions').insert({ tenant: world.tenant, tag_id: ticketTagId, tag_text: 'croquet', tagged_type: 'ticket' });
    await db('tag_mappings').insert({ tenant: world.tenant, mapping_id: uuidv4(), tag_id: ticketTagId, tagged_id: taggedTicket, tagged_type: 'ticket' });

    const tasks = await fetchProjectActivities(world.alice, world.tenant, { projectTaskTagIds: [taskTagId] });
    const tickets = await fetchTicketActivities(world.alice, world.tenant, { ticketTagIds: [ticketTagId] });
    expect(tasks.map(({ id }) => id)).toEqual([taggedTask]);
    expect(tickets.map(({ id }) => id)).toEqual([taggedTicket]);
  });
});
