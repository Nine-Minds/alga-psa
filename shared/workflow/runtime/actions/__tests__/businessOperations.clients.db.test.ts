import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { knex, type Knex } from 'knex';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { getSecret } from '@alga-psa/core/secrets';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../../../../..');
const TEST_DB_NAME = 'test_database';
const PRODUCTION_DB_NAMES = new Set(['sebastian_prod', 'production', 'prod', 'server']);
const GLOBAL_FIXTURE_TENANT = '__workflow_clients_db_test_global__';

function tenantTable(db: Knex, tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function unscopedTable(db: Knex, table: string, reason: string) {
  return tenantDb(db, GLOBAL_FIXTURE_TENANT).unscoped(table, reason);
}

function tagMappingsWithDefinitions(db: Knex, tenantId: string) {
  const scopedDb = tenantDb(db, tenantId);
  const query = scopedDb.table('tag_mappings as tm');
  scopedDb.tenantJoin(query, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
  return query;
}

function verifyTestDatabase(dbName: string): void {
  if (PRODUCTION_DB_NAMES.has(dbName.toLowerCase())) {
    throw new Error(`Attempting to use production database (${dbName}) for testing`);
  }
}

async function recreateDatabase(
  databaseName: string,
  dbHost: string,
  dbPort: number,
  adminUser: string,
  adminPassword: string,
  appUser: string,
  appPassword: string
): Promise<void> {
  const adminConnection = knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: adminUser,
      password: adminPassword,
      database: 'postgres',
    },
    pool: { min: 1, max: 2 },
  });

  try {
    const safeDbName = databaseName.replace(/"/g, '""');
    await adminConnection.raw(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
      [databaseName]
    );
    await adminConnection.raw(`DROP DATABASE IF EXISTS "${safeDbName}"`);
    await adminConnection.raw(`CREATE DATABASE "${safeDbName}"`);
    await adminConnection.raw(`DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${appUser}') THEN
          CREATE ROLE ${appUser} WITH LOGIN PASSWORD '${appPassword}';
        ELSE
          ALTER ROLE ${appUser} WITH LOGIN PASSWORD '${appPassword}';
        END IF;
      END;
    $$;`);
    await adminConnection.raw(`ALTER DATABASE "${safeDbName}" OWNER TO ${appUser}`);
    await adminConnection.raw(`GRANT ALL PRIVILEGES ON DATABASE "${safeDbName}" TO ${appUser}`);
  } finally {
    await adminConnection.destroy().catch(() => undefined);
  }
}

async function createTestDbConnection(): Promise<Knex> {
  const databaseName = process.env.DB_NAME_SERVER || TEST_DB_NAME;
  verifyTestDatabase(databaseName);

  const dbHost = process.env.DB_HOST || 'localhost';
  const dbPort = Number.parseInt(process.env.DB_PORT || '5432', 10);
  const adminUser = process.env.DB_USER_ADMIN || 'postgres';
  const adminPassword = await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123');
  const appUser = process.env.DB_USER_SERVER || 'app_user';
  const appPassword = await getSecret('db_password_server', 'DB_PASSWORD_SERVER', 'postpass123');

  await recreateDatabase(databaseName, dbHost, dbPort, adminUser, adminPassword, appUser, appPassword);

  process.env.DB_HOST = dbHost;
  process.env.DB_PORT = String(dbPort);
  process.env.DB_NAME_SERVER = databaseName;
  process.env.DB_USER_SERVER = appUser;
  process.env.DB_USER_ADMIN = adminUser;

  const adminKnex = knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: adminUser,
      password: adminPassword,
      database: databaseName,
    },
    migrations: { directory: path.join(repoRoot, 'server', 'migrations') },
    seeds: { directory: path.join(repoRoot, 'server', 'seeds', 'dev') },
  });

  await adminKnex.migrate.latest();
  await adminKnex.seed.run();
  await adminKnex.destroy();

  return knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: appUser,
      password: appPassword,
      database: databaseName,
    },
    asyncStackTraces: true,
    pool: { min: 2, max: 20 },
  });
}

async function createTenant(db: Knex, name = 'Test Tenant'): Promise<string> {
  const tenantId = uuidv4();
  const now = new Date().toISOString();

  await tenantTable(db, tenantId, 'tenants').insert({
    tenant: tenantId,
    client_name: name,
    phone_number: '555-0100',
    email: `test-${tenantId.substring(0, 8)}@example.com`,
    created_at: now,
    updated_at: now,
    payment_platform_id: `test-platform-${tenantId.substring(0, 8)}`,
    payment_method_id: `test-method-${tenantId.substring(0, 8)}`,
    auth_service_id: `test-auth-${tenantId.substring(0, 8)}`,
    plan: 'pro',
  });

  return tenantId;
}

async function createUser(
  db: Knex,
  tenantId: string,
  options: {
    email?: string;
    username?: string;
    first_name?: string;
    last_name?: string;
    user_type?: 'client' | 'internal';
    is_inactive?: boolean;
    contact_id?: string;
    phone?: string;
    timezone?: string;
  } = {}
): Promise<string> {
  const userId = uuidv4();

  await tenantTable(db, tenantId, 'users').insert({
    user_id: userId,
    tenant: tenantId,
    username: options.username || `test.user.${userId}`,
    first_name: options.first_name || 'Test',
    last_name: options.last_name || 'User',
    email: options.email || `test.user.${userId}@example.com`,
    hashed_password: 'hashed_password_here',
    created_at: new Date(),
    two_factor_enabled: false,
    is_google_user: false,
    is_inactive: options.is_inactive ?? false,
    user_type: options.user_type || 'internal',
    contact_id: options.contact_id,
    phone: options.phone,
    timezone: options.timezone,
  });

  return userId;
}

async function createClient(
  db: Knex,
  tenantId: string,
  name = 'Test Client',
  options: Record<string, unknown> = {}
): Promise<string> {
  const clientId = uuidv4();
  const now = new Date().toISOString();

  await tenantTable(db, tenantId, 'clients').insert({
    client_id: clientId,
    client_name: name,
    tenant: tenantId,
    billing_cycle: options.billing_cycle || 'monthly',
    is_tax_exempt: options.is_tax_exempt ?? false,
    url: options.url || '',
    created_at: now,
    updated_at: now,
    is_inactive: options.is_inactive ?? false,
    client_type: options.client_type,
    tax_id_number: options.tax_id_number,
    notes: options.notes,
    notes_document_id: options.notes_document_id,
    properties: options.properties || {},
    payment_terms: options.payment_terms,
    credit_limit: options.credit_limit,
    preferred_payment_method: options.preferred_payment_method,
    auto_invoice: options.auto_invoice,
    invoice_delivery_method: options.invoice_delivery_method,
    region_code: options.region_code,
    tax_exemption_certificate: options.tax_exemption_certificate,
    timezone: options.timezone,
    invoice_template_id: options.invoice_template_id,
    billing_contact_id: options.billing_contact_id,
    billing_email: options.billing_email,
  });

  return clientId;
}

async function createClientLocation(
  db: Knex,
  clientId: string,
  tenantId: string,
  options: Record<string, unknown> = {}
): Promise<string> {
  const locationId = uuidv4();
  const now = new Date().toISOString();

  await tenantTable(db, tenantId, 'client_locations').insert({
    location_id: locationId,
    client_id: clientId,
    tenant: tenantId,
    address_line1: options.address_line1 || '123 Test St',
    address_line2: options.address_line2,
    city: options.city || 'Test City',
    state_province: options.state_province,
    postal_code: options.postal_code,
    country_code: options.country_code || 'US',
    country_name: options.country_name || 'United States',
    region_code: options.region_code || 'US-NY',
    location_name: options.location_name,
    phone: options.phone,
    is_default: options.is_default ?? false,
    is_active: options.is_active ?? true,
    created_at: now,
    updated_at: now,
  });

  return locationId;
}

const runtimeState = vi.hoisted(() => ({
  db: null as Knex | null,
  tenantId: '',
  actorUserId: '',
  deniedPermissions: new Set<string>(),
}));

vi.mock('../businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../businessOperations/shared')>();

  return {
    ...actual,
    withTenantTransaction: async (_ctx: any, fn: any) => {
      if (!runtimeState.db) {
        throw new Error('DB unavailable for test runtime state');
      }

      return runtimeState.db.transaction(async (trx) => {
        await trx.raw(`select set_config('app.current_tenant', ?, true)`, [runtimeState.tenantId]);
        return fn({
          tenantId: runtimeState.tenantId,
          actorUserId: runtimeState.actorUserId,
          trx,
        });
      });
    },
    requirePermission: async (ctx: any, _tx: any, permission: { resource: string; action: string }) => {
      const key = `${permission.resource}:${permission.action}`;
      if (!runtimeState.deniedPermissions.has(key)) return;
      throw {
        category: 'ActionError',
        code: 'PERMISSION_DENIED',
        message: `Missing permission ${key}`,
        details: { permission: key },
        nodePath: ctx?.stepPath ?? 'steps.client-action',
        at: new Date().toISOString(),
      };
    },
  };
});

import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerClientActions } from '../businessOperations/clients';

function getAction(actionId: string) {
  const action = getActionRegistryV2().get(actionId, 1);
  if (!action) throw new Error(`Missing action ${actionId}@1`);
  return action;
}

function actionCtx(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    runId: uuidv4(),
    stepPath: 'steps.client-action',
    idempotencyKey: uuidv4(),
    attempt: 1,
    nowIso: () => new Date().toISOString(),
    env: {},
    tenantId: runtimeState.tenantId,
    ...overrides,
  };
}

async function invokeAction(actionId: string, input: Record<string, unknown>, ctxOverrides: Record<string, unknown> = {}) {
  const action = getAction(actionId);
  const parsedInput = action.inputSchema.parse(input);
  return action.handler(parsedInput, actionCtx(ctxOverrides) as any);
}

async function getTicketStatusId(db: Knex, tenantId: string, actorUserId: string): Promise<string> {
  const existing = await tenantTable(db, tenantId, 'statuses')
    .where({ tenant: tenantId, status_type: 'ticket' })
    .orderBy('order_number', 'asc')
    .first();
  if (existing?.status_id) return existing.status_id;

  const [inserted] = await tenantTable(db, tenantId, 'statuses')
    .insert({
      tenant: tenantId,
      name: 'Open',
      status_type: 'ticket',
      order_number: 1,
      created_by: actorUserId,
      is_closed: false,
      is_default: true,
    })
    .returning('status_id');
  return inserted.status_id;
}

async function createTicketForClient(
  db: Knex,
  params: {
    tenantId: string;
    actorUserId: string;
    clientId: string;
    contactId?: string | null;
    locationId?: string | null;
    title?: string;
  }
): Promise<string> {
  const ticketId = uuidv4();
  const statusId = await getTicketStatusId(db, params.tenantId, params.actorUserId);

  await tenantTable(db, params.tenantId, 'tickets').insert({
    ticket_id: ticketId,
    tenant: params.tenantId,
    ticket_number: `WF-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    title: params.title ?? 'Workflow Test Ticket',
    status_id: statusId,
    client_id: params.clientId,
    entered_by: params.actorUserId,
    contact_name_id: params.contactId ?? null,
    location_id: params.locationId ?? null,
  });

  return ticketId;
}

async function createContactForClient(db: Knex, tenantId: string, clientId: string, fullName: string): Promise<string> {
  const contactId = uuidv4();
  await tenantTable(db, tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    full_name: fullName,
    client_id: clientId,
    email: `${contactId.slice(0, 8)}@example.com`,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    is_inactive: false,
  });
  return contactId;
}

async function getDefaultInteractionStatusId(db: Knex, tenantId: string, actorUserId: string): Promise<string> {
  const existing = await tenantTable(db, tenantId, 'statuses')
    .where({ tenant: tenantId, status_type: 'interaction', is_default: true })
    .first();
  if (existing?.status_id) return existing.status_id;

  const [created] = await tenantTable(db, tenantId, 'statuses')
    .insert({
      tenant: tenantId,
      name: 'Logged',
      status_type: 'interaction',
      order_number: 1,
      created_by: actorUserId,
      is_closed: false,
      is_default: true,
    })
    .returning('status_id');

  return created.status_id;
}

async function getAnyInteractionTypeId(db: Knex, tenantId: string): Promise<string> {
  const tenantType = await tenantTable(db, tenantId, 'interaction_types').where({ tenant: tenantId }).first();
  if (tenantType?.type_id) return tenantType.type_id;

  const systemType = await unscopedTable(db, 'system_interaction_types', 'global interaction type fallback for client workflow DB fixture')
    .first();
  if (!systemType?.type_id) {
    throw new Error('Expected at least one system_interaction_types row in seeded DB');
  }
  return systemType.type_id;
}

describe('client workflow runtime DB-backed action handlers', () => {
  let db: Knex;

  beforeAll(async () => {
    if (!getActionRegistryV2().get('clients.add_interaction', 1)) {
      registerClientActions();
    }

    db = await createTestDbConnection();
    runtimeState.db = db;
  }, 180000);

  beforeEach(async () => {
    const tenantId = await createTenant(db, `Workflow Client Runtime Test ${Date.now()}`);
    const actorUserId = await createUser(db, tenantId, {
      user_type: 'internal',
      first_name: 'Workflow',
      last_name: 'Actor',
    });

    runtimeState.tenantId = tenantId;
    runtimeState.actorUserId = actorUserId;
    runtimeState.deniedPermissions.clear();
  });

  afterAll(async () => {
    await db?.destroy();
    runtimeState.db = null;
  });

  it('clients.find matches active client locations by normalized exact phone within the current tenant', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Phone Match Client');
    const locationId = await createClientLocation(db, clientId, runtimeState.tenantId, {
      location_name: 'Phone Match HQ',
      phone: '+1 (555) 222-3333',
      is_default: true,
      is_active: true,
    });

    const otherTenantId = await createTenant(db, `Other Phone Tenant ${Date.now()}`);
    const otherClientId = await createClient(db, otherTenantId, 'Other Tenant Phone Client');
    await createClientLocation(db, otherClientId, otherTenantId, {
      location_name: 'Other Tenant HQ',
      phone: '+1 (555) 222-3333',
      is_default: true,
      is_active: true,
    });

    const result = await invokeAction('clients.find', {
      phone: '+1 555.222.3333',
    });

    expect(result.client.client_id).toBe(clientId);
    expect(result.client.client_name).toBe('Phone Match Client');
    expect(result.primary_contact).toBeNull();
    expect(result.matched_location).toEqual({
      location_id: locationId,
      location_name: 'Phone Match HQ',
      phone: '+1 (555) 222-3333',
    });
    expect(result.matched_count).toBe(1);
  });

  it('clients.find prefers a default location when multiple active locations match one phone', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Non Default Phone Client');
    const clientB = await createClient(db, runtimeState.tenantId, 'Default Phone Client');

    await createClientLocation(db, clientA, runtimeState.tenantId, {
      location_name: 'Branch',
      phone: '555-333-4444',
      is_default: false,
      is_active: true,
    });
    const defaultLocationId = await createClientLocation(db, clientB, runtimeState.tenantId, {
      location_name: 'Default HQ',
      phone: '(555) 333-4444',
      is_default: true,
      is_active: true,
    });

    const result = await invokeAction('clients.find', {
      phone: '5553334444',
    });

    expect(result.client.client_id).toBe(clientB);
    expect(result.matched_location.location_id).toBe(defaultLocationId);
    expect(result.matched_count).toBe(2);
  });

  it('clients.find counts distinct clients, not locations, in matched_count', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Multi Location Same Phone Client');
    const defaultLocationId = await createClientLocation(db, clientId, runtimeState.tenantId, {
      location_name: 'HQ',
      phone: '555-777-8888',
      is_default: true,
      is_active: true,
    });
    await createClientLocation(db, clientId, runtimeState.tenantId, {
      location_name: 'Billing Office',
      phone: '(555) 777-8888',
      is_default: false,
      is_active: true,
    });

    const result = await invokeAction('clients.find', {
      phone: '5557778888',
    });

    // One client listing the same number on two locations is an unambiguous
    // match; authors branching on matched_count > 1 must not see it as one.
    expect(result.client.client_id).toBe(clientId);
    expect(result.matched_location.location_id).toBe(defaultLocationId);
    expect(result.matched_count).toBe(1);
  });

  it('clients.find excludes inactive locations and applies on_not_found behavior for phone matches', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Inactive Location Client');
    await createClientLocation(db, clientId, runtimeState.tenantId, {
      location_name: 'Inactive HQ',
      phone: '555-444-5555',
      is_default: true,
      is_active: false,
    });

    const result = await invokeAction('clients.find', {
      phone: '5554445555',
      on_not_found: 'return_null',
    });

    expect(result).toMatchObject({
      client: null,
      primary_contact: null,
      matched_location: null,
      matched_count: 0,
    });

    await expect(
      invokeAction('clients.find', {
        phone: '5554445555',
        on_not_found: 'error',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', details: { matched_by: 'phone' } });
  });

  it('clients.find supports last7 phone matching and rejects too-short last7 input', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Last Seven Client');
    const locationId = await createClientLocation(db, clientId, runtimeState.tenantId, {
      location_name: 'Last Seven HQ',
      phone: '(212) 555-0199',
      is_default: true,
      is_active: true,
    });

    const result = await invokeAction('clients.find', {
      phone: '(646) 555-0199',
      phone_match: 'last7',
    });

    expect(result.client.client_id).toBe(clientId);
    expect(result.matched_location.location_id).toBe(locationId);
    expect(result.matched_count).toBe(1);

    await expect(
      invokeAction('clients.find', {
        phone: '555019',
        phone_match: 'last7',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'phone is invalid' });
  });

  it('T004: clients.create creates tenant-scoped client summary and initial tags; actionProvided idempotency uses actionProvidedKey fallback', async () => {
    const action = getAction('clients.create');
    const keyFromContext = action.idempotency.mode === 'actionProvided'
      ? action.idempotency.key({}, actionCtx({ runId: 'run-fixed', stepPath: 'steps.fixed' }) as any)
      : '';

    expect(action.idempotency.mode).toBe('actionProvided');
    expect(keyFromContext).toBe('run:run-fixed:steps.fixed');

    const result = await invokeAction('clients.create', {
      client_name: 'Workflow Created Client',
      tags: ['vip', 'automation'],
    });

    expect(result.client.client_id).toBeTruthy();
    expect(result.client.client_name).toBe('Workflow Created Client');
    expect(result.tags.map((tag: { tag_text: string }) => tag.tag_text).sort()).toEqual(['automation', 'vip']);

    const client = await tenantTable(db, runtimeState.tenantId, 'clients')
      .where({ tenant: runtimeState.tenantId, client_id: result.client.client_id })
      .first();
    expect(client).toBeTruthy();

    const mappings = await tagMappingsWithDefinitions(db, runtimeState.tenantId)
      .where({
        'tm.tenant': runtimeState.tenantId,
        'tm.tagged_type': 'client',
        'tm.tagged_id': result.client.client_id,
      })
      .select('td.tag_text');

    expect(mappings.map((row) => (row as unknown as { tag_text: string }).tag_text).sort()).toEqual(['automation', 'vip']);
  });

  it('creates and finds clients by the same definition after it is renamed', async () => {
    const seed = await invokeAction('clients.create', { client_name: 'Stable tag seed', tags: ['Client before rename'] });
    const tagId = seed.tags[0].tag_id;
    await tenantTable(db, runtimeState.tenantId, 'tag_definitions')
      .where({ tag_id: tagId }).update({ tag_text: 'Client after rename' });
    const tags = [{ tag_ids: { client: tagId } }];
    const created = await invokeAction('clients.create', { client_name: 'Stable tag target', tags });
    expect(created.tags[0]).toMatchObject({ tag_id: tagId, tag_text: 'Client after rename' });
    const result = await invokeAction('clients.search', { query: 'Stable tag target', filters: { tags } });
    expect(result.clients.map((client: { client_id: string }) => client.client_id)).toEqual([created.client.client_id]);
  });

  it('T005: clients.update applies patch and rejects cross-tenant client id as not found', async () => {
    const ownClientId = await createClient(db, runtimeState.tenantId, 'Own Client');

    const updated = await invokeAction('clients.update', {
      client_id: ownClientId,
      patch: {
        client_name: 'Own Client Updated',
        notes: 'Patched by workflow',
      },
    });

    expect(updated.client_after.client_name).toBe('Own Client Updated');
    expect(updated.changed_fields).toEqual(expect.arrayContaining(['client_name', 'notes']));
    expect(updated.changed_fields).not.toContain('properties');

    const otherTenantId = await createTenant(db, `Other Tenant ${Date.now()}`);
    const otherClientId = await createClient(db, otherTenantId, 'Other Client');

    await expect(
      invokeAction('clients.update', {
        client_id: otherClientId,
        patch: { client_name: 'Should Fail' },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('T006: clients.delete requires confirm=true, deletes a dependency-free client, blocks default client and dependency-backed client', async () => {
    const deletableClientId = await createClient(db, runtimeState.tenantId, 'Delete Me');
    await tenantTable(db, runtimeState.tenantId, 'client_invoice_copy_recipients').insert({
      tenant: runtimeState.tenantId, client_id: deletableClientId, email: 'accountant@example.com',
    });

    await expect(
      invokeAction('clients.delete', {
        client_id: deletableClientId,
        confirm: false,
      })
    ).rejects.toThrow();

    const deleted = await invokeAction('clients.delete', {
      client_id: deletableClientId,
      confirm: true,
    });

    expect(deleted).toEqual({ deleted: true, client_id: deletableClientId });
    const afterDelete = await tenantTable(db, runtimeState.tenantId, 'clients')
      .where({ tenant: runtimeState.tenantId, client_id: deletableClientId })
      .first();
    expect(afterDelete).toBeFalsy();
    expect(await tenantTable(db, runtimeState.tenantId, 'client_invoice_copy_recipients')
      .where({ client_id: deletableClientId })).toEqual([]);

    const defaultClientId = await createClient(db, runtimeState.tenantId, 'Default Client Guard');
    await tenantTable(db, runtimeState.tenantId, 'tenant_companies').insert({
      tenant: runtimeState.tenantId,
      client_id: defaultClientId,
      is_default: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    await expect(
      invokeAction('clients.delete', {
        client_id: defaultClientId,
        confirm: true,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const blockedClientId = await createClient(db, runtimeState.tenantId, 'Blocked Client');
    await createTicketForClient(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: blockedClientId,
      title: 'Dependency Ticket',
    });

    await expect(
      invokeAction('clients.delete', {
        client_id: blockedClientId,
        confirm: true,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('clients.delete takes the client\'s contact groups with it', async () => {
    const tenant = runtimeState.tenantId;
    const clientId = await createClient(db, tenant, 'Client With Group');
    const [{ group_id }] = await tenantTable(db, tenant, 'client_portal_visibility_groups')
      .insert({ tenant, client_id: clientId, name: 'Approvers' }).returning('group_id');

    await expect(invokeAction('clients.delete', { client_id: clientId, confirm: true })).resolves.toEqual({ deleted: true, client_id: clientId });

    expect(await tenantTable(db, tenant, 'client_portal_visibility_groups').where({ group_id }).first()).toBeUndefined();
  });

  it('T007: clients.duplicate copies safe fields/tags, copies locations only when requested, and does not copy contacts', async () => {
    const sourceClientId = await createClient(db, runtimeState.tenantId, 'Source Client', {
      billing_email: 'billing@example.com',
      notes: 'Source notes',
      url: 'https://example.com',
    });

    await invokeAction('clients.add_tag', { client_id: sourceClientId, tags: ['gold', 'managed'] });
    await createClientLocation(db, sourceClientId, runtimeState.tenantId, {
      location_name: 'HQ',
      city: 'Seattle',
      address_line1: '123 Main',
    } as any);
    await createContactForClient(db, runtimeState.tenantId, sourceClientId, 'Source Contact');

    const noLocations = await invokeAction('clients.duplicate', {
      source_client_id: sourceClientId,
      client_name: 'Source Clone No Locations',
      copy_tags: true,
      copy_locations: false,
    });

    expect(noLocations.duplicate_client.client_name).toBe('Source Clone No Locations');
    expect(noLocations.copied_tags).toBeGreaterThanOrEqual(2);
    expect(noLocations.copied_locations).toBe(0);

    const cloneIdA = noLocations.duplicate_client.client_id;
    const cloneALocations = await tenantTable(db, runtimeState.tenantId, 'client_locations')
      .where({ tenant: runtimeState.tenantId, client_id: cloneIdA });
    const cloneAContacts = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, client_id: cloneIdA });
    expect(cloneALocations.length).toBe(0);
    expect(cloneAContacts.length).toBe(0);

    const withLocations = await invokeAction('clients.duplicate', {
      source_client_id: sourceClientId,
      client_name: 'Source Clone With Locations',
      copy_tags: true,
      copy_locations: true,
    });

    const cloneIdB = withLocations.duplicate_client.client_id;
    const cloneBLocations = await tenantTable(db, runtimeState.tenantId, 'client_locations')
      .where({ tenant: runtimeState.tenantId, client_id: cloneIdB });
    const cloneBContacts = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, client_id: cloneIdB });

    expect(withLocations.copied_locations).toBeGreaterThanOrEqual(1);
    expect(cloneBLocations.length).toBeGreaterThanOrEqual(1);
    expect(cloneBContacts.length).toBe(0);

    const cloneTagTexts = await tagMappingsWithDefinitions(db, runtimeState.tenantId)
      .where({
        'tm.tenant': runtimeState.tenantId,
        'tm.tagged_type': 'client',
        'tm.tagged_id': cloneIdB,
      })
      .select('td.tag_text');

    expect(cloneTagTexts.map((row) => (row as unknown as { tag_text: string }).tag_text).sort()).toEqual(['gold', 'managed']);
  });

  it('T008: clients.add_tag creates missing definitions and no-ops duplicate mappings', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Tag Target');

    const first = await invokeAction('clients.add_tag', { client_id: clientId, tags: ['priority', 'managed'] });
    expect(first.added_count).toBe(2);
    expect(first.existing_count).toBe(0);

    const definition = first.added.find((tag: { tag_text: string }) => tag.tag_text === 'priority');
    await tenantTable(db, runtimeState.tenantId, 'tag_definitions').where({ tag_id: definition.tag_id })
      .update({ tag_text: 'escalated' });
    const second = await invokeAction('clients.add_tag', {
      client_id: clientId, tags: [{ tag_ids: { client: definition.tag_id } }],
    });
    expect(second.existing[0]).toMatchObject({ tag_id: definition.tag_id, tag_text: 'escalated' });
    expect(second.added_count).toBe(0);
    expect(second.existing_count).toBe(1);

    const mappings = await tagMappingsWithDefinitions(db, runtimeState.tenantId)
      .where({
        'tm.tenant': runtimeState.tenantId,
        'tm.tagged_type': 'client',
        'tm.tagged_id': clientId,
      })
      .select('td.tag_text');

    expect(mappings.map((row) => (row as unknown as { tag_text: string }).tag_text).sort()).toEqual(['escalated', 'managed']);
    expect(mappings.length).toBe(2);
  });

  it('T009/T010: clients.assign_to_ticket preserves omitted fields, supports explicit null clears, and rejects invalid contact/location ownership', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Client B');

    const contactA = await createContactForClient(db, runtimeState.tenantId, clientA, 'Contact A');
    const locationA = await createClientLocation(db, clientA, runtimeState.tenantId, {
      location_name: 'A-HQ',
      city: 'Austin',
    } as any);

    const ticketId = await createTicketForClient(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientA,
      contactId: contactA,
      locationId: locationA,
    });

    const preserved = await invokeAction('clients.assign_to_ticket', {
      client_id: clientB,
      ticket_id: ticketId,
    });

    expect(preserved.previous_client_id).toBe(clientA);
    expect(preserved.current_client_id).toBe(clientB);
    expect(preserved.previous_contact_id).toBe(contactA);
    // The requester belonged to the old client, so changing the client without naming one clears it.
    expect(preserved.current_contact_id).toBeNull();
    expect(preserved.previous_location_id).toBe(locationA);
    expect(preserved.current_location_id).toBe(locationA);

    const cleared = await invokeAction('clients.assign_to_ticket', {
      client_id: clientB,
      ticket_id: ticketId,
      contact_id: null,
      location_id: null,
    });

    expect(cleared.current_contact_id).toBeNull();
    expect(cleared.current_location_id).toBeNull();

    // One timeline entry per stamping write, from the workflow; the location reads as its name.
    const auditRows = await db('ticket_audit_logs')
      .where({ tenant: runtimeState.tenantId, ticket_id: ticketId })
      .orderBy('created_at', 'asc');
    expect(auditRows).toHaveLength(2);
    for (const row of auditRows) expect(row).toMatchObject({ actor_type: 'workflow', source: 'workflow' });
    // The client change also cleared the old requester, so the first entry carries both.
    expect(Object.keys(auditRows[0].changes).sort()).toEqual(['client_id', 'contact_name_id']);
    expect(Object.keys(auditRows[1].changes)).toEqual(['location_id']);
    expect(auditRows[1].changes.location_id.oldLabel).toBe('A-HQ');

    const invalidContact = await createContactForClient(db, runtimeState.tenantId, clientA, 'Wrong Contact');
    await expect(
      invokeAction('clients.assign_to_ticket', {
        client_id: clientB,
        ticket_id: ticketId,
        contact_id: invalidContact,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const invalidLocation = await createClientLocation(db, clientA, runtimeState.tenantId, {
      location_name: 'Wrong Location',
      city: 'Portland',
    } as any);

    await expect(
      invokeAction('clients.assign_to_ticket', {
        client_id: clientB,
        ticket_id: ticketId,
        location_id: invalidLocation,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('T011: clients.add_note creates notes document when missing and appends to existing document', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Note Target');

    const first = await invokeAction('clients.add_note', {
      client_id: clientId,
      body: 'First workflow note',
    });

    expect(first.created_document).toBe(true);
    expect(first.document_id).toBeTruthy();

    const second = await invokeAction('clients.add_note', {
      client_id: clientId,
      body: 'Second workflow note',
    });

    expect(second.created_document).toBe(false);
    expect(second.document_id).toBe(first.document_id);

    const contentRow = await tenantTable(db, runtimeState.tenantId, 'document_block_content')
      .where({ tenant: runtimeState.tenantId, document_id: first.document_id })
      .first();

    const blocks = typeof contentRow?.block_data === 'string' ? JSON.parse(contentRow.block_data) : contentRow?.block_data;
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks.length).toBeGreaterThanOrEqual(2);
  });

  it('T012: clients.add_interaction logs interaction, uses default status, validates contact/ticket relationships, and returns summary', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Interaction Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Interaction Client B');

    const contactA = await createContactForClient(db, runtimeState.tenantId, clientA, 'Interaction Contact');
    const ticketA = await createTicketForClient(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientA,
      contactId: contactA,
    });
    const ticketB = await createTicketForClient(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientB,
    });

    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    const defaultStatusId = await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId);

    const result = await invokeAction('clients.add_interaction', {
      client_id: clientA,
      type_id: typeId,
      title: 'Workflow Logged Interaction',
      contact_id: contactA,
      ticket_id: ticketA,
      notes: 'Call summary',
    });

    expect(result.client_id).toBe(clientA);
    expect(result.contact_id).toBe(contactA);
    expect(result.ticket_id).toBe(ticketA);
    expect(result.status_id).toBe(defaultStatusId);
    expect(result.user_id).toBe(runtimeState.actorUserId);

    const stored = await tenantTable(db, runtimeState.tenantId, 'interactions')
      .where({ tenant: runtimeState.tenantId, interaction_id: result.interaction_id })
      .first();
    expect(stored).toBeTruthy();

    await expect(
      invokeAction('clients.add_interaction', {
        client_id: clientA,
        type_id: typeId,
        title: 'Invalid Ticket Relationship',
        ticket_id: ticketB,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('T013: each mutating client action returns PERMISSION_DENIED when required permission is missing', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Permission Client');
    const targetClientId = await createClient(db, runtimeState.tenantId, 'Permission Target');
    const contactId = await createContactForClient(db, runtimeState.tenantId, clientId, 'Permission Contact');
    const locationId = await createClientLocation(db, clientId, runtimeState.tenantId, { location_name: 'Permission HQ' } as any);
    const ticketId = await createTicketForClient(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      contactId,
      locationId,
    });
    const interactionTypeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);

    const checks: Array<{ actionId: string; denied: string; input: Record<string, unknown> }> = [
      { actionId: 'clients.create', denied: 'client:create', input: { client_name: 'Denied Create' } },
      { actionId: 'clients.update', denied: 'client:update', input: { client_id: clientId, patch: { notes: 'Denied' } } },
      { actionId: 'clients.archive', denied: 'client:update', input: { client_id: clientId } },
      { actionId: 'clients.delete', denied: 'client:delete', input: { client_id: clientId, confirm: true } },
      {
        actionId: 'clients.duplicate',
        denied: 'client:read',
        input: { source_client_id: clientId, client_name: 'Denied Duplicate', copy_tags: true, copy_locations: false },
      },
      { actionId: 'clients.add_tag', denied: 'client:update', input: { client_id: clientId, tags: ['x'] } },
      {
        actionId: 'clients.assign_to_ticket',
        denied: 'client:read',
        input: { client_id: targetClientId, ticket_id: ticketId },
      },
      { actionId: 'clients.add_note', denied: 'client:update', input: { client_id: clientId, body: 'Denied note' } },
      {
        actionId: 'clients.add_interaction',
        denied: 'client:update',
        input: { client_id: clientId, type_id: interactionTypeId, title: 'Denied interaction' },
      },
    ];

    for (const check of checks) {
      runtimeState.deniedPermissions.clear();
      runtimeState.deniedPermissions.add(check.denied);
      await expect(invokeAction(check.actionId, check.input)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }

    runtimeState.deniedPermissions.clear();
  });

  it('T015: clients.archive sets inactive + deactivates contacts/client users and no-ops already inactive', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Archive Target');
    const contactId = await createContactForClient(db, runtimeState.tenantId, clientId, 'Client Contact');

    const clientUserId = await createUser(db, runtimeState.tenantId, {
      user_type: 'client',
      contact_id: contactId,
      is_inactive: false,
    });

    const first = await invokeAction('clients.archive', { client_id: clientId });
    expect(first.archived).toBe(true);
    expect(first.previous_is_inactive).toBe(false);
    expect(first.current_is_inactive).toBe(true);

    const archivedClient = await tenantTable(db, runtimeState.tenantId, 'clients')
      .where({ tenant: runtimeState.tenantId, client_id: clientId })
      .first();
    const archivedContact = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, contact_name_id: contactId })
      .first();
    const archivedClientUser = await tenantTable(db, runtimeState.tenantId, 'users')
      .where({ tenant: runtimeState.tenantId, user_id: clientUserId })
      .first();

    expect(Boolean(archivedClient?.is_inactive)).toBe(true);
    expect(Boolean(archivedContact?.is_inactive)).toBe(true);
    expect(Boolean(archivedClientUser?.is_inactive)).toBe(true);

    const second = await invokeAction('clients.archive', { client_id: clientId });
    expect(second.archived).toBe(false);
    expect(second.previous_is_inactive).toBe(true);
    expect(second.current_is_inactive).toBe(true);
  });
});
