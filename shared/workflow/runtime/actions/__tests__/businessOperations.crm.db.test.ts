import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { knex, type Knex } from 'knex';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { readFileSync, existsSync } from 'node:fs';
import { getSecret } from '@alga-psa/core/secrets';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';

import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerCrmActions } from '../businessOperations/crm';
import { flattenBlockContentToPlainText } from '@alga-psa/formatting/blocknoteUtils';
import { registerWorkflowEmailProvider, resetWorkflowEmailProvider } from '../../registries/workflowEmailRegistry';
import { registerWorkflowDocumentPreviewGenerator } from '../../registries/workflowDocumentPreviewRegistry';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../../../../..');
const TEST_DB_NAME = process.env.TEST_DB_NAME || 'test_database';
const PRODUCTION_DB_NAMES = new Set(['sebastian_prod', 'production', 'prod', 'server']);
const GLOBAL_FIXTURE_TENANT = '__workflow_crm_db_test_global__';

function tenantTable(db: Knex, tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function unscopedTable(db: Knex, table: string, reason: string) {
  return tenantDb(db, GLOBAL_FIXTURE_TENANT).unscoped(table, reason);
}

type PublishedWorkflowEvent = {
  eventType?: string;
  idempotencyKey?: string;
  [key: string]: unknown;
};

const sendEmailMock = vi.fn(async () => ({ success: true, messageId: 'msg-test-1' }));

const publishWorkflowEventMock = vi.hoisted(() =>
  vi.fn(async (_event: PublishedWorkflowEvent) => undefined)
);

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (event: PublishedWorkflowEvent) => publishWorkflowEventMock(event),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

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
  const databaseName = process.env.TEST_DB_NAME || process.env.DB_NAME_SERVER || TEST_DB_NAME;
  verifyTestDatabase(databaseName);

  const dbHost = process.env.DB_HOST || 'localhost';
  const dbPort = Number.parseInt(process.env.DB_PORT || '5432', 10);
  const adminUser = process.env.DB_USER_ADMIN || 'postgres';
  const adminSecret = await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123');
  const adminPath = path.join(repoRoot, 'secrets', path.basename(adminSecret));
  const adminPassword = existsSync(adminPath) ? readFileSync(adminPath, 'utf8').trim() : adminSecret;
  const appUser = process.env.DB_USER_SERVER || 'app_user';
  const appSecret = await getSecret('db_password_server', 'DB_PASSWORD_SERVER', 'postpass123');
  const appPath = path.join(repoRoot, 'secrets', path.basename(appSecret));
  const appPassword = existsSync(appPath) ? readFileSync(appPath, 'utf8').trim() : appSecret;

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

async function createUser(db: Knex, tenantId: string, options: { email?: string; first_name?: string; last_name?: string } = {}): Promise<string> {
  const userId = uuidv4();

  await tenantTable(db, tenantId, 'users').insert({
    user_id: userId,
    tenant: tenantId,
    username: `test.user.${userId}`,
    first_name: options.first_name || 'Test',
    last_name: options.last_name || 'User',
    email: options.email || `test.user.${userId}@example.com`,
    hashed_password: 'hashed_password_here',
    created_at: new Date(),
    two_factor_enabled: false,
    is_google_user: false,
    is_inactive: false,
    user_type: 'internal',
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
    created_at: now,
    updated_at: now,
    is_inactive: false,
  });

  return clientId;
}

async function createContact(db: Knex, tenantId: string, clientId: string, name: string): Promise<string> {
  const contactId = uuidv4();
  await tenantTable(db, tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    full_name: name,
    client_id: clientId,
    email: `${contactId.slice(0, 8)}@example.com`,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    is_inactive: false,
  });
  return contactId;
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

async function createTicket(db: Knex, params: { tenantId: string; actorUserId: string; clientId: string; contactId?: string | null }): Promise<string> {
  const ticketId = uuidv4();
  const statusId = await getTicketStatusId(db, params.tenantId, params.actorUserId);

  await tenantTable(db, params.tenantId, 'tickets').insert({
    ticket_id: ticketId,
    tenant: params.tenantId,
    ticket_number: `WF-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    title: 'Workflow Ticket',
    status_id: statusId,
    client_id: params.clientId,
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

async function createInteractionStatus(db: Knex, tenantId: string, actorUserId: string, name: string): Promise<string> {
  const [status] = await tenantTable(db, tenantId, 'statuses')
    .insert({
      tenant: tenantId,
      name,
      status_type: 'interaction',
      order_number: Math.floor(Math.random() * 1000) + 2,
      created_by: actorUserId,
      is_closed: false,
      is_default: false,
    })
    .returning('status_id');
  return status.status_id;
}

async function getAnyInteractionTypeId(db: Knex, tenantId: string): Promise<string> {
  const tenantType = await tenantTable(db, tenantId, 'interaction_types').where({ tenant: tenantId }).first();
  if (tenantType?.type_id) return tenantType.type_id;

  const systemType = await unscopedTable(db, 'system_interaction_types', 'global interaction type fallback for CRM workflow DB fixture')
    .first();
  if (!systemType?.type_id) {
    throw new Error('Expected at least one system_interaction_types row in seeded DB');
  }
  return systemType.type_id;
}

async function createInteractionType(db: Knex, tenantId: string, name: string): Promise<string> {
  const typeId = uuidv4();
  await tenantTable(db, tenantId, 'interaction_types').insert({
    tenant: tenantId,
    type_id: typeId,
    type_name: name,
    icon: 'phone',
  });
  return typeId;
}

async function createInteraction(
  db: Knex,
  params: {
    tenantId: string;
    actorUserId: string;
    clientId: string;
    contactId?: string | null;
    ticketId?: string | null;
    typeId: string;
    statusId?: string | null;
    title?: string;
    notes?: string;
    interactionDate?: string;
  }
): Promise<string> {
  const interactionId = uuidv4();
  const interactionDate = params.interactionDate ?? new Date().toISOString();

  await tenantTable(db, params.tenantId, 'interactions').insert({
    tenant: params.tenantId,
    interaction_id: interactionId,
    type_id: params.typeId,
    contact_name_id: params.contactId ?? null,
    client_id: params.clientId,
    ticket_id: params.ticketId ?? null,
    user_id: params.actorUserId,
    title: params.title ?? 'Interaction',
    notes: params.notes ?? null,
    interaction_date: interactionDate,
    start_time: interactionDate,
    end_time: interactionDate,
    duration: 0,
    status_id: params.statusId ?? null,
    visibility: 'internal',
    category: 'general',
    tags: ['seed'],
  });

  return interactionId;
}

async function createQuote(
  db: Knex,
  params: {
    tenantId: string;
    actorUserId: string;
    clientId: string;
    contactId?: string | null;
    title?: string;
    status?: string;
    isTemplate?: boolean;
    termsBlock?: unknown[];
    termsText?: string | null;
  }
): Promise<string> {
  const quoteId = uuidv4();
  await tenantTable(db, params.tenantId, 'quotes').insert({
    tenant: params.tenantId,
    quote_id: quoteId,
    quote_number: `Q-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    client_id: params.clientId,
    contact_id: params.contactId ?? null,
    title: params.title ?? 'Workflow Quote',
    description: 'Quote description',
    quote_date: new Date().toISOString(),
    status: params.status ?? 'draft',
    terms_and_conditions: params.termsText ?? null,
    terms_and_conditions_block: params.termsBlock ? JSON.stringify(params.termsBlock) : null,
    version: 1,
    subtotal: 10000,
    discount_total: 0,
    tax: 0,
    total_amount: 10000,
    currency_code: 'USD',
    is_template: params.isTemplate ?? false,
    created_by: params.actorUserId,
    updated_by: params.actorUserId,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  return quoteId;
}

async function createQuoteItemRecord(
  db: Knex,
  params: {
    tenantId: string;
    actorUserId: string;
    quoteId: string;
    description: string;
    quantity?: number;
    unitPrice?: number;
    isRecurring?: boolean;
    billingFrequency?: string | null;
    isOptional?: boolean;
    isSelected?: boolean;
    displayOrder?: number;
    serviceId?: string | null;
    serviceName?: string | null;
    catalogDescription?: string | null;
    catalogDescriptionEdited?: boolean;
  }
): Promise<string> {
  const quoteItemId = uuidv4();
  const quantity = params.quantity ?? 1;
  const unitPrice = params.unitPrice ?? 1000;
  const displayOrder = params.displayOrder ?? 0;
  const total = quantity * unitPrice;
  await tenantTable(db, params.tenantId, 'quote_items').insert({
    tenant: params.tenantId,
    quote_item_id: quoteItemId,
    quote_id: params.quoteId,
    service_id: params.serviceId ?? null,
    service_name: params.serviceName ?? null,
    catalog_description: params.catalogDescription ?? null,
    catalog_description_edited: params.catalogDescriptionEdited ?? false,
    description: params.description,
    quantity,
    unit_price: unitPrice,
    total_price: total,
    net_amount: total,
    tax_amount: 0,
    display_order: displayOrder,
    is_optional: params.isOptional ?? false,
    is_selected: params.isSelected ?? true,
    is_recurring: params.isRecurring ?? false,
    billing_frequency: params.billingFrequency ?? null,
    created_by: params.actorUserId,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  return quoteItemId;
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

      return withTransaction(runtimeState.db, async (trx) => {
        await trx.raw('select set_config(\'app.current_tenant\', ?, true)', [runtimeState.tenantId]);
        return fn({
          tenantId: runtimeState.tenantId,
          actorUserId: runtimeState.actorUserId,
          workflowId: '55555555-5555-4555-8555-555555555555', lineage: [],
          trx,
        });
      });
    },
    hasPermissionByUserId: async (_trx: unknown, _tenant: string, _user: string, resource: string, action: string) =>
      !runtimeState.deniedPermissions.has(`${resource}:${action}`),
    requirePermission: async (ctx: any, _tx: any, permission: { resource: string; action: string }) => {
      const key = `${permission.resource}:${permission.action}`;
      if (!runtimeState.deniedPermissions.has(key)) return;
      throw {
        category: 'ActionError',
        code: 'PERMISSION_DENIED',
        message: `Missing permission ${key}`,
        details: { permission: key },
        nodePath: ctx?.stepPath ?? 'steps.crm-action',
        at: new Date().toISOString(),
      };
    },
  };
});

function getAction(actionId: string) {
  const action = getActionRegistryV2().get(actionId, 1);
  if (!action) throw new Error(`Missing action ${actionId}@1`);
  return action;
}

function actionCtx(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    runId: uuidv4(),
    stepPath: 'steps.crm-action',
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

describe('crm workflow runtime DB-backed action handlers', () => {
  let db: Knex;

  beforeAll(async () => {
    if (!process.env.NEXTAUTH_SECRET) {
      const nextAuthSecretPath = path.join(repoRoot, 'secrets', 'nextauth_secret');
      if (existsSync(nextAuthSecretPath)) {
        process.env.NEXTAUTH_SECRET = readFileSync(nextAuthSecretPath, 'utf8').trim();
      }
    }

    if (!getActionRegistryV2().get('crm.send_quote', 1)) {
      registerCrmActions();
    }

    db = await createTestDbConnection();
    runtimeState.db = db;
  }, 180000);

  beforeEach(async () => {
    publishWorkflowEventMock.mockClear();
    sendEmailMock.mockClear();

    const tenantId = await createTenant(db, `Workflow CRM Runtime Test ${Date.now()}`);
    const actorUserId = await createUser(db, tenantId, {
      first_name: 'Workflow',
      last_name: 'Actor',
    });

    runtimeState.tenantId = tenantId;
    runtimeState.actorUserId = actorUserId;
    runtimeState.deniedPermissions.clear();

    registerWorkflowEmailProvider({
      TenantEmailService: {
        getInstance: () => ({
          sendEmail: sendEmailMock,
        }),
        getTenantEmailSettings: async () => ({ providerConfigs: [] }),
        resolveOutboundSenderForTenant: async (_request: { tenantId: string; mailClass: string; senderId?: string }, _settings: unknown, _knex: unknown) => ({ from: { email: 'support@example.test' } }),
      },
      StaticTemplateProcessor: class {
        subject: string;
        html: string;
        text?: string;

        constructor(subject: string, html: string, text?: string) {
          this.subject = subject;
          this.html = html;
          this.text = text;
        }

        async process() {
          return { subject: this.subject, html: this.html, text: this.text };
        }
      } as any,
      EmailProviderManager: class {
        async initialize() {}
        async getAvailableProviders() {
          return [];
        }
        async sendEmail() {
          return { success: true };
        }
      } as any,
    });
  });

  afterAll(async () => {
    resetWorkflowEmailProvider();
    await db?.destroy();
    runtimeState.db = null;
  });

  it('T003: crm.create_interaction_type creates tenant type, handles duplicates, audits, and requires settings:update', async () => {
    const created = await invokeAction('crm.create_interaction_type', {
      type_name: 'QBR Follow-up',
      icon: 'phone',
    });

    expect(created.interaction_type.created).toBe(true);
    expect(created.interaction_type.type_name).toBe('QBR Follow-up');
    expect(created.interaction_type.display_order).toBeGreaterThanOrEqual(0);

    const duplicate = await invokeAction('crm.create_interaction_type', {
      type_name: '  qbr follow-up  ',
      if_exists: 'return_existing',
    });
    expect(duplicate.interaction_type.created).toBe(false);
    expect(duplicate.interaction_type.type_id).toBe(created.interaction_type.type_id);

    await expect(
      invokeAction('crm.create_interaction_type', {
        type_name: 'QBR Follow-up',
        if_exists: 'error',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const audit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:crm.create_interaction_type' })
      .first();
    expect(audit).toBeTruthy();

    runtimeState.deniedPermissions.add('settings:update');
    await expect(
      invokeAction('crm.create_interaction_type', { type_name: 'Blocked Type' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    runtimeState.deniedPermissions.clear();
  });

  it('T004: crm.update_activity_status transitions statuses, no-ops, audits, and rejects invalid status/activity', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Status Client');
    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    const initialStatusId = await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId);
    const nextStatusId = await createInteractionStatus(db, runtimeState.tenantId, runtimeState.actorUserId, 'Completed');

    const activityId = await createInteraction(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      typeId,
      statusId: initialStatusId,
    });

    const changed = await invokeAction('crm.update_activity_status', {
      activity_id: activityId,
      status_id: nextStatusId,
    });
    expect(changed.no_op).toBe(false);
    expect(changed.previous_status_id).toBe(initialStatusId);
    expect(changed.current_status_id).toBe(nextStatusId);

    const noOp = await invokeAction('crm.update_activity_status', {
      activity_id: activityId,
      status_name: 'completed',
      no_op_if_already_status: true,
    });
    expect(noOp.no_op).toBe(true);
    expect(noOp.current_status_id).toBe(nextStatusId);

    await expect(
      invokeAction('crm.update_activity_status', {
        activity_id: activityId,
        status_name: 'not-a-real-status',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const otherTenantId = await createTenant(db, 'Other Activity Tenant');
    const otherUserId = await createUser(db, otherTenantId);
    const otherClientId = await createClient(db, otherTenantId, 'Other Activity Client');
    const otherTypeId = await getAnyInteractionTypeId(db, otherTenantId);
    const otherActivityId = await createInteraction(db, {
      tenantId: otherTenantId,
      actorUserId: otherUserId,
      clientId: otherClientId,
      typeId: otherTypeId,
    });

    await expect(
      invokeAction('crm.update_activity_status', {
        activity_id: otherActivityId,
        status_id: nextStatusId,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('T005/T006/T007/T016/T017: quote creation/find/approval/item/template follow-up actions enforce tenant guards and audit', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Quote Flow Client');
    const contactId = await createContact(db, runtimeState.tenantId, clientId, 'Quote Flow Contact');
    const templateId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      contactId,
      title: 'Template Quote',
      status: null as any,
      isTemplate: true,
    });

    await createQuoteItemRecord(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      quoteId: templateId,
      description: 'Template Item',
      unitPrice: 1500,
      displayOrder: 0,
    });

    const createdQuote = await invokeAction('crm.create_quote', {
      client_id: clientId,
      contact_id: contactId,
      title: 'Workflow Created Quote',
      quote_date: new Date('2026-01-01').toISOString(),
      valid_until: new Date('2026-02-01').toISOString(),
      currency_code: 'USD',
    });
    expect(createdQuote.quote.quote_id).toBeTruthy();

    const addItem = await invokeAction('crm.add_quote_item', {
      quote_id: createdQuote.quote.quote_id,
      description: 'Managed Service',
      quantity: 2,
      unit_price: 2000,
      display_order: 0,
    });
    expect(addItem.quote_item.quote_id).toBe(createdQuote.quote.quote_id);
    expect(addItem.quote.quote_id).toBe(createdQuote.quote.quote_id);

    const foundQuotes = await invokeAction('crm.find_quotes', {
      quote_id: createdQuote.quote.quote_id,
      on_empty: 'error',
      pageSize: 25,
    });
    expect(foundQuotes.count).toBe(1);
    expect(foundQuotes.first_quote?.quote_id).toBe(createdQuote.quote.quote_id);
    expect(foundQuotes.pagination).toMatchObject({ page: 1, page_size: 25, has_more: false, next_cursor: null });

    let oversizedPageQuoteQueries = 0;
    const oversizedPageListener = (_response: unknown, query: { sql?: string }) => {
      if (/from\s+"?quotes"?/i.test(query.sql ?? '')) oversizedPageQuoteQueries += 1;
    };
    db.on('query-response', oversizedPageListener as any);
    try {
      await expect(invokeAction('crm.find_quotes', { page: 10_001, pageSize: 25 })).rejects.toThrow();
      await expect(invokeAction('crm.find_quotes', { page: 1_000_000_000, pageSize: 25 })).rejects.toThrow();
    } finally {
      db.removeListener('query-response', oversizedPageListener as any);
    }
    expect(oversizedPageQuoteQueries).toBe(0);
    await expect(invokeAction('crm.find_quotes', { cursor: '', pageSize: 25 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(invokeAction('crm.find_quotes', { page: 2, cursor: 'not-a-cursor', pageSize: 25 })).rejects.toThrow();
    await expect(invokeAction('crm.find_quotes', { cursor: 'not-a-cursor', pageSize: 25 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const cursorFor = (overrides: Record<string, unknown>) => Buffer.from(JSON.stringify({
      v: 1, sortBy: 'created_at', order: 'asc', key: new Date().toISOString(), id: uuidv4(), ...overrides,
    })).toString('base64url');
    let invalidCursorQuoteQueries = 0;
    const invalidCursorListener = (_response: unknown, query: { sql?: string }) => {
      if (/from\s+"?quotes"?/i.test(query.sql ?? '')) invalidCursorQuoteQueries += 1;
    };
    db.on('query-response', invalidCursorListener as any);
    try {
      const invalidCursors = [
        { sortBy: 'created_at', cursor: cursorFor({ id: 'not-a-uuid' }) },
        { sortBy: 'created_at', cursor: cursorFor({ v: 2 }) },
        { sortBy: 'created_at', cursor: cursorFor({ sortBy: 'quote_date' }) },
        { sortBy: 'created_at', cursor: cursorFor({ key: 'not-a-timestamp' }) },
        { sortBy: 'created_at', cursor: cursorFor({ key: 123 }) },
        { sortBy: 'created_at', cursor: cursorFor({ key: '2026-02-30 12:00:00+00' }) },
        { sortBy: 'total_amount', cursor: cursorFor({ sortBy: 'total_amount', key: '1.5' }) },
        { sortBy: 'total_amount', cursor: cursorFor({ sortBy: 'total_amount', key: '9223372036854775808' }) },
        { sortBy: 'total_amount', cursor: cursorFor({ sortBy: 'total_amount', key: '-9223372036854775809' }) },
        { sortBy: 'created_at', cursor: 'YWJj=' },
      ];
      for (const { sortBy, cursor } of invalidCursors) {
        await expect(invokeAction('crm.find_quotes', { cursor, sortBy, pageSize: 1 }))
          .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      }
      await expect(invokeAction('crm.find_quotes', {
        cursor: cursorFor({}), sortBy: 'created_at', page: 2, pageSize: 1,
      })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    } finally {
      db.removeListener('query-response', invalidCursorListener as any);
    }
    expect(invalidCursorQuoteQueries).toBe(0);

    const secondQuoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      title: 'Workflow Created Quote 2',
    });
    const sharedSortTimestamp = new Date().toISOString();
    await tenantTable(db, runtimeState.tenantId, 'quotes')
      .whereIn('quote_id', [createdQuote.quote.quote_id, secondQuoteId])
      .update({ created_at: sharedSortTimestamp });
    await tenantTable(db, runtimeState.tenantId, 'quotes')
      .where('quote_id', secondQuoteId)
      .update({ quote_date: null });

    const maxBigint = '9223372036854775807';
    await tenantTable(db, runtimeState.tenantId, 'quotes')
      .whereIn('quote_id', [createdQuote.quote.quote_id, secondQuoteId])
      .update({ total_amount: maxBigint });
    const maxBigintFirst = await invokeAction('crm.find_quotes', {
      client_id: clientId, pageSize: 1, sortBy: 'total_amount', sortOrder: 'asc',
    });
    expect(maxBigintFirst.pagination.next_cursor).toMatch(/^q2\./);
    expect(maxBigintFirst.pagination.next_cursor).not.toContain(maxBigint);
    const maxBigintSecond = await invokeAction('crm.find_quotes', {
      client_id: clientId, pageSize: 1, sortBy: 'total_amount', sortOrder: 'asc', cursor: maxBigintFirst.pagination.next_cursor,
    });
    expect(maxBigintSecond.quotes).toHaveLength(1);

    const minBigint = '-9223372036854775808';
    await tenantTable(db, runtimeState.tenantId, 'quotes')
      .whereIn('quote_id', [createdQuote.quote.quote_id, secondQuoteId])
      .update({ total_amount: minBigint });
    const minBigintFirst = await invokeAction('crm.find_quotes', {
      client_id: clientId, pageSize: 1, sortBy: 'total_amount', sortOrder: 'desc',
    });
    expect(minBigintFirst.pagination.next_cursor).toMatch(/^q2\./);
    expect(minBigintFirst.pagination.next_cursor).not.toContain(minBigint);
    const minBigintSecond = await invokeAction('crm.find_quotes', {
      client_id: clientId, pageSize: 1, sortBy: 'total_amount', sortOrder: 'desc', cursor: minBigintFirst.pagination.next_cursor,
    });
    expect(minBigintSecond.quotes).toHaveLength(1);

    await tenantTable(db, runtimeState.tenantId, 'quotes')
      .where('quote_id', createdQuote.quote.quote_id)
      .update({ created_at: '2026-11-01 12:34:56.123456+00' });
    await tenantTable(db, runtimeState.tenantId, 'quotes')
      .where('quote_id', secondQuoteId)
      .update({ created_at: '2026-11-01 12:34:56.123457+00' });
    const microsecondFirst = await invokeAction('crm.find_quotes', {
      client_id: clientId, pageSize: 1, sortBy: 'created_at', sortOrder: 'asc',
    });
    expect(microsecondFirst.pagination.next_cursor).toMatch(/^q2\./);
    expect(microsecondFirst.pagination.next_cursor).not.toContain('.123456');
    const microsecondSecond = await invokeAction('crm.find_quotes', {
      client_id: clientId, pageSize: 1, sortBy: 'created_at', sortOrder: 'asc', cursor: microsecondFirst.pagination.next_cursor,
    });
    expect(microsecondSecond.quotes).toHaveLength(1);

    const firstCursorPage = await invokeAction('crm.find_quotes', { client_id: clientId, pageSize: 1, sortBy: 'created_at', sortOrder: 'asc' });
    expect(firstCursorPage.quotes).toHaveLength(1);
    expect(firstCursorPage.pagination.has_more).toBe(true);
    expect(firstCursorPage.pagination.next_cursor).toBeTruthy();
    const secondCursorPage = await invokeAction('crm.find_quotes', {
      client_id: clientId,
      pageSize: 1,
      sortBy: 'created_at',
      sortOrder: 'asc',
      cursor: firstCursorPage.pagination.next_cursor,
    });
    expect(secondCursorPage.quotes[0].quote_id).not.toBe(firstCursorPage.quotes[0].quote_id);
    expect([createdQuote.quote.quote_id, secondQuoteId]).toContain(secondCursorPage.quotes[0].quote_id);

    const firstDescendingPage = await invokeAction('crm.find_quotes', { client_id: clientId, pageSize: 1, sortBy: 'created_at', sortOrder: 'desc' });
    const secondDescendingPage = await invokeAction('crm.find_quotes', {
      client_id: clientId,
      pageSize: 1,
      sortBy: 'created_at',
      sortOrder: 'desc',
      cursor: firstDescendingPage.pagination.next_cursor,
    });
    expect(secondDescendingPage.quotes[0].quote_id).not.toBe(firstDescendingPage.quotes[0].quote_id);

    const beforeNullPage = await invokeAction('crm.find_quotes', { client_id: clientId, pageSize: 1, sortBy: 'quote_date', sortOrder: 'desc' });
    const nullSortValuePage = await invokeAction('crm.find_quotes', {
      client_id: clientId,
      pageSize: 1,
      sortBy: 'quote_date',
      sortOrder: 'desc',
      cursor: beforeNullPage.pagination.next_cursor,
    });
    expect(nullSortValuePage.quotes[0].quote_id).toBe(secondQuoteId);

    const submitted = await invokeAction('crm.submit_quote_for_approval', {
      quote_id: createdQuote.quote.quote_id,
      reason: 'auto-submit',
    });
    expect(submitted.previous_status).toBe('draft');
    expect(submitted.new_status).toBe('pending_approval');

    const noOpPending = await invokeAction('crm.submit_quote_for_approval', {
      quote_id: createdQuote.quote.quote_id,
      no_op_if_already_pending: true,
    });
    expect(noOpPending.no_op).toBe(true);

    const fromTemplate = await invokeAction('crm.create_quote_from_template', {
      template_id: templateId,
      client_id: clientId,
      contact_id: contactId,
      title: 'Templated Quote',
      quote_date: new Date('2026-03-01').toISOString(),
      valid_until: new Date('2026-03-30').toISOString(),
    });
    expect(fromTemplate.quote.quote_id).toBeTruthy();
    expect(fromTemplate.quote_items.length).toBeGreaterThan(0);

    await expect(
      invokeAction('crm.create_quote', {
        client_id: clientId,
        contact_id: contactId,
        title: 'Bad Dates',
        quote_date: new Date('2026-04-02').toISOString(),
        valid_until: new Date('2026-04-01').toISOString(),
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      invokeAction('crm.create_quote', {
        client_id: clientId,
        title: 'Unknown input',
        quote_date: new Date('2026-04-01').toISOString(),
        valid_until: new Date('2026-04-02').toISOString(),
        opportunity_id: uuidv4(),
      })
    ).rejects.toThrow('Unrecognized key');
    expect(await tenantTable(db, runtimeState.tenantId, 'quotes').where({ title: 'Unknown input' })).toHaveLength(0);

    await expect(
      invokeAction('crm.find_quotes', {
        on_empty: 'return_empty',
        pageSize: 100,
      })
    ).rejects.toThrow();

    const quoteAudit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:crm.create_quote' })
      .first();
    expect(quoteAudit).toBeTruthy();
  });

  it('bounds denied-heavy scans and resumes from the budget cursor without leaking bundle-denied quotes', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Deep Page Client');
    const deniedClientId = await createClient(db, runtimeState.tenantId, 'Denied Deep Page Client');
    const bundleId = uuidv4();
    const revisionId = uuidv4();
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, bundle_key: `quote-page-${bundleId.slice(0, 8)}`,
      name: 'Quote client restriction', is_system: false, status: 'active',
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_revisions').insert({
      tenant: runtimeState.tenantId, revision_id: revisionId, bundle_id: bundleId,
      revision_number: 1, lifecycle_state: 'published',
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_rules').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, revision_id: revisionId,
      resource_type: 'billing', action: 'read', template_key: 'selected_clients', effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: [clientId] }), position: 0,
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_assignments').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, target_type: 'user',
      target_id: runtimeState.actorUserId, status: 'active',
    });
    const now = new Date().toISOString();
    const rows = Array.from({ length: 260 }, (_, index) => ({
      tenant: runtimeState.tenantId,
      quote_id: uuidv4(),
      quote_number: `Q-DEPTH-${index}`,
      client_id: index % 2 === 0 ? clientId : deniedClientId,
      title: `Deep page quote ${index}`,
      description: 'Depth budget fixture',
      quote_date: now,
      status: 'draft',
      version: 1,
      subtotal: 100,
      discount_total: 0,
      tax: 0,
      total_amount: 100,
      currency_code: 'USD',
      is_template: false,
      created_by: runtimeState.actorUserId,
      updated_by: runtimeState.actorUserId,
      created_at: now,
      updated_at: now,
    }));
    await tenantTable(db, runtimeState.tenantId, 'quotes').insert(rows);

    let selectedQuoteRows = 0;
    let teamMembershipLookups = 0;
    let authBundleEvaluations = 0;
    let subjectResolutionLookups = 0;
    const queryListener = (response: unknown, query: { sql?: string }) => {
      if (/from\s+"?quotes"?/i.test(query.sql ?? '') && Array.isArray(response)) selectedQuoteRows += response.length;
      if (/from\s+"?team_members"?/i.test(query.sql ?? '')) teamMembershipLookups += 1;
      if (/authorization_bundle_assignments/i.test(query.sql ?? '')) authBundleEvaluations += 1;
      if (/reports_to/i.test(query.sql ?? '')) subjectResolutionLookups += 1;
    };
    db.on('query-response', queryListener as any);
    try {
      const failure = await invokeAction('crm.find_quotes', { page: 1000, pageSize: 25 }).catch((error) => error);
      expect(failure).toMatchObject({
        code: 'PAGINATION_DEPTH_EXCEEDED',
        retryable: false,
        details: { next_cursor: expect.any(String) },
      });
      const resumed = await invokeAction('crm.find_quotes', { cursor: failure.details.next_cursor, pageSize: 25 });
      expect(resumed.quotes).toHaveLength(25);
      expect(resumed.quotes.every((quote: any) => quote.client_id === clientId)).toBe(true);
      expect(resumed.quotes.some((quote: any) => quote.client_id === deniedClientId)).toBe(false);
    } finally {
      db.removeListener('query-response', queryListener as any);
    }
    expect(selectedQuoteRows).toBeLessThanOrEqual(1000);
    expect(authBundleEvaluations).toBeLessThanOrEqual(200);
    expect(teamMembershipLookups).toBeLessThanOrEqual(200);
    expect(subjectResolutionLookups).toBe(2);
  }, 120_000);

  it('encrypts denied authorization-budget boundaries and resumes through multiple denied-only windows', async () => {
    const allowedClientId = await createClient(db, runtimeState.tenantId, 'Opaque Cursor Allowed Client');
    const deniedClientId = await createClient(db, runtimeState.tenantId, 'Opaque Cursor Denied Client');
    const bundleId = uuidv4();
    const revisionId = uuidv4();
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, bundle_key: `quote-opaque-${bundleId.slice(0, 8)}`,
      name: 'Opaque quote cursor restriction', is_system: false, status: 'active',
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_revisions').insert({
      tenant: runtimeState.tenantId, revision_id: revisionId, bundle_id: bundleId,
      revision_number: 1, lifecycle_state: 'published',
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_rules').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, revision_id: revisionId,
      resource_type: 'billing', action: 'read', template_key: 'selected_clients', effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: [allowedClientId] }), position: 0,
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_assignments').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, target_type: 'user',
      target_id: runtimeState.actorUserId, status: 'active',
    });

    const boundaryQuoteId = uuidv4();
    const deniedRows = Array.from({ length: 1002 }, (_, index) => ({
      tenant: runtimeState.tenantId,
      quote_id: index === 99 ? boundaryQuoteId : uuidv4(),
      quote_number: `Q-OPAQUE-DENIED-${index}`,
      client_id: deniedClientId,
      title: `Denied cursor fixture ${index}`,
      description: 'Confidential cursor regression',
      quote_date: null,
      status: 'draft',
      version: 1,
      subtotal: 100,
      discount_total: 0,
      tax: 0,
      total_amount: 910_000 + index,
      currency_code: 'USD',
      is_template: false,
      created_by: runtimeState.actorUserId,
      updated_by: runtimeState.actorUserId,
      created_at: new Date(Date.UTC(2026, 0, 1) + index).toISOString(),
      updated_at: new Date(Date.UTC(2026, 0, 1) + index).toISOString(),
    }));
    const allowedRows = [0, 1].map((index) => ({
      ...deniedRows[0],
      quote_id: uuidv4(),
      quote_number: `Q-OPAQUE-ALLOWED-${index}`,
      client_id: allowedClientId,
      title: `Allowed cursor fixture ${index}`,
      total_amount: 920_000 + index,
    }));
    await tenantTable(db, runtimeState.tenantId, 'quotes').insert([...deniedRows, ...allowedRows]);

    let sourceRowsRead = 0;
    const queryListener = (response: unknown, query: { sql?: string }) => {
      if (/from\s+"?quotes"?/i.test(query.sql ?? '') && Array.isArray(response)) sourceRowsRead += response.length;
    };
    db.on('query-response', queryListener as any);
    let continuation: string;
    try {
      const failure = await invokeAction('crm.find_quotes', {
        pageSize: 25, sortBy: 'total_amount', sortOrder: 'asc',
      }).catch((error) => error);
      expect(failure).toMatchObject({
        code: 'PAGINATION_DEPTH_EXCEEDED',
        retryable: false,
        details: { next_cursor: expect.any(String) },
      });
      continuation = failure.details.next_cursor;
      expect(sourceRowsRead).toBe(100);

      const tokenPayload = Buffer.from(continuation.slice(3), 'base64url').toString('utf8');
      expect(continuation).toMatch(/^q2\./);
      expect(tokenPayload).not.toContain(boundaryQuoteId);
      expect(tokenPayload).not.toContain('910099');

      const tampered = `${continuation.slice(0, -1)}${continuation.endsWith('A') ? 'B' : 'A'}`;
      await expect(invokeAction('crm.find_quotes', {
        pageSize: 25, sortBy: 'total_amount', sortOrder: 'asc', cursor: tampered,
      })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(invokeAction('crm.find_quotes', {
        pageSize: 25, sortBy: 'total_amount', sortOrder: 'asc', client_id: deniedClientId, cursor: continuation,
      })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(sourceRowsRead).toBe(100);

      let cursor = continuation;
      let depthFailures = 0;
      let finalResponse: any;
      for (let request = 0; request < 12 && !finalResponse; request += 1) {
        sourceRowsRead = 0;
        const result = await invokeAction('crm.find_quotes', {
          pageSize: 25, sortBy: 'total_amount', sortOrder: 'asc', cursor,
        }).catch((error) => error);
        expect(sourceRowsRead).toBeLessThanOrEqual(100);
        if (result.code === 'PAGINATION_DEPTH_EXCEEDED') {
          depthFailures += 1;
          cursor = result.details.next_cursor;
          expect(cursor).toMatch(/^q2\./);
          continue;
        }
        finalResponse = result;
        expect(sourceRowsRead).toBe(4);
      }
      expect(depthFailures).toBe(9);
      expect(finalResponse.quotes.map((quote: any) => quote.quote_id)).toEqual(allowedRows.map((row) => row.quote_id));
      expect(finalResponse.quotes.every((quote: any) => quote.client_id === allowedClientId)).toBe(true);
      expect(finalResponse.pagination).toMatchObject({ has_more: false, next_cursor: null });
    } finally {
      db.removeListener('query-response', queryListener as any);
    }
  }, 120_000);

  it('returns partial authorized rows at the evaluation limit and resumes without omissions or duplicates', async () => {
    const allowedClientId = await createClient(db, runtimeState.tenantId, 'Partial Cursor Allowed Client');
    const deniedClientId = await createClient(db, runtimeState.tenantId, 'Partial Cursor Denied Client');
    const bundleId = uuidv4();
    const revisionId = uuidv4();
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, bundle_key: `quote-partial-${bundleId.slice(0, 8)}`,
      name: 'Partial quote cursor restriction', is_system: false, status: 'active',
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_revisions').insert({
      tenant: runtimeState.tenantId, revision_id: revisionId, bundle_id: bundleId,
      revision_number: 1, lifecycle_state: 'published',
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_rules').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, revision_id: revisionId,
      resource_type: 'billing', action: 'read', template_key: 'selected_clients', effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: [allowedClientId] }), position: 0,
    });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_assignments').insert({
      tenant: runtimeState.tenantId, bundle_id: bundleId, target_type: 'user',
      target_id: runtimeState.actorUserId, status: 'active',
    });

    const deniedRows = Array.from({ length: 99 }, (_, index) => ({
      tenant: runtimeState.tenantId,
      quote_id: uuidv4(),
      quote_number: `Q-PARTIAL-DENIED-${index}`,
      client_id: deniedClientId,
      title: `Denied partial fixture ${index}`,
      description: 'Partial page budget regression',
      quote_date: null,
      status: 'draft',
      version: 1,
      subtotal: 100,
      discount_total: 0,
      tax: 0,
      total_amount: 910_000 + index,
      currency_code: 'USD',
      is_template: false,
      created_by: runtimeState.actorUserId,
      updated_by: runtimeState.actorUserId,
      created_at: new Date(Date.UTC(2026, 0, 1) + index).toISOString(),
      updated_at: new Date(Date.UTC(2026, 0, 1) + index).toISOString(),
    }));
    const allowedRows = Array.from({ length: 31 }, (_, index) => ({
      ...deniedRows[0],
      quote_id: uuidv4(),
      quote_number: `Q-PARTIAL-ALLOWED-${index}`,
      client_id: allowedClientId,
      title: `Allowed partial fixture ${index}`,
      total_amount: 920_000 + index,
    }));
    await tenantTable(db, runtimeState.tenantId, 'quotes').insert([...deniedRows, ...allowedRows]);

    let sourceRowsRead = 0;
    const queryListener = (response: unknown, query: { sql?: string }) => {
      if (/from\s+"?quotes"?/i.test(query.sql ?? '') && Array.isArray(response)) sourceRowsRead += response.length;
    };
    db.on('query-response', queryListener as any);
    try {
      const first = await invokeAction('crm.find_quotes', {
        pageSize: 25, sortBy: 'total_amount', sortOrder: 'asc',
      });
      expect(first.quotes.map((quote: any) => quote.quote_id)).toEqual([allowedRows[0].quote_id]);
      expect(first.pagination).toMatchObject({ has_more: true, next_cursor: expect.stringMatching(/^q2\./) });
      expect(sourceRowsRead).toBe(100);

      const traversedIds = [...first.quotes.map((quote: any) => quote.quote_id)];
      let cursor = first.pagination.next_cursor;
      for (let request = 0; cursor && request < 5; request += 1) {
        sourceRowsRead = 0;
        const response = await invokeAction('crm.find_quotes', {
          pageSize: 25, sortBy: 'total_amount', sortOrder: 'asc', cursor,
        });
        expect(sourceRowsRead).toBeLessThanOrEqual(100);
        expect(response.quotes.every((quote: any) => quote.client_id === allowedClientId)).toBe(true);
        traversedIds.push(...response.quotes.map((quote: any) => quote.quote_id));
        cursor = response.pagination.next_cursor;
      }
      expect(cursor).toBeNull();
      expect(traversedIds).toEqual(allowedRows.map((row) => row.quote_id));
      expect(new Set(traversedIds).size).toBe(allowedRows.length);
    } finally {
      db.removeListener('query-response', queryListener as any);
    }
  }, 120_000);

  it('matches complete legacy traversal across mixed bundle authority, ties and null sort keys', async () => {
    const clientA = await createClient(db, runtimeState.tenantId, 'Cursor Traversal Allowed');
    const clientB = await createClient(db, runtimeState.tenantId, 'Cursor Traversal Denied');
    const bundleId = uuidv4();
    const revisionId = uuidv4();
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').insert({ tenant: runtimeState.tenantId,
      bundle_id: bundleId, bundle_key: `quote-traverse-${bundleId.slice(0, 8)}`, name: 'Quote traversal restriction',
      is_system: false, status: 'active' });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_revisions').insert({ tenant: runtimeState.tenantId,
      revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundles').where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_rules').insert({ tenant: runtimeState.tenantId,
      bundle_id: bundleId, revision_id: revisionId, resource_type: 'billing', action: 'read',
      template_key: 'selected_clients', effect: 'narrow', config: JSON.stringify({ selectedClientIds: [clientA] }), position: 0 });
    await tenantTable(db, runtimeState.tenantId, 'authorization_bundle_assignments').insert({ tenant: runtimeState.tenantId,
      bundle_id: bundleId, target_type: 'user', target_id: runtimeState.actorUserId, status: 'active' });
    const base = Date.now();
    const rows = Array.from({ length: 60 }, (_, index) => {
      const id = uuidv4();
      return { tenant: runtimeState.tenantId, quote_id: id, quote_number: `Q-CURSOR-${index}`, client_id: index % 3 ? clientA : clientB,
        title: `Cursor traversal ${index}`, description: 'Mixed authorization traversal', quote_date: index < 30 ? null : new Date(base + Math.floor(index / 3) * 1000).toISOString(),
        status: 'draft', version: 1, subtotal: 100, discount_total: 0, tax: 0, total_amount: 100,
        currency_code: 'USD', is_template: false, created_by: runtimeState.actorUserId, updated_by: runtimeState.actorUserId,
        created_at: new Date(base + Math.floor(index / 3) * 1000).toISOString(), updated_at: new Date(base).toISOString() };
    });
    await tenantTable(db, runtimeState.tenantId, 'quotes').insert(rows);

    for (const [sortBy, sortOrder] of [['created_at', 'asc'], ['created_at', 'desc'], ['quote_date', 'asc'], ['quote_date', 'desc']] as const) {
      const args = { pageSize: 25, sortBy, sortOrder };
      const legacyIds: string[] = [];
      for (let page = 1; page <= 2; page += 1) {
        const response = await invokeAction('crm.find_quotes', { ...args, page });
        legacyIds.push(...response.quotes.map((quote: any) => quote.quote_id));
      }
      const cursorIds: string[] = [];
      let cursor: string | undefined;
      do {
        const response = await invokeAction('crm.find_quotes', { ...args, cursor });
        cursorIds.push(...response.quotes.map((quote: any) => quote.quote_id));
        cursor = response.pagination.next_cursor ?? undefined;
      } while (cursor);
      expect(cursorIds).toEqual(legacyIds);
      expect(cursorIds.every((id) => rows.find((row) => row.quote_id === id)?.client_id === clientA)).toBe(true);
    }
  }, 120_000);

  it('uses separate source read and destination create scopes for template copying', async () => {
    const { tenantId, actorUserId } = runtimeState;
    const sourceClient = await createClient(db, tenantId, 'Template owner');
    const destinationClient = await createClient(db, tenantId, 'Copy destination');
    const templateId = await createQuote(db, {
      tenantId, actorUserId, clientId: sourceClient, status: null as any, isTemplate: true,
    });
    const bundleId = uuidv4();
    const revisionId = uuidv4();
    await tenantTable(db, tenantId, 'authorization_bundles').insert({
      tenant: tenantId, bundle_id: bundleId, bundle_key: `quote-copy-${bundleId}`,
      name: 'Quote copy scope', is_system: false, status: 'active',
    });
    await tenantTable(db, tenantId, 'authorization_bundle_revisions').insert({
      tenant: tenantId, revision_id: revisionId, bundle_id: bundleId,
      revision_number: 1, lifecycle_state: 'published',
    });
    await tenantTable(db, tenantId, 'authorization_bundles').where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    const rules = () => tenantTable(db, tenantId, 'authorization_bundle_rules').where({ bundle_id: bundleId });
    await rules().insert(['read', 'create'].map((action, position) => ({
      tenant: tenantId, bundle_id: bundleId, revision_id: revisionId, resource_type: 'billing', action,
      template_key: 'selected_clients', effect: 'narrow', position,
      config: JSON.stringify({ selectedClientIds: [sourceClient] }),
    })));
    await tenantTable(db, tenantId, 'authorization_bundle_assignments').insert({
      tenant: tenantId, bundle_id: bundleId, target_type: 'user', target_id: actorUserId, status: 'active',
    });
    const input = {
      template_id: templateId, client_id: destinationClient, title: 'Scoped copy',
      quote_date: '2026-12-01', valid_until: '2027-01-01',
    };
    const copies = () => tenantTable(db, tenantId, 'quotes').where({ client_id: destinationClient, title: input.title });
    await expect(invokeAction('crm.create_quote_from_template', input)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await copies()).toHaveLength(0);

    await rules().update({ config: JSON.stringify({ selectedClientIds: [destinationClient] }) });
    await expect(invokeAction('crm.create_quote_from_template', input)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await copies()).toHaveLength(0);

    // The shared create evaluator also applies the read rules' client fence to the candidate.
    await rules().where({ action: 'read' }).update({ config: JSON.stringify({ selectedClientIds: [sourceClient, destinationClient] }) });
    await expect(invokeAction('crm.create_quote_from_template', input)).resolves.toMatchObject({
      quote: { client_id: destinationClient, status: 'draft' },
    });
    expect(await copies()).toEqual([expect.objectContaining({ status: 'draft', created_by: actorUserId })]);
  });

  it('T010: crm.create_quote_from_template carries authored rich terms onto the new quote', async () => {
    const RICH_TERMS_BLOCK = [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Template terms ' },
          { type: 'link', href: 'https://example.com/terms', content: [{ type: 'text', text: 'link' }] },
        ],
      },
    ];

    const clientId = await createClient(db, runtimeState.tenantId, 'Rich Terms Client');
    const templateId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      title: 'Rich Terms Template',
      status: null as any,
      isTemplate: true,
      termsBlock: RICH_TERMS_BLOCK,
      termsText: 'stale projection',
    });

    const fromTemplate = await invokeAction('crm.create_quote_from_template', {
      template_id: templateId,
      client_id: clientId,
      title: 'Rich Templated Quote',
      quote_date: new Date('2026-03-01').toISOString(),
      valid_until: new Date('2026-03-30').toISOString(),
    });

    const row = await tenantTable(db, runtimeState.tenantId, 'quotes')
      .where({ quote_id: fromTemplate.quote.quote_id })
      .first();

    expect(row.terms_and_conditions_block).toEqual(RICH_TERMS_BLOCK);
    expect(row.terms_and_conditions).toBe(flattenBlockContentToPlainText(RICH_TERMS_BLOCK));
  });

  it('T016b: crm.create_quote_from_template preserves the authoritative catalog_description snapshot (incl. deleted catalog FK) and rejects caller-supplied snapshots', async () => {
    const CATALOG_SNAPSHOT =
      '23.8-inch Full HD business monitor with integrated Tiny PC mounting for a clean, space-saving workstation.';

    const clientId = await createClient(db, runtimeState.tenantId, 'Snapshot Client');
    const contactId = await createContact(db, runtimeState.tenantId, clientId, 'Snapshot Contact');
    const templateId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      contactId,
      title: 'Catalog Snapshot Template',
      status: null as any,
      isTemplate: true,
    });

    // Template line whose catalog entry was later deleted: the FK is SET NULL,
    // but the authoritative quote-time snapshot survives on the row. This is the
    // exact "catalog FK deleted" case the fix must preserve verbatim.
    await createQuoteItemRecord(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      quoteId: templateId,
      serviceId: null,
      serviceName: '24-inch Business Tiny-in-One Monitor',
      catalogDescription: CATALOG_SNAPSHOT,
      catalogDescriptionEdited: true,
      description: '24-inch Business Tiny-in-One Monitor',
      unitPrice: 45000,
      displayOrder: 0,
    });

    // Custom line with no catalog identity: snapshot must stay null.
    await createQuoteItemRecord(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      quoteId: templateId,
      description: 'Custom onsite install',
      unitPrice: 12000,
      displayOrder: 1,
    });

    const input = {
      template_id: templateId,
      client_id: clientId,
      contact_id: contactId,
      title: 'Catalog Snapshot Quote',
      quote_date: new Date('2026-05-01').toISOString(),
      valid_until: new Date('2026-05-31').toISOString(),
    };
    await expect(invokeAction('crm.create_quote_from_template', {
      ...input, catalog_description: 'CALLER FORGED SNAPSHOT',
    })).rejects.toThrow('Unrecognized key');
    const fromTemplate = await invokeAction('crm.create_quote_from_template', input);

    const newQuoteId = fromTemplate.quote.quote_id as string;
    expect(newQuoteId).toBeTruthy();

    const persistedItems = await tenantTable(db, runtimeState.tenantId, 'quote_items')
      .where({ tenant: runtimeState.tenantId, quote_id: newQuoteId })
      .orderBy('display_order', 'asc');
    expect(persistedItems).toHaveLength(2);

    const catalogLine = persistedItems.find(
      (row: any) => row.service_name === '24-inch Business Tiny-in-One Monitor'
    );
    const customLine = persistedItems.find(
      (row: any) => row.description === 'Custom onsite install'
    );

    // Snapshot preserved verbatim through the copy even though the catalog FK is
    // gone (service_id null) — not nulled, not recaptured from live catalog.
    expect(catalogLine?.catalog_description).toBe(CATALOG_SNAPSHOT);
    expect(catalogLine?.service_id).toBeNull();
    // The divergence flag travels with the text (alga-2026-0002804).
    expect(catalogLine?.catalog_description_edited).toBe(true);
    // Custom line stays null.
    expect(customLine?.catalog_description).toBeNull();
    expect(customLine?.catalog_description_edited).toBe(false);

    // No forged caller value leaked onto any persisted line.
    expect(persistedItems.map((row: any) => row.catalog_description)).not.toContain(
      'CALLER FORGED SNAPSHOT'
    );
  });

  it('crm.create_quote_from_template keeps "No image" and gives a line without a picture the current one', async () => {
    const tenant = runtimeState.tenantId;
    const table = (name: string) => tenantTable(db, tenant, name);
    const clientId = await createClient(db, tenant, 'Template Picture Client');
    const [serviceTypeId, productId, documentId] = [uuidv4(), uuidv4(), uuidv4()];
    await table('service_types').insert({ id: serviceTypeId, tenant, name: 'Template Picture Type', is_active: true, order_number: 1 });
    await table('service_catalog').insert({
      service_id: productId, tenant, service_name: 'Switch', billing_method: 'usage', custom_service_type_id: serviceTypeId,
      item_kind: 'product', default_rate: 5000, unit_of_measure: 'each',
    });
    const templateId = await createQuote(db, {
      tenantId: tenant, actorUserId: runtimeState.actorUserId, clientId, title: 'Pictures', status: null as any, isTemplate: true,
    });
    for (const [displayOrder, description] of ['Plain', 'Core switch'].entries()) {
      const itemId = await createQuoteItemRecord(db, {
        tenantId: tenant, actorUserId: runtimeState.actorUserId, quoteId: templateId, description, serviceId: productId, displayOrder,
      });
      if (description === 'Plain') await table('quote_items').where({ quote_item_id: itemId }).update({ image_hidden: true });
    }
    await table('documents').insert({
      tenant, document_id: documentId, document_name: 'photo.png', mime_type: 'image/png',
      user_id: runtimeState.actorUserId, created_by: runtimeState.actorUserId,
    });
    await table('document_associations').insert({
      tenant, association_id: uuidv4(), document_id: documentId, entity_type: 'product', entity_id: productId,
    });

    const created = await invokeAction('crm.create_quote_from_template', {
      template_id: templateId, client_id: clientId, title: 'From template',
      quote_date: new Date('2026-05-01').toISOString(), valid_until: new Date('2026-05-31').toISOString(),
    });
    expect(await table('quote_items').where({ quote_id: created.quote.quote_id }).orderBy('display_order')
      .select('description', 'image_hidden', 'image_document_id')).toEqual([
      { description: 'Plain', image_hidden: true, image_document_id: null },
      { description: 'Core switch', image_hidden: false, image_document_id: documentId },
    ]);
  });

  it('T008/T009: crm.convert_quote converts accepted quotes and rejects ineligible/template/cross-tenant/permission cases', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Convert Client');
    // Recurring contract items need a catalog service so the converted line can be billed.
    const serviceTypeId = uuidv4();
    await tenantTable(db, runtimeState.tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: runtimeState.tenantId,
      name: 'Workflow Conversion Service Type',
      is_active: true,
      order_number: 1,
    });
    const serviceId = uuidv4();
    await tenantTable(db, runtimeState.tenantId, 'service_catalog').insert({
      service_id: serviceId,
      tenant: runtimeState.tenantId,
      service_name: 'Recurring Contract Service',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      item_kind: 'service',
      default_rate: 5000,
      unit_of_measure: 'each',
    });
    const quoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      title: 'Convert Me',
      status: 'accepted',
    });

    await createQuoteItemRecord(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      quoteId,
      description: 'Recurring Contract Line',
      serviceId,
      unitPrice: 5000,
      isRecurring: true,
      billingFrequency: 'monthly',
      displayOrder: 0,
    });
    await createQuoteItemRecord(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      quoteId,
      description: 'One-time Setup',
      unitPrice: 2000,
      isRecurring: false,
      displayOrder: 1,
    });

    const converted = await invokeAction('crm.convert_quote', {
      quote_id: quoteId,
      target: 'contract_and_invoice',
    });
    expect(converted.no_op).toBe(false);
    expect(converted.contract_id).toBeTruthy();
    expect(converted.invoice_id).toBeTruthy();

    const noOp = await invokeAction('crm.convert_quote', {
      quote_id: quoteId,
      target: 'contract',
      no_op_if_already_converted: true,
    });
    expect(noOp.no_op).toBe(true);

    const draftQuoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      status: 'draft',
    });
    await expect(
      invokeAction('crm.convert_quote', {
        quote_id: draftQuoteId,
        target: 'contract',
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    const templateQuoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      status: null as any,
      isTemplate: true,
    });
    await expect(
      invokeAction('crm.convert_quote', {
        quote_id: templateQuoteId,
        target: 'invoice',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const otherTenant = await createTenant(db, 'Other Convert Tenant');
    const otherUser = await createUser(db, otherTenant);
    const otherClient = await createClient(db, otherTenant, 'Other Convert Client');
    const otherQuote = await createQuote(db, {
      tenantId: otherTenant,
      actorUserId: otherUser,
      clientId: otherClient,
      status: 'accepted',
    });
    await expect(
      invokeAction('crm.convert_quote', {
        quote_id: otherQuote,
        target: 'contract',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    runtimeState.deniedPermissions.add('billing:create');
    await expect(
      invokeAction('crm.convert_quote', {
        quote_id: quoteId,
        target: 'contract',
      })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    runtimeState.deniedPermissions.clear();
  });

  it('T010/T011: crm.tag_activity validates interactions, applies tags idempotently, enforces tag:create, audits, and emits tag events', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Tag Client');
    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    const activityId = await createInteraction(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      typeId,
    });

    const tagged = await invokeAction('crm.tag_activity', {
      activity_id: activityId,
      tags: ['Needs QBR', 'Upsell Candidate'],
    });

    expect(tagged.tagged_entity).toEqual({ type: 'client', id: clientId });
    expect(tagged.added_count).toBe(2);
    expect(tagged.existing_count).toBe(0);

    const unsupportedInteractionMappings = await tenantTable(db, runtimeState.tenantId, 'tag_mappings')
      .where({ tenant: runtimeState.tenantId, tagged_id: activityId, tagged_type: 'interaction' });
    expect(unsupportedInteractionMappings).toHaveLength(0);

    const clientMappings = await tenantTable(db, runtimeState.tenantId, 'tag_mappings')
      .where({ tenant: runtimeState.tenantId, tagged_id: clientId, tagged_type: 'client' });
    expect(clientMappings).toHaveLength(2);

    expect(publishWorkflowEventMock).toHaveBeenCalled();
    const publishedTypes = publishWorkflowEventMock.mock.calls.map((call) => call[0]?.eventType);
    expect(publishedTypes).toContain('TAG_DEFINITION_CREATED');
    expect(publishedTypes).toContain('TAG_APPLIED');

    const definition = tagged.added_tags.find((tag: { tag_text: string }) => tag.tag_text === 'Needs QBR');
    await tenantTable(db, runtimeState.tenantId, 'tag_definitions').where({ tag_id: definition.tag_id })
      .update({ tag_text: 'Schedule QBR' });
    const idempotent = await invokeAction('crm.tag_activity', {
      activity_id: activityId,
      tags: [{ tag_ids: { client: definition.tag_id } }],
      if_exists: 'no_op',
    });
    expect(idempotent.added_count).toBe(0);
    expect(idempotent.existing_count).toBe(1);

    await expect(
      invokeAction('crm.tag_activity', {
        activity_id: activityId,
        tags: [{ tag_ids: { client: definition.tag_id } }],
        if_exists: 'error',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    runtimeState.deniedPermissions.add('tag:create');
    await expect(
      invokeAction('crm.tag_activity', {
        activity_id: activityId,
        tags: ['Brand New Tag'],
      })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    runtimeState.deniedPermissions.clear();

    const audit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:crm.tag_activity' })
      .first();
    expect(audit).toBeTruthy();
  });

  it('T004: crm.find_activities returns tenant-scoped filtered summaries and rejects unbounded searches', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Activity Client');
    const contactId = await createContact(db, runtimeState.tenantId, clientId, 'Activity Contact');
    const ticketId = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      contactId,
    });
    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    const statusId = await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId);

    await createInteraction(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      contactId,
      ticketId,
      typeId,
      statusId,
      title: 'Keep me',
      notes: 'Interaction details for preview behavior',
    });

    const otherTenant = await createTenant(db, 'Other CRM Tenant');
    const otherUser = await createUser(db, otherTenant);
    const otherClient = await createClient(db, otherTenant, 'Other Client');
    const otherTypeId = await getAnyInteractionTypeId(db, otherTenant);
    await createInteraction(db, {
      tenantId: otherTenant,
      actorUserId: otherUser,
      clientId: otherClient,
      typeId: otherTypeId,
      title: 'Other tenant interaction',
    });

    const result = await invokeAction('crm.find_activities', {
      client_id: clientId,
      limit: 10,
      on_empty: 'return_empty',
    });

    expect(result.count).toBe(1);
    expect(result.activities[0].client_id).toBe(clientId);
    expect(result.activities[0].title).toBe('Keep me');
    expect(result.activities[0].notes_preview).toContain('Interaction details');

    await expect(
      invokeAction('crm.find_activities', {
        limit: 10,
        on_empty: 'return_empty',
      })
    ).rejects.toThrow();
  });

  it('T005/T006: crm.update_activity updates allowed fields, validates status/type ids, and writes audit', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Update Client');
    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    const statusId = await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId);
    const nextStatusId = await createInteractionStatus(db, runtimeState.tenantId, runtimeState.actorUserId, 'Follow-up Complete');
    const nextTypeId = await createInteractionType(db, runtimeState.tenantId, 'QBR');

    const activityId = await createInteraction(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      typeId,
      statusId,
      title: 'Original Title',
      notes: 'Original notes',
    });

    const updated = await invokeAction('crm.update_activity', {
      activity_id: activityId,
      patch: {
        title: 'Updated Title',
        notes: 'Updated notes',
        status_id: nextStatusId,
        type_id: nextTypeId,
        visibility: 'client_visible',
        category: 'outcome',
        tags: ['completed', 'followup'],
      },
      reason: 'workflow update test',
    });

    expect(updated.activity_before.title).toBe('Original Title');
    expect(updated.activity_after.title).toBe('Updated Title');
    expect(updated.activity_after.status_id).toBe(nextStatusId);
    expect(updated.activity_after.type_id).toBe(nextTypeId);
    expect(updated.changed_fields).toEqual(expect.arrayContaining(['title', 'notes', 'status_id', 'type_id', 'visibility', 'category', 'tags']));

    const audit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:crm.update_activity' })
      .orderBy('timestamp', 'desc')
      .first();

    expect(audit).toBeTruthy();

    const otherTenantId = await createTenant(db, `Other Tenant ${Date.now()}`);
    const otherUserId = await createUser(db, otherTenantId);
    const otherClientId = await createClient(db, otherTenantId, 'Other Client');
    const otherTypeId = await getAnyInteractionTypeId(db, otherTenantId);
    const otherActivityId = await createInteraction(db, {
      tenantId: otherTenantId,
      actorUserId: otherUserId,
      clientId: otherClientId,
      typeId: otherTypeId,
    });

    await expect(
      invokeAction('crm.update_activity', {
        activity_id: otherActivityId,
        patch: { title: 'Should fail' },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      invokeAction('crm.update_activity', {
        activity_id: activityId,
        patch: {},
      })
    ).rejects.toThrow();

    await expect(
      invokeAction('crm.update_activity', {
        activity_id: activityId,
        patch: { status_id: uuidv4() },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      invokeAction('crm.update_activity', {
        activity_id: activityId,
        patch: { type_id: uuidv4() },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('T007/T008/T009: crm.schedule_activity validates context, creates follow-up, audits, and publishes INTERACTION_LOGGED', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Schedule Client');
    const contactId = await createContact(db, runtimeState.tenantId, clientId, 'Schedule Contact');
    const ticketId = await createTicket(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      contactId,
    });
    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    await getDefaultInteractionStatusId(db, runtimeState.tenantId, runtimeState.actorUserId);

    const now = new Date();
    const startTime = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
    const endTime = new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();

    const scheduled = await invokeAction('crm.schedule_activity', {
      contact_id: contactId,
      ticket_id: ticketId,
      type_id: typeId,
      title: 'Schedule follow-up call',
      notes: 'Discuss deployment',
      start_time: startTime,
      end_time: endTime,
      visibility: 'internal',
      category: 'follow-up',
      tags: ['qbr'],
    });

    expect(scheduled.activity.client_id).toBe(clientId);
    expect(scheduled.activity.contact_id).toBe(contactId);
    expect(scheduled.activity.ticket_id).toBe(ticketId);
    expect(scheduled.activity.duration).toBe(60);

    const stored = await tenantTable(db, runtimeState.tenantId, 'interactions')
      .where({ tenant: runtimeState.tenantId, interaction_id: scheduled.activity.activity_id })
      .first();

    expect(stored).toBeTruthy();

    const audit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:crm.schedule_activity' })
      .orderBy('timestamp', 'desc')
      .first();

    expect(audit).toBeTruthy();
    expect(publishWorkflowEventMock).toHaveBeenCalledTimes(1);
    expect(publishWorkflowEventMock.mock.calls[0]?.[0]).toMatchObject({
      eventType: 'INTERACTION_LOGGED',
      idempotencyKey: `interaction_logged:${scheduled.activity.activity_id}`,
    });

    await expect(
      invokeAction('crm.schedule_activity', {
        type_id: typeId,
        title: 'Missing context',
        start_time: startTime,
      })
    ).rejects.toThrow();

    const otherClientId = await createClient(db, runtimeState.tenantId, 'Other Client');
    const wrongContactId = await createContact(db, runtimeState.tenantId, otherClientId, 'Wrong Contact');

    await expect(
      invokeAction('crm.schedule_activity', {
        client_id: clientId,
        contact_id: wrongContactId,
        type_id: typeId,
        title: 'Mismatched contact',
        start_time: startTime,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      invokeAction('crm.schedule_activity', {
        client_id: clientId,
        ticket_id: ticketId,
        type_id: uuidv4(),
        title: 'Invalid type',
        start_time: startTime,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      invokeAction('crm.schedule_activity', {
        client_id: clientId,
        type_id: typeId,
        status_id: uuidv4(),
        title: 'Invalid status',
        start_time: startTime,
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      invokeAction('crm.schedule_activity', {
        client_id: clientId,
        type_id: typeId,
        title: 'Invalid window',
        start_time: endTime,
        end_time: startTime,
      })
    ).rejects.toThrow();
  });

  it('crm.send_quote makes a missing preview of a product picture first, and sends without it when that fails', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Picture Client');
    const table = (name: string) => tenantTable(db, runtimeState.tenantId, name);
    const previewFileId = uuidv4();
    const generate = vi.fn(async (documentId: string) => {
      await table('external_files').insert({
        tenant: runtimeState.tenantId, file_id: previewFileId, file_name: 'p.jpg', original_name: 'p.jpg', mime_type: 'image/jpeg',
        file_size: 1, storage_path: 'p.jpg', uploaded_by_id: runtimeState.actorUserId, metadata: { context: 'document_preview' },
      });
      await table('documents').where({ document_id: documentId }).update({ preview_file_id: previewFileId });
    });
    const sendWithPendingPicture = async () => {
      const documentId = uuidv4();
      await table('documents').insert({
        tenant: runtimeState.tenantId, document_id: documentId, document_name: 'photo.png', mime_type: 'image/png',
        user_id: runtimeState.actorUserId, created_by: runtimeState.actorUserId,
      });
      const quoteId = await createQuote(db, { tenantId: runtimeState.tenantId, actorUserId: runtimeState.actorUserId, clientId });
      const itemId = await createQuoteItemRecord(db, {
        tenantId: runtimeState.tenantId, actorUserId: runtimeState.actorUserId, quoteId, description: 'Core switch',
      });
      await table('quote_items').where({ quote_item_id: itemId }).update({ image_document_id: documentId });
      expect(await invokeAction('crm.send_quote', { quote_id: quoteId })).toMatchObject({ new_status: 'sent' });
      return {
        documentId,
        line: await table('quote_items').where({ quote_item_id: itemId }).first('image_document_id', 'image_file_id'),
        leftOut: await table('quote_activities').where({ quote_id: quoteId, activity_type: 'images_left_out' }),
      };
    };

    try {
      registerWorkflowDocumentPreviewGenerator(generate);
      const made = await sendWithPendingPicture();
      expect(generate.mock.calls).toEqual([[made.documentId]]);
      expect(made).toMatchObject({ line: { image_document_id: made.documentId, image_file_id: previewFileId }, leftOut: [] });

      registerWorkflowDocumentPreviewGenerator(async () => { throw new Error('not a picture'); });
      const failed = await sendWithPendingPicture();
      expect(failed.line).toEqual({ image_document_id: null, image_file_id: null });
      expect(failed.leftOut).toHaveLength(1);
    } finally {
      registerWorkflowDocumentPreviewGenerator(null);
    }
  });

  const lifecycleOutputs = [
    { action: 'crm.submit_quote_for_approval', status: 'pending_approval', repeat: false },
    { action: 'crm.submit_quote_for_approval', status: 'pending_approval', repeat: true },
    { action: 'crm.send_quote', status: 'sent', repeat: false },
    { action: 'crm.send_quote', status: 'sent', repeat: true },
  ] as const;

  describe.each([
    ...lifecycleOutputs.map((test) => ({ ...test, refused: false })),
    { action: 'crm.submit_quote_for_approval', status: 'rejected', repeat: false, refused: true },
    { action: 'crm.send_quote', status: 'rejected', repeat: false, refused: true },
    { action: 'crm.send_quote', status: 'sent', repeat: true, refused: true },
  ] as const)('$action (repeat=$repeat, refused=$refused)', ({ action, status, repeat, refused }) => {
    const sending = action === 'crm.send_quote';
    const cases = [
      { access: 'denied', redactedFields: [] },
      { access: 'unrestricted', redactedFields: [] },
      { access: 'status redacted', redactedFields: ['status'] },
      ...(sending ? [
        { access: 'timestamp redacted', redactedFields: ['sent_at'] },
        { access: 'status and timestamp redacted', redactedFields: ['status', 'sent_at'] },
        { access: 'client redacted', redactedFields: ['client_id'] },
        { access: 'billing email redacted', redactedFields: ['clients.billing_email'] },
      ] : []),
    ];
    it.each(refused ? cases.slice(0, 3) : cases)('projects the entire response with $access', async ({ access, redactedFields }) => {
      const { tenantId, actorUserId } = runtimeState;
      const clientId = await createClient(db, tenantId, 'Projection client');
      if (sending) {
        await tenantTable(db, tenantId, 'clients').where({ client_id: clientId })
          .update({ billing_email: 'billing@example.test' });
      }
      const initialStatus = repeat || refused ? status : 'draft';
      const quoteId = await createQuote(db, { tenantId, actorUserId, clientId, status: initialStatus });
      const quoteQuery = tenantTable(db, tenantId, 'quotes').where({ quote_id: quoteId });
      if (sending && repeat) await quoteQuery.clone().update({ sent_at: '2026-12-01T12:00:00Z' });

      if (access === 'denied') {
        // The actual update bundle still admits the operation. The output authorizer
        // separately requires the billing read permission.
        runtimeState.deniedPermissions.add('billing:read');
      } else if (redactedFields.length) {
        const bundleId = uuidv4();
        const revisionId = uuidv4();
        const bundles = tenantTable(db, tenantId, 'authorization_bundles');
        await bundles.clone().insert({
          tenant: tenantId, bundle_id: bundleId, bundle_key: 'quote-lifecycle-output', name: 'Quote lifecycle output',
          is_system: false, status: 'active',
        });
        await tenantTable(db, tenantId, 'authorization_bundle_revisions').insert({
          tenant: tenantId, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published',
        });
        await bundles.clone().where({ bundle_id: bundleId }).update({ published_revision_id: revisionId });
        await tenantTable(db, tenantId, 'authorization_bundle_rules').insert({
          tenant: tenantId, bundle_id: bundleId, revision_id: revisionId, resource_type: 'billing', action: 'read',
          template_key: 'selected_clients', effect: 'narrow', position: 0,
          config: JSON.stringify({ selectedClientIds: [clientId], redactedFields }),
        });
        await tenantTable(db, tenantId, 'authorization_bundle_assignments').insert({
          tenant: tenantId, bundle_id: bundleId, target_type: 'user', target_id: actorUserId, status: 'active',
        });
      }

      if (refused) {
        const activities = tenantTable(db, tenantId, 'quote_activities').where({ quote_id: quoteId });
        const links = tenantTable(db, tenantId, 'quote_access_links').where({ quote_id: quoteId });
        const audits = tenantTable(db, tenantId, 'audit_logs').where({ operation: `workflow_action:${action}` });
        const before = await quoteQuery.clone().first();
        const result = await invokeAction(action, {
          quote_id: quoteId,
          ...(sending ? { no_op_if_already_sent: false } : { no_op_if_already_pending: false }),
        }).catch((error: unknown) => JSON.parse(JSON.stringify(error)));
        expect(result).toMatchObject({ category: 'ValidationError', code: 'VALIDATION_ERROR' });
        expect(JSON.stringify(result)).not.toMatch(new RegExp(`\\b${status}\\b`));
        expect(await quoteQuery.first()).toEqual(before);
        expect(await activities).toHaveLength(0);
        expect(await links).toHaveLength(0);
        expect(await audits).toHaveLength(0);
        expect(publishWorkflowEventMock).not.toHaveBeenCalled();
        expect(sendEmailMock).not.toHaveBeenCalled();
        return;
      }

      const result = await invokeAction(action, {
        quote_id: quoteId,
        ...(sending
          ? { no_op_if_already_sent: true, email_addresses: ['delivery@example.test'] }
          : { no_op_if_already_pending: true }),
      });
      const row = await quoteQuery.first();
      expect(row.status).toBe(status);
      const statusReadable = access !== 'denied' && !redactedFields.includes('status');
      const summary = {
        quote_id: quoteId, quote_number: row.quote_number, status: statusReadable ? status : null,
        client_id: redactedFields.includes('client_id') ? null : clientId, title: 'Workflow Quote',
      };
      const date = (value: Date | string | null) => value == null ? null : new Date(value).toISOString();
      const returnedDelivery = access !== 'denied' && !repeat
        && !redactedFields.some((field) => field === 'client_id' || field === 'clients.billing_email');
      const expected = {
        quote: access === 'denied' ? null : sending ? summary : {
          ...summary, contact_id: null,
          quote_date: date(row.quote_date), valid_until: date(row.valid_until), currency_code: 'USD',
          subtotal: 10000, discount_total: 0, tax: 0, total_amount: 10000,
          sent_at: null, converted_contract_id: null, converted_invoice_id: null, is_template: false,
        },
        previous_status: statusReadable ? initialStatus : null,
        new_status: statusReadable ? status : null,
        no_op: repeat,
        ...(sending ? {
          sent_at: access !== 'denied' && !redactedFields.includes('sent_at') ? date(row.sent_at) : null,
          recipients: returnedDelivery ? ['delivery@example.test', 'billing@example.test'] : [],
          email_sent: returnedDelivery,
          message_id: returnedDelivery ? 'msg-test-1' : null,
        } : {}),
      };
      expect(JSON.parse(JSON.stringify(result))).toEqual(expected);
      expect(getAction(action).outputSchema.parse(result)).toEqual(expected);
    });
  });

  it('T010/T011: crm.send_quote sends eligible quotes, writes activity/audit, and rejects ineligible cases', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Quote Client');
    const contactId = await createContact(db, runtimeState.tenantId, clientId, 'Quote Contact');

    const quoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      contactId,
      status: 'draft',
      isTemplate: false,
    });

    const sent = await invokeAction('crm.send_quote', {
      quote_id: quoteId,
      email_addresses: ['custom@example.com'],
      subject: 'Workflow quote send',
      message: 'Please review this quote',
      no_op_if_already_sent: true,
    });

    expect(sent.previous_status).toBe('draft');
    expect(sent.new_status).toBe('sent');
    expect(sent.email_sent).toBe(true);
    expect(sent.recipients).toEqual(expect.arrayContaining(['custom@example.com']));
    expect(sent.message_id).toBe('msg-test-1');
    const quoteEvents = publishWorkflowEventMock.mock.calls.map(([event]) => event).filter((event) => event.eventType === 'QUOTE_SENT');
    expect(quoteEvents).toHaveLength(1);
    expect(quoteEvents[0]).toMatchObject({ payload: { quoteId, workflowLineage: ['55555555-5555-4555-8555-555555555555'] } });
    await invokeAction('crm.send_quote', { quote_id: quoteId, no_op_if_already_sent: true });
    expect(publishWorkflowEventMock.mock.calls.filter(([event]) => event.eventType === 'QUOTE_SENT')).toHaveLength(1);

    const updated = await tenantTable(db, runtimeState.tenantId, 'quotes')
      .where({ tenant: runtimeState.tenantId, quote_id: quoteId })
      .first();
    expect(updated.status).toBe('sent');
    expect(updated.sent_at).toBeTruthy();

    const sentActivity = await tenantTable(db, runtimeState.tenantId, 'quote_activities')
      .where({ tenant: runtimeState.tenantId, quote_id: quoteId, activity_type: 'sent' })
      .first();
    expect(sentActivity).toBeTruthy();

    const sendAudit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:crm.send_quote' })
      .orderBy('timestamp', 'desc')
      .first();

    expect(sendAudit).toBeTruthy();

    const templateQuoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      status: 'draft',
      isTemplate: true,
    });

    await expect(
      invokeAction('crm.send_quote', { quote_id: templateQuoteId })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const rejectedQuoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      status: 'rejected',
      isTemplate: false,
    });

    await expect(
      invokeAction('crm.send_quote', { quote_id: rejectedQuoteId })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await tenantTable(db, runtimeState.tenantId, 'tenant_settings')
      .insert({
        tenant: runtimeState.tenantId,
        settings: JSON.stringify({ billing: { quotes: { approvalRequired: true } } }),
      })
      .onConflict('tenant')
      .merge({ settings: JSON.stringify({ billing: { quotes: { approvalRequired: true } } }) });

    const pendingQuoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      status: 'draft',
      isTemplate: false,
    });

    await expect(
      invokeAction('crm.send_quote', { quote_id: pendingQuoteId })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const otherTenantId = await createTenant(db, 'Other Quote Tenant');
    const otherUser = await createUser(db, otherTenantId);
    const otherClient = await createClient(db, otherTenantId, 'Other Quote Client');
    const otherQuoteId = await createQuote(db, {
      tenantId: otherTenantId,
      actorUserId: otherUser,
      clientId: otherClient,
      status: 'draft',
    });

    await expect(
      invokeAction('crm.send_quote', { quote_id: otherQuoteId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('T012: CRM read/mutation/send actions return PERMISSION_DENIED based on mapped permissions', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Permission Client');
    const typeId = await getAnyInteractionTypeId(db, runtimeState.tenantId);
    const quoteId = await createQuote(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      status: 'draft',
    });

    const activityId = await createInteraction(db, {
      tenantId: runtimeState.tenantId,
      actorUserId: runtimeState.actorUserId,
      clientId,
      typeId,
    });

    const checks: Array<{ actionId: string; denied: string; input: Record<string, unknown> }> = [
      {
        actionId: 'crm.find_activities',
        denied: 'client:read',
        input: { client_id: clientId, on_empty: 'return_empty' },
      },
      {
        actionId: 'crm.update_activity',
        denied: 'client:update',
        input: { activity_id: activityId, patch: { title: 'Denied' } },
      },
      {
        actionId: 'crm.schedule_activity',
        denied: 'client:update',
        input: { client_id: clientId, type_id: typeId, title: 'Denied', start_time: new Date().toISOString() },
      },
      {
        actionId: 'crm.send_quote',
        denied: 'billing:update',
        input: { quote_id: quoteId },
      },
      {
        actionId: 'crm.find_quotes',
        denied: 'billing:read',
        input: { on_empty: 'return_empty' },
      },
    ];

    for (const check of checks) {
      runtimeState.deniedPermissions.clear();
      runtimeState.deniedPermissions.add(check.denied);
      await expect(invokeAction(check.actionId, check.input)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }

    runtimeState.deniedPermissions.clear();
    runtimeState.deniedPermissions.add('billing:read');
    expect(await invokeAction('crm.send_quote', { quote_id: quoteId })).toMatchObject({
      quote: null, new_status: null, recipients: [],
    });
    expect(await tenantTable(db, runtimeState.tenantId, 'quotes').where({ quote_id: quoteId }).first('status'))
      .toEqual({ status: 'sent' });

    runtimeState.deniedPermissions.clear();
  });

  it('T014: crm.create_activity_note remains functional after CRM action expansion', async () => {
    const clientId = await createClient(db, runtimeState.tenantId, 'Legacy Note Client');

    const note = await invokeAction('crm.create_activity_note', {
      target: {
        type: 'client',
        id: clientId,
      },
      body: 'Legacy note preserved',
      visibility: 'internal',
      category: 'note',
      tags: ['legacy'],
    });

    expect(note.note_id).toBeTruthy();

    const stored = await tenantTable(db, runtimeState.tenantId, 'interactions')
      .where({ tenant: runtimeState.tenantId, interaction_id: note.note_id })
      .first();

    expect(stored).toBeTruthy();
    expect(stored.client_id).toBe(clientId);
    expect(stored.notes).toBe('Legacy note preserved');
  });
});
