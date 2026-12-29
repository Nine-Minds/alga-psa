/** Checklist items keep their ids when a task is saved, and every checklist write is announced once, naming them. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedChecklist,
  seedProjectTask,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
  grantPermissions,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const session = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);
const recorder = vi.hoisted(() => () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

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
vi.mock('@alga-psa/event-bus/publishers', recorder);
vi.mock('server/src/lib/eventBus/publishers', recorder);

import { withTransaction } from '@alga-psa/db';
import { buildWorkflowPayload, EventSchemas } from '@alga-psa/event-schemas';
import { saveProjectTaskChecklist } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { NotFoundError } from '../../lib/api/middleware/apiMiddleware';
import { ProjectService } from '../../lib/api/services/ProjectService';
import {
  addChecklistItemToTask,
  addTaskToPhase,
  deleteChecklistItem,
  duplicateTaskToPhase,
  getTaskChecklistItems,
  updateChecklistItem,
  updateTaskWithChecklist,
} from '../../../../packages/projects/src/actions/projectTaskActions';
import { applyTemplate, createTemplateFromProject } from '../../../../packages/projects/src/actions/projectTemplateActions';

const CHECKLIST_UPDATED = 'PROJECT_TASK_CHECKLIST_UPDATED';

describe('project task checklists', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;
  let taskId: string;
  let ids: string[];

  const types = () => events.map((event) => event.eventType);
  const stored = (task = taskId) =>
    db('task_checklist_items').where({ tenant: world.tenant, task_id: task }).orderBy('order_number').select('*');
  /** What the task form holds: the stored rows, sent back whole. */
  const form = async () => (await getTaskChecklistItems(taskId)) as any[];
  /** What the task form adds for a new row. */
  const typed = (item_name: string, order_number: number) => ({
    checklist_item_id: `temp-${order_number}`, task_id: taskId, item_name, description: null, assigned_to: null, completed: false,
    due_date: null, created_at: new Date(), updated_at: new Date(), order_number,
  });
  const save = async (checklist_items: any[], fields: Record<string, unknown> = {}) => {
    const result: any = await updateTaskWithChecklist(taskId, { ...fields, checklist_items } as any);
    expect(result).toMatchObject({ task_id: taskId });
  };
  const changes = (sets: Record<string, string[]>) => ({ added: [], changed: [], completed: [], removed: [], ...sets });

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.knex = db;
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    session.user = world.user;
    taskId = await seedProjectTask(db, world);
    ids = await seedChecklist(db, world, taskId, [
      { item_name: 'Buy paint', due_date: new Date('2026-12-31T00:00:00.000Z') },
      { item_name: 'Buy brushes', description: 'Wide ones', assigned_to: world.bob },
      { item_name: 'Find a ladder', completed: true },
    ]);
    events.length = 0;
  });

  describe('saving the task form', () => {
    it('leaves every item alone when the checklist was not edited', async () => {
      const before = await stored();
      await save(await form(), { task_name: 'Paint them red' });
      expect(await stored()).toEqual(before);
      expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    });

    it('writes only the edited item', async () => {
      const before = await stored();
      const items = await form();
      items[1].item_name = 'Buy rollers';
      await save(items);
      const after = await stored();
      expect([after[0], after[2]]).toEqual([before[0], before[2]]);
      expect(after[1]).toMatchObject({ checklist_item_id: ids[1], item_name: 'Buy rollers', description: 'Wide ones', assigned_to: world.bob });
      expect(types()).toEqual([CHECKLIST_UPDATED]);
      expect(events[0]).toMatchObject({
        payload: { taskId, projectId: world.projectId, phaseId: world.phaseA, updatedByUserId: world.alice, checklist: changes({ changed: [ids[1]] }) },
        ctx: { tenantId: world.tenant, actor: { actorType: 'USER', actorUserId: world.alice } },
      });
    });

    it('calls an item completed when it is ticked, and only changed when it is unticked', async () => {
      const items = await form();
      items[0].completed = true;
      items[2].completed = false;
      await save(items);
      expect(events[0].payload.checklist).toEqual(changes({ changed: [ids[0], ids[2]], completed: [ids[0]] }));
      expect((await stored()).map((item) => item.completed)).toEqual([true, false, false]);
    });

    it('adds and removes items in the order the form shows, without touching the others', async () => {
      const before = await stored();
      const [first, , third] = await form();
      await save([first, typed('Mix the paint', 2), third, typed('Clean up', 4)]);
      const after = await stored();
      expect(after.map((item) => item.item_name)).toEqual(['Buy paint', 'Mix the paint', 'Find a ladder', 'Clean up']);
      expect([after[0], after[2]]).toEqual([before[0], before[2]]);
      expect(ids).not.toContain(after[1].checklist_item_id);
      expect(types()).toEqual([CHECKLIST_UPDATED]);
      expect(events[0].payload.checklist).toEqual(changes({ added: [after[1].checklist_item_id, after[3].checklist_item_id], removed: [ids[1]] }));
    });

    it('keeps the ids when items are only reordered', async () => {
      const [first, second, third] = await form();
      await save([third, second, first].map((item, index) => ({ ...item, order_number: index + 1 })));
      expect((await stored()).map((item) => item.checklist_item_id)).toEqual([ids[2], ids[1], ids[0]]);
      expect(events[0].payload.checklist).toEqual(changes({ changed: [ids[2], ids[0]] }));
    });

    it('removes everything when the checklist is emptied, and nothing when it is left out', async () => {
      await updateTaskWithChecklist(taskId, { task_name: 'Paint the roses' });
      expect(await stored()).toHaveLength(3);
      await save([]);
      expect(await stored()).toEqual([]);
      expect(types()).toEqual([CHECKLIST_UPDATED]);
      expect([...events[0].payload.checklist.removed].sort()).toEqual([...ids].sort());
    });

    it('treats an id that is not on this task as a new item and leaves its owner alone', async () => {
      const otherTask = await seedProjectTask(db, world);
      const [foreign] = await seedChecklist(db, world, otherTask, [{ item_name: 'Not yours' }]);
      const gone = uuidv4();
      const [first, second, third] = await form();
      await save([
        first, second, third,
        { ...typed('Taken over', 4), checklist_item_id: foreign },
        { ...typed('Deleted meanwhile', 5), checklist_item_id: gone },
        { ...first, item_name: 'Sent twice', order_number: 6 },
      ]);
      const after = await stored();
      expect(after.slice(0, 3).map((item) => item.checklist_item_id)).toEqual(ids);
      const added = after.slice(3);
      expect(added.map((item) => item.item_name)).toEqual(['Taken over', 'Deleted meanwhile', 'Sent twice']);
      expect(new Set([...ids, foreign, gone, ...added.map((item) => item.checklist_item_id)]).size).toBe(8);
      expect(await stored(otherTask)).toMatchObject([{ checklist_item_id: foreign, item_name: 'Not yours' }]);
      expect(events[0].payload.checklist).toEqual(changes({ added: added.map((item) => item.checklist_item_id) }));
    });

    it('announces nothing when the transaction rolls back', async () => {
      await expect(withTransaction(db, async (trx) => {
        await saveProjectTaskChecklist(trx, world.tenant, { userId: world.alice }, { taskId, items: [] });
        throw new Error('Off with their heads');
      })).rejects.toThrow('Off with their heads');
      expect(await stored()).toHaveLength(3);
      expect(events).toEqual([]);
    });
  });

  describe('a task that starts with a checklist', () => {
    const ordered = async (task: string) => (await stored(task)).map((item) => item.checklist_item_id);

    it('announces the items after the new task', async () => {
      const task: any = await addTaskToPhase(world.phaseA, {
        task_name: 'Plant tulips', description: null, assigned_to: null, estimated_hours: 0, start_date: null, due_date: null,
        project_status_mapping_id: world.todo, task_type_key: 'task',
      } as any, [typed('Dig', 1), typed('Water', 2)] as any);
      expect(types()).toEqual(['PROJECT_TASK_CREATED', CHECKLIST_UPDATED]);
      expect(events[1].payload).toMatchObject({ taskId: task.task_id, checklist: changes({ added: await ordered(task.task_id) }) });
      expect((await stored(task.task_id)).map((item) => item.item_name)).toEqual(['Dig', 'Water']);
    });

    it('gives a duplicate items of its own', async () => {
      const before = await stored();
      const copy: any = await duplicateTaskToPhase(taskId, world.phaseB, { duplicateChecklist: true });
      expect(types()).toEqual(['PROJECT_TASK_CREATED', CHECKLIST_UPDATED]);
      const copied = await stored(copy.task_id);
      expect(copied).toMatchObject(before.map(({ item_name, description, assigned_to, completed, due_date, order_number }) => (
        { item_name, description, assigned_to, completed, due_date, order_number }
      )));
      expect(new Set([...ids, ...copied.map((item) => item.checklist_item_id)]).size).toBe(6);
      expect([...events[1].payload.checklist.added].sort()).toEqual((await ordered(copy.task_id)).sort());
      expect(await stored()).toEqual(before);
    });

    it('announces one checklist per task a template creates', async () => {
      const second = await seedProjectTask(db, world, { task_name: 'Second' });
      await seedChecklist(db, world, second, [{ item_name: 'Only one' }]);
      await seedProjectTask(db, world, { task_name: 'No checklist' });
      const templateId = await createTemplateFromProject(world.projectId, { template_name: 'Garden' });
      events.length = 0;
      expect(typeof await applyTemplate(templateId as string, { project_name: 'Second garden', client_id: world.clientId } as any)).toBe('string');
      const checklists = events.filter((event) => event.eventType === CHECKLIST_UPDATED);
      expect(checklists.map((event) => event.payload.checklist.added.length).sort()).toEqual([1, 3]);
      for (const { payload } of checklists) {
        const about = events.filter((event) => event.payload.taskId === payload.taskId).map((event) => event.eventType);
        expect(about).toEqual(['PROJECT_TASK_CREATED', CHECKLIST_UPDATED]);
        expect([...payload.checklist.added].sort()).toEqual((await ordered(payload.taskId)).sort());
      }
    });
  });

  describe('REST', () => {
    let service: ProjectService;
    let context: any;

    beforeEach(async () => {
      // The service makes the record-level project decision itself, so its caller needs the grants a REST caller has.
      await grantPermissions(db, world.tenant, world.alice, [
        { resource: 'project', action: 'read' },
        { resource: 'project', action: 'update' },
      ]);
      context = { tenant: world.tenant, userId: world.alice, user: world.user };
      service = new ProjectService();
      vi.spyOn(service as any, 'getDbForContext').mockResolvedValue(db);
    });

    /** The one event of a write, as subscribers receive it, without what differs between any two events. */
    const announced = () => {
      expect(types()).toEqual([CHECKLIST_UPDATED]);
      const [{ payload, ctx }] = events;
      const { error, data } = EventSchemas[CHECKLIST_UPDATED].safeParse({
        id: uuidv4(), eventType: CHECKLIST_UPDATED, timestamp: new Date().toISOString(), payload: buildWorkflowPayload(payload, ctx),
      });
      expect(error).toBeUndefined();
      events.length = 0;
      const { occurredAt: _occurredAt, updatedAt: _updatedAt, ...rest } = data!.payload;
      return rest;
    };

    it('announces a new, an edited and a deleted item like the task form does', async () => {
      const created = await service.createChecklistItem(taskId, { item_name: 'Clean up', completed: false }, context);
      expect(created).toMatchObject({ task_id: taskId, item_name: 'Clean up', completed: false, due_date: null, order_number: 4 });
      const restCreate = announced();
      const updated = await service.updateChecklistItem(taskId, created.checklist_item_id, { completed: true }, context);
      expect(updated).toMatchObject({ checklist_item_id: created.checklist_item_id, completed: true });
      const restUpdate = announced();
      await service.deleteChecklistItem(taskId, created.checklist_item_id, context);
      const restDelete = announced();
      expect((await stored()).map((item) => item.checklist_item_id)).toEqual(ids);

      const items = await form();
      await save([...items, typed('Clean up', 4)]);
      const uiItem = (await stored())[3];
      const sameItem = (payload: unknown) => JSON.parse(JSON.stringify(payload).replaceAll(uiItem.checklist_item_id, created.checklist_item_id));
      expect(sameItem(announced())).toEqual(restCreate);
      await save([...items, { ...uiItem, completed: true }]);
      expect(sameItem(announced())).toEqual(restUpdate);
      await save(items);
      expect(sameItem(announced())).toEqual(restDelete);
      expect(restUpdate.checklist).toEqual(changes({ changed: [created.checklist_item_id], completed: [created.checklist_item_id] }));
    });

    it('writes and announces nothing for a patch that changes nothing', async () => {
      const before = await stored();
      expect(await service.updateChecklistItem(taskId, ids[0], { item_name: 'Buy paint', due_date: '2026-12-31T00:00:00.000Z' }, context)).toEqual(before[0]);
      expect(await stored()).toEqual(before);
      expect(events).toEqual([]);
    });

    it('refuses an item of another task and a missing task', async () => {
      const otherTask = await seedProjectTask(db, world);
      await expect(service.updateChecklistItem(otherTask, ids[0], { completed: true }, context)).rejects.toThrow(new NotFoundError('Checklist item not found'));
      await expect(service.deleteChecklistItem(otherTask, ids[0], context)).rejects.toThrow(new NotFoundError('Checklist item not found'));
      await expect(service.createChecklistItem(uuidv4(), { item_name: 'Nowhere', completed: false }, context)).rejects.toBeInstanceOf(NotFoundError);
      expect(await stored()).toHaveLength(3);
      expect(events).toEqual([]);
    });
  });

  it('announces the single-item actions too, and never moves an item to another task', async () => {
    const otherTask = await seedProjectTask(db, world);
    const added: any = await addChecklistItemToTask(taskId, typed('Clean up', 4) as any);
    const updated: any = await updateChecklistItem(added.checklist_item_id, { completed: true, task_id: otherTask });
    expect(updated).toMatchObject({ checklist_item_id: added.checklist_item_id, task_id: taskId, completed: true });
    expect(await deleteChecklistItem(added.checklist_item_id)).toBeUndefined();
    const item = [added.checklist_item_id];
    expect(events.map((event) => event.payload.checklist)).toEqual([
      changes({ added: item }), changes({ changed: item, completed: item }), changes({ removed: item }),
    ]);
  });
});
