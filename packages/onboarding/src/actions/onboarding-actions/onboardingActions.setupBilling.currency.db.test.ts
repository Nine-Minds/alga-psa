import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import {
  createTenant,
  createTestDbConnection,
} from '../../../../../shared/workflow/runtime/actions/__tests__/_dbTestUtils';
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

function wireLocalSecretsIfNeeded(): void {
  if (process.env.CI) return;
  const repoRoot = path.resolve(__dirname, '../../../../..');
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
  process.env.DB_USER_SERVER = 'app_user';
  process.env.DB_PASSWORD_ADMIN = readSecret('postgres_password') || 'postpass123';
  process.env.DB_PASSWORD_SERVER = readSecret('db_password_server') || 'postpass123';
  process.env.DB_NAME_SERVER = process.env.TEST_DB_NAME || 'test_onboarding_billing_currency';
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
    db = await createTestDbConnection();
    dbContext.db = db;
  }, 180_000);

  beforeEach(async () => {
    tenantId = await createTenant(db, `Onboarding AUD Tenant ${uuidv4().slice(0, 6)}`);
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
});
