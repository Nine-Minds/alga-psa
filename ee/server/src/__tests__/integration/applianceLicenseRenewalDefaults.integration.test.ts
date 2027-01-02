import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const state = vi.hoisted(() => ({
  db: null as unknown as Knex,
  tenant: '',
  contactId: '',
}));

vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }) },
}));
vi.mock('@alga-psa/db/admin.js', () => ({
  getAdminConnection: vi.fn(async () => state.db),
}));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: vi.fn(async () => state.db),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn({ contact_id: state.contactId, tenant: state.tenant }, { tenant: state.tenant }, ...args),
}));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: state.db, tenant: state.tenant })),
  };
});
vi.mock('../../../../temporal-workflows/src/services/email-service', () => ({ emailService: {} }));

import { upsertLicenseContract } from '../../../../temporal-workflows/src/activities/appliance-license-activities';
import { getClientLicenses } from '../../../../../packages/client-portal/src/actions/client-portal-actions/client-licenses';

const require = createRequire(import.meta.url);
const backfillMigration = require('../../../migrations/20270102035311_fix_appliance_license_renewal_defaults.cjs');

let db: Knex;

async function seedTenantClient(trx: Knex.Transaction, defaultRenewalMode: 'manual' | 'auto' | 'none') {
  const tenant = randomUUID();
  const clientId = randomUUID();
  const contactId = randomUUID();

  await trx('tenants').insert({
    tenant,
    client_name: 'License Renewal Tenant',
    email: `license-renewal-${tenant}@example.test`,
  });
  await trx('default_billing_settings').insert({
    tenant,
    default_renewal_mode: defaultRenewalMode,
  });
  await trx('clients').insert({
    tenant,
    client_id: clientId,
    client_name: 'License Renewal Customer',
  });
  await trx('contacts').insert({
    tenant,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: 'Portal Contact',
    email: `portal-${contactId}@example.test`,
  });

  state.db = trx;
  state.tenant = tenant;
  state.contactId = contactId;

  return { tenant, clientId, contactId };
}

describe('appliance license renewal defaults (DB integration)', () => {
  beforeAll(async () => {
    process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
    process.env.DB_PORT = process.env.DB_PORT || '5432';
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('persists use_tenant_renewal_defaults=false so getClientLicenses returns auto for connected monthly/annual and manual for airgap regardless of tenant defaults', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId } = await seedTenantClient(trx, 'manual');
      const exp = Math.floor(Date.now() / 1000) + 30 * 86_400;

      const monthly = await upsertLicenseContract({
        tenant,
        clientId,
        tier: 'pro',
        seats: 5,
        transport: 'connected-monthly',
        stripeSubId: 'sub_monthly_1',
        exp,
      });
      const annual = await upsertLicenseContract({
        tenant,
        clientId,
        tier: 'pro',
        seats: 10,
        transport: 'connected-annual',
        stripeSubId: 'sub_annual_1',
        exp,
      });
      const airgap = await upsertLicenseContract({
        tenant,
        clientId,
        tier: 'pro',
        seats: 25,
        transport: 'airgap-annual',
        stripeSubId: 'sub_airgap_1',
        exp,
      });

      // Verify renewal update branch also keeps use_tenant_renewal_defaults = false even if tampered.
      await trx('client_contracts')
        .where({ tenant, client_contract_id: monthly.clientContractId })
        .update({ use_tenant_renewal_defaults: true });
      await upsertLicenseContract({
        tenant,
        clientId,
        tier: 'pro',
        seats: 5,
        transport: 'connected-monthly',
        stripeSubId: 'sub_monthly_1',
        exp: exp + 30 * 86_400,
      });

      const licenses = await getClientLicenses();
      const byId = new Map(licenses.map((license) => [license.clientContractId, license]));

      expect(byId.get(monthly.clientContractId)?.renewalMode).toBe('auto');
      expect(byId.get(annual.clientContractId)?.renewalMode).toBe('auto');
      expect(byId.get(airgap.clientContractId)?.renewalMode).toBe('manual');
    } finally {
      await trx.rollback();
    }
  });

  it('backfills legacy appliance license contracts without touching non-license contracts and is idempotent on re-run', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, clientId } = await seedTenantClient(trx, 'manual');
      const legacyContractId = randomUUID();
      const legacyClientContractId = randomUUID();
      const nonLicenseContractId = randomUUID();
      const nonLicenseClientContractId = randomUUID();

      await trx('contracts').insert([
        {
          contract_id: legacyContractId,
          tenant,
          contract_name: 'Alga Appliance License — pro',
          contract_description: 'Appliance Enterprise license. tier:pro transport:connected-monthly stripe_sub:sub_legacy_1',
          billing_frequency: 'monthly',
          is_active: true,
          status: 'active',
          owner_client_id: clientId,
          is_template: false,
        },
        {
          contract_id: nonLicenseContractId,
          tenant,
          contract_name: 'Managed IT Support',
          contract_description: 'Standard MSP agreement (not an appliance license)',
          billing_frequency: 'monthly',
          is_active: true,
          status: 'active',
          owner_client_id: clientId,
          is_template: false,
        },
      ]);

      await trx('client_contracts').insert([
        {
          client_contract_id: legacyClientContractId,
          tenant,
          client_id: clientId,
          contract_id: legacyContractId,
          start_date: new Date('2026-12-01'),
          end_date: new Date('2027-01-01'),
          is_active: true,
          renewal_mode: 'auto',
          use_tenant_renewal_defaults: true,
          renewal_term_months: 1,
        },
        {
          client_contract_id: nonLicenseClientContractId,
          tenant,
          client_id: clientId,
          contract_id: nonLicenseContractId,
          start_date: new Date('2026-12-01'),
          end_date: new Date('2027-01-01'),
          is_active: true,
          renewal_mode: 'auto',
          use_tenant_renewal_defaults: true,
          renewal_term_months: 1,
        },
      ]);

      // Before migration, legacy license falls back to tenant default ('manual').
      const beforeLicenses = await getClientLicenses();
      expect(beforeLicenses).toHaveLength(1);
      expect(beforeLicenses[0].renewalMode).toBe('manual');

      await backfillMigration.up(trx);

      const legacyAfterFirst = await trx('client_contracts')
        .where({ tenant, client_contract_id: legacyClientContractId })
        .first('use_tenant_renewal_defaults', 'renewal_mode');
      const nonLicenseAfterFirst = await trx('client_contracts')
        .where({ tenant, client_contract_id: nonLicenseClientContractId })
        .first('use_tenant_renewal_defaults', 'renewal_mode');

      expect(legacyAfterFirst).toEqual({ use_tenant_renewal_defaults: false, renewal_mode: 'auto' });
      expect(nonLicenseAfterFirst).toEqual({ use_tenant_renewal_defaults: true, renewal_mode: 'auto' });

      const afterLicenses = await getClientLicenses();
      expect(afterLicenses).toHaveLength(1);
      expect(afterLicenses[0].renewalMode).toBe('auto');

      // Re-running the migration must be an idempotent no-op.
      await backfillMigration.up(trx);

      const legacyAfterSecond = await trx('client_contracts')
        .where({ tenant, client_contract_id: legacyClientContractId })
        .first('use_tenant_renewal_defaults', 'renewal_mode');
      const nonLicenseAfterSecond = await trx('client_contracts')
        .where({ tenant, client_contract_id: nonLicenseClientContractId })
        .first('use_tenant_renewal_defaults', 'renewal_mode');

      expect(legacyAfterSecond).toEqual({ use_tenant_renewal_defaults: false, renewal_mode: 'auto' });
      expect(nonLicenseAfterSecond).toEqual({ use_tenant_renewal_defaults: true, renewal_mode: 'auto' });
    } finally {
      await trx.rollback();
    }
  });
});
