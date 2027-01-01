import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { createMaintenanceScheduleSchema, updateMaintenanceScheduleSchema } from '../../lib/api/schemas/asset';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
const actionAuth = vi.hoisted(() => ({ tenant: '', userId: '' }));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: any) => async (...args: unknown[]) => action(
      { user_id: actionAuth.userId, user_type: 'internal', tenant: actionAuth.tenant },
      { tenant: actionAuth.tenant },
      ...args,
    ),
  };
});
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: actionAuth.tenant }),
    withTransaction: async (knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => knex.transaction(callback),
  };
});

let db: Knex;
let AssetService: typeof import('../../lib/api/services/AssetService').AssetService;
let InventoryService: typeof import('../../lib/api/services/InventoryService').InventoryService;
let createOccurrenceTicket: typeof import('@alga-psa/assets/actions/assetActions').createOccurrenceTicket;
let completeOccurrence: typeof import('@alga-psa/assets/actions/assetActions').completeOccurrence;
let getMaintenanceAggregates: typeof import('@alga-psa/assets/actions/assetActions').getMaintenanceAggregates;
let getAssetMaintenanceReport: typeof import('@alga-psa/assets/actions/assetActions').getAssetMaintenanceReport;
const cleanupTenants = new Set<string>();

function hasColumn(table: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[table] ?? {}, column);
}
function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}
function unscoped(name: string) {
  return tenantDb(db, '__asset_repair_fixture__').unscoped(name, 'asset repair integration fixture');
}

type Fixture = {
  tenantId: string;
  userId: string;
  clientId: string;
  assetId: string;
  relatedAssetId: string;
  scheduleId: string;
  occurrenceId: string;
};

async function seedFixture(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);
  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name') ? { company_name: 'Asset Repair PSA' } : { client_name: 'Asset Repair PSA' }),
    email: `${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const userId = randomUUID();
  await table(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `asset-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    first_name: 'Asset',
    last_name: 'Tester',
    ...(hasColumn('users', 'email') ? { email: `asset-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  // The shared ticket guard behind createOccurrenceTicket reads real RBAC rows.
  await grantUserPermissions(db, tenantId, userId, [{ resource: 'ticket', action: 'update' }]);

  const clientId = randomUUID();
  await table(tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: 'Emerald City',
    ...(hasColumn('clients', 'billing_email') ? { billing_email: 'ops@emerald.example' } : {}),
    ...(hasColumn('clients', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('clients', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const assetId = randomUUID();
  const relatedAssetId = randomUUID();
  const baseAsset = (id: string, tag: string, name: string) => ({
    tenant: tenantId,
    asset_id: id,
    asset_tag: tag,
    serial_number: tag,
    name,
    status: 'active',
    asset_type: 'workstation',
    client_id: clientId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await insertTestAssets(db, [
    baseAsset(assetId, 'ASSET-PRIMARY', 'Front desk workstation'),
    baseAsset(relatedAssetId, 'ASSET-DOCK', 'Docking station'),
  ]);

  await table(tenantId, 'asset_relationships').insert({
    tenant: tenantId,
    parent_asset_id: assetId,
    child_asset_id: relatedAssetId,
    relationship_type: 'connected_to',
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  const scheduleId = randomUUID();
  await table(tenantId, 'asset_maintenance_schedules').insert({
    tenant: tenantId,
    schedule_id: scheduleId,
    asset_id: assetId,
    schedule_name: 'Quarterly deep clean',
    description: 'Fans, vents, thermal check',
    maintenance_type: 'preventive',
    frequency: 'quarterly',
    frequency_interval: 1,
    schedule_config: JSON.stringify({}),
    next_maintenance: db.raw("NOW() + INTERVAL '5 days'"),
    is_active: true,
    created_by: userId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  const occurrenceId = randomUUID();
  await table(tenantId, 'asset_maintenance_occurrences').insert({
    tenant: tenantId,
    occurrence_id: occurrenceId,
    schedule_id: scheduleId,
    asset_id: assetId,
    due_date: db.raw("NOW() + INTERVAL '5 days'"),
    status: 'open',
  });

  return { tenantId, userId, clientId, assetId, relatedAssetId, scheduleId, occurrenceId };
}

function serviceContext(fx: Fixture, userId = fx.userId) {
  return {
    tenant: fx.tenantId,
    userId,
    user: { user_id: userId, tenant: fx.tenantId, user_type: 'internal' },
    db,
  } as any;
}

async function cleanupTenant(tenant: string): Promise<void> {
  const del = async (name: string) => table(tenant, name).del().catch(() => undefined);
  for (const name of [
    'document_associations',
    'documents',
    'external_files',
    'asset_associations',
    'asset_maintenance_occurrences',
    'asset_maintenance_history',
    'asset_maintenance_schedules',
    'asset_relationships',
    'tickets',
    'statuses',
    'assets',
    'clients',
    'user_roles',
    'role_permissions',
    'roles',
    'permissions',
    'users',
  ]) {
    await del(name);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

async function grantMaintenancePermissions(fx: Fixture, ticketAction?: 'read' | 'update') {
  const tenant = fx.tenantId;
  const roleId = randomUUID();
  await table(tenant, 'roles').insert({ tenant, role_id: roleId, role_name: 'Maintenance technician', msp: true, client: false });
  await table(tenant, 'user_roles').insert({ tenant, role_id: roleId, user_id: fx.userId });
  const grants = [
    { resource: 'asset', action: 'read' },
    { resource: 'asset', action: 'update' },
    ...(ticketAction ? [{ resource: 'ticket', action: ticketAction }] : []),
  ];
  for (const grant of grants) {
    const [{ permission_id }] = await table(tenant, 'permissions')
      .insert({ tenant, ...grant, msp: true, client: false }).returning('permission_id');
    await table(tenant, 'role_permissions').insert({ tenant, role_id: roleId, permission_id });
  }
}

async function seedTicketStatus(tenant: string, isClosed: boolean): Promise<string> {
  const statusId = randomUUID();
  await table(tenant, 'statuses').insert({
    tenant,
    status_id: statusId,
    name: isClosed ? 'Closed' : 'Open',
    is_closed: isClosed,
    status_type: 'ticket',
    order_number: isClosed ? 100 : 1,
  });
  return statusId;
}

describe('AssetService REST repairs (integration)', () => {
  beforeAll(async () => {
    // Use the worktree's isolated test Postgres (and its secret-backed
    // credentials) rather than whatever local server .env happened to load.
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.DB_NAME_SERVER = process.env.DB_NAME_SERVER || 'test_database';
    process.env.DB_HOST = process.env.DB_HOST || 'localhost';
    process.env.DB_PORT = process.env.DB_PORT || '5432';
    process.env.DB_USER_SERVER = process.env.DB_USER_SERVER || 'app_user';
    process.env.DB_PASSWORD_SERVER = process.env.DB_PASSWORD_SERVER || 'postpass123';

    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients']) {
      columns[name] = await tenantDb(db, '__asset_repair_schema__').unscoped(name, 'schema introspection').columnInfo();
    }
    ({ AssetService } = await import('../../lib/api/services/AssetService'));
    ({ InventoryService } = await import('../../lib/api/services/InventoryService'));
    ({ createOccurrenceTicket, completeOccurrence, getMaintenanceAggregates, getAssetMaintenanceReport } = await import('@alga-psa/assets/actions/assetActions'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('creates a UI-compatible schedule, notification, and occurrence using the explicit next due date', async () => {
    const fx = await seedFixture();
    const service = new AssetService();
    const ctx = serviceContext(fx);
    const data = createMaintenanceScheduleSchema.parse({
      schedule_name: 'Biannual server maintenance',
      description: 'Inspect backups',
      maintenance_type: 'corrective',
      frequency: 'monthly',
      frequency_interval: 6,
      schedule_config: {},
      next_maintenance: '2027-01-15T13:00:00.000Z',
    });
    const schedule = await service.createMaintenanceSchedule(fx.assetId, data, ctx);
    expect(schedule).toMatchObject({
      schedule_name: data.schedule_name, description: data.description,
      maintenance_type: data.maintenance_type, created_by: fx.userId, tenant: fx.tenantId,
      asset_id: fx.assetId, is_active: true, schedule_config: {},
    });
    expect(new Date(schedule.next_maintenance).toISOString()).toBe(data.next_maintenance);
    const occurrences = await table(fx.tenantId, 'asset_maintenance_occurrences').where({ schedule_id: schedule.schedule_id });
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0].status).toBe('open');
    expect(new Date(occurrences[0].due_date).toISOString()).toBe(data.next_maintenance);
    const notifications = await table(fx.tenantId, 'asset_maintenance_notifications').where({ schedule_id: schedule.schedule_id });
    expect(notifications).toHaveLength(1);
    expect(notifications[0].notification_data.schedule_name).toBe(data.schedule_name);
    expect((await service.getMaintenanceSchedules(fx.assetId, ctx)).find((row) => row.schedule_id === schedule.schedule_id))
      .toMatchObject({ created_by_name: 'Asset Tester', schedule_name: data.schedule_name });
    await service.updateMaintenanceSchedule(schedule.schedule_id, {
      schedule_name: 'Updated maintenance',
      next_maintenance: '2027-02-01T12:00:00.000Z',
    }, ctx);
    const rescheduledNotification = await table(fx.tenantId, 'asset_maintenance_notifications')
      .where({ schedule_id: schedule.schedule_id }).first();
    expect(new Date(rescheduledNotification.notification_date).toISOString()).toBe('2027-02-01T12:00:00.000Z');
    expect(rescheduledNotification.notification_data).toMatchObject({
      schedule_name: 'Updated maintenance', maintenance_type: 'corrective',
    });

    const inactive = await service.createMaintenanceSchedule(fx.assetId, { ...data, is_active: false }, ctx);
    expect(await table(fx.tenantId, 'asset_maintenance_occurrences').where({ schedule_id: inactive.schedule_id })).toHaveLength(0);
    const other = await seedFixture();
    await expect(service.createMaintenanceSchedule(other.assetId, data, ctx)).rejects.toThrow();
    await expect(service.updateMaintenanceSchedule(other.scheduleId, { description: 'Invalid' }, ctx))
      .rejects.toThrow('Maintenance schedule not found');
  });

  it('updates the stored columns without implicit rescheduling and keeps occurrence state in sync', async () => {
    const fx = await seedFixture();
    const service = new AssetService();
    const ctx = serviceContext(fx);
    const before = await table(fx.tenantId, 'asset_maintenance_schedules').where({ schedule_id: fx.scheduleId }).first();
    const updated = await service.updateMaintenanceSchedule(fx.scheduleId,
      updateMaintenanceScheduleSchema.parse({ description: 'Revised', frequency_interval: 6 }), ctx);
    expect(updated.is_active).toBe(true);
    expect(new Date(updated.next_maintenance).getTime()).toBe(new Date(before.next_maintenance).getTime());
    const due = '2027-02-01T12:00:00.000Z';
    await service.updateMaintenanceSchedule(fx.scheduleId, { next_maintenance: due }, ctx);
    const occurrence = await table(fx.tenantId, 'asset_maintenance_occurrences').where({ occurrence_id: fx.occurrenceId }).first();
    expect(new Date(occurrence.due_date).toISOString()).toBe(due);
    await service.updateMaintenanceSchedule(fx.scheduleId, { is_active: false }, ctx);
    expect(await table(fx.tenantId, 'asset_maintenance_occurrences').where({ schedule_id: fx.scheduleId, status: 'open' })).toHaveLength(0);
    expect(await table(fx.tenantId, 'asset_maintenance_occurrences').where({ occurrence_id: fx.occurrenceId }).first())
      .toMatchObject({ status: 'cancelled', closed_by: fx.userId });
    await service.updateMaintenanceSchedule(fx.scheduleId, { is_active: true }, ctx);
    expect(await table(fx.tenantId, 'asset_maintenance_occurrences').where({ schedule_id: fx.scheduleId, status: 'open' })).toHaveLength(1);
  });

  it('rejects an invalid creator without leaving a schedule or related rows', async () => {
    const fx = await seedFixture();
    const service = new AssetService();
    const ctx = serviceContext(fx, randomUUID());
    const data = createMaintenanceScheduleSchema.parse({
      schedule_name: 'Atomic schedule', maintenance_type: 'preventive',
      frequency: 'monthly', frequency_interval: 1, schedule_config: {},
      next_maintenance: '2027-01-15T13:00:00.000Z',
    });
    await expect(service.createMaintenanceSchedule(fx.assetId, data, ctx)).rejects.toThrow();
    expect(await table(fx.tenantId, 'asset_maintenance_schedules').where({ schedule_name: data.schedule_name })).toHaveLength(0);
  });

  it('hydrates an asset with client, relationships and schedules without a schema-drift 500', async () => {
    const fx = await seedFixture();
    const ctx = serviceContext(fx);
    const service = new AssetService();

    const detail = await service.getWithDetails(fx.assetId, ctx);
    expect(detail).toBeTruthy();
    // getAssetClient must select existing columns (client_id/name/billing_email),
    // never the dropped clients.email/phone_no that used to 500 the whole asset.
    expect(detail.client).toMatchObject({ client_id: fx.clientId, client_name: 'Emerald City' });

    // getAssetRelationships resolves via parent/child columns and labels direction.
    expect(detail.relationships).toHaveLength(1);
    expect(detail.relationships[0]).toMatchObject({
      related_asset_id: fx.relatedAssetId,
      related_asset_name: 'Docking station',
    });

    // getMaintenanceSchedules joins created_by -> created_by_name (not the dropped assigned_to).
    expect(detail.maintenance_schedules).toHaveLength(1);
    expect(detail.maintenance_schedules[0].schedule_id).toBe(fx.scheduleId);
  }, HOOK_TIMEOUT);

  it('lists asset documents from real columns: upload name and time, with in-app fallbacks', async () => {
    const fx = await seedFixture();
    const ctx = serviceContext(fx);
    const service = new AssetService();

    const fileId = randomUUID();
    await table(fx.tenantId, 'external_files').insert({
      tenant: fx.tenantId,
      file_id: fileId,
      file_name: `${fileId}.pdf`,
      original_name: 'warranty.pdf',
      mime_type: 'application/pdf',
      file_size: 2048,
      storage_path: `${fx.tenantId}/${fileId}.pdf`,
      uploaded_by_id: fx.userId,
    });
    const uploadedId = randomUUID();
    const noteId = randomUUID();
    await table(fx.tenantId, 'documents').insert([
      {
        tenant: fx.tenantId,
        document_id: uploadedId,
        document_name: 'Warranty (renamed after upload)',
        user_id: fx.userId,
        created_by: fx.userId,
        file_id: fileId,
        mime_type: 'application/pdf',
        file_size: 2048,
      },
      {
        tenant: fx.tenantId,
        document_id: noteId,
        document_name: 'Setup notes',
        user_id: fx.userId,
        created_by: fx.userId,
        content: 'Rack 3, shelf B',
      },
    ]);
    await table(fx.tenantId, 'document_associations').insert([
      { tenant: fx.tenantId, document_id: uploadedId, entity_type: 'asset', entity_id: fx.assetId },
      { tenant: fx.tenantId, document_id: noteId, entity_type: 'asset', entity_id: fx.assetId },
    ]);

    const documents = await service.getAssetDocuments(fx.assetId, ctx);
    expect(documents).toHaveLength(2);
    const byId = new Map(documents.map((row: any) => [row.document_id, row]));

    // Uploaded file: the original upload name wins over the editable document_name.
    const uploaded = byId.get(uploadedId);
    expect(uploaded).toMatchObject({ original_filename: 'warranty.pdf', mime_type: 'application/pdf' });
    expect(Number(uploaded.file_size)).toBe(2048);
    expect(uploaded.uploaded_at).toBeInstanceOf(Date);

    // In-app document: no external file, so the document's own name and timestamp stand in.
    const note = byId.get(noteId);
    expect(note.original_filename).toBe('Setup notes');
    expect(note.uploaded_at).toBeInstanceOf(Date);

    // getWithDetails must hydrate the same rows rather than settle() to [].
    const detail = await service.getWithDetails(fx.assetId, ctx);
    expect(detail.documents.map((row: any) => row.document_id).sort()).toEqual([uploadedId, noteId].sort());
  }, HOOK_TIMEOUT);

  it('records maintenance into history, advances the schedule, and rejects a repeat for the same occurrence', async () => {
    const fx = await seedFixture();
    const ctx = serviceContext(fx);
    const service = new AssetService();

    const before = await table(fx.tenantId, 'asset_maintenance_schedules').where({ schedule_id: fx.scheduleId }).first();

    const recorded = await service.recordMaintenance(
      fx.assetId,
      { schedule_id: fx.scheduleId, occurrence_id: fx.occurrenceId, maintenance_type: 'preventive', description: 'Blew out dust' } as any,
      ctx,
    );
    expect(recorded.schedule_id).toBe(fx.scheduleId);

    const history = await table(fx.tenantId, 'asset_maintenance_history').where({ asset_id: fx.assetId });
    expect(history).toHaveLength(1);
    expect(history[0].description).toBe('Blew out dust');
    expect(history[0].performed_by).toBe(fx.userId);

    await grantMaintenancePermissions(fx);
    actionAuth.tenant = fx.tenantId;
    actionAuth.userId = fx.userId;
    const report = await getAssetMaintenanceReport(fx.assetId);
    expect(report.maintenance_history[0]).toMatchObject({
      performed_by_name: 'Asset Tester',
      notes: 'Blew out dust',
    });

    const after = await table(fx.tenantId, 'asset_maintenance_schedules').where({ schedule_id: fx.scheduleId }).first();
    expect(new Date(after.next_maintenance).getTime()).toBeGreaterThan(new Date(before.next_maintenance).getTime());
    expect(new Date(after.last_maintenance).getTime()).toBeGreaterThan(0);
    const completed = await table(fx.tenantId, 'asset_maintenance_occurrences').where({ schedule_id: fx.scheduleId, status: 'completed' });
    const next = await table(fx.tenantId, 'asset_maintenance_occurrences').where({ schedule_id: fx.scheduleId, status: 'open' });
    expect(completed).toHaveLength(1);
    expect(next).toHaveLength(1);
    await expect(service.recordMaintenance(fx.assetId, { schedule_id: fx.scheduleId, occurrence_id: fx.occurrenceId, maintenance_type: 'preventive' } as any, ctx)).rejects.toThrow('already been closed');
  }, HOOK_TIMEOUT);

  it('rejects a schedule used with another asset and leaves paused schedules inert', async () => {
    const fx = await seedFixture();
    const ctx = serviceContext(fx);
    const service = new AssetService();
    await expect(service.recordMaintenance(fx.relatedAssetId, { schedule_id: fx.scheduleId, maintenance_type: 'preventive' } as any, ctx)).rejects.toThrow();
    await table(fx.tenantId, 'asset_maintenance_schedules').where({ schedule_id: fx.scheduleId }).update({ is_active: false });
    await expect(service.recordMaintenance(fx.assetId, { schedule_id: fx.scheduleId, maintenance_type: 'preventive' } as any, ctx)).rejects.toThrow('inactive');
    expect(await table(fx.tenantId, 'asset_maintenance_history').where({ schedule_id: fx.scheduleId })).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('links a Quick Add ticket atomically when its asset association already exists and the callback retries', async () => {
    const fx = await seedFixture();
    await grantMaintenancePermissions(fx, 'update');
    // Linking needs ticket:read as well as ticket:update.
    await grantUserPermissions(db, fx.tenantId, fx.userId, [{ resource: 'ticket', action: 'read' }]);
    const ticketId = randomUUID();
    await table(fx.tenantId, 'tickets').insert({
      tenant: fx.tenantId,
      ticket_id: ticketId,
      ticket_number: `MAINT-${ticketId.slice(0, 8)}`,
      client_id: fx.clientId,
      title: 'Maintenance smoke ticket',
    });
    actionAuth.tenant = fx.tenantId;
    actionAuth.userId = fx.userId;

    // Quick Add creates this asset association before it invokes the occurrence
    // callback. This used to make the callback's second insert fail, leaving an
    // orphan ticket and an unlinked occurrence.
    await table(fx.tenantId, 'asset_associations').insert({
      tenant: fx.tenantId,
      asset_id: fx.assetId,
      entity_id: ticketId,
      entity_type: 'ticket',
      relationship_type: 'affected',
      created_by: fx.userId,
      created_at: db.fn.now(),
    });

    const [first, second] = await Promise.all([
      createOccurrenceTicket(fx.occurrenceId, ticketId),
      createOccurrenceTicket(fx.occurrenceId, ticketId),
    ]);

    expect(first).toMatchObject({ occurrence_id: fx.occurrenceId, ticket_id: ticketId });
    expect(second).toMatchObject({ occurrence_id: fx.occurrenceId, ticket_id: ticketId });
    expect(await table(fx.tenantId, 'tickets').where({ ticket_id: ticketId })).toHaveLength(1);
    expect(await table(fx.tenantId, 'asset_associations').where({ asset_id: fx.assetId, entity_id: ticketId })).toHaveLength(1);
    expect(await table(fx.tenantId, 'asset_maintenance_occurrences').where({ occurrence_id: fx.occurrenceId, ticket_id: ticketId })).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('counts a distinct open maintenance ticket after its occurrence is completed, excluding other tenants and closed tickets', async () => {
    const fx = await seedFixture();
    await grantMaintenancePermissions(fx, 'read');
    const openStatusId = await seedTicketStatus(fx.tenantId, false);
    const ticketId = randomUUID();
    await table(fx.tenantId, 'tickets').insert({
      tenant: fx.tenantId,
      ticket_id: ticketId,
      ticket_number: `MAINT-${ticketId.slice(0, 8)}`,
      client_id: fx.clientId,
      status_id: openStatusId,
      title: 'Open maintenance ticket',
    });
    await table(fx.tenantId, 'asset_maintenance_occurrences').where({ occurrence_id: fx.occurrenceId }).update({ ticket_id: ticketId });
    // A historical occurrence can point to the same still-open ticket; the KPI
    // counts tickets, not occurrence links.
    await table(fx.tenantId, 'asset_maintenance_occurrences').insert({
      tenant: fx.tenantId,
      occurrence_id: randomUUID(),
      schedule_id: fx.scheduleId,
      asset_id: fx.assetId,
      due_date: db.raw("NOW() - INTERVAL '1 day'"),
      status: 'completed',
      ticket_id: ticketId,
      closed_at: db.fn.now(),
      closed_by: fx.userId,
    });

    actionAuth.tenant = fx.tenantId;
    actionAuth.userId = fx.userId;
    expect((await getMaintenanceAggregates()).open_maintenance_tickets).toBe(1);

    await completeOccurrence({ occurrence_id: fx.occurrenceId, asset_id: fx.assetId });
    expect((await getMaintenanceAggregates()).open_maintenance_tickets).toBe(1);

    // An open ticket belonging to another tenant must not contribute to this KPI.
    const other = await seedFixture();
    const otherStatusId = await seedTicketStatus(other.tenantId, false);
    const otherTicketId = randomUUID();
    await table(other.tenantId, 'tickets').insert({
      tenant: other.tenantId,
      ticket_id: otherTicketId,
      ticket_number: `MAINT-${otherTicketId.slice(0, 8)}`,
      client_id: other.clientId,
      status_id: otherStatusId,
      title: 'Other tenant maintenance ticket',
    });
    await table(other.tenantId, 'asset_maintenance_occurrences').where({ occurrence_id: other.occurrenceId }).update({ ticket_id: otherTicketId });
    expect((await getMaintenanceAggregates()).open_maintenance_tickets).toBe(1);

    const closedStatusId = await seedTicketStatus(fx.tenantId, true);
    await table(fx.tenantId, 'tickets').where({ ticket_id: ticketId }).update({ status_id: closedStatusId });
    expect((await getMaintenanceAggregates()).open_maintenance_tickets).toBe(0);
  }, HOOK_TIMEOUT);

  it('resolves a scanned serial to its asset via inventory lookup', async () => {
    const fx = await seedFixture();
    const ctx = serviceContext(fx);
    const result = await new InventoryService().lookup('ASSET-PRIMARY', ctx, async (_trx, assets) => assets);
    expect(result.type).toBe('asset');
    if (result.type === 'asset') {
      expect(result.asset).toMatchObject({ asset_id: fx.assetId, name: 'Front desk workstation' });
    }
  }, HOOK_TIMEOUT);
});
