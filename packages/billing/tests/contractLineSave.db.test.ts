import { createRequire } from 'node:module';
import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import knexLib from 'knex';
import {
  getContractLineEditVersion,
  saveContractLineEdit,
  type ContractLineEditDraft,
} from '../src/actions/contractLineSaveAction';
import { getContractLineServicesWithConfigurations } from '../src/actions/contractLineServiceActions';
import { getContractOverview } from '../src/actions/contractActions';
import { isContractLineConflict } from '../src/lib/billing/contractLineConflict';
import { ContractLineServiceConfigurationService } from '../src/services/contractLineServiceConfigurationService';
import { syncRecurringServicePeriodsForContractLine } from '../src/actions/recurringServicePeriodSync';
import { getContractLineServicesWithConfigurations } from '../src/actions/contractLineServiceActions';
import { getNextContractServiceBoundary } from '../src/actions/contractLineSemanticsActions';

// Guarded DB test (real schema) for the single-transaction Contract Lines save
// (alga-2026-0002714). Enable with CONTRACT_LINE_SAVE_DB_TESTS=1. Connection
// defaults match the local dev stack; override with CONTRACT_LINE_SAVE_DB_*.

const enabled = process.env.CONTRACT_LINE_SAVE_DB_TESTS === '1';

const config = {
  host: process.env.CONTRACT_LINE_SAVE_DB_HOST || '127.0.0.1',
  port: Number(process.env.CONTRACT_LINE_SAVE_DB_PORT || 6472),
  user: process.env.CONTRACT_LINE_SAVE_DB_USER || 'app_user',
  password: process.env.CONTRACT_LINE_SAVE_DB_PASSWORD || '',
  database: process.env.CONTRACT_LINE_SAVE_DB_NAME || 'server',
};

let db: Knex;
let tenant: string;
let userId: string;
let typeOrder = 0;
let runWithTenantCtxBase: <T>(t: string, fn: () => Promise<T>) => Promise<T>;
let runWithTenantCtx: <T>(fn: () => Promise<T>) => Promise<T>;

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => runWithTenantCtx(() => fn({ user_id: userId, user_type: 'internal', tenant }, { tenant }, ...args)),
  getSession: vi.fn(async () => ({ user: { id: userId } })),
}));
vi.mock('@alga-psa/auth/withAuth', async () => ({
  withAuth: (await import('@alga-psa/auth')).withAuth,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: db })) };
});
vi.mock('../src/lib/authHelpers', () => ({
  getAnalyticsAsync: async () => ({
    analytics: { capture: vi.fn() },
    AnalyticsEvents: { BILLING_RULE_UPDATED: 'billing_rule_updated' },
  }),
}));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContractLine: vi.fn(async () => undefined),
}));
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({
  syncPrepaidBlockIssuancesForContractLine: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
}));

const syncSpy = vi.mocked(syncRecurringServicePeriodsForContractLine);

const SNAPSHOT_TABLES = [
  'contract_lines',
  'contract_line_services',
  'contract_line_service_configuration',
  'contract_line_service_fixed_config',
  'contract_line_service_hourly_configs',
  'contract_line_buckets',
  'contract_line_bucket_services',
  'contract_line_unit_pricing_revisions',
  'contract_line_unit_pricing_revision_history',
] as const;

interface Seed {
  lineId: string;
  fixedServiceId: string;
  fixedConfigId: string;
  hourlyServiceId: string;
  hourlyConfigId: string;
  newServiceId: string;
}

describe.runIf(enabled)('saveContractLineEdit: one transaction per edit', () => {
  let seed: Seed;

  beforeAll(async () => {
    ({ runWithTenant: runWithTenantCtxBase } = await import('@alga-psa/db') as any);
    runWithTenantCtx = (fn) => runWithTenantCtxBase(tenant, fn);
    db = knexLib({ client: 'pg', connection: config, pool: { min: 0, max: 3 } });
    tenant = uuidv4();
    userId = uuidv4();
    await db('tenants').insert({ tenant, client_name: 'CL Save Tenant', email: 'clsave@test.local', billing_source: 'test' });
  });

  afterAll(async () => {
    await cleanupTenantRows();
    await db('tenants').where({ tenant }).delete();
    await db.destroy();
  });

  async function cleanupTenantRows() {
    for (const table of [
      'contract_line_unit_pricing_revision_history',
      'contract_line_unit_pricing_revisions',
      'contract_line_bucket_services',
      'contract_line_buckets',
      'contract_line_service_hourly_configs',
      'contract_line_service_fixed_config',
      'contract_line_service_configuration',
      'contract_line_services',
      'contract_lines',
      'recurring_service_periods',
      'client_contracts',
      'contracts',
      'service_prices',
      'catalog_price_books',
      'service_catalog',
      'service_types',
      'client_billing_profiles',
      'clients',
    ]) {
      await db(table).where({ tenant }).delete();
    }
  }

  async function seedService(name: string, method: 'fixed' | 'hourly'): Promise<string> {
    const typeId = uuidv4();
    const serviceId = uuidv4();
    await db('service_types').insert({ id: typeId, tenant, name: `${name} type`, is_active: true, order_number: ++typeOrder });
    await db('service_catalog').insert({
      service_id: serviceId, tenant, service_name: name, custom_service_type_id: typeId,
      billing_method: method, default_rate: 10000, unit_of_measure: method === 'hourly' ? 'hour' : 'each',
      category_id: null, tax_rate_id: null, item_kind: 'service', is_active: true, is_license: false,
    });
    return serviceId;
  }

  beforeEach(async () => {
    await cleanupTenantRows();
    syncSpy.mockClear();
    typeOrder = 0;
    const clientId = uuidv4();
    const contractId = uuidv4();
    const lineId = uuidv4();
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'CL Save Client' });
    await db('contracts').insert({ tenant, contract_id: contractId, contract_name: 'CL Save Contract', owner_client_id: clientId });
    await db('contract_lines').insert({
      tenant, contract_line_id: lineId, contract_line_name: 'CL Save Line', contract_id: contractId,
      contract_line_type: 'Fixed', billing_frequency: 'monthly', billing_timing: 'arrears',
      cadence_owner: 'client', is_active: true,
    });
    const fixedServiceId = await seedService('Fixed Svc', 'fixed');
    const hourlyServiceId = await seedService('Hourly Svc', 'hourly');
    const newServiceId = await seedService('New Svc', 'fixed');
    const svc = new ContractLineServiceConfigurationService(db, tenant);
    for (const serviceId of [fixedServiceId, hourlyServiceId]) {
      await db('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: serviceId });
    }
    const fixedConfigId = await runWithTenantCtx(() => svc.createConfiguration(
      { tenant, contract_line_id: lineId, service_id: fixedServiceId, configuration_type: 'Fixed', quantity: 2 } as any,
      { base_rate: 1000, base_rate_basis: 'per_unit' } as any,
    ));
    // This mixed historical line predates line-type validation.
    const hourlyConfigId = uuidv4();
    await db('contract_line_service_configuration').insert({
      tenant, config_id: hourlyConfigId, contract_line_id: lineId, service_id: hourlyServiceId,
      configuration_type: 'Hourly', quantity: 1,
    });
    await db('contract_line_service_hourly_configs').insert({
      tenant, config_id: hourlyConfigId, hourly_rate: 9000, minimum_billable_time: 15, round_up_to_nearest: 15,
    });
    // A shared two-member pool: overlaying either member is refused (step 5 failure).
    const bucketId = uuidv4();
    await db('contract_line_buckets').insert({
      tenant, bucket_id: bucketId, contract_line_id: lineId, bucket_name: null, total_minutes: 600,
      overage_rate: 100, allow_rollover: false, billing_period: 'monthly', after_hours_multiplier: null,
      business_hours_schedule_id: null, covers_all_services: false,
    });
    for (const serviceId of [fixedServiceId, hourlyServiceId]) {
      await db('contract_line_bucket_services').insert({
        tenant, bucket_id: bucketId, service_id: serviceId, contract_line_id: lineId, burn_multiplier: 1,
      });
    }
    seed = { lineId, fixedServiceId, fixedConfigId, hourlyServiceId, hourlyConfigId, newServiceId };
  });

  async function snapshot(): Promise<string> {
    const out: Record<string, unknown[]> = {};
    for (const table of SNAPSHOT_TABLES) {
      const rows = await db(table).where({ tenant }).select('*');
      out[table] = rows.map((r) => JSON.stringify(r)).sort();
    }
    return JSON.stringify(out);
  }

  async function version(): Promise<string> {
    const v = await getContractLineEditVersion(seed.lineId);
    expect(typeof v).toBe('string');
    return v as string;
  }

  const draft = (v: string, over: Partial<ContractLineEditDraft> = {}): ContractLineEditDraft => ({
    line: {},
    members: [],
    removed_config_ids: [],
    added_service_ids: [],
    removed_service_ids: [],
    bucket_overlays: [],
    effective_boundary: null,
    expected_version: v,
    ...over,
  });

  async function addHourlyService(rateDraft: { hourly_rate?: number }, price?: {
    currency_code: string;
    effective_date: string;
    is_retired?: boolean;
  }) {
    const { lineId } = seed;
    const line = await db('contract_lines').where({ tenant, contract_line_id: lineId }).first('contract_id');
    await db('contract_lines').where({ tenant, contract_line_id: lineId }).update({ contract_line_type: 'Hourly' });
    await db('contracts').where({ tenant, contract_id: line.contract_id }).update({ currency_code: 'JPY' });
    const serviceId = await seedService('New hourly service', 'hourly');
    if (price) await db('service_prices').insert({ tenant, service_id: serviceId, rate: 125, ...price });

    const before = await snapshot();
    const result = await saveContractLineEdit(lineId, draft(await version(), {
      line: { invoice_line_description: 'Updated description' },
      added_service_ids: [serviceId],
      members: [{
        service_id: serviceId,
        configuration_type: 'Hourly',
        quantity: 1,
        custom_rate: undefined,
        ...rateDraft,
      }],
    }));
    return { before, result, serviceId };
  }

  it.each([
    { scenario: 'no published price', price: undefined, rateDraft: { hourly_rate: undefined } },
    { scenario: 'a retired price only', price: { currency_code: 'JPY', effective_date: '2020-01-01', is_retired: true }, rateDraft: {} },
    { scenario: 'a future price only', price: { currency_code: 'JPY', effective_date: '2999-01-01' }, rateDraft: {} },
    { scenario: 'a current price in another currency only', price: { currency_code: 'USD', effective_date: '2020-01-01' }, rateDraft: {} },
  ])('rejects an untouched new Hourly addition with $scenario atomically', async ({ price, rateDraft }) => {
    const { before, result, serviceId } = await addHourlyService(rateDraft, price);
    expect(result).toMatchObject({
      messageKey: 'msp/contracts:wizardHourly.labels.hourlyRateRequiredForServices',
      messageParams: { services: 'New hourly service', currency: 'JPY' },
    });
    const identity = { tenant, contract_line_id: seed.lineId, service_id: serviceId };
    expect(await db('contract_line_services').where(identity).first()).toBeUndefined();
    expect(await db('contract_line_service_configuration').where(identity).first()).toBeUndefined();
    expect(await snapshot()).toBe(before);
  });

  it.each([
    { scenario: 'inherited', price: { currency_code: 'JPY', effective_date: '2020-01-01' }, rateDraft: {}, stored: null, effective: 125 },
    { scenario: 'positive override', price: undefined, rateDraft: { hourly_rate: 75 }, stored: 75, effective: 75 },
    { scenario: 'explicit zero', price: undefined, rateDraft: { hourly_rate: 0 }, stored: 0, effective: 0 },
  ])('reopens a new Hourly addition with its $scenario rate', async ({ price, rateDraft, stored, effective }) => {
    const { result, serviceId } = await addHourlyService(rateDraft, price);
    expect(result).toMatchObject({ status: 'saved' });
    const lines = await getContractLineServicesWithConfigurations(seed.lineId, 'live');
    if (!Array.isArray(lines)) throw new Error('Contract roster read failed');
    const member = lines.find(({ service }) => service.service_id === serviceId);
    expect(member?.configuration_missing).toBeFalsy();
    expect(member?.typeConfig).toMatchObject({ hourly_rate: stored });
    expect(member?.effective_hourly_rate).toBe(effective);
    if (stored === null) expect(member?.configuration.custom_rate).toBeNull();
  });

  it('persists inheritance, deliberate zero, and untouched hourly rates through the Lines save', async () => {
    const { lineId, hourlyServiceId, hourlyConfigId, newServiceId } = seed;
    const { contract_id: contractId } = await db('contract_lines').where({ tenant, contract_line_id: lineId }).first();
    await db('contract_lines').where({ tenant, contract_line_id: lineId }).update({ contract_line_type: 'Hourly' });
    await db('contracts').where({ tenant, contract_id: contractId }).update({ currency_code: 'JPY' });
    await db('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: newServiceId });
    await db('contract_line_service_configuration').where({ tenant, config_id: hourlyConfigId }).update({ custom_rate: 80 });
    const write = async (fields: { hourly_rate?: number | null; quantity?: number }) => saveContractLineEdit(lineId, draft(await version(), {
      members: [{ service_id: hourlyServiceId, config_id: hourlyConfigId, ...fields }],
    }));
    const stored = () => db('contract_line_service_hourly_configs').where({ tenant, config_id: hourlyConfigId }).first();

    expect(await write({ hourly_rate: 75 })).toMatchObject({ status: 'saved' });
    expect(Number((await stored()).hourly_rate)).toBe(75);
    expect(await write({ quantity: 2 })).toMatchObject({ status: 'saved' });
    expect(await db('contract_line_service_configuration').where({ tenant, config_id: hourlyConfigId }).first())
      .toMatchObject({ quantity: 2 });
    expect(Number((await stored()).hourly_rate)).toBe(75);
    expect(await write({ hourly_rate: null })).toMatchObject({ actionError: expect.stringContaining('publish a current JPY catalog price') });
    expect(Number((await stored()).hourly_rate)).toBe(75);
    await db('service_prices').insert({
      tenant, service_id: hourlyServiceId, currency_code: 'JPY', rate: 125, effective_date: '2020-01-01',
    });

    const assertRoster = async (effective: number) => {
      const lines = await getContractLineServicesWithConfigurations(lineId, 'live');
      const overview = await getContractOverview(contractId);
      expect(Array.isArray(lines)).toBe(true);
      if (!Array.isArray(lines) || !('contractLines' in overview)) throw new Error('Contract roster read failed');
      const overviewServices = overview.contractLines.find((line) => line.contract_line_id === lineId)!.services;
      expect(overview.serviceCount).toBe(3);
      expect(overviewServices.map((service) => [service.service_id, service.service_name, service.custom_rate]).sort()).toEqual(
        lines.map(({ service, effective_hourly_rate }) => [service.service_id, service.service_name, effective_hourly_rate]).sort(),
      );
      expect(lines.find(({ service }) => service.service_id === hourlyServiceId)?.effective_hourly_rate).toBe(effective);
      expect(lines.find(({ service }) => service.service_id === newServiceId)?.configuration_missing).toBe(true);
    };

    expect(await write({ hourly_rate: null })).toMatchObject({ status: 'saved' });
    expect(await stored()).toMatchObject({ hourly_rate: null, hourly_rate_explicit_zero: false });
    expect(await db('contract_line_service_configuration').where({ tenant, config_id: hourlyConfigId }).first())
      .toMatchObject({ custom_rate: null });
    await assertRoster(125);

    await db('service_prices').where({ tenant, service_id: hourlyServiceId }).delete();
    expect(await write({ hourly_rate: 0 })).toMatchObject({ status: 'saved' });
    expect(await stored()).toMatchObject({ hourly_rate_explicit_zero: true });
    expect(Number((await stored()).hourly_rate)).toBe(0);
    await assertRoster(0);
  });

  it('adds and removes a legacy Bucket membership through the transactional Lines save', async () => {
    const { lineId, newServiceId } = seed;
    const identity = { tenant, contract_line_id: lineId, service_id: newServiceId };
    await db('contract_lines').where({ tenant, contract_line_id: lineId }).update({ contract_line_type: 'Bucket' });
    const pools = () => db('contract_line_buckets').where({ tenant, contract_line_id: lineId });
    const original = await pools();
    expect(await saveContractLineEdit(lineId, draft(await version(), {
      added_service_ids: [newServiceId],
      members: [{ service_id: newServiceId, configuration_type: 'Bucket', quantity: 4 }],
    }))).toMatchObject({ status: 'saved' });
    expect(await db('contract_line_service_configuration').where(identity)).toEqual([
      expect.objectContaining({ configuration_type: 'Bucket', bucket_membership_only: true, custom_rate: null }),
    ]);
    expect(await db('contract_line_services').where(identity).first()).toMatchObject({ quantity: 4 });
    expect(await pools()).toEqual(original);

    expect(await saveContractLineEdit(lineId, draft(await version(), {
      removed_service_ids: [newServiceId],
    }))).toMatchObject({ status: 'saved' });
    expect(await db('contract_line_service_configuration').where(identity)).toEqual([]);
    expect(await db('contract_line_services').where(identity)).toEqual([]);
    expect(await pools()).toEqual(original);
  });

  it('reopens a pool-only Usage edit and removes its configuration with the service', async () => {
    const { lineId, newServiceId } = seed;
    const { repairTenant } = createRequire(import.meta.url)('../../../server/migrations/20270101010000_persist_usage_pool_only_configurations.cjs');
    const identity = { tenant, contract_line_id: lineId, service_id: newServiceId };
    await db('contract_lines').where({ tenant, contract_line_id: lineId }).update({ contract_line_type: 'Usage' });
    const poolId = crypto.randomUUID();
    await db('contract_line_buckets').insert({
      tenant, bucket_id: poolId, contract_line_id: lineId, bucket_name: 'Usage allowance',
      total_minutes: 2, overage_rate: 100, billing_period: 'monthly', covers_all_services: false,
    });
    await db('contract_line_services').insert(identity);
    await db('contract_line_bucket_services').insert({ ...identity, bucket_id: poolId, burn_multiplier: 1 });
    expect(await repairTenant(db, tenant)).toMatchObject({ repairedPoolUsage: 1 });
    const load = async () => {
      const services = await getContractLineServicesWithConfigurations(lineId, 'live');
      expect(Array.isArray(services)).toBe(true);
      return Array.isArray(services) ? services.find((row) => row.service.service_id === newServiceId) : undefined;
    };
    const initial = await load();
    expect(initial).toMatchObject({
      configuration_missing: false, configuration: { configuration_type: 'Usage', usage_pool_only: true },
    });
    const configId = initial!.configuration.config_id;
    expect(await saveContractLineEdit(lineId, draft(await version(), {
      members: [{ service_id: newServiceId, config_id: configId, base_rate: 0 }],
      bucket_overlays: [{
        service_id: newServiceId,
        overlay: { total_minutes: 3, overage_rate: 100, billing_period: 'monthly' },
      }],
    }))).toMatchObject({ status: 'saved' });
    const reopened = await load();
    expect(reopened?.configuration).toMatchObject({ config_id: configId, usage_pool_only: true });
    expect(reopened?.typeConfig).toMatchObject({ base_rate: expect.anything() });
    expect(Number((reopened?.typeConfig as { base_rate: number }).base_rate)).toBe(0);
    const pool = await db('contract_line_buckets').where({ tenant, bucket_id: poolId }).first();
    expect(Number(pool.total_minutes)).toBe(3);
    expect(await db('contract_line_service_configuration').where(identity)).toHaveLength(1);

    expect(await saveContractLineEdit(lineId, draft(await version(), {
      removed_service_ids: [newServiceId],
    }))).toMatchObject({ status: 'saved' });
    expect(await load()).toBeUndefined();
    expect(await db('contract_line_services').where(identity).first()).toBeUndefined();
    expect(await db('contract_line_service_configuration').where(identity).first()).toBeUndefined();
    expect(await db('contract_line_service_usage_config').where({ tenant, config_id: configId }).first()).toBeUndefined();
    expect(await db('contract_line_bucket_services').where(identity).first()).toBeUndefined();
  });

  it('a failing bucket overlay after earlier writes leaves every table exactly as it was', async () => {
    const before = await snapshot();
    const result = await saveContractLineEdit(seed.lineId, draft(await version(), {
      line: { billing_timing: 'advance' },
      members: [
        { config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 7 },
        { service_id: seed.newServiceId, configuration_type: 'Fixed', quantity: 1, base_rate: 2500 },
      ],
      added_service_ids: [seed.newServiceId],
      // Hourly Svc is a member of a shared pool: refused at the overlay step, after the other writes.
      bucket_overlays: [{ service_id: seed.hourlyServiceId, overlay: { total_minutes: 60, overage_rate: 5 } }],
    }));
    expect((result as any).status).not.toBe('saved');
    expect(result).toHaveProperty('actionError');
    expect(await snapshot()).toBe(before);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('an invalid rate is refused before any write and changes nothing', async () => {
    const before = await snapshot();
    const result = await saveContractLineEdit(seed.lineId, draft(await version(), {
      line: { billing_timing: 'advance' },
      members: [
        { config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 7 },
        { config_id: seed.hourlyConfigId, service_id: seed.hourlyServiceId, hourly_rate: -5 },
      ],
    }));
    expect(result).toHaveProperty('actionError');
    expect(await snapshot()).toBe(before);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('a combined edit commits atomically and rematerializes service periods once', async () => {
    const v0 = await version();
    // Free the hourly service from the shared pool so its overlay is allowed.
    await db('contract_line_bucket_services').where({ tenant, service_id: seed.hourlyServiceId }).delete();
    const v1 = await version();
    const result = await saveContractLineEdit(seed.lineId, draft(v1, {
      line: { billing_timing: 'advance' },
      members: [
        { config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 5, base_rate: 1500 },
        { service_id: seed.newServiceId, configuration_type: 'Fixed', quantity: 3, base_rate: 2500 },
      ],
      added_service_ids: [seed.newServiceId],
      bucket_overlays: [{ service_id: seed.hourlyServiceId, overlay: { total_minutes: 120, overage_rate: 7500, billing_period: 'monthly' } }],
    }));
    expect(result).toMatchObject({ status: 'saved', rematerialized: true });
    expect(v0).not.toBe((result as any).version);

    expect((await db('contract_lines').where({ tenant, contract_line_id: seed.lineId }).first()).billing_timing).toBe('advance');
    expect(Number((await db('contract_line_service_configuration').where({ tenant, config_id: seed.fixedConfigId }).first()).quantity)).toBe(5);
    const fixed = await db('contract_line_service_fixed_config').where({ tenant, config_id: seed.fixedConfigId }).first();
    expect([Number(fixed.base_rate), fixed.base_rate_basis]).toEqual([1500, 'per_unit']);
    const added = await db('contract_line_service_configuration').where({ tenant, contract_line_id: seed.lineId, service_id: seed.newServiceId }).first();
    expect(Number(added.quantity)).toBe(3);
    const addedFixed = await db('contract_line_service_fixed_config').where({ tenant, config_id: added.config_id }).first();
    expect([Number(addedFixed.base_rate), addedFixed.base_rate_basis]).toEqual([2500, 'per_unit']);
    const poolMember = await db('contract_line_bucket_services').where({ tenant, service_id: seed.hourlyServiceId }).first();
    const pool = await db('contract_line_buckets').where({ tenant, bucket_id: poolMember.bucket_id }).first();
    expect([pool.total_minutes, Number(pool.overage_rate)]).toEqual([120, 7500]);

    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it('a pricing-only edit succeeds without rematerializing', async () => {
    const result = await saveContractLineEdit(seed.lineId, draft(await version(), {
      members: [{ config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 4 }],
    }));
    expect(result).toMatchObject({ status: 'saved', rematerialized: false });
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('a stale version token is rejected as a conflict and writes nothing', async () => {
    const stale = await version();
    const first = await saveContractLineEdit(seed.lineId, draft(stale, {
      members: [{ config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 4 }],
    }));
    expect(first).toMatchObject({ status: 'saved' });
    expect((first as any).version).not.toBe(stale);
    const after = await snapshot();
    syncSpy.mockClear();

    const second = await saveContractLineEdit(seed.lineId, draft(stale, {
      line: { billing_timing: 'advance' },
      members: [{ config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 9 }],
    }));
    expect(isContractLineConflict(second)).toBe(true);
    expect(await snapshot()).toBe(after);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('a later member update that throws rolls back the line, the earlier member and everything else', async () => {
    const before = await snapshot();
    const original = ContractLineServiceConfigurationService.prototype.updateConfiguration;
    let calls = 0;
    const spy = vi.spyOn(ContractLineServiceConfigurationService.prototype, 'updateConfiguration')
      .mockImplementation(async function (this: ContractLineServiceConfigurationService, ...args: any[]) {
        calls += 1;
        if (calls === 2) throw new Error('Configuration with ID later-member not found');
        return (original as any).apply(this, args);
      });
    try {
      const result = await saveContractLineEdit(seed.lineId, draft(await version(), {
        line: { billing_timing: 'advance' },
        members: [
          { config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 6 },
          { config_id: seed.hourlyConfigId, service_id: seed.hourlyServiceId, hourly_rate: 8000 },
        ],
      }));
      expect(calls).toBe(2); // the first member really was written before the second failed
      expect(result).toHaveProperty('actionError');
    } finally {
      spy.mockRestore();
    }
    expect(await snapshot()).toBe(before);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  describe('a revision already scheduled at the boundary', () => {
    const BOUNDARY = '2027-01-01';
    async function seedScheduledRevision() {
      await db('contract_line_service_fixed_config').where({ tenant, config_id: seed.fixedConfigId })
        .update({ pricing_basis: 'unit' });
      await db('contract_line_unit_pricing_revisions').insert({
        tenant, contract_line_id: seed.lineId, service_id: seed.fixedServiceId, config_id: seed.fixedConfigId,
        quantity: 9, unit_rate_cents: 1700, effective_period_start: BOUNDARY, price_policy: 'override', version: 3,
      });
    }
    const revisionRows = () => db('contract_line_unit_pricing_revisions').where({ tenant }).select('*');

    it('is left untouched by a description-only edit that re-sends the displayed values', async () => {
      await seedScheduledRevision();
      const beforeRows = await revisionRows();
      const result = await saveContractLineEdit(seed.lineId, draft(await version(), {
        line: { invoice_line_description: 'Support and monitoring' },
        // Exactly what the editor shows at the boundary: the scheduled values.
        members: [
          { config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 9, custom_rate: null, base_rate: 1700 },
          { config_id: seed.hourlyConfigId, service_id: seed.hourlyServiceId, quantity: 1, custom_rate: null, hourly_rate: 9000 },
        ],
        effective_boundary: BOUNDARY,
      }));
      expect(result).toMatchObject({ status: 'saved', rematerialized: false });
      const afterRows = await revisionRows();
      expect(afterRows).toHaveLength(1);
      expect(afterRows[0]).toEqual(beforeRows[0]); // same row, same version, same updated_at
      expect(Number(afterRows[0].version)).toBe(3);
      expect(await db('contract_line_unit_pricing_revision_history').where({ tenant }).count('* as n').first())
        .toMatchObject({ n: '0' });
      expect((await db('contract_lines').where({ tenant, contract_line_id: seed.lineId }).first()).invoice_line_description)
        .toBe('Support and monitoring');
    });

    it('is replaced (compare-and-set on its version) when the user changed that member', async () => {
      await seedScheduledRevision();
      const result = await saveContractLineEdit(seed.lineId, draft(await version(), {
        members: [{ config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 12, custom_rate: null, base_rate: 1700 }],
        effective_boundary: BOUNDARY,
      }));
      expect(result).toMatchObject({ status: 'saved' });
      const rows = await revisionRows();
      expect(rows).toHaveLength(1);
      expect([rows[0].quantity, Number(rows[0].version)]).toEqual([12, 4]);
    });
  });

  describe('a unit rate saved on a contract that has not started', () => {
    const year = new Date().getUTCFullYear() + 1;

    async function seedFutureContract(startDate: string) {
      const line = await db('contract_lines').where({ tenant, contract_line_id: seed.lineId }).first();
      const contract = await db('contracts').where({ tenant, contract_id: line.contract_id }).first();
      await db('client_contracts').insert({
        tenant, client_contract_id: uuidv4(), client_id: contract.owner_client_id,
        contract_id: contract.contract_id, start_date: startDate, is_active: true,
      });
      await db('contract_line_service_fixed_config').where({ tenant, config_id: seed.fixedConfigId })
        .update({ pricing_basis: 'unit', base_rate: 100 });
    }

    /** Save $75.00 the way the editor does: at the boundary it showed. */
    async function saveRate() {
      const boundary = await getNextContractServiceBoundary(seed.lineId) as string;
      const result = await saveContractLineEdit(seed.lineId, draft(await version(), {
        members: [{ config_id: seed.fixedConfigId, service_id: seed.fixedServiceId, quantity: 2, base_rate: 7500 }],
        effective_boundary: boundary,
      }));
      expect(result).toMatchObject({ status: 'saved' });
      const revisions = await db('contract_line_unit_pricing_revisions').where({ tenant });
      expect(revisions.map((row) => Number(row.unit_rate_cents))).toEqual([7500]);
      return boundary;
    }

    /** The view-mode read after a reload. */
    async function viewRate(effectiveDate?: string) {
      const services = await getContractLineServicesWithConfigurations(seed.lineId, 'live', effectiveDate) as any[];
      return Number(services.find((s) => s.configuration.config_id === seed.fixedConfigId).typeConfig.base_rate);
    }

    it('is written as a revision and read back as of the contract start', async () => {
      const start = `${year}-01-01`;
      await seedFutureContract(start);
      expect(await saveRate()).toBe(start);
      expect(await viewRate(start)).toBe(7500);
      // Callers that pass no date still read as of today, where the baseline applies.
      expect(await viewRate()).toBe(100);
    });

    it('is read back when the first service boundary falls after the contract start', async () => {
      const start = `${year}-01-15`;
      await seedFutureContract(start);
      expect(await saveRate()).toBe(`${year}-02-01`);
      expect(await viewRate(start)).toBe(7500);
    });

    it('is not presented as current once the line has billed history', async () => {
      const start = `${year}-01-15`;
      await seedFutureContract(start);
      await saveRate();
      await db('recurring_service_periods').insert({
        tenant, record_id: uuidv4(), schedule_key: 'view-rate', period_key: 'billed-1', obligation_id: seed.lineId,
        charge_family: 'fixed', cadence_owner: 'client', due_position: 'advance', lifecycle_state: 'billed',
        service_period_start: start, service_period_end: `${year}-02-01`,
        invoice_window_start: start, invoice_window_end: `${year}-02-01`,
        provenance_kind: 'generated', source_rule_version: 'test',
      });
      expect(await viewRate(start)).toBe(100);
      // The saved rate is reported beside the current one, with its start date.
      const services = await getContractLineServicesWithConfigurations(seed.lineId, 'live', start) as any[];
      expect(services.find((s) => s.configuration.config_id === seed.fixedConfigId).upcoming_unit_rate)
        .toEqual({ rateCents: 7500, effectiveDate: `${year}-02-01` });
    });
  });

  describe('the catalog price of a seat-priced service that follows the catalog', () => {
    const AS_OF = '2025-06-01';
    // The seeded contract is USD, the tenant's default; default_rate is 10000.

    async function followCatalog(state: 'catalog revision' | 'no stored rate') {
      await db('contract_line_service_fixed_config').where({ tenant, config_id: seed.fixedConfigId })
        .update({
          pricing_basis: 'unit',
          ...(state === 'no stored rate' ? { base_rate: null, base_rate_basis: null, rate_provenance: null } : {}),
        });
      if (state === 'catalog revision') {
        await db('contract_line_unit_pricing_revisions').insert({
          tenant, contract_line_id: seed.lineId, service_id: seed.fixedServiceId, config_id: seed.fixedConfigId,
          quantity: 2, unit_rate_cents: null, effective_period_start: '2024-01-01', price_policy: 'catalog', version: 1,
        });
      }
    }

    async function seedPrice(effectiveDate: string, rate: number, extra: Record<string, unknown> = {}) {
      await db('service_prices').insert({
        tenant, service_id: seed.fixedServiceId, currency_code: 'USD', rate, effective_date: effectiveDate, ...extra,
      });
    }

    const setContractCurrency = (currency_code: string) => db('contracts').where({ tenant }).update({ currency_code });

    async function read(effectiveDate?: string) {
      const services = await getContractLineServicesWithConfigurations(seed.lineId, 'live', effectiveDate) as any[];
      return {
        unit: services.find((s) => s.configuration.config_id === seed.fixedConfigId),
        hourly: services.find((s) => s.configuration.config_id === seed.hourlyConfigId),
      };
    }

    describe.each(['catalog revision', 'no stored rate'] as const)('with %s', (state) => {
      beforeEach(() => followCatalog(state));

      it('returns the price in force on the date, beside an empty typed rate', async () => {
        await seedPrice('2020-01-01', 1500);
        await seedPrice('2025-01-01', 2000);
        await seedPrice('2099-01-01', 9900);

        const { unit, hourly } = await read(AS_OF);
        expect(unit.catalog_unit_rate).toEqual({ rate_cents: 2000, currency_code: 'USD', as_of: AS_OF });
        expect(unit.typeConfig.base_rate).toBeNull();
        expect(unit.typeConfig.price_policy).toBe('catalog');
        expect(hourly).not.toHaveProperty('catalog_unit_rate');

        expect((await read('2024-06-01')).unit.catalog_unit_rate.rate_cents).toBe(1500);
        expect((await read('2099-02-01')).unit.catalog_unit_rate.rate_cents).toBe(9900);
      });
    });

    it('returns a zero price as a price', async () => {
      await followCatalog('no stored rate');
      await seedPrice('2025-01-01', 0);
      expect((await read(AS_OF)).unit.catalog_unit_rate.rate_cents).toBe(0);
    });

    it('returns no price, not the legacy rate, in a non-default currency without one', async () => {
      await followCatalog('catalog revision');
      await setContractCurrency('EUR');
      await seedPrice('2025-01-01', 2000);
      expect((await read(AS_OF)).unit.catalog_unit_rate)
        .toEqual({ rate_cents: null, currency_code: 'EUR', as_of: AS_OF });

      await seedPrice('2025-01-01', 1800, { currency_code: 'EUR' });
      expect((await read(AS_OF)).unit.catalog_unit_rate.rate_cents).toBe(1800);
    });

    it('returns no price once the latest price is retired', async () => {
      await followCatalog('catalog revision');
      await seedPrice('2020-01-01', 1500);
      await seedPrice('2025-01-01', 1500, { is_retired: true });
      expect((await read(AS_OF)).unit.catalog_unit_rate.rate_cents).toBeNull();
    });

    it('ignores a price in an unpublished price book', async () => {
      await followCatalog('catalog revision');
      await seedPrice('2020-01-01', 1500);
      const priceBookId = uuidv4();
      await db('catalog_price_books').insert({
        tenant, price_book_id: priceBookId, name: 'Draft book', effective_date: '2025-01-01', status: 'draft',
      });
      await seedPrice('2025-01-01', 7000, { price_book_id: priceBookId });
      expect((await read(AS_OF)).unit.catalog_unit_rate.rate_cents).toBe(1500);
    });

    it('falls back to the legacy catalog rate when it is what would bill', async () => {
      await followCatalog('no stored rate');
      expect((await read(AS_OF)).unit.catalog_unit_rate)
        .toEqual({ rate_cents: 10000, currency_code: 'USD', as_of: AS_OF });

      // Another currency is this service's primary price: the legacy rate is no longer eligible.
      await seedPrice('2025-01-01', 2000, { currency_code: 'EUR' });
      expect((await read(AS_OF)).unit.catalog_unit_rate.rate_cents).toBeNull();
    });

    it('adds nothing for a typed rate', async () => {
      await db('contract_line_service_fixed_config').where({ tenant, config_id: seed.fixedConfigId })
        .update({ pricing_basis: 'unit' });
      await seedPrice('2025-01-01', 2000);
      const { unit } = await read(AS_OF);
      expect(unit).not.toHaveProperty('catalog_unit_rate');
      expect(Number(unit.typeConfig.base_rate)).toBe(1000);
    });

    it('adds nothing for a caller that passes no date', async () => {
      await followCatalog('catalog revision');
      await seedPrice('2025-01-01', 2000);
      expect((await read()).unit).not.toHaveProperty('catalog_unit_rate');
    });
  });
});
