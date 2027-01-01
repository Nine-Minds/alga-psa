import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import knexLib, { type Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedApiRequest } from '@/lib/api/middleware/apiMiddleware';
import { BaseService, readCatalogRateRevision, runWithTenant } from '@alga-psa/db';
import { ApiBaseController } from '@/lib/api/controllers/ApiBaseController';
import { DELETE as deleteServiceRoute } from '@/app/api/v1/services/[id]/route';
import { DELETE as deleteProductRoute } from '@/app/api/v1/products/[id]/route';
import { checkProductCanBeDeleted, deleteService, deleteProductPermanently } from '../../../../packages/billing/src/actions/serviceActions';
import { deleteServiceAsync } from '../../../../packages/clients/src/lib/billingHelpers';
import { deleteClient } from '../../../../packages/clients/src/actions/clientActions';
import { deleteAssetRecord } from '../../../../packages/assets/src/actions/assetActions';
import { deleteServiceWithValidation } from '@alga-psa/shared/billingClients';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const state = vi.hoisted(() => ({
  trx: undefined as unknown as Knex.Transaction,
  tenant: '',
  allowServiceDelete: true,
  narrowedResource: '' as string,
  user: { user_id: '', user_type: 'internal', roles: [] },
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  withAuth: (fn: (user: typeof state.user, context: { tenant: string }, ...args: unknown[]) => unknown) =>
    (...args: unknown[]) => runWithTenant(state.tenant, async () => fn(state.user, { tenant: state.tenant }, ...args)),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth/rbac')>(),
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    resource !== 'service' || action !== 'delete' || state.allowServiceDelete,
}));
vi.mock('@alga-psa/authorization', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/authorization')>(),
  resolveNarrowedReadScope: async (_db: unknown, { resourceType }: { resourceType: string }) =>
    resourceType === state.narrowedResource ? { bundleRules: [] } : null,
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: state.trx, tenant: state.tenant }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(),
  publishStoredWorkflowEvent: vi.fn(),
  publishBuiltWorkflowPayload: vi.fn(),
  publishUnregisteredEventType: vi.fn(),
}));

const migration = createRequire(import.meta.url)('../../../migrations/20261227060000_remove_orphaned_service_mappings.cjs') as {
  up: (db: Knex) => Promise<void>;
  down: (db: Knex) => Promise<void>;
};

let db: Knex;
let admin: Knex;
let serviceTypeId: string;
const table = (name: string, tenant = state.tenant) => state.trx(name).where({ tenant });

async function seedTenant(tenant: string) {
  await state.trx('tenants').insert({ tenant, client_name: 'Mapping cleanup', email: `${tenant}@example.invalid`, product_code: 'psa' });
  const typeId = randomUUID();
  await state.trx('service_types').insert({ tenant, id: typeId, name: 'Mapping cleanup', is_active: true, order_number: 1 });
  return typeId;
}

async function seedItem(kind: 'service' | 'product' = 'service', tenant = state.tenant, typeId = serviceTypeId) {
  const serviceId = randomUUID();
  await state.trx('service_catalog').insert({
    tenant, service_id: serviceId, service_name: 'Mapped item', item_kind: kind,
    billing_method: 'fixed', custom_service_type_id: typeId, default_rate: 100, unit_of_measure: 'unit',
  });
  return serviceId;
}

async function seedClient() {
  const clientId = randomUUID();
  await state.trx('clients').insert({ tenant: state.tenant, client_id: clientId, client_name: 'Mapping customer' });
  return clientId;
}

async function seedMapping(
  entityId: string,
  options: { type?: string; integration?: string; externalId?: string; tombstone?: boolean; tenant?: string } = {}
) {
  const id = randomUUID();
  await state.trx('tenant_external_entity_mappings').insert({
    id, tenant: options.tenant ?? state.tenant, alga_entity_id: entityId,
    alga_entity_type: options.type ?? 'service', integration_type: options.integration ?? 'quickbooks_online',
    external_entity_id: options.externalId ?? id, external_realm_id: 'mapping-test-realm',
    sync_status: options.tombstone ? 'unlinked' : 'manual_link',
    deleted_at: options.tombstone ? new Date() : null,
  });
  return id;
}

const mapping = (id: string, tenant = state.tenant) => table('tenant_external_entity_mappings', tenant).where({ id }).first();
const item = (id: string) => table('service_catalog').where({ service_id: id }).first();

beforeAll(async () => {
  db = await createTestDbConnection({ recreate: false });
  // Only the rollback fixture installs a trigger, which requires schema-owner privileges.
  admin = knexLib({
    client: 'pg',
    connection: {
      ...db.client.config.connection,
      user: process.env.DB_USER_ADMIN,
      password: process.env.DB_PASSWORD_ADMIN,
    },
  });
}, 300_000);

beforeEach(async () => {
  state.allowServiceDelete = true;
  state.narrowedResource = '';
  state.trx = await db.transaction();
  state.tenant = randomUUID();
  state.user.user_id = randomUUID();
  serviceTypeId = await seedTenant(state.tenant);
  await state.trx('users').insert({
    tenant: state.tenant, user_id: state.user.user_id, user_type: 'internal',
    username: state.user.user_id, email: `${state.user.user_id}@example.invalid`,
    first_name: 'Mapping', last_name: 'Operator', hashed_password: 'not-a-login-credential',
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await state.trx?.rollback();
});

afterAll(async () => {
  await admin?.destroy();
  await db?.destroy();
});

describe('entity deletion external mapping cleanup', () => {
  it.each([
    ['missing delete permission', false, ''],
    ['narrowed project scope', true, 'project'],
    ['narrowed ticket scope', true, 'ticket'],
    ['narrowed time-entry scope', true, 'time_entry'],
  ] as const)(
    'protects catalog rows, mappings and dependency details with %s',
    async (_description, allowServiceDelete, narrowedResource) => {
      state.allowServiceDelete = allowServiceDelete;
      state.narrowedResource = narrowedResource;
      const id = await seedItem('product');
      const mappingId = await seedMapping(id);

      for (const action of [deleteServiceAsync, deleteService, checkProductCanBeDeleted, deleteProductPermanently]) {
        expect(await action(id)).toMatchObject({ permissionError: expect.stringMatching(/^Permission denied:/) });
        expect(await item(id)).toBeDefined();
        expect(await mapping(mappingId)).toBeDefined();
      }
    }
  );

  it('T001 removes live QBO and tombstoned Xero mappings and allows immediate remapping', async () => {
    const id = await seedItem();
    const qbo = await seedMapping(id, { externalId: 'qbo-item' });
    const xero = await seedMapping(id, { integration: 'xero', tombstone: true });
    const unrelated = await seedMapping(id, { type: 'contact' });
    const otherTenant = randomUUID();
    await seedTenant(otherTenant);
    const otherMapping = await seedMapping(id, { tenant: otherTenant, externalId: 'qbo-item' });

    expect(await deleteService(id)).toMatchObject({ success: true, deleted: true });
    expect(await item(id)).toBeUndefined();
    expect(await mapping(qbo)).toBeUndefined();
    expect(await mapping(xero)).toBeUndefined();
    expect(await mapping(unrelated)).toBeDefined();
    expect(await mapping(otherMapping, otherTenant)).toBeDefined();
    const replacement = await seedItem();
    expect(await mapping(await seedMapping(replacement, { externalId: 'qbo-item' }))).toMatchObject({ alga_entity_id: replacement });
  });

  it('T002 preserves the service and mapping when a time entry blocks deletion', async () => {
    const id = await seedItem();
    const mapped = await seedMapping(id);
    const now = new Date();
    await state.trx('time_entries').insert({
      tenant: state.tenant, service_id: id, user_id: state.user.user_id,
      start_time: new Date(now.getTime() - 60_000), end_time: now,
      work_date: now.toISOString().slice(0, 10), work_timezone: 'UTC', work_item_type: 'ad_hoc',
    });

    expect(await deleteService(id)).toMatchObject({
      success: false,
      code: 'DEPENDENCIES_EXIST',
      dependencies: expect.arrayContaining([expect.objectContaining({ type: 'time_entry', count: 1 })]),
    });
    expect(await item(id)).toBeDefined();
    expect(await mapping(mapped)).toBeDefined();
  });

  it('T002 retains the product inventory safeguard in preflight and execution', async () => {
    const id = await seedItem('product');
    const mapped = await seedMapping(id);
    const locationId = randomUUID();
    await state.trx('stock_locations').insert({ tenant: state.tenant, location_id: locationId, name: 'Fixture warehouse' });
    await state.trx('stock_levels').insert({ tenant: state.tenant, service_id: id, location_id: locationId });

    expect(await checkProductCanBeDeleted(id)).toMatchObject({
      canDelete: false,
      associations: [expect.objectContaining({ type: 'stock_level', count: 1 })],
    });
    expect(await deleteProductPermanently(id)).toMatchObject({ actionError: expect.stringContaining('stock balance') });
    expect(await item(id)).toBeDefined();
    expect(await mapping(mapped)).toBeDefined();
  });

  it.each([
    [1, '1 time entry'],
    [2, '2 time entries'],
  ])('T002 reports exact product blockers with %i time entries and preserves all fixtures', async (count, description) => {
    const id = await seedItem('product');
    const live = await seedMapping(id);
    const tombstone = await seedMapping(id, { integration: 'xero', tombstone: true });
    const timeEntryIds = Array.from({ length: count }, () => randomUUID());
    const now = new Date();
    await state.trx('time_entries').insert(timeEntryIds.map((entryId, index) => ({
      tenant: state.tenant, entry_id: entryId, service_id: id, user_id: state.user.user_id,
      start_time: new Date(now.getTime() - (index + 1) * 60_000),
      end_time: new Date(now.getTime() - index * 60_000),
      work_date: now.toISOString().slice(0, 10), work_timezone: 'UTC', work_item_type: 'ad_hoc',
    })));

    expect.soft(await checkProductCanBeDeleted(id)).toEqual({
      canDelete: false,
      associations: [{ type: 'time_entry', count, description }],
    });
    expect.soft(await deleteProductPermanently(id)).toEqual({
      actionError: `Cannot delete product: ${description}`,
      messageKey: 'msp/service-catalog:errors.product.cannotDelete',
      messageParams: { reasons: description },
    });
    expect(await item(id)).toBeDefined();
    const remainingTimeEntryIds = await table('time_entries').where({ service_id: id }).pluck('entry_id');
    expect(remainingTimeEntryIds.sort()).toEqual(timeEntryIds.sort());
    expect(await mapping(live)).toMatchObject({ alga_entity_id: id, deleted_at: null });
    expect(await mapping(tombstone)).toMatchObject({ alga_entity_id: id, deleted_at: expect.any(Date) });
  });

  it('T003 rolls back the catalog delete and nullable references if mapping removal fails', async () => {
    // Use the owner connection for this case. Seed again inside the owner transaction
    // so the trigger and every affected row disappear when the fixture rolls back.
    await state.trx.rollback();
    state.trx = await admin.transaction();
    serviceTypeId = await seedTenant(state.tenant);
    const id = await seedItem();
    const mapped = await seedMapping(id);
    await state.trx('service_request_definitions').insert({
      tenant: state.tenant, name: 'Rollback fixture', linked_service_id: id, linked_service_name_snapshot: 'Mapped item',
    });
    await state.trx.raw(`
      CREATE FUNCTION pg_temp.refuse_mapping_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM service_catalog WHERE tenant = OLD.tenant AND service_id::text = OLD.alga_entity_id) THEN
          RAISE EXCEPTION 'mapping cleanup ran before catalog deletion';
        END IF;
        RAISE EXCEPTION 'mapping cleanup failed';
      END;
      $$;
      CREATE TRIGGER refuse_mapping_delete BEFORE DELETE ON tenant_external_entity_mappings
        FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse_mapping_delete();
    `);

    const revision = await readCatalogRateRevision(state.trx, state.tenant);
    await expect(deleteServiceWithValidation(state.trx, state.tenant, id)).rejects.toThrow('mapping cleanup failed');
    expect(await readCatalogRateRevision(state.trx, state.tenant)).toBe(revision);
    expect(await item(id)).toBeDefined();
    expect(await mapping(mapped)).toBeDefined();
    expect(await table('service_request_definitions').first()).toMatchObject({
      linked_service_id: id, linked_service_name_snapshot: 'Mapped item',
    });
  });

  it.each([
    ['permanent product deletion', deleteProductPermanently],
    ['the clients async helper', deleteServiceAsync],
  ])('T004 clears shared nullable references and mappings through %s', async (_name, remove) => {
    const id = await seedItem('product');
    const mapped = await seedMapping(id);
    await state.trx('service_prices').insert({ tenant: state.tenant, service_id: id, currency_code: 'USD', rate: 100 });
    await state.trx('service_rate_tiers').insert({ tenant: state.tenant, service_id: id, min_quantity: 1, rate: 100 });
    await state.trx('service_request_definitions').insert({
      tenant: state.tenant, name: 'Linked request', linked_service_id: id, linked_service_name_snapshot: 'Mapped item',
    });

    const projectId = randomUUID();
    const statusId = randomUUID();
    const phaseId = randomUUID();
    const templateId = randomUUID();
    const templatePhaseId = randomUUID();
    const tenant = state.tenant;
    await state.trx('statuses').insert({
      tenant, status_id: statusId, name: 'Open', status_type: 'project', order_number: 1,
    });
    await state.trx('projects').insert({
      tenant, project_id: projectId, project_name: 'Linked project', status: statusId, wbs_code: '1',
      client_id: await seedClient(), project_number: 'MAP-1', service_id: id,
    });
    await state.trx('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Linked phase',
      status: 'active', order_number: 1, wbs_code: '1.1', service_id: id,
    });
    await state.trx('project_tasks').insert({
      tenant, phase_id: phaseId, task_name: 'Linked task', wbs_code: '1.1.1', service_id: id,
    });
    await state.trx('project_templates').insert({ tenant, template_id: templateId, template_name: 'Linked template' });
    await state.trx('project_template_phases').insert({
      tenant, template_id: templateId, template_phase_id: templatePhaseId, phase_name: 'Linked template phase',
    });
    await state.trx('project_template_tasks').insert({
      tenant, template_phase_id: templatePhaseId, task_name: 'Linked template task', service_id: id,
    });

    expect(await remove(id)).toBeUndefined();
    expect(await item(id)).toBeUndefined();
    expect(await table('service_prices').where({ service_id: id }).first()).toBeUndefined();
    expect(await table('service_rate_tiers').where({ service_id: id }).first()).toBeUndefined();
    expect(await mapping(mapped)).toBeUndefined();
    for (const name of ['projects', 'project_phases', 'project_tasks', 'project_template_tasks']) {
      expect(await table(name).first()).toMatchObject({ service_id: null });
    }
    expect(await table('service_request_definitions').first()).toMatchObject({
      linked_service_id: null, linked_service_name_snapshot: null,
    });
  });

  it.each(['service', 'product'] as const)('T005 cleans mappings for an uppercase UUID and reports blockers through the %s DELETE route', async (kind) => {
    const controller = ApiBaseController.prototype as unknown as {
      authenticate: (request: NextRequest) => Promise<AuthenticatedApiRequest>;
      checkPermission: () => Promise<void>;
    };
    vi.spyOn(controller, 'authenticate').mockImplementation(async (req) => Object.assign(req, {
      context: { tenant: state.tenant, userId: state.user.user_id, user: state.user },
    }) as AuthenticatedApiRequest);
    vi.spyOn(controller, 'checkPermission').mockResolvedValue(undefined);
    vi.spyOn(BaseService.prototype as unknown as { getKnex: () => Promise<{ knex: Knex }> }, 'getKnex')
      .mockImplementation(async () => ({ knex: state.trx, tenant: state.tenant }));

    const request = (id: string) => new NextRequest(`http://example.invalid/api/v1/${kind}s/${id}`, { method: 'DELETE' });
    const remove = (id: string) => kind === 'product'
      ? deleteProductRoute(request(id), { params: Promise.resolve({ id }) })
      : deleteServiceRoute(request(id));
    const unused = await seedItem(kind);
    const unusedMapping = await seedMapping(unused);
    const before = await readCatalogRateRevision(state.trx, state.tenant);
    expect((await remove(unused.toUpperCase())).status).toBe(204);
    const after = String(BigInt(before) + 1n);
    expect(await readCatalogRateRevision(state.trx, state.tenant)).toBe(after);
    expect((await remove(unused)).status).toBe(404);
    expect(await readCatalogRateRevision(state.trx, state.tenant)).toBe(after);
    expect(await item(unused)).toBeUndefined();
    expect(await mapping(unusedMapping)).toBeUndefined();

    const linked = await seedItem(kind);
    const linkedMapping = await seedMapping(linked);
    const invoiceId = randomUUID();
    await state.trx('invoices').insert({
      tenant: state.tenant, invoice_id: invoiceId, client_id: await seedClient(),
      invoice_number: 'MAPPING-01', invoice_date: new Date(), due_date: new Date(), total_amount: 100, status: 'draft',
    });
    await state.trx('invoice_charges').insert({
      tenant: state.tenant, invoice_id: invoiceId, service_id: linked, description: 'Mapped charge', quantity: 1, unit_price: 100, total_price: 100,
    });
    const conflict = await remove(linked);
    expect(conflict.status).toBe(409);
    expect(await readCatalogRateRevision(state.trx, state.tenant)).toBe(after);
    expect(await conflict.json()).toMatchObject({
      error: {
        code: 'CONFLICT',
        details: { dependencies: expect.arrayContaining([expect.objectContaining({ type: 'invoice_charge', count: 1 })]) },
      },
    });
    expect(await item(linked)).toBeDefined();
    expect(await mapping(linkedMapping)).toBeDefined();
  });

  it('T006 removes canonical client and asset mappings for equivalent UUID spellings', async () => {
    const clientId = await seedClient();
    const assetId = randomUUID();
    await state.trx('assets').insert({
      tenant: state.tenant, asset_id: assetId, name: 'Mapped asset', asset_tag: assetId, status: 'active', client_id: clientId,
    });
    const clientMapping = await seedMapping(clientId, { type: 'client' });
    const assetMapping = await seedMapping(assetId, { type: 'asset', integration: 'rmm:fixture', tombstone: true });

    expect(await deleteAssetRecord(state.trx, state.tenant, state.user.user_id, assetId.toUpperCase(), { suppressRevalidate: true })).toMatchObject({ deleted: true });
    expect(await mapping(assetMapping)).toBeUndefined();
    expect(await deleteClient(clientId.replaceAll('-', '').toUpperCase())).toMatchObject({ deleted: true });
    expect(await mapping(clientMapping)).toBeUndefined();
  });

  it('T007 removes only service orphans across two tenants and is idempotent', async () => {
    const otherTenant = randomUUID();
    const otherType = await seedTenant(otherTenant);
    const existing = await seedItem();
    const otherExisting = await seedItem('product', otherTenant, otherType);
    const keep = await seedMapping(existing);
    const keepOther = await seedMapping(otherExisting, { tenant: otherTenant });
    const unrelated = await seedMapping(randomUUID(), { type: 'invoice', integration: 'xero' });
    const orphan = await seedMapping('legacy-non-uuid');
    const wrongTenant = await seedMapping(existing, { tenant: otherTenant, integration: 'xero', tombstone: true });

    await migration.up(state.trx);
    expect(await mapping(orphan)).toBeUndefined();
    expect(await mapping(wrongTenant, otherTenant)).toBeUndefined();
    expect(await mapping(keep)).toBeDefined();
    expect(await mapping(keepOther, otherTenant)).toBeDefined();
    expect(await mapping(unrelated)).toBeDefined();

    const fixtureMappings = () => state.trx('tenant_external_entity_mappings')
      .whereIn('tenant', [state.tenant, otherTenant]).orderBy(['tenant', 'id']);
    const firstPass = await fixtureMappings();
    await migration.up(state.trx);
    await migration.down(state.trx);
    expect(await fixtureMappings()).toEqual(firstPass);
  });
});
