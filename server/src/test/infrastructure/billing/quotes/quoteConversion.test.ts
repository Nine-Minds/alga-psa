import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const mockedTenantConnection = vi.hoisted(() => ({
  db: null as any,
  tenant: null as string | null,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => {
      if (!mockedTenantConnection.db || !mockedTenantConnection.tenant) {
        throw new Error('Mock tenant connection not initialized');
      }

      return {
        knex: mockedTenantConnection.db,
        tenant: mockedTenantConnection.tenant,
      };
    }),
  };
});

import { SharedNumberingService } from '@shared/services/numberingService';
import { TestContext } from '../../../../../test-utils/testContext';
import { createTestService, setupClientTaxConfiguration } from '../../../../../test-utils/billingTestHelpers';
import { recalculateQuoteFinancials, resolveQuoteDraftTax } from '../../../../../../packages/billing/src/services/quoteCalculationService';
import { mapLoadedQuoteToViewModel } from '../../../../../../packages/billing/src/lib/adapters/quoteAdapters';
import { toDraftTaxItem, type DraftQuoteItem } from '../../../../../../packages/billing/src/components/billing-dashboard/quotes/quoteLineItemDraft';
import Quote from '../../../../../../packages/billing/src/models/quote';
import QuoteItem from '../../../../../../packages/billing/src/models/quoteItem';
import {
  buildQuoteConversionPreview,
  convertQuoteToDraftContract,
  convertQuoteToDraftContractAndInvoice,
  convertQuoteToDraftInvoice,
  convertQuoteToDraftSalesOrder,
} from '../../../../../../packages/billing/src/services/quoteConversionService';
import { recalculatePercentageDiscountInvoiceCharges } from '../../../../../../packages/billing/src/services/invoiceService';
import { ensureDefaultBillingProfile } from '../../../../../test-utils/billingProfileTestHelpers';
import {
  convertQuoteToDraftContract as runtimeConvertQuoteToDraftContract,
  convertQuoteToDraftContractAndInvoice as runtimeConvertQuoteToDraftContractAndInvoice,
  convertQuoteToDraftInvoice as runtimeConvertQuoteToDraftInvoice,
  buildQuoteConversionPreview as runtimeBuildQuoteConversionPreview,
} from '../../../../../../shared/workflow/runtime/actions/businessOperations/crmWorkerDal';
import { registerTenantUnit } from '../../../../../../shared/billingClients/tenantUnitsOfMeasure';
import { resolveFixedLineRate } from '../../../../../../shared/billingClients/resolveFixedLineRate';
import { dbDateObjectToDateOnly } from '../../../../../../shared/billingClients/dbDateOnly';
import { resolveFixedPlanLevelBaseRate } from '../../../../../../packages/billing/src/lib/billing/compute/computeFixedCharges';

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext,
} = TestContext.createHelpers();

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;

process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;

const QUOTE_DATE = '2026-03-10T00:00:00.000Z';
const VALID_UNTIL = '2026-03-25T00:00:00.000Z';
const ACCEPTED_AT = '2026-03-14T12:00:00.000Z';

type QuoteItemSpec = {
  description: string;
  quantity?: number;
  unit_price?: number;
  is_optional?: boolean;
  is_selected?: boolean;
  is_recurring?: boolean;
  billing_frequency?: string | null;
  billing_method?: 'fixed' | 'hourly' | 'usage' | 'per_unit';
  service_item_kind?: 'service' | 'product';
  cost?: number | null;
  unit_of_measure?: string;
  is_discount?: boolean;
  discount_type?: 'percentage' | 'fixed' | null;
  discount_percentage?: number | null;
  applies_to_item_id?: string | null;
  applies_to_service_id?: string | null;
  is_taxable?: boolean;
  rawUpdates?: Record<string, unknown>;
};

describe('Quote conversion infrastructure', () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    mockedTenantConnection.db = context.db;
    mockedTenantConnection.tenant = context.tenantId;
  }, 30000);

  afterEach(async () => {
    mockedTenantConnection.db = null;
    mockedTenantConnection.tenant = null;
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 120000);

  /** Lines are only writable in draft, so seed them there and restore the status under test. */
  async function seedQuoteItem(item: Parameters<typeof QuoteItem.create>[2]) {
    const quotes = () => context.db('quotes').where({ tenant: context.tenantId, quote_id: item.quote_id });
    const { status } = await quotes().first('status');
    await quotes().update({ status: 'draft' });
    const created = await QuoteItem.create(context.db, context.tenantId, item);
    await quotes().update({ status });
    return created;
  }

  async function createAcceptedQuote(itemSpecs: QuoteItemSpec[], overrides: Partial<Record<string, unknown>> = {}) {
    const quote = await Quote.create(context.db, context.tenantId, {
      client_id: context.clientId,
      title: (overrides.title as string) ?? 'Conversion-ready quote',
      description: (overrides.description as string) ?? 'Conversion scope',
      quote_date: QUOTE_DATE,
      valid_until: VALID_UNTIL,
      subtotal: 0,
      discount_total: 0,
      tax: 0,
      total_amount: 0,
      currency_code: 'USD',
      is_template: false,
      created_by: context.userId,
      ...overrides,
    } as any);

    const createdItems = [] as any[];

    for (const spec of itemSpecs) {
      let serviceId: string | undefined;
      if (spec.service_item_kind === 'product') {
        serviceId = await createTestService(context, {
          billing_method: spec.billing_method === 'per_unit' ? 'fixed' : (spec.billing_method as 'fixed' | 'hourly' | 'usage' | undefined) ?? 'fixed',
          default_rate: spec.unit_price ?? 1000,
          unit_of_measure: spec.unit_of_measure ?? 'each',
          service_name: `${spec.description} Product`,
        });
        await context.db('service_catalog')
          .where({ tenant: context.tenantId, service_id: serviceId })
          .update({
            item_kind: 'product',
            cost: spec.cost ?? null,
            cost_currency: 'USD',
          });
      } else if (spec.is_recurring || spec.billing_method) {
        serviceId = await createTestService(context, {
          billing_method: spec.billing_method === 'per_unit' ? 'fixed' : (spec.billing_method as 'fixed' | 'hourly' | 'usage' | undefined) ?? 'fixed',
          default_rate: spec.unit_price ?? 1000,
          unit_of_measure: spec.unit_of_measure ?? 'each',
          service_name: `${spec.description} Service`,
        });
      }

      const createdItem = await QuoteItem.create(context.db, context.tenantId, {
        quote_id: quote.quote_id,
        service_id: serviceId,
        description: spec.description,
        quantity: spec.quantity ?? 1,
        unit_price: spec.unit_price ?? 1000,
        is_optional: spec.is_optional ?? false,
        is_selected: spec.is_selected ?? true,
        is_recurring: spec.is_recurring ?? false,
        billing_frequency: spec.billing_frequency ?? null,
        billing_method: spec.billing_method === 'per_unit' ? 'per_unit' : spec.billing_method,
        unit_of_measure: spec.unit_of_measure ?? null,
        is_discount: spec.is_discount ?? false,
        discount_type: spec.discount_type ?? null,
        discount_percentage: spec.discount_percentage ?? null,
        applies_to_item_id: spec.applies_to_item_id ?? null,
        applies_to_service_id: spec.applies_to_service_id ?? null,
        is_taxable: spec.is_taxable ?? true,
        created_by: context.userId,
      } as any);

      if (spec.rawUpdates) {
        await context.db('quote_items')
          .where({ tenant: context.tenantId, quote_item_id: createdItem.quote_item_id })
          .update(spec.rawUpdates);
      }

      createdItems.push({
        ...(await context.db('quote_items')
          .where({ tenant: context.tenantId, quote_item_id: createdItem.quote_item_id })
          .first()),
        service_id: serviceId ?? createdItem.service_id ?? null,
      });
    }

    await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .update({
        status: 'accepted',
        accepted_at: ACCEPTED_AT,
        accepted_by: context.userId,
        updated_by: context.userId,
      });

    const acceptedQuote = await Quote.getById(context.db, context.tenantId, quote.quote_id);
    return {
      quote: acceptedQuote!,
      items: createdItems,
    };
  }

  describe('invoice header terms from the effective billing identity', () => {
    const oneTimeItem = [{
      description: 'Project onboarding',
      quantity: 1,
      unit_price: 12000,
      is_recurring: false,
      billing_method: 'fixed' as const,
    }];

    async function setTerms(
      table: 'clients' | 'client_billing_profiles',
      where: Record<string, unknown>,
      terms: { payment_terms?: string | null; preferred_payment_method?: string | null },
    ) {
      await context.db(table).where({ tenant: context.tenantId, ...where }).update(terms);
    }

    async function loadHeader(invoiceId: string) {
      return context.db('invoices')
        .where({ tenant: context.tenantId, invoice_id: invoiceId })
        .first();
    }

    function dateOnly(value: Date | string): string {
      return (value instanceof Date ? value.toISOString() : value).slice(0, 10);
    }

    it('(a) client Net 15 + credit_card with no profile overrides sets due_date, method and default profile', async () => {
      await setTerms('clients', { client_id: context.clientId }, {
        payment_terms: 'net_15',
        preferred_payment_method: 'credit_card',
      });
      const defaultProfileId = await ensureDefaultBillingProfile(context, context.clientId);
      const { quote } = await createAcceptedQuote(oneTimeItem);

      const result = await context.db.transaction((trx) =>
        convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
      );

      const header = await loadHeader(result.invoice.invoice_id);
      // accepted_at 2026-03-14T12:00Z + 15 days
      expect(dateOnly(header.invoice_date)).toBe('2026-03-14');
      expect(dateOnly(header.due_date)).toBe('2026-03-29');
      expect(header.payment_method).toBe('credit_card');
      expect(header.billing_profile_id).toBe(defaultProfileId);

      const charges = await context.db('invoice_charges')
        .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
      expect(charges.length).toBeGreaterThan(0);
      for (const charge of charges) {
        expect(charge.billing_profile_id).toBe(header.billing_profile_id);
      }
    });

    it('(b) default profile terms and method override the client', async () => {
      await setTerms('clients', { client_id: context.clientId }, {
        payment_terms: 'net_15',
        preferred_payment_method: 'credit_card',
      });
      const defaultProfileId = await ensureDefaultBillingProfile(context, context.clientId);
      await setTerms('client_billing_profiles', { billing_profile_id: defaultProfileId }, {
        payment_terms: 'net_30',
        preferred_payment_method: 'bank_transfer',
      });
      const { quote } = await createAcceptedQuote(oneTimeItem);

      const result = await context.db.transaction((trx) =>
        convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
      );

      const header = await loadHeader(result.invoice.invoice_id);
      expect(dateOnly(header.due_date)).toBe('2026-04-13');
      expect(header.payment_method).toBe('bank_transfer');
      expect(header.billing_profile_id).toBe(defaultProfileId);
    });

    it('(c) convert-to-both produces the same header terms', async () => {
      await setTerms('clients', { client_id: context.clientId }, {
        payment_terms: 'net_15',
        preferred_payment_method: 'credit_card',
      });
      const defaultProfileId = await ensureDefaultBillingProfile(context, context.clientId);
      const { quote } = await createAcceptedQuote([
        {
          description: 'Recurring maintenance',
          quantity: 1,
          unit_price: 4000,
          is_recurring: true,
          billing_frequency: 'monthly',
          billing_method: 'fixed',
        },
        ...oneTimeItem,
      ]);

      const result = await context.db.transaction((trx) =>
        convertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId)
      );

      const header = await loadHeader(result.invoice.invoice_id);
      expect(dateOnly(header.due_date)).toBe('2026-03-29');
      expect(header.payment_method).toBe('credit_card');
      expect(header.billing_profile_id).toBe(defaultProfileId);
    });

    it('(d) dates accepted_at quotes in the tenant local timezone and computes payment-term due_date from that date', async () => {
      const existingSettings = (await context.db('tenant_settings')
        .where({ tenant: context.tenantId })
        .first('settings'))?.settings ?? {};
      const mergedSettings = {
        ...(typeof existingSettings === 'string' ? JSON.parse(existingSettings) : existingSettings),
        timezone: 'Australia/Sydney',
      };
      await context.db('tenant_settings')
        .insert({ tenant: context.tenantId, settings: mergedSettings })
        .onConflict('tenant')
        .merge({ settings: mergedSettings });

      await setTerms('clients', { client_id: context.clientId }, {
        payment_terms: 'net_30',
      });
      const { quote } = await createAcceptedQuote(oneTimeItem);
      await context.db('quotes')
        .where({ tenant: context.tenantId, quote_id: quote.quote_id })
        .update({ accepted_at: '2026-10-18T22:00:00.000Z' });

      const result = await context.db.transaction((trx) =>
        convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
      );

      const header = await loadHeader(result.invoice.invoice_id);
      expect(dbDateObjectToDateOnly(header.invoice_date)).toBe('2026-10-19');
      expect(dbDateObjectToDateOnly(header.due_date)).toBe('2026-11-18');
    });

    it('(e) preserves quote_date as a calendar date without timezone shifting when accepted_at is absent', async () => {
      const existingSettings = (await context.db('tenant_settings')
        .where({ tenant: context.tenantId })
        .first('settings'))?.settings ?? {};
      const mergedSettings = {
        ...(typeof existingSettings === 'string' ? JSON.parse(existingSettings) : existingSettings),
        timezone: 'Pacific/Honolulu',
      };
      await context.db('tenant_settings')
        .insert({ tenant: context.tenantId, settings: mergedSettings })
        .onConflict('tenant')
        .merge({ settings: mergedSettings });

      await setTerms('clients', { client_id: context.clientId }, {
        payment_terms: 'net_30',
      });
      const { quote } = await createAcceptedQuote(oneTimeItem, {
        quote_date: '2026-10-18T00:00:00.000Z',
      });
      await context.db('quotes')
        .where({ tenant: context.tenantId, quote_id: quote.quote_id })
        .update({ accepted_at: null });

      const result = await context.db.transaction((trx) =>
        convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
      );

      const header = await loadHeader(result.invoice.invoice_id);
      expect(dbDateObjectToDateOnly(header.invoice_date)).toBe('2026-10-18');
      expect(dbDateObjectToDateOnly(header.due_date)).toBe('2026-11-17');
    });
  });

  describe('workflow conversion dates invoices on the tenant calendar day', () => {
    const oneTimeItem = {
      description: 'Project onboarding',
      quantity: 1,
      unit_price: 12000,
      is_recurring: false,
      billing_method: 'fixed' as const,
    };
    const recurringItem = {
      description: 'Recurring maintenance',
      quantity: 1,
      unit_price: 4000,
      is_recurring: true,
      billing_frequency: 'monthly',
      billing_method: 'fixed' as const,
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    async function setTenantTimeZone(timezone: string | null) {
      const raw = (await context.db('tenant_settings')
        .where({ tenant: context.tenantId })
        .first('settings'))?.settings ?? {};
      const { timezone: _previous, ...rest } = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const settings = timezone ? { ...rest, timezone } : rest;
      await context.db('tenant_settings')
        .insert({ tenant: context.tenantId, settings })
        .onConflict('tenant')
        .merge({ settings });
    }

    async function createDatedQuote(
      dates: { accepted_at: string | null; quote_date?: string | null },
      items: QuoteItemSpec[] = [oneTimeItem],
    ) {
      await context.db('clients')
        .where({ tenant: context.tenantId, client_id: context.clientId })
        .update({ payment_terms: 'net_30' });
      const { quote } = await createAcceptedQuote(items);
      await context.db('quotes')
        .where({ tenant: context.tenantId, quote_id: quote.quote_id })
        .update(dates);
      return quote;
    }

    async function loadInvoice(invoiceId: string) {
      const header = await context.db('invoices')
        .where({ tenant: context.tenantId, invoice_id: invoiceId })
        .first();
      return {
        invoiceDate: dbDateObjectToDateOnly(header.invoice_date),
        dueDate: dbDateObjectToDateOnly(header.due_date),
        subtotal: Number(header.subtotal),
        tax: Number(header.tax),
        total: Number(header.total_amount),
      };
    }

    async function convertWith(convert: typeof runtimeConvertQuoteToDraftInvoice, quoteId: string) {
      const result = await context.db.transaction((trx) =>
        convert(trx, context.tenantId, quoteId, context.userId)
      );
      return loadInvoice(result.invoice.invoice_id);
    }

    const convertInWorkflow = (quoteId: string) => convertWith(runtimeConvertQuoteToDraftInvoice, quoteId);

    it.each([
      {
        name: 'uses the next day for a late-UTC acceptance in Sydney',
        timezone: 'Australia/Sydney',
        acceptedAt: '2026-10-18T22:00:00.000Z',
        invoiceDate: '2026-10-19',
        dueDate: '2026-11-18',
      },
      {
        name: 'uses the previous day for an early-UTC acceptance in Honolulu',
        timezone: 'Pacific/Honolulu',
        acceptedAt: '2026-10-18T02:00:00.000Z',
        invoiceDate: '2026-10-17',
        dueDate: '2026-11-16',
      },
      {
        name: 'uses the UTC day when the tenant has no timezone',
        timezone: null,
        acceptedAt: '2026-10-18T22:00:00.000Z',
        invoiceDate: '2026-10-18',
        dueDate: '2026-11-17',
      },
    ])('$name', async ({ timezone, acceptedAt, invoiceDate, dueDate }) => {
      await setTenantTimeZone(timezone);
      const quote = await createDatedQuote({ accepted_at: acceptedAt });

      expect(await convertInWorkflow(quote.quote_id)).toMatchObject({ invoiceDate, dueDate });
    });

    it('does not shift a quote_date in a timezone behind UTC', async () => {
      await setTenantTimeZone('Pacific/Honolulu');
      const quote = await createDatedQuote({ accepted_at: null, quote_date: '2026-10-18T00:00:00.000Z' });

      expect(await convertInWorkflow(quote.quote_id))
        .toMatchObject({ invoiceDate: '2026-10-18', dueDate: '2026-11-17' });
    });

    it("uses the tenant's today, not the server's, when the quote carries no date", async () => {
      await setTenantTimeZone('Australia/Sydney');
      const quote = await createDatedQuote({ accepted_at: null, quote_date: null });
      // Only Date is faked, so database timers keep working.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-18T23:30:00.000Z'));

      expect(await convertInWorkflow(quote.quote_id))
        .toMatchObject({ invoiceDate: '2026-10-19', dueDate: '2026-11-18' });
    });

    it('dates the invoice of a combined contract-and-invoice conversion the same way', async () => {
      await setTenantTimeZone('Australia/Sydney');
      const quote = await createDatedQuote(
        { accepted_at: '2026-10-18T22:00:00.000Z' },
        [recurringItem, oneTimeItem],
      );

      const result = await context.db.transaction((trx) =>
        runtimeConvertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId)
      );

      expect(await loadInvoice(result.invoice.invoice_id))
        .toMatchObject({ invoiceDate: '2026-10-19', dueDate: '2026-11-18' });
    });

    it('matches the billing converter on dates and amounts for equivalent quotes', async () => {
      await setTenantTimeZone('Australia/Sydney');
      await setupClientTaxConfiguration(context);
      const dates = { accepted_at: '2026-10-18T22:00:00.000Z' };
      const billingQuote = await createDatedQuote(dates);
      const workflowQuote = await createDatedQuote(dates);

      const billing = await convertWith(convertQuoteToDraftInvoice as typeof runtimeConvertQuoteToDraftInvoice, billingQuote.quote_id);
      const workflow = await convertInWorkflow(workflowQuote.quote_id);

      expect(workflow).toEqual(billing);
      expect(billing.tax).toBeGreaterThan(0);
    });
  });

  it('T104: Quote→Contract creates a draft contract with the quote title and accepted date', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Managed endpoints',
        quantity: 5,
        unit_price: 2500,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
    ], {
      title: 'Acme Managed Services',
    });

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContract(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const assignment = await context.db('client_contracts')
      .where({ tenant: context.tenantId, contract_id: result.contract.contract_id })
      .first();

    expect(result.contract.contract_name).toBe('Acme Managed Services');
    expect(result.contract.status).toBe('draft');
    expect(new Date(assignment.start_date).toISOString().startsWith('2026-03-14')).toBe(true);
  });

  it('T105: recurring fixed-price items create contract lines with fixed configs', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Fixed support plan',
        quantity: 2,
        unit_price: 4500,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContract(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const contractLine = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_id: result.contract.contract_id })
      .first();
    const configuration = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLine.contract_line_id })
      .first();
    const fixedConfig = await context.db('contract_line_service_fixed_config')
      .where({ tenant: context.tenantId, config_id: configuration.config_id })
      .first();

    expect(contractLine.contract_line_type).toBe('Fixed');
    expect(configuration.configuration_type).toBe('Fixed');
    expect(Number(fixedConfig.base_rate)).toBe(4500);
  });

  it('T106: recurring hourly items create contract lines with hourly configs', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Hourly engineering block',
        quantity: 3,
        unit_price: 1800,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'hourly',
        unit_of_measure: 'hour',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContract(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const contractLine = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_id: result.contract.contract_id })
      .first();
    const configuration = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLine.contract_line_id })
      .first();
    const hourlyConfig = await context.db('contract_line_service_hourly_config')
      .where({ tenant: context.tenantId, config_id: configuration.config_id })
      .first();

    expect(contractLine.contract_line_type).toBe('Hourly');
    expect(configuration.configuration_type).toBe('Hourly');
    expect(Number(hourlyConfig.minimum_billable_time)).toBe(15);
  });

  it('T107: recurring usage items create contract lines with usage configs', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Usage metered backup',
        quantity: 10,
        unit_price: 225,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'usage',
        unit_of_measure: 'gb',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContract(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const contractLine = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_id: result.contract.contract_id })
      .first();
    const configuration = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLine.contract_line_id })
      .first();
    const usageConfig = await context.db('contract_line_service_usage_config')
      .where({ tenant: context.tenantId, config_id: configuration.config_id })
      .first();

    expect(contractLine.contract_line_type).toBe('Usage');
    expect(configuration.configuration_type).toBe('Usage');
    expect(usageConfig.unit_of_measure).toBe('gb');
  });

  it('T108: contract conversion creates a client_contracts assignment for the accepted quote client', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Recurring maintenance',
        quantity: 1,
        unit_price: 6000,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContract(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const assignment = await context.db('client_contracts')
      .where({ tenant: context.tenantId, contract_id: result.contract.contract_id })
      .first();

    expect(assignment.client_id).toBe(context.clientId);
    expect(new Date(assignment.start_date).toISOString().startsWith('2026-03-14')).toBe(true);
    // The draft's assignment stays inactive until Set to Active; its lines are
    // enabled from the start so activation alone makes them billable.
    expect(result.contract.status).toBe('draft');
    expect(assignment.is_active).toBe(false);

    const lines = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_id: result.contract.contract_id });
    expect(lines).toHaveLength(1);
    expect(lines.every((line: { is_active: boolean }) => line.is_active === true)).toBe(true);
  });

  it('T109: contract conversion stores converted_contract_id on the source quote', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Managed firewall service',
        quantity: 1,
        unit_price: 5500,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContract(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const refreshedQuote = await Quote.getById(context.db, context.tenantId, quote.quote_id);

    expect(refreshedQuote?.converted_contract_id).toBe(result.contract.contract_id);
  });

  it('T110: Quote→Invoice creates a draft manual invoice from one-time items', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Project onboarding',
        quantity: 1,
        unit_price: 12000,
        is_recurring: false,
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );

    expect(result.invoice.status).toBe('draft');
    expect(result.invoice.is_manual).toBe(true);
  });

  it('T111: invoice conversion maps one-time tax and discount data into invoice charges', async () => {
    const { quote, items } = await createAcceptedQuote([
      {
        description: 'Project implementation',
        quantity: 2,
        unit_price: 5000,
        is_recurring: false,
        billing_method: 'fixed',
        rawUpdates: {
          net_amount: 10000,
          tax_amount: 825,
          tax_region: 'US-NY',
          tax_rate: 8,
          total_price: 10825,
        },
      },
    ]);

    const baseItem = items[0];
    await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .update({ tax_source: 'external' });

    const discountItem = await seedQuoteItem({
      quote_id: quote.quote_id,
      description: 'Project implementation discount',
      quantity: 1,
      unit_price: 1000,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 10,
      applies_to_item_id: baseItem.quote_item_id,
      is_taxable: false,
      created_by: context.userId,
    } as any);

    await context.db('quote_items')
      .where({ tenant: context.tenantId, quote_item_id: discountItem.quote_item_id })
      .update({
        net_amount: 1000,
        tax_amount: 0,
        total_price: 1000,
      });

    await context.db('quote_items')
      .where({ tenant: context.tenantId, quote_item_id: baseItem.quote_item_id })
      .update({
        net_amount: 10000,
        tax_amount: 825,
        tax_region: 'US-NY',
        tax_rate: 8,
        total_price: 10825,
      });

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id })
      .orderBy('description', 'asc');

    const discountCharge = invoiceCharges.find((charge) => charge.is_discount === true);
    const baseCharge = invoiceCharges.find((charge) => charge.is_discount !== true);

    expect(Number(baseCharge.tax_amount)).toBe(825);
    expect(Number(baseCharge.tax_rate)).toBe(8);
    expect(baseCharge.tax_region).toBe('US-NY');
    // A converted quote percentage discount is written as a fixed allocated
    // amount (no discount_type/percentage) so ordinary invoice recalculation
    // never re-derives the amount from a percentage against the invoice target.
    expect(discountCharge.discount_type).toBeNull();
    expect(discountCharge.discount_percentage).toBeNull();
    expect(discountCharge.applies_to_item_id).toBe(baseCharge.item_id);
    expect(Number(discountCharge.net_amount)).toBe(-1000);
  });

  it('a discounted quote converts to an invoice with the same per-line and total tax', async () => {
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ region_code: 'US-NY', is_tax_exempt: false });
    await setupClientTaxConfiguration(context, { regionCode: 'US-NY', taxPercentage: 10 });

    const { quote, items } = await createAcceptedQuote([
      { description: 'Project A', quantity: 1, unit_price: 10000, is_recurring: false, billing_method: 'fixed' },
      { description: 'Project B', quantity: 1, unit_price: 5000, is_recurring: false, billing_method: 'fixed' },
    ]);
    // Whole-quote fixed discount, added through the model so quote totals recalc.
    await context.db('quotes').where({ tenant: context.tenantId, quote_id: quote.quote_id }).update({ status: 'draft' });
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Quote-wide discount',
      quantity: 1,
      unit_price: 3000,
      is_discount: true,
      discount_type: 'fixed',
      created_by: context.userId,
    } as any);
    await context.db('quotes').where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .update({ status: 'accepted', accepted_at: ACCEPTED_AT, accepted_by: context.userId });

    const quoteRow = await context.db('quotes').where({ tenant: context.tenantId, quote_id: quote.quote_id }).first();
    const quoteLines = await context.db('quote_items')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id, is_discount: false });
    // 3000 spread 2:1 -> 2000 / 1000, so the taxed base is 8000 + 4000 = 12000.
    expect(Number(quoteRow.tax)).toBe(1200);
    expect(quoteLines.reduce((sum: number, line: any) => sum + Number(line.tax_amount), 0)).toBe(1200);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const charges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
    const invoiceLineTax = charges.reduce((sum: number, c: any) => sum + Number(c.tax_amount), 0);
    expect(invoiceLineTax).toBe(Number(quoteRow.tax));
    for (const line of quoteLines) {
      const converted = charges.find((c: any) => c.description === line.description);
      expect(Number(converted.tax_amount)).toBe(Number(line.tax_amount));
    }
    expect(charges.find((c: any) => c.is_discount === true).tax_amount.toString()).toBe('0');
    expect(items).toHaveLength(2);
  });

  it('T112: invoice conversion stores converted_invoice_id on the source quote', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'One-time migration',
        quantity: 1,
        unit_price: 9000,
        is_recurring: false,
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const refreshedQuote = await Quote.getById(context.db, context.tenantId, quote.quote_id);

    expect(refreshedQuote?.converted_invoice_id).toBe(result.invoice.invoice_id);
  });

  it('keeps quote item unit labels and codes together on create and update', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'Gigabyte catalog item', billing_method: 'fixed', default_rate: 100,
      unit_of_measure: 'Gigabyte',
    });
    const quote = await Quote.create(context.db, context.tenantId, {
      client_id: context.clientId, title: 'Unit snapshot', quote_date: QUOTE_DATE,
      valid_until: VALID_UNTIL, subtotal: 0, discount_total: 0, tax: 0,
      total_amount: 0, currency_code: 'USD', is_template: false, created_by: context.userId,
    } as any);
    const item = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id, service_id: serviceId, description: 'Storage',
      quantity: 1, unit_price: 100, unit_of_measure: 'Terabyte', created_by: context.userId,
    } as any);
    expect(item).toMatchObject({ unit_of_measure: 'Terabyte', unit_code: '4L' });

    const changedBack = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      unit_of_measure: 'Gigabyte',
    } as any);
    expect(changedBack).toMatchObject({ unit_of_measure: 'Gigabyte', unit_code: 'E34' });
    const changed = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      unit_of_measure: 'Terabyte',
    } as any);
    expect(changed).toMatchObject({ unit_of_measure: 'Terabyte', unit_code: '4L' });
    const custom = await registerTenantUnit(context.db, context.tenantId, 'Smoke Unit', 'BX');
    const customChanged = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      unit_of_measure: custom.label,
    } as any);
    expect(customChanged).toMatchObject({ unit_of_measure: 'Smoke Unit', unit_code: 'BX' });
  });

  it('copies quote unit snapshots onto base and discount invoice charges', async () => {
    const { quote, items } = await createAcceptedQuote([
      { description: 'Storage', unit_price: 1000, billing_method: 'fixed', unit_of_measure: 'Gigabyte' },
      { description: 'Storage discount', unit_price: 100, is_discount: true, discount_type: 'fixed' },
    ]);
    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId));
    const charges = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
    const base = charges.find((row: any) => row.description === 'Storage');
    const discount = charges.find((row: any) => row.description === 'Storage discount');
    expect(base).toMatchObject({ unit_code: 'E34', unit_label: 'Gigabyte' });
    expect(discount.unit_code).toBeTruthy();
    expect(discount.unit_label).toBeTruthy();
  });

  it('T113: combined conversion creates both a draft contract and draft invoice in one transaction', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Recurring maintenance',
        quantity: 1,
        unit_price: 4000,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
      {
        description: 'Implementation project',
        quantity: 1,
        unit_price: 8000,
        is_recurring: false,
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );

    expect(result.contract.contract_id).toBeTruthy();
    expect(result.invoice.invoice_id).toBeTruthy();
    expect(result.quote.converted_contract_id).toBe(result.contract.contract_id);
    expect(result.quote.converted_invoice_id).toBe(result.invoice.invoice_id);
  });

  it('T114: combined conversion rolls back both records if invoice creation fails after contract creation', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Recurring support',
        quantity: 1,
        unit_price: 3000,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
      {
        description: 'One-time setup',
        quantity: 1,
        unit_price: 5000,
        is_recurring: false,
        billing_method: 'fixed',
      },
    ]);

    const originalGetNextNumber = SharedNumberingService.getNextNumber.bind(SharedNumberingService);
    const numberingSpy = vi.spyOn(SharedNumberingService, 'getNextNumber').mockImplementation(async (entityType: any, contextArg: any) => {
      if (entityType === 'INVOICE') {
        throw new Error('Injected invoice numbering failure');
      }
      return originalGetNextNumber(entityType, contextArg);
    });

    try {
      await expect(
        context.db.transaction((trx) =>
          convertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId)
        )
      ).rejects.toThrow('Injected invoice numbering failure');
    } finally {
      numberingSpy.mockRestore();
    }

    const quoteAfterFailure = await Quote.getById(context.db, context.tenantId, quote.quote_id);
    const sourceContracts = await context.db('contracts')
      .whereRaw("tenant = ? AND template_metadata ->> 'source_quote_id' = ?", [context.tenantId, quote.quote_id]);

    expect(sourceContracts).toHaveLength(0);
    expect(quoteAfterFailure?.converted_contract_id).toBeNull();
    expect(quoteAfterFailure?.converted_invoice_id).toBeNull();
  });

  it('T115: successful combined conversion marks the quote as converted', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Recurring monitoring',
        quantity: 1,
        unit_price: 3500,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
      {
        description: 'One-time onboarding',
        quantity: 1,
        unit_price: 7000,
        is_recurring: false,
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );

    expect(result.quote.status).toBe('converted');
    expect(result.quote.converted_at).toBeTruthy();
  });

  it('T001: Quote→SO creates a draft sales order for product one-time lines and invoice conversion excludes them', async () => {
    const label = randomUUID().slice(0, 8);
    const { quote, items } = await createAcceptedQuote([
      {
        description: `T001 managed support ${label}`,
        quantity: 1,
        unit_price: 4500,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
      {
        description: `T001 onsite setup ${label}`,
        quantity: 1,
        unit_price: 15000,
        is_recurring: false,
        billing_method: 'fixed',
      },
      {
        description: `T001 firewall appliance ${label}`,
        quantity: 2,
        unit_price: 125000,
        is_recurring: false,
        billing_method: 'per_unit',
        service_item_kind: 'product',
        cost: 70000,
      },
    ], {
      title: `T001 mixed conversion ${label}`,
    });

    const productItem = items.find((item) => item.description === `T001 firewall appliance ${label}`);
    const soResult = await context.db.transaction((trx) =>
      convertQuoteToDraftSalesOrder(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const soRow = await context.db('sales_orders')
      .where({ tenant: context.tenantId, so_id: soResult.salesOrder.so_id })
      .first();
    const soLines = await context.db('sales_order_lines')
      .where({ tenant: context.tenantId, so_id: soResult.salesOrder.so_id });

    expect(soRow.quote_id).toBe(quote.quote_id);
    expect(soRow.status).toBe('draft');
    expect(soRow.invoice_mode).toBe('on_fulfillment');
    expect(soLines).toHaveLength(1);
    expect(soLines[0].service_id).toBe(productItem?.service_id);
    expect(Number(soLines[0].quantity_ordered)).toBe(2);
    expect(Number(soLines[0].unit_price)).toBe(125000);
    expect(Number(soLines[0].cost_snapshot)).toBe(70000);

    const invoiceResult = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: invoiceResult.invoice.invoice_id })
      .orderBy('description', 'asc');

    expect(invoiceCharges).toHaveLength(1);
    expect(invoiceCharges[0].description).toBe(`T001 onsite setup ${label}`);
    expect(invoiceCharges.some((charge) => charge.service_id === productItem?.service_id)).toBe(false);
  });

  it('T018: repeat Quote→SO conversion returns the existing order and product lines are not re-added to invoices', async () => {
    const label = randomUUID().slice(0, 8);
    const { quote, items } = await createAcceptedQuote([
      {
        description: `T018 installation labor ${label}`,
        quantity: 1,
        unit_price: 18000,
        is_recurring: false,
        billing_method: 'fixed',
      },
      {
        description: `T018 access point ${label}`,
        quantity: 3,
        unit_price: 32000,
        is_recurring: false,
        billing_method: 'per_unit',
        service_item_kind: 'product',
        cost: 21000,
      },
    ], {
      title: `T018 idempotent SO ${label}`,
    });

    const productItem = items.find((item) => item.description === `T018 access point ${label}`);
    const first = await context.db.transaction((trx) =>
      convertQuoteToDraftSalesOrder(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const second = await context.db.transaction((trx) =>
      convertQuoteToDraftSalesOrder(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const linkedOrders = await context.db('sales_orders')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id });
    const linkedLines = await context.db('sales_order_lines')
      .where({ tenant: context.tenantId, so_id: first.salesOrder.so_id });

    expect(second.salesOrder.so_id).toBe(first.salesOrder.so_id);
    expect(second.salesOrder.so_number).toBe(first.salesOrder.so_number);
    expect(linkedOrders).toHaveLength(1);
    expect(linkedLines).toHaveLength(1);

    const invoice = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const invoiceAgain = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: invoice.invoice.invoice_id })
      .orderBy('description', 'asc');

    expect(invoiceAgain.invoice.invoice_id).toBe(invoice.invoice.invoice_id);
    expect(invoiceCharges).toHaveLength(1);
    expect(invoiceCharges[0].description).toBe(`T018 installation labor ${label}`);
    expect(invoiceCharges.some((charge) => charge.service_id === productItem?.service_id)).toBe(false);
  });

  it('T116: conversion preview categorizes recurring, one-time, and excluded items correctly', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Recurring support plan',
        quantity: 1,
        unit_price: 4500,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
      {
        description: 'One-time installation',
        quantity: 1,
        unit_price: 6000,
        is_recurring: false,
        billing_method: 'fixed',
      },
      {
        description: 'Optional training day',
        quantity: 1,
        unit_price: 3000,
        is_optional: true,
        is_selected: false,
        is_recurring: false,
        billing_method: 'fixed',
      },
      {
        description: 'Recurring discount',
        quantity: 1,
        unit_price: 500,
        is_recurring: true,
        is_discount: true,
        discount_type: 'fixed',
        billing_method: 'fixed',
      },
    ]);

    const preview = await buildQuoteConversionPreview(quote);

    expect(preview.available_actions).toEqual(['contract', 'invoice', 'both']);
    expect(preview.contract_items.map((item) => item.description)).toEqual(['Recurring support plan']);
    // The whole-quote discount reduces the one-time installation too, so its
    // allocated one-time share ($2.86 of $5.00) rides on the invoice; the
    // recurring share ($2.14) reduces the contract side and never appears here.
    expect(preview.invoice_items.map((item) => item.description)).toEqual(['One-time installation', 'Recurring discount']);
    const recurringDiscountRow = preview.invoice_items.find((item) => item.description === 'Recurring discount');
    expect(recurringDiscountRow?.total_price).toBe(-286);
    expect(preview.contract_discounts).toEqual([
      expect.objectContaining({ description: 'Recurring discount', line_description: 'Recurring support plan', discount_type: 'fixed', amount: 214 }),
    ]);
    expect(preview.contract_monthly_total).toBe(4500 - 214);
    expect(preview.excluded_items.map((item) => item.description)).toEqual(['Optional training day']);
  });

  it('T117: deselected optional quote items are excluded from both contract and invoice conversion', async () => {
    const { quote } = await createAcceptedQuote([
      {
        description: 'Recurring core service',
        quantity: 1,
        unit_price: 5000,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
      {
        description: 'Optional recurring add-on',
        quantity: 1,
        unit_price: 1500,
        is_optional: true,
        is_selected: false,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
      },
      {
        description: 'One-time project',
        quantity: 1,
        unit_price: 8000,
        is_recurring: false,
        billing_method: 'fixed',
      },
      {
        description: 'Optional one-time training',
        quantity: 1,
        unit_price: 2000,
        is_optional: true,
        is_selected: false,
        is_recurring: false,
        billing_method: 'fixed',
      },
    ]);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );

    const contractLines = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_id: result.contract.contract_id });
    const invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });

    expect(contractLines).toHaveLength(1);
    expect(contractLines[0].contract_line_name).toContain('Recurring core service');
    expect(invoiceCharges).toHaveLength(1);
    expect(invoiceCharges[0].description).toBe('One-time project');
  });

  it('T210: mixed-cadence service discount converts only its one-time allocation to the invoice', async () => {
    const svc = await createTestService(context, {
      service_name: 'Mixed cadence service',
      billing_method: 'fixed',
      default_rate: 3000,
    });

    const quote = await Quote.create(context.db, context.tenantId, {
      client_id: context.clientId,
      title: 'Mixed cadence discount quote',
      quote_date: QUOTE_DATE,
      valid_until: VALID_UNTIL,
      subtotal: 0,
      discount_total: 0,
      tax: 0,
      total_amount: 0,
      currency_code: 'USD',
      is_template: false,
      created_by: context.userId,
    } as any);

    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      service_id: svc,
      description: 'Recurring leg',
      quantity: 1,
      unit_price: 3000,
      is_recurring: true,
      billing_frequency: 'monthly',
      billing_method: 'fixed',
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      service_id: svc,
      description: 'One-time leg',
      quantity: 1,
      unit_price: 1000,
      is_recurring: false,
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Mixed service discount',
      quantity: 1,
      unit_price: 400,
      is_discount: true,
      discount_type: 'fixed',
      applies_to_service_id: svc,
      is_recurring: false,
      billing_frequency: null,
      is_taxable: false,
      created_by: context.userId,
    } as any);

    await context.db('quotes').where({ quote_id: quote.quote_id }).update({
      status: 'accepted',
      accepted_at: ACCEPTED_AT,
      accepted_by: context.userId,
      updated_by: context.userId,
    });

    const acceptedQuote = await Quote.getById(context.db, context.tenantId, quote.quote_id);
    const preview = await buildQuoteConversionPreview(acceptedQuote!, context.db, context.tenantId);
    // $4 discount over a $30 recurring + $10 one-time service base: only $1 is
    // an invoice (one-time) reduction; the invoice base itself is $10.
    const previewDiscount = preview.invoice_items.find((item) => item.description === 'Mixed service discount');
    expect(previewDiscount?.total_price).toBe(-100);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id })
      .orderBy('is_discount', 'asc');

    const baseCharge = invoiceCharges.find((charge) => charge.is_discount !== true);
    const discountCharge = invoiceCharges.find((charge) => charge.is_discount === true);
    expect(Number(baseCharge?.net_amount)).toBe(1000);
    expect(Number(discountCharge?.net_amount)).toBe(-100);
    const invoice = await context.db('invoices').where({ invoice_id: result.invoice.invoice_id }).first();
    expect(Number(invoice.subtotal)).toBe(900);
    expect(Number(invoice.total_amount)).toBe(900);
  });

  it('T211: whole-quote discount converts only its allocated one-time share and never leaks recurring reductions', async () => {
    const quote = await Quote.create(context.db, context.tenantId, {
      client_id: context.clientId,
      title: 'Whole-quote discount quote',
      quote_date: QUOTE_DATE,
      valid_until: VALID_UNTIL,
      subtotal: 0,
      discount_total: 0,
      tax: 0,
      total_amount: 0,
      currency_code: 'USD',
      is_template: false,
      created_by: context.userId,
    } as any);

    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Recurring base',
      quantity: 1,
      unit_price: 3000,
      is_recurring: true,
      billing_frequency: 'monthly',
      billing_method: 'fixed',
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'One-time base',
      quantity: 1,
      unit_price: 1000,
      is_recurring: false,
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Whole-quote discount',
      quantity: 1,
      unit_price: 400,
      is_discount: true,
      discount_type: 'fixed',
      is_recurring: false,
      billing_frequency: null,
      is_taxable: false,
      created_by: context.userId,
    } as any);

    await context.db('quotes').where({ quote_id: quote.quote_id }).update({
      status: 'accepted',
      accepted_at: ACCEPTED_AT,
      accepted_by: context.userId,
      updated_by: context.userId,
    });

    const acceptedQuote = await Quote.getById(context.db, context.tenantId, quote.quote_id);
    const preview = await buildQuoteConversionPreview(acceptedQuote!, context.db, context.tenantId);
    const previewDiscount = preview.invoice_items.find((item) => item.description === 'Whole-quote discount');
    expect(previewDiscount?.total_price).toBe(-100);

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
    const discountCharge = invoiceCharges.find((charge) => charge.is_discount === true);
    const baseCharge = invoiceCharges.find((charge) => charge.is_discount !== true);
    expect(Number(baseCharge?.net_amount)).toBe(1000);
    expect(Number(discountCharge?.net_amount)).toBe(-100);
    const invoice = await context.db('invoices').where({ invoice_id: result.invoice.invoice_id }).first();
    expect(Number(invoice.subtotal)).toBe(900);
  });

  it('T212: product allocations survive sales-order conversion and invoice exclusion conserves the full discount', async () => {
    const label = randomUUID().slice(0, 8);
    const { quote, items } = await createAcceptedQuote([
      {
        description: `T212 service ${label}`,
        quantity: 1,
        unit_price: 1000,
        is_recurring: false,
        billing_method: 'fixed',
        is_taxable: false,
      },
      {
        description: `T212 product ${label}`,
        quantity: 1,
        unit_price: 1000,
        is_recurring: false,
        billing_method: 'per_unit',
        service_item_kind: 'product',
        cost: 600,
        is_taxable: false,
      },
      {
        description: `T212 whole discount ${label}`,
        quantity: 1,
        unit_price: 400,
        is_discount: true,
        discount_type: 'fixed',
        is_recurring: false,
        billing_frequency: null,
        is_taxable: false,
      },
    ], {
      title: `T212 SO conservation ${label}`,
    });

    const productItem = items.find((item) => item.description === `T212 product ${label}`);

    const soResult = await context.db.transaction((trx) =>
      convertQuoteToDraftSalesOrder(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const soLines = await context.db('sales_order_lines')
      .where({ tenant: context.tenantId, so_id: soResult.salesOrder.so_id });
    expect(soLines).toHaveLength(1);
    expect(soLines[0].service_id).toBe(productItem?.service_id);
    // $10 product less its $2 product-attributed share of the $4 whole-quote
    // discount: the sales order now represents the allocation.
    expect(Number(soLines[0].unit_price)).toBe(800);

    const acceptedQuote = await Quote.getById(context.db, context.tenantId, quote.quote_id);
    const preview = await buildQuoteConversionPreview(acceptedQuote!, context.db, context.tenantId);
    const soPreviewRow = preview.sales_order_items.find((item) => item.quote_item_id === soLines[0].so_line_id);
    expect(soPreviewRow?.total_price).toBe(800);
    const invoiceDiscountPreview = preview.invoice_items.find((item) => item.is_discount);
    expect(invoiceDiscountPreview?.total_price).toBe(-200);

    const invoiceResult = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    const invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: invoiceResult.invoice.invoice_id });
    expect(invoiceCharges.some((charge) => charge.service_id === productItem?.service_id)).toBe(false);
    const serviceCharge = invoiceCharges.find((charge) => charge.is_discount !== true);
    const discountCharge = invoiceCharges.find((charge) => charge.is_discount === true);
    expect(Number(serviceCharge?.net_amount)).toBe(1000);
    expect(Number(discountCharge?.net_amount)).toBe(-200);
    const invoice = await context.db('invoices').where({ invoice_id: invoiceResult.invoice.invoice_id }).first();
    // Service ($10) less its $2 share = $8 invoice; product $8 lives on the SO:
    // $16 total across both destinations conserves the $4 discount.
    expect(Number(invoice.subtotal)).toBe(800);
  });

  it('T213: allocated percentage discount survives ordinary invoice recalculation (stacked/capped/mixed cadence)', async () => {
    const label = randomUUID().slice(0, 8);
    const { quote } = await createAcceptedQuote([
      {
        description: `T213 recurring ${label}`,
        quantity: 1,
        unit_price: 2500,
        is_recurring: true,
        billing_frequency: 'monthly',
        billing_method: 'fixed',
        is_taxable: false,
      },
      {
        description: `T213 one-time ${label}`,
        quantity: 1,
        unit_price: 3500,
        is_recurring: false,
        billing_method: 'fixed',
        is_taxable: false,
      },
    ], { title: `T213 stacked percent ${label}` });

    const recurringItem = quote.quote_items?.find((item) => item.description === `T213 recurring ${label}`);
    // Stack + cap: an item-targeted fixed discount consumes the recurring row,
    // then a whole-quote 10% resolves to the remaining $35 one-time capacity as
    // a $6.00 allocation (10% of the $60 quote base = $6.00).
    await seedQuoteItem({
      quote_id: quote.quote_id,
      description: `T213 fixed on recurring ${label}`,
      quantity: 1,
      unit_price: 2500,
      is_discount: true,
      discount_type: 'fixed',
      applies_to_item_id: recurringItem?.quote_item_id ?? null,
      is_recurring: false,
      billing_frequency: null,
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await seedQuoteItem({
      quote_id: quote.quote_id,
      description: `T213 whole 10% ${label}`,
      quantity: 1,
      unit_price: 0,
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 10,
      is_recurring: false,
      billing_frequency: null,
      is_taxable: false,
      created_by: context.userId,
    } as any);

    await context.db('quotes').where({ quote_id: quote.quote_id }).update({
      status: 'accepted',
      accepted_at: ACCEPTED_AT,
      accepted_by: context.userId,
      updated_by: context.userId,
    });

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    let invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
    const percentageCharge = invoiceCharges.find((charge) => charge.description === `T213 whole 10% ${label}`);
    expect(Number(percentageCharge?.net_amount)).toBe(-600);
    expect(percentageCharge?.discount_type).toBeNull();
    expect(percentageCharge?.discount_percentage).toBeNull();

    // Actual invoice recalculation (the code path that rewrote -$6.00 to -$3.50
    // when the percentage was retained) must leave the allocated amount alone.
    await context.db.transaction(async (trx) => {
      const recalculated = await recalculatePercentageDiscountInvoiceCharges(trx, result.invoice.invoice_id, context.tenantId);
      expect(Number(recalculated.find((item: any) => item.item_id === percentageCharge?.item_id)?.net_amount)).toBe(-600);
    });

    invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
    const totals = invoiceCharges.reduce((sum, row) => sum + Number(row.net_amount), 0);
    expect(totals).toBe(2900); // $35 one-time - $6 allocated share
    const invoice = await context.db('invoices').where({ invoice_id: result.invoice.invoice_id }).first();
    expect(Number(invoice.subtotal)).toBe(2900);
  });

  it('T214: service-targeted percentage allocation is stable under invoice recalculation', async () => {
    const svc = await createTestService(context, {
      service_name: 'Percent service',
      billing_method: 'fixed',
      default_rate: 3500,
    });
    const quote = await Quote.create(context.db, context.tenantId, {
      client_id: context.clientId,
      title: 'T214 service percent quote',
      quote_date: QUOTE_DATE,
      valid_until: VALID_UNTIL,
      subtotal: 0,
      discount_total: 0,
      tax: 0,
      total_amount: 0,
      currency_code: 'USD',
      is_template: false,
      created_by: context.userId,
    } as any);
    const recurringRow = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      service_id: svc,
      description: 'Percent recurring row',
      quantity: 1,
      unit_price: 2500,
      is_recurring: true,
      billing_frequency: 'monthly',
      billing_method: 'fixed',
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      service_id: svc,
      description: 'Percent one-time row',
      quantity: 1,
      unit_price: 3500,
      is_recurring: false,
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Fixed on recurring row',
      quantity: 1,
      unit_price: 2500,
      is_discount: true,
      discount_type: 'fixed',
      applies_to_item_id: recurringRow.quote_item_id,
      is_recurring: false,
      billing_frequency: null,
      is_taxable: false,
      created_by: context.userId,
    } as any);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Service 10% discount',
      quantity: 1,
      unit_price: 0,
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 10,
      applies_to_service_id: svc,
      is_recurring: false,
      billing_frequency: null,
      is_taxable: false,
      created_by: context.userId,
    } as any);

    await context.db('quotes').where({ quote_id: quote.quote_id }).update({
      status: 'accepted',
      accepted_at: ACCEPTED_AT,
      accepted_by: context.userId,
      updated_by: context.userId,
    });

    const result = await context.db.transaction((trx) =>
      convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)
    );
    let invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
    const percentageCharge = invoiceCharges.find((charge) => charge.description === 'Service 10% discount');
    // 10% of the $60 service base is $6; the recurring row is fully consumed by
    // the earlier fixed discount, so the whole $6 lands on the one-time row.
    expect(Number(percentageCharge?.net_amount)).toBe(-600);
    expect(percentageCharge?.discount_type).toBeNull();

    await context.db.transaction(async (trx) => {
      const recalculated = await recalculatePercentageDiscountInvoiceCharges(trx, result.invoice.invoice_id, context.tenantId);
      expect(Number(recalculated.find((item: any) => item.item_id === percentageCharge?.item_id)?.net_amount)).toBe(-600);
    });

    invoiceCharges = await context.db('invoice_charges')
      .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
    const totals = invoiceCharges.reduce((sum, row) => sum + Number(row.net_amount), 0);
    expect(totals).toBe(2900);
  });

  it.each(['invoice', 'sales_order'] as const)('T215: indivisible product discounts conserve cents through %s conversion', async (destination) => {
    const { quote } = await createAcceptedQuote([
      { description: 'Three products', quantity: 3, unit_price: 1000, service_item_kind: 'product', cost: 600, is_taxable: false },
      { description: 'One dollar off', unit_price: 100, is_discount: true, discount_type: 'fixed', is_taxable: false },
    ]);
    const preview = await buildQuoteConversionPreview(quote, context.db, context.tenantId);
    expect(preview.available_actions).toContain('invoice');
    expect(preview.sales_order_items.map((row) => [row.quantity, row.unit_price])).toEqual([[1, 966], [2, 967]]);
    expect(preview.invoice_items.reduce((sum, row) => sum + row.total_price, 0)).toBe(2900);

    if (destination === 'invoice') {
      const result = await context.db.transaction((trx) => convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId));
      expect(Number(result.invoice.subtotal)).toBe(2900);
      return;
    }
    const result = await context.db.transaction((trx) => convertQuoteToDraftSalesOrder(trx, context.tenantId, quote.quote_id, context.userId));
    const lines = await context.db('sales_order_lines').where({ tenant: context.tenantId, so_id: result.salesOrder.so_id }).orderBy('unit_price');
    expect(lines.map((line) => [Number(line.quantity_ordered), Number(line.unit_price)])).toEqual([[1, 966], [2, 967]]);
    expect(lines.reduce((sum, line) => sum + Number(line.quantity_ordered), 0)).toBe(3);
    expect(lines.reduce((sum, line) => sum + Number(line.quantity_ordered) * Number(line.unit_price), 0)).toBe(2900);
    expect(lines.every((line) => Number(line.cost_snapshot) === 600)).toBe(true);
    const storedPreview = await buildQuoteConversionPreview(quote, context.db, context.tenantId);
    expect(storedPreview.invoice_error).toBeNull();
    expect(storedPreview.sales_order_items.reduce((sum, row) => sum + row.total_price, 0)).toBe(2900);
    const retry = await context.db.transaction((trx) => convertQuoteToDraftSalesOrder(trx, context.tenantId, quote.quote_id, context.userId));
    expect(retry.salesOrder.so_id).toBe(result.salesOrder.so_id);
    expect(retry.salesOrder.lines).toHaveLength(2);
  });

  it('T216: existing undiscounted orders block invoice creation until explicitly reconciled, without mutating the order', async () => {
    const { quote } = await createAcceptedQuote([
      { description: 'Legacy product', unit_price: 1000, service_item_kind: 'product', is_taxable: false },
      { description: 'Installation', unit_price: 1000, is_taxable: false },
      { description: 'Whole quote discount', unit_price: 400, is_discount: true, discount_type: 'fixed', is_taxable: false },
    ]);
    const result = await context.db.transaction((trx) => convertQuoteToDraftSalesOrder(trx, context.tenantId, quote.quote_id, context.userId));
    const orderKey = { tenant: context.tenantId, so_id: result.salesOrder.so_id };
    // Faithful pre-change destination: the existing SO has the undiscounted price.
    await context.db('sales_order_lines').where(orderKey).update({ unit_price: 1000 });
    const before = await context.db('sales_order_lines').where(orderKey);
    const invoiceCount = await context.db('invoices').where({ tenant: context.tenantId }).count('* as count').first();
    const preview = await buildQuoteConversionPreview(quote, context.db, context.tenantId);
    expect(preview.sales_order_items[0].total_price).toBe(1000);
    expect(preview.invoice_error).toContain('Reconcile the sales order');
    expect(preview.available_actions).not.toContain('invoice');

    await expect(context.db.transaction((trx) => convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId)))
      .rejects.toThrow('Reconcile the sales order');
    expect(await context.db('sales_order_lines').where(orderKey)).toEqual(before);
    expect(await context.db('invoices').where({ tenant: context.tenantId }).count('* as count').first()).toEqual(invoiceCount);
    expect((await Quote.getById(context.db, context.tenantId, quote.quote_id))?.converted_invoice_id).toBeNull();

    // Simulate an explicit operator reconciliation; the converter never edits an SO.
    await context.db('sales_order_lines').where(orderKey).update({ unit_price: 800 });
    expect((await buildQuoteConversionPreview(quote, context.db, context.tenantId)).invoice_error).toBeNull();
    const invoice = await context.db.transaction((trx) => convertQuoteToDraftInvoice(trx, context.tenantId, quote.quote_id, context.userId));
    expect(Number(invoice.invoice.subtotal)).toBe(800);
    const finalLines = await context.db('sales_order_lines').where(orderKey);
    expect(Number(finalLines[0].unit_price) + Number(invoice.invoice.subtotal)).toBe(1600);
  });


  // alga-2026-0002383: one source of truth for quote totals. For every
  // selection state the persisted total (quote list / portal), the document
  // view model (PDF), the editor draft and the converted contract + invoice
  // must all report the same money.
  describe('T230: list total == editor total == PDF total == converted amount across optional selection states', () => {
    type Selection = { monthly: boolean; annual: boolean } | null;

    const toDraft = (row: any): DraftQuoteItem => ({
      local_id: row.quote_item_id,
      quote_item_id: row.quote_item_id,
      service_id: row.service_id ?? null,
      service_item_kind: null,
      service_name: null,
      service_sku: null,
      billing_method: row.billing_method ?? null,
      description: row.description,
      catalog_description: null,
      quantity: Number(row.quantity),
      unit_price: Number(row.unit_price),
      unit_of_measure: null,
      phase: null,
      is_optional: Boolean(row.is_optional),
      is_selected: row.is_selected === true,
      is_recurring: Boolean(row.is_recurring),
      billing_frequency: row.billing_frequency ?? null,
      is_discount: Boolean(row.is_discount),
      discount_type: row.discount_type ?? null,
      discount_percentage: row.discount_percentage == null ? null : Number(row.discount_percentage),
      applies_to_item_id: row.applies_to_item_id ?? null,
      applies_to_service_id: row.applies_to_service_id ?? null,
      is_taxable: row.is_taxable !== false,
      tax_region: row.tax_region ?? null,
      tax_rate: row.tax_rate == null ? null : Number(row.tax_rate),
      location_id: row.location_id ?? null,
    });

    it.each([
      ['no optional items', null, 80454, 0],
      ['none selected', { monthly: false, annual: false }, 80454, 9540],
      ['some selected', { monthly: true, annual: false }, 84694, 5300],
      ['all selected', { monthly: true, annual: true }, 89994, 0],
    ] as Array<[string, Selection, number, number]>)('%s', async (_label, selection, expectedTotal, expectedOptional) => {
      await context.db('clients')
        .where({ tenant: context.tenantId, client_id: context.clientId })
        .update({ region_code: 'US-WA', is_tax_exempt: false });
      await setupClientTaxConfiguration(context, { regionCode: 'US-WA', taxPercentage: 6 });

      const specs: QuoteItemSpec[] = [
        { description: 'Managed Support', unit_price: 10000, is_recurring: true, billing_frequency: 'monthly', billing_method: 'fixed' },
        { description: 'Annual Firewall Subscription', unit_price: 15900, is_recurring: true, billing_frequency: 'annually', billing_method: 'fixed' },
        { description: 'Onboarding', unit_price: 50000, is_recurring: false, billing_method: 'fixed' },
      ];
      if (selection) {
        specs.push(
          { description: 'Optional Endpoint Backup', unit_price: 4000, is_recurring: true, billing_frequency: 'monthly', billing_method: 'fixed', is_optional: true, is_selected: selection.monthly },
          { description: 'Optional Annual Security Review', unit_price: 5000, is_recurring: true, billing_frequency: 'annually', billing_method: 'fixed', is_optional: true, is_selected: selection.annual },
        );
      }
      const { quote } = await createAcceptedQuote(specs);
      await recalculateQuoteFinancials(context.db, context.tenantId, quote.quote_id);

      // 1. Persisted total: what the quote list and the client portal show.
      const stored = await context.db('quotes')
        .where({ tenant: context.tenantId, quote_id: quote.quote_id })
        .first();
      expect(Number(stored.total_amount)).toBe(expectedTotal);

      // 2. PDF view model.
      const loaded = (await Quote.getById(context.db, context.tenantId, quote.quote_id))!;
      const viewModel = await mapLoadedQuoteToViewModel(context.db, context.tenantId, loaded);
      expect(viewModel.total_amount).toBe(expectedTotal);
      expect(viewModel.subtotal).toBe(Number(stored.subtotal));
      expect(viewModel.tax).toBe(Number(stored.tax));
      expect(viewModel.optional_total).toBe(expectedOptional);

      // 3. Editor figures: the engine's answer for the draft built from the
      //    persisted rows (the same server action the editor calls).
      const draft = await resolveQuoteDraftTax(context.db, context.tenantId, {
        client_id: loaded.client_id,
        quote_id: loaded.quote_id,
        quote_date: loaded.quote_date as string,
        currency_code: loaded.currency_code,
        items: (loaded.quote_items ?? []).map((item) => toDraftTaxItem(toDraft(item))),
      });
      expect(draft.totals.total_amount).toBe(expectedTotal);
      expect(draft.totals.optional_total).toBe(expectedOptional);

      // 4. Conversion converts exactly the included rows: recurring lines to
      //    the contract at their quoted rates, one-time rows to the invoice.
      const result = await context.db.transaction((trx) =>
        convertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId)
      );
      const lines = await context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_id: result.contract.contract_id });
      const configs = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId })
        .whereIn('contract_line_id', lines.map((line: any) => line.contract_line_id));
      const fixedConfigs = await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId })
        .whereIn('config_id', configs.map((config: any) => config.config_id));
      const convertedRecurring = fixedConfigs.reduce((sum: number, config: any) => sum + Number(config.base_rate), 0);
      const invoice = await context.db('invoices')
        .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id })
        .first();

      const recurringBands = (viewModel.groups_by_cadence ?? []).filter((band) => band.is_recurring);
      const onetimeBand = (viewModel.groups_by_cadence ?? []).find((band) => !band.is_recurring)!;
      const includedRecurringCount = (loaded.quote_items ?? []).filter(
        (item) => item.is_recurring && (!item.is_optional || item.is_selected === true)
      ).length;
      expect(lines).toHaveLength(includedRecurringCount);
      expect(convertedRecurring).toBe(recurringBands.reduce((sum, band) => sum + band.subtotal, 0));
      expect(Number(invoice.subtotal)).toBe(onetimeBand.subtotal);
      expect(Number(invoice.total_amount)).toBe(onetimeBand.total);

      // Converted amount (contract rates + invoice total) plus the recurring
      // tax the contract bills at invoicing time equals the quoted total.
      const recurringTax = recurringBands.reduce((sum, band) => sum + band.tax, 0);
      expect(convertedRecurring + Number(invoice.total_amount) + recurringTax).toBe(expectedTotal);
    }, 60000);
  });

  describe('recurring discounts carried onto the converted contract (alga-2026-0002724)', () => {
    async function addDiscount(quoteId: string, spec: {
      description: string;
      discount_type: 'fixed' | 'percentage';
      amount?: number;
      percentage?: number;
      applies_to_item_id?: string | null;
      applies_to_service_id?: string | null;
    }) {
      return seedQuoteItem({
        quote_id: quoteId,
        description: spec.description,
        quantity: 1,
        unit_price: spec.amount ?? 0,
        is_optional: false,
        is_selected: true,
        is_recurring: false,
        is_discount: true,
        discount_type: spec.discount_type,
        discount_percentage: spec.percentage ?? null,
        applies_to_item_id: spec.applies_to_item_id ?? null,
        applies_to_service_id: spec.applies_to_service_id ?? null,
        is_taxable: false,
        created_by: context.userId,
      } as any);
    }

    const recurring = (description: string, unit_price: number, billing_frequency = 'monthly'): QuoteItemSpec => ({
      description, unit_price, is_recurring: true, billing_frequency, billing_method: 'fixed',
    });

    const reloadQuote = (quoteId: string) => Quote.getById(context.db, context.tenantId, quoteId) as Promise<any>;

    /** Contract-side amount per line: rate, discount rows, and the net the line bills per period. */
    async function readContractSide(contractId: string) {
      const lines = await context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_id: contractId })
        .orderBy('display_order');
      const discountRows = await context.db('contract_line_discounts as ld')
        .join('discounts as d', function () {
          this.on('d.discount_id', 'ld.discount_id').andOn('d.tenant', 'ld.tenant');
        })
        .join('contract_lines as l', function () {
          this.on('l.contract_line_id', 'ld.contract_line_id').andOn('l.tenant', 'ld.tenant');
        })
        .where({ 'l.tenant': context.tenantId, 'l.contract_id': contractId })
        .select('d.*', 'ld.contract_line_id', 'ld.client_contract_id');
      const configs = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId })
        .whereIn('contract_line_id', lines.map((line: any) => line.contract_line_id));
      const fixedConfigs = await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId })
        .whereIn('config_id', configs.map((c: any) => c.config_id));
      const perLine = lines.map((line: any) => {
        // Bundle rows carry the total on the line; unit-priced rows carry rate x quantity on the config.
        const config = configs.find((c: any) => c.contract_line_id === line.contract_line_id);
        const fixed = fixedConfigs.find((f: any) => f.config_id === config?.config_id);
        const gross = line.custom_rate !== null && line.custom_rate !== undefined
          ? Number(line.custom_rate)
          : Math.round(Number(fixed?.base_rate ?? 0) * Number(config?.quantity ?? 1));
        const rows = discountRows.filter((row: any) => row.contract_line_id === line.contract_line_id);
        const discountCents = rows.reduce((sum: number, row: any) => (
          sum + (row.discount_type === 'percentage'
            ? Math.round(gross * Number(row.value))
            : Math.round(Number(row.value) * 100))
        ), 0);
        return { line, gross, rows, discountCents, net: gross - discountCents };
      });
      return { lines, discountRows, perLine };
    }

    const totalDiscountCents = (side: Awaited<ReturnType<typeof readContractSide>>) =>
      side.perLine.reduce((sum, entry) => sum + entry.discountCents, 0);

    async function convert(quoteId: string) {
      return context.db.transaction((trx) =>
        convertQuoteToDraftContract(trx, context.tenantId, quoteId, context.userId));
    }

    it('fixed item-targeted discount becomes a visible line discount; the line rate is not lowered', async () => {
      const { quote, items } = await createAcceptedQuote([recurring('Managed endpoints', 100000)]);
      await addDiscount(quote.quote_id, { description: 'Loyalty credit', discount_type: 'fixed', amount: 25000, applies_to_item_id: items[0].quote_item_id });

      const result = await convert(quote.quote_id);
      const side = await readContractSide(result.contract.contract_id);

      expect(side.discountRows).toHaveLength(1);
      const row = side.discountRows[0];
      expect(row.discount_name).toBe('Loyalty credit');
      expect(row.discount_type).toBe('fixed');
      expect(Number(row.value)).toBe(250);
      expect(row.scope).toBe('line');
      expect(row.is_active).toBe(true);
      expect(row.client_contract_id).toBe(result.clientContractId);
      expect(row.contract_line_id).toBe(side.lines[0].contract_line_id);
      expect(side.perLine[0].gross).toBe(100000);
      expect(side.perLine[0].net).toBe(75000);
    });

    it('percentage item-targeted discount stays a percentage on its line', async () => {
      const { quote, items } = await createAcceptedQuote([recurring('Managed endpoints', 50000)]);
      await addDiscount(quote.quote_id, { description: 'Ten percent off', discount_type: 'percentage', percentage: 10, applies_to_item_id: items[0].quote_item_id });

      const result = await convert(quote.quote_id);
      const side = await readContractSide(result.contract.contract_id);

      expect(side.discountRows).toHaveLength(1);
      expect(side.discountRows[0].discount_type).toBe('percentage');
      expect(Number(side.discountRows[0].value)).toBeCloseTo(0.1, 4);
      expect(side.perLine[0].net).toBe(45000);
    });

    it('service-targeted discount is split across the lines carrying that service in exact cents', async () => {
      const { quote, items } = await createAcceptedQuote([recurring('Seat licences A', 100000)]);
      // A second recurring row on the SAME catalog service.
      await seedQuoteItem({
        quote_id: quote.quote_id, service_id: items[0].service_id, description: 'Seat licences B',
        quantity: 1, unit_price: 20000, is_recurring: true, billing_frequency: 'monthly',
        billing_method: 'fixed', is_taxable: false, created_by: context.userId,
      } as any);
      await addDiscount(quote.quote_id, { description: 'Seat promo', discount_type: 'fixed', amount: 10001, applies_to_service_id: items[0].service_id });

      const result = await convert(quote.quote_id);
      const side = await readContractSide(result.contract.contract_id);

      expect(side.discountRows).toHaveLength(2);
      expect(side.perLine.map((entry) => entry.discountCents)).toEqual([8334, 1667]);
      expect(totalDiscountCents(side)).toBe(10001);
      expect(side.perLine.reduce((sum, entry) => sum + entry.net, 0)).toBe(120000 - 10001);
    });

    it('whole-quote fixed discount across several recurring lines sums exactly (rounding)', async () => {
      const { quote } = await createAcceptedQuote([
        recurring('Line one', 10000), recurring('Line two', 10000), recurring('Line three', 10000),
      ]);
      await addDiscount(quote.quote_id, { description: 'Bundle credit', discount_type: 'fixed', amount: 10000 });

      const result = await convert(quote.quote_id);
      const side = await readContractSide(result.contract.contract_id);

      expect(side.discountRows).toHaveLength(3);
      expect(side.perLine.map((entry) => entry.discountCents)).toEqual([3334, 3333, 3333]);
      expect(totalDiscountCents(side)).toBe(10000);
      expect(side.perLine.reduce((sum, entry) => sum + entry.net, 0)).toBe(20000);
    });

    it('whole-quote percentage whose per-line rounding would drift falls back to exact fixed cents', async () => {
      const { quote } = await createAcceptedQuote([
        recurring('Line one', 1010), recurring('Line two', 1010), recurring('Line three', 1010),
      ]);
      // 5% of 3030 = 152 (quote allocation); 5% of each 1010 line rounds to 51 -> 153. Must stay 152.
      await addDiscount(quote.quote_id, { description: 'Five percent', discount_type: 'percentage', percentage: 5 });

      const result = await convert(quote.quote_id);
      const side = await readContractSide(result.contract.contract_id);

      expect(totalDiscountCents(side)).toBe(152);
      // Allocation is 51 / 51 / 50: lines where 5% reproduces the allocation keep the
      // percentage; the 50-cent line, where it would not, carries an exact fixed amount.
      expect(side.perLine.map((entry) => entry.discountCents)).toEqual([51, 51, 50]);
      expect(side.perLine[2].rows.map((row: any) => row.discount_type)).toEqual(['fixed']);
    });

    it('mixed billing frequencies: each line discount is in that line\'s own period', async () => {
      const { quote } = await createAcceptedQuote([
        recurring('Monthly support', 10000, 'monthly'),
        recurring('Annual licence', 120000, 'annually'),
      ]);
      await addDiscount(quote.quote_id, { description: 'Mixed credit', discount_type: 'fixed', amount: 11000 });

      const result = await convert(quote.quote_id);
      const side = await readContractSide(result.contract.contract_id);

      // The quote does not frequency-normalize: allocation is per row, in the row's own units.
      expect(side.perLine.map((entry) => entry.discountCents)).toEqual([846, 10154]);
      expect(side.perLine.map((entry) => entry.net)).toEqual([9154, 109846]);
      expect(side.lines.map((line: any) => line.billing_frequency)).toEqual(['monthly', 'annually']);

      const preview = await buildQuoteConversionPreview(await reloadQuote(quote.quote_id), context.db, context.tenantId);
      // 10000 + 120000/12 = 20000 per month before; 846 + round(10154/12) = 1692 of discount.
      expect(preview.contract_monthly_before_discounts).toBe(20000);
      expect(preview.contract_monthly_total).toBe(18308);
    });

    it('convert-to-both applies each share exactly once: contract gets the recurring share, invoice the one-time share', async () => {
      const { quote } = await createAcceptedQuote([
        recurring('Managed endpoints', 100000),
        { description: 'Onboarding', unit_price: 50000, billing_method: 'fixed' },
      ]);
      await addDiscount(quote.quote_id, { description: 'Launch credit', discount_type: 'fixed', amount: 15000 });

      const result = await context.db.transaction((trx) =>
        convertQuoteToDraftContractAndInvoice(trx, context.tenantId, quote.quote_id, context.userId));
      const side = await readContractSide(result.contract.contract_id);
      const charges = await context.db('invoice_charges')
        .where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id });
      const invoice = await context.db('invoices').where({ tenant: context.tenantId, invoice_id: result.invoice.invoice_id }).first();

      // 15000 over 100000 recurring + 50000 one-time -> 10000 / 5000.
      expect(totalDiscountCents(side)).toBe(10000);
      expect(side.perLine[0].net).toBe(90000);
      const invoiceDiscount = charges.filter((charge: any) => charge.is_discount === true);
      expect(invoiceDiscount.map((charge: any) => Number(charge.net_amount))).toEqual([-5000]);
      expect(Number(invoice.subtotal)).toBe(45000);
      // Nothing counted twice: contract net + invoice subtotal = quote total after the discount.
      expect(side.perLine[0].net + Number(invoice.subtotal)).toBe(150000 - 15000);
    });

    it('preview lists carried discounts on the contract side, never in excluded_items, with the monthly total after discounts', async () => {
      const { quote, items } = await createAcceptedQuote([
        recurring('Managed endpoints', 100000),
        recurring('Backup', 20000),
        { description: 'Optional extra', unit_price: 3000, is_optional: true, is_selected: false, billing_method: 'fixed' },
      ]);
      const fixed = await addDiscount(quote.quote_id, { description: 'Loyalty credit', discount_type: 'fixed', amount: 25000, applies_to_item_id: items[0].quote_item_id });
      const pct = await addDiscount(quote.quote_id, { description: 'Backup promo', discount_type: 'percentage', percentage: 10, applies_to_item_id: items[1].quote_item_id });

      const preview = await buildQuoteConversionPreview(await reloadQuote(quote.quote_id), context.db, context.tenantId);

      expect(preview.contract_discounts).toEqual([
        expect.objectContaining({ quote_item_id: fixed.quote_item_id, line_quote_item_id: items[0].quote_item_id, discount_type: 'fixed', percentage: null, amount: 25000, line_description: 'Managed endpoints' }),
        expect.objectContaining({ quote_item_id: pct.quote_item_id, line_quote_item_id: items[1].quote_item_id, discount_type: 'percentage', percentage: 10, amount: 2000, line_description: 'Backup' }),
      ]);
      expect(preview.contract_monthly_before_discounts).toBe(120000);
      expect(preview.contract_monthly_total).toBe(120000 - 25000 - 2000);
      const excluded = preview.excluded_items.map((item) => item.description);
      expect(excluded).toEqual(['Optional extra']);
      expect(excluded).not.toContain('Loyalty credit');
      expect(excluded).not.toContain('Backup promo');
      expect(preview.invoice_items).toEqual([]);
    });

    it('QUO-0001 shape: fixed applies_to_item_id discounts bring the contract to the accepted recurring total', async () => {
      const { quote, items } = await createAcceptedQuote([
        recurring('Managed IT', 80000), recurring('Security stack', 30000),
        recurring('Backup', 13900),
      ]);
      // Recurring list total 123900 -> accepted 52500.
      await addDiscount(quote.quote_id, { description: 'Managed IT concession', discount_type: 'fixed', amount: 60000, applies_to_item_id: items[0].quote_item_id });
      await addDiscount(quote.quote_id, { description: 'Security concession', discount_type: 'fixed', amount: 11400, applies_to_item_id: items[1].quote_item_id });

      const accepted = await reloadQuote(quote.quote_id);
      const result = await convert(quote.quote_id);
      const side = await readContractSide(result.contract.contract_id);
      const net = side.perLine.reduce((sum, entry) => sum + entry.net, 0);
      expect(net).toBe(52500);
      expect(Number(accepted.recurring_total ?? 52500)).toBe(52500);
      const preview = await buildQuoteConversionPreview(accepted, context.db, context.tenantId);
      expect(preview.contract_monthly_total).toBe(52500);
    });

    describe('workflow runtime path (shared implementation)', () => {
      const shape = (side: Awaited<ReturnType<typeof readContractSide>>) => side.perLine.map((entry) => ({
        gross: entry.gross,
        net: entry.net,
        rows: entry.rows.map((row: any) => ({
          name: row.discount_name, type: row.discount_type, value: Number(row.value), scope: row.scope,
          hasClientContract: Boolean(row.client_contract_id),
        })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
      }));

      async function buildMixedQuote(title: string) {
        const { quote, items } = await createAcceptedQuote([
          recurring('Managed endpoints', 100000),
          recurring('Backup', 20000, 'annually'),
          { description: 'Onboarding', unit_price: 50000, billing_method: 'fixed' },
        ], { title });
        await addDiscount(quote.quote_id, { description: 'Endpoint credit', discount_type: 'fixed', amount: 7001, applies_to_item_id: items[0].quote_item_id });
        await addDiscount(quote.quote_id, { description: 'Whole-quote 10 percent', discount_type: 'percentage', percentage: 10 });
        return quote;
      }

      it('contract conversion, combined conversion and preview match the service', async () => {
        const serviceQuote = await buildMixedQuote('Service path');
        const runtimeQuote = await buildMixedQuote('Runtime path');

        const serviceContract = await convert(serviceQuote.quote_id);
        const runtimeContract = await context.db.transaction((trx) =>
          runtimeConvertQuoteToDraftContract(trx, context.tenantId, runtimeQuote.quote_id, context.userId));
        expect(shape(await readContractSide(runtimeContract.contract.contract_id)))
          .toEqual(shape(await readContractSide(serviceContract.contract.contract_id)));

        const servicePreview = await buildQuoteConversionPreview(await reloadQuote(serviceQuote.quote_id), context.db, context.tenantId);
        const runtimePreview = await runtimeBuildQuoteConversionPreview(await reloadQuote(runtimeQuote.quote_id), context.db, context.tenantId);
        const previewShape = (preview: any) => ({
          discounts: preview.contract_discounts.map((d: any) => [d.description, d.line_description, d.discount_type, d.percentage, d.amount]),
          before: preview.contract_monthly_before_discounts,
          total: preview.contract_monthly_total,
          excluded: preview.excluded_items.map((item: any) => item.description),
          invoice: preview.invoice_items.map((item: any) => [item.description, item.total_price]),
        });
        expect(previewShape(runtimePreview)).toEqual(previewShape(servicePreview));
      });

      // A quoted price is a price per QUOTED period. One shared rule decides the
      // cadence, and it has to decide it the same way whichever implementation
      // runs — otherwise an annual 200.00 quoted item becomes 200.00 every month
      // on one path and not the other.
      it('routes a divergent quoted frequency the same way on both paths', async () => {
        const clientCycle = (await context.db('clients')
          .where({ tenant: context.tenantId, client_id: context.clientId })
          .first('billing_cycle'))?.billing_cycle ?? 'monthly';
        const divergentQuote = (title: string) => createAcceptedQuote([
          recurring('Managed endpoints', 100000, clientCycle),
          { ...recurring('Backup', 20000, 'annually'), quantity: 3 },
        ], { title });

        const serviceQuote = await divergentQuote('Service cadence path');
        const runtimeQuote = await divergentQuote('Runtime cadence path');
        const serviceContract = await convert(serviceQuote.quote.quote_id);
        const runtimeContract = await context.db.transaction((trx) =>
          runtimeConvertQuoteToDraftContract(trx, context.tenantId, runtimeQuote.quote.quote_id, context.userId));

        const cadenceShape = async (contractId: string) =>
          (await readContractSide(contractId)).perLine.map(({ line, gross }) => ({
            name: line.contract_line_name,
            cadence_owner: line.cadence_owner,
            billing_frequency: line.billing_frequency,
            rate: gross,
          }));

        const serviceShape = await cadenceShape(serviceContract.contract.contract_id);
        expect(await cadenceShape(runtimeContract.contract.contract_id)).toEqual(serviceShape);
        expect(serviceShape).toEqual([
          // Matching items keep the client's invoice windows.
          { name: 'Managed endpoints Service', cadence_owner: 'client', billing_frequency: clientCycle, rate: 100000 },
          { name: 'Backup Service', cadence_owner: 'contract', billing_frequency: 'annually', rate: 60000 },
        ]);
      });

      it('honours a divergent metered frequency without moving its matching sibling', async () => {
        const clientCycle = (await context.db('clients')
          .where({ tenant: context.tenantId, client_id: context.clientId })
          .first('billing_cycle'))?.billing_cycle ?? 'monthly';
        const quote = await createAcceptedQuote([
          recurring('Managed endpoints', 100000, clientCycle),
          { ...recurring('Support hours', 15000, 'annually'), billing_method: 'hourly' as const },
        ], { title: 'Metered cadence path' });
        const converted = await convert(quote.quote.quote_id);

        const lines = (await readContractSide(converted.contract.contract_id)).perLine.map(({ line }) => ({
          cadence_owner: line.cadence_owner,
          billing_frequency: line.billing_frequency,
        }));
        expect(lines).toEqual([
          { cadence_owner: 'client', billing_frequency: clientCycle },
          { cadence_owner: 'contract', billing_frequency: 'annually' },
        ]);
      });

      it('combined runtime conversion bills each share once, like the service', async () => {
        const serviceQuote = await buildMixedQuote('Service both');
        const runtimeQuote = await buildMixedQuote('Runtime both');
        const serviceResult = await context.db.transaction((trx) =>
          convertQuoteToDraftContractAndInvoice(trx, context.tenantId, serviceQuote.quote_id, context.userId));
        const runtimeResult = await context.db.transaction((trx) =>
          runtimeConvertQuoteToDraftContractAndInvoice(trx, context.tenantId, runtimeQuote.quote_id, context.userId));

        expect(shape(await readContractSide(runtimeResult.contract.contract_id)))
          .toEqual(shape(await readContractSide(serviceResult.contract.contract_id)));
        const invoiceLines = async (invoiceId: string) => (await context.db('invoice_charges')
          .where({ tenant: context.tenantId, invoice_id: invoiceId }))
          .map((charge: any) => [charge.description, Number(charge.net_amount)])
          .sort((a: any, b: any) => String(a[0]).localeCompare(String(b[0])));
        expect(await invoiceLines(runtimeResult.invoice.invoice_id)).toEqual(await invoiceLines(serviceResult.invoice.invoice_id));
        const subtotal = async (invoiceId: string) => Number((await context.db('invoices').where({ tenant: context.tenantId, invoice_id: invoiceId }).first()).subtotal);
        expect(await subtotal(runtimeResult.invoice.invoice_id)).toBe(await subtotal(serviceResult.invoice.invoice_id));
      });

      const numeric = (value: unknown): number | null =>
        value === null || value === undefined ? null : Number(value);
      const dateOnly = (value: unknown): string | null => (
        value === null || value === undefined
          ? null
          : dbDateObjectToDateOnly(value instanceof Date ? value : new Date(String(value)))
      );

      /**
       * Every row a contract conversion writes, reduced to the columns that
       * decide what the contract bills. Identities (tenant, ids, timestamps) and
       * the per-quote catalog service ids are dropped so the two paths' output
       * can be compared row for row.
       */
      async function readConvertedRows(contractId: string) {
        const tenant = context.tenantId;
        const lines = await context.db('contract_lines')
          .where({ tenant, contract_id: contractId })
          .orderBy('display_order');
        const lineIds = lines.map((line: any) => line.contract_line_id);
        const services = await context.db('contract_line_services').where({ tenant }).whereIn('contract_line_id', lineIds);
        const configs = await context.db('contract_line_service_configuration').where({ tenant }).whereIn('contract_line_id', lineIds);
        const configIds = configs.map((config: any) => config.config_id);
        const fixedConfigs = await context.db('contract_line_service_fixed_config').where({ tenant }).whereIn('config_id', configIds);
        const hourlyConfigs = await context.db('contract_line_service_hourly_config').where({ tenant }).whereIn('config_id', configIds);
        const hourlyRateConfigs = await context.db('contract_line_service_hourly_configs').where({ tenant }).whereIn('config_id', configIds);
        const usageConfigs = await context.db('contract_line_service_usage_config').where({ tenant }).whereIn('config_id', configIds);
        const assignment = await context.db('client_contracts').where({ tenant, contract_id: contractId }).first();
        const discountRows = await context.db('contract_line_discounts as ld')
          .join('discounts as d', function () {
            this.on('d.discount_id', 'ld.discount_id').andOn('d.tenant', 'ld.tenant');
          })
          .whereIn('ld.contract_line_id', lineIds)
          .where({ 'ld.tenant': tenant })
          .select('d.discount_name', 'd.discount_type', 'd.value', 'd.scope', 'd.start_date', 'd.is_active', 'ld.contract_line_id', 'ld.client_contract_id');

        return {
          assignment: {
            startDate: dateOnly(assignment?.start_date),
            endDate: dateOnly(assignment?.end_date),
            isActive: assignment?.is_active ?? null,
          },
          lines: lines.map((line: any) => {
            const lineConfigs = configs.filter((config: any) => config.contract_line_id === line.contract_line_id);
            const lineConfigIds = new Set(lineConfigs.map((config: any) => config.config_id));
            const forLine = <T extends { config_id: string }>(rows: T[]) => rows.filter((row) => lineConfigIds.has(row.config_id));
            return {
              name: line.contract_line_name,
              description: line.description,
              type: line.contract_line_type,
              timing: line.billing_timing,
              frequency: line.billing_frequency,
              cadenceOwner: line.cadence_owner,
              displayOrder: Number(line.display_order),
              // Service ids differ per quote; what matters is that both paths
              // carry the catalog category (here: none) the same way.
              category: line.service_category,
              customRate: numeric(line.custom_rate),
              isCustom: line.is_custom,
              enableProration: line.enable_proration,
              alignment: line.billing_cycle_alignment,
              minimumBillableTime: numeric(line.minimum_billable_time),
              roundUpToNearest: numeric(line.round_up_to_nearest),
              isActive: line.is_active,
              locationId: line.location_id,
              services: services
                .filter((row: any) => row.contract_line_id === line.contract_line_id)
                .map((row: any) => ({ quantity: numeric(row.quantity), customRate: numeric(row.custom_rate) })),
              configurations: lineConfigs.map((config: any) => ({
                type: config.configuration_type,
                quantity: numeric(config.quantity),
                customRate: numeric(config.custom_rate),
              })),
              fixed: forLine(fixedConfigs as any[]).map((row: any) => ({
                baseRate: numeric(row.base_rate),
                baseRateBasis: row.base_rate_basis,
                pricingBasis: row.pricing_basis,
                rateProvenance: row.rate_provenance,
              })),
              hourly: forLine(hourlyConfigs as any[]).map((row: any) => ({
                minimumBillableTime: numeric(row.minimum_billable_time),
                roundUpToNearest: numeric(row.round_up_to_nearest),
                enableOvertime: row.enable_overtime,
                overtimeRate: numeric(row.overtime_rate),
                overtimeThreshold: numeric(row.overtime_threshold),
                enableAfterHoursRate: row.enable_after_hours_rate,
                afterHoursMultiplier: numeric(row.after_hours_multiplier),
              })),
              hourlyRates: forLine(hourlyRateConfigs as any[]).map((row: any) => ({
                hourlyRate: numeric(row.hourly_rate),
                minimumBillableTime: numeric(row.minimum_billable_time),
                roundUpToNearest: numeric(row.round_up_to_nearest),
              })),
              usage: forLine(usageConfigs as any[]).map((row: any) => ({
                unitOfMeasure: row.unit_of_measure,
                unitCode: row.unit_code,
                enableTieredPricing: row.enable_tiered_pricing,
                minimumUsage: numeric(row.minimum_usage),
                baseRate: numeric(row.base_rate),
              })),
              discounts: discountRows
                .filter((row: any) => row.contract_line_id === line.contract_line_id)
                .map((row: any) => ({
                  name: row.discount_name,
                  type: row.discount_type,
                  value: Number(row.value),
                  scope: row.scope,
                  startDate: dateOnly(row.start_date),
                  isActive: row.is_active,
                  hasClientContract: Boolean(row.client_contract_id),
                }))
                .sort((a: any, b: any) => a.name.localeCompare(b.name)),
            };
          }),
        };
      }

      /** Every recurring line shape conversion must handle, on one quote. */
      async function buildParityQuote(title: string) {
        const created = await createAcceptedQuote([
          { description: 'Managed seats', quantity: 10, unit_price: 5000, is_recurring: true, billing_frequency: 'monthly', billing_method: 'fixed' },
          { description: 'Backup appliance', quantity: 3, unit_price: 40000, is_recurring: true, billing_frequency: 'monthly', billing_method: 'fixed', service_item_kind: 'product' },
          { description: 'Support retainer', quantity: 1, unit_price: 15000, is_recurring: true, billing_frequency: 'monthly', billing_method: 'hourly' },
          { description: 'Metered storage', quantity: 1, unit_price: 250, is_recurring: true, billing_frequency: 'monthly', billing_method: 'usage', unit_of_measure: 'Gigabyte' },
        ], { title });
        await addDiscount(created.quote.quote_id, {
          description: 'Seat credit', discount_type: 'fixed', amount: 7500,
          applies_to_item_id: created.items[0].quote_item_id,
        });
        return created;
      }

      it('writes the same billing-relevant rows as the service for every line shape', async () => {
        const serviceQuote = await buildParityQuote('Service parity');
        const runtimeQuote = await buildParityQuote('Runtime parity');

        const serviceContract = await convert(serviceQuote.quote.quote_id);
        const runtimeContract = await context.db.transaction((trx) =>
          runtimeConvertQuoteToDraftContract(trx, context.tenantId, runtimeQuote.quote.quote_id, context.userId));

        const serviceRows = await readConvertedRows(serviceContract.contract.contract_id);
        const runtimeRows = await readConvertedRows(runtimeContract.contract.contract_id);
        expect(runtimeRows).toEqual(serviceRows);

        // The quantity is billed, not dropped: 10 x $50 is a per-unit line with
        // no line rate, $50 on the member and the quantity on the configuration.
        const seats = runtimeRows.lines.find((line: any) => line.description === 'Managed seats');
        expect(seats).toMatchObject({
          type: 'Fixed',
          timing: 'advance',
          customRate: null,
          services: [{ quantity: 10, customRate: null }],
          configurations: [{ type: 'Fixed', quantity: 10, customRate: null }],
          fixed: [{ baseRate: 5000, baseRateBasis: 'per_unit', pricingBasis: 'unit', rateProvenance: 'custom' }],
        });
        // A product keeps its unit price with the quantity on the configuration.
        expect(runtimeRows.lines.find((line: any) => line.description === 'Backup appliance')).toMatchObject({
          type: 'Fixed',
          customRate: 40000,
          configurations: [{ type: 'Fixed', quantity: 3, customRate: 40000 }],
          fixed: [{ baseRate: 40000, baseRateBasis: 'per_unit' }],
        });
        expect(runtimeRows.lines.find((line: any) => line.description === 'Support retainer')).toMatchObject({
          type: 'Hourly', timing: 'arrears', customRate: null, hourlyRates: [{ hourlyRate: 15000 }],
        });
        expect(runtimeRows.lines.find((line: any) => line.description === 'Metered storage')).toMatchObject({
          type: 'Usage', timing: 'arrears', customRate: null,
          usage: [{ unitOfMeasure: 'Gigabyte', unitCode: 'E34', baseRate: 250, minimumUsage: 0 }],
        });
        // The acceptance instant read as a tenant calendar date, not a timestamp.
        expect(runtimeRows.assignment.startDate).toBe('2026-03-14');
      }, 60000);

      it('the 10 x $50 seat line resolves to 50000c for the billing engine', async () => {
        const runtimeQuote = await buildParityQuote('Runtime resolved rate');
        const runtimeContract = await context.db.transaction((trx) =>
          runtimeConvertQuoteToDraftContract(trx, context.tenantId, runtimeQuote.quote.quote_id, context.userId));

        const line = await context.db('contract_lines')
          .where({ tenant: context.tenantId, contract_id: runtimeContract.contract.contract_id, description: 'Managed seats' })
          .first();
        const service = await context.db('contract_line_services')
          .where({ tenant: context.tenantId, contract_line_id: line.contract_line_id }).first();
        const config = await context.db('contract_line_service_configuration')
          .where({ tenant: context.tenantId, contract_line_id: line.contract_line_id }).first();
        const fixed = await context.db('contract_line_service_fixed_config')
          .where({ tenant: context.tenantId, config_id: config.config_id }).first();

        const planService = {
          service_id: config.service_id,
          service_name: 'Managed seats Service',
          config_id: config.config_id,
          tax_rate_id: null,
          configuration_quantity: config.quantity,
          configuration_custom_rate: config.custom_rate,
          service_line_custom_rate: service.custom_rate,
          service_base_rate: fixed.base_rate,
          base_rate_basis: fixed.base_rate_basis,
          base_rate_provenance: fixed.rate_provenance,
          pricing_basis: fixed.pricing_basis,
          default_rate: null,
        };

        const resolved = resolveFixedLineRate({
          line: { contract_line_id: line.contract_line_id, custom_rate: line.custom_rate, rate_provenance: line.rate_provenance ?? null },
          planServices: [planService],
          schedules: [],
          revisions: [],
          catalogPrices: [],
          period: { start: '2026-04-01', end: '2026-05-01' },
          currency: 'USD',
        });
        expect(resolved.line.rateCents).toBe(50000);

        const planLevel = resolveFixedPlanLevelBaseRate({
          clientContractLine: { custom_rate: null } as any,
          contractLineDetails: { contract_line_type: 'Fixed', custom_rate: line.custom_rate } as never,
          planServices: [planService as any],
        });
        // Compute works in major units; 500.00 is the $500 the quote priced.
        expect(planLevel).toBe(500);
      }, 60000);

      it('both paths refuse a recurring item with no catalog service, with the same message', async () => {
        const message = 'Recurring item "Ad-hoc retainer" must reference a catalog service before contract conversion';
        const serviceLess = (title: string) => createAcceptedQuote([
          { description: 'Managed seats', quantity: 10, unit_price: 5000, is_recurring: true, billing_frequency: 'monthly', billing_method: 'fixed' },
          {
            description: 'Ad-hoc retainer', quantity: 3, unit_price: 5000, is_recurring: true,
            billing_frequency: 'monthly', billing_method: 'fixed', rawUpdates: { service_id: null },
          },
        ], { title });

        const serviceQuote = await serviceLess('Service refusal');
        const runtimeQuote = await serviceLess('Runtime refusal');

        await expect(convert(serviceQuote.quote.quote_id)).rejects.toThrow(message);
        await expect(context.db.transaction((trx) =>
          runtimeConvertQuoteToDraftContract(trx, context.tenantId, runtimeQuote.quote.quote_id, context.userId)))
          .rejects.toThrow(message);
        // Nothing was created by either refusal.
        const contracts = await context.db('contracts')
          .where({ tenant: context.tenantId })
          .whereIn('contract_name', ['Service refusal', 'Runtime refusal']);
        expect(contracts).toEqual([]);
      }, 60000);
    });
  });
});
