import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from './_dbTestUtils';

// T002 needs the tenant-settings write to fail *after* the client propagation,
// so the injection sits in the tenant-scoped table factory while the
// transaction, the client rows, and the rollback all stay real.
const injection = vi.hoisted(() => ({ failSettingsWrite: false }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    tenantDb: (conn: Knex | Knex.Transaction, tenant: string) => {
      const real = actual.tenantDb(conn, tenant);
      return {
        ...real,
        table: (tableExpression: string) => {
          const builder = real.table(tableExpression) as Knex.QueryBuilder;
          if (injection.failSettingsWrite && tableExpression === 'default_billing_settings') {
            builder.update = (() => {
              throw new Error('injected tenant settings write failure');
            }) as unknown as Knex.QueryBuilder['update'];
          }
          return builder;
        },
      };
    },
  };
});

import { hasPermission } from '@alga-psa/auth/rbac';
import { updateDefaultBillingSettings } from './billingSettingsActions';
import { ensureDefaultContractForClient } from '@alga-psa/shared/billingClients/defaultContract';
import { ensureClientDefaultBillingProfile } from '@alga-psa/shared/billingClients/billingProfiles';
import {
  activateClientContractAssignment,
  createClientContractAssignment,
} from '@alga-psa/shared/billingClients/clientContracts';
import { BillingEngine } from '../lib/billing/billingEngine';
import { applyContractHeaderUpdate, ContractUpdateError } from '../lib/contractUpdate';
import { deleteContractWithEvents, ContractDeletionError } from '../lib/contractDeletion';

const user = { user_id: 'test-user', user_type: 'internal' as const };

const tenantA = uuidv4();
const tenantB = uuidv4();
const clientAud = uuidv4();
const clientEur = uuidv4();
const clientAud2 = uuidv4();
const clientOtherTenant = uuidv4();

let db: Knex;

const seedClients = async (): Promise<void> => {
  await db('clients').insert([
    {
      tenant: tenantA,
      client_id: clientAud,
      client_name: 'USD follower one',
      is_inactive: false,
      default_currency_code: 'USD',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    },
    {
      tenant: tenantA,
      client_id: clientEur,
      client_name: 'EUR override',
      is_inactive: false,
      default_currency_code: 'EUR',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    },
    {
      tenant: tenantA,
      client_id: clientAud2,
      client_name: 'USD follower two',
      is_inactive: false,
      default_currency_code: 'USD',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    },
    {
      tenant: tenantB,
      client_id: clientOtherTenant,
      client_name: 'Other tenant USD follower',
      is_inactive: false,
      default_currency_code: 'USD',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    },
  ]);
};

const readCurrency = async (clientId: string): Promise<string | undefined> => {
  const row = await db('clients').where({ client_id: clientId }).first();
  return row?.default_currency_code;
};

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();

  await db('tenants').insert([
    {
      tenant: tenantA,
      client_name: 'Currency propagation A',
      email: `currency-a-${tenantA.slice(0, 8)}@example.invalid`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    },
    {
      tenant: tenantB,
      client_name: 'Currency propagation B',
      email: `currency-b-${tenantB.slice(0, 8)}@example.invalid`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    },
  ]);
});

beforeEach(async () => {
  injection.failSettingsWrite = false;
  (hasPermission as Mock).mockReset().mockResolvedValue(true);
  await db('invoices').whereIn('tenant', [tenantA, tenantB]).del();
  await db('client_billing_cycles').whereIn('tenant', [tenantA, tenantB]).del();
  await db('client_billing_profiles').whereIn('tenant', [tenantA, tenantB]).del();
  await db('contract_lines').whereIn('tenant', [tenantA, tenantB]).del();
  await db('client_contracts').whereIn('tenant', [tenantA, tenantB]).del();
  await db('contracts').whereIn('tenant', [tenantA, tenantB]).del();
  await db('tenant_companies').whereIn('tenant', [tenantA, tenantB]).del();
  await db('clients').whereIn('tenant', [tenantA, tenantB]).del();
  await db('default_billing_settings').whereIn('tenant', [tenantA, tenantB]).del();
  // Create the settings rows through the action so every NOT NULL column gets
  // its real default, then start both tenants on USD.
  await (updateDefaultBillingSettings as any)(user, { tenant: tenantA }, { defaultCurrencyCode: 'USD' });
  await (updateDefaultBillingSettings as any)(user, { tenant: tenantB }, { defaultCurrencyCode: 'USD' });
  await seedClients();
});

afterAll(async () => {
  await db('invoices').whereIn('tenant', [tenantA, tenantB]).del();
  await db('client_billing_cycles').whereIn('tenant', [tenantA, tenantB]).del();
  await db('client_billing_profiles').whereIn('tenant', [tenantA, tenantB]).del();
  await db('contract_lines').whereIn('tenant', [tenantA, tenantB]).del();
  await db('client_contracts').whereIn('tenant', [tenantA, tenantB]).del();
  await db('contracts').whereIn('tenant', [tenantA, tenantB]).del();
  await db('tenant_companies').whereIn('tenant', [tenantA, tenantB]).del();
  await db('clients').whereIn('tenant', [tenantA, tenantB]).del();
  await db('default_billing_settings').whereIn('tenant', [tenantA, tenantB]).del();
  await db('tenants').whereIn('tenant', [tenantA, tenantB]).del();
  await db.destroy().catch(() => undefined);
});

describe('updateDefaultBillingSettings client currency propagation (DB-backed)', () => {
  it('T001: updates matching tenant clients, preserves distinct currencies, and leaves other tenants alone', async () => {
    const result = await (updateDefaultBillingSettings as any)(
      user,
      { tenant: tenantA },
      { defaultCurrencyCode: 'AUD' }
    );

    expect(result).toMatchObject({
      success: true,
      previousCurrencyCode: 'USD',
      currencyCode: 'AUD',
      propagatedClientCount: 2,
      preservedClientCount: 1,
    });

    expect(await readCurrency(clientAud)).toBe('AUD');
    expect(await readCurrency(clientAud2)).toBe('AUD');
    expect(await readCurrency(clientEur)).toBe('EUR');
    expect(await readCurrency(clientOtherTenant)).toBe('USD');

    const settings = await db('default_billing_settings').where({ tenant: tenantA }).first();
    expect(settings.default_currency_code).toBe('AUD');
    const otherSettings = await db('default_billing_settings').where({ tenant: tenantB }).first();
    expect(otherSettings.default_currency_code).toBe('USD');
  });

  it('reports zero propagated and all preserved when no client matches the previous default', async () => {
    await db('clients').where({ tenant: tenantA, client_id: clientAud }).update({ default_currency_code: 'EUR' });
    await db('clients').where({ tenant: tenantA, client_id: clientAud2 }).update({ default_currency_code: 'GBP' });

    const result = await (updateDefaultBillingSettings as any)(
      user,
      { tenant: tenantA },
      { defaultCurrencyCode: 'AUD' }
    );

    expect(result).toMatchObject({
      success: true,
      propagatedClientCount: 0,
      preservedClientCount: 3,
    });
    expect(await readCurrency(clientEur)).toBe('EUR');
  });

  it('T002: an injected tenant-settings failure rolls back the client currency updates and default contract updates', async () => {
    const defaultContract = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientAud });
    injection.failSettingsWrite = true;

    await expect(
      (updateDefaultBillingSettings as any)(user, { tenant: tenantA }, { defaultCurrencyCode: 'AUD' })
    ).rejects.toThrow('injected tenant settings write failure');

    // The transaction rolled back client updates, default contract currency updates, and the settings write.
    expect(await readCurrency(clientAud)).toBe('USD');
    expect(await readCurrency(clientAud2)).toBe('USD');
    const contractRow = await db('contracts')
      .where({ tenant: tenantA, contract_id: defaultContract.contractId })
      .first();
    expect(contractRow.currency_code).toBe('USD');
    const settings = await db('default_billing_settings').where({ tenant: tenantA }).first();
    expect(settings.default_currency_code).toBe('USD');
  });

  it('updates eligible system-managed default contracts and preserves ineligible clients without diverging client and contract currencies', async () => {
    const eligibleDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientAud });
    const blockedDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientAud2 });

    // Attach a non-voided invoice to clientAud2's default contract so it is ineligible.
    await db('invoices').insert({
      tenant: tenantA,
      invoice_id: uuidv4(),
      invoice_number: `INV-BLK-${uuidv4().slice(0, 6)}`,
      invoice_date: db.fn.now(),
      due_date: db.fn.now(),
      total_amount: 5000,
      status: 'sent',
      client_id: clientAud2,
      currency_code: 'USD',
      client_contract_id: blockedDefault.clientContractId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    const result = await (updateDefaultBillingSettings as any)(
      user,
      { tenant: tenantA },
      { defaultCurrencyCode: 'AUD' }
    );

    expect(result).toMatchObject({
      success: true,
      previousCurrencyCode: 'USD',
      currencyCode: 'AUD',
      propagatedClientCount: 1,
      preservedClientCount: 2,
    });

    expect(await readCurrency(clientAud)).toBe('AUD');
    expect(
      (await db('contracts').where({ tenant: tenantA, contract_id: eligibleDefault.contractId }).first()).currency_code
    ).toBe('AUD');

    // Ineligible client keeps BOTH client currency and default contract currency on USD.
    expect(await readCurrency(clientAud2)).toBe('USD');
    expect(
      (await db('contracts').where({ tenant: tenantA, contract_id: blockedDefault.contractId }).first()).currency_code
    ).toBe('USD');
    expect(await readCurrency(clientEur)).toBe('EUR');
  });

  it('reconciles a mismatched default contract for a client already at the target currency without distorting counts', async () => {
    const alreadyAudDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientAud });
    // Simulate legacy drift: client already AUD, default contract stuck at USD.
    await db('clients').where({ tenant: tenantA, client_id: clientAud }).update({ default_currency_code: 'AUD' });

    const result = await (updateDefaultBillingSettings as any)(
      user,
      { tenant: tenantA },
      { defaultCurrencyCode: 'AUD' }
    );

    expect(result).toMatchObject({
      success: true,
      previousCurrencyCode: 'USD',
      currencyCode: 'AUD',
      propagatedClientCount: 1, // only clientAud2 transitioned from USD -> AUD
      preservedClientCount: 2,
    });
    expect(
      (await db('contracts').where({ tenant: tenantA, contract_id: alreadyAudDefault.contractId }).first()).currency_code
    ).toBe('AUD');
  });

  it('end-to-end regression: MSP system client USD -> AUD allows AUD contract creation/activation, billing evaluation without mixed-currency conflict, and keeps manual edit/delete guards intact', async () => {
    // 1. Provision an MSP system client on USD with a USD system-managed default contract.
    await db('clients')
      .where({ tenant: tenantA, client_id: clientAud })
      .update({
        properties: JSON.stringify({ is_system_client: true }),
      });
    await db('tenant_companies').insert({
      tenant: tenantA,
      client_id: clientAud,
      is_default: true,
      deleted_at: null,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const mspDefault = await ensureDefaultContractForClient(db, { tenant: tenantA, clientId: clientAud });
    expect(
      (await db('contracts').where({ tenant: tenantA, contract_id: mspDefault.contractId }).first()).currency_code
    ).toBe('USD');

    // 2. Switch tenant currency to AUD.
    const settingsResult = await (updateDefaultBillingSettings as any)(
      user,
      { tenant: tenantA },
      { defaultCurrencyCode: 'AUD' }
    );
    expect(settingsResult).toMatchObject({ success: true, currencyCode: 'AUD' });
    expect(await readCurrency(clientAud)).toBe('AUD');
    const updatedDefaultContract = await db('contracts')
      .where({ tenant: tenantA, contract_id: mspDefault.contractId })
      .first();
    expect(updatedDefaultContract.currency_code).toBe('AUD');

    // 3. Create & activate an AUD contract assignment for the MSP client — must NOT throw mixed-currency error.
    const audContractId = uuidv4();
    await db('contracts').insert({
      tenant: tenantA,
      contract_id: audContractId,
      contract_name: 'MSP Internal AUD Retainer',
      billing_frequency: 'monthly',
      currency_code: 'AUD',
      is_active: false,
      status: 'draft',
      is_template: false,
      owner_client_id: clientAud,
      is_system_managed_default: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await db('contract_lines').insert({
      tenant: tenantA,
      contract_line_id: uuidv4(),
      contract_id: audContractId,
      contract_line_name: 'AUD Managed Support',
      billing_frequency: 'monthly',
      is_custom: true,
      contract_line_type: 'hourly',
      is_active: true,
      is_template: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const draftAssignment = await createClientContractAssignment(db, tenantA, {
      client_id: clientAud,
      contract_id: audContractId,
      start_date: '2026-01-01',
      end_date: null,
      is_active: false,
    });
    const activatedAssignment = await db.transaction((trx) =>
      activateClientContractAssignment(trx, tenantA, draftAssignment.client_contract_id)
    );
    expect(activatedAssignment.is_active).toBe(true);

    // Also verify direct active AUD assignment creation succeeds cleanly.
    const audActiveContractId = uuidv4();
    await db('contracts').insert({
      tenant: tenantA,
      contract_id: audActiveContractId,
      contract_name: 'MSP Direct Active AUD Contract',
      billing_frequency: 'monthly',
      currency_code: 'AUD',
      is_active: true,
      status: 'active',
      is_template: false,
      owner_client_id: clientAud,
      is_system_managed_default: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const directAssignment = await createClientContractAssignment(db, tenantA, {
      client_id: clientAud,
      contract_id: audActiveContractId,
      start_date: '2026-01-01',
      end_date: null,
      is_active: true,
    });
    expect(directAssignment.is_active).toBe(true);

    // 4. BillingEngine evaluation has no mixed-currency bucket conflict.
    const defaultProfileId = await db.transaction((trx) =>
      ensureClientDefaultBillingProfile(trx, tenantA, clientAud, { clientName: 'USD follower one' })
    );
    const billingCycleId = uuidv4();
    await db('client_billing_cycles').insert({
      tenant: tenantA,
      billing_cycle_id: billingCycleId,
      client_id: clientAud,
      billing_profile_id: defaultProfileId,
      billing_cycle: 'monthly',
      effective_date: '2026-01-01',
      period_start_date: '2026-01-01',
      period_end_date: '2026-01-31',
      is_active: true,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const billingResult = await db.transaction((trx) => {
      const engine = BillingEngine.forTransaction(trx, tenantA);
      return engine.calculateBilling(
        clientAud,
        '2026-01-01' as any,
        '2026-01-31' as any,
        billingCycleId
      );
    });
    expect(billingResult.error).toBeUndefined();
    expect(billingResult.currency_code).toBe('AUD');

    // 5. Manual edit & manual delete guards on the system-managed default contract remain enforced.
    await expect(
      db.transaction((trx) =>
        applyContractHeaderUpdate(trx, tenantA, updatedDefaultContract, { currency_code: 'EUR' }, user.user_id)
      )
    ).rejects.toThrow(ContractUpdateError);

    await expect(
      deleteContractWithEvents(db, tenantA, mspDefault.contractId, user.user_id)
    ).rejects.toThrow(ContractDeletionError);
  });
});
