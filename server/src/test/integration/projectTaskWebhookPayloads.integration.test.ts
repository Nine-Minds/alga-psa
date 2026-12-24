/** Webhook bodies for deleted tasks and task comments, built from the events the real writes publish. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../helpers/projectTaskEventWorld';

const events = vi.hoisted(() => [] as RecordedTaskEvent[]);
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { withTransaction } from '@alga-psa/db';
import { EventSchemas } from '@alga-psa/event-schemas';
import { resetCoManagedWorkspaceCache } from '@alga-psa/co-managed/coManagedWorkspace';
import { deleteProjectTasks } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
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

  /** The body for the last event of this type, after the event passed the bus schema. */
  const deliver = (eventType: string) => {
    const { payload } = events.filter((event) => event.eventType === eventType).at(-1)!;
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

  it('publishes no comment event when the transaction rolls back', async () => {
    const taskId = await seedProjectTask(db, world);
    await expect(withTransaction(db, async (trx) => {
      await createTaskCommentWithDb(trx, world.tenant, world.user as any, { taskId, note: note('Never said') });
      throw new Error('Off with their heads');
    })).rejects.toThrow('Off with their heads');
    expect(events).toEqual([]);
  });
});
