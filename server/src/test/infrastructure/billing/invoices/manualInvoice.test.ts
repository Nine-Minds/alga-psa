import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import '../../../../../test-utils/nextApiMock';
import { setupCommonMocks } from '../../../../../test-utils/testMocks';
import { tenantDb } from '@alga-psa/db';
import { generateManualInvoice, updateInvoiceManualItems } from '@alga-psa/billing/actions';
import { v4 as uuidv4 } from 'uuid';
import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../../test-utils/testContext';
import {
  ensureDefaultBillingSettings,
  createTestService as createTestServiceShared,
  clearServiceTypeCache
} from '../../../../../test-utils/billingTestHelpers';
import { expectNotFound } from '../../../../../test-utils/errorUtils';
import type { ITransaction } from '../../../../interfaces/billing.interfaces';

// generateManualInvoice returns { success, invoice } | { success: false, error }
// (ManualInvoiceResult); these tests predate that shape. Unwrap success and
// surface failures as throws so downstream assertions keep reading the invoice.

async function updateManualInvoiceOrThrow(invoiceId: string, request: any): Promise<any> {
  const removedItemIds = await tenantTable(context, 'invoice_charges')
    .where({ invoice_id: invoiceId }).pluck('item_id');
  const result = await updateInvoiceManualItems(invoiceId, {
    removedItemIds,
    updatedItems: [],
    newItems: request.items,
  });
  if ('invoice_id' in result) return result;
  throw new Error('Manual invoice adjustment failed');

}

async function generateManualInvoiceOrThrow(request: any): Promise<any> {
  const result: any = await generateManualInvoice(request);
  if (!result || result.success !== true) {
    throw new Error(result?.error ?? 'generateManualInvoice failed');
  }
  return result.invoice;
}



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

// Create test context helpers
const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext
} = TestContext.createHelpers();

let context: TestContext;
let clientTaxSettingsColumns: Record<string, unknown> | null = null;
let clientTaxRatesColumns: Record<string, unknown> | null = null;

function tenantTable<Row extends object = Record<string, unknown>>(
  context: TestContext,
  tableExpression: string
) {
  return tenantDb(context.db, context.tenantId).table<Row>(tableExpression);
}

function schemaTable<Row extends object = Record<string, unknown>>(
  context: TestContext,
  tableExpression: string,
  reason = 'columnInfo reads schema metadata, not tenant rows'
) {
  return tenantDb(context.db, '__test_schema__').unscoped<Row>(tableExpression, reason);
}

beforeAll(async () => {
  // Initialize test context and set up mocks
  context = await setupContext({
    runSeeds: false,
    cleanupTables: [
      'invoice_annotations',
      'invoice_charges',
      'transactions',
      'invoices',
      'contract_line_service_rate_tiers',
      'contract_line_service_usage_config',
      'contract_line_services',
      'usage_tracking',
      'service_catalog',
      'tax_rates',
      'tax_regions'
    ],
    resetBetweenTests: true
  });
  setupCommonMocks({
    tenantId: context.tenantId,
    userId: context.userId,
    permissionCheck: () => true
  });
  await ensureDefaultBillingSettings(context);
}, 60000);

beforeEach(async () => {
  context = await resetContext();

  // Clear the shared helper's service type cache to prevent stale IDs across resets
  clearServiceTypeCache();

  setupCommonMocks({
    tenantId: context.tenantId,
    userId: context.userId,
    permissionCheck: () => true
  });
  await ensureDefaultBillingSettings(context);
}, 30000);

afterAll(async () => {
  await cleanupContext();
});

afterEach(async () => {
  await rollbackContext();
});

/**
 * Helper to create a test service. Delegates to the shared schema-aware helper
 * (billingTestHelpers.createTestService); the previous local copy queried
 * service_types.billing_method, which newer schemas dropped.
 */
async function createTestService(overrides = {}) {
  const { tax_region, ...rest } = overrides as Record<string, unknown>;
  const serviceId = await createTestServiceShared(context, rest as any);
  if (tax_region) {
    await assignServiceTaxRate(serviceId, tax_region as string);
  }
  return serviceId;
}

async function assignServiceTaxRate(serviceId: string, region: string, options: { onlyUnset?: boolean } = {}) {
  const taxRate = await tenantTable(context, 'tax_rates')
    .where({ tenant: context.tenantId, region_code: region })
    .orderBy('start_date', 'desc')
    .first();

  if (!taxRate) {
    return;
  }

  const query = tenantTable(context, 'service_catalog')
    .where({ tenant: context.tenantId });

  if (serviceId !== '*') {
    query.andWhere({ service_id: serviceId });
  }

  if (options.onlyUnset) {
    query.whereNull('tax_rate_id');
  }

  await query.update({ tax_rate_id: taxRate.tax_rate_id });
}

/**
 * Helper to set up tax configuration
 */
async function setupTaxConfiguration() {
  const taxRateId = uuidv4();
  await tenantTable(context, 'tax_regions')
    .insert({
      tenant: context.tenantId,
      region_code: 'US-NY',
      region_name: 'New York',
      is_active: true
    })
    .onConflict(['tenant', 'region_code'])
    .ignore();

  await tenantTable(context, 'tax_rates').insert({
    tax_rate_id: taxRateId,
    tenant: context.tenantId,
    region_code: 'US-NY',
    tax_percentage: 8.875,
    description: 'NY State + City Tax',
    start_date: '2025-02-22T00:00:00.000Z'
  });

  await upsertClientTaxSettings(taxRateId);
  await upsertClientDefaultTaxRate(taxRateId);

  await assignServiceTaxRate('*', 'US-NY', { onlyUnset: false });

  return taxRateId;
}

async function upsertClientTaxSettings(taxRateId: string) {
  try {
    if (!clientTaxSettingsColumns) {
      clientTaxSettingsColumns = await schemaTable(context, 'client_tax_settings').columnInfo();
    }
  } catch (error) {
    clientTaxSettingsColumns = null;
  }

  if (!clientTaxSettingsColumns || Object.keys(clientTaxSettingsColumns).length === 0) {
    return;
  }

  const clientExists = await tenantTable(context, 'clients')
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .first();

  if (!clientExists) {
    return;
  }

  const baseData: Record<string, unknown> = {
    tenant: context.tenantId,
    client_id: context.clientId,
    is_reverse_charge_applicable: false
  };

  if ('tax_rate_id' in clientTaxSettingsColumns) {
    baseData.tax_rate_id = taxRateId;
  }

  // Since S7 the table is keyed per billing profile — reverse-charge
  // applicability is a property of the legal entity being billed, not of the
  // client (decision D9). The fixture seeds the client's default profile's row,
  // which is the one the pre-S7 schema held.
  const conflictColumns = ['tenant', 'client_id'];
  if ('billing_profile_id' in clientTaxSettingsColumns) {
    const defaultProfile = await tenantTable(context, 'client_billing_profiles')
      .where({ client_id: context.clientId, is_default: true })
      .first('billing_profile_id');
    if (!defaultProfile) {
      return;
    }
    baseData.billing_profile_id = defaultProfile.billing_profile_id;
    conflictColumns.push('billing_profile_id');
  }

  await tenantTable(context, 'client_tax_settings')
    .insert(baseData)
    .onConflict(conflictColumns)
    .merge(baseData);
}

async function upsertClientDefaultTaxRate(taxRateId: string) {
  try {
    if (!clientTaxRatesColumns) {
      clientTaxRatesColumns = await schemaTable(context, 'client_tax_rates').columnInfo();
    }
  } catch (error) {
    clientTaxRatesColumns = null;
  }

  if (!clientTaxRatesColumns || Object.keys(clientTaxRatesColumns).length === 0) {
    return;
  }

  const clientExists = await tenantTable(context, 'clients')
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .first();

  if (!clientExists) {
    return;
  }

  const rateData: Record<string, unknown> = {
    tenant: context.tenantId,
    client_id: context.clientId,
    tax_rate_id: taxRateId
  };

  if ('is_default' in clientTaxRatesColumns) {
    rateData.is_default = true;
  }

  if ('location_id' in clientTaxRatesColumns) {
    rateData.location_id = null;
  }

  if ('client_tax_rate_id' in clientTaxRatesColumns) {
    rateData.client_tax_rate_id = uuidv4();
  }

  await tenantTable(context, 'client_tax_rates')
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .delete();

  await tenantTable(context, 'client_tax_rates').insert(rateData);
}

describe('Manual Invoice Generation', () => {
  describe('Basic Invoice Creation', () => {
    it('creates a manual invoice with single line item', async () => {
      const serviceId = await createTestService();
      await setupTaxConfiguration();

      const result = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceId,
          quantity: 1,
          description: 'Test Service Item',
          rate: 1000
        }]
      });

      expect(result).toMatchObject({
        client_id: context.clientId,
        invoice_number: expect.stringMatching(/^INV-\d{6}$/),
        status: 'draft'
      });

      expect(result.subtotal).toBe(1000);
      expect(result.tax).toBe(89); // 8.88% of 1000 = 88.80, rounded up
      expect(result.total_amount).toBe(1089);
    });

    it('stamps due_date from the tenant default payment term when the client has none (alga-2026-0002607)', async () => {
      const serviceId = await createTestService();
      await setupTaxConfiguration();
      await tenantTable(context, 'default_billing_settings').update({ default_payment_terms: 'net_14' });
      await tenantTable(context, 'clients')
        .where({ client_id: context.clientId })
        .update({ payment_terms: '' });

      const result = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{ service_id: serviceId, quantity: 1, description: 'Tenant default terms', rate: 1000 }]
      });

      const row = await tenantTable(context, 'invoices').where({ invoice_id: result.invoice_id }).first();
      expect(row).toMatchObject({
        payment_term_id: 'net_14', payment_term_name: 'Net 14', payment_term_source: 'tenant',
        payment_term_rule: { kind: 'days', days: 14 }, due_date_overridden: false,
      });
      const day = (v: unknown) => new Date(v as string).toISOString().slice(0, 10);
      const expected = new Date(row.invoice_date);
      expected.setUTCDate(expected.getUTCDate() + 14);
      expect(day(row.due_date)).toBe(day(expected));
    });

    it('preserves a manual invoice number and rejects its retry without another invoice or ledger entry', async () => {
      const serviceId = await createTestService();
      await setupTaxConfiguration();
      const invoiceNumber = `MAN-${uuidv4()}`;
      const request = { clientId: context.clientId, invoiceNumber,
        items: [{ service_id: serviceId, quantity: 1, description: 'Manual identity regression', rate: 1000 }] };
      const result = await generateManualInvoiceOrThrow(request);
      expect(result.invoice_number).toBe(invoiceNumber);
      const beforeInvoices = await tenantTable(context, 'invoices').orderBy('invoice_id');
      const beforeCharges = await tenantTable(context, 'invoice_charges').orderBy('item_id');
      const beforeTransactions = await tenantTable(context, 'transactions').orderBy('transaction_id');
      expect(beforeInvoices).toHaveLength(1);
      expect(beforeCharges).toHaveLength(1);
      expect(beforeTransactions.length).toBeGreaterThan(0);
      expect(await generateManualInvoice(request)).toMatchObject({ success: false, code: 'INVOICE_NUMBER_CONFLICT' });
      expect(await tenantTable(context, 'invoices').orderBy('invoice_id')).toEqual(beforeInvoices);
      expect(await tenantTable(context, 'invoice_charges').orderBy('item_id')).toEqual(beforeCharges);
      expect(await tenantTable(context, 'transactions').orderBy('transaction_id')).toEqual(beforeTransactions);
    });

    it('creates a manual invoice with multiple line items', async () => {
      const service1Id = await createTestService();
      const service2Id = await createTestService({ service_name: 'Second Service' });
      await setupTaxConfiguration();

      const result = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [
          {
            service_id: service1Id,
            quantity: 2,
            description: 'First Service Item',
            rate: 1000
          },
          {
            service_id: service2Id,
            quantity: 1,
            description: 'Second Service Item',
            rate: 500
          }
        ]
      });

      expect(result.subtotal).toBe(2500); // (2 * 1000) + (1 * 500)
      expect(result.tax).toBe(222); // Proportional allocation with regional remainder handled on the last item
      expect(result.total_amount).toBe(2722);
    });

    it('calculates correct subtotal with mixed positive and negative line items', async () => {
      const serviceId = await createTestService();
      await setupTaxConfiguration();

      const result = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [
          {
            service_id: serviceId,
            quantity: 1,
            description: 'Service Charge',
            rate: 1000
          },
          {
            service_id: '',
            quantity: 1,
            description: 'Discount',
            is_discount: true,
            applies_to_service_id: serviceId,
            rate: -200
          },
          {
            service_id: serviceId,
            quantity: 2,
            description: 'Additional Service',
            rate: 500
          },
          {
            service_id: serviceId,
            quantity: 1,
            description: 'Refund',
            is_discount: false,
            rate: -300
          }
        ]
      });

      // Subtotal calculation:
      // Service Charge: 1 * 1000 = 1000
      // Discount: 1 * -200 = -200
      // Additional Service: 2 * 500 = 1000
      // Refund: 1 * -300 = -300
      // Total: 1000 - 200 + 1000 - 300 = 1500
      expect(result.subtotal).toBe(1500);
      
      // Discounts and manual credits both reduce the taxable base before tax.
      // Taxable base: 1000 + 1000 = 2000, less the 200 discount and the 300
      // refund = 1500; 8.875% of 1500 = 133.125, rounded up to 134. (The old
      // 178 was 8.875% of the undiscounted 2000.)
      expect(result.tax).toBe(134);
      expect(result.total_amount).toBe(1634);
    });
  });

  describe('Validation and Error Handling', () => {
    it('rejects invalid client IDs', async () => {
      const serviceId = await createTestService();
      const invalidClientId = uuidv4();
      
      await expectNotFound(
        () => generateManualInvoiceOrThrow({
          clientId: invalidClientId,
          items: [{
            service_id: serviceId,
            quantity: 1,
            description: 'Test Service',
            rate: 1000
          }]
        }),
        'Client'
      );
    });

    it('rejects invalid service IDs', async () => {
      const invalidServiceId = uuidv4();
      
      await expect(generateManualInvoiceOrThrow({
          clientId: context.clientId,
          items: [{
            service_id: invalidServiceId,
            quantity: 1,
            description: 'Test Service',
            rate: 1000
          }]
        })).rejects.toThrow(/selected service.*not available/i);
    });
  });

  describe('Tax Calculations', () => {
    it('applies correct tax rates based on region', async () => {
      const serviceId = await createTestService();
      const taxRateId = await setupTaxConfiguration();

      // Update tax rate to a different percentage
      await tenantTable(context, 'tax_rates')
        .where({ tax_rate_id: taxRateId })
        .update({ tax_percentage: 10 });

      const result = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceId,
          quantity: 1,
          description: 'Test Service',
          rate: 1000
        }]
      });

      expect(result.tax).toBe(100); // 10% of 1000
      expect(result.total_amount).toBe(1100);
    });

    it('handles tax exempt clients correctly', async () => {
      const serviceId = await createTestService();
      await setupTaxConfiguration();
  
      // Make client tax exempt
      await tenantTable(context, 'clients')
        .where({ client_id: context.clientId })
        .update({ is_tax_exempt: true });
  
      const result = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceId,
          quantity: 1,
          description: 'Test Service',
          rate: 1000
        }]
      });
  
      expect(result.tax).toBe(0);
      expect(result.total_amount).toBe(1000);
    });
  
    it('calculates tax accurately when line items have different tax rates', async () => {
      // Create two services: one for US-NY and one for US-CA
      const serviceNY = await createTestService(); // defaults to tax_region 'US-NY'
      const serviceCA = await createTestService({ service_name: 'Second Service', tax_region: 'US-CA' });
      
      // Set up tax configuration for both regions
      const taxRateNyId = uuidv4();
      await tenantTable(context, 'tax_regions')
        .insert([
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
        ])
        .onConflict(['tenant', 'region_code'])
        .ignore();

      await tenantTable(context, 'tax_rates').insert([{
         tax_rate_id: taxRateNyId,
         tenant: context.tenantId,
         region_code: 'US-NY',
         tax_percentage: 8.875,
         description: 'NY Tax',
         start_date: '2025-02-22T00:00:00.000Z'
      }, {
         tax_rate_id: uuidv4(),
         tenant: context.tenantId,
         region_code: 'US-CA',
         tax_percentage: 8.0,
         description: 'CA Tax',
         start_date: '2025-02-22T00:00:00.000Z'
      }]);

      await assignServiceTaxRate(serviceNY, 'US-NY');
      await assignServiceTaxRate(serviceCA, 'US-CA');
      
      // First remove any existing tax settings for this client
      await tenantTable(context, 'client_tax_rates')
        .where({ client_id: context.clientId, tenant: context.tenantId })
        .delete();

      await tenantTable(context, 'client_tax_settings')
        .where({ client_id: context.clientId, tenant: context.tenantId })
        .delete();

      await upsertClientTaxSettings(taxRateNyId);
      await upsertClientDefaultTaxRate(taxRateNyId);
      
      // Generate an invoice with one item from each service
      const result = await generateManualInvoiceOrThrow({
         clientId: context.clientId,
         items: [
           {
             service_id: serviceNY,
             quantity: 1,
             description: 'NY Service Item',
             rate: 1000
           },
           {
             service_id: serviceCA,
             quantity: 1,
             description: 'CA Service Item',
             rate: 500
           }
         ]
      });
      
      // Expected totals:
      // Subtotal: 1000 + 500 = 1500
      // Tax: For NY: ~1000 * 8.875% ≈ 88.75 rounded to 89, and for CA: 500 * 8% = 40, total = 129
      // Total: 1500 + 129 = 1629
      expect(result.subtotal).toBe(1500);
      expect(result.tax).toBe(129);
      expect(result.total_amount).toBe(1629);
    });
  });

  describe('Transaction Recording', () => {
    it('creates appropriate transaction records', async () => {
      const serviceId = await createTestService();
      await setupTaxConfiguration();

      const result = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceId,
          quantity: 1,
          description: 'Test Service',
          rate: 1000
        }]
      });

      const transactions = await context.db<ITransaction>('transactions')
        .where({ 
          invoice_id: result.invoice_id,
          tenant: context.tenantId
        });

      expect(transactions).toHaveLength(1);
      expect(transactions[0] as ITransaction).toMatchObject({
        client_id: context.clientId,
        type: 'invoice_generated',
        status: 'completed',
        amount: '1089' // Including tax (pg numeric -> string)
      });
    });
  });

  describe('Invoice Adjustments', () => {
    it('correctly updates an invoice when new manual items are added', async () => {
      // 1. Set up test services and tax configuration
      const serviceId = await createTestService();
      await setupTaxConfiguration();

      // 2. Create initial invoice with one item
      const initialInvoice = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceId,
          quantity: 1,
          description: 'Initial Service Item',
          rate: 1000
        }]
      });

      // 3. Verify initial state
      expect(initialInvoice.subtotal).toBe(1000);
      expect(initialInvoice.tax).toBe(89); // 8.875% of 1000, rounded
      expect(initialInvoice.total_amount).toBe(1089);
      expect(initialInvoice.invoice_charges).toHaveLength(1);

      // Extract the invoice ID for later use
      const invoiceId = initialInvoice.invoice_id;
      
      // 4. Ensure the invoice dates are stored in a format that Temporal.PlainDate.from() can parse
      const today = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
      await tenantTable(context, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({
          invoice_date: today,
          due_date: today
        });
      
      // 5. Update the invoice with new items
      const updatedInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Include the original item
          {
            service_id: serviceId,
            quantity: 1,
            description: 'Initial Service Item',
            rate: 1000
          },
          // Add a new service item
          {
            service_id: serviceId,
            quantity: 2,
            description: 'Additional Service',
            rate: 500
          }
        ]
      });

      // 5. Verify updated state
      // New subtotal: 1000 (original) + (2 * 500) = 2000
      expect(updatedInvoice.subtotal).toBe(2000);
      // New tax: 8.875% of 2000 = 177.5, rounded to 178
      expect(updatedInvoice.tax).toBe(178);
      expect(parseInt(updatedInvoice.total_amount.toString())).toBe(2178);
      expect(updatedInvoice.invoice_charges).toHaveLength(2);

      // 6. Verify transaction records are updated
      const transactions = await context.db<ITransaction>('transactions')
        .where({
          invoice_id: initialInvoice.invoice_id,
          tenant: context.tenantId
        })
        .orderBy('created_at', 'desc');

      expect(transactions).toHaveLength(2);
      
      // Find the invoice_adjustment transaction instead of assuming its array position
      const adjustmentTransaction = transactions.find((transaction: ITransaction) => transaction.type === 'invoice_adjustment');
      expect(adjustmentTransaction).toBeDefined();
      expect(adjustmentTransaction).toMatchObject({
        client_id: context.clientId,
        type: 'invoice_adjustment',
        status: 'completed',
        amount: String(Number(updatedInvoice.total_amount) - Number(initialInvoice.total_amount)) // Only the posted principal delta.
      });
    });

    it('correctly handles mixed items including discounts when adding new items', async () => {
      // 1. Set up test service
      const serviceId = await createTestService();
      await setupTaxConfiguration();

      // 2. Create initial invoice with one item
      const initialInvoice = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceId,
          quantity: 1,
          description: 'Initial Service Item',
          rate: 1000
        }]
      });

      // 3. Get invoice ID for the update operation
      const invoiceId = initialInvoice.invoice_id;

      // 4. Ensure the invoice dates are stored in a format that Temporal.PlainDate.from() can parse
      const today = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
      await tenantTable(context, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({
          invoice_date: today,
          due_date: today
        });

      // 5. Update the invoice with a mix of items including a discount
      const updatedInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Include the original item
          {
            service_id: serviceId,
            quantity: 1,
            description: 'Initial Service Item',
            rate: 1000
          },
          // Add a new service item
          {
            service_id: serviceId,
            quantity: 2,
            description: 'Additional Service',
            rate: 500
          },
          // Add a discount item
          {
            service_id: '',
            quantity: 1,
            description: 'Discount',
            is_discount: true,
            applies_to_service_id: serviceId,
            rate: -300
          }
        ]
      });

      // 4. Verify updated state
      // Subtotal calculation:
      // Initial item: 1 * 1000 = 1000
      // Additional service: 2 * 500 = 1000
      // Discount: 1 * -300 = -300
      // Total: 1000 + 1000 - 300 = 1700
      expect(updatedInvoice.subtotal).toBe(1700);
      
      // Tax is calculated on the discounted base: 2000 - 300 = 1700.
      // Tax: 8.875% of 1700 = 150.875, rounded to 151
      expect(updatedInvoice.tax).toBe(151);
      expect(updatedInvoice.total_amount).toBe(1851); // 1700 + 151
      expect(updatedInvoice.invoice_charges).toHaveLength(3);
    });

    it('correctly handles different tax regions when adding new items', async () => {
      // 1. Create services with different tax regions
      const serviceNY = await createTestService(); // defaults to tax_region 'US-NY'
      const serviceCA = await createTestService({
        service_name: 'California Service',
        tax_region: 'US-CA'
      });
      
      // 2. Set up multi-region tax configuration
      const taxRateNyId = uuidv4();
      await tenantTable(context, 'tax_regions')
        .insert([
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
        ])
        .onConflict(['tenant', 'region_code'])
        .ignore();

      await tenantTable(context, 'tax_rates').insert([{
        tax_rate_id: taxRateNyId,
        tenant: context.tenantId,
        region_code: 'US-NY',
        tax_percentage: 8.875,
        description: 'NY Tax',
        start_date: '2025-02-22T00:00:00.000Z'
      }, {
        tax_rate_id: uuidv4(),
        tenant: context.tenantId,
        region_code: 'US-CA',
        tax_percentage: 8.0,
        description: 'CA Tax',
        start_date: '2025-02-22T00:00:00.000Z'
      }]);

      await assignServiceTaxRate(serviceNY, 'US-NY');
      await assignServiceTaxRate(serviceCA, 'US-CA');
      
      // First remove any existing tax settings for this client
      await tenantTable(context, 'client_tax_rates')
        .where({ client_id: context.clientId, tenant: context.tenantId })
        .delete();

      await tenantTable(context, 'client_tax_settings')
        .where({ client_id: context.clientId, tenant: context.tenantId })
        .delete();

      await upsertClientTaxSettings(taxRateNyId);
      await upsertClientDefaultTaxRate(taxRateNyId);
      
      // 3. Create initial invoice with NY service
      const initialInvoice = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceNY,
          quantity: 1,
          description: 'NY Service Item',
          rate: 1000
        }]
      });
      
      // Get invoice ID for the update operation
      const invoiceId = initialInvoice.invoice_id;
      
      // 4. Ensure the invoice dates are stored in a format that Temporal.PlainDate.from() can parse
      const today = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
      await tenantTable(context, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({
          invoice_date: today,
          due_date: today
        });
      
      // 5. Update invoice by adding a CA service item
      const updatedInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Include the original NY item
          {
            service_id: serviceNY,
            quantity: 1,
            description: 'NY Service Item',
            rate: 1000
          },
          // Add a CA service item
          {
            service_id: serviceCA,
            quantity: 1,
            description: 'CA Service Item',
            rate: 500
          }
        ]
      });
      
      // 5. Verify updated calculations
      // Subtotal: 1000 + 500 = 1500
      expect(updatedInvoice.subtotal).toBe(1500);
      
      // Tax:
      // NY: 1000 * 8.875% = 88.75, rounded to 89
      // CA: 500 * 8% = 40
      // Total tax: 89 + 40 = 129
      expect(updatedInvoice.tax).toBe(129);
      expect(updatedInvoice.total_amount).toBe(1629); // 1500 + 129
      expect(updatedInvoice.invoice_charges).toHaveLength(2);
      
      // 6. Verify each item has the correct tax amount
      const nyItem = updatedInvoice.invoice_charges.find(item =>
        item.description === 'NY Service Item');
      const caItem = updatedInvoice.invoice_charges.find(item =>
        item.description === 'CA Service Item');
        
      expect(nyItem?.tax_amount).toBe(89);
      expect(caItem?.tax_amount).toBe(40);
    });
    
    it('correctly updates an invoice when existing items are modified', async () => {
      // 1. Set up test service and tax configuration
      const serviceId = await createTestService();
      await setupTaxConfiguration();

      // 2. Create initial invoice with one item
      const initialInvoice = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [{
          service_id: serviceId,
          quantity: 1,
          description: 'Initial Service Item',
          rate: 1000
        }]
      });

      // 3. Verify initial state
      expect(initialInvoice.subtotal).toBe(1000);
      expect(initialInvoice.tax).toBe(89); // 8.875% of 1000, rounded
      expect(initialInvoice.total_amount).toBe(1089);
      expect(initialInvoice.invoice_charges).toHaveLength(1);

      // Extract the invoice ID for later use
      const invoiceId = initialInvoice.invoice_id;
      
      // 4. Ensure the invoice dates are stored in a format that Temporal.PlainDate.from() can parse
      const today = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
      await tenantTable(context, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({
          invoice_date: today,
          due_date: today
        });
      
      // 5. Update the invoice by modifying the existing item (changing quantity and rate)
      const updatedInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Same item but with modified quantity and rate
          {
            service_id: serviceId,
            quantity: 2, // Changed from 1 to 2
            description: 'Initial Service Item (Modified)',
            rate: 1500 // Changed from 1000 to 1500
          }
        ]
      });

      // 6. Verify updated state
      // New subtotal: 2 * 1500 = 3000
      expect(updatedInvoice.subtotal).toBe(3000);
      // New tax: 8.875% of 3000 = 266.25, rounded up to 267
      expect(updatedInvoice.tax).toBe(267);
      expect(updatedInvoice.total_amount).toBe(3267);
      expect(updatedInvoice.invoice_charges).toHaveLength(1); // Still just one item
      
      // Verify the item was actually modified
      const modifiedItem = updatedInvoice.invoice_charges[0];
      expect(modifiedItem.quantity).toBeCloseTo(2);
      expect(modifiedItem.rate).toBe(1500);
      expect(modifiedItem.description).toBe('Initial Service Item (Modified)');

      // 7. Verify transaction records are updated
      const transactions = await context.db<ITransaction>('transactions')
        .where({
          invoice_id: initialInvoice.invoice_id,
          tenant: context.tenantId
        })
        .orderBy('created_at', 'desc');

      expect(transactions).toHaveLength(2);
      
      // Find the invoice_adjustment transaction
      const adjustmentTransaction = transactions.find((transaction: ITransaction) => transaction.type === 'invoice_adjustment');
      expect(adjustmentTransaction).toBeDefined();
      expect(adjustmentTransaction as ITransaction).toMatchObject({
        client_id: context.clientId,
        type: 'invoice_adjustment',
        status: 'completed',
        amount: String(Number(updatedInvoice.total_amount) - Number(initialInvoice.total_amount)) // Only the posted principal delta.
      });
    });
    
    it('validates manual item adjustments when items are removed', async () => {
      // 1. Set up test services and tax configuration
      const service1Id = await createTestService({ service_name: 'First Service' });
      const service2Id = await createTestService({ service_name: 'Second Service' });
      await setupTaxConfiguration();

      // 2. Create initial invoice with multiple items
      const initialInvoice = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [
          {
            service_id: service1Id,
            quantity: 1,
            description: 'First Service Item',
            rate: 1000
          },
          {
            service_id: service2Id,
            quantity: 2,
            description: 'Second Service Item',
            rate: 500
          }
        ]
      });

      // 3. Verify initial state
      expect(initialInvoice.subtotal).toBe(2000); // 1000 + (2 * 500)
      expect(initialInvoice.tax).toBe(178); // 8.875% of 2000 = 177.5, rounded up to 178
      expect(initialInvoice.total_amount).toBe(2178);
      expect(initialInvoice.invoice_charges).toHaveLength(2);

      // Extract the invoice ID for later use
      const invoiceId = initialInvoice.invoice_id;
      
      // 4. Ensure the invoice dates are stored in a format that Temporal.PlainDate.from() can parse
      const today = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
      await tenantTable(context, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({
          invoice_date: today,
          due_date: today
        });
      
      // 5. Update the invoice by removing one item (the second service)
      const updatedInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Only include the first item, effectively removing the second item
          {
            service_id: service1Id,
            quantity: 1,
            description: 'First Service Item',
            rate: 1000
          }
        ]
      });

      // 6. Verify updated state after item removal
      expect(updatedInvoice.subtotal).toBe(1000); // Only the first item remains
      expect(updatedInvoice.tax).toBe(89); // 8.875% of 1000 = 88.75, rounded up to 89
      expect(updatedInvoice.total_amount).toBe(1089);
      expect(updatedInvoice.invoice_charges).toHaveLength(1); // One item has been removed
      
      // Verify the correct item was kept
      expect(updatedInvoice.invoice_charges[0].description).toBe('First Service Item');
      expect(updatedInvoice.invoice_charges[0].rate).toBe(1000);

      // 7. Verify transaction records are updated
      const transactions = await context.db<ITransaction>('transactions')
        .where({
          invoice_id: initialInvoice.invoice_id,
          tenant: context.tenantId
        })
        .orderBy('created_at', 'desc');

      expect(transactions).toHaveLength(2);
      
      // Find the invoice_adjustment transaction
      const adjustmentTransaction = transactions.find((transaction: ITransaction) => transaction.type === 'invoice_adjustment');
      expect(adjustmentTransaction).toBeDefined();
      expect(adjustmentTransaction as ITransaction).toMatchObject({
        client_id: context.clientId,
        type: 'invoice_adjustment',
        status: 'completed',
        amount: String(Number(updatedInvoice.total_amount) - Number(initialInvoice.total_amount)) // Removal reverses only the posted delta.
      });      
    });

    it('tests manual item adjustments affecting tax calculation', async () => {
      // 1. Set up test services with different tax configurations
      const taxableServiceId = await createTestService({
        service_name: 'Taxable Service'
      });
      const nonTaxableServiceId = await createTestService({
        service_name: 'Non-Taxable Service'
      });
      
      // Service with different tax region
      const caServiceId = await createTestService({
        service_name: 'California Service',
        tax_region: 'US-CA'
      });
      
      // Set up tax configuration for NY and CA regions
      const taxRateNyId = uuidv4();
      await tenantTable(context, 'tax_regions')
        .insert([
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
        ])
        .onConflict(['tenant', 'region_code'])
        .ignore();

      await tenantTable(context, 'tax_rates').insert([{
        tax_rate_id: taxRateNyId,
        tenant: context.tenantId,
        region_code: 'US-NY',
        tax_percentage: 8.875, // NY tax rate
        description: 'NY Tax',
        start_date: '2025-02-22T00:00:00.000Z'
      }, {
        tax_rate_id: uuidv4(),
        tenant: context.tenantId,
        region_code: 'US-CA',
        tax_percentage: 7.25, // CA tax rate
        description: 'CA Tax',
        start_date: '2025-02-22T00:00:00.000Z'
      }]);

      await assignServiceTaxRate(taxableServiceId, 'US-NY');
      await assignServiceTaxRate(caServiceId, 'US-CA');
      await tenantTable(context, 'service_catalog')
        .where({ tenant: context.tenantId, service_id: nonTaxableServiceId })
        .update({ tax_rate_id: null });

      await tenantTable(context, 'client_tax_rates')
        .where({ client_id: context.clientId, tenant: context.tenantId })
        .delete();

      await tenantTable(context, 'client_tax_settings')
        .where({ client_id: context.clientId, tenant: context.tenantId })
        .delete();

      await upsertClientTaxSettings(taxRateNyId);
      await upsertClientDefaultTaxRate(taxRateNyId);

      // 2. Create initial invoice with a mix of taxable and non-taxable items
      const initialInvoice = await generateManualInvoiceOrThrow({
        clientId: context.clientId,
        items: [
          // Taxable NY service
          {
            service_id: taxableServiceId,
            quantity: 1,
            description: 'Taxable NY Item',
            rate: 1000
          },
          // Non-taxable service
          {
            service_id: nonTaxableServiceId,
            quantity: 1,
            description: 'Non-Taxable Item',
            rate: 500
          }
        ]
      });

      // 3. Verify initial state - tax should only be on the taxable item
      expect(initialInvoice.subtotal).toBe(1500); // 1000 + 500
      expect(initialInvoice.tax).toBe(89); // 8.875% of 1000 = 88.75, rounded up to 89
      expect(initialInvoice.total_amount).toBe(1589);
      expect(initialInvoice.invoice_charges).toHaveLength(2);
      
      // Verify individual item tax amounts
      const initialTaxableItem = initialInvoice.invoice_charges.find(i => i.description === 'Taxable NY Item');
      const initialNonTaxableItem = initialInvoice.invoice_charges.find(i => i.description === 'Non-Taxable Item');
      expect(initialTaxableItem?.tax_amount).toBe(89);
      expect(initialNonTaxableItem?.tax_amount).toBe(0);

      // Get invoice ID for the update operation
      const invoiceId = initialInvoice.invoice_id;
      
      // Format dates for Temporal compatibility
      const today = new Date().toISOString().split('T')[0];
      await tenantTable(context, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({
          invoice_date: today,
          due_date: today
        });
      
      // 4. First adjustment: Change tax region of the taxable item
      const regionChangeInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Change the tax region by using the CA service instead
          {
            service_id: caServiceId, // Using CA service instead of NY
            quantity: 1,
            description: 'Taxable CA Item (was NY)',
            rate: 1000
          },
          // Keep the non-taxable item the same
          {
            service_id: nonTaxableServiceId,
            quantity: 1,
            description: 'Non-Taxable Item',
            rate: 500
          }
        ]
      });
      
      // 5. Verify tax calculation after changing tax region
      expect(regionChangeInvoice.subtotal).toBe(1500); // Same as before
      expect(regionChangeInvoice.tax).toBe(73); // 7.25% of 1000 = 72.5, rounded up to 73
      expect(regionChangeInvoice.total_amount).toBe(1573);
      
      // Verify individual item tax amounts
      const regionChangeTaxableItem = regionChangeInvoice.invoice_charges.find(i =>
        i.description === 'Taxable CA Item (was NY)');
      expect(regionChangeTaxableItem?.tax_amount).toBe(73);
      
      // 6. Second adjustment: Convert non-taxable item to taxable, and vice versa
      const taxStatusChangeInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Change previously taxable item to use non-taxable service
          {
            service_id: nonTaxableServiceId,
            quantity: 1,
            description: 'Now Non-Taxable Item',
            rate: 1000
          },
          // Change previously non-taxable item to use taxable service
          {
            service_id: taxableServiceId,
            quantity: 1,
            description: 'Now Taxable Item',
            rate: 500
          }
        ]
      });
      
      // 7. Verify tax calculation after switching tax status
      expect(taxStatusChangeInvoice.subtotal).toBe(1500); // Same as before
      expect(taxStatusChangeInvoice.tax).toBe(45); // 8.875% of 500 = 44.375, rounded up to 45
      expect(taxStatusChangeInvoice.total_amount).toBe(1545);
      
      // Verify individual item tax amounts
      const nowNonTaxableItem = taxStatusChangeInvoice.invoice_charges.find(i =>
        i.description === 'Now Non-Taxable Item');
      const nowTaxableItem = taxStatusChangeInvoice.invoice_charges.find(i =>
        i.description === 'Now Taxable Item');
      expect(nowNonTaxableItem?.tax_amount).toBe(0);
      expect(nowTaxableItem?.tax_amount).toBe(45);
      
      // 8. Third adjustment: Add a discount that affects tax calculation
      const discountAdjustmentInvoice = await updateManualInvoiceOrThrow(invoiceId, {
        clientId: context.clientId,
        items: [
          // Keep the taxable item
          {
            service_id: taxableServiceId,
            quantity: 2, // Double the quantity
            description: 'Taxable Item',
            rate: 1000 // Double the rate
          },
          // Add a discount (which reduces the taxable base before tax)
          {
            service_id: '',
            quantity: 1,
            description: 'Discount',
            is_discount: true,
            applies_to_service_id: taxableServiceId,
            rate: -500
          }
        ]
      });
      
      // 9. Verify tax calculation with discount
      // Subtotal: (2 * 1000) + (-500) = 1500
      expect(discountAdjustmentInvoice.subtotal).toBe(1500);
      
      // Tax is calculated on the discounted base: 2000 - 500 = 1500, and
      // 8.875% of 1500 = 133.125, rounded up to 134.
      expect(discountAdjustmentInvoice.tax).toBe(134);
      expect(discountAdjustmentInvoice.total_amount).toBe(1634);
      
      // Verify discount doesn't have tax
      const discountItem = discountAdjustmentInvoice.invoice_charges.find(i =>
        i.description === 'Discount');
      expect(discountItem?.is_discount).toBe(true);
      expect(discountItem?.tax_amount).toBe(0);
      
      // 10. Verify transaction records are updated
      const transactions = await context.db<ITransaction>('transactions')
        .where({
          invoice_id: initialInvoice.invoice_id,
          tenant: context.tenantId
        })
        .orderBy('created_at', 'desc');

      // Should have one invoice_generated and three invoice_adjustment transactions
      expect(transactions).toHaveLength(4);
      
      // Find the adjustment transaction for the final discount update by the expected amount
      const discountAdjustment = transactions.find((transaction: ITransaction) =>
        transaction.type === 'invoice_adjustment' && Number(transaction.amount) === 89);
      expect(discountAdjustment).toBeDefined();
      expect((discountAdjustment as ITransaction).type).toBe('invoice_adjustment');
      expect(Number((discountAdjustment as ITransaction).amount)).toBe(89); // 1634 - 1545
      expect(transactions.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(1634);
    });    
  });
});
