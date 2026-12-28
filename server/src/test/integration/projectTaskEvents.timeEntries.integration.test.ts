/**
 * Logging time on a task nobody has makes the person who logged it the assignee. Every real entry point that can do
 * it must announce the change, which needs a transaction that sends the queued events after its commit.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';
import { grantPermissions } from './stopwatch/stopwatchTestSeed';

const session = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: session.knex, tenant: session.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  hasPermission: vi.fn(async () => true),
  withAuth: (action: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(session.tenant, () => action(session.user, { tenant: session.tenant }, ...args));
  },
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
const recorder = vi.hoisted(() => () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));
vi.mock('@alga-psa/event-bus/publishers', recorder);
vi.mock('server/src/lib/eventBus/publishers', recorder);

import { logStopwatchSession, saveTimeEntry } from '../../../../packages/scheduling/src/actions/timeEntryCrudActions';
import { pauseSession, startSession } from '../../../../packages/scheduling/src/lib/stopwatch/stopwatchCore';
import { StopwatchApiService } from '../../lib/api/services/StopwatchApiService';
import { TimeEntryService } from '../../lib/api/services/TimeEntryService';

const START = '2026-12-01T09:00:00.000Z';
const END = '2026-12-01T10:00:00.000Z';

describe('project task events from logging time', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;
  let serviceId: string;
  let sheets: Record<string, string>;
  let context: any;

  const taskEvents = () => events.filter((event) => event.eventType.startsWith('PROJECT_TASK_'));
  const assignee = async (taskId: string) =>
    (await db('project_tasks').where({ tenant: world.tenant, task_id: taskId }).first()).assigned_to;
  const entry = (taskId: string, owner: string, extra: Record<string, unknown> = {}): any => ({
    entry_id: '', work_item_id: taskId, work_item_type: 'project_task', start_time: START, end_time: END, created_at: START, updated_at: START,
    billable_duration: 60, notes: '', user_id: owner, time_sheet_id: sheets[owner], approval_status: 'DRAFT', service_id: serviceId, ...extra,
  });
  const pausedSession = (taskId: string) => db.transaction(async (trx) => {
    const started = await startSession(trx, world.tenant, world.alice, { workItemType: 'project_task', workItemId: taskId, serviceId }, { now: new Date(START) });
    await pauseSession(trx, world.tenant, world.alice, started.session_id, { now: new Date(END) });
    return started.session_id;
  });
  const expectTakenOver = async (taskId: string) => {
    expect(await assignee(taskId)).toBe(world.alice);
    expect(taskEvents().map((event) => event.eventType)).toEqual(['PROJECT_TASK_UPDATED']);
    expect(taskEvents()[0]).toMatchObject({
      payload: { taskId, projectId: world.projectId, userId: world.alice, changes: { assigned_to: { previous: null, new: world.alice } } },
      ctx: { tenantId: world.tenant, actor: { actorType: 'USER', actorUserId: world.alice } },
    });
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.knex = db;
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    session.user = world.user;
    context = { tenant: world.tenant, userId: world.alice, user: world.user };
    // Only somebody who may edit the project becomes the assignee.
    await grantPermissions(db, world.tenant, world.alice, [{ resource: 'project', action: 'update' }, { resource: 'project', action: 'read' }]);
    serviceId = uuidv4();
    const serviceTypeId = uuidv4();
    const periodId = uuidv4();
    await db('service_types').insert({ tenant: world.tenant, id: serviceTypeId, name: `Gardening ${serviceTypeId.slice(0, 6)}`, order_number: 1 });
    await db('service_catalog').insert({
      tenant: world.tenant, service_id: serviceId, service_name: 'Gardening', billing_method: 'hourly', custom_service_type_id: serviceTypeId,
      default_rate: 0, unit_of_measure: 'hour',
    });
    await db('time_periods').insert({ tenant: world.tenant, period_id: periodId, start_date: '2026-12-01', end_date: '2027-01-01' });
    sheets = {};
    for (const userId of [world.alice, world.bob]) {
      sheets[userId] = uuidv4();
      await db('time_sheets').insert({ tenant: world.tenant, id: sheets[userId], period_id: periodId, user_id: userId, approval_status: 'DRAFT' });
    }
    events.length = 0;
  });

  it('saveTimeEntry announces the change without an assignment notice for your own time', async () => {
    const taskId = await seedProjectTask(db, world);
    expect(await saveTimeEntry(entry(taskId, world.alice))).toHaveProperty('entry_id');
    await expectTakenOver(taskId);
  });

  it('saveTimeEntry also announces an assignment when the time was logged for someone else', async () => {
    const taskId = await seedProjectTask(db, world);
    expect(await saveTimeEntry(entry(taskId, world.bob))).toHaveProperty('entry_id');
    expect(await assignee(taskId)).toBe(world.bob);
    expect(taskEvents().map((event) => event.eventType)).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_ASSIGNED']);
    expect(taskEvents()[1].payload).toMatchObject({ assignedToId: world.bob, assignedByUserId: world.alice });
  });

  it('logStopwatchSession, and saveTimeEntry closing a session, announce the change', async () => {
    const first = await seedProjectTask(db, world);
    expect(await logStopwatchSession(await pausedSession(first), [entry(first, world.alice)])).toHaveLength(1);
    await expectTakenOver(first);
    events.length = 0;
    const second = await seedProjectTask(db, world);
    const later = { start_time: '2026-12-02T09:00:00.000Z', end_time: '2026-12-02T10:00:00.000Z' };
    expect(await saveTimeEntry(entry(second, world.alice, { ...later, stopwatch_session_id: await pausedSession(second) }))).toHaveProperty('entry_id');
    await expectTakenOver(second);
  });

  it('the REST time entry service announces the change on create and on stop-tracking', async () => {
    const service = new TimeEntryService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: world.tenant });
    const created = await seedProjectTask(db, world);
    await service.create({ work_item_type: 'project_task', work_item_id: created, service_id: serviceId, start_time: START, end_time: END } as any, context);
    await expectTakenOver(created);
    events.length = 0;
    const tracked = await seedProjectTask(db, world);
    await service.stopTimeTracking(await pausedSession(tracked), {} as any, context);
    await expectTakenOver(tracked);
  });

  it('the REST stopwatch service announces the change', async () => {
    const service = new StopwatchApiService();
    vi.spyOn(service as any, 'getDbForContext').mockResolvedValue(db);
    const taskId = await seedProjectTask(db, world);
    await service.log(await pausedSession(taskId), {} as any, context);
    await expectTakenOver(taskId);
  });

  it('leaves a task that has an assignee alone, and announces nothing when the entry is refused', async () => {
    const taken = await seedProjectTask(db, world, { assigned_to: world.bob });
    await saveTimeEntry(entry(taken, world.alice));
    expect(await assignee(taken)).toBe(world.bob);
    const free = await seedProjectTask(db, world);
    await db('time_sheets').where({ tenant: world.tenant, id: sheets[world.alice] }).update({ approval_status: 'APPROVED' });
    expect(await saveTimeEntry(entry(free, world.alice))).not.toHaveProperty('entry_id');
    expect(await assignee(free)).toBeNull();
    expect(taskEvents()).toEqual([]);
  });
});
