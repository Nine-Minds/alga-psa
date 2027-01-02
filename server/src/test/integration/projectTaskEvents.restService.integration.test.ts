/** REST task writes announce the same things as the web app, and deletes follow the same rules. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  seedTaskTag,
  seedTaskTimeEntry,
  grantPermissions,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const events = vi.hoisted(() => [] as RecordedTaskEvent[]);
const recorder = vi.hoisted(() => () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));
vi.mock('@alga-psa/event-bus/publishers', recorder);
vi.mock('server/src/lib/eventBus/publishers', recorder);

import { ConflictError, NotFoundError, ValidationError } from '../../lib/api/middleware/apiMiddleware';
import { ProjectService } from '../../lib/api/services/ProjectService';

describe('project task events from the REST service', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;
  let service: ProjectService;
  let context: any;

  const types = () => events.map((event) => event.eventType);
  const stored = (taskId: string) => db('project_tasks').where({ tenant: world.tenant, task_id: taskId }).first();
  const seedPhase = async () => {
    const phaseId = uuidv4();
    await db('project_phases').insert({
      tenant: world.tenant, phase_id: phaseId, project_id: world.projectId, phase_name: 'Tea party', wbs_code: `1.${Date.now()}`,
      status: 'active', order_number: 9, order_key: 'a9',
    });
    return phaseId;
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    world = await createProjectTaskEventWorld(db);
    // The service makes the record-level project decision itself, so its caller needs the grants a REST caller has.
    await grantPermissions(db, world.tenant, world.alice, [
      { resource: 'project', action: 'read' },
      { resource: 'project', action: 'update' },
      { resource: 'project', action: 'delete' },
    ]);
    context = { tenant: world.tenant, userId: world.alice, user: world.user };
    service = new ProjectService();
    vi.spyOn(service as any, 'getDbForContext').mockResolvedValue(db);
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(() => { events.length = 0; });

  it('announces a new task and its assignee, and always generates the WBS code', async () => {
    const task = await service.createTask(world.phaseA, {
      task_name: 'Paint the roses', task_type_key: 'general', project_status_mapping_id: world.todo, assigned_to: world.bob, wbs_code: '9.9.9',
    }, context);
    expect(task.wbs_code).toMatch(/^1\.1\.\d+$/);
    expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[0]).toMatchObject({
      payload: { taskId: task.task_id, projectId: world.projectId, status: 'To Do', createdByUserId: world.alice },
      ctx: { tenantId: world.tenant, actor: { actorType: 'USER', actorUserId: world.alice } },
    });
  });

  it('gives every task of a long column its own position, in the order they were created', async () => {
    const phaseId = await seedPhase();
    const keys: string[] = [];
    // Past the 36th card the keys go from aZ to aa, which a locale collation sorts the other way round.
    for (let index = 0; index < 42; index += 1) {
      const task = await service.createTask(phaseId, {
        task_name: `Rose ${index}`, task_type_key: 'general', project_status_mapping_id: world.todo,
      }, context);
      keys.push((await stored(task.task_id)).order_key);
    }
    expect(new Set(keys).size).toBe(42);
    expect(keys).toEqual([...keys].sort());
  });

  it('announces a title-only change', async () => {
    const taskId = await seedProjectTask(db, world);
    await service.updateTask(taskId, { task_name: 'Paint them red' }, context);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events[0].payload).toMatchObject({
      phaseId: world.phaseA, userId: world.alice, changes: { task_name: { previous: 'Paint the roses', new: 'Paint them red' } },
    });
  });

  it('writes and announces nothing for a patch that changes nothing', async () => {
    const taskId = await seedProjectTask(db, world, { due_date: new Date('2026-12-31T00:00:00.000Z'), description: 'Red', description_rich_text: '[]' });
    const before = await stored(taskId);
    await service.updateTask(taskId, {
      task_name: 'Paint the roses', due_date: '2026-12-31T00:00:00.000Z', description: 'Red', description_rich_text: null,
    } as any, context);
    expect(await stored(taskId)).toEqual(before);
    expect(events).toEqual([]);
  });

  it('announces a completion and an unassignment in one update', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob });
    await service.updateTask(taskId, { project_status_mapping_id: world.done, assigned_to: null }, context);
    expect(types().sort()).toEqual([
      'PROJECT_TASK_COMPLETED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_UNASSIGNED', 'PROJECT_TASK_UPDATED',
    ]);
  });

  it('refuses a status of another project and a missing task', async () => {
    const other = await createProjectTaskEventWorld(db);
    const foreign = uuidv4();
    const otherProject = uuidv4();
    await db('projects').insert({
      ...(await db('projects').where({ tenant: world.tenant, project_id: world.projectId }).first()),
      project_id: otherProject, project_number: 'P-other', wbs_code: '2',
    });
    const mapping = await db('project_status_mappings').where({ tenant: world.tenant, project_status_mapping_id: world.todo }).first();
    await db('project_status_mappings').insert({ ...mapping, project_status_mapping_id: foreign, project_id: otherProject });
    const taskId = await seedProjectTask(db, world);
    await expect(service.updateTask(taskId, { project_status_mapping_id: foreign }, context)).rejects.toBeInstanceOf(ValidationError);
    const otherTenantTask = await seedProjectTask(db, other);
    await expect(service.updateTask(otherTenantTask, { task_name: 'Mine now' }, context)).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.deleteTask(otherTenantTask, context)).rejects.toBeInstanceOf(NotFoundError);
    expect(events).toEqual([]);
  });

  it('deletes a task with what is attached to it and sends the task as it was', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob });
    const successor = await seedProjectTask(db, world);
    await db('task_checklist_items').insert({ tenant: world.tenant, checklist_item_id: uuidv4(), task_id: taskId, item_name: 'Brush', completed: false, order_number: 1 });
    await db('project_task_dependencies').insert({
      tenant: world.tenant, dependency_id: uuidv4(), predecessor_task_id: taskId, successor_task_id: successor, dependency_type: 'blocks',
    });
    await seedTaskTag(db, world, taskId, 'red');
    await seedTaskTag(db, world, successor, 'white');
    await service.deleteTask(taskId, context);
    expect(await stored(taskId)).toBeUndefined();
    expect(await db('tag_mappings').where({ tenant: world.tenant }).pluck('tagged_id')).toEqual([successor]);
    expect(await db('task_checklist_items').where({ tenant: world.tenant, task_id: taskId })).toEqual([]);
    expect(types()).toEqual(['PROJECT_TASK_DELETED']);
    expect(events[0].payload).toMatchObject({
      taskId, projectId: world.projectId, userId: world.alice, task: { taskName: 'Paint the roses', assignedToName: 'Bob Hatter' },
    });
  });

  it('refuses to delete a task or a phase with logged time and announces nothing', async () => {
    const phaseId = await seedPhase();
    const taskId = await seedProjectTask(db, world, { phase_id: phaseId });
    const sibling = await seedProjectTask(db, world, { phase_id: phaseId });
    await seedTaskTimeEntry(db, world, taskId);
    await expect(service.deleteTask(taskId, context)).rejects.toBeInstanceOf(ConflictError);
    await expect(service.deletePhase(phaseId, context)).rejects.toMatchObject({
      statusCode: 409, message: 'Cannot delete phase: 1 time entry exists for tasks in this phase.',
    });
    expect(await stored(taskId)).toBeDefined();
    expect(await stored(sibling)).toBeDefined();
    expect(events).toEqual([]);
  });

  it('announces every task of a deleted phase', async () => {
    const phaseId = await seedPhase();
    const tasks = [await seedProjectTask(db, world, { phase_id: phaseId }), await seedProjectTask(db, world, { phase_id: phaseId })];
    await service.deletePhase(phaseId, context);
    expect(types()).toEqual(['PROJECT_TASK_DELETED', 'PROJECT_TASK_DELETED']);
    expect(events.map((event) => event.payload.taskId).sort()).toEqual([...tasks].sort());
    await expect(service.deletePhase(phaseId, context)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('announces every task of a deleted project before the project itself', async () => {
    const doomed = await createProjectTaskEventWorld(db);
    await grantPermissions(db, doomed.tenant, doomed.alice, [
      { resource: 'project', action: 'read' },
      { resource: 'project', action: 'delete' },
    ]);
    const tasks = [await seedProjectTask(db, doomed), await seedProjectTask(db, doomed, { phase_id: doomed.phaseB })];
    await seedTaskTag(db, doomed, tasks[0], 'red');
    await service.delete(doomed.projectId, { tenant: doomed.tenant, userId: doomed.alice, user: doomed.user } as any);
    expect(types()).toEqual(['PROJECT_TASK_DELETED', 'PROJECT_TASK_DELETED', 'PROJECT_DELETED']);
    expect(events.slice(0, 2).map((event) => event.payload.taskId).sort()).toEqual([...tasks].sort());
    expect(await db('tag_mappings').where({ tenant: doomed.tenant })).toEqual([]);
  });

  it('announces nothing when the write is rolled back after it was made', async () => {
    const associate = vi.spyOn(service as any, 'associateTaskDescriptionImages').mockRejectedValue(new ValidationError('no such image'));
    const taskId = await seedProjectTask(db, world, { description: 'Red' });
    await expect(service.updateTask(taskId, { description: 'White', assigned_to: world.bob }, context)).rejects.toThrow('no such image');
    await expect(service.createTask(world.phaseA, {
      task_name: 'Never', task_type_key: 'general', project_status_mapping_id: world.todo,
    }, context)).rejects.toThrow('no such image');
    associate.mockRestore();
    expect(await stored(taskId)).toMatchObject({ description: 'Red', assigned_to: null });
    expect(events).toEqual([]);
  });
});
