import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import '../../../../../test-utils/nextApiMock';
import { setupCommonMocks } from '../../../../../test-utils/testMocks';
import { tenantDb } from '@alga-psa/db';
import { TestContext } from '../../../../../test-utils/testContext';
import {
  createTestService,
  setupClientTaxConfiguration,
  assignServiceTaxRate,
  ensureDefaultBillingSettings,
  ensureClientPlanBundlesTable as ensureClientContractsTable,
  ensureClientBillingEmail,
  seedBillingChargeSources,
  unwrapManualInvoice,
} from '../../../../../test-utils/billingTestHelpers';
import { createInvoiceFromBillingResult } from '@alga-psa/billing/actions/invoiceGeneration';
import { generateManualInvoice as generateManualInvoiceRaw } from '@alga-psa/billing/actions';
import { finalizeInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { BillingEngine } from '@alga-psa/billing/services';
import { initializeClientDefaultTax } from '@alga-psa/shared/billingClients/defaultTaxRate';
import { calculateTaxForAmount } from '@alga-psa/shared/billingClients/taxEngine';
import { TextEncoder as NodeTextEncoder } from 'util';
import { v4 as uuidv4 } from 'uuid';
import { Temporal } from '@js-temporal/polyfill';
import type { IClient } from 'server/src/interfaces/client.interfaces';
import type { IBillingCharge, IBillingResult } from 'server/src/interfaces/billing.interfaces';

// generateManualInvoice returns {success, invoice}; unwrap so call sites keep
// receiving the invoice itself.
const generateManualInvoice = async (request: any): Promise<any> =>
  unwrapManualInvoice(await generateManualInvoiceRaw(request));


vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});

vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: {
    capture: vi.fn(),
    identify: vi.fn(),
    trackPerformance: vi.fn(),
    getClient: () => null
  }
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    withTransaction: vi.fn(async (knex, callback) => callback(knex)),
    withAdminTransaction: vi.fn(async (callback, existingConnection) => callback(existingConnection as any))
  };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}));

vi.mock('@alga-psa/core/secrets', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSecretProviderInstance: () => ({
    getSecret: async () => undefined,
    getAppSecret: async () => undefined,
    setSecret: async () => {},
    getProviderName: () => 'MockSecretProvider',
    close: async () => {}
  })
}));

vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSecretProviderInstance: () => ({
    getSecret: async () => undefined,
    getAppSecret: async () => undefined,
    setSecret: async () => {},
    getProviderName: () => 'MockSecretProvider',
    close: async () => {}
  })
}));

vi.mock('@alga-psa/workflows/persistence', () => ({
  WorkflowEventModel: {
    create: vi.fn()
  }
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/workflow-streams')>()),
  getRedisStreamClient: () => ({
    publishEvent: vi.fn(),
  }),
  toStreamEvent: (event: unknown) => event,
}));

vi.mock('server/src/lib/auth/rbac', () => ({
  hasPermission: vi.fn(() => Promise.resolve(true))
}));

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext
} = TestContext.createHelpers();

function tenantTable<Row extends object = Record<string, unknown>>(
  context: TestContext,
  tableExpression: string
) {
  return tenantDb(context.db, context.tenantId).table<Row>(tableExpression);
}

describe('Billing Invoice Tax Calculations', () => {
  let context: TestContext;

  async function ensureDefaultTax() {
    await setupClientTaxConfiguration(context, {
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY State + City Tax',
      startDate: '2025-01-01T00:00:00.000Z',
      taxPercentage: 10 // easier math for tests
    });
    await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: false });
    await ensureClientContractsTable(context);
  }

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: false,
      cleanupTables: [
        'invoice_charges',
        'invoices',
        'usage_tracking',
        'bucket_usage',
        'time_entries',
        'tickets',
        'client_billing_cycles',
        'client_contract_lines',
        'contract_line_services',
        'contract_line_service_configuration',
        'contract_line_service_fixed_config',
        'service_catalog',
        'contract_lines',
        'contracts',
        'client_contracts',
        'contract_pricing_schedules',
        'bucket_plans',
        'tax_rates',
        'tax_regions',
        'client_tax_settings',
        'client_tax_rates'
      ],
      clientName: 'Tax Test Client',
      userType: 'internal'
    });

    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });


    await ensureDefaultTax();
    await ensureDefaultBillingSettings(context);
  }, 60000);

  beforeEach(async () => {
    context = await resetContext();
    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });


    await ensureDefaultTax();
    await ensureDefaultBillingSettings(context);
  }, 30000);

  afterEach(async () => {
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 30000);

  describe('Tax Calculation', () => {
    it('taxes a client that has no client_tax_settings row: TaxService provisions the defaults, the engine and a manual invoice save do not', async () => {
      const gstRate = await tenantTable(context, 'tax_rates')
        .where({ tenant: context.tenantId, region_code: 'US-NY', is_active: true })
        .first('tax_rate_id');
      const gstRateId = gstRate!.tax_rate_id as string;
      await tenantTable(context, 'tenant_settings')
        .insert({ tenant: context.tenantId, default_tax_rate_id: gstRateId })
        .onConflict('tenant')
        .merge({ default_tax_rate_id: gstRateId });

      // A legacy client: no settings row and no client-wide default association.
      const clientId = await context.createEntity<IClient>('clients', {
        client_name: 'No Settings Row Client',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: false,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString(),
        url: '',
        is_inactive: false
      }, 'client_id');
      await ensureClientBillingEmail(context, clientId);
      const settingsRows = () => tenantTable(context, 'client_tax_settings').where({ client_id: clientId });
      const defaultAssociations = () =>
        tenantTable(context, 'client_tax_rates').where({ client_id: clientId, is_default: true });
      expect(await settingsRows()).toHaveLength(0);
      expect(await defaultAssociations()).toHaveLength(0);

      // The shared engine alone writes nothing, but it prices the client at the
      // default provisioning would create (the tenant default, 10%), so a caller
      // that does not provision (quotes) agrees with the invoice side below.
      const engineOutcome = await calculateTaxForAmount(context.db, context.tenantId, {
        clientId, netAmount: 10000, date: '2026-06-01',
      });
      expect(engineOutcome).toMatchObject({ resolved: true, taxAmount: 1000 });
      expect(await settingsRows()).toHaveLength(0);
      expect(await defaultAssociations()).toHaveLength(0);

      // The invoice-side TaxService reads the same client the way it always did:
      // it provisions the defaults, then taxes at the tenant default (10%).
      const { TaxService } = await import('@alga-psa/billing/services/taxService');
      expect(await new TaxService().calculateTax(clientId, 10000, '2026-06-01'))
        .toEqual({ taxAmount: 1000, taxRate: 10 });
      expect(await settingsRows()).toHaveLength(1);
      expect(await defaultAssociations()).toHaveLength(1);

      // End to end through invoice generation for a second such client.
      const secondClientId = await context.createEntity<IClient>('clients', {
        client_name: 'No Settings Row Client 2',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: false,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString(),
        url: '',
        is_inactive: false
      }, 'client_id');
      await ensureClientBillingEmail(context, secondClientId);
      const service = await createTestService(context, {
        service_name: 'Legacy Client Service',
        billing_method: 'fixed',
        default_rate: 10000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
        tax_rate_id: gstRateId
      });
      const invoice = await generateManualInvoice({
        clientId: secondClientId,
        items: [{ service_id: service, description: 'Legacy Client Service', quantity: 1, rate: 10000 }]
      });
      await finalizeInvoice(invoice.invoice_id);
      const saved = await tenantTable(context, 'invoices')
        .where({ invoice_id: invoice.invoice_id, tenant: context.tenantId })
        .first();
      expect(Number(saved!.tax)).toBe(1000);
      expect(Number(saved!.total_amount)).toBe(11000);
      // The save taxes on its own transaction and reads the defaults in memory;
      // provisioning there would block on the invoice's lock on the client.
      expect(await tenantTable(context, 'client_tax_settings').where({ client_id: secondClientId })).toHaveLength(0);
    });

    it('should verify total calculation when subtotal is zero but tax is positive', async () => {
      // Create test client
      const client_id = await context.createEntity<IClient>('clients', {
        client_name: 'Discount Tax Test Client',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: false,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString(),
        url: '',
        is_inactive: false
      }, 'client_id');

      // Invoice generation refuses a client with no billing recipient; fixtures
      // that insert the row directly have to seed one.
      await ensureClientBillingEmail(context, client_id);

      // Ensure tax region exists
      await tenantTable(context, 'tax_regions').insert({
        tenant: context.tenantId,
        region_code: 'US-NY',
        region_name: 'New York',
        is_active: true
      }).onConflict(['tenant', 'region_code']).ignore();

      // Create NY tax rate (10% for easy calculation)
      const nyTaxRate = await tenantTable(context, 'tax_rates')
        .where({ tenant: context.tenantId, region_code: 'US-NY', is_active: true })
        .first('tax_rate_id');

      if (!nyTaxRate) {
        throw new Error('Expected active NY tax rate to be present from default configuration');
      }

      const nyTaxRateId = nyTaxRate.tax_rate_id as string;

      // Set up client tax settings
      // Tax settings are keyed per billing profile since S7 — reverse-charge
      // applicability is a property of the entity being billed (D9). The
      // fixture seeds the client's default profile's row, which is what the
      // pre-S7 schema held.
      await tenantTable(context, 'client_tax_settings').insert({
        client_id: client_id,
        tenant: context.tenantId,
        is_reverse_charge_applicable: false,
        billing_profile_id: await context.ensureDefaultBillingProfileId(client_id),
      });

      // Set up client tax rate relationship
      await tenantTable(context, 'client_tax_rates').insert({
        client_tax_rates_id: uuidv4(),
        client_id: client_id,
        tenant: context.tenantId,
        tax_rate_id: nyTaxRateId,
        is_default: true,
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      });

      const taxableService = await createTestService(context, {
        service_name: 'Taxable Service',
        billing_method: 'fixed',
        default_rate: 10000, // $100.00
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
        tax_rate_id: nyTaxRateId
      });

      const manualInvoice = await generateManualInvoice({
        clientId: client_id,
        items: [
          {
            service_id: taxableService,
            description: 'Taxable Service',
            quantity: 1,
            rate: 10000
          },
          {
            description: 'Full Discount',
            quantity: 1,
            rate: -10000,
            is_discount: true,
            discount_type: 'fixed',
            applies_to_service_id: taxableService
          }
        ]
      });

      await finalizeInvoice(manualInvoice.invoice_id);

      const invoice = await tenantTable(context, 'invoices')
        .where({ invoice_id: manualInvoice.invoice_id, tenant: context.tenantId })
        .first();

      expect(invoice).not.toBeNull();
      expect(Number(invoice!.subtotal)).toBe(0);    // $0.00 after discount
      // A discount that wipes out the whole taxable base leaves no tax.
      expect(Number(invoice!.tax)).toBe(0);
      expect(Number(invoice!.total_amount)).toBe(0);

      const invoiceItems = await tenantTable(context, 'invoice_charges')
        .where({ invoice_id: manualInvoice.invoice_id, tenant: context.tenantId })
        .orderBy('net_amount', 'desc');

      expect(invoiceItems).toHaveLength(2);

      const taxableItem = invoiceItems.find(item => item.service_id === taxableService);
      expect(taxableItem).toBeDefined();
      expect(Number(taxableItem!.net_amount)).toBe(10000);
      expect(Number(taxableItem!.tax_amount)).toBe(0);

      const discountItem = invoiceItems.find(item => item.is_discount === true);
      expect(discountItem).toBeDefined();
      expect(Number(discountItem!.net_amount)).toBe(-10000);
      expect(Number(discountItem!.tax_amount)).toBe(0);
    });

    it('inherits the configured GST default for new clients and catalog items and taxes 100.00 net at 10.00', async () => {
      const gstRate = await tenantTable(context, 'tax_rates')
        .where({ tenant: context.tenantId, region_code: 'US-NY', is_active: true })
        .orderBy('created_at', 'asc')
        .first('tax_rate_id');
      const gstRateId = gstRate!.tax_rate_id as string;

      await tenantTable(context, 'tenant_settings')
        .insert({ tenant: context.tenantId, default_tax_rate_id: gstRateId })
        .onConflict('tenant')
        .merge({ default_tax_rate_id: gstRateId });

      const clientId = await context.createEntity<IClient>('clients', {
        client_name: 'GST Inheritance Client',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: false,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString(),
        url: '',
        is_inactive: false
      }, 'client_id');
      await ensureClientBillingEmail(context, clientId);

      // The shared initializer persists the configured default as the client's
      // client-wide default (is_default true, location null).
      await initializeClientDefaultTax(context.db, context.tenantId, clientId);

      // Catalog item inherits the same rate (omitted -> configured default).
      const inheritedService = await createTestService(context, {
        service_name: 'Inherited GST Service',
        billing_method: 'fixed',
        default_rate: 10000, // $100.00
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
        tax_rate_id: gstRateId
      });

      const invoice = await generateManualInvoice({
        clientId,
        items: [
          {
            service_id: inheritedService,
            description: 'Inherited GST Service',
            quantity: 1,
            rate: 10000
          }
        ]
      });
      await finalizeInvoice(invoice.invoice_id);

      const savedInvoice = await tenantTable(context, 'invoices')
        .where({ invoice_id: invoice.invoice_id, tenant: context.tenantId })
        .first();
      expect(Number(savedInvoice!.tax)).toBe(1000); // 10% GST on $100.00 net
      expect(Number(savedInvoice!.total_amount)).toBe(11000); // net $100.00 + GST $10.00

      // Non-taxable catalog item (explicit NULL) stays untaxed. No tax_region
      // assignment: a region would overwrite the explicit NULL with that
      // region's rate.
      const nonTaxableService = await createTestService(context, {
        service_name: 'Non Taxable Service',
        billing_method: 'fixed',
        default_rate: 10000,
        unit_of_measure: 'unit',
        tax_rate_id: null
      });
      const nonTaxableInvoice = await generateManualInvoice({
        clientId,
        items: [
          {
            service_id: nonTaxableService,
            description: 'Non Taxable Service',
            quantity: 1,
            rate: 10000
          }
        ]
      });
      await finalizeInvoice(nonTaxableInvoice.invoice_id);
      const savedNonTaxable = await tenantTable(context, 'invoices')
        .where({ invoice_id: nonTaxableInvoice.invoice_id, tenant: context.tenantId })
        .first();
      expect(Number(savedNonTaxable!.tax)).toBe(0);
      expect(Number(savedNonTaxable!.total_amount)).toBe(10000);

      // Exempt client: the inherited default creates no tax obligation.
      const exemptClientId = await context.createEntity<IClient>('clients', {
        client_name: 'Exempt GST Client',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: true,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString(),
        url: '',
        is_inactive: false
      }, 'client_id');
      await ensureClientBillingEmail(context, exemptClientId);
      await initializeClientDefaultTax(context.db, context.tenantId, exemptClientId);

      const exemptInvoice = await generateManualInvoice({
        clientId: exemptClientId,
        items: [
          {
            service_id: inheritedService,
            description: 'Exempt GST Service',
            quantity: 1,
            rate: 10000
          }
        ]
      });
      await finalizeInvoice(exemptInvoice.invoice_id);
      const savedExempt = await tenantTable(context, 'invoices')
        .where({ invoice_id: exemptInvoice.invoice_id, tenant: context.tenantId })
        .first();
      expect(Number(savedExempt!.tax)).toBe(0);
    });

    it('should calculate tax correctly for services with different tax regions', async () => {
      const clientId = await context.createEntity<IClient>('clients', {
        client_name: 'Multi-Region Tax Test Client',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: false,
        url: '',
        is_inactive: false,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString()
      }, 'client_id');

      // Invoice generation refuses a client with no billing recipient; fixtures
      // that insert the row directly have to seed one.
      await ensureClientBillingEmail(context, clientId);

      await tenantTable(context, 'tax_regions').insert([
        {
          tenant: context.tenantId,
          region_code: 'US-NY',
          region_name: 'New York',
          is_active: true
        },
        {
          tenant: context.tenantId,
          region_code: 'US-CA',
          region_name: 'California',
          is_active: true
        }
      ]).onConflict(['tenant', 'region_code']).ignore();

      await tenantTable(context, 'tax_rates')
        .where({ tenant: context.tenantId, region_code: 'US-NY' })
        .update({ is_active: false });

      const nyTaxRateId = await context.createEntity('tax_rates', {
        region_code: 'US-NY',
        tax_percentage: 8.875,
        description: 'NY State + City Tax',
        start_date: '2025-02-01',
        is_active: true
      }, 'tax_rate_id');

      // Tax settings are keyed per billing profile since S7 — reverse-charge
      // applicability is a property of the entity being billed (D9). The
      // fixture seeds the client's default profile's row, which is what the
      // pre-S7 schema held.
      await tenantTable(context, 'client_tax_settings').insert({
        client_id: clientId,
        tenant: context.tenantId,
        is_reverse_charge_applicable: false,
        billing_profile_id: await context.ensureDefaultBillingProfileId(clientId),
      });

      await tenantTable(context, 'client_tax_rates').insert({
        client_tax_rates_id: uuidv4(),
        client_id: clientId,
        tenant: context.tenantId,
        tax_rate_id: nyTaxRateId,
        is_default: true,
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      });

      const serviceNY = await createTestService(context, {
        service_name: 'NY Service',
        billing_method: 'fixed',
        default_rate: 1000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
        tax_rate_id: nyTaxRateId
      });

      const caTaxRateId = await context.createEntity('tax_rates', {
        region_code: 'US-CA',
        tax_percentage: 8.0,
        description: 'CA State Tax',
        start_date: '2025-01-01'
      }, 'tax_rate_id');

      const serviceCA = await createTestService(context, {
        service_name: 'CA Service',
        billing_method: 'fixed',
        default_rate: 500,
        unit_of_measure: 'unit',
        tax_region: 'US-CA',
        tax_rate_id: caTaxRateId
      });

      await assignServiceTaxRate(context, serviceNY, 'US-NY');
      await assignServiceTaxRate(context, serviceCA, 'US-CA');

      await tenantTable(context, 'client_tax_rates').insert({
        client_tax_rates_id: uuidv4(),
        client_id: clientId,
        tenant: context.tenantId,
        tax_rate_id: caTaxRateId,
        is_default: false,
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      });

      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: clientId,
        billing_cycle: 'monthly',
        effective_date: '2025-02-01',
        period_start_date: '2025-02-01',
        period_end_date: '2025-03-01'
      }, 'billing_cycle_id');

      const cycleRecord = await tenantTable(context, 'client_billing_cycles')
        .where({ billing_cycle_id: billingCycleId, tenant: context.tenantId })
        .first();

      const cycleStart = cycleRecord.period_start_date ?? cycleRecord.effective_date;
      const cycleEnd = cycleRecord.period_end_date ?? cycleRecord.effective_date;

      const nyCharge: IBillingCharge = {
        tenant: context.tenantId,
        type: 'usage',
        serviceId: serviceNY,
        serviceName: 'NY Service',
        quantity: 1,
        rate: 1000,
        total: 1000,
        tax_amount: 0,
        tax_rate: 0,
        tax_region: 'US-NY',
        is_taxable: true,
        usageId: uuidv4(),
        servicePeriodStart: cycleStart,
        servicePeriodEnd: cycleEnd,
        billingTiming: 'arrears'
      };

      const caCharge: IBillingCharge = {
        tenant: context.tenantId,
        type: 'usage',
        serviceId: serviceCA,
        serviceName: 'CA Service',
        quantity: 1,
        rate: 500,
        total: 500,
        tax_amount: 0,
        tax_rate: 0,
        tax_region: 'US-CA',
        is_taxable: true,
        usageId: uuidv4(),
        servicePeriodStart: cycleStart,
        servicePeriodEnd: cycleEnd,
        billingTiming: 'arrears'
      };

      const billingResult: IBillingResult = {
        tenant: context.tenantId,
        charges: [nyCharge, caCharge],
        discounts: [],
        adjustments: [],
        totalAmount: 1500,
        finalAmount: 1500
      };

      // persistInvoiceCharges marks each usage charge's source row invoiced and
      // throws when there is none behind a fabricated usageId.
      await seedBillingChargeSources(context, billingResult.charges as Array<Record<string, unknown>>, { clientId: clientId });

      const createdInvoice = await createInvoiceFromBillingResult(
        billingResult,
        clientId,
        cycleStart,
        cycleEnd,
        billingCycleId,
        context.userId
      );

      const invoiceRow = await tenantTable(context, 'invoices')
        .where({ invoice_id: createdInvoice.invoice_id, tenant: context.tenantId })
        .first();

      const invoiceItems = await tenantTable(context, 'invoice_charges')
        .where({ invoice_id: createdInvoice.invoice_id, tenant: context.tenantId })
        .orderBy('description', 'asc');

      const totalItemTax = invoiceItems.reduce((sum, item) => sum + Number(item.tax_amount), 0);
      expect(totalItemTax).toBe(Number(invoiceRow!.tax));

      // Verify tax calculations:
      // NY Service: $10.00 * 8.875% = $0.89 (rounded up)
      // CA Service: $5.00 * 8.0% = $0.40
      // Total tax should be $1.29
      expect(invoiceItems).toHaveLength(2);
      expect(invoiceItems.map(item => ({
        serviceId: item.service_id,
        netAmount: Number(item.net_amount),
        taxAmount: Number(item.tax_amount),
      }))).toEqual(expect.arrayContaining([
        { serviceId: serviceNY, netAmount: 1000, taxAmount: 89 },
        { serviceId: serviceCA, netAmount: 500, taxAmount: 40 },
      ]));
      expect(Number(invoiceRow!.subtotal)).toBe(1500); // $15.00
      expect(Number(invoiceRow!.tax)).toBe(129); // $1.29
      expect(Number(invoiceRow!.total_amount)).toBe(1629); // $16.29
    });

    it('should handle tax calculation correctly with mixed positive and negative amounts', async () => {
      // Create test client
      const client_id = await context.createEntity<IClient>('clients', {
        client_name: 'Mixed Tax Test Client',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: false,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString(),
        url: '',
        is_inactive: false
      }, 'client_id');

      // Invoice generation refuses a client with no billing recipient; fixtures
      // that insert the row directly have to seed one.
      await ensureClientBillingEmail(context, client_id);

      // Ensure tax region exists
      await tenantTable(context, 'tax_regions').insert({
        tenant: context.tenantId,
        region_code: 'US-NY',
        region_name: 'New York',
        is_active: true
      }).onConflict(['tenant', 'region_code']).ignore();

      // Create NY tax rate
      const nyTaxRateId = await context.createEntity('tax_rates', {
        region_code: 'US-NY',
        tax_percentage: 8.875,
        description: 'NY State + City Tax',
        start_date: '2025-01-01'
      }, 'tax_rate_id');

      // Set up client tax settings
      // Tax settings are keyed per billing profile since S7 — reverse-charge
      // applicability is a property of the entity being billed (D9). The
      // fixture seeds the client's default profile's row, which is what the
      // pre-S7 schema held.
      await tenantTable(context, 'client_tax_settings').insert({
        client_id: client_id,
        tenant: context.tenantId,
        is_reverse_charge_applicable: false,
        billing_profile_id: await context.ensureDefaultBillingProfileId(client_id),
      });

      // Set up client tax rate relationship
      await tenantTable(context, 'client_tax_rates').insert({
        client_tax_rates_id: uuidv4(),
        client_id: client_id,
        tenant: context.tenantId,
        tax_rate_id: nyTaxRateId,
        is_default: true,
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      });

      const regularService = await createTestService(context, {
        service_name: 'Regular Service',
        billing_method: 'fixed',
        default_rate: 1000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
        tax_rate_id: nyTaxRateId
      });

      const creditService = await createTestService(context, {
        service_name: 'Credit Service',
        billing_method: 'fixed',
        default_rate: -200,
        unit_of_measure: 'unit',
        tax_region: 'US-NY'
      });

      const discountService = await createTestService(context, {
        service_name: 'Manual Discount',
        billing_method: 'fixed',
        default_rate: -100,
        unit_of_measure: 'unit',
        tax_region: 'US-NY'
      });

      const manualInvoice = await generateManualInvoice({
        clientId: client_id,
        items: [
          {
            service_id: regularService,
            description: 'Regular Service',
            quantity: 1,
            rate: 1000
          },
          {
            service_id: creditService,
            description: 'Credit Service',
            quantity: 1,
            rate: -200
          },
          {
            description: 'Manual Discount',
            quantity: 1,
            rate: -100,
            is_discount: true,
            discount_type: 'fixed',
            applies_to_service_id: regularService
          }
        ]
      });

      await finalizeInvoice(manualInvoice.invoice_id);

      const updatedInvoice = await tenantTable(context, 'invoices')
        .where({ invoice_id: manualInvoice.invoice_id, tenant: context.tenantId })
        .first();

      const invoiceItems = await tenantTable(context, 'invoice_charges')
        .where({ invoice_id: manualInvoice.invoice_id, tenant: context.tenantId })
        .orderBy('net_amount', 'desc');

      const subtotal = invoiceItems.reduce((sum, item) => sum + Number(item.net_amount), 0);
      expect(Number(updatedInvoice!.subtotal)).toBe(subtotal);

      const positiveItem = invoiceItems.find((item) => Number(item.net_amount) > 0);
      expect(positiveItem).toBeDefined();
      expect(Number(positiveItem!.net_amount)).toBe(1000);
      // Tax is on the discounted base: 1000 - 200 credit - 100 discount = 700.
      expect(Number(positiveItem!.tax_amount)).toBe(133);

      const creditItem = invoiceItems.find((item) => item.service_id === creditService);
      expect(creditItem).toBeDefined();
      expect(Number(creditItem!.net_amount)).toBe(-200);
      expect(Number(creditItem!.tax_amount)).toBe(0);

      const discountItem = invoiceItems.find((item) => item.is_discount);
      expect(discountItem).toBeDefined();
      expect(Number(discountItem!.net_amount)).toBe(-100);
      expect(Number(discountItem!.tax_amount)).toBe(0);

      expect(Number(updatedInvoice!.subtotal)).toBe(700);
      expect(Number(updatedInvoice!.tax)).toBe(133);
      expect(Number(updatedInvoice!.total_amount)).toBe(833);
    });
  });

  describe("Tax Calculation with Tax-Exempt Line Items", () => {
    it("should only calculate tax for taxable line items", async () => {
      // Create test client with tax settings
      const client_id = await context.createEntity('clients', {
        client_name: 'Tax Exempt Test Client',
        billing_cycle: 'monthly',
        client_id: uuidv4(),
        region_code: 'US-NY',
        is_tax_exempt: false,
        created_at: Temporal.Now.plainDateISO().toString(),
        updated_at: Temporal.Now.plainDateISO().toString(),
        url: '',
        is_inactive: false
      }, 'client_id');

      // Invoice generation refuses a client with no billing recipient; fixtures
      // that insert the row directly have to seed one.
      await ensureClientBillingEmail(context, client_id);

      // Ensure tax region exists
      await tenantTable(context, 'tax_regions').insert({
        tenant: context.tenantId,
        region_code: 'US-NY',
        region_name: 'New York',
        is_active: true
      }).onConflict(['tenant', 'region_code']).ignore();

      const nyTaxRate = await tenantTable(context, 'tax_rates')
        .where({ tenant: context.tenantId, region_code: 'US-NY', is_active: true })
        .first('tax_rate_id');

      if (!nyTaxRate) {
        throw new Error('Expected default NY tax rate to be available');
      }

      const nyTaxRateId = nyTaxRate.tax_rate_id as string;

      // Set up client tax settings
      // Tax settings are keyed per billing profile since S7 — reverse-charge
      // applicability is a property of the entity being billed (D9). The
      // fixture seeds the client's default profile's row, which is what the
      // pre-S7 schema held.
      await tenantTable(context, 'client_tax_settings').insert({
        client_id: client_id,
        tenant: context.tenantId,
        is_reverse_charge_applicable: false,
        billing_profile_id: await context.ensureDefaultBillingProfileId(client_id),
      });

      // Set up client tax rate relationship
      await tenantTable(context, 'client_tax_rates').insert({
        client_tax_rates_id: uuidv4(),
        client_id: client_id,
        tenant: context.tenantId,
        tax_rate_id: nyTaxRateId,
        is_default: true,
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      });

      // Ensure tax rate is active
      await tenantTable(context, 'tax_rates')
        .where({ tax_rate_id: nyTaxRateId })
        .update({ is_active: true });

      // Create services with different tax settings
      const taxableService = await createTestService(context, {
        service_name: 'Taxable Service',
        billing_method: 'fixed',
        default_rate: 10000, // $100.00
        unit_of_measure: 'unit',
        tax_rate_id: nyTaxRateId
      });

      const nonTaxableService = await createTestService(context, {
        service_name: 'Non-Taxable Service',
        billing_method: 'fixed',
        default_rate: 5000, // $50.00
        unit_of_measure: 'unit'
      });

      const mixedTaxInvoice = await generateManualInvoice({
        clientId: client_id,
        items: [
          {
            service_id: taxableService,
            description: 'Taxable Service',
            quantity: 1,
            rate: 10000
          },
          {
            service_id: nonTaxableService,
            description: 'Non-Taxable Service',
            quantity: 1,
            rate: 5000
          }
        ]
      });

      await finalizeInvoice(mixedTaxInvoice.invoice_id);

      const persistedInvoice = await tenantTable(context, 'invoices')
        .where({ invoice_id: mixedTaxInvoice.invoice_id, tenant: context.tenantId })
        .first();

      const invoiceItems = await tenantTable(context, 'invoice_charges')
        .where({ invoice_id: mixedTaxInvoice.invoice_id, tenant: context.tenantId })
        .orderBy('net_amount', 'desc');

      const taxableItem = invoiceItems.find(item => item.service_id === taxableService);
      const nonTaxableItem = invoiceItems.find(item => item.service_id === nonTaxableService);

      expect(taxableItem).toBeDefined();
      expect(Number(taxableItem!.net_amount)).toBe(10000); // $100.00
      expect(Number(taxableItem!.tax_amount)).toBe(1000);  // $10.00
      expect(Number(taxableItem!.total_price)).toBe(11000);

      expect(nonTaxableItem).toBeDefined();
      expect(Number(nonTaxableItem!.net_amount)).toBe(5000);  // $50.00
      expect(Number(nonTaxableItem!.tax_amount)).toBe(0);     // No tax
      expect(Number(nonTaxableItem!.total_price)).toBe(5000);

      expect(Number(persistedInvoice!.subtotal)).toBe(15000); // $150.00
      expect(Number(persistedInvoice!.tax)).toBe(1000);       // $10.00 (only from taxable service)
      expect(Number(persistedInvoice!.total_amount)).toBe(16000); // $160.00
    });
  });

  it('should verify total calculation when subtotal is positive but tax is zero', async () => {
    // Create test client with tax exempt status
    const client_id = await context.createEntity<IClient>('clients', {
      client_name: 'Tax Exempt Client',
      billing_cycle: 'monthly',
      client_id: uuidv4(),
      region_code: 'US-NY',
      is_tax_exempt: true, // Set client as tax exempt
      created_at: Temporal.Now.plainDateISO().toString(),
      updated_at: Temporal.Now.plainDateISO().toString(),
      url: '',
      is_inactive: false
    }, 'client_id');

    // Invoice generation refuses a client with no billing recipient; fixtures
    // that insert the row directly have to seed one.
    await ensureClientBillingEmail(context, client_id);

    // Ensure tax region exists
    await tenantTable(context, 'tax_regions').insert({
      tenant: context.tenantId,
      region_code: 'US-NY',
      region_name: 'New York',
      is_active: true
    }).onConflict(['tenant', 'region_code']).ignore();

    // Create NY tax rate (10% but won't be applied due to tax exempt status)
    const nyTaxRateId = await context.createEntity('tax_rates', {
      region_code: 'US-NY',
      tax_percentage: 10.0,
      description: 'NY Test Tax',
      start_date: '2025-01-01'
    }, 'tax_rate_id');

    // Set up client tax settings
    // Tax settings are keyed per billing profile since S7 — reverse-charge
    // applicability is a property of the entity being billed (D9). The
    // fixture seeds the client's default profile's row, which is what the
    // pre-S7 schema held.
    await tenantTable(context, 'client_tax_settings').insert({
      client_id: client_id,
      tenant: context.tenantId,
      is_reverse_charge_applicable: false,
      billing_profile_id: await context.ensureDefaultBillingProfileId(client_id),
    });

    // Set up client tax rate relationship
    await tenantTable(context, 'client_tax_rates').insert({
      client_tax_rates_id: uuidv4(),
      client_id: client_id,
      tenant: context.tenantId,
      tax_rate_id: nyTaxRateId,
      is_default: true,
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now()
    });

    // Create a service with a simple price for clear calculations
    const service = await createTestService(context, {
      service_name: 'Basic Service',
      billing_method: 'fixed',
      default_rate: 10000, // $100.00
      unit_of_measure: 'unit',
      tax_rate_id: nyTaxRateId
    });

    await assignServiceTaxRate(context, service, 'US-NY');

    // Create billing cycle
    const billingCycle = await context.createEntity('client_billing_cycles', {
      client_id: client_id,
      billing_cycle: 'monthly',
      effective_date: '2025-02-01',
      period_start_date: '2025-02-01',
      period_end_date: '2025-03-01'
    }, 'billing_cycle_id');

    const cycleRecord = await tenantTable(context, 'client_billing_cycles')
      .where({ billing_cycle_id: billingCycle, tenant: context.tenantId })
      .first();

    const cycleStart = cycleRecord.period_start_date ?? cycleRecord.effective_date;
    const cycleEnd = cycleRecord.period_end_date ?? cycleRecord.effective_date;

    const charge: IBillingCharge = {
      tenant: context.tenantId,
      type: 'usage',
      serviceId: service,
      serviceName: 'Basic Service',
      quantity: 1,
      rate: 10000,
      total: 10000,
      tax_amount: 0,
      tax_rate: 0,
      tax_region: 'US-NY',
      is_taxable: true,
      usageId: uuidv4(),
      servicePeriodStart: cycleStart,
      servicePeriodEnd: cycleEnd,
      billingTiming: 'arrears'
    };

    const billingResult: IBillingResult = {
      tenant: context.tenantId,
      charges: [charge],
      discounts: [],
      adjustments: [],
      totalAmount: 10000,
      finalAmount: 10000
    };

    // persistInvoiceCharges marks each usage charge's source row invoiced and
    // throws when there is none behind a fabricated usageId.
    await seedBillingChargeSources(context, billingResult.charges as Array<Record<string, unknown>>, { clientId: client_id });

    const createdInvoice = await createInvoiceFromBillingResult(
      billingResult,
      client_id,
      cycleStart,
      cycleEnd,
      billingCycle,
      context.userId
    );

    const invoice = await tenantTable(context, 'invoices')
      .where({ invoice_id: createdInvoice.invoice_id, tenant: context.tenantId })
      .first();

    // Verify calculations:
    // - Service price: $100.00 (10000 cents)
    // - Tax: $0.00 (0 cents) because client is tax exempt
    // - Total: $100.00 (10000 cents)
    expect(Number(invoice!.subtotal)).toBe(10000); // $100.00
    expect(Number(invoice!.tax)).toBe(0);          // $0.00
    expect(Number(invoice!.total_amount)).toBe(10000); // $100.00

    // Additional verification
    expect(Number(invoice!.subtotal)).toBeGreaterThan(0); // Verify subtotal is positive
    expect(Number(invoice!.tax)).toBe(0);                 // Verify tax is exactly zero
    expect(Number(invoice!.total_amount)).toBe(Number(invoice!.subtotal)); // Verify total equals subtotal
  });

  it('should verify total calculation when subtotal and tax are both positive', async () => {
    // Create test client
    const client_id = await context.createEntity<IClient>('clients', {
      client_name: 'Basic Tax Test Client',
      billing_cycle: 'monthly',
      client_id: uuidv4(),
      region_code: 'US-NY',
      is_tax_exempt: false,
      created_at: Temporal.Now.plainDateISO().toString(),
      updated_at: Temporal.Now.plainDateISO().toString(),
      url: '',
      is_inactive: false
    }, 'client_id');

    // Invoice generation refuses a client with no billing recipient; fixtures
    // that insert the row directly have to seed one.
    await ensureClientBillingEmail(context, client_id);

    // Ensure tax region exists
    await tenantTable(context, 'tax_regions').insert({
      tenant: context.tenantId,
      region_code: 'US-NY',
      region_name: 'New York',
      is_active: true
    }).onConflict(['tenant', 'region_code']).ignore();

    const nyTaxRate = await tenantTable(context, 'tax_rates')
      .where({ tenant: context.tenantId, region_code: 'US-NY', is_active: true })
      .first('tax_rate_id');

    if (!nyTaxRate) {
      throw new Error('Expected NY tax rate to exist');
    }

    const nyTaxRateId = nyTaxRate.tax_rate_id as string;

    // Set up client tax settings
    // Tax settings are keyed per billing profile since S7 — reverse-charge
    // applicability is a property of the entity being billed (D9). The
    // fixture seeds the client's default profile's row, which is what the
    // pre-S7 schema held.
    await tenantTable(context, 'client_tax_settings').insert({
      client_id: client_id,
      tenant: context.tenantId,
      is_reverse_charge_applicable: false,
      billing_profile_id: await context.ensureDefaultBillingProfileId(client_id),
    });

    // Set up client tax rate relationship
    await tenantTable(context, 'client_tax_rates').insert({
      client_tax_rates_id: uuidv4(),
      client_id: client_id,
      tenant: context.tenantId,
      tax_rate_id: nyTaxRateId,
      is_default: true,
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now()
    });

    // Create a service with a simple price for clear calculations
    const service = await createTestService(context, {
      service_name: 'Basic Service',
      billing_method: 'fixed',
      default_rate: 10000, // $100.00
      unit_of_measure: 'unit',
      tax_rate_id: nyTaxRateId
    });

    const manualInvoice = await generateManualInvoice({
      clientId: client_id,
      items: [
        {
          service_id: service,
          description: 'Basic Service',
          quantity: 1,
          rate: 10000
        }
      ]
    });

    await finalizeInvoice(manualInvoice.invoice_id);

    const invoice = await tenantTable(context, 'invoices')
      .where({ invoice_id: manualInvoice.invoice_id, tenant: context.tenantId })
      .first();

    expect(invoice).not.toBeNull();
    expect(Number(invoice!.subtotal)).toBe(10000); // $100.00
    expect(Number(invoice!.tax)).toBe(1000);       // $10.00
    expect(Number(invoice!.total_amount)).toBe(11000); // $110.00
    expect(Number(invoice!.subtotal)).toBeGreaterThan(0);
    expect(Number(invoice!.tax)).toBeGreaterThan(0);
  });
  
  it('should correctly handle different tax regions during invoice recalculation', async () => {
    // Create test client
    const client_id = await context.createEntity<IClient>('clients', {
      client_name: 'Tax Recalculation Test Client',
      billing_cycle: 'monthly',
      client_id: uuidv4(),
      region_code: 'US-NY', // Default tax region
      is_tax_exempt: false,
      url: '',
      is_inactive: false,
      created_at: Temporal.Now.plainDateISO().toString(),
      updated_at: Temporal.Now.plainDateISO().toString()
    }, 'client_id');

    // Invoice generation refuses a client with no billing recipient; fixtures
    // that insert the row directly have to seed one.
    await ensureClientBillingEmail(context, client_id);

    // Ensure tax regions exist
    await tenantTable(context, 'tax_regions').insert([
      {
        tenant: context.tenantId,
        region_code: 'US-NY',
        region_name: 'New York',
        is_active: true
      },
      {
        tenant: context.tenantId,
        region_code: 'US-CA',
        region_name: 'California',
        is_active: true
      }
    ]).onConflict(['tenant', 'region_code']).ignore();

    // Create tax rates for different regions
    await tenantTable(context, 'tax_rates')
      .where({ tenant: context.tenantId, region_code: 'US-NY' })
      .update({ is_active: false });

    const nyTaxRateId = await context.createEntity('tax_rates', {
      region_code: 'US-NY',
      tax_percentage: 8.875,
      description: 'NY State + City Tax',
      start_date: '2025-01-01'
    }, 'tax_rate_id');

    await tenantTable(context, 'tax_rates')
      .where({ tenant: context.tenantId, region_code: 'US-CA' })
      .update({ is_active: false });

    const caTaxRateId = await context.createEntity('tax_rates', {
      region_code: 'US-CA',
      tax_percentage: 8.0,
      description: 'CA State Tax',
      start_date: '2025-01-01'
    }, 'tax_rate_id');

    // Set up client tax settings
    // Tax settings are keyed per billing profile since S7 — reverse-charge
    // applicability is a property of the entity being billed (D9). The
    // fixture seeds the client's default profile's row, which is what the
    // pre-S7 schema held.
    await tenantTable(context, 'client_tax_settings').insert({
      client_id: client_id,
      tenant: context.tenantId,
      is_reverse_charge_applicable: false,
      billing_profile_id: await context.ensureDefaultBillingProfileId(client_id),
    });

    // Set up client tax rate relationship
    await tenantTable(context, 'client_tax_rates').insert({
      client_tax_rates_id: uuidv4(),
      client_id: client_id,
      tenant: context.tenantId,
      tax_rate_id: nyTaxRateId,
      is_default: true,
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now()
    });

    // Create services with different tax regions
    const serviceNY = await createTestService(context, {
      service_name: 'NY Service',
      billing_method: 'fixed',
      default_rate: 1000,
      unit_of_measure: 'unit',
      tax_rate_id: nyTaxRateId
    });

    const serviceCA = await createTestService(context, {
      service_name: 'CA Service',
      billing_method: 'fixed',
      default_rate: 500,
      unit_of_measure: 'unit',
      tax_rate_id: caTaxRateId
    });

    // Create initial invoice with NY service
    const initialInvoice = await generateManualInvoice({
      clientId: client_id,
      items: [{
        service_id: serviceNY,
        quantity: 1,
        description: 'NY Service Item',
        rate: 1000
      }]
    });

    // Get invoice ID
    const invoiceId = initialInvoice.invoice_id;

    // Verify initial calculations
    expect(initialInvoice.subtotal).toBe(1000);
    expect(initialInvoice.tax).toBe(89); // 8.875% of 1000 = 88.75, rounded to 89

    // Set up for recalculation by ensuring dates are in a format that Temporal.PlainDate.from() can parse
    const today = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
    await tenantTable(context, 'invoices')
      .where({ invoice_id: invoiceId })
      .update({
        invoice_date: today,
        due_date: today
      });

    // Update invoice by adding a CA service item
    const billingEngine = new BillingEngine();
    
    // First update the invoice items
    await tenantTable(context, 'invoice_charges').where({ invoice_id: invoiceId }).delete();
    
    // Insert both the NY and CA items
    await tenantTable(context, 'invoice_charges').insert([
      {
        item_id: uuidv4(),
        invoice_id: invoiceId,
        service_id: serviceNY,
        description: 'NY Service Item',
        quantity: 1,
        unit_price: 1000,
        net_amount: 1000,
        tax_amount: 0, // Will be recalculated
        tax_rate: 0,   // Will be recalculated
        tax_region: 'US-NY',
        is_taxable: true,
        is_discount: false,
        total_price: 1000,
        tenant: context.tenantId,
        created_at: new Date().toISOString(),
        created_by: 'test'
      },
      {
        item_id: uuidv4(),
        invoice_id: invoiceId,
        service_id: serviceCA,
        description: 'CA Service Item',
        quantity: 1,
        unit_price: 500,
        net_amount: 500,
        tax_amount: 0, // Will be recalculated
        tax_rate: 0,   // Will be recalculated
        tax_region: 'US-CA',
        is_taxable: true,
        is_discount: false,
        total_price: 500,
        tenant: context.tenantId,
        created_at: new Date().toISOString(),
        created_by: 'test'
      }
    ]);
    
    // Trigger recalculation
    await billingEngine.recalculateInvoice(invoiceId);
    
    // Fetch updated invoice
    const updatedInvoice = await tenantTable(context, 'invoices')
      .where({ invoice_id: invoiceId })
      .first();
      
    // Fetch updated items
    const updatedItems = await tenantTable(context, 'invoice_charges')
      .where({ invoice_id: invoiceId })
      .orderBy('created_at', 'asc');

    // Verify both items are present
    expect(updatedItems).toHaveLength(2);

    // Verify NY service item
    const nyItem = updatedItems.find((item) => item.service_id === serviceNY)!;
    expect(nyItem).toBeDefined();
    expect(Number(nyItem.net_amount)).toBe(1000);
    expect(Number(nyItem.tax_amount)).toBeGreaterThan(0); // Should have NY tax

    // Verify CA service item
    const caItem = updatedItems.find((item) => item.service_id === serviceCA)!;
    expect(caItem).toBeDefined();
    expect(Number(caItem.net_amount)).toBe(500);
    expect(Number(caItem.tax_amount)).toBeGreaterThan(0); // Should have CA tax

    // Verify totals
    expect(updatedInvoice).toBeDefined();
    expect(Number(updatedInvoice!.subtotal)).toBe(1500); // $15.00
    expect(Number(updatedInvoice!.tax)).toBeGreaterThan(0); // Should have combined tax
  });

  it('distributes tax across services from different regions', async () => {
    // Ensure California tax rate exists (7.25%)
    await setupClientTaxConfiguration(context, {
      regionCode: 'US-CA',
      regionName: 'California',
      description: 'CA State Tax',
      taxPercentage: 7.25,
      startDate: '2025-01-01T00:00:00.000Z'
    });

    const nyService = await createTestService(context, {
      service_name: 'NY Service',
      default_rate: 10000,
      tax_region: 'US-NY'
    });

    const caService = await createTestService(context, {
      service_name: 'CA Service',
      default_rate: 20000,
      tax_region: 'US-CA'
    });

    await assignServiceTaxRate(context, caService, 'US-CA');

    const billingCycle = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: '2025-02-01',
      period_start_date: '2025-02-01',
      period_end_date: '2025-03-01',
      tenant: context.tenantId
    }, 'billing_cycle_id');

    const cycleRecord = await tenantTable(context, 'client_billing_cycles')
      .where({ billing_cycle_id: billingCycle, tenant: context.tenantId })
      .first();

    const cycleStart = cycleRecord.period_start_date ?? cycleRecord.effective_date;
    const cycleEnd = cycleRecord.period_end_date ?? cycleRecord.effective_date;

    const nyCharge: IBillingCharge = {
      tenant: context.tenantId,
      type: 'usage',
      serviceId: nyService,
      serviceName: 'NY Service',
      quantity: 1,
      rate: 10000,
      total: 10000,
      tax_amount: 0,
      tax_rate: 0,
      tax_region: 'US-NY',
      is_taxable: true,
      usageId: uuidv4(),
      servicePeriodStart: cycleStart,
      servicePeriodEnd: cycleEnd,
      billingTiming: 'arrears'
    };

    const caCharge: IBillingCharge = {
      tenant: context.tenantId,
      type: 'usage',
      serviceId: caService,
      serviceName: 'CA Service',
      quantity: 1,
      rate: 20000,
      total: 20000,
      tax_amount: 0,
      tax_rate: 0,
      tax_region: 'US-CA',
      is_taxable: true,
      usageId: uuidv4(),
      servicePeriodStart: cycleStart,
      servicePeriodEnd: cycleEnd,
      billingTiming: 'arrears'
    };

    const billingResult: IBillingResult = {
      tenant: context.tenantId,
      charges: [nyCharge, caCharge],
      discounts: [],
      adjustments: [],
      totalAmount: 30000,
      finalAmount: 30000
    };

    // persistInvoiceCharges marks each usage charge's source row invoiced and
    // throws when there is none behind a fabricated usageId.
    await seedBillingChargeSources(context, billingResult.charges as Array<Record<string, unknown>>, { clientId: context.clientId });

    const createdInvoice = await createInvoiceFromBillingResult(
      billingResult,
      context.clientId,
      cycleStart,
      cycleEnd,
      billingCycle,
      context.userId
    );

    const invoiceRow = await tenantTable(context, 'invoices')
      .where({ invoice_id: createdInvoice.invoice_id, tenant: context.tenantId })
      .first();

    expect(invoiceRow).not.toBeNull();

    const items = await tenantTable(context, 'invoice_charges')
      .where({ invoice_id: createdInvoice.invoice_id, tenant: context.tenantId })
      .orderBy('created_at', 'asc');

    expect(items).toHaveLength(2);

    const nyItem = items.find((item) => item.service_id === nyService)!;
    const caItem = items.find((item) => item.service_id === caService)!;

    expect(Number(nyItem.net_amount)).toBe(10000);
    expect(Number(caItem.net_amount)).toBe(20000);

    expect(Number(nyItem.tax_amount)).toBe(1000); // 10% of $100
    expect(Number(caItem.tax_amount)).toBe(1450); // 7.25% of $200

    expect(Number(invoiceRow!.subtotal)).toBe(30000);
    expect(Number(invoiceRow!.tax)).toBe(2450);
    expect(Number(invoiceRow!.total_amount)).toBe(32450);
  });

  it('should apply reverse charge (zero tax) even when regionCode is provided', async () => {
    // This test verifies that reverse charge takes precedence over region-based tax calculation.
    // Previously, reverse charge was only checked when NO regionCode was provided,
    // but billing always provides a regionCode, effectively breaking reverse charge.

    // Create client with a tax region
    const clientId = await context.createEntity<IClient>('clients', {
      client_name: 'Reverse Charge Test Client',
      billing_cycle: 'monthly',
      client_id: uuidv4(),
      region_code: 'US-NY', // Client has a tax region
      is_tax_exempt: false, // NOT tax exempt - reverse charge is different
      url: '',
      is_inactive: false,
      created_at: Temporal.Now.plainDateISO().toString(),
      updated_at: Temporal.Now.plainDateISO().toString()
    }, 'client_id');

    // Invoice generation refuses a client with no billing recipient; fixtures
    // that insert the row directly have to seed one.
    await ensureClientBillingEmail(context, clientId);

    // Ensure tax region exists with active tax rate
    await tenantTable(context, 'tax_regions').insert({
      tenant: context.tenantId,
      region_code: 'US-NY',
      region_name: 'New York',
      is_active: true
    }).onConflict(['tenant', 'region_code']).ignore();

    const nyTaxRate = await tenantTable(context, 'tax_rates')
      .where({ tenant: context.tenantId, region_code: 'US-NY', is_active: true })
      .first('tax_rate_id');

    if (!nyTaxRate) {
      throw new Error('Expected active NY tax rate to be present from default configuration');
    }

    const nyTaxRateId = nyTaxRate.tax_rate_id as string;

    // Set up client tax settings WITH REVERSE CHARGE ENABLED
    // Tax settings are keyed per billing profile since S7 — reverse-charge
    // applicability is a property of the entity being billed (D9). The
    // fixture seeds the client's default profile's row, which is what the
    // pre-S7 schema held.
    await tenantTable(context, 'client_tax_settings').insert({
      client_id: clientId,
      tenant: context.tenantId,
      is_reverse_charge_applicable: true, // This is the key setting
      billing_profile_id: await context.ensureDefaultBillingProfileId(clientId),
    });

    // Set up client tax rate relationship (would normally cause tax to be applied)
    await tenantTable(context, 'client_tax_rates').insert({
      client_tax_rates_id: uuidv4(),
      client_id: clientId,
      tenant: context.tenantId,
      tax_rate_id: nyTaxRateId,
      is_default: true,
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now()
    });

    // Create a taxable service
    const taxableService = await createTestService(context, {
      service_name: 'Reverse Charge Taxable Service',
      billing_method: 'fixed',
      default_rate: 10000, // $100.00
      unit_of_measure: 'unit',
      tax_region: 'US-NY',
      tax_rate_id: nyTaxRateId
    });

    // Generate a manual invoice - this WILL pass regionCode internally
    const manualInvoice = await generateManualInvoice({
      clientId: clientId,
      items: [
        {
          service_id: taxableService,
          description: 'Service for reverse charge client',
          quantity: 1,
          rate: 10000 // $100.00
        }
      ]
    });

    await finalizeInvoice(manualInvoice.invoice_id);

    const invoice = await tenantTable(context, 'invoices')
      .where({ invoice_id: manualInvoice.invoice_id, tenant: context.tenantId })
      .first();

    expect(invoice).not.toBeNull();

    // CRITICAL: Despite having a valid tax region and tax rate configured,
    // reverse charge should result in ZERO tax
    expect(Number(invoice!.subtotal)).toBe(10000); // $100.00
    expect(Number(invoice!.tax)).toBe(0);          // $0.00 - reverse charge!
    expect(Number(invoice!.total_amount)).toBe(10000); // $100.00

    // Verify the invoice charge also has zero tax
    const invoiceItems = await tenantTable(context, 'invoice_charges')
      .where({ invoice_id: manualInvoice.invoice_id, tenant: context.tenantId });

    expect(invoiceItems).toHaveLength(1);
    expect(Number(invoiceItems[0].net_amount)).toBe(10000);
    expect(Number(invoiceItems[0].tax_amount)).toBe(0); // Zero tax due to reverse charge
  });
});
