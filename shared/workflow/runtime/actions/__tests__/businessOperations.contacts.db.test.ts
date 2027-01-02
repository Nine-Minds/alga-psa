import { insertTestAssets } from '../../../../test-utils/assetFixtures';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { knex, type Knex } from 'knex';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { getSecret } from '@alga-psa/core/secrets';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../../../../..');
const TEST_DB_NAME = 'test_database';
const PRODUCTION_DB_NAMES = new Set(['sebastian_prod', 'production', 'prod', 'server']);
const GLOBAL_FIXTURE_TENANT = '__workflow_contacts_db_test_global__';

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
  });

  return userId;
}

async function createClient(db: Knex, tenantId: string, name = 'Test Client'): Promise<string> {
  const clientId = uuidv4();
  const now = new Date().toISOString();

  await tenantTable(db, tenantId, 'clients').insert({
    client_id: clientId,
    client_name: name,
    tenant: tenantId,
    billing_cycle: 'monthly',
    is_tax_exempt: false,
    url: '',
    created_at: now,
    updated_at: now,
    is_inactive: false,
  });

  return clientId;
}

async function createContactRaw(
  db: Knex,
  tenantId: string,
  options: {
    full_name?: string;
    email?: string;
    client_id?: string | null;
    is_inactive?: boolean;
    notes_document_id?: string | null;
  } = {}
): Promise<string> {
  const contactId = uuidv4();
  const now = new Date().toISOString();

  await tenantTable(db, tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    full_name: options.full_name ?? `Contact ${contactId.slice(0, 6)}`,
    email: options.email ?? `${contactId.slice(0, 8)}@example.com`,
    client_id: options.client_id ?? null,
    is_inactive: options.is_inactive ?? false,
    notes_document_id: options.notes_document_id ?? null,
    primary_email_canonical_type: 'work',
    created_at: now,
    updated_at: now,
  });

  return contactId;
}

async function createTicketStatusId(db: Knex, tenantId: string, actorUserId: string): Promise<string> {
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

async function createTicket(
  db: Knex,
  params: {
    tenantId: string;
    actorUserId: string;
    clientId?: string | null;
    contactId?: string | null;
    title?: string;
  }
): Promise<string> {
  const ticketId = uuidv4();
  const statusId = await createTicketStatusId(db, params.tenantId, params.actorUserId);

  await tenantTable(db, params.tenantId, 'tickets').insert({
    ticket_id: ticketId,
    tenant: params.tenantId,
    ticket_number: `WF-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    title: params.title ?? 'Workflow Test Ticket',
    status_id: statusId,
    client_id: params.clientId ?? null,
    entered_by: params.actorUserId,
    contact_name_id: params.contactId ?? null,
  });

  return ticketId;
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

  const systemType = await unscopedTable(db, 'system_interaction_types', 'global interaction type fallback for contacts workflow DB fixture')
    .first();
  if (!systemType?.type_id) {
    throw new Error('Expected at least one system_interaction_types row in seeded DB');
  }
  return systemType.type_id;
}

const runtimeState = vi.hoisted(() => ({
  db: null as Knex | null,
  tenantId: '',
  actorUserId: '',
  deniedPermissions: new Set<string>(),
  publishedEvents: [] as Array<{ eventType: string; payload: Record<string, unknown>; idempotencyKey: string }>,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async (event: { eventType: string; payload: Record<string, unknown>; idempotencyKey: string }) => {
    runtimeState.publishedEvents.push(event);
  }),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

// The create command's RBAC step (`contact:create`) stands in for the same denied-permission set the mocked
// `requirePermission` below reads; its record-create scope step (bundles, kernel) runs for real.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    !runtimeState.deniedPermissions.has(`${resource}:${action}`),
}));

vi.mock('../businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../businessOperations/shared')>();

  return {
    ...actual,
    withTenantTransaction: async (_ctx: any, fn: any) => {
      if (!runtimeState.db) {
        throw new Error('DB unavailable for test runtime state');
      }

      // An owning withTransaction frame, as the real withTenantTransaction: the create command's after-commit
      // `contact.created` hook flushes only through it.
      return withTransaction(runtimeState.db, async (trx) => {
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
        nodePath: ctx?.stepPath ?? 'steps.contact-action',
        at: new Date().toISOString(),
      };
    },
  };
});

import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerContactActions } from '../businessOperations/contacts';
import { registerEmailWorkflowActionsV2 } from '../registerEmailWorkflowActions';

function getAction(actionId: string) {
  const action = getActionRegistryV2().get(actionId, 1);
  if (!action) throw new Error(`Missing action ${actionId}@1`);
  return action;
}

function actionCtx(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    runId: uuidv4(),
    stepPath: 'steps.contact-action',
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

describe('contact workflow runtime DB-backed action handlers', () => {
  let db: Knex;

  beforeAll(async () => {
    if (!getActionRegistryV2().get('contacts.move_to_client', 1)) {
      registerContactActions();
    }
    if (!getActionRegistryV2().get('create_or_find_contact', 1)) {
      registerEmailWorkflowActionsV2();
    }

    db = await createTestDbConnection();
    runtimeState.db = db;
  }, 180000);

  beforeEach(async () => {
    const tenantId = await createTenant(db, `Workflow Contact Runtime Test ${Date.now()}`);
    const actorUserId = await createUser(db, tenantId, {
      user_type: 'internal',
      first_name: 'Workflow',
      last_name: 'Actor',
    });

    runtimeState.tenantId = tenantId;
    runtimeState.actorUserId = actorUserId;
    runtimeState.deniedPermissions.clear();
    runtimeState.publishedEvents.length = 0;
  });

  afterAll(async () => {
    await db?.destroy();
    runtimeState.db = null;
  });

  it('T003: contacts.create creates scoped contact rows and returns compact output; duplicate email conflicts', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Create Client');
    const action = getAction('contacts.create');
    const keyFromContext = action.idempotency.mode === 'actionProvided'
      ? action.idempotency.key({}, actionCtx({ runId: 'run-fixed', stepPath: 'steps.fixed' }) as any)
      : '';

    expect(action.idempotency.mode).toBe('actionProvided');
    expect(keyFromContext).toBe('run:run-fixed:steps.fixed');

    const created = await invokeAction('contacts.create', {
      full_name: 'Created Contact',
      email: 'created.contact@example.com',
      client_id: clientId,
      role: 'Manager',
      notes: 'Created by workflow',
      phone_numbers: [{ phone_number: '555-0101', canonical_type: 'work', is_default: true }],
      additional_email_addresses: [{ email_address: 'created.contact+alt@example.com', canonical_type: 'personal' }],
    });

    expect(created.created).toBe(true);
    expect(created.contact.full_name).toBe('Created Contact');
    expect(created.contact.email).toBe('created.contact@example.com');
    expect(created.contact.client_id).toBe(clientId);

    const dbContact = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, contact_name_id: created.contact.contact_name_id })
      .first();
    expect(dbContact).toBeTruthy();

    const phones = await tenantTable(db, runtimeState.tenantId, 'contact_phone_numbers')
      .where({ tenant: runtimeState.tenantId, contact_name_id: created.contact.contact_name_id });
    expect(phones.length).toBe(1);

    const additionalEmails = await tenantTable(db, runtimeState.tenantId, 'contact_additional_email_addresses')
      .where({ tenant: runtimeState.tenantId, contact_name_id: created.contact.contact_name_id });
    expect(additionalEmails.length).toBe(1);

    await expect(
      invokeAction('contacts.create', {
        full_name: 'Duplicate Contact',
        email: 'created.contact@example.com',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('S4: create_or_find_contact runs the find-or-create command as the run actor: creates and finds in scope, refused out of scope', async () => {
    const adminId = runtimeState.actorUserId;
    const clientA = await createClient(db, runtimeState.tenantId, 'Email Scoped Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Email Scoped Client B');
    const restrictedId = await createUser(db, runtimeState.tenantId, { user_type: 'internal', first_name: 'Rita', last_name: 'Restricted' });

    const bundle = await createAuthorizationBundle(db, { tenant: runtimeState.tenantId, name: 'email-client-a-only', actorUserId: adminId });
    await upsertBundleRule(db, {
      tenant: runtimeState.tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'contact', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] }, actorUserId: adminId,
    });
    await publishBundleRevision(db as any, { tenant: runtimeState.tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant: runtimeState.tenantId, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });

    const contactRows = async (email: string) =>
      tenantTable(db, runtimeState.tenantId, 'contacts').where({ tenant: runtimeState.tenantId, email });

    // Restricted actor, in scope: created once (is_new), one CONTACT_CREATED, then found (is_new false) with no second event.
    runtimeState.actorUserId = restrictedId;
    const created = await invokeAction('create_or_find_contact', { email: 'Sender@Example.com', name: 'Sender Person', client_id: clientA, phone: '555-0100', title: 'Buyer' });
    expect(created).toMatchObject({ success: true, contact: { email: 'sender@example.com', name: 'Sender Person', client_id: clientA, phone: '555-0100', title: 'Buyer', is_new: true } });
    expect(await contactRows('sender@example.com')).toHaveLength(1);
    expect(runtimeState.publishedEvents.filter((e) => e.eventType === 'CONTACT_CREATED')).toHaveLength(1);

    runtimeState.publishedEvents.length = 0;
    const found = await invokeAction('create_or_find_contact', { email: 'sender@example.com', client_id: clientA });
    expect(found).toMatchObject({ success: true, contact: { id: created.contact.id, is_new: false } });
    expect(runtimeState.publishedEvents.filter((e) => e.eventType === 'CONTACT_CREATED')).toHaveLength(0);

    // Restricted actor, out-of-scope client: refused, no contact, no event.
    const refused = await invokeAction('create_or_find_contact', { email: 'outside@example.com', client_id: clientB });
    expect(refused).toMatchObject({ success: false, message: expect.stringMatching(/^Permission denied/) });
    expect(JSON.stringify(refused)).not.toContain('Email Scoped Client B');
    expect(await contactRows('outside@example.com')).toHaveLength(0);
    expect(runtimeState.publishedEvents.filter((e) => e.eventType === 'CONTACT_CREATED')).toHaveLength(0);

    // An actor without contact:create is refused everywhere.
    runtimeState.actorUserId = adminId;
    runtimeState.deniedPermissions.add('contact:create');
    const denied = await invokeAction('create_or_find_contact', { email: 'denied@example.com', client_id: clientA });
    expect(denied).toMatchObject({ success: false, message: expect.stringMatching(/^Permission denied/) });
    expect(await contactRows('denied@example.com')).toHaveLength(0);

    // Unrestricted actor creates in client B as before.
    runtimeState.deniedPermissions.clear();
    const adminCreated = await invokeAction('create_or_find_contact', { email: 'inb@example.com', client_id: clientB });
    expect(adminCreated).toMatchObject({ success: true, contact: { client_id: clientB, is_new: true } });
  });

  it('S4: contacts.create / contacts.duplicate run the create command: a bundle-restricted actor creates in scope and is refused out of scope', async () => {
    const adminId = runtimeState.actorUserId;
    const clientA = await createClient(db, runtimeState.tenantId, 'Scoped Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Scoped Client B');
    const restrictedId = await createUser(db, runtimeState.tenantId, { user_type: 'internal', first_name: 'Rita', last_name: 'Restricted' });
    const sourceB = await createContactRaw(db, runtimeState.tenantId, { client_id: clientB });
    await createContactRaw(db, runtimeState.tenantId, { client_id: clientB, email: 'held.by.b@example.com' });

    // A published assignment, so the record-create fast path cannot skip the check.
    const bundle = await createAuthorizationBundle(db, { tenant: runtimeState.tenantId, name: 'client-a-only', actorUserId: adminId });
    await upsertBundleRule(db, {
      tenant: runtimeState.tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'contact', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] }, actorUserId: adminId,
    });
    await publishBundleRevision(db as any, { tenant: runtimeState.tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant: runtimeState.tenantId, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });

    const contactRows = async (email: string) =>
      tenantTable(db, runtimeState.tenantId, 'contacts').where({ tenant: runtimeState.tenantId, email });

    runtimeState.actorUserId = restrictedId;

    // In scope: created, and exactly one CONTACT_CREATED goes out (the command's; the action publishes none of its own).
    const created = await invokeAction('contacts.create', { full_name: 'In Scope', email: 'in.scope@example.com', client_id: clientA });
    expect(created.created).toBe(true);
    expect(await contactRows('in.scope@example.com')).toHaveLength(1);
    const createdEvents = runtimeState.publishedEvents.filter((e) => e.eventType === 'CONTACT_CREATED');
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0].payload.contactId).toBe(created.contact.contact_name_id);
    expect(createdEvents[0].idempotencyKey).toBe(`contact_created:${created.contact.contact_name_id}`);

    // Out of scope (client B) and no client: refused as PERMISSION_DENIED, no row, no event, nothing about client B.
    runtimeState.publishedEvents.length = 0;
    for (const input of [
      { full_name: 'Out Of Scope', email: 'out.of.scope@example.com', client_id: clientB },
      { full_name: 'No Client', email: 'no.client@example.com' },
    ]) {
      const refusal = await invokeAction('contacts.create', input).catch((e) => e);
      expect(refusal).toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(JSON.stringify(refusal)).not.toContain('Scoped Client B');
      expect(await contactRows(input.email)).toHaveLength(0);
    }

    // The scope refusal wins over the duplicate check: an address held in client B is not reported as in use.
    const overHolder = await invokeAction('contacts.create', { full_name: 'Probe', email: 'held.by.b@example.com', client_id: clientB }).catch((e) => e);
    expect(overHolder).toMatchObject({ code: 'PERMISSION_DENIED' });

    // In scope, but the address is held by a contact the actor cannot read: the generic in-use conflict, no client named.
    const probe = await invokeAction('contacts.create', { full_name: 'Probe', email: 'held.by.b@example.com', client_id: clientA }).catch((e) => e);
    expect(probe).toMatchObject({ code: 'CONFLICT', message: 'EMAIL_EXISTS: This email address is already in use' });
    expect(JSON.stringify(probe)).not.toContain('Scoped Client B');
    expect(await contactRows('held.by.b@example.com')).toHaveLength(1);

    // duplicate: target client B is refused, target client A succeeds with one event. (Source reads are not narrowed by this action.)
    const dupRefused = await invokeAction('contacts.duplicate', { source_contact_id: sourceB, email: 'dup.b@example.com', target_client_id: clientB }).catch((e) => e);
    expect(dupRefused).toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await contactRows('dup.b@example.com')).toHaveLength(0);
    expect(runtimeState.publishedEvents.filter((e) => e.eventType === 'CONTACT_CREATED')).toHaveLength(0);

    const dupOk = await invokeAction('contacts.duplicate', { source_contact_id: sourceB, email: 'dup.a@example.com', target_client_id: clientA });
    expect(await contactRows('dup.a@example.com')).toHaveLength(1);
    const dupEvents = runtimeState.publishedEvents.filter((e) => e.eventType === 'CONTACT_CREATED');
    expect(dupEvents).toHaveLength(1);
    expect(dupEvents[0].payload.contactId).toBe(dupOk.duplicate_contact.contact_name_id);
  }, 120_000);

  it('T004: contacts.update patches supplied fields, preserves omitted fields, returns before/after and enforces model email rules', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Update Client');
    const contactId = await invokeAction('contacts.create', {
      full_name: 'Update Target',
      email: 'update.target@example.com',
      client_id: clientId,
      role: 'Initial',
      notes: 'Initial Notes',
      phone_numbers: [{ phone_number: '555-0102', canonical_type: 'work', is_default: true }],
      additional_email_addresses: [{ email_address: 'update.target+alt@example.com', canonical_type: 'personal' }],
    }).then((result) => result.contact.contact_name_id as string);

    const updated = await invokeAction('contacts.update', {
      contact_id: contactId,
      patch: {
        full_name: 'Updated Name',
        role: 'Updated Role',
      },
    });

    expect(updated.contact_before.contact_name_id).toBe(contactId);
    expect(updated.contact_after.full_name).toBe('Updated Name');
    expect(updated.changed_fields).toEqual(expect.arrayContaining(['full_name', 'role']));

    const stored = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, contact_name_id: contactId })
      .first();
    expect(stored.email).toBe('update.target@example.com');
    expect(stored.notes).toBe('Initial Notes');

    const cleared = await invokeAction('contacts.update', {
      contact_id: contactId,
      patch: {
        role: null,
        notes: null,
      },
    });
    expect(cleared.changed_fields).toEqual(expect.arrayContaining(['role', 'notes']));

    const clearedStored = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, contact_name_id: contactId })
      .first();
    expect(clearedStored.role).toBeNull();
    expect(clearedStored.notes).toBeNull();

    await expect(
      invokeAction('contacts.update', {
        contact_id: contactId,
        patch: {
          email: null,
        },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // A bare primary email change (a correction, not a promotion) now succeeds: the
    // new address replaces the primary and the old one is dropped rather than refused.
    const corrected = await invokeAction('contacts.update', {
      contact_id: contactId,
      patch: {
        email: 'new.primary@example.com',
      },
    });
    expect(corrected.contact_after.email).toBe('new.primary@example.com');
    expect(corrected.changed_fields).toEqual(expect.arrayContaining(['email']));

    const correctedStored = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, contact_name_id: contactId })
      .first();
    expect(correctedStored.email).toBe('new.primary@example.com');

    const additionalEmailsAfterCorrection = await tenantTable(
      db,
      runtimeState.tenantId,
      'contact_additional_email_addresses'
    ).where({ tenant: runtimeState.tenantId, contact_name_id: contactId });
    expect(additionalEmailsAfterCorrection.map((row: any) => row.email_address)).toEqual([
      'update.target+alt@example.com',
    ]);
  });

  it('T005: contacts.add_to_client assigns unassigned contacts, no-ops on same client, and conflicts on other client', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Client B');
    const contactId = await createContactRaw(db, runtimeState.tenantId, { client_id: null });

    const assigned = await invokeAction('contacts.add_to_client', {
      contact_id: contactId,
      client_id: clientA,
    });

    expect(assigned.previous_client_id).toBeNull();
    expect(assigned.current_client_id).toBe(clientA);
    expect(assigned.noop).toBe(false);

    const noop = await invokeAction('contacts.add_to_client', {
      contact_id: contactId,
      client_id: clientA,
    });
    expect(noop.noop).toBe(true);

    await expect(
      invokeAction('contacts.add_to_client', {
        contact_id: contactId,
        client_id: clientB,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('contacts.add_to_client, move_to_client and delete leave no invoice copy recipient behind', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Copies A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Copies B');
    const copies = (contactId: string) =>
      tenantTable(db, runtimeState.tenantId, 'client_invoice_copy_recipients').where({ contact_name_id: contactId });
    const addCopy = (contactId: string, clientId: string) => copies(contactId).insert({
      tenant: runtimeState.tenantId, client_id: clientId, contact_name_id: contactId,
    });

    const moving = await createContactRaw(db, runtimeState.tenantId, { client_id: clientA });
    await addCopy(moving, clientA);
    await invokeAction('contacts.move_to_client', { contact_id: moving, target_client_id: clientB });
    expect(await copies(moving)).toEqual([]);

    await addCopy(moving, clientB);
    await invokeAction('contacts.delete', { contact_id: moving, confirm: true });
    expect(await copies(moving)).toEqual([]);

    // A row left on a contact that has no client yet does not survive joining one.
    const unassigned = await createContactRaw(db, runtimeState.tenantId, { client_id: null });
    await addCopy(unassigned, clientA);
    await invokeAction('contacts.add_to_client', { contact_id: unassigned, client_id: clientB });
    expect(await copies(unassigned)).toEqual([]);
  });

  it('T006: contacts.move_to_client moves contact, no-ops when repeated, and enforces expected_current_client_id', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Client B');
    const contactId = await createContactRaw(db, runtimeState.tenantId, { client_id: clientA });

    const moved = await invokeAction('contacts.move_to_client', {
      contact_id: contactId,
      target_client_id: clientB,
      expected_current_client_id: clientA,
    });
    expect(moved.previous_client_id).toBe(clientA);
    expect(moved.current_client_id).toBe(clientB);
    expect(moved.noop).toBe(false);

    const noop = await invokeAction('contacts.move_to_client', {
      contact_id: contactId,
      target_client_id: clientB,
    });
    expect(noop.noop).toBe(true);

    await expect(
      invokeAction('contacts.move_to_client', {
        contact_id: contactId,
        target_client_id: clientA,
        expected_current_client_id: clientA,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it.each([
    ['contacts.move_to_client', true, (contact_id: string, target_client_id: string) => ({ contact_id, target_client_id })],
    ['contacts.update', true, (contact_id: string, client_id: string) => ({ contact_id, patch: { client_id } })],
    ['contacts.add_to_client', false, (contact_id: string, client_id: string) => ({ contact_id, client_id })],
  ])('%s takes the contact out of its contact group and records it', async (actionId, hadClient, input) => {
    const tenant = runtimeState.tenantId;
    const clientA = await createClient(db, tenant, 'Group Client A');
    const clientB = await createClient(db, tenant, 'Group Client B');
    const group_id = uuidv4();
    await db('client_portal_visibility_groups').insert({ tenant, group_id, client_id: clientA, name: 'Approvers' });
    const contactId = await createContactRaw(db, tenant, { client_id: hadClient ? clientA : null });
    await db('client_portal_visibility_group_contacts').insert({ tenant, group_id, contact_name_id: contactId });

    await invokeAction(actionId, input(contactId, clientB));

    expect(await db('contacts').where({ tenant, contact_name_id: contactId }).first('client_id'))
      .toEqual({ client_id: clientB });
    expect(await db('client_portal_visibility_group_contacts').where({ tenant, contact_name_id: contactId })).toEqual([]);
    expect(await db('audit_logs').where({ tenant, record_id: contactId, operation: 'contact_group_removed_on_client_change' }).first())
      .toMatchObject({ user_id: runtimeState.actorUserId, details: { group_names: ['Approvers'], source: 'workflow' } });
  });

  it('T007: contacts.assign_to_ticket updates only contact_name_id and enforces client relationship', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Ticket Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Ticket Client B');

    const contactA = await createContactRaw(db, runtimeState.tenantId, { client_id: clientA });
    const contactB = await createContactRaw(db, runtimeState.tenantId, { client_id: clientB });

    const ticketWithClient = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientA,
      contactId: null,
    });

    const assigned = await invokeAction('contacts.assign_to_ticket', {
      ticket_id: ticketWithClient,
      contact_id: contactA,
    });
    expect(assigned.previous_contact_id).toBeNull();
    expect(assigned.current_contact_id).toBe(contactA);

    // The stamp and the timeline entry go together: exactly one entry, from the workflow.
    const auditRows = await tenantTable(db, runtimeState.tenantId, 'ticket_audit_logs')
      .where({ tenant: runtimeState.tenantId, ticket_id: ticketWithClient });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({ actor_type: 'workflow', source: 'workflow', event_type: 'TICKET_UPDATED' });
    expect(JSON.parse(JSON.stringify(auditRows[0].changes)).contact_name_id.new).toBe(contactA);
    const stamped = await tenantTable(db, runtimeState.tenantId, 'tickets')
      .where({ tenant: runtimeState.tenantId, ticket_id: ticketWithClient }).first('updated_at');
    expect(Math.abs(new Date(stamped.updated_at).getTime() - new Date(auditRows[0].occurred_at).getTime())).toBeLessThan(5000);

    await expect(
      invokeAction('contacts.assign_to_ticket', {
        ticket_id: ticketWithClient,
        contact_id: contactB,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const ticketAfter = await tenantTable(db, runtimeState.tenantId, 'tickets')
      .where({ tenant: runtimeState.tenantId, ticket_id: ticketWithClient })
      .first();
    expect(ticketAfter.contact_name_id).toBe(contactA);
    expect(ticketAfter.client_id).toBe(clientA);
  });

  it('T008: contacts.add_tag creates/reuses definitions and mappings and remains idempotent', async () => {
    const contactId = await createContactRaw(db, runtimeState.tenantId, { client_id: null, full_name: 'Stable Search Contact' });

    const first = await invokeAction('contacts.add_tag', {
      contact_id: contactId,
      tags: ['priority', 'managed'],
    });
    expect(first.added_count).toBe(2);
    expect(first.existing_count).toBe(0);

    const definition = first.added.find((tag: { tag_text: string }) => tag.tag_text === 'priority');
    await tenantTable(db, runtimeState.tenantId, 'tag_definitions').where({ tag_id: definition.tag_id })
      .update({ tag_text: 'escalated' });
    const tags = [{ tag_ids: { contact: definition.tag_id } }];
    const second = await invokeAction('contacts.add_tag', {
      contact_id: contactId,
      tags,
    });
    expect(second.added_count).toBe(0);
    expect(second.existing_count).toBe(1);

    const mappings = await tagMappingsWithDefinitions(db, runtimeState.tenantId)
      .where({
        'tm.tenant': runtimeState.tenantId,
        'tm.tagged_type': 'contact',
        'tm.tagged_id': contactId,
      })
      .select('td.tag_text');

    expect(mappings.map((row) => (row as unknown as { tag_text: string }).tag_text).sort()).toEqual(['escalated', 'managed']);
    expect(mappings.length).toBe(2);
    const search = await invokeAction('contacts.search', { query: 'Stable Search', filters: { tags } });
    expect(search.total).toBe(1);
    expect(search.contacts[0].contact_name_id).toBe(contactId);
    const legacy = await invokeAction('contacts.search', {
      query: 'Stable Search', filters: { tags: ['escalated'] },
    });
    expect(legacy.contacts[0].contact_name_id).toBe(contactId);

    // "Delete all" removes a definition that saved steps still refer to: writes skip it, searches match nothing.
    await tenantTable(db, runtimeState.tenantId, 'tag_mappings').where({ tag_id: definition.tag_id }).del();
    await tenantTable(db, runtimeState.tenantId, 'tag_definitions').where({ tag_id: definition.tag_id }).del();
    expect(await invokeAction('contacts.add_tag', { contact_id: contactId, tags }))
      .toMatchObject({ added_count: 0, existing_count: 0 });
    expect(await invokeAction('contacts.search', { query: 'Stable Search', filters: { tags } })).toMatchObject({ total: 0 });
  });

  it('contacts.create writes the definition ID supplied before a rename', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Tag reference client');
    const contactId = await createContactRaw(db, runtimeState.tenantId, { client_id: clientId });
    const seed = await invokeAction('contacts.add_tag', { contact_id: contactId, tags: ['Contact before rename'] });
    const tagId = seed.added[0].tag_id;
    await tenantTable(db, runtimeState.tenantId, 'tag_definitions')
      .where({ tag_id: tagId }).update({ tag_text: 'Contact after rename' });
    const created = await invokeAction('contacts.create', {
      full_name: 'Stable contact tag', email: 'stable-tags@example.com', client_id: clientId,
      tags: [{ tag_ids: { contact: tagId } }],
    });
    const mappings = await tenantTable(db, runtimeState.tenantId, 'tag_mappings')
      .where({ tagged_id: created.contact.contact_name_id, tagged_type: 'contact' });
    expect(mappings.map((mapping) => mapping.tag_id)).toEqual([tagId]);
  });

  it('T009: contacts.duplicate requires new email, supports overrides and tag copy, and excludes historical relationships', async () => {
    const sourceClient = await createClient(db, runtimeState.tenantId, 'Source Client');
    const targetClient = await createClient(db, runtimeState.tenantId, 'Target Client');
    const sourceContact = await invokeAction('contacts.create', {
      full_name: 'Source Contact',
      email: 'source.contact@example.com',
      client_id: sourceClient,
      role: 'Source Role',
      notes: 'Source Notes',
      phone_numbers: [{ phone_number: '555-0110', canonical_type: 'work', is_default: true }],
      additional_email_addresses: [{ email_address: 'source.contact+alt@example.com', canonical_type: 'personal' }],
    }).then((result) => result.contact.contact_name_id as string);

    await invokeAction('contacts.add_tag', {
      contact_id: sourceContact,
      tags: ['vip', 'imported'],
    });

    const sourceTicket = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: sourceClient,
      contactId: sourceContact,
    });

    await tenantTable(db, runtimeState.tenantId, 'interactions').insert({
      tenant: runtimeState.tenantId,
      interaction_id: uuidv4(),
      type_id: await getAnyInteractionTypeId(db, runtimeState.tenantId),
      contact_name_id: sourceContact,
      client_id: sourceClient,
      user_id: runtimeState.actorUserId,
      ticket_id: sourceTicket,
      title: 'Source Interaction',
      notes: 'Source interaction notes',
      interaction_date: new Date().toISOString(),
      start_time: new Date().toISOString(),
      end_time: new Date().toISOString(),
      duration: 0,
      status_id: await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId),
    });

    const duplicate = await invokeAction('contacts.duplicate', {
      source_contact_id: sourceContact,
      email: 'duplicate.contact@example.com',
      full_name: 'Duplicate Contact',
      target_client_id: targetClient,
      copy_tags: true,
    });

    expect(duplicate.source_contact.contact_name_id).toBe(sourceContact);
    expect(duplicate.duplicate_contact.full_name).toBe('Duplicate Contact');
    expect(duplicate.duplicate_contact.client_id).toBe(targetClient);
    expect(duplicate.copied_tags).toBeGreaterThanOrEqual(2);

    const duplicatedId = duplicate.duplicate_contact.contact_name_id;
    const duplicatedTickets = await tenantTable(db, runtimeState.tenantId, 'tickets')
      .where({ tenant: runtimeState.tenantId, contact_name_id: duplicatedId });
    const duplicatedInteractions = await tenantTable(db, runtimeState.tenantId, 'interactions')
      .where({ tenant: runtimeState.tenantId, contact_name_id: duplicatedId });
    expect(duplicatedTickets.length).toBe(0);
    expect(duplicatedInteractions.length).toBe(0);

    await expect(
      invokeAction('contacts.duplicate', {
        source_contact_id: sourceContact,
        email: 'source.contact@example.com',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('T010: contacts.add_note creates and appends notes document without creating interaction rows', async () => {
    const contactId = await createContactRaw(db, runtimeState.tenantId, { client_id: null });

    const first = await invokeAction('contacts.add_note', {
      contact_id: contactId,
      body: 'First workflow note',
    });
    expect(first.created_document).toBe(true);

    const second = await invokeAction('contacts.add_note', {
      contact_id: contactId,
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

    const interactions = await tenantTable(db, runtimeState.tenantId, 'interactions')
      .where({ tenant: runtimeState.tenantId, contact_name_id: contactId })
      .select('interaction_id');
    expect(interactions.length).toBe(0);
  });

  it('T011: contacts.add_interaction uses contact-derived client, default status, actor ownership, and ticket validation', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Interaction A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Interaction B');
    const contact = await createContactRaw(db, runtimeState.tenantId, { client_id: clientA });

    const ticketA = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientA,
      contactId: contact,
    });
    const ticketB = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientB,
    });

    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    const defaultStatusId = await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId);

    const result = await invokeAction('contacts.add_interaction', {
      contact_id: contact,
      interaction_type_id: typeId,
      title: 'Workflow Interaction',
      ticket_id: ticketA,
      notes: 'Logged from workflow',
    });

    expect(result.contact_id).toBe(contact);
    expect(result.client_id).toBe(clientA);
    expect(result.ticket_id).toBe(ticketA);
    expect(result.status_id).toBe(defaultStatusId);
    expect(result.user_id).toBe(runtimeState.actorUserId);

    await expect(
      invokeAction('contacts.add_interaction', {
        contact_id: contact,
        interaction_type_id: typeId,
        title: 'Invalid Ticket',
        ticket_id: ticketB,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('T012: contacts.delete requires confirm, supports return_false, hard-deletes eligible contacts, and returns dependency conflicts', async () => {
    const deletableContact = await createContactRaw(db, runtimeState.tenantId, { client_id: null });

    await expect(
      invokeAction('contacts.delete', {
        contact_id: deletableContact,
        confirm: false,
      })
    ).rejects.toThrow();

    const deleted = await invokeAction('contacts.delete', {
      contact_id: deletableContact,
      confirm: true,
    });
    expect(deleted).toEqual({ deleted: true, contact_id: deletableContact });

    const deletedRow = await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ tenant: runtimeState.tenantId, contact_name_id: deletableContact })
      .first();
    expect(deletedRow).toBeFalsy();

    const missingResult = await invokeAction('contacts.delete', {
      contact_id: uuidv4(),
      confirm: true,
      on_not_found: 'return_false',
    });
    expect(missingResult.deleted).toBe(false);

    const blockedClient = await createClient(db, runtimeState.tenantId, 'Blocked Client');
    const blockedContact = await createContactRaw(db, runtimeState.tenantId, { client_id: blockedClient });
    await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: blockedClient,
      contactId: blockedContact,
    });

    await expect(
      invokeAction('contacts.delete', {
        contact_id: blockedContact,
        confirm: true,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('contacts.delete clears reports-to and asset assignment references to the deleted contact', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Manager Delete Client');
    const managerId = await createContactRaw(db, runtimeState.tenantId, { client_id: clientId });
    const reportId = await createContactRaw(db, runtimeState.tenantId, { client_id: clientId });
    await tenantTable(db, runtimeState.tenantId, 'contacts')
      .where({ contact_name_id: reportId })
      .update({ manager_contact_id: managerId });
    const assetId = uuidv4();
    await insertTestAssets(db, {
      tenant: runtimeState.tenantId,
      asset_id: assetId,
      client_id: clientId,
      asset_type: 'server',
      asset_tag: `DEL-${assetId}`,
      name: 'Managed asset',
      status: 'active',
      contact_name_id: managerId,
    });

    const result = await invokeAction('contacts.delete', { contact_id: managerId, confirm: true });
    expect(result).toEqual({ deleted: true, contact_id: managerId });

    expect(await tenantTable(db, runtimeState.tenantId, 'contacts').where({ contact_name_id: managerId }).first()).toBeFalsy();
    const report = await tenantTable(db, runtimeState.tenantId, 'contacts').where({ contact_name_id: reportId }).first();
    expect(report).toBeTruthy();
    expect(report.manager_contact_id).toBeNull();
    const asset = await tenantTable(db, runtimeState.tenantId, 'assets').where({ asset_id: assetId }).first();
    expect(asset).toBeTruthy();
    expect(asset.contact_name_id).toBeNull();
  });

  it('T013: each mutating contacts action enforces required permissions', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Perm Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Perm Client B');
    const contactA = await createContactRaw(db, runtimeState.tenantId, { client_id: clientA });
    const ticketA = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientA,
      contactId: contactA,
    });
    const interactionTypeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);

    const checks: Array<{ actionId: string; denied: string; input: Record<string, unknown> }> = [
      { actionId: 'contacts.create', denied: 'contact:create', input: { full_name: 'Denied', email: 'denied@example.com' } },
      { actionId: 'contacts.update', denied: 'contact:update', input: { contact_id: contactA, patch: { full_name: 'Denied' } } },
      { actionId: 'contacts.deactivate', denied: 'contact:update', input: { contact_id: contactA } },
      { actionId: 'contacts.delete', denied: 'contact:delete', input: { contact_id: contactA, confirm: true } },
      {
        actionId: 'contacts.duplicate',
        denied: 'contact:read',
        input: { source_contact_id: contactA, email: 'dup.denied@example.com' },
      },
      { actionId: 'contacts.add_tag', denied: 'contact:update', input: { contact_id: contactA, tags: ['x'] } },
      {
        actionId: 'contacts.assign_to_ticket',
        denied: 'ticket:update',
        input: { contact_id: contactA, ticket_id: ticketA },
      },
      { actionId: 'contacts.add_note', denied: 'contact:update', input: { contact_id: contactA, body: 'Denied note' } },
      {
        actionId: 'contacts.add_interaction',
        denied: 'contact:update',
        input: { contact_id: contactA, interaction_type_id: interactionTypeId, title: 'Denied interaction' },
      },
      {
        actionId: 'contacts.add_to_client',
        denied: 'contact:update',
        input: { contact_id: contactA, client_id: clientB },
      },
      {
        actionId: 'contacts.move_to_client',
        denied: 'contact:update',
        input: { contact_id: contactA, target_client_id: clientB },
      },
    ];

    for (const check of checks) {
      runtimeState.deniedPermissions.clear();
      runtimeState.deniedPermissions.add(check.denied);
      await expect(invokeAction(check.actionId, check.input)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }

    runtimeState.deniedPermissions.clear();
  });

  it('T014: side-effectful contacts actions write audits and create/update/deactivate publish contact events', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Audit Client A');
    const clientB = await createClient(db, runtimeState.tenantId, 'Audit Client B');

    const created = await invokeAction('contacts.create', {
      full_name: 'Audit Contact',
      email: 'audit.contact@example.com',
      client_id: clientA,
    });

    const contactId = created.contact.contact_name_id as string;

    await invokeAction('contacts.update', {
      contact_id: contactId,
      patch: { full_name: 'Audit Contact Updated' },
    });

    await invokeAction('contacts.add_tag', { contact_id: contactId, tags: ['audit-tag'] });

    const unreferencedId = (await invokeAction('contacts.create', {
      full_name: 'Unreferenced Contact',
      email: 'unreferenced.contact@example.com',
    })).contact.contact_name_id as string;

    const ticket = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId: clientA,
      contactId: null,
    });

    await invokeAction('contacts.assign_to_ticket', { contact_id: contactId, ticket_id: ticket });
    await invokeAction('contacts.add_note', { contact_id: contactId, body: 'Audit note body' });

    await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId);

    await invokeAction('contacts.add_interaction', {
      contact_id: contactId,
      interaction_type_id: await getAnyInteractionTypeId(db, runtimeState.tenantId),
      title: 'Audit interaction',
    });

    // The contact is now a ticket's requester, so the move rule refuses and nothing changes.
    await expect(invokeAction('contacts.move_to_client', {
      contact_id: contactId,
      target_client_id: clientB,
      expected_current_client_id: clientA,
    })).rejects.toThrow(/still referenced by client records/);
    await expect(invokeAction('contacts.add_to_client', { contact_id: unreferencedId, client_id: clientA }))
      .resolves.toMatchObject({ current_client_id: clientA });
    await invokeAction('contacts.move_to_client', {
      contact_id: unreferencedId,
      target_client_id: clientB,
      expected_current_client_id: clientA,
    });

    await invokeAction('contacts.deactivate', { contact_id: contactId });

    const auditRows = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, table_name: 'workflow_runs', user_id: runtimeState.actorUserId })
      .whereIn('operation', [
        'workflow_action:contacts.create',
        'workflow_action:contacts.update',
        'workflow_action:contacts.add_tag',
        'workflow_action:contacts.assign_to_ticket',
        'workflow_action:contacts.add_note',
        'workflow_action:contacts.add_interaction',
        'workflow_action:contacts.move_to_client',
        'workflow_action:contacts.deactivate',
      ]);

    const operations = new Set(auditRows.map((row: { operation: string }) => row.operation));
    expect(operations.has('workflow_action:contacts.create')).toBe(true);
    expect(operations.has('workflow_action:contacts.update')).toBe(true);
    expect(operations.has('workflow_action:contacts.deactivate')).toBe(true);

    const eventTypes = runtimeState.publishedEvents.map((event) => event.eventType);
    expect(eventTypes).toContain('CONTACT_CREATED');
    expect(eventTypes).toContain('CONTACT_UPDATED');
    expect(eventTypes).toContain('CONTACT_ARCHIVED');
  });

  it('T014b: contact create/update/deactivate events are published for unassigned contacts', async () => {
    const created = await invokeAction('contacts.create', {
      full_name: 'Unassigned Event Contact',
      email: 'unassigned.event@example.com',
    });

    const contactId = created.contact.contact_name_id as string;
    await invokeAction('contacts.update', {
      contact_id: contactId,
      patch: { full_name: 'Unassigned Event Contact Updated' },
    });
    await invokeAction('contacts.deactivate', { contact_id: contactId });

    const contactEvents = runtimeState.publishedEvents.filter((event) =>
      ['CONTACT_CREATED', 'CONTACT_UPDATED', 'CONTACT_ARCHIVED'].includes(event.eventType)
    );

    expect(contactEvents.map((event) => event.eventType)).toEqual([
      'CONTACT_CREATED',
      'CONTACT_UPDATED',
      'CONTACT_ARCHIVED',
    ]);
    for (const event of contactEvents) {
      expect(event.payload.contactId).toBe(contactId);
      expect(event.payload).not.toHaveProperty('clientId');
    }
  });

  it('T015: contacts.deactivate sets inactive and is idempotent on repeated calls', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Deactivate Client');
    const contactId = await createContactRaw(db, runtimeState.tenantId, { client_id: clientId, is_inactive: false });

    const first = await invokeAction('contacts.deactivate', { contact_id: contactId });
    expect(first.deactivated).toBe(true);
    expect(first.noop).toBe(false);
    expect(first.previous_is_inactive).toBe(false);
    expect(first.current_is_inactive).toBe(true);

    const second = await invokeAction('contacts.deactivate', { contact_id: contactId });
    expect(second.deactivated).toBe(false);
    expect(second.noop).toBe(true);
    expect(second.previous_is_inactive).toBe(true);
    expect(second.current_is_inactive).toBe(true);
  });
});
