import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { knex, type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { getSecret } from '@alga-psa/core/secrets';
import { ensureDefaultContractForClient } from '@alga-psa/shared/billingClients/defaultContract';

const dbContext = vi.hoisted(() => ({
  db: null as Knex | null,
  tenantId: '',
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async (requestedTenant?: string) => ({
    knex: dbContext.db!,
    tenant: requestedTenant ?? dbContext.tenantId,
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
  hasPermission: vi.fn(async () => true),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('@alga-psa/tenancy/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tenancy/server')>()),
  persistTenantOnboardingProgress: vi.fn(async () => undefined),
}));

import { setupBilling } from './onboardingActions';

const repoRoot = path.resolve(__dirname, '../../../../..');
const PRODUCTION_DB_NAMES = new Set(['sebastian_prod', 'production', 'prod', 'server']);
const databaseName = `test_onboarding_billing_currency_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

function wireLocalSecretsIfNeeded(): void {
  if (process.env.CI) return;
  const readSecret = (name: string): string | undefined => {
    try {
      return fs.readFileSync(path.join(repoRoot, 'secrets', name), 'utf8').trim();
    } catch {
      return undefined;
    }
  };
  process.env.DB_HOST = '127.0.0.1';
  process.env.DB_PORT = process.env.TEST_DB_PORT || '5432';
  process.env.DB_USER_ADMIN = 'postgres';
  process.env.DB_PASSWORD_ADMIN = readSecret('postgres_password') || 'postpass123';
  process.env.DB_PASSWORD_SERVER = readSecret('db_password_server') || 'postpass123';
}

function verifyTestDatabaseName(dbName: string): void {
  if (PRODUCTION_DB_NAMES.has(dbName.toLowerCase())) {
    throw new Error(`Attempting to use production database (${dbName}) for testing`);
  }
  if (!dbName.startsWith('test_') || dbName.length > 63) {
    throw new Error(`Invalid isolated test database name: ${dbName}`);
  }
}

async function resolveConnectionParams() {
  return {
    dbHost: process.env.DB_HOST || '127.0.0.1',
    dbPort: parseInt(process.env.DB_PORT || '5432', 10),
    adminUser: process.env.DB_USER_ADMIN || 'postgres',
    adminPassword: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
    appUser: process.env.DB_USER_SERVER || 'app_user',
    appPassword: await getSecret('db_password_server', 'DB_PASSWORD_SERVER', 'postpass123'),
  };
}

async function createIsolatedTestDb(dbName: string): Promise<Knex> {
  verifyTestDatabaseName(dbName);
  const { dbHost, dbPort, adminUser, adminPassword, appUser, appPassword } =
    await resolveConnectionParams();
  const safeAppUser = appUser.replace(/[^a-zA-Z0-9_]/g, '');
  const safeAppPassword = appPassword.replace(/'/g, "''");
  const migrationsDir = process.env.TEST_MIGRATIONS_DIR || path.join(repoRoot, 'server', 'migrations');

  const clusterAdmin = knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: adminUser,
      password: adminPassword,
      database: 'postgres',
    },
    pool: { min: 0, max: 2 },
  });

  try {
    await clusterAdmin.raw(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
      [dbName]
    );
    await clusterAdmin.raw('DROP DATABASE IF EXISTS ??', [dbName]);
    await clusterAdmin.raw('CREATE DATABASE ??', [dbName]);
    await clusterAdmin.raw(`DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${safeAppUser}') THEN
          CREATE ROLE ${safeAppUser} WITH LOGIN PASSWORD '${safeAppPassword}';
        ELSE
          ALTER ROLE ${safeAppUser} WITH LOGIN PASSWORD '${safeAppPassword}';
        END IF;
      END;
    $$;`);
    await clusterAdmin.raw('ALTER DATABASE ?? OWNER TO ??', [dbName, safeAppUser]);
    await clusterAdmin.raw('GRANT ALL PRIVILEGES ON DATABASE ?? TO ??', [dbName, safeAppUser]);
    if (adminUser !== safeAppUser) {
      await clusterAdmin.raw('GRANT ?? TO ??', [adminUser, safeAppUser]);
    }
  } finally {
    await clusterAdmin.destroy().catch(() => undefined);
  }

  const dbAdmin = knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: adminUser,
      password: adminPassword,
      database: dbName,
    },
    migrations: { directory: migrationsDir },
    pool: { min: 0, max: 2 },
  });

  try {
    if (process.env.TEST_DB_BACKEND === 'citus') {
      await dbAdmin.raw('CREATE EXTENSION IF NOT EXISTS citus');
      await dbAdmin.raw('ALTER DATABASE ?? SET citus.shard_count = 4', [dbName]);
      await dbAdmin.raw('SET citus.shard_count = 4');
    } else {
      await dbAdmin.raw('CREATE TABLE IF NOT EXISTS public.pg_dist_partition (logicalrelid regclass)');
    }

    await dbAdmin.migrate.latest();
    await dbAdmin.raw(`ALTER ROLE ${safeAppUser} RESET idle_in_transaction_session_timeout`);
    await dbAdmin.raw(`ALTER ROLE ${safeAppUser} RESET lock_timeout`);
  } finally {
    await dbAdmin.destroy().catch(() => undefined);
  }

  return knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: safeAppUser,
      password: appPassword,
      database: dbName,
    },
    asyncStackTraces: true,
    pool: { min: 1, max: 10 },
  });
}

async function dropIsolatedTestDb(dbName: string): Promise<void> {
  verifyTestDatabaseName(dbName);
  const { dbHost, dbPort, adminUser, adminPassword } = await resolveConnectionParams();
  const admin = knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: adminUser,
      password: adminPassword,
      database: 'postgres',
    },
    pool: { min: 0, max: 1 },
  });
  try {
    await admin.raw(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
      [dbName]
    );
    await admin.raw('DROP DATABASE IF EXISTS ??', [dbName]);
  } finally {
    await admin.destroy().catch(() => undefined);
  }
}

async function seedTenant(db: Knex, name: string): Promise<string> {
  const tenantId = uuidv4();
  await db('tenants').insert({
    tenant: tenantId,
    client_name: name,
    email: `tenant-${tenantId.slice(0, 8)}@example.test`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return tenantId;
}

describe('onboarding setupBilling currency propagation (DB-backed)', () => {
  let db: Knex;
  let tenantId: string;
  let serviceTypeId: string;

  const user = {
    user_id: uuidv4(),
    user_type: 'internal' as const,
    roles: [{ role_name: 'Admin' }],
  };

  beforeAll(async () => {
    wireLocalSecretsIfNeeded();
    db = await createIsolatedTestDb(databaseName);
    dbContext.db = db;
  }, 180_000);

  beforeEach(async () => {
    tenantId = await seedTenant(db, `Onboarding AUD Tenant ${uuidv4().slice(0, 6)}`);
    dbContext.tenantId = tenantId;
    serviceTypeId = uuidv4();
    await db('service_types').insert({
      tenant: tenantId,
      id: serviceTypeId,
      name: 'Support Hours',
      is_active: true,
      order_number: 1,
    });
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    dbContext.db = null;
    await dropIsolatedTestDb(databaseName);
  });

  it('updates an existing USD MSP system client and its USD system-managed default contract to AUD while preserving ineligible and distinct-currency clients', async () => {
    // Provisioned MSP system client has NOT NULL default_currency_code = 'USD'
    const mspClientId = uuidv4();
    const blockedClientId = uuidv4();
    const eurClientId = uuidv4();

    await db('clients').insert([
      {
        tenant: tenantId,
        client_id: mspClientId,
        client_name: 'MSP System Client',
        is_inactive: false,
        default_currency_code: 'USD',
        properties: JSON.stringify({ is_system_client: true }),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      },
      {
        tenant: tenantId,
        client_id: blockedClientId,
        client_name: 'Invoiced USD Client',
        is_inactive: false,
        default_currency_code: 'USD',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      },
      {
        tenant: tenantId,
        client_id: eurClientId,
        client_name: 'EUR Client',
        is_inactive: false,
        default_currency_code: 'EUR',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      },
    ]);

    const mspDefault = await ensureDefaultContractForClient(db, { tenant: tenantId, clientId: mspClientId });
    const blockedDefault = await ensureDefaultContractForClient(db, { tenant: tenantId, clientId: blockedClientId });
    const eurDefault = await ensureDefaultContractForClient(db, { tenant: tenantId, clientId: eurClientId });

    // Non-voided invoice makes blockedClientId ineligible
    await db('invoices').insert({
      tenant: tenantId,
      invoice_id: uuidv4(),
      invoice_number: `INV-ONB-${uuidv4().slice(0, 6)}`,
      invoice_date: db.fn.now(),
      due_date: db.fn.now(),
      total_amount: 10000,
      status: 'sent',
      client_id: blockedClientId,
      currency_code: 'USD',
      client_contract_id: blockedDefault.clientContractId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    const result = await (setupBilling as any)(
      user,
      { tenant: tenantId },
      {
        serviceTypeId,
        serviceName: 'Managed IT',
        serviceDescription: 'Core support',
        servicePrice: '150',
        serviceBillingMode: 'hourly',
        currencyCode: ' aud ',
      }
    );

    expect(result.success).toBe(true);

    const createdService = await db('service_catalog').where({ tenant: tenantId, service_id: result.data.serviceId }).first();
    const createdPrice = await db('service_prices').where({ tenant: tenantId, service_id: result.data.serviceId }).first();
    expect(createdService.cost_currency).toBe('AUD');
    expect(createdPrice.currency_code).toBe('AUD');

    const settings = await db('default_billing_settings').where({ tenant: tenantId }).first();
    expect(settings.default_currency_code).toBe('AUD');

    // MSP system client and its default contract both updated from USD -> AUD
    expect((await db('clients').where({ tenant: tenantId, client_id: mspClientId }).first()).default_currency_code).toBe('AUD');
    expect((await db('contracts').where({ tenant: tenantId, contract_id: mspDefault.contractId }).first()).currency_code).toBe('AUD');

    // Ineligible USD client preserved on USD (both client and default contract)
    expect((await db('clients').where({ tenant: tenantId, client_id: blockedClientId }).first()).default_currency_code).toBe('USD');
    expect((await db('contracts').where({ tenant: tenantId, contract_id: blockedDefault.contractId }).first()).currency_code).toBe('USD');

    // Distinct EUR client preserved on EUR
    expect((await db('clients').where({ tenant: tenantId, client_id: eurClientId }).first()).default_currency_code).toBe('EUR');
    expect((await db('contracts').where({ tenant: tenantId, contract_id: eurDefault.contractId }).first()).currency_code).toBe('EUR');
  });

  it('keeps AUD tenant default, clients, and default contracts intact and prices new service in AUD when setupBilling is called without an explicit currencyCode', async () => {
    await db('default_billing_settings').insert({
      tenant: tenantId,
      zero_dollar_invoice_handling: 'normal',
      suppress_zero_dollar_invoices: false,
      default_currency_code: 'AUD',
    });

    const mspClientId = uuidv4();
    const clientId = uuidv4();
    await db('clients').insert([
      {
        tenant: tenantId,
        client_id: mspClientId,
        client_name: 'IT Initiative AU',
        is_inactive: false,
        default_currency_code: 'AUD',
        properties: JSON.stringify({ is_system_client: true }),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      },
      {
        tenant: tenantId,
        client_id: clientId,
        client_name: 'Sydney Client',
        is_inactive: false,
        default_currency_code: 'AUD',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      },
    ]);

    const mspDefault = await ensureDefaultContractForClient(db, { tenant: tenantId, clientId: mspClientId });
    const clientDefault = await ensureDefaultContractForClient(db, { tenant: tenantId, clientId });

    const result = await (setupBilling as any)(
      user,
      { tenant: tenantId },
      {
        serviceTypeId,
        serviceName: 'Additional AU Service',
        serviceDescription: 'Added on reopened onboarding wizard',
        servicePrice: '200',
        serviceBillingMode: 'hourly',
      }
    );

    expect(result.success).toBe(true);

    // Tenant default, clients, and system-managed default contracts remain AUD
    expect((await db('default_billing_settings').where({ tenant: tenantId }).first()).default_currency_code).toBe('AUD');
    expect((await db('clients').where({ tenant: tenantId, client_id: mspClientId }).first()).default_currency_code).toBe('AUD');
    expect((await db('contracts').where({ tenant: tenantId, contract_id: mspDefault.contractId }).first()).currency_code).toBe('AUD');
    expect((await db('clients').where({ tenant: tenantId, client_id: clientId }).first()).default_currency_code).toBe('AUD');
    expect((await db('contracts').where({ tenant: tenantId, contract_id: clientDefault.contractId }).first()).currency_code).toBe('AUD');

    // Newly created service and price inherit the saved AUD tenant default
    const createdService = await db('service_catalog').where({ tenant: tenantId, service_id: result.data.serviceId }).first();
    const createdPrice = await db('service_prices').where({ tenant: tenantId, service_id: result.data.serviceId }).first();
    expect(createdService.cost_currency).toBe('AUD');
    expect(createdPrice.currency_code).toBe('AUD');
  });

  it('fresh tenant with no default_billing_settings row falls back to USD for new service when currencyCode is omitted without overwriting settings or clients', async () => {
    const mspClientId = uuidv4();
    await db('clients').insert({
      tenant: tenantId,
      client_id: mspClientId,
      client_name: 'Fresh MSP',
      is_inactive: false,
      default_currency_code: 'USD',
      properties: JSON.stringify({ is_system_client: true }),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const mspDefault = await ensureDefaultContractForClient(db, { tenant: tenantId, clientId: mspClientId });

    const result = await (setupBilling as any)(
      user,
      { tenant: tenantId },
      {
        serviceTypeId,
        serviceName: 'Starter Support',
        serviceDescription: 'First-time default service',
        servicePrice: '100',
        serviceBillingMode: 'hourly',
      }
    );

    expect(result.success).toBe(true);

    const createdService = await db('service_catalog').where({ tenant: tenantId, service_id: result.data.serviceId }).first();
    const createdPrice = await db('service_prices').where({ tenant: tenantId, service_id: result.data.serviceId }).first();
    expect(createdService.cost_currency).toBe('USD');
    expect(createdPrice.currency_code).toBe('USD');

    // No default_billing_settings row was created/overwritten and clients/contracts remain untouched
    expect(await db('default_billing_settings').where({ tenant: tenantId }).first()).toBeUndefined();
    expect((await db('clients').where({ tenant: tenantId, client_id: mspClientId }).first()).default_currency_code).toBe('USD');
    expect((await db('contracts').where({ tenant: tenantId, contract_id: mspDefault.contractId }).first()).currency_code).toBe('USD');
  });
});
