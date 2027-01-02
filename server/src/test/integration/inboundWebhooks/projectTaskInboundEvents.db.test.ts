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

  describe('external links', () => {
    const links = () => db('external_entity_links').where({ tenant: world.tenant });
    const mapped = { task_name: 'Mirror', external_id: 'OPS-42', external_system: 'jira', external_realm: 'acme.atlassian.net', external_status: 'To Do' };

    it('leaves a webhook that names no outside system as it was', async () => {
      expect(await run('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', external_id: 'EXT-1' })).toMatchObject({ success: true });
      expect(await links()).toEqual([]);
      expect(types()).toEqual(['PROJECT_TASK_CREATED']);
    });

    it('links the task to the outside record next to the mapping, and keeps its status', async () => {
      const created = await run('createProjectTask', { project_id: world.projectId, ...mapped });
      const [link] = await links();
      expect(link).toMatchObject({
        entity_type: 'project_task', task_id: created.entityId, project_id: world.projectId, system: 'jira', external_id: 'OPS-42',
        realm: 'acme.atlassian.net', relationship: 'origin', external_status: 'To Do', created_by: null,
      });
      expect(link.last_synced_at).toBeInstanceOf(Date);
      expect(await db('tenant_external_entity_mappings').where({ tenant: world.tenant, alga_entity_id: created.entityId })).toHaveLength(1);
      expect(types()).toEqual(['PROJECT_TASK_CREATED', 'PROJECT_TASK_EXTERNAL_LINK_ADDED']);
      expect(events[1]).toMatchObject({
        payload: { taskId: created.entityId, externalId: 'OPS-42', url: 'https://acme.atlassian.net/browse/OPS-42' }, ctx: { actor: { actorType: 'SYSTEM' } },
      });

      events.length = 0;
      await run('updateProjectTaskStatusByExternalId', { external_id: 'OPS-42', project_status_mapping_id: world.done, external_status: 'Done' });
      const [updated] = await links();
      expect(updated).toMatchObject({ link_id: link.link_id, external_status: 'Done' });
      expect(updated.last_synced_at.getTime()).toBeGreaterThanOrEqual(link.last_synced_at.getTime());
      expect(types()).toContain('PROJECT_TASK_EXTERNAL_LINK_UPDATED');
    });

    it('moves the task and keeps its status when the system has lost its address pattern since', async () => {
      const system = { tenant: world.tenant, key: 'custom:acme' };
      await db('tenant_external_systems').insert({ ...system, label: 'Acme', url_template: 'https://acme.example/i/{external_id}' });
      const created = await run('createProjectTask', { project_id: world.projectId, ...mapped, external_system: 'custom:acme', external_realm: undefined });
      await db('tenant_external_systems').where(system).update({ url_template: null });
      events.length = 0;
      expect(await run('updateProjectTaskStatusByExternalId', { external_id: 'OPS-42', project_status_mapping_id: world.done, external_status: 'Done' }))
        .toMatchObject({ success: true, entityId: created.entityId });
      expect(await db('project_tasks').where({ tenant: world.tenant }).first()).toMatchObject({ project_status_mapping_id: world.done });
      expect((await links())[0]).toMatchObject({ external_status: 'Done' });
      expect(types()).toContain('PROJECT_TASK_EXTERNAL_LINK_UPDATED');
    });

    it('moves the task even when its link cannot be stamped', async () => {
      await run('createProjectTask', { project_id: world.projectId, ...mapped });
      events.length = 0;
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // Postgres stores no NUL in text, so the write to the link fails.
      expect(await run('updateProjectTaskStatusByExternalId', { external_id: 'OPS-42', project_status_mapping_id: world.done, external_status: 'Do\u0000ne' }))
        .toMatchObject({ success: true });
      expect(logged).toHaveBeenCalledOnce();
      logged.mockRestore();
      expect(await db('project_tasks').where({ tenant: world.tenant }).first()).toMatchObject({ project_status_mapping_id: world.done });
      expect((await links())[0]).toMatchObject({ external_status: 'To Do' });
      expect(types()).toEqual(['PROJECT_TASK_UPDATED', 'PROJECT_TASK_STATUS_CHANGED', 'PROJECT_TASK_COMPLETED']);
    });

    it('notes the sync and announces nothing when the outside status is the same', async () => {
      await run('createProjectTask', { project_id: world.projectId, ...mapped });
      await links().update({ last_synced_at: '2026-01-01T00:00:00.000Z' });
      events.length = 0;
      const again = { external_id: 'OPS-42', project_status_mapping_id: world.todo };
      expect(await run('updateProjectTaskStatusByExternalId', { ...again, external_status: 'To Do' })).toMatchObject({ success: true });
      expect((await links())[0].last_synced_at.getTime()).toBeGreaterThan(Date.parse('2026-01-01T00:00:00.000Z'));
      expect(events).toEqual([]);
      await run('updateProjectTaskStatusByExternalId', { ...again, external_status: 'Blocked' });
      expect(types()).toEqual(['PROJECT_TASK_EXTERNAL_LINK_UPDATED']);
    });

    it('answers a repeated create with the task it made the first time', async () => {
      const first = await run('createProjectTask', { project_id: world.projectId, ...mapped });
      events.length = 0;
      expect(await run('createProjectTask', { project_id: world.projectId, ...mapped })).toEqual({
        ...first, message: expect.stringContaining('already exists'),
      });
      expect(await db('project_tasks').where({ tenant: world.tenant })).toHaveLength(1);
      expect(await links()).toHaveLength(1);
      expect(events).toEqual([]);

      // The same key on another site is another record, so it is not answered with this task.
      await expect(run('createProjectTask', { project_id: world.projectId, ...mapped, external_realm: 'globex.atlassian.net' })).rejects.toThrow('already mapped');
      expect(await db('project_tasks').where({ tenant: world.tenant })).toHaveLength(1);
    });

    it('moves a task without a link and ignores the outside status', async () => {
      await run('createProjectTask', { project_id: world.projectId, task_name: 'Mirror', external_id: 'EXT-2' });
      expect(await run('updateProjectTaskStatusByExternalId', { external_id: 'EXT-2', project_status_mapping_id: world.done, external_status: 'Done' }))
        .toMatchObject({ success: true });
      expect(await links()).toEqual([]);
    });

    it.each([
      ['an unknown system', { external_system: 'custom:nowhere' }, 'system_not_found'],
      ['a record without an address', { external_realm: undefined }, 'url_required'],
    ])('refuses %s and creates no task', async (_name, change, code) => {
      expect(await run('createProjectTask', { project_id: world.projectId, ...mapped, ...change })).toMatchObject({
        success: false, externalId: 'OPS-42', metadata: { code: 'VALIDATION_ERROR', link_error: code },
      });
      expect(await db('project_tasks').where({ tenant: world.tenant })).toEqual([]);
      expect(events).toEqual([]);
    });

    it('refuses a second task for a record somebody has linked by hand', async () => {
      const linked = await seedProjectTask(db, world);
      await db('external_entity_links').insert({
        tenant: world.tenant, link_id: uuidv4(), entity_type: 'project_task', entity_id: linked, project_id: world.projectId, task_id: linked,
        system: 'jira', external_id: 'OPS-42', realm: 'acme.atlassian.net', relationship: 'mirror',
      });
      expect(await run('createProjectTask', { project_id: world.projectId, ...mapped })).toMatchObject({
        success: false, metadata: { code: 'VALIDATION_ERROR', link_error: 'duplicate_external_link' },
      });
      expect(await db('project_tasks').where({ tenant: world.tenant })).toHaveLength(1);
    });
  });
});
