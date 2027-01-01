import { generateInvoiceForCycle } from '../../../test-utils/billingTestHelpers';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../test-utils/testMocks';
import {
  createBillingPermissionTestUser,
  createSeatCatalog,
  createSeatClient,
  dateOnly,
  ensureFixtureTenant,
  tenantTable,
  type SeatCatalogService,
  type SeatClient,
} from '../../../test-utils/perSeatFixtures';

// Per-seat recurring services in contract TEMPLATES, end to end: what the
// template wizard persists, what the snapshot hands the client wizard, and
// what every template -> contract copy path preserves.

let db: Knex;
let tenantId: string;
let billingUserId: string;
let createClientContractFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createClientContractFromWizard;
let syncRecurringServicePeriodsForContractLine: typeof import('@alga-psa/billing/actions/recurringServicePeriodSync').syncRecurringServicePeriodsForContractLine;
let createContractTemplateFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createContractTemplateFromWizard;
let getServiceCatalogRatesForCurrency: typeof import('@alga-psa/billing/actions/serviceActions').getServiceCatalogRatesForCurrency;
import { resolveTemplateAmounts } from '@alga-psa/shared/billingClients/templateAmounts';

let sharedCloneTemplateContractLine: typeof import('@alga-psa/shared/billingClients/templateClone').cloneTemplateContractLine;
let billingCloneTemplateContractLine: typeof import('@alga-psa/billing/lib/billing/utils/templateClone').cloneTemplateContractLine;
let getContractTemplateLinesForClientWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').getContractTemplateLinesForClientWizard;
let getContractOverview: typeof import('@alga-psa/billing/actions/contractActions').getContractOverview;
let addServiceToContractLine: typeof import('@alga-psa/billing/actions/contractLineServiceActions').addServiceToContractLine;
let updateContractLineService: typeof import('@alga-psa/billing/actions/contractLineServiceActions').updateContractLineService;
let getTemplateServicePriceCurrencies: typeof import('@alga-psa/billing/actions/contractLineServiceActions').getTemplateServicePriceCurrencies;
let saveContractTemplatePriceSet: typeof import('@alga-psa/billing/actions/contractTemplatePriceSetActions').saveContractTemplatePriceSet;
let getContractTemplatePricing: typeof import('@alga-psa/billing/actions/contractTemplatePriceSetActions').getContractTemplatePricing;
let addContractLine: typeof import('@alga-psa/billing/repositories/contractLineRepository').addContractLine;

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
  };
});

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    // A real transaction, so a rejected submission rolls back like production.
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
        { user_id: billingUserId, tenant: tenantId, user_type: 'internal', roles: [{ role_name: 'Admin' }] } as any,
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

const DECEMBER_START = '2024-12-01';
const JANUARY_START = '2025-01-01';
const FEBRUARY_START = '2025-02-01';

type Catalog = { user: SeatCatalogService; endpoint: SeatCatalogService; location: SeatCatalogService };

async function seatCatalog(): Promise<Catalog> {
  const [user, endpoint, location] = await createSeatCatalog(db, tenantId, [
    { name: 'Managed User', rateCents: 10000, prices: { EUR: 9000 } },
    { name: 'Managed Endpoint', rateCents: 5000, prices: { EUR: 4500 } },
    { name: 'Managed Location', rateCents: 20000, prices: { EUR: 18000 } },
  ]);
  return { user, endpoint, location };
}

function ok<T>(result: T): T {
  expect(result, JSON.stringify(result)).toBeTruthy();
  expect(result).not.toHaveProperty('error');
  expect(result).not.toHaveProperty('actionError');
  return result;
}

async function createTemplate(fixedServices: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return ok(
    await createContractTemplateFromWizard({
      contract_name: `Seat template ${uuidv4().slice(0, 6)}`,
      billing_frequency: 'monthly',
      currency_code: 'USD',
      fixed_services: fixedServices as any,
      ...extra,
    } as any),
  ) as { contract_id: string; contract_line_id?: string };
}

async function templateFixedConfigs(templateLineId: string) {
  const rows = await tenantTable(db, tenantId, 'contract_template_line_service_configuration as c')
    .leftJoin('contract_template_line_service_fixed_config as f', function join() {
      this.on('f.config_id', 'c.config_id').andOn('f.tenant', 'c.tenant');
    })
    .where({ 'c.tenant': tenantId, 'c.template_line_id': templateLineId })
    .select('c.config_id', 'c.service_id', 'c.quantity', 'f.base_rate', 'f.pricing_basis');
  return new Map(rows.map((row: any) => [row.service_id as string, row]));
}

async function createContractFromTemplateFor(template: { contract_id: string }, _catalog?: unknown) {
  const client = await createSeatClient(db, tenantId);
  return ok(
    await createClientContractFromWizard({
      contract_name: `From template ${uuidv4().slice(0, 6)}`,
      client_id: client.clientId,
      start_date: DECEMBER_START,
      end_date: '2025-06-30',
      billing_frequency: 'monthly',
      enable_proration: false,
      template_id: template.contract_id,
    } as any),
  ) as { contract_id: string; contract_line_id: string };
}

async function lineFixedConfigs(contractLineId: string) {
  const rows = await tenantTable(db, tenantId, 'contract_line_service_configuration as c')
    .leftJoin('contract_line_service_fixed_config as f', function join() {
      this.on('f.config_id', 'c.config_id').andOn('f.tenant', 'c.tenant');
    })
    .where({ 'c.tenant': tenantId, 'c.contract_line_id': contractLineId })
    .select('c.config_id', 'c.service_id', 'c.quantity', 'f.base_rate', 'f.pricing_basis', 'f.rate_provenance');
  return new Map(rows.map((row: any) => [row.service_id as string, row]));
}

async function templateLineCustomRate(templateLineId: string) {
  const row = await tenantTable(db, tenantId, 'contract_template_lines')
    .where({ tenant: tenantId, template_line_id: templateLineId })
    .first();
  return row?.custom_rate == null ? null : Number(row.custom_rate);
}

async function lineCustomRate(contractLineId: string) {
  const row = await tenantTable(db, tenantId, 'contract_lines')
    .where({ tenant: tenantId, contract_line_id: contractLineId })
    .first();
  return row?.custom_rate == null ? null : Number(row.custom_rate);
}

async function syncLine(contractLineId: string) {
  await db.transaction(async (trx) => {
    await syncRecurringServicePeriodsForContractLine(trx, {
      tenant: tenantId,
      contractLineId,
      sourceRunPrefix: 'per-seat-template-test',
    });
  });
}

// Andrew's package as a template: the User rate is a default, the Endpoint
// rate is left empty (follows the catalog in the contract currency).
const templatePackage = (catalog: Catalog) => [
  { service_id: catalog.user.serviceId, pricing_basis: 'unit', quantity: 20, unit_rate: 10000 },
  { service_id: catalog.endpoint.serviceId, pricing_basis: 'unit', quantity: 30, unit_rate: null },
  { service_id: catalog.location.serviceId, pricing_basis: 'unit', quantity: 2, unit_rate: 20000 },
];

async function emptyContractWithLine() {
  const contractId = uuidv4();
  const lineId = uuidv4();
  await tenantTable(db, tenantId, 'contracts').insert({
    tenant: tenantId,
    contract_id: contractId,
    contract_name: `clone target ${contractId.slice(0, 6)}`,
    billing_frequency: 'monthly',
    currency_code: 'USD',
    is_active: true,
    status: 'active',
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await tenantTable(db, tenantId, 'contract_lines').insert({
    tenant: tenantId,
    contract_line_id: lineId,
    contract_id: contractId,
    contract_line_name: 'clone target line',
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    is_custom: true,
    is_active: true,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return { contractId, lineId };
}

describe('contract templates: per-seat recurring services', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();
    await db.migrate.latest();
    tenantId = await ensureFixtureTenant(db);
    billingUserId = await createBillingPermissionTestUser(db, tenantId);
    setupCommonMocks({ tenantId, userId: billingUserId, permissionCheck: () => true });
    ({ createClientContractFromWizard, createContractTemplateFromWizard, getContractTemplateLinesForClientWizard } =
      await import('@alga-psa/billing/actions/contractWizardActions'));
    ({ syncRecurringServicePeriodsForContractLine } = await import('@alga-psa/billing/actions/recurringServicePeriodSync'));
    ({ getServiceCatalogRatesForCurrency } = await import('@alga-psa/billing/actions/serviceActions'));
    ({ cloneTemplateContractLine: sharedCloneTemplateContractLine } = await import('@alga-psa/shared/billingClients/templateClone'));
    ({ cloneTemplateContractLine: billingCloneTemplateContractLine } = await import('@alga-psa/billing/lib/billing/utils/templateClone'));
    ({ addContractLine } = await import('@alga-psa/billing/repositories/contractLineRepository'));
    ({ getContractOverview } = await import('@alga-psa/billing/actions/contractActions'));
    const lineActions = await import('@alga-psa/billing/actions/contractLineServiceActions');
    getTemplateServicePriceCurrencies = lineActions.getTemplateServicePriceCurrencies;
    addServiceToContractLine = (lineId, serviceId, quantity, rate, type, config, tiers) =>
      lineActions.addServiceToContractLine(lineId, serviceId, quantity, rate, type, config, tiers, 'template');
    updateContractLineService = (lineId, serviceId, updates, tiers) =>
      lineActions.updateContractLineService(lineId, serviceId, updates, tiers, 'template');
    ({ getContractTemplatePricing, saveContractTemplatePriceSet } = await import('@alga-psa/billing/actions/contractTemplatePriceSetActions'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('persists basis, default quantity and unit rate per service, with no allocation total', async () => {
    const catalog = await seatCatalog();
    const template = await createTemplate(templatePackage(catalog));

    const configs = await templateFixedConfigs(template.contract_line_id!);
    expect(configs.size).toBe(3);
    const user: any = configs.get(catalog.user.serviceId);
    const endpoint: any = configs.get(catalog.endpoint.serviceId);
    const location: any = configs.get(catalog.location.serviceId);
    expect(user.pricing_basis).toBe('unit');
    expect(Number(user.quantity)).toBe(20);
    expect(Number(user.base_rate)).toBe(10000);
    expect(endpoint.pricing_basis).toBe('unit');
    expect(Number(endpoint.quantity)).toBe(30);
    expect(endpoint.base_rate).toBeNull();
    expect(Number(location.quantity)).toBe(2);
    expect(Number(location.base_rate)).toBe(20000);
  }, HOOK_TIMEOUT);

  it('the template overview reads each seat service as quantity x unit rate; a catalog-following rate has no fixed amount', async () => {
    const catalog = await seatCatalog();
    const template = await createTemplate(templatePackage(catalog));

    const overview: any = await getContractOverview(template.contract_id);
    expect(overview, JSON.stringify(overview)).not.toHaveProperty('error');
    const services = new Map<string, any>(overview.contractLines.flatMap((line: any) => line.services).map((svc: any) => [svc.service_id, svc]));
    expect(services.get(catalog.user.serviceId)).toMatchObject({ pricing_basis: 'unit', quantity: 20, unit_rate: 10000 });
    expect(services.get(catalog.location.serviceId)).toMatchObject({ pricing_basis: 'unit', quantity: 2, unit_rate: 20000 });
    // A template is currency-neutral: no stored rate means "catalog price in the
    // contract's currency", which a template cannot price, so it is left out of
    // the total rather than valued at a guess.
    expect(services.get(catalog.endpoint.serviceId)).toMatchObject({ pricing_basis: 'unit', quantity: 30, unit_rate: null });
    // 20 x $100 + 2 x $200 (the 30 catalog-priced endpoints are excluded).
    expect(overview.totalEstimatedMonthlyValue).toBe(200000 + 40000);
  }, HOOK_TIMEOUT);

  it('a contract created from the template clones the unit members, adjusts a quantity and bills the unit rates', async () => {
    const catalog = await seatCatalog();
    const template = await createTemplate(templatePackage(catalog));

    // The author adjusts a quantity on the cloned line: 20 -> 23. The other
    // members (and the empty endpoint rate, which follows the catalog in the
    // contract currency) are copied from the template unchanged.
    const client = await createSeatClient(db, tenantId);
    const januaryCycle = await client.addMonthlyCycle(JANUARY_START, FEBRUARY_START);
    const result = ok(
      await createClientContractFromWizard({
        contract_name: `From template ${uuidv4().slice(0, 6)}`,
        client_id: client.clientId,
        start_date: DECEMBER_START,
        end_date: '2025-06-30',
        billing_frequency: 'monthly',
        enable_proration: false,
        template_id: template.contract_id,
        template_lines: [
          {
            template_line_id: template.contract_line_id!,
            services: [{ service_id: catalog.user.serviceId, quantity: 23 }],
          },
        ],
      } as any),
    ) as { contract_id: string; contract_line_id: string };

    const configs = await lineFixedConfigs(result.contract_line_id);
    for (const [service, quantity] of [
      [catalog.user, 23],
      [catalog.endpoint, 30],
      [catalog.location, 2],
    ] as Array<[SeatCatalogService, number]>) {
      const config: any = configs.get(service.serviceId);
      expect(config.pricing_basis, service.name).toBe('unit');
      expect(Number(config.quantity)).toBe(quantity);
    }
    expect(await lineCustomRate(result.contract_line_id)).toBeNull();

    await syncLine(result.contract_line_id);
    const invoice: any = ok(await generateInvoiceForCycle(januaryCycle));
    // 23 x $100 + 30 x $50 + 2 x $200
    expect(Number(invoice.subtotal)).toBe(420000);
  }, HOOK_TIMEOUT);

  it('a mixed template keeps its allocation members as bundle and stores no unit row for them', async () => {
    const catalog = await seatCatalog();
    const template = await createTemplate([
      { service_id: catalog.endpoint.serviceId, pricing_basis: 'bundle', quantity: 1 },
      { service_id: catalog.location.serviceId, quantity: 3 },
      { service_id: catalog.user.serviceId, pricing_basis: 'unit', quantity: 5, unit_rate: 10000 },
    ]);
    const configs = await templateFixedConfigs(template.contract_line_id!);
    expect((configs.get(catalog.endpoint.serviceId) as any).pricing_basis ?? null).not.toBe('unit');
    expect((configs.get(catalog.location.serviceId) as any).pricing_basis ?? null).not.toBe('unit');
    expect((configs.get(catalog.user.serviceId) as any).pricing_basis).toBe('unit');

    const created = await createContractFromTemplateFor(template, catalog);
    const cloned = await lineFixedConfigs(created.contract_line_id);
    expect((cloned.get(catalog.user.serviceId) as any).pricing_basis).toBe('unit');
    expect((cloned.get(catalog.endpoint.serviceId) as any).pricing_basis ?? 'bundle').toBe('bundle');
    expect((cloned.get(catalog.location.serviceId) as any).pricing_basis ?? 'bundle').toBe('bundle');
  }, HOOK_TIMEOUT);

  it('a line-rate edit on a mixed template re-splits across the bundle members only; the seat member keeps its unit rate', async () => {
    const catalog = await seatCatalog();
    const template = await createTemplate(
      [
        { service_id: catalog.endpoint.serviceId, pricing_basis: 'bundle', quantity: 1 },
        { service_id: catalog.location.serviceId, quantity: 3 },
        { service_id: catalog.user.serviceId, pricing_basis: 'unit', quantity: 5, unit_rate: 10000 },
      ],
      { fixed_base_rate: 20000 },
    );

    const client = await createSeatClient(db, tenantId);
    const view: any = ok(await getContractTemplateLinesForClientWizard(template.contract_id, client.clientId));
    const viewMembers = new Map<string, any>(view.lines[0].services.map((svc: any) => [svc.service_id, svc]));
    // The client wizard shows the seat member's unit rate, not an empty allocation.
    expect(viewMembers.get(catalog.user.serviceId).rate.amount).toBe(10000);

    const created = ok(
      await createClientContractFromWizard({
        contract_name: `From template ${uuidv4().slice(0, 6)}`,
        client_id: client.clientId,
        start_date: DECEMBER_START,
        end_date: '2025-06-30',
        billing_frequency: 'monthly',
        enable_proration: false,
        template_id: template.contract_id,
        template_lines: [{ template_line_id: template.contract_line_id!, fixed_base_rate: 40000 }],
      } as any),
    ) as { contract_id: string; contract_line_id: string };

    expect(await lineCustomRate(created.contract_line_id)).toBe(40000);
    const cloned = await lineFixedConfigs(created.contract_line_id);
    const user: any = cloned.get(catalog.user.serviceId);
    expect(user).toMatchObject({ pricing_basis: 'unit', rate_provenance: 'custom' });
    expect(Number(user.base_rate)).toBe(10000);
    expect(Number(user.quantity)).toBe(5);
    // The whole $400 line rate lands on the bundle members, by quantity (1 : 3).
    const endpoint: any = cloned.get(catalog.endpoint.serviceId);
    const location: any = cloned.get(catalog.location.serviceId);
    expect(endpoint.pricing_basis).toBe('bundle');
    expect(location.pricing_basis).toBe('bundle');
    expect(Number(endpoint.base_rate)).toBe(10000);
    expect(Number(location.base_rate)).toBe(30000);
  }, HOOK_TIMEOUT);

  it('an existing bundle template is unchanged: no fixed-config rows, bundle clone', async () => {
    const catalog = await seatCatalog();
    const template = await createTemplate(
      [
        { service_id: catalog.endpoint.serviceId, quantity: 1 },
        { service_id: catalog.location.serviceId, quantity: 3 },
      ],
      { fixed_base_rate: 40000 },
    );
    const rows = await tenantTable(db, tenantId, 'contract_template_line_service_fixed_config as f')
      .join('contract_template_line_service_configuration as c', function join() {
        this.on('f.config_id', 'c.config_id').andOn('f.tenant', 'c.tenant');
      })
      .where({ 'c.tenant': tenantId, 'c.template_line_id': template.contract_line_id });
    expect(rows).toHaveLength(0);

    const created = await createContractFromTemplateFor(template, catalog);
    const cloned = await lineFixedConfigs(created.contract_line_id);
    for (const config of cloned.values()) {
      expect((config as any).pricing_basis ?? 'bundle').toBe('bundle');
    }
  }, HOOK_TIMEOUT);

  it('rejects a fractional or negative seat count and writes no template', async () => {
    const catalog = await seatCatalog();
    for (const quantity of [2.5, -1]) {
      const name = `Bad seat template ${uuidv4().slice(0, 6)}`;
      await expect(
        createContractTemplateFromWizard({
          contract_name: name,
          billing_frequency: 'monthly',
          currency_code: 'USD',
          fixed_services: [{ service_id: catalog.user.serviceId, pricing_basis: 'unit', quantity, unit_rate: 10000 }],
        } as any),
      ).rejects.toThrow(/whole number|quantity/i);
      const rows = await tenantTable(db, tenantId, 'contract_templates').where({ tenant: tenantId, template_name: name });
      expect(rows).toHaveLength(0);
    }
  }, HOOK_TIMEOUT);

  describe('every template -> contract copy path keeps per-seat services', () => {
    async function templateWithSeats() {
      const catalog = await seatCatalog();
      const template = await createTemplate(templatePackage(catalog));
      return { catalog, template };
    }

    function expectSeatsPreserved(configs: Map<string, any>, catalog: Catalog) {
      expect(configs.size).toBe(3);
      const user = configs.get(catalog.user.serviceId);
      const endpoint = configs.get(catalog.endpoint.serviceId);
      const location = configs.get(catalog.location.serviceId);
      expect(user).toMatchObject({ pricing_basis: 'unit', rate_provenance: 'custom' });
      expect(Number(user.quantity)).toBe(20);
      expect(Number(user.base_rate)).toBe(10000);
      // A template without a stored rate follows the live catalog.
      expect(endpoint).toMatchObject({ pricing_basis: 'unit', rate_provenance: 'inherited' });
      expect(endpoint.base_rate).toBeNull();
      expect(Number(endpoint.quantity)).toBe(30);
      expect(location).toMatchObject({ pricing_basis: 'unit', rate_provenance: 'custom' });
      expect(Number(location.base_rate)).toBe(20000);
    }

    it('shared cloneTemplateContractLine', async () => {
      const { catalog, template } = await templateWithSeats();
      const target = await emptyContractWithLine();
      await db.transaction(async (trx) =>
        sharedCloneTemplateContractLine(trx, {
          tenant: tenantId,
          templateContractLineId: template.contract_line_id!,
          contractLineId: target.lineId,
          templateContractId: template.contract_id,
          amounts: await resolveTemplateAmounts(trx, tenantId, template.contract_id, 'USD'),
        }),
      );
      expectSeatsPreserved(await lineFixedConfigs(target.lineId), catalog);
    }, HOOK_TIMEOUT);

    it('billing utils cloneTemplateContractLine', async () => {
      const { catalog, template } = await templateWithSeats();
      const target = await emptyContractWithLine();
      await db.transaction(async (trx) =>
        billingCloneTemplateContractLine(trx, {
          tenant: tenantId,
          templateContractLineId: template.contract_line_id!,
          contractLineId: target.lineId,
          templateContractId: template.contract_id,
          amounts: await resolveTemplateAmounts(trx, tenantId, template.contract_id, 'USD'),
        }),
      );
      expectSeatsPreserved(await lineFixedConfigs(target.lineId), catalog);
    }, HOOK_TIMEOUT);

    it('contractLineRepository addContractLine (template line -> new contract line)', async () => {
      const { catalog, template } = await templateWithSeats();
      const target = await emptyContractWithLine();
      const mapping: any = await db.transaction((trx) =>
        addContractLine(trx as any, tenantId, target.contractId, template.contract_line_id!),
      );
      expectSeatsPreserved(await lineFixedConfigs(mapping.contract_line_id), catalog);
    }, HOOK_TIMEOUT);

    it('a line added from a template bills the unit members only (no allocation total, inherited rate follows the catalog)', async () => {
      const { catalog, template } = await templateWithSeats();
      const client = await createSeatClient(db, tenantId);
      const januaryCycle = await client.addMonthlyCycle(JANUARY_START, FEBRUARY_START);
      // A contract to attach the template line to: a zero-seat placeholder bills nothing.
      const host = ok(
        await createClientContractFromWizard({
          contract_name: `Host ${uuidv4().slice(0, 6)}`,
          client_id: client.clientId,
          start_date: DECEMBER_START,
          end_date: '2025-06-30',
          billing_frequency: 'monthly',
          enable_proration: false,
          fixed_services: [
            { service_id: catalog.user.serviceId, pricing_basis: 'unit', quantity: 0, unit_rate: 10000 },
          ],
          hourly_services: [],
          usage_services: [],
        } as any),
      ) as { contract_id: string; contract_line_id: string };

      const mapping: any = await db.transaction((trx) =>
        addContractLine(trx as any, tenantId, host.contract_id, template.contract_line_id!),
      );
      await syncLine(mapping.contract_line_id);
      await syncLine(host.contract_line_id);

      const invoice: any = ok(await generateInvoiceForCycle(januaryCycle));
      // 20 x $100 + 30 x $50 (catalog) + 2 x $200
      expect(Number(invoice.subtotal)).toBe(390000);
    }, HOOK_TIMEOUT);
  });

  describe('Manage template services: per-unit config on an existing template', () => {
    /** A wizard bundle template (no fixed rows), as existing templates are stored. */
    async function bundleTemplate() {
      const catalog = await seatCatalog();
      const template = await createTemplate(
        [
          { service_id: catalog.endpoint.serviceId, quantity: 1 },
          { service_id: catalog.location.serviceId, quantity: 3 },
        ],
        { fixed_base_rate: 40000 },
      );
      return { catalog, template, lineId: template.contract_line_id! };
    }

    async function stored(lineId: string, serviceId: string) {
      const where = { tenant: tenantId, template_line_id: lineId, service_id: serviceId };
      const config: any = await tenantTable(db, tenantId, 'contract_template_line_service_configuration').where(where).first();
      const member: any = await tenantTable(db, tenantId, 'contract_template_line_services').where(where).first();
      const fixed: any = await tenantTable(db, tenantId, 'contract_template_line_service_fixed_config')
        .where({ tenant: tenantId, config_id: config.config_id })
        .first();
      const amount = (value: unknown) => (value == null ? null : Number(value));
      return {
        basis: fixed?.pricing_basis ?? null,
        unitRate: amount(fixed?.base_rate),
        configRate: amount(config.custom_rate),
        memberRate: amount(member.custom_rate),
        quantity: amount(config.quantity),
        memberQuantity: amount(member.quantity),
      };
    }

    async function addForeignPrice(templateId: string, lineId: string, serviceId: string, currency = 'EUR', slot = 'rate') {
      await tenantTable(db, tenantId, 'contract_template_price_sets')
        .insert({ tenant: tenantId, template_id: templateId, currency_code: currency })
        .onConflict(['tenant', 'template_id', 'currency_code'])
        .ignore();
      await tenantTable(db, tenantId, 'contract_template_prices').insert({
        tenant: tenantId,
        template_id: templateId,
        currency_code: currency,
        template_line_id: lineId,
        slot_kind: 'member_rate',
        service_id: serviceId,
        slot_key: `line:${lineId}:svc:${serviceId}:${slot}`,
        rate: 1234,
      });
    }

    const foreignPrices = async (lineId: string, serviceId: string) =>
      (await tenantTable(db, tenantId, 'contract_template_prices')
        .where({ tenant: tenantId, template_line_id: lineId, service_id: serviceId })).length;

    it('adds as bundle by default and as per-unit when asked, keeping an explicit quantity of 0', async () => {
      const { catalog, lineId } = await bundleTemplate();

      ok(await addServiceToContractLine(lineId, catalog.user.serviceId, 4, 700));
      expect(await stored(lineId, catalog.user.serviceId)).toEqual({
        basis: 'bundle', unitRate: null, configRate: 700, memberRate: 700, quantity: 4, memberQuantity: 4,
      });

      // Re-adding updates the row.
      ok(await addServiceToContractLine(lineId, catalog.user.serviceId, 0, 900, undefined, { pricing_basis: 'unit' }));
      expect(await stored(lineId, catalog.user.serviceId)).toEqual({
        basis: 'unit', unitRate: 900, configRate: null, memberRate: null, quantity: 0, memberQuantity: 0,
      });
    }, HOOK_TIMEOUT);

    it('switches both ways, keeps basis and rate on a quantity-only edit, and drops other-currency prices only on a basis change', async () => {
      const { catalog, template, lineId } = await bundleTemplate();
      const serviceId = catalog.endpoint.serviceId;
      const initial = await stored(lineId, serviceId);
      expect(initial.basis).toBeNull(); // wizard bundle templates have no row

      await addForeignPrice(template.contract_id, lineId, serviceId);
      // A legacy row-less service is bundle: a quantity edit keeps its share and prices.
      ok(await updateContractLineService(lineId, serviceId, { quantity: 2 }));
      expect(await stored(lineId, serviceId)).toMatchObject({
        basis: 'bundle', unitRate: null, configRate: initial.configRate, quantity: 2, memberQuantity: 2,
      });
      expect(await foreignPrices(lineId, serviceId)).toBe(1);

      ok(await updateContractLineService(lineId, serviceId, { typeConfig: { pricing_basis: 'unit', base_rate: 5500 } }));
      expect(await stored(lineId, serviceId)).toEqual({
        basis: 'unit', unitRate: 5500, configRate: null, memberRate: null, quantity: 2, memberQuantity: 2,
      });
      expect(await foreignPrices(lineId, serviceId)).toBe(0);

      await addForeignPrice(template.contract_id, lineId, serviceId);
      ok(await updateContractLineService(lineId, serviceId, { quantity: 0 }));
      expect(await stored(lineId, serviceId)).toMatchObject({ basis: 'unit', unitRate: 5500, quantity: 0, memberQuantity: 0 });
      expect(await foreignPrices(lineId, serviceId)).toBe(1);

      ok(await updateContractLineService(lineId, serviceId, { typeConfig: { pricing_basis: 'bundle' } }));
      expect(await stored(lineId, serviceId)).toEqual({
        basis: 'bundle', unitRate: null, configRate: null, memberRate: null, quantity: 0, memberQuantity: 0,
      });
      expect(await foreignPrices(lineId, serviceId)).toBe(0);
    }, HOOK_TIMEOUT);

    it('rejects an invalid per-unit quantity or rate with a readable error and writes nothing', async () => {
      const { catalog, lineId } = await bundleTemplate();
      const before = await stored(lineId, catalog.endpoint.serviceId);

      for (const [quantity, rate] of [[2.5, 100], [-1, 100], [1, -5], [1, 10.5]]) {
        const edited: any = await updateContractLineService(lineId, catalog.endpoint.serviceId, {
          quantity,
          typeConfig: { pricing_basis: 'unit', base_rate: rate },
        });
        expect(edited.actionError, `edit ${quantity}/${rate}`).toMatch(/quantity|unit rate/i);
        const added: any = await addServiceToContractLine(
          lineId, catalog.user.serviceId, quantity, undefined, undefined, { pricing_basis: 'unit', base_rate: rate },
        );
        expect(added.actionError, `add ${quantity}/${rate}`).toMatch(/quantity|unit rate/i);
      }

      expect(await stored(lineId, catalog.endpoint.serviceId)).toEqual(before);
      expect(await tenantTable(db, tenantId, 'contract_template_line_services')
        .where({ tenant: tenantId, template_line_id: lineId, service_id: catalog.user.serviceId })).toHaveLength(0);
    }, HOOK_TIMEOUT);

    it('refuses a supplied $0 per-unit price on add and edit, through either rate input, and writes nothing', async () => {
      const { catalog, template, lineId } = await bundleTemplate();
      const existing = catalog.endpoint.serviceId;
      const added = catalog.user.serviceId;
      await addForeignPrice(template.contract_id, lineId, existing);
      const before = await stored(lineId, existing);
      const refusal = /Enter a price above zero .* or leave it blank/;

      for (const rate of [0, 0.001]) {
        const viaTypeConfig = { pricing_basis: 'unit' as const, base_rate: rate };
        for (const result of [
          await updateContractLineService(lineId, existing, { typeConfig: viaTypeConfig }),
          await updateContractLineService(lineId, existing, { customRate: rate, typeConfig: { pricing_basis: 'unit' } }),
          await addServiceToContractLine(lineId, added, 10, undefined, undefined, viaTypeConfig),
          await addServiceToContractLine(lineId, added, 10, rate, undefined, { pricing_basis: 'unit' }),
        ] as any[]) {
          expect(result.actionError, `rate ${rate}`).toMatch(refusal);
        }
      }

      expect(await stored(lineId, existing)).toEqual(before);
      expect(await foreignPrices(lineId, existing)).toBe(1);
      for (const table of ['contract_template_line_services', 'contract_template_line_service_configuration']) {
        expect(await tenantTable(db, tenantId, table)
          .where({ tenant: tenantId, template_line_id: lineId, service_id: added }), table).toHaveLength(0);
      }

      // Blank still follows the catalog, on add and on edit.
      ok(await addServiceToContractLine(lineId, added, 10, undefined, undefined, { pricing_basis: 'unit' }));
      expect(await stored(lineId, added)).toMatchObject({ basis: 'unit', unitRate: null });
      ok(await updateContractLineService(lineId, existing, { typeConfig: { pricing_basis: 'unit', base_rate: null } }));
      expect(await stored(lineId, existing)).toMatchObject({ basis: 'unit', unitRate: null });
    }, HOOK_TIMEOUT);

    it('allows a quantity-only update on a service already storing $0', async () => {
      const { catalog, lineId } = await bundleTemplate();
      const serviceId = catalog.endpoint.serviceId;
      ok(await updateContractLineService(lineId, serviceId, { typeConfig: { pricing_basis: 'unit', base_rate: 100 } }));
      const config: any = await tenantTable(db, tenantId, 'contract_template_line_service_configuration')
        .where({ tenant: tenantId, template_line_id: lineId, service_id: serviceId })
        .first();
      await tenantTable(db, tenantId, 'contract_template_line_service_fixed_config')
        .where({ tenant: tenantId, config_id: config.config_id })
        .update({ base_rate: 0 });

      ok(await updateContractLineService(lineId, serviceId, { quantity: 7 }));
      expect(await stored(lineId, serviceId)).toMatchObject({ basis: 'unit', unitRate: 0, quantity: 7 });
    }, HOOK_TIMEOUT);

    it('reports exactly the currencies whose prices a basis change deletes', async () => {
      const { catalog, template, lineId } = await bundleTemplate();
      const serviceId = catalog.endpoint.serviceId;
      expect(await getTemplateServicePriceCurrencies(lineId, serviceId)).toEqual([]);

      await addForeignPrice(template.contract_id, lineId, serviceId, 'GBP');
      await addForeignPrice(template.contract_id, lineId, serviceId, 'EUR');
      // A row whose slot no longer exists is deleted too, so it is reported.
      await addForeignPrice(template.contract_id, lineId, serviceId, 'EUR', 'gone');
      // Another service's price survives and is not reported.
      await addForeignPrice(template.contract_id, lineId, catalog.location.serviceId, 'CAD');
      expect(await getTemplateServicePriceCurrencies(lineId, serviceId)).toEqual(['EUR', 'GBP']);

      ok(await updateContractLineService(lineId, serviceId, { typeConfig: { pricing_basis: 'unit', base_rate: 100 } }));
      expect(await getTemplateServicePriceCurrencies(lineId, serviceId)).toEqual([]);
      expect(await foreignPrices(lineId, catalog.location.serviceId)).toBe(1);
    }, HOOK_TIMEOUT);

    it('contracts created from the edited template inherit per-unit and bundle settings through every clone path', async () => {
      const { catalog, template, lineId } = await bundleTemplate();
      // One newly added per-unit service, one existing service edited to per-unit.
      ok(await addServiceToContractLine(lineId, catalog.user.serviceId, 20, 10000, undefined, { pricing_basis: 'unit' }));
      ok(await updateContractLineService(lineId, catalog.endpoint.serviceId, {
        quantity: 30,
        typeConfig: { pricing_basis: 'unit', base_rate: null },
      }));
      // location stays bundle, now with an explicit 'bundle' row.
      ok(await updateContractLineService(lineId, catalog.location.serviceId, { quantity: 3 }));

      const expectInherited = (configs: Map<string, any>, path: string) => {
        const user = configs.get(catalog.user.serviceId);
        const endpoint = configs.get(catalog.endpoint.serviceId);
        expect(user, path).toMatchObject({ pricing_basis: 'unit', rate_provenance: 'custom' });
        expect([Number(user.quantity), Number(user.base_rate)], path).toEqual([20, 10000]);
        expect(endpoint, path).toMatchObject({ pricing_basis: 'unit', rate_provenance: 'inherited', base_rate: null });
        expect(Number(endpoint.quantity), path).toBe(30);
        expect(configs.get(catalog.location.serviceId).pricing_basis ?? 'bundle', path).toBe('bundle');
      };

      const wizard = await createContractFromTemplateFor(template);
      expectInherited(await lineFixedConfigs(wizard.contract_line_id), 'wizard');

      const host = await createContractFromTemplateFor((await bundleTemplate()).template);
      const mapping: any = await db.transaction((trx) =>
        addContractLine(trx as any, tenantId, host.contract_id, lineId),
      );
      expectInherited(await lineFixedConfigs(mapping.contract_line_id), 'addContractLine');

      for (const [path, clone] of [
        ['shared legacy', sharedCloneTemplateContractLine],
        ['billing legacy', billingCloneTemplateContractLine],
      ] as const) {
        const target = await emptyContractWithLine();
        await db.transaction(async (trx) =>
          clone(trx, {
            tenant: tenantId,
            templateContractLineId: lineId,
            contractLineId: target.lineId,
            templateContractId: template.contract_id,
            amounts: await resolveTemplateAmounts(trx, tenantId, template.contract_id, 'USD'),
          }),
        );
        const configs = await lineFixedConfigs(target.lineId);
        expectInherited(configs, path);
        // A bundle service clones as it always has: no fixed row at all.
        expect(configs.get(catalog.location.serviceId).pricing_basis, path).toBeNull();
      }
    }, HOOK_TIMEOUT);

    it('editing a template that shares line and configuration ids with a live contract leaves the live rows alone', async () => {
      const { catalog, template, lineId } = await bundleTemplate();
      const live = await createContractFromTemplateFor(template);
      const liveLineId = live.contract_line_id;

      // A template saved from a contract reuses the contract's line and config ids.
      const templateLine: any = await tenantTable(db, tenantId, 'contract_template_lines')
        .where({ tenant: tenantId, template_line_id: lineId })
        .first();
      await tenantTable(db, tenantId, 'contract_template_lines').insert({ ...templateLine, template_line_id: liveLineId });
      const liveConfigs: any[] = await tenantTable(db, tenantId, 'contract_line_service_configuration')
        .where({ tenant: tenantId, contract_line_id: liveLineId });
      for (const config of liveConfigs) {
        const shared = { tenant: tenantId, template_line_id: liveLineId, service_id: config.service_id, quantity: 1 };
        await tenantTable(db, tenantId, 'contract_template_line_services').insert(shared);
        await tenantTable(db, tenantId, 'contract_template_line_service_configuration')
          .insert({ ...shared, config_id: config.config_id, configuration_type: 'Fixed' });
      }

      const liveRows = async () => {
        const rows: Record<string, unknown[]> = {};
        for (const table of ['contract_line_services', 'contract_line_service_configuration']) {
          rows[table] = await tenantTable(db, tenantId, table)
            .where({ tenant: tenantId, contract_line_id: liveLineId })
            .orderBy('service_id');
        }
        rows.fixed = await tenantTable(db, tenantId, 'contract_line_service_fixed_config')
          .where({ tenant: tenantId })
          .whereIn('config_id', liveConfigs.map((config) => config.config_id))
          .orderBy('config_id');
        return rows;
      };
      const before = await liveRows();

      ok(await updateContractLineService(liveLineId, catalog.endpoint.serviceId, {
        quantity: 9,
        typeConfig: { pricing_basis: 'unit', base_rate: 4200 },
      }));
      ok(await addServiceToContractLine(liveLineId, catalog.user.serviceId, 5, 800, undefined, { pricing_basis: 'unit' }));

      expect(await stored(liveLineId, catalog.endpoint.serviceId)).toMatchObject({ basis: 'unit', unitRate: 4200, quantity: 9 });
      expect(await liveRows()).toEqual(before);
    }, HOOK_TIMEOUT);

    it('stores a product as bundle even when per-unit is asked for, and keeps its rate on edit', async () => {
      const { catalog, lineId } = await bundleTemplate();
      await tenantTable(db, tenantId, 'service_catalog')
        .where({ tenant: tenantId, service_id: catalog.user.serviceId })
        .update({ item_kind: 'product' });

      ok(await addServiceToContractLine(lineId, catalog.user.serviceId, 2, 650, undefined, { pricing_basis: 'unit' }));
      ok(await updateContractLineService(lineId, catalog.user.serviceId, { quantity: 3 }));
      expect(await stored(lineId, catalog.user.serviceId)).toEqual({
        basis: 'bundle', unitRate: null, configRate: 650, memberRate: 650, quantity: 3, memberQuantity: 3,
      });
    }, HOOK_TIMEOUT);
  });

  describe('a $0 unit price is refused where a template is created or priced by currency', () => {
    const wizardZeroRateRefusal = (service: string) => ({
      actionError: `Enter a price above zero for "${service}", or leave it blank to use the catalog price.`,
      messageKey: 'msp/contract-lines:errors.service.unitRateZero',
      messageParams: { service },
    });
    const priceSetZeroRateRefusal = (service: string) => ({
      actionError: `Enter a price above zero for "${service}", or leave it blank and set the price when you create the contract.`,
      messageKey: 'msp/contracts:templateDetail.pricing.unitRateZero',
      messageParams: { service },
    });

    it('template wizard: refuses $0 and 0.001 on a per-unit service and writes no template; blank stores null', async () => {
      const catalog = await seatCatalog();
      const service = (unit_rate: number | null) => ({
        service_id: catalog.user.serviceId,
        service_name: catalog.user.name,
        pricing_basis: 'unit',
        quantity: 5,
        unit_rate,
      });
      for (const rate of [0, 0.001]) {
        const name = `Free seat template ${uuidv4().slice(0, 6)}`;
        const result = await createContractTemplateFromWizard({
          contract_name: name,
          billing_frequency: 'monthly',
          currency_code: 'USD',
          fixed_services: [service(rate)],
        } as any);
        expect(result, `rate ${rate}`).toEqual(wizardZeroRateRefusal(catalog.user.name));
        expect(await tenantTable(db, tenantId, 'contract_templates')
          .where({ tenant: tenantId, template_name: name })).toHaveLength(0);
      }

      const blank = await createTemplate([service(null)]);
      const config: any = (await templateFixedConfigs(blank.contract_line_id!)).get(catalog.user.serviceId);
      expect(config).toMatchObject({ pricing_basis: 'unit', base_rate: null });
    }, HOOK_TIMEOUT);

    it('template wizard: a bundle service with a leftover $0 unit rate is still accepted', async () => {
      const catalog = await seatCatalog();
      await createTemplate(
        [{ service_id: catalog.user.serviceId, pricing_basis: 'bundle', quantity: 1, unit_rate: 0 }],
        { fixed_base_rate: 40000 },
      );
    }, HOOK_TIMEOUT);

    /** One line base rate, one per-unit member, one hourly and one usage rate. */
    async function pricedTemplate() {
      const catalog = await seatCatalog();
      const template = await createTemplate(
        [
          { service_id: catalog.user.serviceId, pricing_basis: 'unit', quantity: 5, unit_rate: 10000 },
          { service_id: catalog.location.serviceId, quantity: 1 },
        ],
        {
          fixed_base_rate: 40000,
          hourly_services: [{ service_id: catalog.endpoint.serviceId }],
          usage_services: [{ service_id: catalog.endpoint.serviceId }],
        },
      );
      const templateId = template.contract_id;
      const slots = (await resolveTemplateAmounts(db, tenantId, templateId, null)).slots;
      const lineOfType = (lineType: string, kind: string) =>
        slots.find((slot) => slot.line_type === lineType && slot.slot_kind === kind && slot.required)!.slot_key;
      return {
        templateId,
        serviceName: slots.find((slot) => slot.per_unit_fixed_rate)!.service_name!,
        slots,
        unit: slots.find((slot) => slot.per_unit_fixed_rate)!.slot_key,
        base: lineOfType('Fixed', 'line_base_rate'),
        hourly: lineOfType('Hourly', 'member_rate'),
        usage: lineOfType('Usage', 'member_rate'),
      };
    }

    async function priceSets(templateId: string) {
      const where = { tenant: tenantId, template_id: templateId };
      const headers = await tenantTable(db, tenantId, 'contract_template_price_sets').where(where).orderBy('currency_code');
      const prices = await tenantTable(db, tenantId, 'contract_template_prices')
        .where(where)
        .orderBy(['currency_code', 'slot_key']);
      return { headers, prices };
    }

    it('flags only the per-unit Fixed member rate', async () => {
      const { slots, unit } = await pricedTemplate();
      expect(slots.filter((slot) => slot.per_unit_fixed_rate).map((slot) => slot.slot_key)).toEqual([unit]);
    }, HOOK_TIMEOUT);

    it('price set: refuses $0 on a per-unit slot in any currency and writes neither header nor rows', async () => {
      const { templateId, serviceName, unit, base } = await pricedTemplate();
      for (const currency of ['EUR', 'GBP']) {
        // The valid base rate sent alongside must not be saved either.
        expect(await saveContractTemplatePriceSet(templateId, currency, { [base]: 36000, [unit]: 0 }), currency)
          .toEqual(priceSetZeroRateRefusal(serviceName));
      }
      expect(await priceSets(templateId)).toEqual({ headers: [], prices: [] });
    }, HOOK_TIMEOUT);

    it('price set: an existing set is unchanged after a refusal', async () => {
      const { templateId, serviceName, unit, base } = await pricedTemplate();
      ok(await saveContractTemplatePriceSet(templateId, 'EUR', { [base]: 36000, [unit]: 9000 }));
      const before = await priceSets(templateId);
      expect(await saveContractTemplatePriceSet(templateId, 'EUR', { [base]: 1, [unit]: 0 }))
        .toEqual(priceSetZeroRateRefusal(serviceName));
      expect(await priceSets(templateId)).toEqual(before);
    }, HOOK_TIMEOUT);

    it('price set: a service name containing "not found" is not reported as a missing template', async () => {
      const { templateId, unit } = await pricedTemplate();
      const member = (await resolveTemplateAmounts(db, tenantId, templateId, null)).slots.find((s) => s.slot_key === unit)!;
      await tenantTable(db, tenantId, 'service_catalog')
        .where({ tenant: tenantId, service_id: member.service_id! })
        .update({ service_name: 'Lost and not found desk' });
      expect(await saveContractTemplatePriceSet(templateId, 'EUR', { [unit]: 0 }))
        .toEqual(priceSetZeroRateRefusal('Lost and not found desk'));
    }, HOOK_TIMEOUT);

    it('price set: $0 on a line base rate, an hourly rate and a usage rate still saves', async () => {
      const { templateId, base, hourly, usage } = await pricedTemplate();
      ok(await saveContractTemplatePriceSet(templateId, 'EUR', { [base]: 0, [hourly]: 0, [usage]: 0 }));
      expect((await priceSets(templateId)).prices.map((row: any) => Number(row.rate))).toEqual([0, 0, 0]);
    }, HOOK_TIMEOUT);

    it('price set: a stored $0 unit price can be cleared and is then reported missing', async () => {
      const { templateId, unit, base } = await pricedTemplate();
      ok(await saveContractTemplatePriceSet(templateId, 'EUR', { [base]: 36000, [unit]: 9000 }));
      // The action refuses to write a $0 unit price, so store one directly.
      await tenantTable(db, tenantId, 'contract_template_prices')
        .where({ tenant: tenantId, template_id: templateId, currency_code: 'EUR', slot_key: unit })
        .update({ rate: 0 });
      const eurSet = async () => {
        const pricing: any = ok(await getContractTemplatePricing(templateId));
        return pricing.sets.find((set: any) => set.currency_code === 'EUR');
      };
      expect((await eurSet()).amounts[unit]).toBe(0);

      ok(await saveContractTemplatePriceSet(templateId, 'EUR', { [unit]: null }));

      const cleared = await eurSet();
      expect(cleared.amounts).not.toHaveProperty([unit]);
      expect(cleared.amounts[base]).toBe(36000);
      expect(cleared.missing_slot_keys).toContain(unit);
    }, HOOK_TIMEOUT);

    it('saving contract rates back to the template never records a $0 unit rate', async () => {
      const catalog = await seatCatalog();
      const template = await createTemplate([
        { service_id: catalog.user.serviceId, pricing_basis: 'unit', quantity: 5, unit_rate: 10000 },
      ]);
      const client = await createSeatClient(db, tenantId, { currencyCode: 'EUR' });
      ok(await createClientContractFromWizard({
        contract_name: `From template ${uuidv4().slice(0, 6)}`,
        client_id: client.clientId,
        start_date: DECEMBER_START,
        end_date: '2025-06-30',
        billing_frequency: 'monthly',
        currency_code: 'EUR',
        enable_proration: false,
        template_id: template.contract_id,
        template_lines: [{
          template_line_id: template.contract_line_id!,
          services: [{ service_id: catalog.user.serviceId, rate: 0 }],
        }],
        save_template_amounts: true,
      } as any));
      const saved = await priceSets(template.contract_id);
      expect(saved.headers).toHaveLength(1);
      expect(saved.prices.filter((row: any) => Number(row.rate) === 0)).toHaveLength(0);
    }, HOOK_TIMEOUT);
  });
});
