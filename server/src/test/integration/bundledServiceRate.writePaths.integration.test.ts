import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../test-utils/testMocks';
import {
  createBillingPermissionTestUser,
  createSeatCatalog,
  createSeatClient,
  ensureFixtureTenant,
  tenantTable,
} from '../../../test-utils/perSeatFixtures';
import { ensureDefaultBillingSettings } from '../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../test-utils/billingProfileTestHelpers';
import { BillingEngine } from '@alga-psa/billing/services';
import { ContractLineService } from '../../lib/api/services/ContractLineService';

// A bundle is priced by its contract line, so billing never reads a bundled
// service's own custom rate. Every real write path refuses to store one that no
// billed price sits above, and leaves nothing behind when it does. A template
// that only snapshots catalog prices is not such a price: cloning it clears the
// snapshots and stores nothing in their place, so the line follows the catalog.

let db: Knex;
let tenantId: string;
let userId: string;

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    // A real transaction, so a refused write rolls back like production.
    withTransaction: vi.fn(async (knexOrTrx: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      (knexOrTrx as Knex).transaction((trx) => callback(trx)),
    ),
    requireTenantId: vi.fn(async () => tenantId),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [{ role_name: 'Admin' }] } as any,
        { tenant: tenantId },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../test-utils/authModuleMock');
  const { withAuth } = await import('@alga-psa/auth/withAuth');
  return { ...createAuthModuleMock(), withAuth };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

const HOOK_TIMEOUT = 180_000;
const KEY = 'msp/contract-lines:errors.line.bundledServiceRateNotAllowed';
const CODE = 'BUNDLED_SERVICE_RATE_NOT_ALLOWED';

let serviceA: string;
let serviceB: string;
let productId: string;
let clientId: string;

let wizard: typeof import('@alga-psa/billing/actions/contractWizardActions');
let presets: typeof import('@alga-psa/billing/actions/contractLinePresetActions');
let lineServices: typeof import('@alga-psa/billing/actions/contractLineServiceActions');
let configActions: typeof import('@alga-psa/billing/actions/contractLineServiceConfigurationActions');
let overlays: typeof import('@alga-psa/billing/actions/bucketOverlayActions');
let lineSave: typeof import('@alga-psa/billing/actions/contractLineSaveAction');
let repository: typeof import('@alga-psa/billing/repositories/contractLineRepository');
let sharedClone: typeof import('@shared/billingClients/templateClone');
let billingClone: typeof import('@alga-psa/billing/lib/billing/utils/templateClone');
let templateAmounts: typeof import('@shared/billingClients/templateAmounts');
let clientLineActions: typeof import('../../../../packages/clients/src/actions/clientContractLineActions');
let clientContractActions: typeof import('../../../../packages/clients/src/actions/clientContractActions');

const table = (name: string) => tenantTable<any>(db, tenantId, name);
const context = () => ({ tenant: tenantId, userId, user: { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] } }) as any;

function api() {
  const service = new ContractLineService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

function ok<T>(result: T): T {
  expect(result).not.toHaveProperty('error');
  expect(result).not.toHaveProperty('actionError');
  expect(result).not.toHaveProperty('permissionError');
  return result;
}

function expectRefusedAction(result: unknown) {
  expect(result, JSON.stringify(result)).toMatchObject({
    actionError: expect.stringContaining('set on the contract line'),
    messageKey: KEY,
  });
}

async function expectRefusedThrow(work: Promise<unknown>) {
  await expect(work).rejects.toMatchObject({ code: CODE, statusCode: 400 });
}

async function newContract(templateId: string | null = null, forClient = clientId, startDate = '2026-01-01') {
  const contractId = uuidv4();
  const clientContractId = uuidv4();
  await table('contracts').insert({
    tenant: tenantId,
    contract_id: contractId,
    contract_name: `Bundle host ${contractId.slice(0, 8)}`,
    owner_client_id: forClient,
    billing_frequency: 'monthly',
    currency_code: 'USD',
    is_active: true,
    status: 'active',
    is_template: false,
  });
  await table('client_contracts').insert({
    tenant: tenantId,
    client_contract_id: clientContractId,
    client_id: forClient,
    contract_id: contractId,
    template_contract_id: templateId,
    start_date: startDate,
    is_active: true,
  });
  return { contractId, clientContractId };
}

async function newLine(options: { rate?: number | null; type?: 'Fixed' | 'Hourly'; contractId?: string } = {}) {
  const contractId = options.contractId ?? (await newContract()).contractId;
  const lineId = uuidv4();
  await table('contract_lines').insert({
    tenant: tenantId,
    contract_line_id: lineId,
    contract_id: contractId,
    contract_line_name: `Line ${lineId.slice(0, 8)}`,
    contract_line_type: options.type ?? 'Fixed',
    custom_rate: options.rate ?? null,
    rate_provenance: options.rate == null ? 'inherited' : 'custom',
    billing_frequency: 'monthly',
    cadence_owner: 'client',
    billing_timing: 'arrears',
    is_active: true,
  });
  return lineId;
}

/** What a line's member stores: its custom rate on both rows, and its base rate. */
async function member(lineId: string, serviceId: string) {
  const config = await table('contract_line_service_configuration')
    .where({ contract_line_id: lineId, service_id: serviceId }).first();
  const membership = await table('contract_line_services')
    .where({ contract_line_id: lineId, service_id: serviceId }).first();
  const fixed = config
    ? await table('contract_line_service_fixed_config').where({ config_id: config.config_id }).first()
    : undefined;
  const num = (value: unknown) => (value == null ? null : Number(value));
  return {
    exists: Boolean(config || membership),
    configId: config?.config_id as string,
    quantity: num(config?.quantity),
    customRate: num(config?.custom_rate),
    membershipRate: num(membership?.custom_rate),
    baseRate: num(fixed?.base_rate),
  };
}

/** Row counts of everything a refused composite write could leave half-made. */
async function footprint() {
  const tables = [
    'contracts', 'client_contracts', 'contract_lines', 'contract_line_services',
    'contract_line_service_configuration', 'contract_line_service_fixed_config',
    'recurring_service_periods',
  ];
  const counts: Record<string, number> = {};
  for (const name of tables) {
    const row: any = await table(name).count('* as count').first();
    counts[name] = Number(row.count);
  }
  return counts;
}

async function newPreset(
  services: Array<Record<string, unknown>>,
  baseRate: number | null = null,
) {
  const preset: any = ok(await presets.createContractLinePreset({
    preset_name: `Bundle preset ${uuidv4().slice(0, 8)}`,
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    billing_timing: 'arrears',
    cadence_owner: 'client',
  } as any));
  ok(await presets.updateContractLinePresetFixedConfig(preset.preset_id, {
    base_rate: baseRate,
    enable_proration: false,
    billing_cycle_alignment: 'start',
  } as any));
  ok(await presets.updateContractLinePresetServices(
    preset.preset_id,
    services.map((service) => ({ preset_id: preset.preset_id, quantity: 1, ...service })) as any,
  ));
  return preset.preset_id as string;
}

/** A real wizard-authored Fixed template; returns its template and line ids. */
async function newTemplate(bundleRate?: number, members?: Array<{ service_id: string; quantity: number }>) {
  const created: any = ok(await wizard.createContractTemplateFromWizard({
    contract_name: `Bundle template ${uuidv4().slice(0, 8)}`,
    billing_frequency: 'monthly',
    currency_code: 'USD',
    fixed_services: members ?? [{ service_id: serviceA, quantity: 1 }, { service_id: serviceB, quantity: 1 }],
    ...(bundleRate === undefined ? {} : { fixed_base_rate: bundleRate }),
    hourly_services: [],
    usage_services: [],
    enable_proration: false,
  } as any));
  const line = await table('contract_template_lines')
    .where({ template_id: created.contract_id, line_type: 'Fixed' }).first();
  return { templateId: created.contract_id as string, templateLineId: line.template_line_id as string };
}

/** Puts a rate on a template member, as a price the author typed (or cleared). */
async function setTemplateMemberRate(templateLineId: string, serviceId: string, rate: number | null) {
  for (const name of ['contract_template_line_services', 'contract_template_line_service_configuration']) {
    await table(name).where({ template_line_id: templateLineId, service_id: serviceId }).update({ custom_rate: rate });
  }
}

async function newServices(rates: number[]) {
  const catalog = await createSeatCatalog(db, tenantId, rates.map((rateCents, index) => ({
    name: `Priced ${index}`,
    rateCents,
  })));
  return catalog.map((service) => service.serviceId);
}

async function setFixedModeDefault(serviceId: string, rate: number) {
  await table('service_catalog_mode_defaults').insert({
    tenant: tenantId, service_id: serviceId, billing_mode: 'fixed', currency_code: 'USD', rate,
  });
}

async function addPrice(serviceId: string, rate: number, effectiveDate: string) {
  await table('service_prices').insert({
    tenant: tenantId, service_id: serviceId, currency_code: 'USD', rate, effective_date: effectiveDate,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
}

function assignTemplate(
  templateLineId: string,
  host: { clientContractId: string },
  forClient = clientId,
  data: Record<string, unknown> = {},
) {
  return api().assignPlanToClient({
    client_id: forClient,
    client_contract_id: host.clientContractId,
    contract_line_id: templateLineId,
    start_date: '2026-01-01',
    ...data,
  } as any, context()) as Promise<any>;
}

/** Nothing fixes the bundle's price: no line rate, member custom rate or base_rate. */
async function expectFollowsCatalog(lineId: string, serviceIds: string[]) {
  const line = await table('contract_lines').where({ contract_line_id: lineId }).first();
  expect(line.custom_rate).toBeNull();
  for (const serviceId of serviceIds) {
    expect(await member(lineId, serviceId))
      .toMatchObject({ exists: true, customRate: null, membershipRate: null, baseRate: null });
  }
}

/** A client the billing engine can invoice for January and February, in arrears. */
async function billableClient() {
  const id = (await createSeatClient(db, tenantId)).clientId;
  await ensureDefaultBillingSettings({ db, tenantId, clientId: id } as any);
  const months = [['2026-01-01', '2026-02-01'], ['2026-02-01', '2026-03-01'], ['2026-03-01', '2026-04-01']];
  const cycles: Array<{ id: string; start: string; end: string }> = [];
  for (const [start, end] of months) {
    const cycleId = uuidv4();
    await seedBillingCycle(db, tenantId, {
      billing_cycle_id: cycleId, tenant: tenantId, client_id: id, billing_cycle: 'monthly',
      effective_date: `${start}T00:00:00Z`, period_start_date: `${start}T00:00:00Z`,
      period_end_date: `${end}T00:00:00Z`, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    cycles.push({ id: cycleId, start, end });
  }
  return { clientId: id, cycles };
}

/** The fixed charges of the invoice for January (run in February) or February (run in March). */
async function invoiced(billed: Awaited<ReturnType<typeof billableClient>>, serviceMonth: 'january' | 'february' = 'january') {
  const cycle = billed.cycles[serviceMonth === 'january' ? 1 : 2];
  const result = await new BillingEngine().calculateBilling(billed.clientId, cycle.start, cycle.end, cycle.id);
  const fixed = result.charges.filter((charge) => charge.type === 'fixed') as any[];
  return {
    blockers: (result.fixedLineBlockers ?? []).map((blocker: any) => blocker.code),
    total: fixed.reduce((sum, charge) => sum + charge.total, 0),
    byService: Object.fromEntries(fixed.map((charge) => [charge.serviceId, charge.total])),
  };
}

async function syncPeriods(contractLineId: string) {
  const { syncRecurringServicePeriodsForContractLine } = await import('@alga-psa/billing/actions/recurringServicePeriodSync');
  await db.transaction((trx) => syncRecurringServicePeriodsForContractLine(trx, {
    tenant: tenantId, contractLineId, sourceRunPrefix: 'bundled-rate-fixture',
  }));
}

describe('a custom rate only on a bundled service is refused by every writer', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();
    await db.migrate.latest();
    tenantId = await ensureFixtureTenant(db);
    userId = await createBillingPermissionTestUser(db, tenantId);
    setupCommonMocks({ tenantId, userId, permissionCheck: () => true });
    const catalog = await createSeatCatalog(db, tenantId, [
      { name: 'Bundle A', rateCents: 15000 },
      { name: 'Bundle B', rateCents: 5000 },
      { name: 'Bundle Product', rateCents: 2000 },
    ]);
    [serviceA, serviceB, productId] = catalog.map((service) => service.serviceId);
    await table('service_catalog').where({ service_id: productId }).update({ item_kind: 'product' });
    clientId = (await createSeatClient(db, tenantId)).clientId;

    wizard = await import('@alga-psa/billing/actions/contractWizardActions');
    presets = await import('@alga-psa/billing/actions/contractLinePresetActions');
    lineServices = await import('@alga-psa/billing/actions/contractLineServiceActions');
    configActions = await import('@alga-psa/billing/actions/contractLineServiceConfigurationActions');
    overlays = await import('@alga-psa/billing/actions/bucketOverlayActions');
    lineSave = await import('@alga-psa/billing/actions/contractLineSaveAction');
    repository = await import('@alga-psa/billing/repositories/contractLineRepository');
    sharedClone = await import('@shared/billingClients/templateClone');
    billingClone = await import('@alga-psa/billing/lib/billing/utils/templateClone');
    templateAmounts = await import('@shared/billingClients/templateAmounts');
    clientLineActions = await import('../../../../packages/clients/src/actions/clientContractLineActions');
    clientContractActions = await import('../../../../packages/clients/src/actions/clientContractActions');
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  describe('contract line services API', () => {
    const add = (lineId: string, data: Record<string, unknown>) =>
      api().addServiceToPlan(lineId, { service_id: serviceA, quantity: 1, ...data } as any, context());

    it('refuses an added rate and stores nothing', async () => {
      const lineId = await newLine();
      await expectRefusedThrow(add(lineId, { custom_rate: 9000 }));
      expect((await member(lineId, serviceA)).exists).toBe(false);
    });

    it.each([
      ['a line rate', { rate: 20000 }, {}],
      ['its own base_rate', {}, { type_config: { base_rate: 9000 } }],
      ['per-unit pricing', {}, { type_config: { pricing_basis: 'unit' } }],
      ['an Hourly line', { type: 'Hourly' as const }, { type_config: { hourly_rate: 9000 } }],
    ])('allows a rate with %s', async (_name, line, data) => {
      const lineId = await newLine(line);
      await add(lineId, { custom_rate: 9000, ...data });
      expect((await member(lineId, serviceA)).exists).toBe(true);
    });

    it('allows a rate on a product, which is billed outside the bundle', async () => {
      const lineId = await newLine();
      await add(lineId, { service_id: productId, custom_rate: 9000 });
      expect((await member(lineId, productId)).customRate).toBe(9000);
    });

    it('refuses a custom-rate-only member beside a member that has a base_rate', async () => {
      // The bundle would be priced from the other member alone.
      const lineId = await newLine();
      await add(lineId, { service_id: serviceB, type_config: { base_rate: 4000 } });
      await expectRefusedThrow(add(lineId, { custom_rate: 9000 }));
      expect((await member(lineId, serviceA)).exists).toBe(false);
    });

    it('refuses an updated rate, and allows quantity, clearing and an unchanged resend', async () => {
      const lineId = await newLine();
      await add(lineId, {});
      const update = (data: Record<string, unknown>) =>
        api().updatePlanService(lineId, serviceA, data as any, context());

      await expectRefusedThrow(update({ custom_rate: 9000 }));
      expect((await member(lineId, serviceA)).customRate).toBeNull();

      // A row stored before the rule: edits that set nothing keep working.
      await table('contract_line_service_configuration')
        .where({ contract_line_id: lineId, service_id: serviceA }).update({ custom_rate: 9000 });
      await update({ quantity: 3 });
      await update({ quantity: 4, custom_rate: 9000 });
      expect(await member(lineId, serviceA)).toMatchObject({ quantity: 4, customRate: 9000 });
      await expectRefusedThrow(update({ custom_rate: 9500 }));
      await update({ custom_rate: null });
      expect((await member(lineId, serviceA)).customRate).toBeNull();
    });
  });

  describe('billing actions', () => {
    it('refuses add and update, and allows a product', async () => {
      const lineId = await newLine();
      expectRefusedAction(await lineServices.addServiceToContractLine(lineId, serviceA, 1, 9000));
      expect((await member(lineId, serviceA)).exists).toBe(false);

      ok(await lineServices.addServiceToContractLine(lineId, serviceA, 1));
      expectRefusedAction(await lineServices.updateContractLineService(lineId, serviceA, { customRate: 9000 }));
      expect((await member(lineId, serviceA)).customRate).toBeNull();
      ok(await lineServices.updateContractLineService(lineId, serviceA, { quantity: 2 }));

      ok(await lineServices.addServiceToContractLine(lineId, productId, 1, 9000));
      expect((await member(lineId, productId)).customRate).toBe(9000);
    });

    it('refuses the generic configuration create, update and rebind', async () => {
      const bare = await newLine();
      const base = { contract_line_id: bare, service_id: serviceA, configuration_type: 'Fixed', quantity: 1, tenant: tenantId };
      expectRefusedAction(await configActions.createConfiguration({ ...base, custom_rate: 9000 } as any, {}));
      expect((await member(bare, serviceA)).exists).toBe(false);

      const priced = await newLine({ rate: 20000 });
      ok(await lineServices.addServiceToContractLine(priced, serviceA, 1, 9000));
      const { configId } = await member(priced, serviceA);

      expectRefusedAction(await configActions.rebindConfiguration(configId, {
        targetContractLineId: bare, targetServiceId: serviceA,
      } as any));
      expect((await member(priced, serviceA)).customRate).toBe(9000);
      expect((await member(bare, serviceA)).exists).toBe(false);

      ok(await lineServices.addServiceToContractLine(bare, serviceA, 1));
      const unpriced = await member(bare, serviceA);
      expectRefusedAction(await configActions.updateConfiguration(unpriced.configId, { custom_rate: 9000 }));
      expect((await member(bare, serviceA)).customRate).toBeNull();
    });

    it('refuses a rate written with a bucket overlay', async () => {
      const lineId = await newLine();
      ok(await lineServices.addServiceToContractLine(lineId, serviceA, 1));
      expectRefusedAction(await overlays.upsertBucketOverlay(
        lineId, serviceA, { total_minutes: 60, overage_rate: 100, billing_period: 'monthly' } as any, 1, 9000,
      ));
      expect((await member(lineId, serviceA)).membershipRate).toBeNull();
      expect(await table('contract_line_buckets').where({ contract_line_id: lineId })).toHaveLength(0);
    });

    it('refuses the whole line-editor save, and allows one that sends a base_rate', async () => {
      const lineId = await newLine();
      ok(await lineServices.addServiceToContractLine(lineId, serviceB, 1));
      const existing = await member(lineId, serviceB);
      const save = async (draft: Record<string, unknown>) => lineSave.saveContractLineEdit(lineId, {
        line: { invoice_line_description: 'edited' },
        members: [], removed_config_ids: [], added_service_ids: [], removed_service_ids: [], bucket_overlays: [],
        expected_version: (await lineSave.getContractLineEditVersion(lineId)) as string,
        ...draft,
      } as any);

      expectRefusedAction(await save({
        members: [{ config_id: existing.configId, service_id: serviceB, custom_rate: 9000 }],
      }));
      expect((await member(lineId, serviceB)).customRate).toBeNull();
      expect((await table('contract_lines').where({ contract_line_id: lineId }).first()).invoice_line_description)
        .toBeNull();

      ok(await save({
        members: [{ service_id: serviceA, configuration_type: 'Fixed', quantity: 1, custom_rate: 9000, base_rate: 9000 }],
        added_service_ids: [serviceA],
      }));
      expect(await member(lineId, serviceA)).toMatchObject({ customRate: 9000, baseRate: 9000 });
    });

    it('refuses a custom contract line and leaves no line; allows one with a line rate', async () => {
      const { contractId } = await newContract();
      const input = (baseRate: number | null, serviceId: string, pricingBasis?: string) => ({
        contract_line_name: `Custom ${uuidv4().slice(0, 8)}`,
        contract_line_type: 'Fixed',
        billing_frequency: 'monthly',
        base_rate: baseRate,
        services: [{ service_id: serviceId, custom_rate: 9000, quantity: 1, pricing_basis: pricingBasis }],
      }) as any;

      const before = await footprint();
      expectRefusedAction(await presets.createCustomContractLine(contractId, input(null, serviceA)));
      expect(await footprint()).toEqual(before);

      ok(await presets.createCustomContractLine(contractId, input(20000, serviceA)));
      ok(await presets.createCustomContractLine(contractId, input(null, serviceA, 'unit')));
      ok(await presets.createCustomContractLine(contractId, input(null, productId)));
    });
  });

  describe('preset copy', () => {
    it('refuses a preset carrying the rate, through every caller, leaving nothing behind', async () => {
      const presetId = await newPreset([{ service_id: serviceA, custom_rate: 9000 }]);
      const { contractId } = await newContract();
      const before = await footprint();

      expectRefusedAction(await presets.copyPresetToContractLine(contractId, presetId));
      await expectRefusedThrow(api().createFromTemplate(
        { template_id: presetId, contract_id: contractId } as any, context(),
      ));
      const submission = {
        contract_name: `Refused ${uuidv4().slice(0, 8)}`,
        client_id: clientId,
        start_date: '2026-01-01',
        billing_frequency: 'monthly',
        preset_lines: [{ preset_id: presetId }],
      };
      expectRefusedAction(await wizard.saveQuickAddContract(submission as any));
      expectRefusedAction(await wizard.createClientContractFromWizard({
        ...submission,
        enable_proration: false,
        fixed_services: [],
        hourly_services: [],
        usage_services: [],
      } as any));

      expect(await footprint()).toEqual(before);
    });

    it('refuses a rate that comes from the override', async () => {
      const presetId = await newPreset([{ service_id: serviceA }]);
      const { contractId } = await newContract();
      const before = await footprint();
      expectRefusedAction(await presets.copyPresetToContractLine(contractId, presetId, {
        services: { [serviceA]: { custom_rate: 9000 } },
      }));
      expect(await footprint()).toEqual(before);
    });

    it('judges against the final line rate, from the preset or the override', async () => {
      const { contractId } = await newContract();
      const priced = await newPreset([{ service_id: serviceA, custom_rate: 9000 }], 20000);
      const unpriced = await newPreset([{ service_id: serviceA, custom_rate: 9000 }]);

      ok(await presets.copyPresetToContractLine(contractId, priced));
      ok(await presets.copyPresetToContractLine(contractId, unpriced, { base_rate: 20000 }));
      // An override that clears the preset's line rate leaves the member rate unbilled.
      expectRefusedAction(await presets.copyPresetToContractLine(contractId, priced, { base_rate: null }));
    });

    it('allows per-unit and product rates with no line rate', async () => {
      const { contractId } = await newContract();
      const presetId = await newPreset([
        { service_id: serviceA, custom_rate: 9000, pricing_basis: 'unit' },
        { service_id: productId, custom_rate: 1500 },
      ]);
      ok(await presets.copyPresetToContractLine(contractId, presetId));
    });
  });

  describe('template clone', () => {
    async function cloneWith(clone: typeof sharedClone.cloneTemplateContractLine, templateId: string, templateLineId: string, overrideRate: number | null) {
      const { contractId } = await newContract(templateId);
      const lineId = uuidv4();
      const before = await footprint();
      const run = db.transaction(async (trx) => {
        await trx('contract_lines').insert({
          tenant: tenantId, contract_line_id: lineId, contract_id: contractId,
          contract_line_name: `Clone ${lineId.slice(0, 8)}`, contract_line_type: 'Fixed',
          billing_frequency: 'monthly', cadence_owner: 'client', billing_timing: 'arrears',
        });
        await clone(trx, {
          tenant: tenantId,
          templateContractLineId: templateLineId,
          contractLineId: lineId,
          overrideRate,
          amounts: await templateAmounts.resolveTemplateAmounts(trx, tenantId, templateId, 'USD'),
        });
      });
      return { run, lineId, before };
    }

    it.each([['shared'], ['billing']])('%s cloneTemplateContractLine clears catalog snapshots, refuses a chosen price, and leaves priced lines alone', async (copy) => {
      const clone = (copy === 'shared'
        ? sharedClone.cloneTemplateContractLine
        : billingClone.cloneTemplateContractLine) as typeof sharedClone.cloneTemplateContractLine;

      // A template that only follows the catalog stores the catalog price as each
      // member's custom_rate, with no line rate.
      const following = await newTemplate();
      const cleared = await cloneWith(clone, following.templateId, following.templateLineId, null);
      await cleared.run;
      await expectFollowsCatalog(cleared.lineId, [serviceA, serviceB]);

      // One chosen price among catalog ones refuses the whole line, and is named.
      const custom = await newTemplate();
      await setTemplateMemberRate(custom.templateLineId, serviceB, 4321);
      const refused = await cloneWith(clone, custom.templateId, custom.templateLineId, null);
      await expect(refused.run).rejects.toMatchObject({
        code: CODE, serviceName: expect.stringContaining('Bundle B'),
      });
      expect(await footprint()).toEqual(refused.before);

      // The caller's own rate is a line rate.
      const overridden = await cloneWith(clone, custom.templateId, custom.templateLineId, 20000);
      await overridden.run;
      expect(await member(overridden.lineId, serviceB)).toMatchObject({ customRate: 4321, baseRate: null });

      const bundled = await newTemplate(20000);
      const allowed = await cloneWith(clone, bundled.templateId, bundled.templateLineId, null);
      await allowed.run;
      expect(await member(allowed.lineId, serviceA)).toMatchObject({ customRate: 10000, baseRate: null });
    });

    it('API assignment of a catalog-only template invoices what the catalog-priced line invoices', async () => {
      // Quantities above 1, a mode default that differs from the catalog price,
      // a member whose template rate is null and a credit the template drops.
      const [a, b, unsnapshotted, credit] = await newServices([15000, 5000, 2500, -1000]);
      await setFixedModeDefault(a, 17000);
      const members = [
        { service_id: a, quantity: 1 }, { service_id: b, quantity: 3 },
        { service_id: unsnapshotted, quantity: 2 }, { service_id: credit, quantity: 1 },
      ];
      const ids = members.map((entry) => entry.service_id);
      const template = await newTemplate(undefined, members);
      await setTemplateMemberRate(template.templateLineId, unsnapshotted, null);

      const assigned = await billableClient();
      const host = await newContract(template.templateId, assigned.clientId);
      const line = await assignTemplate(template.templateLineId, host, assigned.clientId);
      await expectFollowsCatalog(line.contract_line_id, ids);

      // The control: same services and terms, no stored member price.
      const control = await billableClient();
      const controlHost = await newContract(null, control.clientId);
      const source = await table('contract_lines').where({ contract_line_id: line.contract_line_id }).first();
      const controlLineId = await newLine({ contractId: controlHost.contractId });
      await table('contract_lines').where({ contract_line_id: controlLineId }).update({
        billing_timing: source.billing_timing, enable_proration: source.enable_proration,
      });
      for (const entry of members) {
        ok(await lineServices.addServiceToContractLine(controlLineId, entry.service_id, entry.quantity));
      }
      await syncPeriods(controlLineId);

      const expected = await invoiced(control);
      expect(expected.total).toBe(15000 + 3 * 5000 + 2 * 2500 - 1000);
      expect(await invoiced(assigned)).toEqual(expected);

      await addPrice(a, 18000, '2026-02-01');
      const raised = await invoiced(control, 'february');
      expect(raised.total).toBe(expected.total + 3000);
      expect(await invoiced(assigned, 'february')).toEqual(raised);
    });

    it('keeps a line billing has no price for blocked', async () => {
      const [unpriced] = await newServices([0]);
      await table('service_prices').where({ service_id: unpriced }).delete();
      await setFixedModeDefault(unpriced, 900);
      const template = await newTemplate(undefined, [{ service_id: unpriced, quantity: 1 }]);

      const billed = await billableClient();
      const line = await assignTemplate(
        template.templateLineId, await newContract(template.templateId, billed.clientId), billed.clientId,
      );
      await expectFollowsCatalog(line.contract_line_id, [unpriced]);
      expect(await invoiced(billed)).toEqual({ blockers: ['FIXED_LINE_RATE_UNRESOLVED'], total: 0, byService: {} });
    });

    it('takes a template written before a price change, at the price in force for the period', async () => {
      const [changed] = await newServices([15000]);
      const template = await newTemplate(undefined, [{ service_id: changed, quantity: 1 }]);
      await addPrice(changed, 18000, '2025-06-01');

      const billed = await billableClient();
      const line = await assignTemplate(
        template.templateLineId, await newContract(template.templateId, billed.clientId), billed.clientId,
      );
      await expectFollowsCatalog(line.contract_line_id, [changed]);
      expect((await invoiced(billed)).total).toBe(18000);
    });

    it('takes a legacy default_rate only where billing falls back to it', async () => {
      const [legacy] = await newServices([15000]);
      await table('service_prices').where({ service_id: legacy }).delete();
      await table('service_catalog').where({ service_id: legacy }).update({ default_rate: 7000 });
      const template = await newTemplate(undefined, [{ service_id: legacy, quantity: 1 }]);
      await setTemplateMemberRate(template.templateLineId, legacy, 7000);
      await addPrice(legacy, 18000, '2025-06-01');
      const assign = async (startDate: string) => assignTemplate(
        template.templateLineId, await newContract(template.templateId, clientId, startDate),
      );

      // Backdated to before the first dated price, billing uses default_rate.
      const line = await assign('2025-01-01');
      await expectFollowsCatalog(line.contract_line_id, [legacy]);
      await expectRefusedThrow(assign('2026-01-01'));
    });

    it('API assignment refuses a chosen member price with nothing left behind, and allows priced lines', async () => {
      const assign = async (bundleRate?: number, data: Record<string, unknown> = {}, chosen = true) => {
        const template = await newTemplate(bundleRate);
        if (chosen) await setTemplateMemberRate(template.templateLineId, serviceA, 4321);
        const host = await newContract(template.templateId);
        const before = await footprint();
        return { run: assignTemplate(template.templateLineId, host, clientId, data), before };
      };

      const refused = await assign();
      await expectRefusedThrow(refused.run);
      expect(await footprint()).toEqual(refused.before);
      await (await assign(20000, {}, false)).run;
      await (await assign(undefined, { custom_rate: 20000 })).run;
    });

    /**
     * Invoices January at the old prices, raises one price from February and
     * expects the February invoice to follow it.
     */
    async function expectCatalogChangeBilled(
      billed: Awaited<ReturnType<typeof billableClient>>,
      lineId: string,
      [first, second]: string[],
    ) {
      await expectFollowsCatalog(lineId, [first, second]);
      expect(await invoiced(billed)).toEqual({
        blockers: [], total: 20000, byService: { [first]: 15000, [second]: 5000 },
      });
      await addPrice(first, 18000, '2026-02-01');
      expect(await invoiced(billed, 'february')).toEqual({
        blockers: [], total: 23000, byService: { [first]: 18000, [second]: 5000 },
      });
    }

    async function followingTemplate() {
      const ids = await newServices([15000, 5000]);
      const template = await newTemplate(undefined, ids.map((service_id) => ({ service_id, quantity: 1 })));
      return { ...template, ids };
    }

    it('API assignment follows a later catalog change, and the renewal clone accepts the line', async () => {
      const template = await followingTemplate();
      const billed = await billableClient();
      const line = await assignTemplate(
        template.templateLineId, await newContract(template.templateId, billed.clientId), billed.clientId,
      );
      await expectCatalogChangeBilled(billed, line.contract_line_id, template.ids);

      const renewal = await newContract(null, billed.clientId, '2027-01-01');
      await db.transaction((trx) =>
        repository.cloneContractLineToContract(trx, tenantId, line.contract_line_id, renewal.contractId, {}));
      const copy = await table('contract_lines').where({ contract_id: renewal.contractId }).first();
      await expectFollowsCatalog(copy.contract_line_id, template.ids);
    });

    const addLine = (templateLineId: string, host: { clientContractId: string }, forClient = clientId) =>
      clientLineActions.addClientContractLine({
        client_id: forClient,
        client_contract_id: host.clientContractId,
        contract_line_id: templateLineId,
        start_date: '2026-01-01',
      } as any);

    it('addClientContractLine follows a later catalog change', async () => {
      const template = await followingTemplate();
      const billed = await billableClient();
      const host = await newContract(template.templateId, billed.clientId);
      expect(await addLine(template.templateLineId, host, billed.clientId)).toBeUndefined();
      const created = await table('contract_lines').where({ contract_id: host.contractId }).first();
      await expectCatalogChangeBilled(billed, created.contract_line_id, template.ids);
    });

    it('addClientContractLine returns the refusal with nothing left behind', async () => {
      const template = await newTemplate();
      await setTemplateMemberRate(template.templateLineId, serviceA, 4321);
      const host = await newContract(template.templateId);
      const before = await footprint();
      expectRefusedAction(await addLine(template.templateLineId, host));
      expect(await footprint()).toEqual(before);
    });

    const hostFor = async (templateLineId: string, templateId: string, forClient = clientId) => {
      const host = await newContract(templateId, forClient);
      await table('contract_lines').where({ contract_line_id: templateLineId })
        .update({ contract_id: host.contractId, custom_rate: null });
      return host;
    };

    it('applyContractToClient follows a later catalog change', async () => {
      const template = await followingTemplate();
      const billed = await billableClient();
      const host = await hostFor(template.templateLineId, template.templateId, billed.clientId);
      expect(await clientContractActions.applyContractToClient(host.clientContractId)).toBeUndefined();
      await expectCatalogChangeBilled(billed, template.templateLineId, template.ids);
    });

    it('applyContractToClient returns the refusal with nothing left behind', async () => {
      const custom = await newTemplate();
      await setTemplateMemberRate(custom.templateLineId, serviceA, 4321);
      const refusedHost = await hostFor(custom.templateLineId, custom.templateId);
      const before = await footprint();
      expectRefusedAction(await clientContractActions.applyContractToClient(refusedHost.clientContractId));
      expect(await footprint()).toEqual(before);
    });
  });

  describe('live line copy', () => {
    async function sourceLine(rate: number | null) {
      const lineId = await newLine({ rate: 20000 });
      ok(await lineServices.addServiceToContractLine(lineId, serviceA, 1, 9000));
      // With no line rate this is a row stored before the rule.
      await table('contract_lines').where({ contract_line_id: lineId }).update({ custom_rate: rate, rate_provenance: rate === null ? 'inherited' : 'custom' });
      return lineId;
    }

    it('the renewal clone refuses, unless a line rate is carried or applied', async () => {
      const stale = await sourceLine(null);
      const { contractId } = await newContract();
      const before = await footprint();
      const clone = (source: string, customRate?: number) => db.transaction((trx) =>
        repository.cloneContractLineToContract(trx, tenantId, source, contractId,
          customRate === undefined ? {} : { customRate, rateProvenance: 'custom' }));

      await expectRefusedThrow(clone(stale));
      expect(await footprint()).toEqual(before);
      await clone(stale, 20000);
      await clone(await sourceLine(20000));
    });

    it('the API line copy refuses, with nothing left behind', async () => {
      const stale = await sourceLine(null);
      const before = await footprint();
      const copy = (source: string) => api().copyPlan({
        source_contract_line_id: source,
        new_contract_line_name: `Copy ${uuidv4().slice(0, 8)}`,
        copy_services: true,
        copy_configurations: true,
      } as any, context());

      await expectRefusedThrow(copy(stale));
      expect(await footprint()).toEqual(before);
      await copy(await sourceLine(20000));
    });
  });
});
