/**
 * External-id mappings written by the inbound webhook actions, against the real
 * indexes on tenant_external_entity_mappings. A mocked knex cannot see an
 * ON CONFLICT target that matches no unique index.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import {
  lookupAlgaEntityByExternalId,
  writeEntityMapping,
} from '@alga-psa/shared/inboundWebhooks/externalEntityMappings';
import type { InboundActionDefinition } from '@alga-psa/shared/inboundWebhooks/actions/registry';
import { projectInboundActions } from '../../../../packages/projects/src/actions/inboundActions';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';

const runtime = vi.hoisted(() => ({ db: null as any, tenant: '' }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: runtime.db, tenant: runtime.tenant }),
}));

describe('inbound webhook external entity mappings', () => {
  let db: Knex;
  let tenant: string;
  let slug: string;

  const table = (name: string) => tenantDb(db, tenant).table(name);
  const mappingRows = () => table('tenant_external_entity_mappings').where({ integration_type: slug });
  const write = (entityType: string, algaId: string, externalId: string, externalRealmId?: string) =>
    writeEntityMapping(tenant, slug, entityType, algaId, externalId, { knex: db, externalRealmId });
  const lookup = (entityType: string, externalId: string) =>
    lookupAlgaEntityByExternalId(tenant, slug, entityType, externalId, { knex: db });

  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = await createTenant(db, `Inbound mappings ${randomUUID().slice(0, 8)}`);
    runtime.db = db;
    runtime.tenant = tenant;
  }, 180_000);

  afterAll(async () => {
    await db?.destroy();
  });

  beforeEach(() => {
    slug = `tracker-${randomUUID().slice(0, 8)}`;
  });

  it('resolves an entity by the external id it was written with', async () => {
    const taskId = randomUUID();
    const written = await write('project_task', taskId, 'EXT-1');

    const found = await lookup('project_task', 'EXT-1');

    expect(found?.algaEntityId).toBe(taskId);
    expect(found?.mapping.id).toBe(written.id);
  });

  it('updates the row in place when the same entity gets a new external id', async () => {
    const taskId = randomUUID();
    const first = await write('project_task', taskId, 'EXT-1');
    const second = await write('project_task', taskId, 'EXT-2');

    expect(second.id).toBe(first.id);
    const rows = await mappingRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ alga_entity_id: taskId, external_entity_id: 'EXT-2' });
    expect(await lookup('project_task', 'EXT-1')).toBeNull();
  });

  it('keeps one row per realm for the same entity', async () => {
    const taskId = randomUUID();
    await write('project_task', taskId, 'EXT-1', 'realm-a');
    await write('project_task', taskId, 'EXT-1', 'realm-b');
    await write('project_task', taskId, 'EXT-2', 'realm-a');

    const rows = await mappingRows().orderBy('external_realm_id');
    expect(rows.map((row: any) => [row.external_realm_id, row.external_entity_id])).toEqual([
      ['realm-a', 'EXT-2'],
      ['realm-b', 'EXT-1'],
    ]);
  });

  it('refuses an external id already mapped to another entity of the same type', async () => {
    const taskId = randomUUID();
    await write('project_task', taskId, 'EXT-1');

    await expect(write('project_task', randomUUID(), 'EXT-1')).rejects.toThrow(/already mapped/);

    const rows = await mappingRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].alga_entity_id).toBe(taskId);
  });

  it('lets different entity types share an external id', async () => {
    const ticketId = randomUUID();
    const taskId = randomUUID();
    await write('ticket', ticketId, 'EXT-1');
    await write('project_task', taskId, 'EXT-1');

    expect((await lookup('ticket', 'EXT-1'))?.algaEntityId).toBe(ticketId);
    expect((await lookup('project_task', 'EXT-1'))?.algaEntityId).toBe(taskId);
  });

  it('createProjectTask maps its external_id and rolls back a task whose external_id is taken', async () => {
    const clientId = await createClient(db, tenant, 'Inbound mappings client');
    const projectStatusId = randomUUID();
    const taskStatusId = randomUUID();
    const projectId = randomUUID();
    const phaseId = randomUUID();
    await table('statuses').insert([
      { tenant, status_id: projectStatusId, name: 'Active', status_type: 'project', order_number: 1, is_closed: false },
      { tenant, status_id: taskStatusId, name: 'To do', status_type: 'project_task', order_number: 1, is_closed: false },
    ]);
    await table('projects').insert({
      tenant, project_id: projectId, project_name: 'Tracker rollout', client_id: clientId, status: projectStatusId,
      wbs_code: '1', project_number: `P-${projectId.slice(0, 6)}`, is_inactive: false,
    });
    await table('project_status_mappings').insert({
      tenant, project_status_mapping_id: randomUUID(), project_id: projectId, status_id: taskStatusId,
      display_order: 1, is_visible: true, is_standard: false,
    });
    await table('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Build', status: 'active', order_number: 1,
      wbs_code: '1.1', order_key: 'a0',
    });

    const action = projectInboundActions.find(({ name }) => name === 'createProjectTask')! as InboundActionDefinition;
    const deliver = (deliveryId: string) => action.handle(
      { tenant, webhookSlug: slug, deliveryId, headers: {}, rawBody: {}, idempotencyKey: null },
      { project_id: projectId, task_name: 'Imported issue', external_id: 'PROJ-42' },
    );

    const deliveryId = randomUUID();
    const result = await deliver(deliveryId);

    expect(result).toMatchObject({ success: true, entityType: 'project_task', externalId: 'PROJ-42' });
    const tasks = () => table('project_tasks').where({ phase_id: phaseId });
    expect((await tasks()).map((task: any) => task.task_id)).toEqual([result.entityId]);
    const found = await lookup('project_task', 'PROJ-42');
    expect(found?.algaEntityId).toBe(result.entityId);
    expect(found?.mapping.metadata).toEqual({ source: 'inbound_webhook', delivery_id: deliveryId });

    await expect(deliver(randomUUID())).rejects.toThrow(/already mapped/);
    expect(await tasks()).toHaveLength(1);
  });
});
