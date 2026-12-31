/** Webhook bodies for deleted tasks, checklists and task comments, built from the events the real writes publish. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedChecklist,
  seedProjectTask,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const events = vi.hoisted(() => [] as RecordedTaskEvent[]);
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { withTransaction } from '@alga-psa/db';
import { buildWorkflowPayload, EventSchemas } from '@alga-psa/event-schemas';
import { resetCoManagedWorkspaceCache } from '@alga-psa/co-managed/coManagedWorkspace';
import { createProjectTask, deleteProjectTasks, saveProjectTaskChecklist, updateProjectTask } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { addExternalLinkAsActor, removeExternalLinkAsActor } from '@alga-psa/shared/services/externalLinks/externalLinkLifecycle';
import { buildProjectTaskWebhookPayload } from '@/lib/eventBus/subscribers/webhook/webhookProjectPayload';
import {
  createTaskCommentWithDb,
  deleteTaskCommentWithDb,
  updateTaskCommentWithDb,
} from '../../../../packages/projects/src/lib/taskComments/taskCommentService';

const note = (text: string) => JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

describe('project task webhook payloads from real writes', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;

  /** The body for the last event of this type, after the publisher filled it in and it passed the bus schema. */
  const deliver = (eventType: string) => {
    const event = events.filter((candidate) => candidate.eventType === eventType).at(-1)!;
    const payload = event.ctx ? buildWorkflowPayload(event.payload, event.ctx) : event.payload;
    const parsed = (EventSchemas as any)[eventType].parse({ id: world.tenant, timestamp: new Date().toISOString(), eventType, payload });
    return buildProjectTaskWebhookPayload(parsed, db);
  };

  beforeAll(async () => { db = await createTestDbConnection(); }, 600_000);
  afterAll(async () => { await db?.destroy(); }, 120_000);
  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    resetCoManagedWorkspaceCache();
    events.length = 0;
  });

  it('describes a deleted task', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob, estimated_hours: 90, project_status_mapping_id: world.done });
    await withTransaction(db, (trx) => deleteProjectTasks(trx, world.tenant, { userId: world.alice }, [taskId]));
    expect(await deliver('PROJECT_TASK_DELETED')).toMatchObject({
      task_id: taskId, project_id: world.projectId, task_name: 'Paint the roses', phase_id: world.phaseA, status_name: 'Done', is_closed: true,
      assigned_to: world.bob, assigned_to_name: 'Bob Hatter', client_id: world.clientId, estimated_hours: 90,
    });
  });

  it('describes a task as each change left it, however soon it follows the one before', async () => {
    const actor = { userId: world.alice };
    const task = await withTransaction(db, (trx) => createProjectTask(trx, world.tenant, actor, {
      phaseId: world.phaseA, data: { task_name: 'Old', project_status_mapping_id: world.todo },
    }));
    expect(await deliver('PROJECT_TASK_CREATED')).toMatchObject({ task_name: 'Old', status_name: 'To Do', assigned_to: null });
    await createTaskCommentWithDb(db, world.tenant, world.user as any, { taskId: task.task_id, note: note('Nearly there') });
    expect(await deliver('PROJECT_TASK_COMMENT_CREATED')).toMatchObject({ status_name: 'To Do' });

    await withTransaction(db, (trx) => updateProjectTask(trx, world.tenant, actor, {
      taskId: task.task_id, patch: { task_name: 'New', assigned_to: world.bob, project_status_mapping_id: world.done },
    }));
    for (const eventType of ['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']) {
      expect(await deliver(eventType), eventType).toMatchObject({
        task_name: 'New', status_name: 'Done', is_closed: true, assigned_to: world.bob, assigned_to_name: 'Bob Hatter',
      });
    }
  });

  it('describes the checklist as the save left it, naming what the save touched', async () => {
    const taskId = await seedProjectTask(db, world);
    const [kept, dropped] = await seedChecklist(db, world, taskId, [{ item_name: 'Buy paint' }, { item_name: 'Buy brushes' }]);
    await withTransaction(db, (trx) => saveProjectTaskChecklist(trx, world.tenant, { userId: world.alice }, {
      taskId,
      items: [{ item_name: 'Mix the paint', order_number: 1 }, { checklist_item_id: kept, item_name: 'Buy paint', completed: true, order_number: 2 }],
    }));
    const body = await deliver('PROJECT_TASK_CHECKLIST_UPDATED');
    const [added] = body!.checklist!.added;
    expect(body).toMatchObject({
      task_id: taskId, project_id: world.projectId, task_name: 'Paint the roses',
      checklist: { added: [added], changed: [kept], completed: [kept], removed: [dropped] },
    });
    expect(body!.checklist_items).toEqual([
      { checklist_item_id: added, item_name: 'Mix the paint', description: null, assigned_to: null, completed: false, due_date: null, order_number: 1 },
      { checklist_item_id: kept, item_name: 'Buy paint', description: null, assigned_to: null, completed: true, due_date: null, order_number: 2 },
    ]);
  });

  it('delivers a comment, its edit and its deletion', async () => {
    const taskId = await seedProjectTask(db, world);
    const actor = world.user as any;
    const commentId = await createTaskCommentWithDb(db, world.tenant, actor, { taskId, note: note('Red paint') });
    expect(await deliver('PROJECT_TASK_COMMENT_CREATED')).toMatchObject({
      task_id: taskId, comment_id: commentId,
      comment: { comment_id: commentId, parent_comment_id: null, author_user_id: world.alice, author_name: 'Alice Liddell', text: expect.stringContaining('Red paint') },
    });
    const threadId = (await db('project_task_comments').where({ tenant: world.tenant, task_comment_id: commentId }).first()).thread_id;

    await updateTaskCommentWithDb(db, world.tenant, actor, commentId, { note: note('White paint') });
    expect((await deliver('PROJECT_TASK_COMMENT_UPDATED'))?.comment?.text).toContain('White paint');

    await deleteTaskCommentWithDb(db, world.tenant, actor, commentId);
    expect((await deliver('PROJECT_TASK_COMMENT_DELETED'))?.comment).toEqual({ comment_id: commentId, thread_id: threadId, parent_comment_id: null });
  });

  it('holds back the private notes of a co-managed workspace, and their deletion', async () => {
    const taskId = await seedProjectTask(db, world);
    const actor = world.user as any;
    const commentId = await createTaskCommentWithDb(db, world.tenant, actor, { taskId, note: note('Between us') });
    await db('tenants').where({ tenant: world.tenant }).update({ product_code: 'co_managed' });
    expect(await deliver('PROJECT_TASK_COMMENT_CREATED')).toBeNull();
    await deleteTaskCommentWithDb(db, world.tenant, actor, commentId);
    expect(await deliver('PROJECT_TASK_COMMENT_DELETED')).toBeNull();
  });

  it('holds back a link on a private note of a co-managed workspace, but not one on the task', async () => {
    const taskId = await seedProjectTask(db, world);
    const commentId = await createTaskCommentWithDb(db, world.tenant, world.user as any, { taskId, note: note('Between us') });
    const system = { type: 'system' } as const;
    const onNote = await withTransaction(db, (trx) => addExternalLinkAsActor(trx, world.tenant,
      { entity_type: 'project_task_comment', task_id: taskId, comment_id: commentId },
      { system: 'jira', external_id: 'OPS-42-1', realm: 'acme.atlassian.net', relationship: 'mirror' }, system));
    expect(await deliver('PROJECT_TASK_EXTERNAL_LINK_ADDED')).toMatchObject({
      task_id: taskId, external_link: { entity_type: 'project_task_comment', entity_id: commentId, external_id: 'OPS-42-1' },
    });

    await db('tenants').where({ tenant: world.tenant }).update({ product_code: 'co_managed' });
    resetCoManagedWorkspaceCache();
    expect(await deliver('PROJECT_TASK_EXTERNAL_LINK_ADDED')).toBeNull();
    await withTransaction(db, (trx) => removeExternalLinkAsActor(trx, world.tenant, onNote.link_id, system));
    expect(await deliver('PROJECT_TASK_EXTERNAL_LINK_REMOVED')).toBeNull();

    await withTransaction(db, (trx) => addExternalLinkAsActor(trx, world.tenant,
      { entity_type: 'project_task', task_id: taskId },
      { system: 'jira', external_id: 'OPS-42', realm: 'acme.atlassian.net', relationship: 'mirror' }, system));
    expect(await deliver('PROJECT_TASK_EXTERNAL_LINK_ADDED')).toMatchObject({
      task_id: taskId, task_name: 'Paint the roses',
      external_link: { external_id: 'OPS-42', realm: 'acme.atlassian.net', url: 'https://acme.atlassian.net/browse/OPS-42' },
    });
  });

  it('publishes no comment event when the transaction rolls back', async () => {
    const taskId = await seedProjectTask(db, world);
    await expect(withTransaction(db, async (trx) => {
      await createTaskCommentWithDb(trx, world.tenant, world.user as any, { taskId, note: note('Never said') });
      throw new Error('Off with their heads');
    })).rejects.toThrow('Off with their heads');
    expect(events).toEqual([]);
  });
});
