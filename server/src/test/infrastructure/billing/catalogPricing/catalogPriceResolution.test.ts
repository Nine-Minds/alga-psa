import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createRequire } from 'node:module';
import '../../../../../test-utils/nextApiMock';
import { setupCommonMocks } from '../../../../../test-utils/testMocks';
import { v4 as uuidv4 } from 'uuid';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { BillingEngine, createFixedChargePreviewSession } from '@alga-psa/billing/lib/billing/billingEngine';
import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';

import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../../test-utils/testContext';
import { createTestDateISO } from '../../../../../test-utils/dateUtils';
import {
  createTestService,
  createFixedPlanAssignment,
  materializeRecurringServicePeriods,
  setLineProvenance,
  updateCatalogPrice,
  setupClientTaxConfiguration,
  assignServiceTaxRate,
  generateInvoiceForCycle,
  addServiceToFixedPlan,
} from '../../../../../test-utils/billingTestHelpers';
import {
  previewServicePriceChange,
  applyServicePriceChange,
} from '@alga-psa/billing/actions/servicePriceRolloutActions';
import { updateServicePricing } from '@alga-psa/billing/actions/serviceActions';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import { resetContractLineRateToStandard } from '@alga-psa/billing/actions/rateReviewActions';
import { createClient } from '../../../../../test-utils/testDataFactory';
import {
  loadFixedConfigBaseRates,
  loadPricingScheduleRates,
  resolveConfiguredFee,
  resolvePricingScheduleRate,
  type RawBucketPeriodRow,
} from '@alga-psa/reporting/actions/report-actions/deferred-revenue/loaders';

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;
process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});

// The shared catalog query checks permissions in @alga-psa/authorization; this suite is about prices.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: {
    capture: vi.fn(),
    identify: vi.fn(),
    trackPerformance: vi.fn(),
    getClient: () => null
  }
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  withTransaction: vi.fn(async (knex, callback) => callback(knex)),
  withAdminTransaction: vi.fn(async (callback, existingConnection) => callback(existingConnection as any))
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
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
  WorkflowEventModel: { create: vi.fn() },
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/workflow-streams')>()),
  getRedisStreamClient: () => ({ publishEvent: vi.fn() }),
  toStreamEvent: (event: unknown) => event,
}));

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext
} = TestContext.createHelpers();

describe('Catalog price resolution – fixed path', () => {
  let context: TestContext;

  async function configureDefaultTax() {
    await setupClientTaxConfiguration(context, {
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY State Tax',
      startDate: '2020-01-01T00:00:00.000Z',
      taxPercentage: 0
    });
    await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });
  }

  async function linkMemberToCatalog(contractLineId: string): Promise<void> {
    await context.db.raw(
      `UPDATE contract_line_service_fixed_config AS clsfc
       SET base_rate = NULL, base_rate_basis = NULL, rate_provenance = 'inherited'
       FROM contract_line_service_configuration AS clsc
       WHERE clsc.config_id = clsfc.config_id
         AND clsc.tenant = clsfc.tenant
         AND clsc.tenant = ?
         AND clsc.contract_line_id = ?`,
      [context.tenantId, contractLineId],
    );
  }

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
      cleanupTables: [
        'invoice_charges',
        'invoices',
        'client_billing_settings',
        'usage_tracking',
        'bucket_usage',
        'time_entries',
        'tickets',
        'client_billing_cycles',
        'client_contract_lines',
        'contract_line_services',
        'contract_line_service_configuration',
        'contract_line_service_fixed_config',
        'service_prices',
        'catalog_price_books',
        'contract_line_unit_pricing_revisions',
        'service_catalog',
        'contract_lines',
        'contracts',
        'client_contracts',
        'contract_pricing_schedules',
        'bucket_plans',
        'tax_rates',
        'tax_regions',
        'client_tax_settings',
        'client_tax_rates',
        'next_number'
      ],
      clientName: 'Catalog Price Billing Client',
      userType: 'internal'
    });

    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });

    await configureDefaultTax();
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });

    await context.db('next_number').insert({
      tenant: context.tenantId,
      entity_type: 'INVOICE',
      prefix: 'INV-',
      last_number: 0,
      initial_value: 1,
      padding_length: 6
    });

    await configureDefaultTax();
  }, 30000);

  afterEach(async () => {
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 30000);

  it('T20: fixed path bills the effective service_prices rate in the contract currency, not default_rate', async () => {
    // seedServicePrice:false keeps the legacy default_rate and the currency
    // price from being seeded from one value, so the divergence is real.
    const serviceId = await createTestService(context, {
      service_name: 'Multi currency endpoint',
      billing_method: 'fixed',
      default_rate: 10000,
      seedServicePrice: false
    });

    const { contractLineId, contractId } = await createFixedPlanAssignment(context, serviceId, {
      planName: 'Euro Catalog Plan',
      billingFrequency: 'monthly',
      baseRateCents: 10000,
      quantity: 1,
      startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      billingTiming: 'advance'
    });

    // Contract prices in EUR; the catalog has a EUR row at 12000 and the legacy
    // default_rate stays 10000.
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: contractId })
      .update({ currency_code: 'EUR' });
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ default_currency_code: 'EUR' });
    await context.db('service_prices').insert({
      tenant: context.tenantId,
      service_id: serviceId,
      currency_code: 'EUR',
      rate: 12000,
      effective_date: '1970-01-01'
    });

    await linkMemberToCatalog(contractLineId);
    await setLineProvenance(context, contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, contractLineId);

    const billingCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
    }, 'billing_cycle_id');

    const result = await generateInvoiceForCycle(billingCycleId);

    expect(result).not.toBeNull();
    expect(result!.subtotal).toBe(12000);

    const invoiceItems = await context.db('invoice_charges')
      .where('invoice_id', result!.invoice_id)
      .select('*');
    expect(invoiceItems).toHaveLength(1);
    expect(parseInt(invoiceItems[0].net_amount)).toBe(12000);
  });

  it('uses a legacy default rate only in the configured tenant currency', async () => {
    await context.db('default_billing_settings')
      .insert({ tenant: context.tenantId, default_currency_code: 'CAD' })
      .onConflict('tenant')
      .merge({ default_currency_code: 'CAD' });
    expect(await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .first('default_currency_code')).toMatchObject({ default_currency_code: 'CAD' });

    const serviceId = await createTestService(context, {
      service_name: 'CAD legacy default rate',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    expect(await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId })).toHaveLength(0);
    const eurClientId = await createClient(
      context.db,
      context.tenantId,
      'EUR legacy fallback client',
    );
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: eurClientId })
      .update({ default_currency_code: 'EUR' });
    await setupClientTaxConfiguration(context, {
      clientId: eurClientId,
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY State Tax',
      startDate: '2020-01-01T00:00:00.000Z',
      taxPercentage: 0,
    });
    const cadLine = await createFixedPlanAssignment(context, serviceId, {
      planName: 'CAD legacy line',
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
    });
    const eurLine = await createFixedPlanAssignment(context, serviceId, {
      planName: 'EUR legacy line',
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
      clientId: eurClientId,
    });

    for (const [line, currency] of [[cadLine, 'CAD'], [eurLine, 'EUR']] as const) {
      await context.db('contracts')
        .where({ tenant: context.tenantId, contract_id: line.contractId })
        .update({ currency_code: currency, is_active: true });
      const config = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: line.contractLineId, service_id: serviceId })
        .first('config_id');
      await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: config.config_id })
        .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
      await context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_line_id: line.contractLineId })
        .update({ custom_rate: null, rate_provenance: 'inherited' });
      await materializeRecurringServicePeriods(context, line.contractLineId);
    }
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ default_currency_code: 'CAD' });
    async function cycleFor(clientId: string, startDate: string, endDate: string) {
      return context.createEntity('client_billing_cycles', {
        client_id: clientId,
        billing_cycle: 'monthly',
        effective_date: startDate,
        period_start_date: startDate,
        period_end_date: endDate,
      }, 'billing_cycle_id');
    }

    const billingCycleId = await cycleFor(context.clientId, '2023-01-01', '2023-02-01');
    const cadInvoice = await generateInvoiceForCycle(billingCycleId);
    expect(cadInvoice).not.toBeNull();
    expect(cadInvoice).toMatchObject({ subtotal: 800, currencyCode: 'CAD' });

    const eurInvoice = await generateInvoiceForCycle(
      await cycleFor(eurClientId, '2023-01-01', '2023-02-01'),
    );
    expect(eurInvoice).toMatchObject({
      messageKey: 'msp/invoicing:manualInvoices.errors.FIXED_LINE_RATE_UNRESOLVED',
    });
  });

  it('shows an unresolved old amount and explicit proposed CAD amount when tenant currency is absent', async () => {
    await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .del();
    expect(await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .first('default_currency_code')).toBeFalsy();

    const serviceId = await createTestService(context, {
      service_name: 'Untagged CAD legacy default',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    const { contractLineId, contractId } = await createFixedPlanAssignment(context, serviceId, {
      planName: 'CAD without tenant currency setting',
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
    });
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: contractId })
      .update({ currency_code: 'CAD' });
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ default_currency_code: 'CAD' });
    const config = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: serviceId })
      .first('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: config.config_id })
      .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
    await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .update({ custom_rate: null, rate_provenance: 'inherited' });
    await materializeRecurringServicePeriods(context, contractLineId);

    const preview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId, currency: 'CAD', newRateCents: 1200 }],
      '2023-01-01',
    );
    const impact = [...preview.willChange, ...preview.unreviewed].find((row) => row.contractLineId === contractLineId);
    expect(impact).toMatchObject({ currency: 'CAD', currentRateCents: null, newRateCents: 1200 });
    expect(preview.excluded.some((row) => row.contractLineId === contractLineId)).toBe(false);

    const billingCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: '2023-01-01',
      period_start_date: '2023-01-01',
      period_end_date: '2023-02-01',
    }, 'billing_cycle_id');
    await context.db('default_billing_settings').where({ tenant: context.tenantId }).del();
    await context.db('client_billing_settings').insert({
      tenant: context.tenantId,
      client_id: context.clientId,
      zero_dollar_invoice_handling: 'normal',
      suppress_zero_dollar_invoices: false,
      enable_credit_expiration: false,
    });
    const book = await makeBook('Explicit CAD replaces unresolved legacy', '2023-01-01');
    await stampPriceBook(serviceId, 1200, '2023-01-01', book, 'CAD');
    const invoice = await generateInvoiceForCycle(billingCycleId);
    expect(invoice).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
  });

  it('previews and bills a custom CAD line when the tenant currency is not configured', async () => {
    await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .del();
    await context.db('client_billing_settings').insert({
      tenant: context.tenantId,
      client_id: context.clientId,
      zero_dollar_invoice_handling: 'normal',
      suppress_zero_dollar_invoices: false,
      enable_credit_expiration: false,
    });

    const serviceId = await createTestService(context, {
      service_name: 'Custom CAD line with no tenant currency',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    const { contractLineId, contractId } = await createFixedPlanAssignment(context, serviceId, {
      planName: 'Custom CAD line override',
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
    });
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: contractId })
      .update({ currency_code: 'CAD' });
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ default_currency_code: 'CAD' });
    const config = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: serviceId })
      .first('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: config.config_id })
      .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
    await setLineProvenance(context, contractLineId, 'custom', 3000);
    await materializeRecurringServicePeriods(context, contractLineId);

    const csvPreview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId, currency: 'CAD', newRateCents: 1200 }],
      '2023-01-01',
    );
    expect(csvPreview.custom).toContainEqual(expect.objectContaining({
      contractLineId,
      currency: 'CAD',
      currentRateCents: 3000,
      newRateCents: 3000,
      deltaCents: 0,
    }));
    expect(csvPreview.excluded.some((row) => row.contractLineId === contractLineId)).toBe(false);
    expect(csvPreview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);

    const rolloutPreview = await previewServicePriceChange(serviceId, 1200, '2023-01-01', 'CAD');
    if (!('custom' in rolloutPreview)) throw new Error(JSON.stringify(rolloutPreview));
    expect(rolloutPreview.custom).toContainEqual(expect.objectContaining({
      contractLineId,
      currency: 'CAD',
      currentRateCents: 3000,
      newRateCents: 3000,
      deltaCents: 0,
    }));
    expect(rolloutPreview.excluded.some((row) => row.contractLineId === contractLineId)).toBe(false);
    expect(rolloutPreview.totalMonthlyDeltaCents).toBe(0);

    const billingCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: '2023-01-01',
      period_start_date: '2023-01-01',
      period_end_date: '2023-02-01',
    }, 'billing_cycle_id');
    const invoice = await generateInvoiceForCycle(billingCycleId);
    expect(invoice).toMatchObject({ subtotal: 3000, currencyCode: 'CAD' });
  });

  it('resolves the proposed CAD price independently when the legacy old rate is untagged', async () => {
    await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .del();
    await context.db('client_billing_settings').insert({
      tenant: context.tenantId,
      client_id: context.clientId,
      zero_dollar_invoice_handling: 'normal',
      suppress_zero_dollar_invoices: false,
      enable_credit_expiration: false,
    });

    const serviceId = await createTestService(context, {
      service_name: 'Untagged legacy CAD dependency',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    const { contractLineId, contractId } = await createFixedPlanAssignment(context, serviceId, {
      planName: 'Inherited CAD legacy line',
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
    });
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: contractId })
      .update({ currency_code: 'CAD' });
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ default_currency_code: 'CAD' });
    const config = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: serviceId })
      .first('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: config.config_id })
      .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
    await setLineProvenance(context, contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, contractLineId);

    const preview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId, currency: 'CAD', newRateCents: 1200 }],
      '2023-01-01',
    );
    const impact = [...preview.willChange, ...preview.unreviewed].find((row) => row.contractLineId === contractLineId);
    expect(impact).toMatchObject({ currentRateCents: null, newRateCents: 1200 });
    expect(preview.excluded.some((row) => row.contractLineId === contractLineId)).toBe(false);

    const billingCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: '2023-01-01',
      period_start_date: '2023-01-01',
      period_end_date: '2023-02-01',
    }, 'billing_cycle_id');
    const book = await makeBook('First explicit CAD rate', '2023-01-01');
    await stampPriceBook(serviceId, 1200, '2023-01-01', book, 'CAD');
    const invoice = await generateInvoiceForCycle(billingCycleId);
    expect(invoice).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
  });

  async function seedCadOverrideMemberLine(
    mixed: boolean,
    memberKind: 'unit-service' | 'product',
    options: { includeCadCatalogPrice?: boolean; currency?: string } = {},
  ) {
    const currency = options.currency ?? 'CAD';
    await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .del();
    await context.db('client_billing_settings').insert({
      tenant: context.tenantId,
      client_id: context.clientId,
      zero_dollar_invoice_handling: 'normal',
      suppress_zero_dollar_invoices: false,
      enable_credit_expiration: false,
    });

    const memberServiceId = await createTestService(context, {
      service_name: mixed
        ? (memberKind === 'product' ? `Mixed ${currency} product` : `Mixed ${currency} seat`)
        : (memberKind === 'product' ? `Product-only ${currency} line item` : `Unit-only ${currency} seat`),
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    if (memberKind === 'product') {
      await context.db('service_catalog')
        .where({ tenant: context.tenantId, service_id: memberServiceId })
        .update({ item_kind: 'product' });
    }
    if (options.includeCadCatalogPrice !== false) {
      await updateCatalogPrice(context, memberServiceId, {
        rateCents: 800,
        currency,
        effectiveDate: '1970-01-01',
      });
    }

    const lineServiceId = mixed
      ? await createTestService(context, {
          service_name: `Mixed ${currency} bundle member`,
          billing_method: 'fixed',
          default_rate: 800,
          seedServicePrice: false,
        })
      : memberServiceId;
    const { contractLineId, contractId } = await createFixedPlanAssignment(context, lineServiceId, {
      planName: mixed ? `${currency} bundle and unit override` : `${currency} unit-only override`,
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
    });
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: contractId })
      .update({ currency_code: currency });
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ default_currency_code: currency });

    if (mixed) {
      const bundleConfig = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: lineServiceId })
        .first('config_id');
      await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: bundleConfig.config_id })
        .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
      const memberConfigId = await addServiceToFixedPlan(context, contractLineId, memberServiceId, {
        quantity: 1,
        detailBaseRateCents: 0,
      });
      await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: memberConfigId })
        .update({
          base_rate: null,
          base_rate_basis: null,
          pricing_basis: memberKind === 'product' ? 'bundle' : 'unit',
          rate_provenance: 'inherited',
        });
    } else {
      const unitConfig = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
        .first('config_id');
      await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: unitConfig.config_id })
        .update({
          base_rate: null,
          base_rate_basis: null,
          pricing_basis: memberKind === 'product' ? 'bundle' : 'unit',
          rate_provenance: 'inherited',
        });
    }

    await setLineProvenance(context, contractLineId, 'custom', 3000);
    await materializeRecurringServicePeriods(context, contractLineId);
    return { contractLineId, memberServiceId };
  }

  async function recordHistoricalPriceBookCreatedService(serviceId: string): Promise<{ priceBookId: string; migrationJobId: string }> {
    const tenant = context.tenantId;
    await context.db('service_catalog').where({ tenant, service_id: serviceId }).update({ default_rate: 0 });
    const priceBookId = await makeBook(`Historical blank-price import ${uuidv4()}`, '2022-12-01');
    await context.db('catalog_price_books').where({ tenant, price_book_id: priceBookId }).update({ status: 'draft' });
    const migrationJobId = uuidv4();
    const migration_staged_record_id = uuidv4();
    await context.db('migration_jobs').insert({
      tenant, price_book_id: priceBookId, migration_job_id: migrationJobId, owner_user_id: context.userId,
      source_file_name: 'historical.csv', package_sha256: 'a'.repeat(64), state: 'completed', created_at: '2022-12-01',
    });
    await context.db('migration_staged_records').insert({
      tenant, migration_job_id: migrationJobId, migration_staged_record_id, entity_type: 'services',
      package_record_id: 'p1', source_record_id: 'row-1', namespace: 'legacy-import', payload: '{}',
    });
    await context.db('migration_record_outcomes').insert({
      tenant, migration_job_id: migrationJobId, migration_staged_record_id, action: 'created', attempt: 1,
      target_entity_type: 'service', target_entity_id: serviceId, created_at: '2022-12-01',
    });
    return { priceBookId, migrationJobId };
  }

  it.each([null, 0, 1700])('pricebook-created historical service uses only a published CAD rate (%s)', async (rate) => {
    const { memberServiceId, contractLineId } = await seedCadOverrideMemberLine(false, 'unit-service', { includeCadCatalogPrice: false });
    const tenant = context.tenantId;
    await setLineProvenance(context, contractLineId, 'inherited');
    await context.db('default_billing_settings').insert({ tenant, default_currency_code: 'CAD' });
    await recordHistoricalPriceBookCreatedService(memberServiceId);
    expect(await context.db('service_prices').where({ tenant, service_id: memberServiceId })).toHaveLength(0);

    const { priceBookCreatedCatalogItemIds } = await import('@alga-psa/billing/lib/catalog/publishedPriceBookRows');
    expect(await priceBookCreatedCatalogItemIds(context.db, tenant, [memberServiceId])).toContain(memberServiceId);

    const cfg = await context.db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: contractLineId, service_id: memberServiceId }).first('config_id');
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant, contract_line_id: contractLineId, service_id: memberServiceId, config_id: cfg.config_id,
      revision_id: uuidv4(), quantity: 2, effective_period_start: '2023-01-01',
      unit_rate_cents: null, price_policy: 'catalog',
    });
    if (rate !== null) {
      await updateCatalogPrice(context, memberServiceId, { currency: 'CAD', rateCents: rate, effectiveDate: '2023-01-01' });
    }

    if (rate === null) {
      await expect(invoiceCycle('2023-01-01', '2023-02-01')).rejects.toThrow(/no.*CAD.*unit price|unresolved|missing pricing/i);
    } else {
      const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
      expect(invoice).toMatchObject({ subtotal: 2 * rate, currencyCode: 'CAD' });
    }
  });

  it.each(['catalog editor', 'price book publication'] as const)(
    'does not backdate a historical provisional zero when the first CAD rate is written by %s',
    async (writer) => {
      const { memberServiceId, contractLineId } = await seedCadOverrideMemberLine(false, 'unit-service', { includeCadCatalogPrice: false });
      const tenant = context.tenantId;
      await setLineProvenance(context, contractLineId, 'inherited');
      await context.db('default_billing_settings').insert({ tenant, default_currency_code: 'CAD' });
      await recordHistoricalPriceBookCreatedService(memberServiceId);
      const config = await context.db('contract_line_service_configuration')
        .where({ tenant, contract_line_id: contractLineId, service_id: memberServiceId }).first('config_id');
      await context.db('contract_line_unit_pricing_revisions').insert({
        tenant, contract_line_id: contractLineId, service_id: memberServiceId, config_id: config.config_id,
        revision_id: uuidv4(), quantity: 2, effective_period_start: '2023-01-01',
        unit_rate_cents: null, price_policy: 'catalog',
      });

      if (writer === 'catalog editor') {
        const { writeServiceCatalogPricing } = await import('@alga-psa/billing/lib/catalog/serviceCatalogPricing');
        await context.db.transaction((trx) => writeServiceCatalogPricing(trx, tenant, memberServiceId, {
          today: '2023-02-01', current: [{ currency_code: 'CAD', rate: 1700 }],
        }));
      } else {
        const { publishStagedPriceBookRates } = await import('@alga-psa/billing/lib/catalog/priceBooks');
        const priceBookId = await makeBook('First priced import', '2023-02-01');
        const migrationJobId = uuidv4();
        await context.db('migration_jobs').insert({
          tenant, price_book_id: priceBookId, migration_job_id: migrationJobId, owner_user_id: context.userId,
          source_file_name: 'priced.csv', package_sha256: 'b'.repeat(64), state: 'applying',
        });
        await context.db('catalog_price_book_staged_prices').insert({
          tenant, migration_job_id: migrationJobId, price_book_id: priceBookId, service_id: memberServiceId,
          price_id: uuidv4(), currency_code: 'CAD', rate: 1700, primary_currency_code: 'CAD',
          effective_date: '2023-02-01', created_by: context.userId,
        });
        await context.db.transaction((trx) => publishStagedPriceBookRates(trx, tenant, migrationJobId, priceBookId, '2023-02-01'));
      }

      const prices = await context.db('service_prices').where({ tenant, service_id: memberServiceId }).orderBy('effective_date');
      expect(prices.map((price: any) => ({ date: calendarDateFromSqlDate(price.effective_date), rate: Number(price.rate) })))
        .toEqual([{ date: '2023-02-01', rate: 1700 }]);
      await expect(invoiceCycle('2023-01-01', '2023-02-01'))
        .rejects.toThrow(/no.*CAD.*unit price|unresolved|missing pricing/i);
      const february = await invoiceCycle('2023-02-01', '2023-03-01');
      expect(february).toMatchObject({ subtotal: 3400, currencyCode: 'CAD' });
    },
  );

  it('refuses a fixed catalog-following service with historical provisional zero when no unit revision exists', async () => {
    const { memberServiceId, contractLineId } = await seedCadOverrideMemberLine(false, 'unit-service', { includeCadCatalogPrice: false });
    const tenant = context.tenantId;
    await setLineProvenance(context, contractLineId, 'inherited');
    await context.db('default_billing_settings').insert({ tenant, default_currency_code: 'CAD' });
    await recordHistoricalPriceBookCreatedService(memberServiceId);
    await expect(invoiceCycle('2023-01-01', '2023-02-01'))
      .rejects.toThrow(/no.*CAD.*unit price|unresolved|missing pricing/i);
  });

  it('prices only the selected fixed obligation when another active line has an unpriced imported service', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'unit-service', { includeCadCatalogPrice: false });
    const tenant = context.tenantId;
    await setLineProvenance(context, contractLineId, 'inherited');
    await context.db('default_billing_settings').insert({ tenant, default_currency_code: 'CAD' });
    await recordHistoricalPriceBookCreatedService(memberServiceId);

    const selectedServiceId = await createTestService(context, {
      service_name: 'Selected CAD 17 service',
      billing_method: 'fixed',
      default_rate: 1700,
      seedServicePrice: false,
    });
    await updateCatalogPrice(context, selectedServiceId, {
      currency: 'CAD', rateCents: 1700, effectiveDate: '2023-01-01',
    });
    const selected = await createFixedPlanAssignment(context, selectedServiceId, {
      planName: 'Selected priced fixed line',
      baseRateCents: 1700,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
    });
    await context.db('contracts')
      .where({ tenant, contract_id: selected.contractId })
      .update({ currency_code: 'CAD' });
    await materializeRecurringServicePeriods(context, selected.contractLineId);

    const engine = new BillingEngine();
    const selection = {
      servicePeriodRecordId: null,
      duePosition: 'advance',
      servicePeriodStart: '2023-01-01',
      servicePeriodEnd: '2023-01-31',
      servicePeriodStartExclusive: '2023-01-01',
      servicePeriodEndExclusive: '2023-02-01',
      coverageRatio: 1,
    };
    const calculateSelectedInvoice = () => engine.calculateBillingForExecutionWindow(
      context.clientId,
      '2023-01-01',
      '2023-02-01',
      {
        recurringTimingSelectionSource: 'persisted',
        recurringTimingSelections: { [selected.contractLineId]: { line: selection } },
      } as any,
    );

    const before = await calculateSelectedInvoice();
    await updateCatalogPrice(context, memberServiceId, {
      currency: 'CAD', rateCents: 9999, effectiveDate: '2023-01-01',
    });
    const after = await calculateSelectedInvoice();
    expect(before).toMatchObject({ totalAmount: 1700 });
    expect(after).toMatchObject({ totalAmount: 1700 });
  });

  it('excludes an imported unpriced unit sibling from catalog impact when billing rejects the line', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'unit-service');
    const tenant = context.tenantId;
    await context.db('default_billing_settings').insert({ tenant, default_currency_code: 'CAD' });
    const siblingServiceId = await createTestService(context, {
      service_name: 'Unpriced imported CAD seat',
      billing_method: 'fixed',
      default_rate: 0,
      seedServicePrice: false,
    });
    await addServiceToFixedPlan(context, contractLineId, siblingServiceId, { quantity: 1 });
    const configIds = await context.db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: contractLineId })
      .pluck('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant })
      .whereIn('config_id', configIds)
      .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'unit', rate_provenance: 'inherited' });
    await recordHistoricalPriceBookCreatedService(siblingServiceId);
    await setLineProvenance(context, contractLineId, 'inherited');

    const preview = await previewCatalogPriceChanges(context.db, tenant,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    await updateCatalogPrice(context, memberServiceId, {
      currency: 'CAD', rateCents: 1200, effectiveDate: '2023-01-01',
    });
    await expect(invoiceCycle('2023-01-01', '2023-02-01'))
      .rejects.toThrow(/no CAD unit price/);
    expect(preview.excluded.some((row) => row.contractLineId === contractLineId)).toBe(true);
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
  });

  it('previews and bills a unit-only CAD line at the catalog unit price despite a line override', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'unit-service');
    const preview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }],
      '2023-01-01',
    );
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD',
      currentRateCents: 800,
      newRateCents: 1200,
      deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
  });

  it('previews and bills only the bundle portion at the line override on a mixed CAD line', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    const preview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }],
      '2023-01-01',
    );
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD',
      currentRateCents: 3800,
      newRateCents: 4200,
      deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 4200, currencyCode: 'CAD' });
  });

  it('previews and bills a product-only CAD line at its catalog price despite a line override', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'product');
    const preview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }],
      '2023-01-01',
    );
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD',
      currentRateCents: 800,
      newRateCents: 1200,
      deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
  });

  it('previews and bills only the bundle amount plus the independent product on a mixed CAD line', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'product');
    const preview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }],
      '2023-01-01',
    );
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD',
      currentRateCents: 3800,
      newRateCents: 4200,
      deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 4200, currencyCode: 'CAD' });
  });

  it.each(['unit', 'bundle'] as const)(
    'keeps an unresolved fixed-service sibling out of the preview total when both members are %s-priced',
    async (pricingBasis) => {
      const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'unit-service');
      const siblingServiceId = await createTestService(context, {
        service_name: `Unpriced ${pricingBasis} CAD service sibling`,
        billing_method: 'fixed',
        default_rate: 800,
        seedServicePrice: false,
      });
      await addServiceToFixedPlan(context, contractLineId, siblingServiceId, { quantity: 1 });

      const configIds = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId })
        .pluck('config_id');
      await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId })
        .whereIn('config_id', configIds)
        .update({
          base_rate: null,
          base_rate_basis: null,
          pricing_basis: pricingBasis,
          rate_provenance: 'inherited',
        });
      await setLineProvenance(context, contractLineId, 'inherited');

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
        [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
      await updateCatalogPrice(context, memberServiceId, {
        rateCents: 1200,
        currency: 'CAD',
        effectiveDate: '2023-01-01',
      });
      const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
      expect(invoice).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });

      const row = preview.willChange.find((candidate) => candidate.contractLineId === contractLineId);
      expect(row).toMatchObject({
        currency: 'CAD',
        currentRateCents: 800,
        newRateCents: 1200,
        deltaCents: 400,
      });
      expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
    },
  );

  it.each(['unit-service', 'product'] as const)(
    'excludes a mixed line when its inherited bundle has no fee and its separate %s member changes',
    async (memberKind) => {
      const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, memberKind);
      await setLineProvenance(context, contractLineId, 'inherited');

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
        [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: '2023-01-01',
        period_start_date: '2023-01-01',
        period_end_date: '2023-02-01',
      }, 'billing_cycle_id');
      const invoiceBeforeChange = await generateInvoiceForCycle(billingCycleId);

      await updateCatalogPrice(context, memberServiceId, {
        rateCents: 1200,
        currency: 'CAD',
        effectiveDate: '2023-01-01',
      });
      const invoiceAfterChange = await generateInvoiceForCycle(billingCycleId);

      expect(invoiceBeforeChange).toMatchObject({
        messageKey: 'msp/invoicing:manualInvoices.errors.FIXED_LINE_RATE_UNRESOLVED',
      });
      expect(invoiceAfterChange).toMatchObject({
        messageKey: 'msp/invoicing:manualInvoices.errors.FIXED_LINE_RATE_UNRESOLVED',
      });
      expect(preview.excluded.find((row) => row.contractLineId === contractLineId)).toMatchObject({
        currentRateCents: null,
        newRateCents: null,
        deltaCents: null,
      });
      expect(preview.excluded.find((row) => row.contractLineId === contractLineId)?.reason)
        .toMatch(/pricing is unresolved|unresolved.*pricing/i);
      expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
    },
  );

  it.each(['schedule', 'zero'] as const)(
    'keeps an unpriceable inherited bundle unresolved with a separate unit change and %s fee source',
    async (feeSource) => {
      const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
      await setLineProvenance(context, contractLineId, 'inherited');
      const bundleMember = await context.db('contract_line_services')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId })
        .whereNot('service_id', memberServiceId)
        .first('service_id');

      if (feeSource === 'schedule') {
        const line = await context.db('contract_lines')
          .where({ tenant: context.tenantId, contract_line_id: contractLineId })
          .first('contract_id');
        await context.db('contract_pricing_schedules').insert({
          schedule_id: uuidv4(),
          contract_id: line.contract_id,
          tenant: context.tenantId,
          effective_date: '2023-01-01',
          end_date: null,
          custom_rate: 3000,
        });
      } else {
        await updateCatalogPrice(context, bundleMember.service_id, {
          rateCents: 0,
          currency: 'CAD',
          effectiveDate: '1970-01-01',
        });
      }

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
        [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: '2023-01-01',
        period_start_date: '2023-01-01',
        period_end_date: '2023-02-01',
      }, 'billing_cycle_id');
      const invoiceBeforeChange = await generateInvoiceForCycle(billingCycleId);

      await updateCatalogPrice(context, memberServiceId, {
        rateCents: 1200,
        currency: 'CAD',
        effectiveDate: '2023-01-01',
      });
      const invoiceAfterChange = await generateInvoiceForCycle(billingCycleId);

      expect(invoiceBeforeChange).toMatchObject({
        messageKey: 'msp/invoicing:manualInvoices.errors.FIXED_LINE_RATE_UNRESOLVED',
      });
      expect(invoiceAfterChange).toMatchObject({
        messageKey: 'msp/invoicing:manualInvoices.errors.FIXED_LINE_RATE_UNRESOLVED',
      });
      const excluded = preview.excluded.find((row) => row.contractLineId === contractLineId);
      expect(excluded).toMatchObject({
        currentRateCents: null,
        newRateCents: null,
        deltaCents: null,
      });
      expect(excluded?.reason).toMatch(/pricing is unresolved|unresolved.*pricing|fixed bundle fee is unresolved/i);
      expect(preview.willChange.some((row) => row.contractLineId === contractLineId)).toBe(false);
      expect(preview.custom.some((row) => row.contractLineId === contractLineId)).toBe(false);
      expect(preview.unreviewed.some((row) => row.contractLineId === contractLineId)).toBe(false);
      expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
    },
  );

  it('keeps the invoice-backed 500-cent inherited bundle control billable in preview', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500,
      currency: 'CAD',
      effectiveDate: '1970-01-01',
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    const row = preview.willChange.find((candidate) => candidate.contractLineId === contractLineId);
    expect(row).toMatchObject({ currentRateCents: 1300, newRateCents: 1700, deltaCents: 400 });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');
    expect(invoiceBeforeChange).toMatchObject({ subtotal: 1300, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 1700, currencyCode: 'CAD' });
  });

  it('tracks a bundle catalog change despite an equal configured member rate', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500,
      currency: 'CAD',
      effectiveDate: '1970-01-01',
    });
    await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: bundleMember.service_id })
      .update({ custom_rate: 500 });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: bundleMember.service_id, currency: 'CAD', newRateCents: 900 }], '2023-02-01');
    const beforeRow = preview.willChange.find((row) => row.contractLineId === contractLineId);
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 900,
      currency: 'CAD',
      effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 1300, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 1700, currencyCode: 'CAD' });
    expect(preview.excluded).toEqual([]);
    expect(preview.custom.some((row) => row.contractLineId === contractLineId)).toBe(false);
    expect(beforeRow).toMatchObject({ currentRateCents: 1300, newRateCents: 1700, deltaCents: 400 });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
  });

  it('keeps schedule ownership stable when the catalog total crosses the schedule equality boundary', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500,
      currency: 'CAD',
      effectiveDate: '1970-01-01',
    });
    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('contract_id');
    await context.db('contract_pricing_schedules').insert({
      schedule_id: uuidv4(),
      tenant: context.tenantId,
      contract_id: line.contract_id,
      effective_date: '2023-01-01',
      end_date: null,
      custom_rate: 1300,
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
    const beforeRow = [...preview.custom, ...preview.willChange].find((row) => row.contractLineId === contractLineId);
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 2100, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 2500, currencyCode: 'CAD' });
    expect(preview.excluded).toEqual([]);
    expect(beforeRow).toMatchObject({ currentRateCents: 2100, newRateCents: 2500, deltaCents: 400 });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
  });

  it('excludes separately billed products from the scheduled fixed-service base', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'product');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500,
      currency: 'CAD',
      effectiveDate: '1970-01-01',
    });
    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('contract_id');
    await context.db('contract_pricing_schedules').insert({
      schedule_id: uuidv4(),
      tenant: context.tenantId,
      contract_id: line.contract_id,
      effective_date: '2023-01-01',
      end_date: null,
      custom_rate: 1300,
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
    const beforeRow = [...preview.custom, ...preview.willChange, ...preview.unreviewed].find((row) => row.contractLineId === contractLineId);
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 2100, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 2500, currencyCode: 'CAD' });
    expect(preview.excluded).toEqual([]);
    expect(preview.custom.some((row) => row.contractLineId === contractLineId)).toBe(false);
    expect(beforeRow).toMatchObject({ currentRateCents: 2100, newRateCents: 2500, deltaCents: 400 });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
  });

  it('keeps catalog seat inputs in the schedule baseline when a configured unit rate bills', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500,
      currency: 'CAD',
      effectiveDate: '1970-01-01',
    });
    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('contract_id');
    await context.db('contract_pricing_schedules').insert({
      schedule_id: uuidv4(),
      tenant: context.tenantId,
      contract_id: line.contract_id,
      effective_date: '2023-01-01',
      end_date: null,
      custom_rate: 1300,
    });
    await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .update({ custom_rate: 700 });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
    const beforeRow = preview.willChange.find((row) => row.contractLineId === contractLineId);
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 2000, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 2000, currencyCode: 'CAD' });
    expect(preview.excluded).toEqual([]);
    // The schedule owns the bundle and the unit override owns this member, so
    // the catalog proposal has no effect and must not be reported as a delta.
    expect(beforeRow).toBeUndefined();
    expect(preview.custom.some((row) => row.contractLineId === contractLineId)).toBe(true);
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
  });

  it('uses an effective override seat rate when comparing the scheduled fixed-service base', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500, currency: 'CAD', effectiveDate: '1970-01-01',
    });
    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('contract_id');
    await context.db('contract_pricing_schedules').insert({
      schedule_id: uuidv4(), tenant: context.tenantId, contract_id: line.contract_id,
      effective_date: '2023-01-01', end_date: null, custom_rate: 1300,
    });
    const config = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .first('config_id');
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId, revision_id: uuidv4(), contract_line_id: contractLineId,
      service_id: memberServiceId, config_id: config.config_id,
      effective_period_start: '2023-01-01', quantity: 1, price_policy: 'override', unit_rate_cents: 700,
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200, currency: 'CAD', effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');
    const row = [...preview.willChange, ...preview.custom, ...preview.unreviewed]
      .find((candidate) => candidate.contractLineId === contractLineId);

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 2000, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 2000, currencyCode: 'CAD' });
    expect(row).toMatchObject({ currentRateCents: 2000, newRateCents: 2000, deltaCents: 0 });
    expect(preview.willChange.some((candidate) => candidate.contractLineId === contractLineId)).toBe(false);
    expect(preview.custom.some((candidate) => candidate.contractLineId === contractLineId)).toBe(true);
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
  });

  it('uses effective catalog seat quantity when comparing the scheduled fixed-service base', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500, currency: 'CAD', effectiveDate: '1970-01-01',
    });
    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('contract_id');
    await context.db('contract_pricing_schedules').insert({
      schedule_id: uuidv4(), tenant: context.tenantId, contract_id: line.contract_id,
      effective_date: '2023-01-01', end_date: null, custom_rate: 1300,
    });
    const config = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .first('config_id');
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId, revision_id: uuidv4(), contract_line_id: contractLineId,
      service_id: memberServiceId, config_id: config.config_id,
      effective_period_start: '2023-01-01', quantity: 2, price_policy: 'catalog', unit_rate_cents: null,
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200, currency: 'CAD', effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');
    const row = preview.willChange.find((candidate) => candidate.contractLineId === contractLineId);

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 2900, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 3700, currencyCode: 'CAD' });
    expect(row).toMatchObject({ currentRateCents: 2900, newRateCents: 3700, deltaCents: 800 });
    expect(preview.willChange.some((candidate) => candidate.contractLineId === contractLineId)).toBe(true);
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(800);
  });

  it('excludes a bundle change when a positive scheduled catalog-policy unit service has no contract-currency price', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service', {
      includeCadCatalogPrice: false,
    });
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500, currency: 'CAD', effectiveDate: '1970-01-01',
    });
    const config = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .first('config_id');
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      revision_id: uuidv4(),
      contract_line_id: contractLineId,
      service_id: memberServiceId,
      config_id: config.config_id,
      effective_period_start: '2023-01-01',
      quantity: 2,
      price_policy: 'catalog',
      unit_rate_cents: null,
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: bundleMember.service_id, currency: 'CAD', newRateCents: 900 }], '2023-02-01');
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01').catch((error) => String(error));
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 900, currency: 'CAD', effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01').catch((error) => String(error));
    const excluded = preview.excluded.find((row) => row.contractLineId === contractLineId);

    expect(invoiceBeforeChange).toMatch(/has no CAD unit price/);
    expect(invoiceAfterChange).toMatch(/has no CAD unit price/);
    expect(excluded).toMatchObject({ currentRateCents: null, newRateCents: null, deltaCents: null });
    expect(excluded?.reason).toMatch(/Mixed CAD seat has no CAD unit price/);
    expect(preview.willChange.some((row) => row.contractLineId === contractLineId)).toBe(false);
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
  });

  it.each([
    { caseName: 'negative CAD rate', currency: 'CAD', unitRateCents: -100, quantity: 2, rejected: true },
    { caseName: 'negative JPY rate', currency: 'JPY', unitRateCents: -100, quantity: 2, rejected: true },
    { caseName: 'valid zero CAD rate', currency: 'CAD', unitRateCents: 0, quantity: 2, rejected: false },
    { caseName: 'zero quantity with negative CAD rate', currency: 'CAD', unitRateCents: -100, quantity: 0, rejected: false },
  ])(
    'uses the invoice scheduled-unit-rate validity rule for $caseName',
    async ({ currency, unitRateCents, quantity, rejected }) => {
      const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service', {
        includeCadCatalogPrice: false,
        currency,
      });
      await setLineProvenance(context, contractLineId, 'inherited');
      const bundleMember = await context.db('contract_line_services')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId })
        .whereNot('service_id', memberServiceId)
        .first('service_id');
      await updateCatalogPrice(context, bundleMember.service_id, {
        rateCents: 500, currency, effectiveDate: '1970-01-01',
      });
      await updateCatalogPrice(context, memberServiceId, {
        rateCents: unitRateCents, currency, effectiveDate: '1970-01-01',
      });
      const config = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
        .first('config_id');
      await context.db('contract_line_unit_pricing_revisions').insert({
        tenant: context.tenantId,
        revision_id: uuidv4(),
        contract_line_id: contractLineId,
        service_id: memberServiceId,
        config_id: config.config_id,
        effective_period_start: '2023-01-01',
        quantity,
        price_policy: 'catalog',
        unit_rate_cents: null,
      });

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
        [{ serviceId: bundleMember.service_id, currency, newRateCents: 900 }], '2023-02-01');
      const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01').catch((error) => String(error));
      await updateCatalogPrice(context, bundleMember.service_id, {
        rateCents: 900, currency, effectiveDate: '2023-02-01',
      });
      const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01').catch((error) => String(error));

      if (rejected) {
        expect(invoiceBeforeChange).toMatch(new RegExp(`has no ${currency} unit price`));
        expect(invoiceAfterChange).toMatch(new RegExp(`has no ${currency} unit price`));
        const excluded = preview.excluded.find((row) => row.contractLineId === contractLineId);
        expect(excluded).toMatchObject({ currentRateCents: null, newRateCents: null, deltaCents: null });
        expect(excluded?.reason).toBe(
          `Cannot estimate this line because Mixed ${currency} seat has an invalid ${currency} unit price (${formatCurrencyFromMinorUnits(-100, 'en-US', currency)}).`,
        );
        expect(preview.willChange.some((row) => row.contractLineId === contractLineId)).toBe(false);
        expect(preview.totalMonthlyDeltaByCurrency[currency] ?? 0).toBe(0);
      } else {
        expect(invoiceBeforeChange).toMatchObject({ subtotal: 500, currencyCode: currency });
        expect(invoiceAfterChange).toMatchObject({ subtotal: 900, currencyCode: currency });
        const row = preview.willChange.find((candidate) => candidate.contractLineId === contractLineId);
        expect(row).toMatchObject({ currentRateCents: 500, newRateCents: 900, deltaCents: 400 });
        expect(preview.excluded.some((candidate) => candidate.contractLineId === contractLineId)).toBe(false);
        expect(preview.totalMonthlyDeltaByCurrency[currency]).toBe(400);
      }
    },
  );

  it('classifies an unscheduled catalog change from the resulting billed total', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500, currency: 'CAD', effectiveDate: '1970-01-01',
    });
    const serviceConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .first('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: serviceConfig.config_id })
      .update({ base_rate: 700, base_rate_basis: 'per_unit', rate_provenance: 'custom' });
    await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: bundleMember.service_id })
      .update({ custom_rate: 500 });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: bundleMember.service_id, currency: 'CAD', newRateCents: 900 }], '2023-02-01');
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 900, currency: 'CAD', effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');
    const row = preview.willChange.find((candidate) => candidate.contractLineId === contractLineId);

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 1600, currencyCode: 'CAD' });
    expect(row).toMatchObject({ currentRateCents: 1200, newRateCents: 1600, deltaCents: 400 });
    expect(preview.willChange.some((candidate) => candidate.contractLineId === contractLineId)).toBe(true);
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
  });

  it('keeps an equal CAD catalog fee visible when a bundle configuration override wins member resolution', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleMember = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleMember.service_id, {
      rateCents: 500,
      currency: 'CAD',
      effectiveDate: '1970-01-01',
    });
    await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: bundleMember.service_id })
      .update({ custom_rate: 500 });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    const row = preview.willChange.find((candidate) => candidate.contractLineId === contractLineId);
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 1300, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 1700, currencyCode: 'CAD' });
    expect(preview.excluded).toEqual([]);
    expect(row).toMatchObject({ currentRateCents: 1300, newRateCents: 1700, deltaCents: 400 });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
  });

  it('keeps a stored bundle share fixed when a bundled catalog sibling changes', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: bundleConfig.config_id })
      .update({ base_rate: 500, rate_provenance: 'custom', base_rate_basis: 'share' });
    const siblingConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .first('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: siblingConfig.config_id })
      .update({ pricing_basis: 'bundle' });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 500, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 500, currencyCode: 'CAD' });
    expect(preview.excluded).toEqual([]);
    expect([...preview.custom, ...preview.willChange].find((row) => row.contractLineId === contractLineId))
      .toMatchObject({ currentRateCents: 500, newRateCents: 500, deltaCents: 0 });
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
  });

  it('keeps a stored zero-cent bundle share billable with a changing unit member', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('config_id');
    await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: bundleConfig.config_id })
      .update({ base_rate: 0, rate_provenance: 'custom', base_rate_basis: 'share' });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
    const invoiceBeforeChange = await invoiceCycle('2023-01-01', '2023-02-01');
    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-02-01',
    });
    const invoiceAfterChange = await invoiceCycle('2023-02-01', '2023-03-01');

    expect(invoiceBeforeChange).toMatchObject({ subtotal: 800, currencyCode: 'CAD' });
    expect(invoiceAfterChange).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
    expect(preview.excluded).toEqual([]);
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currentRateCents: 800,
      newRateCents: 1200,
      deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
  });

  it('adds a separate member change when another inherited bundle member supplies the fee', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service');
    await setLineProvenance(context, contractLineId, 'inherited');
    const bundleService = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .whereNot('service_id', memberServiceId)
      .first('service_id');
    await updateCatalogPrice(context, bundleService.service_id, {
      rateCents: 500,
      currency: 'CAD',
      effectiveDate: '1970-01-01',
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD',
      currentRateCents: 1300,
      newRateCents: 1700,
      deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 1700, currencyCode: 'CAD' });
  });

  it('excludes a changed product line when an unchanged sibling with positive effective quantity has no CAD price', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'product');
    const siblingServiceId = await createTestService(context, {
      service_name: 'Unpriced CAD product sibling',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: siblingServiceId })
      .update({ item_kind: 'product' });
    const configId = await addServiceToFixedPlan(context, contractLineId, siblingServiceId, { quantity: 1 });
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: siblingServiceId,
      config_id: configId,
      revision_id: uuidv4(),
      quantity: 1,
      unit_rate_cents: null,
      effective_period_start: '2023-01-01',
      price_policy: 'catalog',
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    const excluded = preview.excluded.find((row) => row.contractLineId === contractLineId);
    expect(excluded).toMatchObject({ currentRateCents: null, newRateCents: null, deltaCents: null });
    expect(excluded?.reason).toMatch(/unresolved.*pricing|pricing.*unresolved|no.*CAD.*price/i);
    expect(preview.willChange.some((row) => row.contractLineId === contractLineId)).toBe(false);
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);

    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    let invoiceFailure: unknown;
    try {
      await invoiceCycle('2023-01-01', '2023-02-01');
    } catch (error) {
      invoiceFailure = error;
    }
    expect(invoiceFailure).toBeInstanceOf(Error);
    expect(String(invoiceFailure)).toMatch(/Unpriced CAD product sibling.*CAD/i);
  });

  it('includes the changed product line when an unchanged sibling has an effective zero quantity', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'product');
    const siblingServiceId = await createTestService(context, {
      service_name: 'Zero quantity unpriced CAD sibling',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: siblingServiceId })
      .update({ item_kind: 'product' });
    const configId = await addServiceToFixedPlan(context, contractLineId, siblingServiceId, { quantity: 1 });
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: siblingServiceId,
      config_id: configId,
      revision_id: uuidv4(),
      quantity: 0,
      unit_rate_cents: null,
      effective_period_start: '2023-01-01',
      price_policy: 'catalog',
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD', currentRateCents: 800, newRateCents: 1200, deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    await updateCatalogPrice(context, memberServiceId, {
      rateCents: 1200,
      currency: 'CAD',
      effectiveDate: '2023-01-01',
    });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
  });

  it('keeps preview and invoice quantity aligned for a legacy zero-quantity product', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'product');
    await context.db('contract_line_service_configuration').where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).update({ quantity: 0 });
    await context.db('contract_line_services').where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).update({ quantity: 0 });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD', currentRateCents: 800, newRateCents: 1200, deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);
    expect(preview.custom.some((row) => row.contractLineId === contractLineId)).toBe(false);

    await updateCatalogPrice(context, memberServiceId, { rateCents: 1200, currency: 'CAD', effectiveDate: '2023-01-01' });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 1200, currencyCode: 'CAD' });
    const [charge] = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: invoice.invoice_id }).select('net_amount');
    expect(Number(charge.net_amount)).toBe(1200);
  });

  it('keeps the independent legacy zero-quantity product in a mixed bundle preview', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'product');
    await context.db('contract_line_service_configuration').where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).update({ quantity: 0 });
    await context.db('contract_line_services').where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).update({ quantity: 0 });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD', currentRateCents: 3800, newRateCents: 4200, deltaCents: 400,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD).toBe(400);

    await updateCatalogPrice(context, memberServiceId, { rateCents: 1200, currency: 'CAD', effectiveDate: '2023-01-01' });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 4200, currencyCode: 'CAD' });
    const charges = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: invoice.invoice_id }).select('net_amount');
    expect(charges.reduce((sum: number, charge: { net_amount: string }) => sum + Number(charge.net_amount), 0)).toBe(4200);
  });

  it('keeps an effective explicit zero-quantity product revision at zero in preview and invoice', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'product');
    await context.db('contract_line_service_configuration').where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).update({ quantity: 0 });
    await context.db('contract_line_services').where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).update({ quantity: 0 });
    const { config_id: configId } = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).first('config_id');
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId, revision_id: uuidv4(), contract_line_id: contractLineId,
      service_id: memberServiceId, config_id: configId, quantity: 0,
      unit_rate_cents: 800, effective_period_start: '2023-01-01', price_policy: 'override',
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    expect(preview.custom.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currentRateCents: 0, newRateCents: 0, deltaCents: 0,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
    expect(preview.willChange.some((row) => row.contractLineId === contractLineId)).toBe(false);

    await updateCatalogPrice(context, memberServiceId, { rateCents: 1200, currency: 'CAD', effectiveDate: '2023-01-01' });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 0, currencyCode: 'CAD' });
  });

  it('previews a zero catalog-policy product quantity without requiring a missing CAD price', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'product', {
      includeCadCatalogPrice: false,
    });
    const { config_id: configId } = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .first('config_id');
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      revision_id: uuidv4(),
      contract_line_id: contractLineId,
      service_id: memberServiceId,
      config_id: configId,
      quantity: 0,
      unit_rate_cents: null,
      effective_period_start: '2023-01-01',
      price_policy: 'catalog',
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    const row = preview.custom.find((candidate) => candidate.contractLineId === contractLineId);
    expect(row).toMatchObject({ currency: 'CAD', currentRateCents: 0, newRateCents: 0, deltaCents: 0 });
    expect(preview.excluded.some((candidate) => candidate.contractLineId === contractLineId)).toBe(false);
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
  });

  it('keeps the custom bundle visible when a missing-price catalog product revision has zero quantity', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'product', {
      includeCadCatalogPrice: false,
    });
    const { config_id: configId } = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId })
      .first('config_id');
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      revision_id: uuidv4(),
      contract_line_id: contractLineId,
      service_id: memberServiceId,
      config_id: configId,
      quantity: 0,
      unit_rate_cents: null,
      effective_period_start: '2023-01-01',
      price_policy: 'catalog',
    });

    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    const row = preview.custom.find((candidate) => candidate.contractLineId === contractLineId);
    expect(row).toMatchObject({ currency: 'CAD', currentRateCents: 3000, newRateCents: 3000, deltaCents: 0 });
    expect(preview.excluded.some((candidate) => candidate.contractLineId === contractLineId)).toBe(false);
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
  });

  it.each([false, true])(
    'previews a CAD custom bundle with an unpriced zero-quantity seat (revision=%s)',
    async (useRevision) => {
      const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(true, 'unit-service', {
        includeCadCatalogPrice: false,
      });
      const identity = {
        tenant: context.tenantId,
        contract_line_id: contractLineId,
        service_id: memberServiceId,
      };
      const { config_id: configId } = await context.db('contract_line_service_configuration')
        .where(identity)
        .first('config_id');

      if (useRevision) {
        await context.db('contract_line_unit_pricing_revisions').insert({
          ...identity,
          config_id: configId,
          revision_id: uuidv4(),
          quantity: 0,
          unit_rate_cents: null,
          effective_period_start: '2023-01-01',
          price_policy: 'catalog',
        });
      } else {
        await context.db('contract_line_service_configuration').where(identity).update({ quantity: 0 });
        await context.db('contract_line_services').where(identity).update({ quantity: 0 });
      }

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
        [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-02-01');
      const before = await invoiceCycle('2023-01-01', '2023-02-01');
      await updateCatalogPrice(context, memberServiceId, {
        rateCents: 1200,
        currency: 'CAD',
        effectiveDate: '2023-02-01',
      });
      const after = await invoiceCycle('2023-02-01', '2023-03-01');

      expect(before.subtotal).toBe(3000);
      expect(after.subtotal).toBe(3000);
      expect(preview.custom.find((row) => row.contractLineId === contractLineId)).toMatchObject({
        currentRateCents: 3000,
        newRateCents: 3000,
        deltaCents: 0,
      });
      expect(preview.excluded.some((row) => row.contractLineId === contractLineId)).toBe(false);
      expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);
    },
  );

  it('finding 21: preserves a custom CAD bundle total with only client billing settings', async () => {
    const { contractLineId, memberServiceId } = await seedCadOverrideMemberLine(false, 'unit-service');
    const { config_id: configId } = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: memberServiceId }).first('config_id');
    await context.db('contract_line_service_fixed_config').where({ tenant: context.tenantId, config_id: configId })
      .update({ pricing_basis: 'bundle' });
    const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
      [{ serviceId: memberServiceId, currency: 'CAD', newRateCents: 1200 }], '2023-01-01');
    expect(preview.custom.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      currency: 'CAD', currentRateCents: 3000, newRateCents: 3000, deltaCents: 0,
    });
    expect(preview.totalMonthlyDeltaByCurrency.CAD ?? 0).toBe(0);

    await updateCatalogPrice(context, memberServiceId, { rateCents: 1200, currency: 'CAD', effectiveDate: '2023-01-01' });
    const invoice = await invoiceCycle('2023-01-01', '2023-02-01');
    expect(invoice).toMatchObject({ subtotal: 3000, currencyCode: 'CAD' });
  });

  it('does not invoice a foreign-primary mirror in CAD when no CAD catalog price exists', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'EUR-primary mirrored service',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    const { contractLineId, contractId } = await createFixedPlanAssignment(context, serviceId, {
      planName: 'CAD follows EUR-primary catalog',
      billingFrequency: 'monthly',
      baseRateCents: 800,
      quantity: 1,
      startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      billingTiming: 'advance',
    });
    await context.db('contracts').where({ tenant: context.tenantId, contract_id: contractId })
      .update({ currency_code: 'CAD' });
    await context.db('clients').where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ default_currency_code: 'CAD' });
    await context.db('service_prices').insert({
      tenant: context.tenantId,
      service_id: serviceId,
      currency_code: 'EUR',
      rate: 800,
      effective_date: '1970-01-01',
      display_order: 0,
    });
    await linkMemberToCatalog(contractLineId);
    await setLineProvenance(context, contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, contractLineId);

    const billingCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 }),
    }, 'billing_cycle_id');

    const result = await generateInvoiceForCycle(billingCycleId);
    expect(result).toMatchObject({
      messageKey: 'msp/invoicing:manualInvoices.errors.FIXED_LINE_RATE_UNRESOLVED',
    });
  });

  it('T16: the real provenance migration is money-neutral for the same period, per line', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'Backfill Service',
      billing_method: 'fixed',
      default_rate: 10000
    });

    const secondClientId = await createClient(
      context.db,
      context.tenantId,
      'Backfill Second Client',
    );
    await setupClientTaxConfiguration(context, {
      clientId: secondClientId,
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY State Tax',
      startDate: '2020-01-01T00:00:00.000Z',
      taxPercentage: 0
    });

    // One legacy line shape, seeded on two independent clients so the *same*
    // calendar period can be invoiced once before and once after the migration
    // (the engine will not re-bill an already-invoiced period for one client).
    async function seedLegacyLine(clientId: string): Promise<string> {
      const { contractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: `Backfill ${clientId.slice(0, 6)}`,
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        quantity: 1,
        startDate: JAN_START,
        billingTiming: 'advance',
        clientId,
      });
      // Legacy pre-migration state: stored rates, no label at either level.
      await context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId })
        .update({ custom_rate: 10000, rate_provenance: null });
      await context.db.raw(
        `UPDATE contract_line_service_fixed_config AS clsfc
         SET base_rate = 10000, base_rate_basis = 'share', rate_provenance = NULL
         FROM contract_line_service_configuration AS clsc
         WHERE clsc.config_id = clsfc.config_id
           AND clsc.tenant = clsfc.tenant
           AND clsc.tenant = ?
           AND clsc.contract_line_id = ?`,
        [context.tenantId, contractLineId],
      );
      await materializeRecurringServicePeriods(context, contractLineId);
      return contractLineId;
    }

    const firstLineId = await seedLegacyLine(context.clientId);
    const secondLineId = await seedLegacyLine(secondClientId);

    async function invoiceJanuary(clientId: string) {
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: clientId,
        billing_cycle: 'monthly',
        effective_date: JAN_START,
        period_start_date: JAN_START,
        period_end_date: FEB_START
      }, 'billing_cycle_id');
      const result = await generateInvoiceForCycle(billingCycleId);
      if (!result || !(result as { invoice_id?: string }).invoice_id) {
        throw new Error(`invoice generation failed for ${clientId}: ${JSON.stringify(result)}`);
      }
      return result!;
    }

    async function lineNet(invoiceId: string, contractLineId: string): Promise<number | null> {
      const row = await context.db('invoice_charges as ic')
        .join('invoice_charge_details as iid', function joinDetail() {
          this.on('iid.item_id', '=', 'ic.item_id').andOn('iid.tenant', '=', 'ic.tenant');
        })
        .join('contract_line_service_configuration as clsc', function joinConfig() {
          this.on('clsc.config_id', '=', 'iid.config_id').andOn(
            'clsc.tenant',
            '=',
            'iid.tenant',
          );
        })
        .where('ic.tenant', context.tenantId)
        .where('ic.invoice_id', invoiceId)
        .where('clsc.contract_line_id', contractLineId)
        .first('ic.net_amount');
      return row ? parseInt(row.net_amount) : null;
    }

    // Before the migration: the legacy row bills its stored number.
    const before = await invoiceJanuary(context.clientId);
    const beforeNet = await lineNet(before.invoice_id, firstLineId);
    expect(beforeNet).toBe(10000);

    // Exercise the real migrations, both directions, so the actual backfill SQL
    // runs rather than a hand-written imitation of it.
    const require = createRequire(import.meta.url);
    const provenanceMigrations = [
      require('../../../../../migrations/20260912110000_add_rate_provenance_to_contract_lines.cjs'),
      require('../../../../../migrations/20260912120000_add_rate_provenance_to_service_fixed_config.cjs'),
    ];
    for (const migration of provenanceMigrations) {
      await migration.down(context.db);
    }
    for (const migration of provenanceMigrations) {
      await migration.up(context.db);
    }

    // The backfill classified both legacy lines without touching the rates.
    const backfilledLines = await context.db('contract_lines')
      .whereIn('contract_line_id', [firstLineId, secondLineId])
      .select('contract_line_id', 'custom_rate', 'rate_provenance');
    expect(backfilledLines).toHaveLength(2);
    for (const row of backfilledLines) {
      expect(Number(row.custom_rate)).toBe(10000);
      expect(row.rate_provenance).toBe('unreviewed');
    }
    const backfilledMembers = await context.db('contract_line_service_fixed_config as clsfc')
      .join('contract_line_service_configuration as clsc', function joinConfig() {
        this.on('clsc.config_id', '=', 'clsfc.config_id').andOn(
          'clsc.tenant',
          '=',
          'clsfc.tenant',
        );
      })
      .where('clsc.tenant', context.tenantId)
      .whereIn('clsc.contract_line_id', [firstLineId, secondLineId])
      .select('clsc.contract_line_id', 'clsfc.base_rate', 'clsfc.rate_provenance');
    expect(backfilledMembers).toHaveLength(2);
    for (const row of backfilledMembers) {
      expect(Number(row.base_rate)).toBe(10000);
      expect(row.rate_provenance).toBe('unreviewed');
    }

    // After the migration the same January period bills the same per-line amount.
    const after = await invoiceJanuary(secondClientId);
    const afterNet = await lineNet(after.invoice_id, secondLineId);
    expect(afterNet).toBe(10000);
    expect(afterNet).toBe(beforeNet);
  });

  /**
   * Create a monthly billing cycle and invoice it. The period is
   * `[startDate, endDate)` and the engine reads the catalog rate effective at
   * the period start.
   */
  async function invoiceCycle(startDate: string, endDate: string) {
    const billingCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: startDate,
      period_start_date: startDate,
      period_end_date: endDate
    }, 'billing_cycle_id');

    const result = await generateInvoiceForCycle(billingCycleId);
    expect(result).not.toBeNull();
    return result!;
  }

  /**
   * A fixed line whose stored rate is cleared and whose member is linked to the
   * catalog: `inherited`. Returns the service and line ids.
   */
  async function seedInheritedLine(
    serviceName: string,
    rateCents: number,
    startDate: string,
  ) {
    const serviceId = await createTestService(context, {
      service_name: serviceName,
      billing_method: 'fixed',
      default_rate: rateCents
    });
    const { contractLineId, contractId } = await createFixedPlanAssignment(context, serviceId, {
      planName: `${serviceName} plan`,
      billingFrequency: 'monthly',
      baseRateCents: rateCents,
      quantity: 1,
      startDate,
      billingTiming: 'advance'
    });
    await linkMemberToCatalog(contractLineId);
    await setLineProvenance(context, contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, contractLineId);
    return { serviceId, contractLineId, contractId };
  }

  // These are PostgreSQL calendar DATE fixtures, not instants. Keep them as
  // date-only strings so PostgreSQL does not timezone-shift them on insertion.
  const JAN_START = '2023-01-01';
  const FEB_START = '2023-02-01';
  const MAR_START = '2023-03-01';
  // `previewServicePriceChange` / `applyServicePriceChange` take a calendar date
  // (`YYYY-MM-DD`); `createTestDateISO` returns a full instant string.
  const FEB_PERIOD = FEB_START.slice(0, 10);

  /**
   * First day of the month `offset` months from the real current month (UTC).
   * The apply action's "future" is the real clock, so tests of the scheduled
   * branch must anchor on now, not on the 2023 fixture dates.
   */
  function monthStart(offset: number): string {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
      .toISOString()
      .slice(0, 10);
  }

  it('deferred revenue reads a stored member base_rate through its basis: a share as-is, a per-unit rate x quantity', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('Basis Service', 10000, JAN_START);
    const config = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId, service_id: serviceId })
      .first('config_id');
    await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, config_id: config.config_id })
      .update({ quantity: 3 });
    const key = `${contractLineId}\u0000${serviceId}`;
    const setFixed = (base_rate: number, base_rate_basis: 'share' | 'per_unit') =>
      context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: config.config_id })
        .update({ base_rate, base_rate_basis, rate_provenance: 'custom' });

    await setFixed(675, 'share');
    expect((await loadFixedConfigBaseRates(context.db, context.tenantId)).get(key)).toBe(675);

    await setFixed(225, 'per_unit');
    expect((await loadFixedConfigBaseRates(context.db, context.tenantId)).get(key)).toBe(675);
  });

  it('T1: an inherited line follows a catalog price change on the next period', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('T1 Service', 10000, JAN_START);

    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);

    await updateCatalogPrice(context, serviceId, { rateCents: 12000, effectiveDate: FEB_START });
    await materializeRecurringServicePeriods(context, contractLineId);

    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(12000);

    const items = await context.db('invoice_charges')
      .where('invoice_id', february.invoice_id)
      .select('*');
    expect(items).toHaveLength(1);
    expect(parseInt(items[0].net_amount)).toBe(12000);
  });

  it('T2: a custom line does not follow a catalog price change', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('T2 Service', 10000, JAN_START);
    await setLineProvenance(context, contractLineId, 'custom', 10000);

    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);

    await updateCatalogPrice(context, serviceId, { rateCents: 12000, effectiveDate: FEB_START });
    await materializeRecurringServicePeriods(context, contractLineId);

    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(10000);
  });

  it('T7: an unreviewed line does not follow a catalog price change (legacy safety)', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('T7 Service', 10000, JAN_START);
    await setLineProvenance(context, contractLineId, 'unreviewed', 10000);

    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);

    await updateCatalogPrice(context, serviceId, { rateCents: 12000, effectiveDate: FEB_START });
    await materializeRecurringServicePeriods(context, contractLineId);

    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(10000);
  });

  it('T3: a mid-period effective date leaves the current period alone and prices the next', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('T3 Service', 10000, JAN_START);

    // Effective Jan 15: after the Jan period start, before the Feb period start.
    await updateCatalogPrice(context, serviceId, { rateCents: 12000, effectiveDate: '2023-01-15' });
    await materializeRecurringServicePeriods(context, contractLineId);

    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);

    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(12000);
  });

  it('T4: an already-invoiced period is untouched and the preview continues to the next period', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('T4 Service', 10000, JAN_START);

    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);

    const preview = await previewServicePriceChange(serviceId, 12000, '2023-01-01');
    if (!('willChange' in preview)) {
      throw new Error(`preview failed: ${JSON.stringify(preview)}`);
    }
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      servicePeriodStart: FEB_START.slice(0, 10), servicePeriodEnd: MAR_START.slice(0, 10), currentRateCents: 10000, newRateCents: 12000,
    });

    // The generated invoice keeps its original amount.
    const items = await context.db('invoice_charges')
      .where('invoice_id', january.invoice_id)
      .select('*');
    expect(parseInt(items[0].net_amount)).toBe(10000);
  });

  it('T4b: the already-invoiced guard survives without the recurring-period signal', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('T4b Service', 10000, JAN_START);
    await invoiceCycle(JAN_START, FEB_START);

    // The pre-materialization shape: charges exist but the recurring-period
    // rows are absent, so only invoice_charge_details / the client cycle can
    // report the period as billed.
    await context.db('recurring_service_periods')
      .where({ tenant: context.tenantId })
      .del();

    const preview = await previewServicePriceChange(serviceId, 12000, '2023-01-01');
    if (!('willChange' in preview)) {
      throw new Error(`preview failed: ${JSON.stringify(preview)}`);
    }
    expect(preview.willChange.find((row) => row.contractLineId === contractLineId)).toMatchObject({
      servicePeriodStart: FEB_START.slice(0, 10), servicePeriodEnd: MAR_START.slice(0, 10), currentRateCents: 10000, newRateCents: 12000,
    });
  });

  it('T5: reset-to-standard clears the member snapshot and re-links the line to the catalog', async () => {
    const { serviceId, contractLineId } = await seedInheritedLine('T5 Service', 10000, JAN_START);
    await setLineProvenance(context, contractLineId, 'custom', 4500);

    // A wizard-built line snapshots the rate into the member config. Reset must
    // clear that too, or the member keeps shadowing the catalog after the line
    // is cleared and the line reports Standard while billing the old number.
    await context.db.raw(
      `UPDATE contract_line_service_fixed_config AS clsfc
       SET base_rate = 4500, base_rate_basis = 'share', rate_provenance = 'custom'
       FROM contract_line_service_configuration AS clsc
       WHERE clsc.config_id = clsfc.config_id
         AND clsc.tenant = clsfc.tenant
         AND clsc.tenant = ?
         AND clsc.contract_line_id = ?`,
      [context.tenantId, contractLineId],
    );

    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(4500);

    const reset = await resetContractLineRateToStandard(contractLineId);
    if (!('applied' in reset)) {
      throw new Error(`reset failed: ${JSON.stringify(reset)}`);
    }
    if (reset.applied.length === 0) {
      throw new Error(`reset refused: ${JSON.stringify(reset.refused)}`);
    }
    expect(reset.applied).toHaveLength(1);

    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('custom_rate', 'rate_provenance');
    expect(line.custom_rate).toBeNull();
    expect(line.rate_provenance).toBe('inherited');

    const memberResult = await context.db.raw(
      `SELECT clsfc.base_rate, clsfc.rate_provenance
       FROM contract_line_service_fixed_config AS clsfc
       JOIN contract_line_service_configuration AS clsc
         ON clsc.config_id = clsfc.config_id AND clsc.tenant = clsfc.tenant
       WHERE clsc.tenant = ? AND clsc.contract_line_id = ?`,
      [context.tenantId, contractLineId],
    );
    expect(memberResult.rows[0].base_rate).toBeNull();
    expect(memberResult.rows[0].rate_provenance).toBe('inherited');

    await materializeRecurringServicePeriods(context, contractLineId);
    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(10000);
  });

  it('T5b: reset-to-standard refuses a line whose members resolve to no catalog rate', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'T5b Service',
      billing_method: 'fixed',
      default_rate: 10000,
      seedServicePrice: false,
    });
    const { contractLineId } = await createFixedPlanAssignment(context, serviceId, {
      planName: 'T5b Plan',
      billingFrequency: 'monthly',
      baseRateCents: 10000,
      quantity: 1,
      startDate: JAN_START,
      billingTiming: 'advance',
    });
    await linkMemberToCatalog(contractLineId);
    // Remove the legacy catalog rate too, so no member resolves to a number.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .update({ default_rate: null });
    await setLineProvenance(context, contractLineId, 'custom', 4500);

    const reset = await resetContractLineRateToStandard(contractLineId);
    if (!('refused' in reset)) {
      throw new Error(`reset unexpectedly applied: ${JSON.stringify(reset)}`);
    }
    expect(reset.applied).toHaveLength(0);
    expect(reset.refused).toHaveLength(1);
    expect(reset.refused[0].reason).toMatch(/no catalog rate/i);

    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('custom_rate', 'rate_provenance');
    expect(Number(line.custom_rate)).toBe(4500);
    expect(line.rate_provenance).toBe('custom');
  });

  async function assertReportAgreesWithInvoice(
    provenance: 'inherited' | 'custom' | 'unreviewed',
    withSchedule: boolean,
  ) {
    // Correction #1: the engine does read contract_pricing_schedules. When a
    // schedule is active it wins for every provenance; the report's own loader
    // and precedence chain must land on the same number.
    const { serviceId, contractLineId, contractId } = await seedInheritedLine(
      `T6 ${provenance} ${withSchedule ? 'schedule' : 'plain'}`,
      10000,
      JAN_START,
    );
    if (provenance !== 'inherited') {
      await setLineProvenance(context, contractLineId, provenance, provenance === 'custom' ? 4500 : 10000);
    }

    const scheduleRateCents = 20000;
    if (withSchedule) {
      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: JAN_START,
        end_date: null,
        custom_rate: scheduleRateCents,
        notes: `T6 ${provenance} schedule`
      });
      await materializeRecurringServicePeriods(context, contractLineId);
    }

    const january = await invoiceCycle(JAN_START, FEB_START);

    const schedules = await loadPricingScheduleRates(context.db, context.tenantId, [contractId]);
    const scheduleRate = resolvePricingScheduleRate(
      JAN_START,
      '2023-01-31',
      contractId,
      schedules,
      contractLineId,
    );
    const baseRates = await loadFixedConfigBaseRates(context.db, context.tenantId);
    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('custom_rate');
    const periodRow: RawBucketPeriodRow = {
      usageId: `t6-${provenance}-${withSchedule}`,
      contractLineId,
      contractId,
      contractLineName: `T6 ${provenance}`,
      clientId: context.clientId,
      serviceId,
      serviceName: `T6 ${provenance}`,
      periodStart: JAN_START,
      periodEnd: '2023-01-31',
      minutesUsed: 0,
      rolledOverMinutes: 0,
      totalMinutes: 0,
      allowRollover: false,
      currencyCode: 'USD',
      lineCustomRate: line?.custom_rate != null ? Number(line.custom_rate) : null,
      catalogDefaultRate: 10000,
    };
    const configured = resolveConfiguredFee(
      periodRow,
      baseRates.get(`${contractLineId}\u0000${serviceId}`) ?? null,
      scheduleRate,
    );
    expect(configured).toBe(january.subtotal);
  }

  it('T6 (inherited): an active pricing schedule reaches the invoice and the report agrees', async () => {
    await assertReportAgreesWithInvoice('inherited', true);
  });

  it('T6 (custom): an active pricing schedule reaches the invoice and the report agrees', async () => {
    await assertReportAgreesWithInvoice('custom', true);
  });

  it('T6 (unreviewed): an active pricing schedule reaches the invoice and the report agrees', async () => {
    await assertReportAgreesWithInvoice('unreviewed', true);
  });

  it('T6b (inherited): with no schedule, inherited follows the catalog and the report agrees', async () => {
    await assertReportAgreesWithInvoice('inherited', false);
  });

  it('T6b (custom): with no schedule, custom keeps its rate and the report agrees', async () => {
    await assertReportAgreesWithInvoice('custom', false);
  });

  it('T21: a null-rate newest schedule blocks older schedules in billing and the report', async () => {
    const { serviceId, contractLineId, contractId } = await seedInheritedLine(
      'T21 Service',
      10000,
      JAN_START,
    );

    // Two non-overlapping rows (the DB EXCLUDE backstop forbids overlapping
    // ones): an older bounded override, then a newer null-rate row. The newest
    // active schedule is the null one and the engine checks its rate *after*
    // choosing it, so the older 20000 must not resurface — and the deferred
    // revenue report must land on the same number (plan §2.3, test T21).
    await context.db('contract_pricing_schedules').insert([
      {
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: '2022-12-01',
        end_date: '2023-01-15',
        custom_rate: 20000,
        notes: 'T21 older override',
      },
      {
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: '2023-01-15',
        end_date: null,
        custom_rate: null,
        notes: 'T21 newest null',
      },
    ]);
    await materializeRecurringServicePeriods(context, contractLineId);

    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);

    const schedules = await loadPricingScheduleRates(context.db, context.tenantId, [contractId]);
    const scheduleRate = resolvePricingScheduleRate(
      JAN_START,
      '2023-01-31',
      contractId,
      schedules,
      contractLineId,
    );
    expect(scheduleRate).toBeNull();

    const baseRates = await loadFixedConfigBaseRates(context.db, context.tenantId);
    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('custom_rate');
    const periodRow: RawBucketPeriodRow = {
      usageId: 't21',
      contractLineId,
      contractId,
      contractLineName: 'T21',
      clientId: context.clientId,
      serviceId,
      serviceName: 'T21 Service',
      periodStart: JAN_START,
      periodEnd: '2023-01-31',
      minutesUsed: 0,
      rolledOverMinutes: 0,
      totalMinutes: 0,
      allowRollover: false,
      currencyCode: 'USD',
      lineCustomRate: line?.custom_rate != null ? Number(line.custom_rate) : null,
      catalogDefaultRate: 10000,
    };
    const configured = resolveConfiguredFee(
      periodRow,
      baseRates.get(`${contractLineId}\u0000${serviceId}`) ?? null,
      scheduleRate,
    );
    expect(configured).toBe(january.subtotal);
  });

  it('parity: the rate the rollout preview shows equals the rate the engine bills on the next invoice', async () => {
    // Item 3b. The rollout preview prices a line with `resolveFixedLineRate`;
    // the invoice prices it through the billing engine's inline chain. Neither
    // calls the other, so this is the test that catches them drifting apart.
    // For each line shape: read the rate the preview shows for the *next*
    // period, write the catalog change it described, then assert the engine
    // charges exactly that number for the same line on the next invoice.
    async function lineNetAmount(
      invoiceId: string,
      contractLineId: string,
    ): Promise<number | null> {
      const row = await context.db('invoice_charges as ic')
        .join('invoice_charge_details as iid', function joinDetail() {
          this.on('iid.item_id', '=', 'ic.item_id').andOn(
            'iid.tenant',
            '=',
            'ic.tenant',
          );
        })
        .join('contract_line_service_configuration as clsc', function joinConfig() {
          this.on('clsc.config_id', '=', 'iid.config_id').andOn(
            'clsc.tenant',
            '=',
            'iid.tenant',
          );
        })
        .where('ic.tenant', context.tenantId)
        .where('ic.invoice_id', invoiceId)
        .where('clsc.contract_line_id', contractLineId)
        .first('ic.net_amount');
      return row ? parseInt(row.net_amount) : null;
    }

    // Every shape needs its own client: the engine will not re-bill the same
    // period for a client that already has an invoice for it.
    const shapes: Array<{
      name: string;
      provenance: 'inherited' | 'custom' | 'unreviewed';
      storedRateCents?: number;
      scheduleRateCents?: number;
      /** Unit-priced member: quantity > 1, priced from the catalog per seat. */
      quantity?: number;
      unitPriced?: boolean;
    }> = [
      { name: 'inherited follows the catalog', provenance: 'inherited' },
      { name: 'custom keeps its stored rate', provenance: 'custom', storedRateCents: 10000 },
      { name: 'unreviewed keeps its stored rate', provenance: 'unreviewed', storedRateCents: 10000 },
      { name: 'active schedule wins over the catalog', provenance: 'inherited', scheduleRateCents: 20000 },
      { name: 'unit-priced seats derive from the catalog', provenance: 'inherited', quantity: 3, unitPriced: true },
    ];

    const NEW_RATE = 12000;

    for (const shape of shapes) {
      const clientId = await createClient(
        context.db,
        context.tenantId,
        `Parity ${shape.name}`,
      );
      await setupClientTaxConfiguration(context, {
        clientId,
        regionCode: 'US-NY',
        regionName: 'New York',
        description: 'NY State Tax',
        startDate: '2020-01-01T00:00:00.000Z',
        taxPercentage: 0,
      });

      const serviceId = await createTestService(context, {
        service_name: `Parity ${shape.name}`,
        billing_method: 'fixed',
        default_rate: 10000,
      });
      const { contractLineId, contractId } = await createFixedPlanAssignment(
        context,
        serviceId,
        {
          planName: `Parity ${shape.name} plan`,
          billingFrequency: 'monthly',
          baseRateCents: 10000,
          quantity: shape.quantity ?? 1,
          startDate: JAN_START,
          billingTiming: 'advance',
          clientId,
        },
      );
      await linkMemberToCatalog(contractLineId);
      if (shape.unitPriced) {
        // `linkMemberToCatalog` only clears the snapshot; mark the member
        // unit-priced so the engine bills quantity × rate instead of a bundle.
        await context.db.raw(
          `UPDATE contract_line_service_fixed_config AS clsfc
           SET pricing_basis = 'unit'
           FROM contract_line_service_configuration AS clsc
           WHERE clsc.config_id = clsfc.config_id
             AND clsc.tenant = clsfc.tenant
             AND clsc.tenant = ?
             AND clsc.contract_line_id = ?`,
          [context.tenantId, contractLineId],
        );
      }
      if (shape.provenance === 'inherited') {
        // `createFixedPlanAssignment` writes the fixture rate into
        // `contract_lines.custom_rate`; an inherited line must have none, or it
        // is really an unreviewed line and this shape proves nothing.
        await setLineProvenance(context, contractLineId, 'inherited');
      } else {
        await setLineProvenance(
          context,
          contractLineId,
          shape.provenance,
          shape.storedRateCents,
        );
      }
      if (shape.scheduleRateCents !== undefined) {
        await context.db('contract_pricing_schedules').insert({
          schedule_id: uuidv4(),
          contract_id: contractId,
          tenant: context.tenantId,
          effective_date: JAN_START,
          end_date: null,
          custom_rate: shape.scheduleRateCents,
          notes: `Parity ${shape.name}`,
        });
      }
      await materializeRecurringServicePeriods(context, contractLineId);

      const preview = await previewServicePriceChange(
        serviceId,
        NEW_RATE,
        FEB_PERIOD,
      );
      if (!('willChange' in preview)) {
        throw new Error(`preview failed for ${shape.name}: ${JSON.stringify(preview)}`);
      }
      const previewRow = [
        ...preview.willChange,
        ...preview.custom,
        ...preview.unreviewed,
      ].find((row) => row.contractLineId === contractLineId);
      expect(previewRow, `no preview row for ${shape.name}`).toBeDefined();

      // Write exactly the catalog change the preview described, then bill it.
      await updateCatalogPrice(context, serviceId, {
        rateCents: NEW_RATE,
        effectiveDate: FEB_PERIOD,
      });
      await materializeRecurringServicePeriods(context, contractLineId);

      const billingCycleId = await context.createEntity(
        'client_billing_cycles',
        {
          client_id: clientId,
          billing_cycle: 'monthly',
          effective_date: FEB_START,
          period_start_date: FEB_START,
          period_end_date: MAR_START,
        },
        'billing_cycle_id',
      );
      const february = await generateInvoiceForCycle(billingCycleId);
      if (!february) {
        throw new Error(`invoice generation failed for ${shape.name}`);
      }

      const billed = await lineNetAmount(february.invoice_id, contractLineId);
      expect(
        billed,
        `${shape.name}: preview showed ${previewRow!.newRateCents} but the engine billed ${billed}`,
      ).toBe(previewRow!.newRateCents);
      expect(february.subtotal, `${shape.name}: invoice subtotal`).toBe(billed);
    }
  }, 120000);

  it('applyServicePriceChange schedules a future price without moving default_rate, and an ordinary save keeps it', async () => {
    // Reviewer items 1/3. Anchor the periods on the real current month: the
    // action decides "future" against the real clock, so 2023 fixture dates
    // would exercise the immediate branch.
    const currentStart = monthStart(0);
    const nextStart = monthStart(1);
    const nextEnd = monthStart(2);

    const { serviceId, contractLineId } = await seedInheritedLine(
      'Scheduled rollout service',
      10000,
      currentStart,
    );

    const applied = await applyServicePriceChange({
      serviceId,
      // The UI passes the whole service, virtual fields and all.
      servicePatch: {
        service_name: 'Scheduled rollout service',
        default_rate: 12000,
        service_type_name: 'Fixed',
        prices: [],
        scheduled_prices: [],
      },
      prices: [{ currency_code: 'USD', rate: 12000 }],
      effectiveDate: nextStart,
    });
    expect(applied).toEqual({ success: true });

    const scheduledRows = await context.db('service_prices')
      .where({
        tenant: context.tenantId,
        service_id: serviceId,
        currency_code: 'USD',
        effective_date: nextStart,
      });
    expect(scheduledRows).toHaveLength(1);
    expect(Number(scheduledRows[0].rate)).toBe(12000);

    // The catalog still advertises the currently-effective price, not the
    // scheduled one, so the list and the edit dialog agree.
    const catalogAfterSchedule = await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .first('default_rate');
    expect(Number(catalogAfterSchedule.default_rate)).toBe(10000);

    // Current period bills the old rate.
    const current = await invoiceCycle(currentStart, nextStart);
    expect(current.subtotal).toBe(10000);

    // An unrelated ordinary save (fixing the description) must not cancel the
    // scheduled row. This is the regression test for item 1.
    const saved = await updateServicePricing(
      serviceId,
      { description: 'Fixed a typo' },
      [{ currency_code: 'USD', rate: 10000 }],
    );
    if (!('prices' in saved)) {
      throw new Error(`ordinary save failed: ${JSON.stringify(saved)}`);
    }
    const scheduledAfterSave = await context.db('service_prices')
      .where({
        tenant: context.tenantId,
        service_id: serviceId,
        currency_code: 'USD',
        effective_date: nextStart,
      });
    expect(scheduledAfterSave).toHaveLength(1);
    expect(Number(scheduledAfterSave[0].rate)).toBe(12000);

    // Next period bills the scheduled rate.
    await materializeRecurringServicePeriods(context, contractLineId);
    const next = await invoiceCycle(nextStart, nextEnd);
    expect(next.subtotal).toBe(12000);
  }, 120000);

  it('applyServicePriceChange without an effective date writes at today, keeps the earlier row and leaves future rows', async () => {
    const futureStart = monthStart(1);
    const { serviceId } = await seedInheritedLine('Immediate write service', 10000, monthStart(0));
    await context.db('service_prices').insert({
      tenant: context.tenantId,
      service_id: serviceId,
      currency_code: 'USD',
      rate: 12000,
      effective_date: futureStart,
    });

    const result = await applyServicePriceChange({
      serviceId,
      prices: [{ currency_code: 'USD', rate: 11000 }],
    });
    expect(result).toEqual({ success: true });

    // History is kept (pricebooks depend on it): the epoch row stays, and the
    // edit is a new row at today.
    const epoch = await context.db('service_prices')
      .where({
        tenant: context.tenantId,
        service_id: serviceId,
        currency_code: 'USD',
        effective_date: '1970-01-01',
      })
      .first('rate');
    expect(Number(epoch.rate)).toBe(10000);
    const today = await context.db('service_prices')
      .where({
        tenant: context.tenantId,
        service_id: serviceId,
        currency_code: 'USD',
        effective_date: new Date().toISOString().slice(0, 10),
      })
      .first('rate');
    expect(Number(today.rate)).toBe(11000);

    const scheduled = await context.db('service_prices')
      .where({
        tenant: context.tenantId,
        service_id: serviceId,
        currency_code: 'USD',
        effective_date: futureStart,
      });
    expect(scheduled).toHaveLength(1);

    // An immediate write does mirror default_rate.
    const catalog = await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .first('default_rate');
    expect(Number(catalog.default_rate)).toBe(11000);
  }, 120000);

  it('preview reports the currently-effective catalog price, not a scheduled future one', async () => {
    // Non-blocking defect #1: `previewServicePriceChange` selected the latest
    // `service_prices` row with no date filter, so once a future price was
    // scheduled the dialog header reported it as the "old" rate.
    const { serviceId } = await seedInheritedLine(
      'Preview current price service',
      10000,
      monthStart(0),
    );
    const futureStart = monthStart(1);
    await context.db('service_prices').insert({
      tenant: context.tenantId,
      service_id: serviceId,
      currency_code: 'USD',
      rate: 15000,
      effective_date: futureStart,
    });

    const preview = await previewServicePriceChange(serviceId, 12000, monthStart(2));
    if (!('willChange' in preview)) {
      throw new Error(`preview failed: ${JSON.stringify(preview)}`);
    }

    expect(preview.oldRateCents).toBe(10000);
    expect(preview.oldRateCents).not.toBe(15000);
  }, 120000);

  it('rollout preview and apply agree when a price already exists at the effective date', async () => {
    // Smoke round 3 blocker. `withNewPrice` compared the pg `date` column with
    // `String(...).slice(0, 10)`, which yields "Thu Oct 01" for the JS Date
    // node-postgres returns and never matches "2026-10-01". The stale scheduled
    // row was then retained next to the injected one; the resolver's same-date
    // tie broke on input array order and the retained row won, so the preview
    // reported New == Current with a $0 delta while apply wrote the new rate.
    // This walks schedule-via-apply -> preview-at-the-same-date -> apply -> bill.
    const effective = monthStart(1);
    const nextEnd = monthStart(2);
    const epochRateCents = 550000;
    const scheduledRateCents = 640000;
    const newRateCents = 700000;

    const { serviceId, contractLineId } = await seedInheritedLine(
      'Rollout same-date service',
      epochRateCents,
      monthStart(0),
    );

    // Schedule the first future price through the real action, so the preview
    // sees the exact persisted `service_prices` shape production writes.
    const scheduled = await applyServicePriceChange({
      serviceId,
      prices: [{ currency_code: 'USD', rate: scheduledRateCents }],
      effectiveDate: effective,
    });
    expect(scheduled).toEqual({ success: true });

    const preview = await previewServicePriceChange(
      serviceId,
      newRateCents,
      effective,
    );
    if (!('willChange' in preview)) {
      throw new Error(`preview failed: ${JSON.stringify(preview)}`);
    }

    const row = preview.willChange.find(
      (candidate) => candidate.contractLineId === contractLineId,
    );
    expect(row, 'line missing from willChange').toBeDefined();
    expect(row!.currentRateCents).toBe(scheduledRateCents);
    expect(row!.newRateCents).toBe(newRateCents);
    expect(row!.deltaCents).toBe(newRateCents - scheduledRateCents);
    expect(preview.totalMonthlyDeltaCents).toBe(newRateCents - scheduledRateCents);

    // Apply exactly what the preview promised and confirm the engine bills it.
    const applied = await applyServicePriceChange({
      serviceId,
      prices: [{ currency_code: 'USD', rate: newRateCents }],
      effectiveDate: effective,
    });
    expect(applied).toEqual({ success: true });

    const persisted = await context.db('service_prices')
      .where({
        tenant: context.tenantId,
        service_id: serviceId,
        currency_code: 'USD',
        effective_date: effective,
      });
    expect(persisted).toHaveLength(1);
    expect(Number(persisted[0].rate)).toBe(newRateCents);

    await materializeRecurringServicePeriods(context, contractLineId);
    const invoice = await invoiceCycle(effective, nextEnd);
    expect(invoice.subtotal).toBe(newRateCents);

    const items = await context.db('invoice_charges')
      .where('invoice_id', invoice.invoice_id)
      .select('*');
    expect(items).toHaveLength(1);
    expect(parseInt(items[0].net_amount)).toBe(newRateCents);
  }, 120000);

  it('applyServicePriceChange requires service:update', async () => {
    const { hasPermission } = await import('@alga-psa/auth/rbac');
    vi.mocked(hasPermission).mockResolvedValueOnce(false);

    const result = await applyServicePriceChange({
      serviceId: uuidv4(),
      prices: [{ currency_code: 'USD', rate: 100 }],
      effectiveDate: FEB_PERIOD,
    });
    expect('permissionError' in result).toBe(true);
  }, 30000);

  async function stampPriceBook(serviceId: string, rate: number, effectiveDate: string, bookId: string, currency = 'USD') {
    await context.db('service_prices').insert({
      tenant: context.tenantId,
      price_id: uuidv4(),
      service_id: serviceId,
      currency_code: currency,
      rate,
      effective_date: effectiveDate,
      display_order: 0,
      price_book_id: bookId,
    });
  }
  async function makeBook(name: string, effectiveDate: string): Promise<string> {
    const id = uuidv4();
    await context.db('catalog_price_books').insert({
      tenant: context.tenantId, price_book_id: id, name, effective_date: effectiveDate.slice(0, 10), status: 'scheduled',
    });
    return id;
  }

  it('shows the invoiced fixed amount for arrears periods on both sides of a price book date', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'Catalog endpoint billed in arrears', billing_method: 'fixed', default_rate: 10000,
    });
    const { contractLineId } = await createFixedPlanAssignment(context, serviceId, {
      planName: 'Catalog arrears', billingFrequency: 'monthly', billingTiming: 'arrears',
      baseRateCents: 10000, quantity: 1, startDate: JAN_START,
    });
    await linkMemberToCatalog(contractLineId);
    await setLineProvenance(context, contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, contractLineId);
    await stampPriceBook(serviceId, 12000, '2023-01-15', await makeBook('Mid-January', '2023-01-15'));

    const engine = new BillingEngine();
    const session = createFixedChargePreviewSession();
    const aprilStart = createTestDateISO({ year: 2023, month: 4, day: 1 });
    const started = await engine.previewFixedChargeAmountsForInvoiceWindow(context.clientId, FEB_START, MAR_START, session);
    const affected = await engine.previewFixedChargeAmountsForInvoiceWindow(context.clientId, MAR_START, aprilStart, session);
    const startedInvoice = await invoiceCycle(FEB_START, MAR_START);
    const affectedInvoice = await invoiceCycle(MAR_START, aprilStart);

    expect(startedInvoice.subtotal).toBe(10000);
    expect(affectedInvoice.subtotal).toBe(12000);
    expect(started.get(contractLineId)).toBe(startedInvoice.subtotal);
    expect(affected.get(contractLineId)).toBe(affectedInvoice.subtotal);
  });

  it('T9: a price book rate moves inherited lines from the first period on or after its date; custom and unreviewed lines stay', async () => {
    const inherited = await seedInheritedLine('T9 inherited', 10000, JAN_START);
    const custom = await seedInheritedLine('T9 custom', 10000, JAN_START);
    const unreviewed = await seedInheritedLine('T9 unreviewed', 10000, JAN_START);
    await setLineProvenance(context, custom.contractLineId, 'custom', 10000);
    await setLineProvenance(context, unreviewed.contractLineId, 'unreviewed', 10000);

    const book = await makeBook('2023-02', FEB_START);
    for (const item of [inherited, custom, unreviewed]) {
      await context.db('recurring_service_periods').insert({
        tenant: context.tenantId,
        record_id: uuidv4(),
        schedule_key: `pricebook-preview:${item.contractLineId}`,
        period_key: `period:${FEB_START}:${MAR_START}`,
        revision: 1,
        obligation_id: item.contractLineId,
        charge_family: 'fixed',
        cadence_owner: 'contract',
        due_position: 'arrears',
        lifecycle_state: 'generated',
        service_period_start: FEB_START,
        service_period_end: MAR_START,
        invoice_window_start: FEB_START,
        invoice_window_end: MAR_START,
        provenance_kind: 'generated',
        source_rule_version: '1.0.0',
      });
    }

    // The preview sorts the same three lines the way billing treats them.
    const preview = await previewCatalogPriceChanges(
      context.db, context.tenantId,
      [inherited, custom, unreviewed].map((item) => ({ serviceId: item.serviceId, currency: 'USD', newRateCents: 12000 })),
      FEB_PERIOD,
    );
    expect(preview.willChange.map((row) => row.contractLineId)).toEqual([inherited.contractLineId]);
    expect(preview.custom.map((row) => row.contractLineId)).toEqual([custom.contractLineId]);
    expect(preview.unreviewed.map((row) => row.contractLineId)).toEqual([unreviewed.contractLineId]);

    // Remove the isolated preview-period fixtures before invoice generation;
    // the billing path materializes its own recurring periods for each cycle.
    await context.db('recurring_service_periods')
      .where({ tenant: context.tenantId })
      .whereIn('schedule_key', [inherited, custom, unreviewed].map((item) => `pricebook-preview:${item.contractLineId}`))
      .del();

    // The preview consumed staged changes. Publication happens afterward and
    // is what makes the new rates visible to invoice generation.
    for (const item of [inherited, custom, unreviewed]) {
      await stampPriceBook(item.serviceId, 12000, FEB_START, book);
    }

    // Billing: January predates the price book; February is 12000 (inherited) + 10000 + 10000.
    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(30000);
    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(32000);

    // Provenance is never reclassified by a price book.
    const rows = await context.db('contract_lines')
      .where({ tenant: context.tenantId })
      .whereIn('contract_line_id', [inherited, custom, unreviewed].map((item) => item.contractLineId))
      .select('contract_line_id', 'rate_provenance');
    const byLine = new Map(rows.map((row: any) => [row.contract_line_id, row.rate_provenance]));
    expect(byLine.get(inherited.contractLineId)).toBe('inherited');
    expect(byLine.get(custom.contractLineId)).toBe('custom');
    expect(byLine.get(unreviewed.contractLineId)).toBe('unreviewed');
  });

  it('T10: an invoiced period stays fixed and preview continues to the first unbilled period', async () => {
    const item = await seedInheritedLine('T10 invoiced', 10000, JAN_START);
    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);
    const preview = await previewCatalogPriceChanges(
      context.db, context.tenantId,
      [{ serviceId: item.serviceId, currency: 'USD', newRateCents: 12000 }],
      JAN_START.slice(0, 10),
    );
    const impact = preview.willChange.find((row) => row.contractLineId === item.contractLineId);
    expect(impact).toMatchObject({ servicePeriodStart: FEB_START.slice(0, 10), servicePeriodEnd: MAR_START.slice(0, 10), currentRateCents: 10000, newRateCents: 12000 });
    const charges = await context.db('invoice_charges').where('invoice_id', january.invoice_id).select('net_amount');
    expect(parseInt(charges[0].net_amount)).toBe(10000);
    await stampPriceBook(item.serviceId, 12000, JAN_START, await makeBook('T10 next period', JAN_START));
    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(12000);
  });

  it('previews hourly and usage catalog rate impacts without inventing monthly revenue, then invoices the published rates', async () => {
    const hourlyService = await createTestService(context, {
      service_name: 'Pricebook hourly catalog rate', billing_method: 'hourly', default_rate: 10000,
    });
    const hourly = await createFixedPlanAssignment(context, hourlyService, {
      planName: 'Pricebook hourly line', billingFrequency: 'monthly', billingTiming: 'arrears',
      baseRateCents: 10000, quantity: 1, startDate: JAN_START,
    });
    const hourlyConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: hourly.contractLineId, service_id: hourlyService }).first('config_id');
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: hourly.contractLineId }).update({ contract_line_type: 'Hourly' });
    await context.db('contract_line_service_configuration').where({ tenant: context.tenantId, config_id: hourlyConfig.config_id }).update({ configuration_type: 'Hourly', custom_rate: null });
    await context.db('contract_line_service_hourly_configs').insert({ tenant: context.tenantId, config_id: hourlyConfig.config_id, hourly_rate: 0, minimum_billable_time: 0, round_up_to_nearest: 0 });
    await context.db('contract_line_service_hourly_config').insert({ tenant: context.tenantId, config_id: hourlyConfig.config_id, minimum_billable_time: 0, round_up_to_nearest: 0 });
    await context.db('user_type_rates').insert({ tenant: context.tenantId, config_id: hourlyConfig.config_id, user_type: 'technician', rate: 16000 });
    const ticketStatusId = (await context.db('statuses').where({ tenant: context.tenantId, status_type: 'ticket' }).first('status_id'))?.status_id;
    const ticketId = await context.createEntity('tickets', {
      title: 'Pricebook hourly activity', client_id: context.clientId, status_id: ticketStatusId,
      ticket_number: `PB-${uuidv4().slice(0, 8)}`, entered_by: context.userId,
      entered_at: '2023-02-15T09:00:00.000Z', updated_at: '2023-02-15T09:00:00.000Z',
    }, 'ticket_id');
    await context.db('time_entries').insert({
      tenant: context.tenantId, entry_id: uuidv4(), user_id: context.userId,
      start_time: '2023-02-15T10:00:00.000Z', end_time: '2023-02-15T11:00:00.000Z',
      work_timezone: 'UTC', work_date: '2023-02-15', work_item_id: ticketId, work_item_type: 'ticket',
      approval_status: 'APPROVED', service_id: hourlyService, billable_duration: 60,
    });

    const usageService = await createTestService(context, {
      service_name: 'Pricebook usage catalog rate', billing_method: 'usage', default_rate: 200,
    });
    const usage = await createFixedPlanAssignment(context, usageService, {
      planName: 'Pricebook usage line', billingFrequency: 'monthly', billingTiming: 'arrears',
      baseRateCents: 200, quantity: 1, startDate: JAN_START,
    });
    const usageConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: usage.contractLineId, service_id: usageService }).first('config_id');
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: usage.contractLineId }).update({ contract_line_type: 'Usage' });
    await context.db('contract_line_service_configuration').where({ tenant: context.tenantId, config_id: usageConfig.config_id }).update({ configuration_type: 'Usage', custom_rate: null });
    await context.db('contract_line_service_usage_config').insert({
      tenant: context.tenantId, config_id: usageConfig.config_id, unit_of_measure: 'unit',
      enable_tiered_pricing: false, minimum_usage: 0, base_rate: null,
    });
    await context.db('usage_tracking').insert({
      tenant: context.tenantId, usage_id: uuidv4(), client_id: context.clientId, service_id: usageService,
      usage_date: '2023-02-15', quantity: 4,
    });

    const overrideService = await createTestService(context, {
      service_name: 'Pricebook hourly override', billing_method: 'hourly', default_rate: 9000,
    });
    const override = await createFixedPlanAssignment(context, overrideService, {
      planName: 'Pricebook hourly override line', billingFrequency: 'monthly', billingTiming: 'arrears',
      baseRateCents: 9000, quantity: 1, startDate: JAN_START,
    });
    const overrideConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: override.contractLineId, service_id: overrideService }).first('config_id');
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: override.contractLineId }).update({ contract_line_type: 'Hourly' });
    await context.db('contract_line_service_configuration').where({ tenant: context.tenantId, config_id: overrideConfig.config_id }).update({ configuration_type: 'Hourly', custom_rate: 15000 });
    await context.db('contract_line_service_hourly_configs').insert({ tenant: context.tenantId, config_id: overrideConfig.config_id, hourly_rate: 17500, minimum_billable_time: 0, round_up_to_nearest: 0 });
    await context.db('contract_line_service_hourly_config').insert({ tenant: context.tenantId, config_id: overrideConfig.config_id, minimum_billable_time: 0, round_up_to_nearest: 0 });
    await context.db('time_entries').insert({
      tenant: context.tenantId, entry_id: uuidv4(), user_id: context.userId,
      start_time: '2023-02-16T10:00:00.000Z', end_time: '2023-02-16T11:00:00.000Z',
      work_timezone: 'UTC', work_date: '2023-02-16', work_item_id: ticketId, work_item_type: 'ticket',
      approval_status: 'APPROVED', service_id: overrideService, billable_duration: 60,
    });

    const tieredService = await createTestService(context, {
      service_name: 'Pricebook usage tiered rate', billing_method: 'usage', default_rate: 200,
    });
    const tiered = await createFixedPlanAssignment(context, tieredService, {
      planName: 'Pricebook usage tiered line', billingFrequency: 'monthly', billingTiming: 'arrears',
      baseRateCents: 200, quantity: 1, startDate: JAN_START,
    });
    const tieredConfig = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: tiered.contractLineId, service_id: tieredService }).first('config_id');
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: tiered.contractLineId }).update({ contract_line_type: 'Usage' });
    await context.db('contract_line_service_configuration').where({ tenant: context.tenantId, config_id: tieredConfig.config_id }).update({ configuration_type: 'Usage', custom_rate: null });
    await context.db('contract_line_service_usage_config').insert({
      tenant: context.tenantId, config_id: tieredConfig.config_id, unit_of_measure: 'unit',
      enable_tiered_pricing: true, minimum_usage: 0, base_rate: null,
    });
    await context.db('contract_line_service_rate_tiers').insert({
      tenant: context.tenantId, config_id: tieredConfig.config_id, min_quantity: 0, max_quantity: 10, rate: 150,
    });
    await context.db('usage_tracking').insert({
      tenant: context.tenantId, usage_id: uuidv4(), client_id: context.clientId, service_id: tieredService,
      usage_date: '2023-02-15', quantity: 4,
    });

    await materializeRecurringServicePeriods(context, hourly.contractLineId);
    await materializeRecurringServicePeriods(context, usage.contractLineId);
    await materializeRecurringServicePeriods(context, override.contractLineId);
    await materializeRecurringServicePeriods(context, tiered.contractLineId);

    const proposed = [
      { serviceId: hourlyService, currency: 'USD', newRateCents: 12000 },
      { serviceId: usageService, currency: 'USD', newRateCents: 300 },
      { serviceId: overrideService, currency: 'USD', newRateCents: 11000 },
      { serviceId: tieredService, currency: 'USD', newRateCents: 300 },
    ];
    const preview = await previewCatalogPriceChanges(context.db, context.tenantId, proposed, FEB_START.slice(0, 10));
    const hourlyImpact = preview.willChange.find((row) => row.contractLineId === hourly.contractLineId);
    const usageImpact = preview.willChange.find((row) => row.contractLineId === usage.contractLineId);
    if (!hourlyImpact || !usageImpact) throw new Error(`metered preview: ${JSON.stringify(preview)}`);
    expect(hourlyImpact?.rateImpacts).toEqual([{ serviceId: hourlyService, rateUnit: 'hour', currentRateCents: 10000, newRateCents: 12000, rateSource: 'catalog rate', userTypeRates: [{ userType: 'technician', rateCents: 16000 }] }]);
    expect(usageImpact?.rateImpacts).toEqual([{ serviceId: usageService, rateUnit: 'unit', currentRateCents: 200, newRateCents: 300, rateSource: 'catalog rate' }]);
    expect(hourlyImpact?.reason).toContain('No invoice amount is estimated because activity quantities are applied during invoice generation');
    expect(usageImpact?.reason).toContain('2023-02-01 through 2023-03-01');
    const overrideImpact = preview.custom.find((row) => row.contractLineId === override.contractLineId);
    expect(overrideImpact?.rateImpacts).toEqual([{ serviceId: overrideService, rateUnit: 'hour', currentRateCents: 17500, newRateCents: 17500, rateSource: 'contract override' }]);
    const tieredImpact = preview.custom.find((row) => row.contractLineId === tiered.contractLineId);
    expect(tieredImpact?.rateImpacts).toEqual([{ serviceId: tieredService, rateUnit: 'unit', currentRateCents: null, newRateCents: null, rateSource: 'configured usage tiers', tierRates: [{ minQuantity: 0, maxQuantity: 10, rateCents: 150 }] }]);
    expect(preview.totalMonthlyDeltaByCurrency).toEqual({});

    const book = await makeBook('Metered rate update', FEB_START);
    await stampPriceBook(hourlyService, 12000, FEB_START, book);
    await stampPriceBook(usageService, 300, FEB_START, book);
    await stampPriceBook(overrideService, 11000, FEB_START, book);
    await stampPriceBook(tieredService, 300, FEB_START, book);
    const aprilStart = createTestDateISO({ year: 2023, month: 4, day: 1 });
    const invoice = await invoiceCycle(MAR_START, aprilStart);
    if (!('invoice_id' in invoice)) throw new Error(`metered invoice: ${JSON.stringify(invoice)}`);
    const charges = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: invoice.invoice_id }).select('description', 'quantity', 'unit_price', 'net_amount');
    const hourlyCharge = charges.find((charge: any) => charge.description?.includes('Pricebook hourly catalog rate'));
    const usageCharge = charges.find((charge: any) => charge.description?.includes('Pricebook usage catalog rate'));
    expect([Number(hourlyCharge?.quantity), Number(hourlyCharge?.unit_price), Number(hourlyCharge?.net_amount)]).toEqual([1, 12000, 12000]);
    expect([Number(usageCharge?.quantity), Number(usageCharge?.unit_price), Number(usageCharge?.net_amount)]).toEqual([4, 300, 1200]);
    const overrideCharge = charges.find((charge: any) => charge.description?.includes('Pricebook hourly override'));
    const tieredCharge = charges.find((charge: any) => charge.description?.includes('Pricebook usage tiered rate'));
    expect([Number(overrideCharge?.quantity), Number(overrideCharge?.unit_price), Number(overrideCharge?.net_amount)]).toEqual([1, 17500, 17500]);
    // Tiered usage persists the blended invoice unit price, while the report
    // carries the actual configured tier rate and quantity behind the amount.
    expect([Number(tieredCharge?.quantity), Number(tieredCharge?.unit_price), Number(tieredCharge?.net_amount)]).toEqual([4, 300, 600]);

    // Invoice-backed reconciliation: the saved preview's affected period and
    // unit rates equal the persisted invoice detail, not just the charge totals.
    const hourlyDetail = await context.db('invoice_charge_details')
      .where({ tenant: context.tenantId, config_id: hourlyConfig.config_id }).first();
    const usageDetail = await context.db('invoice_charge_details')
      .where({ tenant: context.tenantId, config_id: usageConfig.config_id }).first();
    expect(new Date(hourlyDetail.service_period_start).toISOString().slice(0, 10)).toBe('2023-02-01');
    // Invoice detail rows persist an inclusive period end (Feb 28), while the
    // recurring period is half-open through Mar 1.
    expect(new Date(hourlyDetail.service_period_end).toISOString().slice(0, 10)).toBe('2023-02-28');
    expect(new Date(usageDetail.service_period_start).toISOString().slice(0, 10)).toBe('2023-02-01');
    expect(new Date(usageDetail.service_period_end).toISOString().slice(0, 10)).toBe('2023-02-28');
    expect(Number(hourlyDetail.rate)).toBe(hourlyImpact!.rateImpacts![0].newRateCents);
    expect(Number(usageDetail.rate)).toBe(usageImpact!.rateImpacts![0].newRateCents);

    // A retirement marker is the latest effective row, not a filter that lets
    // the previous rate through. Started March periods above retained their
    // catalog amount; new April activity must not bill the retired mirror.
    await context.db('user_type_rates').where({ tenant: context.tenantId, config_id: hourlyConfig.config_id }).del();
    const mayStart = createTestDateISO({ year: 2023, month: 5, day: 1 });
    await context.db('time_entries').insert({
      tenant: context.tenantId, entry_id: uuidv4(), user_id: context.userId,
      start_time: '2023-04-15T10:00:00.000Z', end_time: '2023-04-15T11:00:00.000Z',
      work_timezone: 'UTC', work_date: '2023-04-15', work_item_id: ticketId, work_item_type: 'ticket',
      approval_status: 'APPROVED', service_id: hourlyService, billable_duration: 60,
    });
    await context.db('usage_tracking').insert({
      tenant: context.tenantId, usage_id: uuidv4(), client_id: context.clientId, service_id: usageService,
      usage_date: '2023-04-15', quantity: 4,
    });
    await context.db('service_prices').insert([
      { tenant: context.tenantId, price_id: uuidv4(), service_id: hourlyService, currency_code: 'USD', rate: 12000, effective_date: '2023-04-01', display_order: 0, is_retired: true },
      { tenant: context.tenantId, price_id: uuidv4(), service_id: usageService, currency_code: 'USD', rate: 300, effective_date: '2023-04-01', display_order: 0, is_retired: true },
    ]);
    const priorMeteredCharges = await context.db('invoice_charges').where({ tenant: context.tenantId })
      .whereIn('service_id', [hourlyService, usageService]);
    const retiredApril = await invoiceCycle(aprilStart, mayStart);
    expect('invoice_id' in retiredApril).toBe(false);
    expect(JSON.stringify(retiredApril)).toMatch(/rate|price|unresolved/i);
    expect(await context.db('invoice_charges').where({ tenant: context.tenantId })
      .whereIn('service_id', [hourlyService, usageService])).toEqual(priorMeteredCharges);
  }, 120000);

  it('previews and bills the next price book period when it starts at the prior invoice period end', async () => {
    const item = await seedInheritedLine('Price book after a billed period', 10000, JAN_START);
    await materializeRecurringServicePeriods(context, item.contractLineId);
    const january = await invoiceCycle(JAN_START, FEB_START);
    expect(january.subtotal).toBe(10000);

    const preview = await previewCatalogPriceChanges(
      context.db, context.tenantId,
      [{ serviceId: item.serviceId, currency: 'USD', newRateCents: 12000 }],
      FEB_PERIOD,
    );
    expect(preview.excluded).toHaveLength(0);
    expect(preview.willChange).toEqual([expect.objectContaining({
      contractLineId: item.contractLineId,
      servicePeriodStart: FEB_PERIOD,
      currentRateCents: 10000,
      newRateCents: 12000,
    })]);

    const book = await makeBook('After January invoice', FEB_START);
    await stampPriceBook(item.serviceId, 12000, FEB_START, book);
    const february = await invoiceCycle(FEB_START, MAR_START);
    expect(february.subtotal).toBe(12000);
  });

  it('T11: previewCatalogPriceChanges with one change equals previewServicePriceChange', async () => {
    const a = await seedInheritedLine('T11 a', 10000, JAN_START);
    const b = await seedInheritedLine('T11 b', 10000, JAN_START);
    await setLineProvenance(context, b.contractLineId, 'custom', 10000);

    const single = await previewServicePriceChange(a.serviceId, 12500, FEB_PERIOD, 'USD');
    if (!('willChange' in single)) throw new Error(JSON.stringify(single));
    const core = await previewCatalogPriceChanges(
      context.db, context.tenantId, [{ serviceId: a.serviceId, currency: 'USD', newRateCents: 12500 }], FEB_PERIOD,
    );
    const strip = (rows: any[]) => rows.map(({ serviceIds: _ignored, ...row }) => row);
    expect(single.willChange).toEqual(strip(core.willChange));
    expect(single.custom).toEqual(strip(core.custom));
    expect(single.unreviewed).toEqual(strip(core.unreviewed));
    expect(single.excluded).toEqual(strip(core.excluded));
    expect(single.totalMonthlyDeltaCents).toBe(core.totalMonthlyDeltaByCurrency.USD ?? 0);
    expect(single.willChange).toHaveLength(1);
    expect(single.willChange[0]).toMatchObject({ currentRateCents: 10000, newRateCents: 12500, deltaCents: 2500 });
  });

  it('T11b: a line using two changed services gets one combined row', async () => {
    const first = await seedInheritedLine('T11 combined', 10000, JAN_START);
    const secondService = await createTestService(context, { service_name: 'T11 second member', billing_method: 'fixed', default_rate: 4000 });
    await addServiceToFixedPlan(context, first.contractLineId, secondService, { quantity: 1 });
    await linkMemberToCatalog(first.contractLineId);
    await setLineProvenance(context, first.contractLineId, 'inherited');

    const core = await previewCatalogPriceChanges(
      context.db, context.tenantId,
      [
        { serviceId: first.serviceId, currency: 'USD', newRateCents: 11000 },
        { serviceId: secondService, currency: 'USD', newRateCents: 5000 },
      ],
      FEB_PERIOD,
    );
    const rows = [...core.willChange, ...core.custom, ...core.unreviewed, ...core.excluded]
      .filter((row) => row.contractLineId === first.contractLineId);
    expect(rows).toHaveLength(1);
    expect(rows[0].serviceIds.sort()).toEqual([first.serviceId, secondService].sort());
    expect(rows[0].deltaCents).toBe(2000);
  });

  it('T11c: a contract in a currency the price book does not price is excluded with the reason', async () => {
    const item = await seedInheritedLine('T11 cad only', 10000, JAN_START);
    const core = await previewCatalogPriceChanges(
      context.db, context.tenantId, [{ serviceId: item.serviceId, currency: 'CAD', newRateCents: 12000 }], FEB_PERIOD,
    );
    const row = core.excluded.find((r) => r.contractLineId === item.contractLineId);
    expect(row?.reason).toBe('Bills in USD; this price book has no USD price for T11 cad only.');
  });

  it('treats provisional default_rate on a pricebook-created product as unresolved before effective date and in unpriced currencies', async () => {
    const tenant = context.tenantId;
    await context.db('default_billing_settings')
      .insert({ tenant, default_currency_code: 'CAD' })
      .onConflict('tenant')
      .merge({ default_currency_code: 'CAD' });

    // Seed a product created by a future pricebook import, carrying a provisional default_rate mirror.
    const futureBookId = await makeBook('Future product book', '2023-03-01');
    const productId = await createTestService(context, {
      service_name: 'Imported Future Product',
      billing_method: 'fixed',
      default_rate: 4500,
      seedServicePrice: false,
    });
    await context.db('service_catalog')
      .where({ tenant, service_id: productId })
      .update({ item_kind: 'product', default_rate: 4500 });
    const migrationJobId = uuidv4();
    const stagedId = uuidv4();
    await context.db('migration_jobs').insert({
      tenant,
      price_book_id: futureBookId,
      migration_job_id: migrationJobId,
      owner_user_id: context.userId,
      source_file_name: 'products.csv',
      package_sha256: 'b'.repeat(64),
      state: 'completed',
      created_at: '2023-01-01',
    });
    await context.db('migration_staged_records').insert({
      tenant,
      migration_job_id: migrationJobId,
      migration_staged_record_id: stagedId,
      entity_type: 'products',
      package_record_id: 'prod-1',
      source_record_id: 'row-1',
      namespace: 'pricebook-product',
      payload: '{}',
    });
    await context.db('migration_record_outcomes').insert({
      tenant,
      migration_job_id: migrationJobId,
      migration_staged_record_id: stagedId,
      action: 'created',
      attempt: 1,
      target_entity_type: 'product',
      target_entity_id: productId,
      created_at: '2023-01-01',
    });
    // Future CAD price takes effect 2023-03-01; EUR price exists already on 2023-01-01.
    await stampPriceBook(productId, 6000, '2023-03-01', futureBookId, 'CAD');
    const eurBookId = await makeBook('EUR-only product book', '2023-01-01');
    await stampPriceBook(productId, 5200, '2023-01-01', eurBookId, 'EUR');

    const { contractLineId, contractId } = await createFixedPlanAssignment(context, productId, {
      planName: 'Recurring Product CAD Line',
      billingFrequency: 'monthly',
      baseRateCents: 0,
      quantity: 2,
      startDate: JAN_START,
      billingTiming: 'advance',
    });
    await context.db('contracts').where({ tenant, contract_id: contractId }).update({ currency_code: 'CAD' });
    await context.db('clients').where({ tenant, client_id: context.clientId }).update({ default_currency_code: 'CAD' });
    const cfg = await context.db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: contractLineId, service_id: productId })
      .first('config_id');
    await context.db('contract_line_service_configuration')
      .where({ tenant, config_id: cfg.config_id })
      .update({ custom_rate: null, quantity: 2 });
    await context.db('contract_line_services')
      .where({ tenant, contract_line_id: contractLineId, service_id: productId })
      .update({ custom_rate: null, quantity: 2 });
    await context.db('contract_line_service_fixed_config')
      .where({ tenant, config_id: cfg.config_id })
      .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
    await setLineProvenance(context, contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, contractLineId);

    // 1. Before future CAD book takes effect (Feb 2023, while EUR exists and default_rate=4500):
    //    preview reports currentRateCents: null, and BillingEngine treats the product as unresolved.
    const febPreview = await previewCatalogPriceChanges(
      context.db,
      tenant,
      [{ serviceId: productId, currency: 'CAD', newRateCents: 6000 }],
      FEB_PERIOD,
    );
    expect(febPreview.willChange).toContainEqual(expect.objectContaining({
      contractLineId,
      currency: 'CAD',
      currentRateCents: null,
      newRateCents: 12000,
    }));
    const febCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: FEB_START,
      period_start_date: FEB_START,
      period_end_date: MAR_START,
    }, 'billing_cycle_id');
    await expect(generateInvoiceForCycle(febCycleId)).rejects.toThrow(/Missing pricing.*CAD/i);

    // 2. Also verify when no EUR price exists at all (only future CAD book + provisional default_rate):
    //    still unresolved in Feb under configured tenant default CAD.
    await context.db('service_prices').where({ tenant, service_id: productId, currency_code: 'EUR' }).del();
    const febNoOtherCurrencyPreview = await previewCatalogPriceChanges(
      context.db,
      tenant,
      [{ serviceId: productId, currency: 'CAD', newRateCents: 6000 }],
      FEB_PERIOD,
    );
    expect(febNoOtherCurrencyPreview.willChange).toContainEqual(expect.objectContaining({
      contractLineId,
      currency: 'CAD',
      currentRateCents: null,
      newRateCents: 12000,
    }));
    await expect(generateInvoiceForCycle(febCycleId)).rejects.toThrow(/Missing pricing.*CAD/i);

    // 3. Control A: once the future CAD price book takes effect (Mar 2023), billing resolves 2 × 6000 = 12000.
    const aprStart = createTestDateISO({ year: 2023, month: 4, day: 1 });
    const marInvoice = await invoiceCycle(MAR_START, aprStart);
    expect(marInvoice).toMatchObject({ subtotal: 12000, currencyCode: 'CAD' });

    // 4. Control B: a genuine legacy product (not created by a pricebook import) resolves its published rate cleanly.
    const legacyProductId = await createTestService(context, {
      service_name: 'Genuine Legacy Product',
      billing_method: 'fixed',
      default_rate: 3000,
      seedServicePrice: false,
    });
    await context.db('service_catalog')
      .where({ tenant, service_id: legacyProductId })
      .update({ item_kind: 'product', default_rate: 3000 });
    await updateCatalogPrice(context, legacyProductId, { currency: 'CAD', rateCents: 3000, effectiveDate: '1970-01-01' });
    const legacyClientId = await createClient(context.db, tenant, 'Legacy Product Control Client');
    await context.db('clients').where({ tenant, client_id: legacyClientId }).update({ default_currency_code: 'CAD' });
    await setupClientTaxConfiguration(context, {
      clientId: legacyClientId,
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY State Tax',
      startDate: '2020-01-01T00:00:00.000Z',
      taxPercentage: 0,
    });
    const legacyLine = await createFixedPlanAssignment(context, legacyProductId, {
      clientId: legacyClientId,
      planName: 'Legacy Product Line',
      billingFrequency: 'monthly',
      baseRateCents: 0,
      quantity: 2,
      startDate: JAN_START,
      billingTiming: 'advance',
    });
    await context.db('contracts').where({ tenant, contract_id: legacyLine.contractId }).update({ currency_code: 'CAD' });
    const legacyCfg = await context.db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: legacyLine.contractLineId, service_id: legacyProductId })
      .first('config_id');
    await context.db('contract_line_service_configuration')
      .where({ tenant, config_id: legacyCfg.config_id })
      .update({ custom_rate: null, quantity: 2 });
    await context.db('contract_line_services')
      .where({ tenant, contract_line_id: legacyLine.contractLineId, service_id: legacyProductId })
      .update({ custom_rate: null, quantity: 2 });
    await context.db('contract_line_service_fixed_config')
      .where({ tenant, config_id: legacyCfg.config_id })
      .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
    await setLineProvenance(context, legacyLine.contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, legacyLine.contractLineId);
    const legacyCycleId = await context.createEntity('client_billing_cycles', {
      client_id: legacyClientId,
      billing_cycle: 'monthly',
      effective_date: FEB_START,
      period_start_date: FEB_START,
      period_end_date: MAR_START,
    }, 'billing_cycle_id');
    const legacyInvoice = await generateInvoiceForCycle(legacyCycleId);
    expect(legacyInvoice).toMatchObject({ subtotal: 6000, currencyCode: 'CAD' });
  });

  it('scopes materialized recurring_service_periods per client assignment and prorates mid-period assignment starts to match invoices', async () => {
    const tenant = context.tenantId;
    // Part 1: Shared contract assigned to two active clients with different monthly billing anchors.
    const shared = await seedInheritedLine('Shared Multi-Client Service', 10000, JAN_START);
    const secondClientId = await createClient(context.db, tenant, 'Anchor-15 Shared Contract Client');
    await context.db('clients').where({ tenant, client_id: secondClientId }).update({
      billing_cycle: 'monthly',
      default_currency_code: 'USD',
    });
    await context.db('client_billing_settings')
      .insert({
        tenant,
        client_id: context.clientId,
        billing_cycle_anchor_day_of_month: 1,
        zero_dollar_invoice_handling: 'normal',
        suppress_zero_dollar_invoices: false,
        enable_credit_expiration: false,
      })
      .onConflict(['tenant', 'client_id'])
      .merge({ billing_cycle_anchor_day_of_month: 1 });
    await context.db('client_billing_settings')
      .insert({
        tenant,
        client_id: secondClientId,
        billing_cycle_anchor_day_of_month: 15,
        zero_dollar_invoice_handling: 'normal',
        suppress_zero_dollar_invoices: false,
        enable_credit_expiration: false,
      })
      .onConflict(['tenant', 'client_id'])
      .merge({ billing_cycle_anchor_day_of_month: 15 });
    await context.db('client_contracts').insert({
      tenant,
      client_contract_id: uuidv4(),
      client_id: secondClientId,
      contract_id: shared.contractId,
      start_date: '2023-01-15',
      end_date: null,
      is_active: true,
    });
    // Materialize recurring_service_periods for the first (owner) client only.
    await materializeRecurringServicePeriods(context, shared.contractLineId);

    const sharedPreview = await previewCatalogPriceChanges(
      context.db,
      tenant,
      [{ serviceId: shared.serviceId, currency: 'USD', newRateCents: 14000 }],
      FEB_PERIOD,
    );
    const firstClientRow = sharedPreview.willChange.find(
      (row) => row.contractLineId === shared.contractLineId && row.clientId === context.clientId,
    );
    const secondClientRow = sharedPreview.willChange.find(
      (row) => row.contractLineId === shared.contractLineId && row.clientId === secondClientId,
    );
    expect(firstClientRow).toMatchObject({
      servicePeriodStart: '2023-02-01',
      servicePeriodEnd: '2023-03-01',
      currentRateCents: 10000,
      newRateCents: 14000,
      deltaCents: 4000,
    });
    expect(secondClientRow).toMatchObject({
      servicePeriodStart: '2023-02-15',
      servicePeriodEnd: '2023-03-15',
      currentRateCents: 10000,
      newRateCents: 14000,
      deltaCents: 4000,
    });

    // Part 2: Mid-period assignment start on a prorated line (monthly anchor day 1, assignment starts 2023-02-15).
    const proratedClientId = await createClient(context.db, tenant, 'Mid-Period Start Prorated Client');
    await context.db('clients').where({ tenant, client_id: proratedClientId }).update({
      billing_cycle: 'monthly',
      default_currency_code: 'USD',
    });
    await context.db('client_billing_settings')
      .insert({
        tenant,
        client_id: proratedClientId,
        billing_cycle_anchor_day_of_month: 1,
        zero_dollar_invoice_handling: 'normal',
        suppress_zero_dollar_invoices: false,
        enable_credit_expiration: false,
      })
      .onConflict(['tenant', 'client_id'])
      .merge({ billing_cycle_anchor_day_of_month: 1 });
    await setupClientTaxConfiguration(context, {
      clientId: proratedClientId,
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY State Tax',
      startDate: '2020-01-01T00:00:00.000Z',
      taxPercentage: 0,
    });

    const proratedServiceId = await createTestService(context, {
      service_name: 'Mid-Period Prorated Service',
      billing_method: 'fixed',
      default_rate: 10000,
      seedServicePrice: false,
    });
    await updateCatalogPrice(context, proratedServiceId, { currency: 'USD', rateCents: 10000, effectiveDate: '1970-01-01' });
    const prorated = await createFixedPlanAssignment(context, proratedServiceId, {
      clientId: proratedClientId,
      planName: 'Mid-Period Prorated Plan',
      billingFrequency: 'monthly',
      baseRateCents: 10000,
      quantity: 1,
      startDate: '2023-02-15',
      billingTiming: 'advance',
    });
    await context.db('contract_lines')
      .where({ tenant, contract_line_id: prorated.contractLineId })
      .update({ enable_proration: true });
    await linkMemberToCatalog(prorated.contractLineId);
    await setLineProvenance(context, prorated.contractLineId, 'inherited');
    await materializeRecurringServicePeriods(context, prorated.contractLineId);

    // 14 of 28 February days (2023-02-15 through 2023-03-01) -> 50% proration: 10000 -> 5000, 14000 -> 7000, delta +2000.
    const proratedPreview = await previewCatalogPriceChanges(
      context.db,
      tenant,
      [{ serviceId: proratedServiceId, currency: 'USD', newRateCents: 14000 }],
      FEB_PERIOD,
    );
    const proratedRow = proratedPreview.willChange.find((row) => row.contractLineId === prorated.contractLineId);
    expect(proratedRow).toMatchObject({
      clientId: proratedClientId,
      servicePeriodStart: '2023-02-15',
      servicePeriodEnd: '2023-03-01',
      currentRateCents: 5000,
      newRateCents: 7000,
      deltaCents: 2000,
    });

    // Publish the 14000 price book effective 2023-02-01 and verify exact agreement with invoice_charge_details.
    const proratedBook = await makeBook('Mid-Period Proration Book', FEB_START);
    await stampPriceBook(proratedServiceId, 14000, FEB_START, proratedBook, 'USD');
    const proratedCycleId = await context.createEntity('client_billing_cycles', {
      client_id: proratedClientId,
      billing_cycle: 'monthly',
      effective_date: FEB_START,
      period_start_date: FEB_START,
      period_end_date: MAR_START,
    }, 'billing_cycle_id');
    const proratedInvoice = await generateInvoiceForCycle(proratedCycleId);
    if (!proratedInvoice || !('invoice_id' in proratedInvoice)) {
      throw new Error(`prorated invoice failed: ${JSON.stringify(proratedInvoice)}`);
    }
    expect(proratedInvoice.subtotal).toBe(proratedRow!.newRateCents);
    const proratedCfg = await context.db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: prorated.contractLineId, service_id: proratedServiceId })
      .first('config_id');
    const detail = await context.db('invoice_charge_details')
      .where({ tenant, config_id: proratedCfg.config_id })
      .first();
    expect(detail).toBeDefined();
    expect(new Date(detail.service_period_start).toISOString().slice(0, 10)).toBe('2023-02-15');
    // Persisted detail end is inclusive (2023-02-28) for the half-open [2023-02-15, 2023-03-01) window.
    expect(new Date(detail.service_period_end).toISOString().slice(0, 10)).toBe('2023-02-28');
    expect(Number(detail.rate)).toBe(proratedRow!.newRateCents);
    const charge = await context.db('invoice_charges')
      .where({ tenant, invoice_id: proratedInvoice.invoice_id, item_id: detail.item_id })
      .first();
    expect(Number(charge.net_amount)).toBe(proratedRow!.newRateCents);
  });

  it('Item 3: unconfigured tenant falls back to DEFAULT_BILLING_CURRENCY (USD) for legacy invoicing, preview, and quotes while keeping foreign, retired, and pricebook-created guards', async () => {
    await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .del();
    expect(await context.db('default_billing_settings')
      .where({ tenant: context.tenantId })
      .first('default_currency_code')).toBeFalsy();

    await context.db('client_billing_settings')
      .insert({
        tenant: context.tenantId,
        client_id: context.clientId,
        zero_dollar_invoice_handling: 'normal',
        suppress_zero_dollar_invoices: false,
        enable_credit_expiration: false,
      })
      .onConflict(['tenant', 'client_id'])
      .merge({ zero_dollar_invoice_handling: 'normal' });

    const legacyServiceId = await createTestService(context, {
      service_name: 'Unconfigured Tenant Legacy USD',
      billing_method: 'fixed',
      default_rate: 800,
      seedServicePrice: false,
    });
    expect(await context.db('service_prices').where({ tenant: context.tenantId, service_id: legacyServiceId })).toHaveLength(0);

    // 1. Explicit USD contract on unconfigured tenant resolves legacy default_rate via DEFAULT_BILLING_CURRENCY ('USD')
    const usdClientId = await createClient(context.db, context.tenantId, 'Unconfigured Tenant USD Client');
    await context.db('clients').where({ tenant: context.tenantId, client_id: usdClientId }).update({ default_currency_code: 'USD' });
    await setupClientTaxConfiguration(context, {
      clientId: usdClientId, regionCode: 'US-NY', regionName: 'New York',
      description: 'NY State Tax', startDate: '2020-01-01T00:00:00.000Z', taxPercentage: 0,
    });
    const usdLine = await createFixedPlanAssignment(context, legacyServiceId, {
      planName: 'Explicit USD legacy line',
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
      clientId: usdClientId,
    });
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: usdLine.contractId })
      .update({ currency_code: 'USD', is_active: true });

    // 2. Foreign-currency CAD contract on second client (must still refuse untagged legacy default_rate)
    const cadClientId = await createClient(context.db, context.tenantId, 'Unconfigured Tenant CAD Client');
    await context.db('clients').where({ tenant: context.tenantId, client_id: cadClientId }).update({ default_currency_code: 'CAD' });
    await setupClientTaxConfiguration(context, {
      clientId: cadClientId, regionCode: 'US-NY', regionName: 'New York',
      description: 'NY State Tax', startDate: '2020-01-01T00:00:00.000Z', taxPercentage: 0,
    });
    const cadLine = await createFixedPlanAssignment(context, legacyServiceId, {
      planName: 'Foreign CAD legacy line',
      baseRateCents: 800,
      quantity: 1,
      startDate: '2023-01-01',
      billingTiming: 'advance',
      clientId: cadClientId,
    });
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: cadLine.contractId })
      .update({ currency_code: 'CAD', is_active: true });

    for (const cid of [usdClientId, cadClientId]) {
      await context.db('client_billing_settings')
        .insert({
          tenant: context.tenantId,
          client_id: cid,
          zero_dollar_invoice_handling: 'normal',
          suppress_zero_dollar_invoices: false,
          enable_credit_expiration: false,
        })
        .onConflict(['tenant', 'client_id'])
        .merge({ zero_dollar_invoice_handling: 'normal' });
    }

    for (const line of [usdLine, cadLine]) {
      const cfg = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: line.contractLineId, service_id: legacyServiceId })
        .first('config_id');
      await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: cfg.config_id })
        .update({ base_rate: null, base_rate_basis: null, pricing_basis: 'bundle', rate_provenance: 'inherited' });
      await context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_line_id: line.contractLineId })
        .update({ custom_rate: null, rate_provenance: 'inherited' });
      await materializeRecurringServicePeriods(context, line.contractLineId);
    }

    // Preview-to-invoice parity for USD line on unconfigured tenant
    const usdPreview = await previewCatalogPriceChanges(
      context.db,
      context.tenantId,
      [{ serviceId: legacyServiceId, currency: 'USD', newRateCents: 1200 }],
      '2023-01-01',
    );
    expect(usdPreview.willChange.find((row) => row.contractLineId === usdLine.contractLineId)).toMatchObject({
      currency: 'USD',
      currentRateCents: 800,
      newRateCents: 1200,
      deltaCents: 400,
    });

    const cycleFor = async (clientId: string) =>
      context.createEntity('client_billing_cycles', {
        client_id: clientId,
        billing_cycle: 'monthly',
        effective_date: '2023-01-01',
        period_start_date: '2023-01-01',
        period_end_date: '2023-02-01',
      }, 'billing_cycle_id');

    const usdInvoice = await generateInvoiceForCycle(await cycleFor(usdClientId));
    expect(usdInvoice).toMatchObject({ subtotal: 800, currencyCode: 'USD' });

    const cadInvoice = await generateInvoiceForCycle(await cycleFor(cadClientId));
    expect(cadInvoice).toMatchObject({
      messageKey: 'msp/invoicing:manualInvoices.errors.FIXED_LINE_RATE_UNRESOLVED',
    });

    // Quote picker & QuoteItem.create on unconfigured tenant
    const retiredServiceId = await createTestService(context, {
      service_name: 'Unconfigured Tenant Retired USD',
      billing_method: 'fixed',
      default_rate: 900,
      seedServicePrice: false,
    });
    await context.db('service_prices').insert({
      price_id: uuidv4(),
      tenant: context.tenantId,
      service_id: retiredServiceId,
      currency_code: 'USD',
      rate: 900,
      effective_date: '2020-01-01',
      display_order: 0,
      is_retired: true,
    });

    const { searchServiceCatalogForPicker } = await import('@alga-psa/billing/actions/serviceActions');
    const Quote = (await import('@alga-psa/billing/models/quote')).default;
    const QuoteItem = (await import('@alga-psa/billing/models/quoteItem')).default;

    const usdPicker = await searchServiceCatalogForPicker({ search: 'Unconfigured Tenant', currency_code: 'USD' });
    expect(usdPicker.items.find((item) => item.service_id === legacyServiceId)?.currency_rate).toBe(800);
    expect(usdPicker.items.find((item) => item.service_id === retiredServiceId)?.currency_rate).toBeNull();

    const cadPicker = await searchServiceCatalogForPicker({ search: 'Unconfigured Tenant Legacy USD', currency_code: 'CAD' });
    expect(cadPicker.items.find((item) => item.service_id === legacyServiceId)?.currency_rate).toBeNull();

    const usdQuote = await Quote.create(context.db, context.tenantId, {
      client_id: usdClientId,
      title: 'Unconfigured tenant USD quote',
      quote_date: new Date().toISOString(),
      valid_until: new Date(Date.now() + 86_400_000).toISOString(),
      currency_code: 'USD',
      subtotal: 0, discount_total: 0, tax: 0, total_amount: 0, is_template: false,
    } as any);
    const cadQuote = await Quote.create(context.db, context.tenantId, {
      client_id: cadClientId,
      title: 'Unconfigured tenant CAD quote',
      quote_date: new Date().toISOString(),
      valid_until: new Date(Date.now() + 86_400_000).toISOString(),
      currency_code: 'CAD',
      subtotal: 0, discount_total: 0, tax: 0, total_amount: 0, is_template: false,
    } as any);
    try {
      const baseItem = {
        description: 'Legacy item', quantity: 1,
        is_optional: false, is_selected: true, is_recurring: false, is_discount: false, is_taxable: false,
      } as any;
      // Genuine legacy default_rate resolves in USD on an unconfigured tenant
      await expect(QuoteItem.create(context.db, context.tenantId, {
        ...baseItem, quote_id: usdQuote.quote_id, service_id: legacyServiceId,
      })).resolves.toMatchObject({ unit_price: 800 });

      // Retired USD currency still requires explicit unit_price (Item 4)
      await expect(QuoteItem.create(context.db, context.tenantId, {
        ...baseItem, quote_id: usdQuote.quote_id, service_id: retiredServiceId,
      })).rejects.toThrow(/Set an explicit price in the quote currency/i);

      // Foreign CAD quote on untagged legacy item still requires explicit unit_price (Item 4)
      await expect(QuoteItem.create(context.db, context.tenantId, {
        ...baseItem, quote_id: cadQuote.quote_id, service_id: legacyServiceId,
      })).rejects.toThrow(/Set an explicit price in the quote currency/i);
    } finally {
      await context.db('quotes').whereIn('quote_id', [usdQuote.quote_id, cadQuote.quote_id]).del();
    }
  });
});
