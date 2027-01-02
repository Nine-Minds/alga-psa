/** From a project event to the queued webhook job, with the queries behind the full payload run against Postgres. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createProjectTaskEventWorld,
  seedProjectTask,
  type ProjectTaskEventWorld,
} from '../../../../shared/lib/projects/__tests__/projectTaskEventWorld';

const state = vi.hoisted(() => ({ knex: null as Knex | null, bus: null as any, enqueue: vi.fn() }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  getConnection: vi.fn(async () => state.knex),
}));
vi.mock('@/lib/eventBus', () => ({ getEventBus: () => state.bus }));
vi.mock('../../../../packages/event-bus/src/index', () => ({ getEventBus: () => state.bus }));
vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: state.enqueue }) },
}));

import { withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildProjectUpdatedPayload } from '@alga-psa/workflow-streams';
import { addExternalLinkAsActor, removeExternalLinkAsActor, updateExternalLinkAsActor } from '@alga-psa/shared/services/externalLinks/externalLinkLifecycle';
import { registerProjectWebhookSubscriber, unregisterProjectWebhookSubscriber } from '@/lib/eventBus/subscribers/projectWebhookSubscriber';
import { createExternalLinkBus } from '@/lib/eventBus/subscribers/__tests__/externalLinkBus';

const EVENTS = ['project.updated', 'project.external_link.added', 'project.external_link.updated', 'project.external_link.removed'];

describe('project webhooks with the full payload', () => {
  let db: Knex;
  let world: ProjectTaskEventWorld;
  let webhookId: string;
  let sections: Record<string, unknown>;

  /** The one job the last write queued. */
  const delivered = () => {
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    const [job] = state.enqueue.mock.calls[0];
    state.enqueue.mockClear();
    return job;
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    state.knex = db;
  }, 600_000);
  afterAll(async () => {
    await unregisterProjectWebhookSubscriber();
    await db?.destroy();
  }, 120_000);

  beforeEach(async () => {
    world = await createProjectTaskEventWorld(db);
    await db('project_phases').where({ tenant: world.tenant, phase_id: world.phaseA })
      .update({ status: 'In Progress', start_date: '2026-12-01T00:00:00.000Z' });
    await db('project_phases').where({ tenant: world.tenant, phase_id: world.phaseB }).update({ status: 'not_started' });

    // One task per way a status gets its name: from the tenant's status, a standard status or the mapping itself.
    const standard = await db('standard_statuses').where({ item_type: 'project_task', is_closed: false })
      .whereNotIn('name', ['To Do', 'In Progress', 'Done']).first();
    const mapping = { tenant: world.tenant, project_id: world.projectId, is_visible: true };
    const [onStandard, renamed] = [uuidv4(), uuidv4()];
    await db('project_status_mappings').insert([
      { ...mapping, project_status_mapping_id: onStandard, standard_status_id: standard.standard_status_id, is_standard: true, display_order: 4 },
      { ...mapping, project_status_mapping_id: renamed, standard_status_id: standard.standard_status_id, is_standard: true, display_order: 5, custom_name: 'Down the hole' },
    ]);
    const past = new Date('2020-01-01T00:00:00.000Z');
    await seedProjectTask(db, world, { due_date: past });
    await seedProjectTask(db, world, { due_date: past, project_status_mapping_id: world.done });
    await seedProjectTask(db, world, { phase_id: world.phaseB, project_status_mapping_id: onStandard });
    await seedProjectTask(db, world, { phase_id: world.phaseB, project_status_mapping_id: renamed });
    sections = {
      project_id: world.projectId,
      status_name: 'Planned',
      phases: [
        {
          phase_id: world.phaseA, phase_name: 'Phase 1', description: null, start_date: '2026-12-01T00:00:00.000Z', end_date: null,
          status_id: null, status_name: 'In Progress', order_key: 'a0', order_number: 1, wbs_code: '1.1',
        },
        {
          phase_id: world.phaseB, phase_name: 'Phase 2', description: null, start_date: null, end_date: null,
          status_id: null, status_name: 'not_started', order_key: 'a1', order_number: 2, wbs_code: '1.2',
        },
      ],
      task_counts: { total: 4, completed: 1, overdue: 1, by_status: { 'To Do': 1, Done: 1, [standard.name]: 1, 'Down the hole': 1 } },
    };

    webhookId = uuidv4();
    await db('webhooks').insert({
      tenant: world.tenant, webhook_id: webhookId, name: 'Full payload', url: 'https://receiver.example.com/hook', event_types: EVENTS,
      signing_secret_vault_path: 'unused', payload_fields: null, created_by_user_id: world.alice,
    });

    ({ bus: state.bus } = createExternalLinkBus());
    state.enqueue.mockReset();
    await unregisterProjectWebhookSubscriber();
    await registerProjectWebhookSubscriber();
  });

  it('delivers an added, an updated and a removed project link with its phases and task counts', async () => {
    const system = { type: 'system' } as const;
    const link = {
      entity_type: 'project', entity_id: world.projectId, system: 'jira', external_id: 'OPS', realm: 'acme.atlassian.net',
      url: 'https://acme.atlassian.net/jira/software/projects/OPS', external_status: 'Open',
    };

    const { link_id: linkId } = await withTransaction(db, (trx) => addExternalLinkAsActor(trx, world.tenant,
      { entity_type: 'project', project_id: world.projectId },
      { system: 'jira', external_id: 'OPS', realm: 'acme.atlassian.net', url: link.url, relationship: 'mirror', external_status: 'Open' }, system));
    expect(delivered()).toMatchObject({
      webhookId, eventType: 'project.external_link.added', payload: { ...sections, external_link: { ...link, link_id: linkId } },
    });

    await withTransaction(db, (trx) => updateExternalLinkAsActor(trx, world.tenant, linkId, { external_status: 'Closed' }, system));
    expect(delivered()).toMatchObject({
      webhookId, eventType: 'project.external_link.updated',
      payload: { ...sections, external_link: { ...link, link_id: linkId, external_status: 'Closed' } },
    });

    await withTransaction(db, (trx) => removeExternalLinkAsActor(trx, world.tenant, linkId, system));
    expect(delivered()).toMatchObject({
      webhookId, eventType: 'project.external_link.removed',
      payload: { ...sections, external_link: { ...link, link_id: linkId, external_status: 'Closed' } },
    });
  });

  it('delivers an ordinary project edit with its phases and task counts', async () => {
    const before = await db('projects').where({ tenant: world.tenant, project_id: world.projectId }).first();
    const [after] = await db('projects').where({ tenant: world.tenant, project_id: world.projectId })
      .update({ project_name: 'Rose garden' }).returning('*');
    const updatedAt = new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'PROJECT_UPDATED',
      ctx: { tenantId: world.tenant, occurredAt: updatedAt, actor: { actorType: 'USER', actorUserId: world.alice } },
      payload: buildProjectUpdatedPayload({ projectId: world.projectId, before, after, updatedFieldKeys: ['project_name'], updatedAt }),
    });

    const job = delivered();
    expect(job).toMatchObject({
      webhookId, eventType: 'project.updated',
      payload: { ...sections, project_name: 'Rose garden' },
    });
    expect(Object.values(job.payload.changes)).toEqual([{ previous: before.project_name, new: 'Rose garden' }]);
    expect(job.payload).not.toHaveProperty('external_link');
  });
});
