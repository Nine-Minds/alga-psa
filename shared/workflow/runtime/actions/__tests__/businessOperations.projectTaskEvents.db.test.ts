/** Workflow task actions announce the same things as the web app, naming the workflow's acting user. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '@alga-psa/db';
import { createTestDbConnection } from './_dbTestUtils';
import {
  createProjectTaskEventWorld,
  seedChecklist,
  seedProjectTask,
  seedTaskTimeEntry,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
  grantPermissions,
} from '../../../../lib/projects/__tests__/projectTaskEventWorld';

const state = vi.hoisted(() => ({
  db: null as Knex | null, tenantId: '', actorUserId: '', failAudit: false,
  runId: '00000000-0000-4000-8000-0000000000cc',
  workflowId: '00000000-0000-4000-8000-0000000000aa',
  lineage: ['00000000-0000-4000-8000-0000000000bb'],
}));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);
/** Every event of a test; `events` is emptied between its steps. */
const announced = vi.hoisted(() => [] as RecordedTaskEvent[]);

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); announced.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); announced.push(event); }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: async () => [] }));
vi.mock('../businessOperations/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../businessOperations/shared')>()),
  withTenantTransaction: async (_ctx: unknown, fn: any) =>
    withTransaction(state.db!, (trx) => fn({ ...state, trx })),
  requirePermission: async () => {},
  // The audit row is every action's last write, so failing it rolls a finished change back.
  writeRunAudit: async () => { if (state.failAudit) throw new Error('audit failed'); },
}));

import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerProjectActions } from '../businessOperations/projects';
import { createWorkflowTimeEntry, updateWorkflowTimeEntry } from '../businessOperations/timeDomain';

describe('project task events from workflow actions', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;

  const types = () => events.map((event) => event.eventType);
  const stored = (taskId: string) => db('project_tasks').where({ tenant: world.tenant, task_id: taskId }).first();
  const run = (actionId: string, input: Record<string, unknown>): Promise<any> => {
    const action = getActionRegistryV2().get(actionId, 1)!;
    return action.handler(action.inputSchema.parse(input), {
      runId: state.runId, stepPath: 'steps.task', idempotencyKey: uuidv4(), attempt: 1, nowIso: () => new Date().toISOString(), env: {}, tenantId: world.tenant,
    } as any) as Promise<any>;
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    state.db = db;
    if (!getActionRegistryV2().get('projects.create_task', 1)) registerProjectActions();
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    state.tenantId = world.tenant;
    state.actorUserId = world.alice;
    state.failAudit = false;
    events.length = 0;
    announced.length = 0;
  });

  // The worker refuses to start a workflow named in an event's lineage; an event without it can restart its own workflow forever.
  afterEach(() => {
    for (const event of announced) {
      expect(event.payload, event.eventType).toMatchObject({
        workflowRunId: state.runId, workflowLineage: [...state.lineage, state.workflowId],
      });
    }
  });

  it('create_task announces the task and its assignee, last in its column with the next free WBS code', async () => {
    const first = await seedProjectTask(db, world, { wbs_code: '1.1.7' });
    const result = await run('projects.create_task', {
      project_id: world.projectId, phase_id: world.phaseA, title: 'Paint the roses', assignee: { type: 'user', id: world.bob },
    });
    expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[0]).toMatchObject({
      payload: { taskId: result.task_id, projectId: world.projectId, status: 'To Do', createdByUserId: world.alice },
      ctx: { tenantId: world.tenant, actor: { actorType: 'USER', actorUserId: world.alice } },
    });
    const task = await stored(result.task_id);
    expect(task).toMatchObject({ wbs_code: '1.1.8', status_id: result.status_id });
    expect(task.order_key > (await stored(first)).order_key).toBe(true);
  });

  it('update_task announces what changed, and nothing for a patch that changes nothing', async () => {
    const taskId = await seedProjectTask(db, world, { description: 'Red' });
    const result = await run('projects.update_task', { task_id: taskId, patch: { task_name: 'Paint them red' } });
    expect(result.changed_fields).toEqual(['task_name']);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    expect(events[0].payload.changes).toEqual({ task_name: { previous: 'Paint the roses', new: 'Paint them red' } });
    events.length = 0;
    expect(await run('projects.update_task', { task_id: taskId, patch: { task_name: 'Paint them red' } })).toMatchObject({ no_op: true });
    expect(events).toEqual([]);
  });

  it('move_task announces the phase and the status change', async () => {
    const taskId = await seedProjectTask(db, world);
    const result = await run('projects.move_task', {
      task_id: taskId, target_phase_id: world.phaseB, target_project_status_mapping_id: world.done,
    });
    expect(result).toMatchObject({ current_phase_id: world.phaseB, current_project_status_mapping_id: world.done, wbs_code: '1.2.1' });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
  });

  it('move_task inside one column only reorders, and stays quiet', async () => {
    const first = await seedProjectTask(db, world);
    const second = await seedProjectTask(db, world);
    const result = await run('projects.move_task', { task_id: first, target_phase_id: world.phaseA, after_task_id: second });
    expect(result.order_key > (await stored(second)).order_key).toBe(true);
    // Without a neighbour the task goes last.
    const last = await run('projects.move_task', { task_id: second, target_phase_id: world.phaseA });
    expect(last.order_key > result.order_key).toBe(true);
    expect(events).toEqual([]);
  });

  it('assign_task announces the new assignee once', async () => {
    const taskId = await seedProjectTask(db, world);
    await run('projects.assign_task', { task_id: taskId, primary_user_id: world.bob });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[1].payload).toMatchObject({ assignedToId: world.bob, assignedByUserId: world.alice });
    events.length = 0;
    await run('projects.assign_task', { task_id: taskId, primary_user_id: world.bob });
    expect(events).toEqual([]);
  });

  it('duplicate_task announces the copy as a new task', async () => {
    const taskId = await seedProjectTask(db, world, { assigned_to: world.bob });
    const result = await run('projects.duplicate_task', { source_task_id: taskId, target_phase_id: world.phaseB, copy_primary_assignee: true });
    expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[0].payload).toMatchObject({ taskId: result.task_id, title: 'Paint the roses (Copy)' });
    expect(await stored(result.task_id)).toMatchObject({ wbs_code: '1.2.1', order_key: 'a0' });
  });

  it('duplicate_task announces the copied checklist once, as items of the copy', async () => {
    const taskId = await seedProjectTask(db, world);
    const sourceIds = await seedChecklist(db, world, taskId, [{ item_name: 'Buy paint', completed: true }, { item_name: 'Buy brushes' }]);
    const result = await run('projects.duplicate_task', { source_task_id: taskId, target_phase_id: world.phaseB, copy_checklist: true });
    expect(result.copied_checklist_count).toBe(2);
    expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_CHECKLIST_UPDATED']);
    const copies = await db('task_checklist_items').where({ tenant: world.tenant, task_id: result.task_id }).orderBy('order_number');
    expect(copies).toMatchObject([{ item_name: 'Buy paint', completed: true }, { item_name: 'Buy brushes', completed: false }]);
    const { added, ...rest } = events[1].payload.checklist;
    expect([...added].sort()).toEqual(copies.map((item) => item.checklist_item_id).sort());
    expect(rest).toEqual({ changed: [], completed: [], removed: [] });
    expect(added).not.toEqual(expect.arrayContaining([sourceIds[0]]));
  });

  it('delete_task, delete_phase and delete announce every task they remove', async () => {
    const [one, two, three] = [
      await seedProjectTask(db, world),
      await seedProjectTask(db, world),
      await seedProjectTask(db, world, { phase_id: world.phaseB }),
    ];
    await run('projects.delete_task', { task_id: one });
    await run('projects.delete_phase', { phase_id: world.phaseA });
    expect((await run('projects.delete', { project_id: world.projectId })).deleted).toBe(true);
    expect(types()).toEqual(['PROJECT_TASK_DELETED', 'PROJECT_TASK_DELETED', 'PROJECT_TASK_DELETED']);
    expect(events.map((event) => event.payload.taskId)).toEqual([one, two, three]);
    expect(events[0].payload).toMatchObject({ userId: world.alice, task: { taskName: 'Paint the roses', statusName: 'To Do' } });
  });

  it('refuses deletes while time is logged, removes nothing and announces nothing', async () => {
    const taskId = await seedProjectTask(db, world);
    await seedTaskTimeEntry(db, world, taskId);
    await expect(run('projects.delete_task', { task_id: taskId })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', details: { task_id: taskId, time_entry_count: 1 },
    });
    await expect(run('projects.delete_phase', { phase_id: world.phaseA })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Cannot delete phase: 1 associated task time entries exist.',
    });
    expect(await run('projects.delete', { project_id: world.projectId })).toMatchObject({ deleted: false, can_delete: false });
    expect(await stored(taskId)).toBeDefined();
    expect(events).toEqual([]);
  });

  it('announces a task taken over by a workflow time entry, new or moved', async () => {
    const serviceId = uuidv4();
    const serviceTypeId = uuidv4();
    await db('time_periods').insert({ tenant: world.tenant, period_id: uuidv4(), start_date: '2026-12-01', end_date: '2027-01-01' });
    await db('service_types').insert({ tenant: world.tenant, id: serviceTypeId, name: `Gardening ${serviceTypeId.slice(0, 6)}`, order_number: 1 });
    await db('service_catalog').insert({
      tenant: world.tenant, service_id: serviceId, service_name: 'Gardening', billing_method: 'hourly', custom_service_type_id: serviceTypeId,
      default_rate: 0, unit_of_measure: 'hour',
    });
    const workflow = { workflowRunId: state.runId, workflowLineage: [...state.lineage, state.workflowId] };
    const logBobsTime = (taskId: string, actorUserId: string) => withTransaction(db, (trx) => createWorkflowTimeEntry({
      trx, tenantId: world.tenant, actorUserId,
      workflow,
      input: {
        user_id: world.bob, start: '2026-12-01T09:00:00.000Z', duration_minutes: 30, service_id: serviceId, billable: true,
        link: { type: 'project_task', id: taskId },
      } as any,
    }));
    // Only an approver who may see everybody's time can log it for somebody else.
    await grantPermissions(db, world.tenant, world.alice, [{ resource: 'time_sheet', action: 'approve' }, { resource: 'time_sheet', action: 'read_all' }]);
    const byAlice = await seedProjectTask(db, world);
    const entry = await logBobsTime(byAlice, world.alice);
    expect((await stored(byAlice)).assigned_to).toBe(world.bob);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    events.length = 0;
    // His own time: the change is announced, but nobody assigned him.
    const byBob = await seedProjectTask(db, world);
    await logBobsTime(byBob, world.bob);
    expect((await stored(byBob)).assigned_to).toBe(world.bob);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED']);
    events.length = 0;
    // Moving a logged entry to another task takes that task over too.
    const relinked = await seedProjectTask(db, world);
    await withTransaction(db, (trx) => updateWorkflowTimeEntry({
      trx, tenantId: world.tenant, actorUserId: world.alice, workflow,
      input: { entry_id: entry.entry_id, link: { type: 'project_task', id: relinked } } as any,
    }));
    expect((await stored(relinked)).assigned_to).toBe(world.bob);
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
  });

  it('announces nothing when the action fails after its write', async () => {
    const taskId = await seedProjectTask(db, world);
    state.failAudit = true;
    await expect(run('projects.assign_task', { task_id: taskId, primary_user_id: world.bob })).rejects.toBeDefined();
    await expect(run('projects.delete_task', { task_id: taskId })).rejects.toBeDefined();
    expect(await stored(taskId)).toMatchObject({ assigned_to: null });
    expect(events).toEqual([]);
  });
});
