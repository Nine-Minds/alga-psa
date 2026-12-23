import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { knex, type Knex } from 'knex';

const require = createRequire(import.meta.url);
const MIGRATION = require(
  path.resolve(__dirname, '..', '20261223012930_backfill_system_managed_default_contract_currency.cjs')
);

let db: Knex | undefined;
let reachable = false;

const T_AUD = '00000000-0000-0000-0000-000000000101';
const T_GBP = '00000000-0000-0000-0000-000000000102';
const T_USD = '00000000-0000-0000-0000-000000000103';

let seq = 0;
const uuid = () => `30000000-0000-0000-0000-${String(++seq).padStart(12, '0')}`;

function readLocalPostgresPassword(): string | undefined {
  try {
    return fs.readFileSync(path.resolve(__dirname, '../../..', 'secrets', 'postgres_password'), 'utf8').trim();
  } catch {
    return undefined;
  }
}

beforeAll(async () => {
  const localPassword = !process.env.CI ? readLocalPostgresPassword() : undefined;
  const connection = knex({
    client: 'pg',
    connection: {
      host: !process.env.CI ? '127.0.0.1' : (process.env.DB_HOST || '127.0.0.1'),
      port: Number(!process.env.CI ? (process.env.TEST_DB_PORT || 5432) : (process.env.DB_PORT || 5432)),
      user: !process.env.CI ? 'postgres' : (process.env.DB_USER_ADMIN || 'postgres'),
      password: localPassword || process.env.DB_PASSWORD_ADMIN || 'postgres',
      database: 'postgres',
    },
    pool: { min: 1, max: 1 },
  });
  try {
    await connection.raw('SELECT 1');
    reachable = true;
    db = connection;
  } catch {
    await connection.destroy().catch(() => undefined);
    return;
  }

  await db.raw(`
    CREATE TEMP TABLE default_billing_settings (
      tenant uuid PRIMARY KEY,
      default_currency_code varchar(10)
    );
    CREATE TEMP TABLE tenant_settings (
      tenant uuid PRIMARY KEY,
      settings jsonb
    );
    CREATE TEMP TABLE clients (
      tenant uuid NOT NULL,
      client_id uuid NOT NULL,
      client_name text,
      default_currency_code varchar(10) NOT NULL DEFAULT 'USD',
      properties jsonb,
      updated_at timestamptz
    );
    CREATE TEMP TABLE tenant_companies (
      tenant uuid NOT NULL,
      client_id uuid NOT NULL,
      is_default boolean NOT NULL DEFAULT false,
      deleted_at timestamptz
    );
    CREATE TEMP TABLE contracts (
      tenant uuid NOT NULL,
      contract_id uuid NOT NULL,
      contract_name text,
      currency_code varchar(10) NOT NULL DEFAULT 'USD',
      is_active boolean NOT NULL DEFAULT true,
      status text NOT NULL DEFAULT 'active',
      is_template boolean NOT NULL DEFAULT false,
      owner_client_id uuid,
      is_system_managed_default boolean NOT NULL DEFAULT false,
      updated_at timestamptz
    );
    CREATE TEMP TABLE client_contracts (
      tenant uuid NOT NULL,
      client_contract_id uuid NOT NULL,
      client_id uuid NOT NULL,
      contract_id uuid NOT NULL,
      start_date date NOT NULL,
      end_date date,
      is_active boolean NOT NULL DEFAULT true
    );
    CREATE TEMP TABLE contract_lines (
      tenant uuid NOT NULL,
      contract_line_id uuid NOT NULL,
      contract_id uuid NOT NULL
    );
    CREATE TEMP TABLE invoices (
      tenant uuid NOT NULL,
      invoice_id uuid NOT NULL,
      client_id uuid,
      client_contract_id uuid,
      status text
    );
    CREATE TEMP TABLE invoice_charges (
      tenant uuid NOT NULL,
      item_id uuid NOT NULL,
      invoice_id uuid,
      client_contract_id uuid
    );
    CREATE TEMP TABLE ticket_materials (
      tenant uuid NOT NULL,
      ticket_material_id uuid NOT NULL,
      contract_id uuid,
      is_billed boolean DEFAULT false,
      billed_invoice_id uuid
    );
  `);
}, 30_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

beforeEach(async () => {
  if (!db) return;
  await db.raw(`
    TRUNCATE
      default_billing_settings,
      tenant_settings,
      clients,
      tenant_companies,
      contracts,
      client_contracts,
      contract_lines,
      invoices,
      invoice_charges,
      ticket_materials
  `);
});

async function seedClientWithDefault(params: {
  tenant: string;
  clientCurrency: string;
  contractCurrency?: string | null;
  isDefaultCompany?: boolean;
  isSystemProp?: boolean;
  isTemplate?: boolean;
}) {
  const clientId = uuid();
  await db!('clients').insert({
    tenant: params.tenant,
    client_id: clientId,
    client_name: `Client ${clientId.slice(-4)}`,
    default_currency_code: params.clientCurrency,
    properties: params.isSystemProp ? JSON.stringify({ is_system_client: true }) : null,
  });

  if (params.isDefaultCompany) {
    await db!('tenant_companies').insert({
      tenant: params.tenant,
      client_id: clientId,
      is_default: true,
      deleted_at: null,
    });
  }

  let contractId: string | null = null;
  let clientContractId: string | null = null;
  if (params.contractCurrency !== null) {
    contractId = uuid();
    clientContractId = uuid();
    await db!('contracts').insert({
      tenant: params.tenant,
      contract_id: contractId,
      contract_name: 'System-managed default contract',
      currency_code: params.contractCurrency ?? params.clientCurrency,
      is_active: true,
      status: 'active',
      is_template: params.isTemplate ?? false,
      owner_client_id: clientId,
      is_system_managed_default: true,
    });
    await db!('client_contracts').insert({
      tenant: params.tenant,
      client_contract_id: clientContractId,
      client_id: clientId,
      contract_id: contractId,
      start_date: '2025-01-01',
      end_date: null,
      is_active: true,
    });
  }

  return { clientId, contractId, clientContractId };
}

describe('backfill_system_managed_default_contract_currency migration', () => {
  it('heals Case B (USD MSP system client vs non-USD tenant default) and Case A (mismatched default contract vs client currency) and is idempotent', async (ctx) => {
    if (!reachable) return ctx.skip();

    await db!('default_billing_settings').insert([
      { tenant: T_AUD, default_currency_code: 'AUD' },
      { tenant: T_GBP, default_currency_code: 'GBP' },
      { tenant: T_USD, default_currency_code: 'USD' },
    ]);

    // Case B via tenant_companies.is_default = true (with USD default contract)
    const mspViaCompany = await seedClientWithDefault({
      tenant: T_AUD,
      clientCurrency: 'USD',
      contractCurrency: 'USD',
      isDefaultCompany: true,
    });
    // Case B via properties->>'is_system_client' = 'true' (without default contract)
    const mspViaProp = await seedClientWithDefault({
      tenant: T_GBP,
      clientCurrency: 'USD',
      contractCurrency: null,
      isSystemProp: true,
    });
    // Regular non-system USD client on AUD tenant should NOT be changed by Case B
    const regularUsdClient = await seedClientWithDefault({
      tenant: T_AUD,
      clientCurrency: 'USD',
      contractCurrency: 'USD',
    });
    // Case A: client already AUD, default contract still USD
    const caseAClient = await seedClientWithDefault({
      tenant: T_AUD,
      clientCurrency: 'AUD',
      contractCurrency: 'USD',
    });
    // Template row with is_system_managed_default = true should NEVER be touched
    const templateRow = await seedClientWithDefault({
      tenant: T_AUD,
      clientCurrency: 'AUD',
      contractCurrency: 'USD',
      isTemplate: true,
    });

    const firstRun = await MIGRATION.backfillSystemManagedDefaultContractCurrency(db!);
    expect(firstRun).toEqual({
      updatedClientsCaseB: 2,
      updatedContractsCaseB: 1,
      skippedCaseB: 0,
      updatedContractsCaseA: 1,
      skippedCaseA: 0,
    });

    expect((await db!('clients').where({ tenant: T_AUD, client_id: mspViaCompany.clientId }).first()).default_currency_code).toBe('AUD');
    expect((await db!('contracts').where({ tenant: T_AUD, contract_id: mspViaCompany.contractId }).first()).currency_code).toBe('AUD');

    expect((await db!('clients').where({ tenant: T_GBP, client_id: mspViaProp.clientId }).first()).default_currency_code).toBe('GBP');

    expect((await db!('clients').where({ tenant: T_AUD, client_id: regularUsdClient.clientId }).first()).default_currency_code).toBe('USD');
    expect((await db!('contracts').where({ tenant: T_AUD, contract_id: regularUsdClient.contractId }).first()).currency_code).toBe('USD');

    expect((await db!('contracts').where({ tenant: T_AUD, contract_id: caseAClient.contractId }).first()).currency_code).toBe('AUD');
    expect((await db!('contracts').where({ tenant: T_AUD, contract_id: templateRow.contractId }).first()).currency_code).toBe('USD');

    // Re-running up() must be a clean idempotent no-op
    const secondRun = await MIGRATION.backfillSystemManagedDefaultContractCurrency(db!);
    expect(secondRun).toEqual({
      updatedClientsCaseB: 0,
      updatedContractsCaseB: 0,
      skippedCaseB: 0,
      updatedContractsCaseA: 0,
      skippedCaseA: 0,
    });
  });

  it('skips every safety blocker and allows voided-only invoices + non-blocking non-default contracts', async (ctx) => {
    if (!reachable) return ctx.skip();

    await db!('default_billing_settings').insert({ tenant: T_AUD, default_currency_code: 'AUD' });

    // 1. Blocked by active non-default USD contract
    const blockedActive = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    const activeNonDefaultId = uuid();
    await db!('contracts').insert({
      tenant: T_AUD,
      contract_id: activeNonDefaultId,
      currency_code: 'USD',
      is_active: true,
      status: 'active',
      is_template: false,
      owner_client_id: blockedActive.clientId,
      is_system_managed_default: false,
    });
    await db!('client_contracts').insert({
      tenant: T_AUD,
      client_contract_id: uuid(),
      client_id: blockedActive.clientId,
      contract_id: activeNonDefaultId,
      start_date: '2025-01-01',
      end_date: null,
      is_active: true,
    });

    // 2. Blocked by confirmed future-start scheduled non-default USD contract
    const blockedScheduled = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    const schedId = uuid();
    await db!('contracts').insert({
      tenant: T_AUD,
      contract_id: schedId,
      currency_code: 'USD',
      is_active: true,
      status: 'active',
      is_template: false,
      owner_client_id: blockedScheduled.clientId,
      is_system_managed_default: false,
    });
    await db!('client_contracts').insert({
      tenant: T_AUD,
      client_contract_id: uuid(),
      client_id: blockedScheduled.clientId,
      contract_id: schedId,
      start_date: '2099-01-01',
      end_date: null,
      is_active: true,
    });

    // 3. Blocked by contract_lines on default contract
    const blockedLine = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    await db!('contract_lines').insert({
      tenant: T_AUD,
      contract_line_id: uuid(),
      contract_id: blockedLine.contractId,
    });

    // 4. Blocked by direct non-voided invoice on default contract
    const blockedDirectInv = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    await db!('invoices').insert({
      tenant: T_AUD,
      invoice_id: uuid(),
      client_id: blockedDirectInv.clientId,
      client_contract_id: blockedDirectInv.clientContractId,
      status: 'sent',
    });

    // 5. Blocked by non-voided invoice_charges on default contract
    const blockedCharge = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    const sentInvId = uuid();
    await db!('invoices').insert({
      tenant: T_AUD,
      invoice_id: sentInvId,
      client_id: blockedCharge.clientId,
      status: 'paid',
    });
    await db!('invoice_charges').insert({
      tenant: T_AUD,
      item_id: uuid(),
      invoice_id: sentInvId,
      client_contract_id: blockedCharge.clientContractId,
    });

    // 6. Blocked by unbilled ticket_materials on default contract
    const blockedMaterial = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    await db!('ticket_materials').insert({
      tenant: T_AUD,
      ticket_material_id: uuid(),
      contract_id: blockedMaterial.contractId,
      is_billed: false,
      billed_invoice_id: null,
    });

    // 7. ALLOWED: voided-only invoices ('cancelled' & 'void') + expired/draft non-default contracts
    const allowedVoided = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    const cancelledInvId = uuid();
    await db!('invoices').insert({
      tenant: T_AUD,
      invoice_id: cancelledInvId,
      client_id: allowedVoided.clientId,
      client_contract_id: allowedVoided.clientContractId,
      status: 'cancelled',
    });
    await db!('invoice_charges').insert({
      tenant: T_AUD,
      item_id: uuid(),
      invoice_id: cancelledInvId,
      client_contract_id: allowedVoided.clientContractId,
    });
    await db!('ticket_materials').insert({
      tenant: T_AUD,
      ticket_material_id: uuid(),
      contract_id: allowedVoided.contractId,
      is_billed: true,
      billed_invoice_id: cancelledInvId,
    });
    const expiredNonDefault = uuid();
    await db!('contracts').insert({
      tenant: T_AUD,
      contract_id: expiredNonDefault,
      currency_code: 'USD',
      is_active: true,
      status: 'active',
      is_template: false,
      owner_client_id: allowedVoided.clientId,
      is_system_managed_default: false,
    });
    await db!('client_contracts').insert({
      tenant: T_AUD,
      client_contract_id: uuid(),
      client_id: allowedVoided.clientId,
      contract_id: expiredNonDefault,
      start_date: '2020-01-01',
      end_date: '2021-01-01',
      is_active: true,
    });

    // 8. Tenant isolation: a non-voided invoice on T_GBP with the same client_contract_id does NOT block T_AUD
    const isolatedAllowed = await seedClientWithDefault({ tenant: T_AUD, clientCurrency: 'AUD', contractCurrency: 'USD' });
    await db!('invoices').insert({
      tenant: T_GBP,
      invoice_id: uuid(),
      client_id: isolatedAllowed.clientId,
      client_contract_id: isolatedAllowed.clientContractId,
      status: 'sent',
    });

    const summary = await MIGRATION.backfillSystemManagedDefaultContractCurrency(db!);
    expect(summary).toEqual({
      updatedClientsCaseB: 0,
      updatedContractsCaseB: 0,
      skippedCaseB: 0,
      updatedContractsCaseA: 2,
      skippedCaseA: 6,
    });

    for (const blocked of [
      blockedActive,
      blockedScheduled,
      blockedLine,
      blockedDirectInv,
      blockedCharge,
      blockedMaterial,
    ]) {
      expect((await db!('contracts').where({ tenant: T_AUD, contract_id: blocked.contractId }).first()).currency_code).toBe('USD');
    }

    expect((await db!('contracts').where({ tenant: T_AUD, contract_id: allowedVoided.contractId }).first()).currency_code).toBe('AUD');
    expect((await db!('contracts').where({ tenant: T_AUD, contract_id: isolatedAllowed.contractId }).first()).currency_code).toBe('AUD');
  });
});
