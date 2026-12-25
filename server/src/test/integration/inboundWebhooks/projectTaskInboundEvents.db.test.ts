/** A webhook that creates or moves a task announces it like any other write, with no user as the actor. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  type ProjectTaskEventWorld,
  type RecordedTaskEvent,
} from '../../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const session = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
const events = vi.hoisted(() => [] as RecordedTaskEvent[]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: session.knex, tenant: session.tenant })),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { events.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { events.push(event); }),
}));

import { EventSchemas } from '@alga-psa/event-schemas';
import { projectInboundActions } from '../../../../../packages/projects/src/actions/inboundActions';

describe('project task events from inbound webhooks', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;

  const types = () => events.map((event) => event.eventType);
  const run = (name: string, values: Record<string, unknown>): Promise<any> =>
    (projectInboundActions.find((action) => action.name === name) as any).handle({ tenant: world.tenant, webhookSlug: 'looking-glass', deliveryId: uuidv4() }, values);

  beforeAll(async () => {
    db = await createTestDbConnection();
    session.knex = db;
  }, 600_000);

  afterAll(async () => { await db?.destroy(); }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    session.tenant = world.tenant;
    events.length = 0;
  });

  it('announces a created task and its assignee without a user', async () => {
    const result = await run('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', assigned_to: world.bob, external_id: 'EXT-1' });
    expect(result).toMatchObject({ success: true });
    expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_ASSIGNED']);
    expect(events[0].payload).toMatchObject({ taskId: result.entityId, title: 'Mirror' });
    expect(events[0].payload.createdByUserId).toBeUndefined();
    expect(events[0].ctx.actor).toBeUndefined();
    // The bus accepts both without a user.
    for (const { eventType, payload } of events) {
      (EventSchemas as any)[eventType].parse({ id: uuidv4(), timestamp: new Date().toISOString(), eventType, payload: { ...payload, tenantId: world.tenant, occurredAt: new Date().toISOString() } });
    }
  });

  it('announces a status change found by external id', async () => {
    await run('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', external_id: 'EXT-2' });
    events.length = 0;
    await run('updateProjectTaskStatusByExternalId', { external_id: 'EXT-2', project_status_mapping_id: world.done });
    expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
  });

  it('leaves the card where it is when the same status is sent again', async () => {
    const created = await run('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', external_id: 'EXT-4' });
    await run('createProjectTask', { project_id: world.projectId, task_name: 'Another mirror', external_id: 'EXT-5' });
    const stored = () => db('project_tasks').where({ tenant: world.tenant, task_id: created.entityId }).first();
    const before = await stored();
    events.length = 0;
    expect(await run('updateProjectTaskStatusByExternalId', { external_id: 'EXT-4', project_status_mapping_id: before.project_status_mapping_id })).toMatchObject({ success: true });
    expect(await stored()).toEqual(before);
    expect(events).toEqual([]);
  });

  it('refuses the status of another phase and announces nothing', async () => {
    const created = await run('createProjectTask', { project_id: world.projectId, phase_id: world.phaseA, task_name: 'Mirror', external_id: 'EXT-3' });
    const mapping = await db('project_status_mappings').where({ tenant: world.tenant, project_status_mapping_id: world.done }).first();
    const foreign = uuidv4();
    await db('project_status_mappings').insert({ tenant: world.tenant, project_status_mapping_id: foreign, project_id: world.projectId, phase_id: world.phaseB, status_id: mapping.status_id, is_standard: false, display_order: 9, is_visible: true });
    events.length = 0;
    expect(await run('updateProjectTaskStatusByExternalId', { external_id: 'EXT-3', project_status_mapping_id: foreign })).toMatchObject({ success: false });
    expect(events).toEqual([]);
    expect((await db('project_tasks').where({ tenant: world.tenant, task_id: created.entityId }).first()).project_status_mapping_id).toBe(world.todo);
  });

  it('announces nothing when storing the external id fails and the task rolls back', async () => {
    await expect(run('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', external_id: 'x'.repeat(100_000) })).rejects.toThrow();
    expect(events).toEqual([]);
    expect(await db('project_tasks').where({ tenant: world.tenant })).toEqual([]);
  });
});
