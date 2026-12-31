import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import '../../../../test-utils/nextApiMock';
import { setupCommonMocks } from '../../../../test-utils/testMocks';
import { v4 as uuidv4 } from 'uuid';
import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../test-utils/testContext';
import {
  addServiceToFixedPlan,
  assignServiceTaxRate,
  createFixedPlanAssignment,
  createTestService,
  generateInvoiceForCycle,
  materializeRecurringServicePeriods,
  setupClientTaxConfiguration,
} from '../../../../test-utils/billingTestHelpers';

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});
vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: { capture: vi.fn(), identify: vi.fn(), trackPerformance: vi.fn(), getClient: () => null },
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  withTransaction: vi.fn(async (knex, callback) => callback(knex)),
  withAdminTransaction: vi.fn(async (callback, existingConnection) => callback(existingConnection as any)),
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/workflows/persistence', () => ({ WorkflowEventModel: { create: vi.fn() } }));
vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/workflow-streams')>()),
  getRedisStreamClient: () => ({ publishEvent: vi.fn() }),
  toStreamEvent: (event: unknown) => event,
}));

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

const { beforeAll: setupContext, beforeEach: resetContext, afterEach: rollbackContext, afterAll: cleanupContext } =
  TestContext.createHelpers();

import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';
import { writeServiceCatalogPricing } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { loadCatalogAsOf, markPriceBookApplied, publishStagedPriceBookRates } from '@alga-psa/billing/lib/catalog/priceBooks';
import { getServicePrice, getServicePrices, previewServicePriceRemoval, removeServicePrice, validateServiceCurrencyPrices } from '@alga-psa/billing/actions/serviceActions';
import { applyServicePriceChange, previewServicePriceChange } from '@alga-psa/billing/actions/servicePriceRolloutActions';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import { loadFixedLineRateInputs, toResolverInput } from '@alga-psa/billing/lib/billing/pricing/loadFixedLineRateInputs';
import { resolveFixedLineRate } from '@alga-psa/billing/lib/billing/pricing/resolveFixedLineRate';

const TODAY = new Date().toISOString().slice(0, 10);
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const FUTURE = addDays(TODAY, 60);
const FUTURE_2 = addDays(TODAY, 120);

describe('pricebook catalog pricing: the single writer', () => {
  let context: TestContext;

  const tenantRows = (serviceId: string) =>
    context.db('service_prices')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .orderBy(['effective_date', 'currency_code']);
  const asTuple = (r: any) => [r.currency_code, Number(r.rate), String(new Date(r.effective_date).toISOString().slice(0, 10)), r.price_book_id ?? null];
  const trxWrite = (serviceId: string, input: Parameters<typeof writeServiceCatalogPricing>[3]) =>
    context.db.transaction((trx) => writeServiceCatalogPricing(trx, context.tenantId, serviceId, input));

  async function makeBook(name: string, effective_date: string, status = 'scheduled'): Promise<string> {
    const id = uuidv4();
    await context.db('catalog_price_books').insert({
      tenant: context.tenantId, price_book_id: id, name, effective_date, status,
    });
    return id;
  }
  async function stamp(serviceId: string, rate: number, date: string, bookId: string | null, currency = 'USD') {
    await context.db('service_prices').insert({
      price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: currency,
      rate, effective_date: date, display_order: 0, price_book_id: bookId,
    });
  }

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
      cleanupTables: ['service_catalog', 'service_prices', 'catalog_price_books', 'default_billing_settings', 'audit_logs'],
      clientName: 'Pricebook Test Client',
      userType: 'internal',
    });
    setupCommonMocks({ tenantId: context.tenantId, userId: context.userId, permissionCheck: () => true });
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    setupCommonMocks({ tenantId: context.tenantId, userId: context.userId, permissionCheck: () => true });
  }, 60000);
  afterEach(async () => { await rollbackContext(); }, 60000);
  afterAll(async () => { await cleanupContext(); }, 30000);

  async function seedWithTwoBooks() {
    const serviceId = await createTestService(context, { service_name: 'Managed Endpoint', billing_method: 'fixed', default_rate: 100 });
    const b2024 = await makeBook('2024', '2024-01-01');
    const b2025 = await makeBook('2025', '2025-01-01');
    await stamp(serviceId, 110, '2024-01-01', b2024);
    await stamp(serviceId, 120, '2025-01-01', b2025);
    return { serviceId, b2024, b2025 };
  }

  describe('T1: current keeps effective-dated history', () => {
    it('writer: an ordinary save leaves both pricebooks rows intact and writes at today', async () => {
      const { serviceId, b2024, b2025 } = await seedWithTwoBooks();
      const result = await trxWrite(serviceId, { current: [{ currency_code: 'USD', rate: 130 }] });
      expect(result.servicePatch.default_rate).toBe(130);
      const rows = (await tenantRows(serviceId)).map(asTuple);
      expect(rows).toEqual([
        ['USD', 100, '1970-01-01', null],
        ['USD', 110, '2024-01-01', b2024],
        ['USD', 120, '2025-01-01', b2025],
        ['USD', 130, TODAY, null],
      ]);
    });

    it('writer: re-saving the same rate writes nothing new', async () => {
      const { serviceId } = await seedWithTwoBooks();
      await trxWrite(serviceId, { current: [{ currency_code: 'USD', rate: 120 }] });
      expect(await tenantRows(serviceId)).toHaveLength(3);
    });

    it('writer: removing a currency from the editor does not rewrite its historical rows', async () => {
      const { serviceId } = await seedWithTwoBooks();
      await context.db('service_prices').insert({
        price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 150,
        effective_date: '1970-01-01', display_order: 1,
      });
      await trxWrite(serviceId, { current: [{ currency_code: 'USD', rate: 130 }] });
      const rows = await tenantRows(serviceId);
      expect(rows.filter((r: any) => r.currency_code === 'CAD')).toHaveLength(2);
      expect(rows.find((r: any) => r.currency_code === 'CAD' && String(new Date(r.effective_date).toISOString().slice(0, 10)) === TODAY)?.is_retired).toBe(true);
      expect(rows.filter((r: any) => r.currency_code === 'USD')).toHaveLength(4);
    });

    it('retires one currency across catalog, rollout and material price reads while preserving other schedules', async () => {
      const { serviceId } = await seedWithTwoBooks();
      const book = await makeBook('Future CAD', FUTURE);
      await stamp(serviceId, 190, '2024-01-01', null, 'CAD');
      await stamp(serviceId, 220, FUTURE, book, 'CAD');
      await stamp(serviceId, 310, FUTURE, null, 'EUR');
      await stamp(serviceId, 200, FUTURE_2, null, 'CAD');
      const kept = (await tenantRows(serviceId)).filter(row => row.price_book_id === book || row.currency_code === 'EUR'
        || (row.currency_code === 'CAD' && row.effective_date === '2024-01-01'));
      expect(await removeServicePrice(serviceId, 'CAD')).toBe(true);
      expect(await removeServicePrice(serviceId, 'CAD')).toBe(false);
      expect(await getServicePrice(serviceId, 'CAD')).toBeNull();
      const prices = await getServicePrices(serviceId);
      expect(Array.isArray(prices) && prices.map(row => row.currency_code)).toEqual(['USD']);
      expect(await validateServiceCurrencyPrices([serviceId], 'CAD')).toMatchObject({ valid: false, missingServices: [{ service_id: serviceId }] });
      expect(await previewServicePriceChange(serviceId, 250, FUTURE, 'CAD')).toMatchObject({ currency: 'CAD', oldRateCents: null });
      const { ServiceCatalogService } = await import('../../../lib/api/services/ServiceCatalogService');
      const api = new ServiceCatalogService();
      vi.spyOn(api as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
      const catalog = await api.getById(serviceId, { tenant: context.tenantId, userId: context.userId });
      expect(catalog?.prices?.map(row => row.currency_code)).toEqual(['USD']);
      expect(catalog?.scheduled_prices?.map(row => row.currency_code).sort()).toEqual(['CAD', 'EUR']);
      expect((await tenantRows(serviceId)).map(row => row.price_id)).toEqual(expect.arrayContaining(kept.map(row => row.price_id)));
    });

    it('writer: a same-day edit merges into the pricebook row, detaches it and is audited', async () => {
      const serviceId = await createTestService(context, { service_name: 'Same Day', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('Today book', TODAY);
      await stamp(serviceId, 140, TODAY, book);
      await trxWrite(serviceId, { current: [{ currency_code: 'USD', rate: 145 }], actorUserId: context.userId });
      const rows = await tenantRows(serviceId);
      const today = rows.find((r: any) => String(new Date(r.effective_date).toISOString().slice(0, 10)) === TODAY)!;
      expect(Number(today.rate)).toBe(145);
      expect(today.price_book_id).toBeNull();
      const audit = await context.db('audit_logs').where({ tenant: context.tenantId, record_id: today.price_id });
      expect(audit).toHaveLength(1);
      expect(audit[0].changed_data.rate).toEqual({ old: 140, new: 145 });
      expect(audit[0].details.price_book_id).toBe(book);
    });

    it('writer: the default_rate-only path upserts at today instead of rewriting history', async () => {
      const { serviceId, b2025 } = await seedWithTwoBooks();
      await trxWrite(serviceId, { defaultRate: 150 });
      const rows = (await tenantRows(serviceId)).map(asTuple);
      expect(rows).toContainEqual(['USD', 120, '2025-01-01', b2025]);
      expect(rows).toContainEqual(['USD', 150, TODAY, null]);
    });

    it('caller: a REST default_rate-only edit preserves the legacy opening rate and writes today in the same transaction', async () => {
      const { featureFlags } = await import('@alga-psa/core/server');
      const flag = vi.spyOn(featureFlags, 'isEnabled').mockResolvedValue(false);
      try {
        await context.db('default_billing_settings')
          .insert({ tenant: context.tenantId, default_currency_code: 'CAD', zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false })
          .onConflict('tenant').merge({ default_currency_code: 'CAD' });
        const serviceId = await createTestService(context, { service_name: 'Legacy mirror', billing_method: 'usage', default_rate: 100 });
        await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId }).del();
        const { ServiceCatalogService } = await import('@/lib/api/services/ServiceCatalogService');
        const service = new ServiceCatalogService();
        vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
        const result = await service.update(serviceId, { default_rate: 170 } as never, { tenant: context.tenantId, userId: context.userId } as never);
        expect(Number(result.default_rate)).toBe(170);
        expect((await tenantRows(serviceId)).map(asTuple)).toEqual([
          ['CAD', 100, '1970-01-01', null],
          ['CAD', 170, TODAY, null],
        ]);
      } finally { flag.mockRestore(); }
    });

    it('caller: applyServicePriceChange (rollout dialog, immediate) keeps history', async () => {
      const { serviceId, b2024, b2025 } = await seedWithTwoBooks();
      const result = await applyServicePriceChange({ serviceId, prices: [{ currency_code: 'USD', rate: 160 }] });
      expect(result).toEqual({ success: true });
      const rows = (await tenantRows(serviceId)).map(asTuple);
      expect(rows).toContainEqual(['USD', 110, '2024-01-01', b2024]);
      expect(rows).toContainEqual(['USD', 120, '2025-01-01', b2025]);
      expect(rows).toContainEqual(['USD', 160, TODAY, null]);
    });

    it('caller: rollout preserves the full submitted currency order when it updates USD and inserts CAD', async () => {
      const serviceId = await createTestService(context, { service_name: 'Scheduled rollout order', billing_method: 'fixed', default_rate: 100 });
      await stamp(serviceId, 120, FUTURE, null, 'USD');
      const input = {
        serviceId,
        effectiveDate: FUTURE,
        prices: [{ currency_code: 'USD', rate: 130 }, { currency_code: 'CAD', rate: 210 }],
      };

      expect(await applyServicePriceChange(input)).toEqual({ success: true });
      const readOrder = async () => (await context.db('service_prices')
        .where({ tenant: context.tenantId, service_id: serviceId })
        .where({ effective_date: FUTURE })
        .orderBy('display_order')
        .select('currency_code', 'display_order', 'rate'))
        .map((row: any) => [row.currency_code, Number(row.display_order), Number(row.rate)]);
      expect(await readOrder()).toEqual([['USD', 0, 130], ['CAD', 1, 210]]);

      expect(await applyServicePriceChange(input)).toEqual({ success: true });
      expect(await readOrder()).toEqual([['USD', 0, 130], ['CAD', 1, 210]]);
    });

    it('caller: ServiceCatalogService.update (REST) keeps history', async () => {
      const { ServiceCatalogService } = await import('@/lib/api/services/ServiceCatalogService');
      const { serviceId, b2024, b2025 } = await seedWithTwoBooks();
      const service = new ServiceCatalogService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
      await service.update(serviceId, { prices: [{ currency_code: 'USD', rate: 170 }] } as never, { tenant: context.tenantId, userId: context.userId } as never);
      const rows = (await tenantRows(serviceId)).map(asTuple);
      expect(rows).toContainEqual(['USD', 110, '2024-01-01', b2024]);
      expect(rows).toContainEqual(['USD', 120, '2025-01-01', b2025]);
      expect(rows).toContainEqual(['USD', 170, TODAY, null]);
    });

    it('caller: ProductCatalogService.update (REST) keeps history', async () => {
      const { ProductCatalogService } = await import('@/lib/api/services/ProductCatalogService');
      const serviceId = await createTestService(context, { service_name: 'Widget', billing_method: 'usage', default_rate: 100 });
      await context.db('service_catalog').where({ tenant: context.tenantId, service_id: serviceId }).update({ item_kind: 'product' });
      const book = await makeBook('2025', '2025-01-01');
      await stamp(serviceId, 120, '2025-01-01', book);
      const service = new ProductCatalogService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
      await service.update(serviceId, { prices: [{ currency_code: 'USD', rate: 175 }] } as never, { tenant: context.tenantId, userId: context.userId } as never);
      const rows = (await tenantRows(serviceId)).map(asTuple);
      expect(rows).toContainEqual(['USD', 120, '2025-01-01', book]);
      expect(rows).toContainEqual(['USD', 175, TODAY, null]);
    });

    it.each([
      ['writeServiceCatalogPricing directly', 'writer'],
      ['ProductCatalogService.update currency_code shorthand', 'product-shorthand'],
    ] as const)(
      'preserves legacy USD opening history on an unconfigured tenant when saving CAD via %s',
      async (_label, mode) => {
        await context.db('default_billing_settings').where({ tenant: context.tenantId }).del();
        await setupClientTaxConfiguration(context, {
          regionCode: 'US-NY', regionName: 'New York', description: 'NY State Tax',
          startDate: '2020-01-01T00:00:00.000Z', taxPercentage: 0,
        });
        await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });
        await context.db('next_number').where({ tenant: context.tenantId, entity_type: 'INVOICE' }).del();
        await context.db('next_number').insert({
          tenant: context.tenantId, entity_type: 'INVOICE', prefix: 'INV-', last_number: 0, initial_value: 1, padding_length: 6,
        });
        await context.db('client_billing_settings').insert({
          tenant: context.tenantId,
          client_id: context.clientId,
          zero_dollar_invoice_handling: 'normal',
          suppress_zero_dollar_invoices: false,
          enable_credit_expiration: false,
        }).onConflict(['tenant', 'client_id']).merge({
          zero_dollar_invoice_handling: 'normal',
          suppress_zero_dollar_invoices: false,
        });

        try {
          const serviceId = await createTestService(context, {
            service_name: `Legacy unconfigured ${mode}`,
            billing_method: mode === 'product-shorthand' ? 'usage' : 'fixed',
            default_rate: 1000,
            seedServicePrice: false,
          });
          const todayDate = new Date(`${TODAY}T00:00:00Z`);
          const prevMonthStart = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
          const currMonthStart = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1)).toISOString().slice(0, 10);
          const yesterday = addDays(TODAY, -1);

          await context.db('service_catalog')
            .where({ tenant: context.tenantId, service_id: serviceId })
            .update({
              created_at: `${prevMonthStart}T00:00:00.000Z`,
              ...(mode === 'product-shorthand' ? { item_kind: 'product' } : {}),
            });

          const assignment = await createFixedPlanAssignment(context, serviceId, {
            planName: `Legacy USD contract ${mode}`,
            baseRateCents: 1000,
            quantity: 1,
            startDate: prevMonthStart,
            billingTiming: 'advance',
          });
          await context.db('contracts')
            .where({ tenant: context.tenantId, contract_id: assignment.contractId })
            .update({ currency_code: 'USD' });
          await context.db('contract_lines')
            .where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId })
            .update({ custom_rate: null, rate_provenance: 'inherited' });
          const config = await context.db('contract_line_service_configuration')
            .where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId, service_id: serviceId })
            .first('config_id');
          await context.db('contract_line_service_fixed_config')
            .where({ tenant: context.tenantId, config_id: config.config_id })
            .update({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
          await materializeRecurringServicePeriods(context, assignment.contractLineId);

          if (mode === 'writer') {
            const { servicePatch } = await trxWrite(serviceId, {
              current: [{ currency_code: 'CAD', rate: 1500 }],
              actorUserId: context.userId,
            });
            if (servicePatch.default_rate !== undefined) {
              await context.db('service_catalog')
                .where({ tenant: context.tenantId, service_id: serviceId })
                .update(servicePatch);
            }
          } else {
            const { ProductCatalogService } = await import('@/lib/api/services/ProductCatalogService');
            const productApi = new ProductCatalogService();
            vi.spyOn(productApi as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
            const updated = await productApi.update(
              serviceId,
              { currency_code: 'CAD', default_rate: 1500 } as never,
              { tenant: context.tenantId, userId: context.userId } as never,
            );
            expect(updated.prices?.map((price: any) => [price.currency_code, Number(price.rate)])).toEqual([['CAD', 1500]]);
          }

          // 1. Already-started USD service period still bills 1000 USD (resolver + BillingEngine).
          const inputs = await loadFixedLineRateInputs(context.db, context.tenantId, [assignment.contractLineId]);
          const bundle = inputs.get(assignment.contractLineId);
          if (!bundle) throw new Error('Expected fixed-line resolver bundle for legacy USD contract');
          expect(resolveFixedLineRate(toResolverInput(bundle, {
            start: yesterday,
            end: addDays(TODAY, 29),
          })).line.rateCents).toBe(1000);

          const cycleId = await context.createEntity('client_billing_cycles', {
            client_id: context.clientId,
            billing_cycle: 'monthly',
            effective_date: prevMonthStart,
            period_start_date: prevMonthStart,
            period_end_date: currMonthStart,
          }, 'billing_cycle_id');
          const invoice = await generateInvoiceForCycle(cycleId);
          if (!invoice || !('invoice_id' in invoice)) {
            throw new Error(`Expected invoice for already-started USD period: ${JSON.stringify(invoice)}`);
          }
          const invoiceRow = await context.db('invoices')
            .where({ tenant: context.tenantId, invoice_id: invoice.invoice_id })
            .first('currency_code');
          expect(invoiceRow?.currency_code).toBe('USD');
          const detail = await context.db('invoice_charge_details as d')
            .join('invoice_charges as c', function joinCharge() {
              this.on('c.item_id', '=', 'd.item_id').andOn('c.tenant', '=', 'd.tenant');
            })
            .where({ 'd.tenant': context.tenantId, 'd.config_id': config.config_id })
            .first('d.rate', 'c.unit_price', 'c.net_amount');
          expect(Number(detail.rate)).toBe(1000);
          expect(Number(detail.unit_price)).toBe(1000);
          expect(Number(detail.net_amount)).toBe(1000);

          // 2. Historical loadCatalogAsOf before today returns 1000 USD only.
          const historical = await loadCatalogAsOf(context.db, context.tenantId, yesterday, null, [serviceId]);
          expect(historical.map((row) => [row.currency, row.rateMinor])).toEqual([['USD', 1000]]);

          // 3. Current effective catalog/API read returns CAD 1500 only.
          const currentCatalog = await loadCatalogAsOf(context.db, context.tenantId, TODAY, null, [serviceId]);
          expect(currentCatalog.map((row) => [row.currency, row.rateMinor])).toEqual([['CAD', 1500]]);
          const currentPrices = await getServicePrices(serviceId);
          expect(Array.isArray(currentPrices) && currentPrices.map((row) => [row.currency_code, Number(row.rate)]))
            .toEqual([['CAD', 1500]]);
          if (mode === 'writer') {
            const { ServiceCatalogService } = await import('@/lib/api/services/ServiceCatalogService');
            const serviceApi = new ServiceCatalogService();
            vi.spyOn(serviceApi as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
            const read = await serviceApi.getById(serviceId, { tenant: context.tenantId, userId: context.userId } as never);
            expect(read?.prices?.map((price: any) => [price.currency_code, Number(price.rate)])).toEqual([['CAD', 1500]]);
          } else {
            const { ProductCatalogService } = await import('@/lib/api/services/ProductCatalogService');
            const productApi = new ProductCatalogService();
            vi.spyOn(productApi as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
            const read = await productApi.getById(serviceId, { tenant: context.tenantId, userId: context.userId } as never);
            expect(read?.prices?.map((price: any) => [price.currency_code, Number(price.rate)])).toEqual([['CAD', 1500]]);
          }

          // 4. Raw service_prices preserves 1970-01-01 USD 1000 + retired USD today + active CAD 1500 today.
          const history = (await tenantRows(serviceId)).map((row: any) => ({
            currency: row.currency_code,
            rate: Number(row.rate),
            date: calendarDateFromSqlDate(row.effective_date),
            retired: Boolean(row.is_retired),
          }));
          expect(history).toEqual([
            { currency: 'USD', rate: 1000, date: '1970-01-01', retired: false },
            { currency: 'CAD', rate: 1500, date: TODAY, retired: false },
            { currency: 'USD', rate: 1000, date: TODAY, retired: true },
          ]);
          expect(Number((await context.db('service_catalog').where({ tenant: context.tenantId, service_id: serviceId }).first('default_rate')).default_rate)).toBe(1500);
        } finally {
          await context.db('default_billing_settings')
            .insert({ tenant: context.tenantId, default_currency_code: 'USD' })
            .onConflict('tenant').merge({ default_currency_code: 'USD' });
        }
      },
    );
  });

  it('recovers a retired price only when its owning book is explicitly requested', async () => {
    const serviceId = await createTestService(context, { service_name: 'Retired snapshot owner', billing_method: 'fixed', default_rate: 100 });
    const bookId = await makeBook('Retired owner book', TODAY);
    const ordinary = await createTestService(context, { service_name: 'Retired ordinary', billing_method: 'fixed', default_rate: 100 });
    await context.db('service_prices').insert([
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1700, effective_date: TODAY, display_order: 0, price_book_id: bookId, is_retired: true },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: ordinary, currency_code: 'CAD', rate: 1700, effective_date: TODAY, display_order: 0, price_book_id: null, is_retired: true },
    ]);

    expect(await loadCatalogAsOf(context.db, context.tenantId, TODAY, null, [serviceId, ordinary]))
      .not.toContainEqual(expect.objectContaining({ currency: 'CAD', rateMinor: 1700 }));
    expect(await loadCatalogAsOf(context.db, context.tenantId, TODAY, uuidv4(), [serviceId]))
      .not.toContainEqual(expect.objectContaining({ currency: 'CAD', rateMinor: 1700 }));
    expect((await loadCatalogAsOf(context.db, context.tenantId, TODAY, bookId, [serviceId]))
      .find((row) => row.currency === 'CAD')).toMatchObject(
        { serviceId, currency: 'CAD', rateMinor: 1700, priceBookId: bookId, fromThisPriceBook: true, provenance: 'this price book' },
      );
  });

  describe('scheduled window never deletes price book rows', () => {
    async function seedScheduledBook() {
      const serviceId = await createTestService(context, { service_name: 'Managed Firewall', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('Next year', FUTURE_2);
      await stamp(serviceId, 300, FUTURE_2, book);
      return { serviceId, book };
    }

    it('writer: scheduled replaces only unaffiliated future rows', async () => {
      const { serviceId, book } = await seedScheduledBook();
      await trxWrite(serviceId, { scheduled: [{ currency_code: 'USD', rate: 150, effective_date: FUTURE }] });
      await trxWrite(serviceId, { scheduled: [{ currency_code: 'USD', rate: 160, effective_date: FUTURE }] });
      const rows = (await tenantRows(serviceId)).map(asTuple);
      expect(rows).toContainEqual(['USD', 160, FUTURE, null]);
      expect(rows).not.toContainEqual(['USD', 150, FUTURE, null]);
      expect(rows).toContainEqual(['USD', 300, FUTURE_2, book]);

      await trxWrite(serviceId, { scheduled: [] });
      expect((await tenantRows(serviceId)).map(asTuple)).toContainEqual(['USD', 300, FUTURE_2, book]);
    });

    it('writer: a price book row sent back unchanged is a no-op; a different rate at its key is refused', async () => {
      const { serviceId, book } = await seedScheduledBook();
      const result = await trxWrite(serviceId, { scheduled: [{ currency_code: 'USD', rate: 300, effective_date: FUTURE_2 }] });
      expect(result.unchangedPrices.map(asTuple)).toEqual([['USD', 300, FUTURE_2, book]]);
      await expect(
        trxWrite(serviceId, { scheduled: [{ currency_code: 'USD', rate: 310, effective_date: FUTURE_2 }] }),
      ).rejects.toThrow(/revise or withdraw the price book/);
      expect((await tenantRows(serviceId)).map(asTuple)).toContainEqual(['USD', 300, FUTURE_2, book]);
    });

    it('caller: ServiceCatalogService.update with scheduled_prices keeps the price book row, and the price book still resolves', async () => {
      const { ServiceCatalogService } = await import('@/lib/api/services/ServiceCatalogService');
      const { listPriceBooks, loadCatalogAsOf } = await import('@alga-psa/billing/lib/catalog/priceBooks');
      const { serviceId, book } = await seedScheduledBook();
      const service = new ServiceCatalogService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
      await service.update(
        serviceId,
        { scheduled_prices: [{ currency_code: 'USD', rate: 150, effective_date: FUTURE }] } as never,
        { tenant: context.tenantId, userId: context.userId } as never,
      );
      const rows = (await tenantRows(serviceId)).map(asTuple);
      expect(rows).toContainEqual(['USD', 150, FUTURE, null]);
      expect(rows).toContainEqual(['USD', 300, FUTURE_2, book]);

      const summary = (await listPriceBooks(context.db, context.tenantId)).find((b) => b.price_book_id === book);
      expect(summary).toBeTruthy();
      expect(summary!).toMatchObject({ status: 'scheduled', displayStatus: 'scheduled', itemCount: 1 });
      const asOfBook = (await loadCatalogAsOf(context.db, context.tenantId, FUTURE_2, book))
        .find((row) => row.serviceId === serviceId && row.currency === 'USD');
      expect(asOfBook).toMatchObject({ rateMinor: 300, priceBookId: book, fromThisPriceBook: true });
    });

    it('caller: ProductCatalogService.update with scheduled_prices keeps the price book row', async () => {
      const { ProductCatalogService } = await import('@/lib/api/services/ProductCatalogService');
      const { serviceId, book } = await seedScheduledBook();
      await context.db('service_catalog').where({ tenant: context.tenantId, service_id: serviceId }).update({ item_kind: 'product' });
      const service = new ProductCatalogService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
      await service.update(
        serviceId,
        { scheduled_prices: [{ currency_code: 'USD', rate: 150, effective_date: FUTURE }] } as never,
        { tenant: context.tenantId, userId: context.userId } as never,
      );
      expect((await tenantRows(serviceId)).map(asTuple)).toContainEqual(['USD', 300, FUTURE_2, book]);
    });
  });

  describe('T2: appendAt', () => {
    it('inserts dated rows stamped with the price book and the writer', async () => {
      const serviceId = await createTestService(context, { service_name: 'Appendable', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('2027', FUTURE, 'draft');
      const result = await trxWrite(serviceId, {
        appendAt: { effectiveDate: FUTURE, priceBookId: book, prices: [{ currency_code: 'USD', rate: 200 }, { currency_code: 'CAD', rate: 260 }] },
        actorUserId: context.userId,
      });
      expect(result.prices).toHaveLength(2);
      expect(result.servicePatch.default_rate).toBeUndefined();
      const rows = await tenantRows(serviceId);
      const appended = rows.filter((r: any) => r.price_book_id === book);
      expect(appended.map((r: any) => [r.currency_code, Number(r.rate)]).sort()).toEqual([['CAD', 260], ['USD', 200]]);
      expect(appended.every((r: any) => r.created_by === context.userId)).toBe(true);
      expect(rows.find((r: any) => r.price_book_id === null && r.currency_code === 'USD' && Number(r.rate) === 100)).toBeTruthy();
    });

    it('same rate and same pricebook is a no-op; the row is reported unchanged', async () => {
      const serviceId = await createTestService(context, { service_name: 'Idem', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('2027', FUTURE, 'draft');
      const input = { appendAt: { effectiveDate: FUTURE, priceBookId: book, prices: [{ currency_code: 'USD', rate: 200 }] } };
      await trxWrite(serviceId, input);
      const again = await trxWrite(serviceId, input);
      expect(again.unchangedPrices).toHaveLength(1);
      expect(await tenantRows(serviceId)).toHaveLength(2);
    });

    it('a different-rate conflict is an error that names the row, and nothing is written', async () => {
      const serviceId = await createTestService(context, { service_name: 'Clash', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('2027', FUTURE, 'draft');
      await trxWrite(serviceId, { appendAt: { effectiveDate: FUTURE, priceBookId: book, prices: [{ currency_code: 'USD', rate: 200 }] } });
      await expect(
        trxWrite(serviceId, { appendAt: { effectiveDate: FUTURE, priceBookId: book, prices: [{ currency_code: 'USD', rate: 210 }] } }),
      ).rejects.toThrow(new RegExp(`USD price 200 dated ${FUTURE} in price book ${book}`));
      expect(await tenantRows(serviceId)).toHaveLength(2);
    });

    it('the same rate from a different pricebook is a conflict', async () => {
      const serviceId = await createTestService(context, { service_name: 'Other', billing_method: 'fixed', default_rate: 100 });
      const a = await makeBook('A', FUTURE, 'draft');
      const b = await makeBook('B', FUTURE_2, 'draft');
      await trxWrite(serviceId, { appendAt: { effectiveDate: FUTURE, priceBookId: a, prices: [{ currency_code: 'USD', rate: 200 }] } });
      await expect(
        trxWrite(serviceId, { appendAt: { effectiveDate: FUTURE, priceBookId: b, prices: [{ currency_code: 'USD', rate: 200 }] } }),
      ).rejects.toThrow(/already has/);
    });

    it('a date before today is refused; today is allowed and updates default_rate', async () => {
      const serviceId = await createTestService(context, { service_name: 'Dated', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('Backdated', addDays(TODAY, -1), 'draft');
      await expect(
        trxWrite(serviceId, { appendAt: { effectiveDate: addDays(TODAY, -1), priceBookId: book, prices: [{ currency_code: 'USD', rate: 200 }] } }),
      ).rejects.toThrow(/before today/);
      const todayBook = await makeBook('Today', TODAY, 'draft');
      const ok = await trxWrite(serviceId, { appendAt: { effectiveDate: TODAY, priceBookId: todayBook, prices: [{ currency_code: 'USD', rate: 205 }] } });
      expect(ok.servicePatch.default_rate).toBe(205);
    });

    it('primaryCurrency: a new item written one currency at a time takes the job currency as primary and default_rate', async () => {
      const serviceId = await createTestService(context, { service_name: 'New in book', billing_method: 'fixed', default_rate: 0, seedServicePrice: false });
      const book = await makeBook('Created today', TODAY, 'draft');
      // The CAD record happens to be applied first; USD is the job currency.
      const first = await trxWrite(serviceId, { appendAt: { effectiveDate: TODAY, priceBookId: book, prices: [{ currency_code: 'CAD', rate: 25900 }], primaryCurrency: 'USD' } });
      expect(first.servicePatch.default_rate).toBe(25900);
      const second = await trxWrite(serviceId, { appendAt: { effectiveDate: TODAY, priceBookId: book, prices: [{ currency_code: 'USD', rate: 18900 }], primaryCurrency: 'USD' } });
      expect(second.servicePatch.default_rate).toBe(18900);
      const rows = await tenantRows(serviceId);
      expect(rows.map((r: any) => [r.currency_code, r.display_order]).sort()).toEqual([['CAD', 1], ['USD', 0]]);
    });

    it('primaryCurrency never reorders an item that already has earlier prices', async () => {
      const serviceId = await createTestService(context, { service_name: 'Priced in CAD', billing_method: 'fixed', default_rate: 500, currency_code: 'CAD' });
      const book = await makeBook('Adds USD', FUTURE, 'draft');
      await trxWrite(serviceId, { appendAt: { effectiveDate: FUTURE, priceBookId: book, prices: [{ currency_code: 'USD', rate: 400 }], primaryCurrency: 'USD' } });
      const rows = await tenantRows(serviceId);
      const usd = rows.find((r: any) => r.currency_code === 'USD');
      const cad = rows.find((r: any) => r.currency_code === 'CAD');
      expect(cad.display_order).toBe(0);
      expect(usd.display_order).toBe(1);
    });

    it('scheduledAt (rollout dialog) still merges its own previous scheduled row, and refuses a pricebook row', async () => {
      const serviceId = await createTestService(context, { service_name: 'Rollout', billing_method: 'fixed', default_rate: 100 });
      await trxWrite(serviceId, { scheduledAt: { effectiveDate: FUTURE, prices: [{ currency_code: 'USD', rate: 200 }] } });
      await trxWrite(serviceId, { scheduledAt: { effectiveDate: FUTURE, prices: [{ currency_code: 'USD', rate: 220 }] } });
      const future = (await tenantRows(serviceId)).filter((r: any) => asTuple(r)[2] === FUTURE);
      expect(future.map((r: any) => Number(r.rate))).toEqual([220]);
      const book = await makeBook('Held', FUTURE_2, 'scheduled');
      await stamp(serviceId, 300, FUTURE_2, book);
      await expect(
        trxWrite(serviceId, { scheduledAt: { effectiveDate: FUTURE_2, prices: [{ currency_code: 'USD', rate: 310 }] } }),
      ).rejects.toThrow(/already has/);
    });
  });

  it('draft price rows stay invisible to billing resolution until the book publishes', async () => {
    const serviceId = await createTestService(context, { service_name: 'Atomic visibility', billing_method: 'fixed', default_rate: 100 });
    const assignment = await createFixedPlanAssignment(context, serviceId, { planName: 'Atomic visibility contract' });
    await context.db('contract_lines').where({ contract_line_id: assignment.contractLineId })
      .update({ rate_provenance: 'inherited', custom_rate: null });
    await context.db('contract_line_service_fixed_config')
      .whereIn('config_id', context.db('contract_line_service_configuration').select('config_id').where({ contract_line_id: assignment.contractLineId }))
      .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });
    await materializeRecurringServicePeriods(context, assignment.contractLineId);

    const draftId = await makeBook('Interrupted today', TODAY, 'draft');
    const jobId = uuidv4();
    const priceId = uuidv4();
    await context.db('migration_jobs').insert({
      tenant: context.tenantId,
      migration_job_id: jobId,
      owner_user_id: context.userId,
      source_file_name: 'interrupted.amp',
      package_sha256: 'interrupted-test',
      state: 'applying',
      price_book_id: draftId,
      price_book_currency_code: 'USD',
    });
    await context.db('catalog_price_book_staged_prices').insert({
      tenant: context.tenantId,
      staged_price_id: uuidv4(),
      migration_job_id: jobId,
      price_book_id: draftId,
      price_id: priceId,
      service_id: serviceId,
      currency_code: 'USD',
      rate: 250,
      effective_date: TODAY,
      primary_currency_code: 'USD',
      created_by: context.userId,
    });

    // This action reads rates through the same fixed-line resolver used by billing.
    // A partially processed draft must leave both the displayed old rate and the
    // contract's current calculation on the prior published catalog price.
    const unpublished = await previewServicePriceChange(serviceId, 300, TODAY);
    expect('oldRateCents' in unpublished && unpublished.oldRateCents).toBe(100);
    if ('willChange' in unpublished) {
      expect(unpublished.willChange.map((line) => [line.currentRateCents, line.newRateCents])).toEqual([[100, 300]]);
    } else {
      throw new Error('price preview failed');
    }

    await context.db.transaction(async (trx) => {
      await markPriceBookApplied(trx, context.tenantId, draftId, context.userId);
      await publishStagedPriceBookRates(trx, context.tenantId, jobId, draftId, TODAY);
    });
    const published = await previewServicePriceChange(serviceId, 300, TODAY);
    expect('oldRateCents' in published && published.oldRateCents).toBe(250);
    if ('willChange' in published) expect(published.willChange[0].currentRateCents).toBe(250);

    // Discard removes any unpublished rows so a replacement can use the same date.
    const abandonedId = await makeBook('Abandoned', FUTURE, 'draft');
    await stamp(serviceId, 999, FUTURE, abandonedId);
    const { discardDraftPriceBook } = await import('@alga-psa/billing/lib/catalog/priceBooks');
    await context.db.transaction((trx) => discardDraftPriceBook(trx, context.tenantId, abandonedId, context.userId));
    expect(await context.db('service_prices').where({ price_book_id: abandonedId })).toHaveLength(0);
  });

  it('classifies the first effective catalog rate as a catalog change with its invoice delta', async () => {
    await context.db('default_billing_settings')
      .insert({ tenant: context.tenantId, default_currency_code: 'USD' })
      .onConflict('tenant')
      .merge({ default_currency_code: 'USD' });
    const serviceId = await createTestService(context, { service_name: 'First catalog currency', billing_method: 'fixed', default_rate: 100 });
    const assignment = await createFixedPlanAssignment(context, serviceId, { planName: 'Legacy catalog member' });
    await context.db('contract_lines').where({ contract_line_id: assignment.contractLineId })
      .update({ rate_provenance: 'inherited', custom_rate: null });
    await context.db('contract_line_service_fixed_config')
      .whereIn('config_id', context.db('contract_line_service_configuration').select('config_id').where({ contract_line_id: assignment.contractLineId }))
      .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });
    await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId }).del();
    await materializeRecurringServicePeriods(context, assignment.contractLineId);

    const impact = await previewCatalogPriceChanges(context.db, context.tenantId, [
      { serviceId, currency: 'USD', newRateCents: 125 },
    ], TODAY);
    expect(impact.willChange.map((line) => [line.currentRateCents, line.newRateCents, line.deltaCents]))
      .toContainEqual([100, 125, 25]);
    expect(impact.custom).toHaveLength(0);
    expect(impact.totalMonthlyDeltaByCurrency.USD).toBe(25);
  });

  it('shows the period used and normalizes quarterly impact to a monthly amount', async () => {
    const serviceId = await createTestService(context, { service_name: 'Quarterly catalog member', billing_method: 'fixed', default_rate: 100 });
    const assignment = await createFixedPlanAssignment(context, serviceId, { planName: 'Quarterly inherited contract' });
    const contractAssignment = await context.db('client_contracts').where({ contract_id: assignment.contractId }).first('client_id');
    await context.db('clients').where({ client_id: contractAssignment.client_id }).update({ billing_cycle: 'quarterly' });
    await context.db('contract_lines').where({ contract_line_id: assignment.contractLineId }).update({ billing_frequency: 'monthly', cadence_owner: 'client', rate_provenance: 'inherited', custom_rate: null });
    await context.db('contract_line_service_fixed_config')
      .whereIn('config_id', context.db('contract_line_service_configuration').select('config_id').where({ contract_line_id: assignment.contractLineId }))
      .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });
    await materializeRecurringServicePeriods(context, assignment.contractLineId);

    const impact = await previewCatalogPriceChanges(context.db, context.tenantId, [
      { serviceId, currency: 'USD', newRateCents: 151 },
    ], TODAY);
    expect(impact.willChange).toHaveLength(1);
    expect(impact.willChange[0]).toMatchObject({
      servicePeriodStart: expect.any(String),
      servicePeriodEnd: expect.any(String),
      currentRateCents: 100,
      newRateCents: 151,
      deltaCents: 51,
    });
    expect(impact.totalMonthlyDeltaByCurrency.USD).toBe(17);

    const period = impact.willChange[0];
    const readBilledPeriodRate = async () => {
      const inputs = await loadFixedLineRateInputs(context.db, context.tenantId, [assignment.contractLineId]);
      const bundle = inputs.get(assignment.contractLineId);
      if (!bundle) throw new Error('Expected the quarterly contract line in billing resolution');
      return resolveFixedLineRate(toResolverInput(bundle, {
        start: period.servicePeriodStart!, end: period.servicePeriodEnd!,
      })).line.rateCents;
    };
    expect(await readBilledPeriodRate()).toBe(100);
    await trxWrite(serviceId, { current: [{ currency_code: 'USD', rate: 151 }] });
    expect(await readBilledPeriodRate()).toBe(151);
    expect((151 - 100) / 3).toBe(impact.totalMonthlyDeltaByCurrency.USD);
  });

  it('publishes staged currencies atomically, rejects a second same-day rate, and keeps the primary mirror', async () => {
    const serviceId = await createTestService(context, { service_name: 'Publication race', billing_method: 'fixed', default_rate: 100 });
    const bookId = await makeBook('Race today', TODAY, 'draft');
    const jobOne = uuidv4(); const jobTwo = uuidv4(); const jobThree = uuidv4();
    await context.db('migration_jobs').insert([jobOne, jobTwo, jobThree].map((migration_job_id) => ({
      tenant: context.tenantId, migration_job_id, owner_user_id: context.userId,
      source_file_name: `${migration_job_id}.amp`, package_sha256: migration_job_id,
      state: 'applying', price_book_id: bookId, price_book_currency_code: 'USD',
    })));
    await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'USD', effective_date: '1970-01-01' })
      .update({ rate: 100, price_book_id: null });
    const stage = (migrationJobId: string, currency: string, rate: number, primary = 'USD') => context.db('catalog_price_book_staged_prices').insert({
      tenant: context.tenantId, staged_price_id: uuidv4(), migration_job_id: migrationJobId, price_book_id: bookId,
      price_id: uuidv4(), service_id: serviceId, currency_code: currency, rate, effective_date: TODAY,
      primary_currency_code: primary, created_by: context.userId,
    });
    await stage(jobOne, 'USD', 120);
    await stage(jobTwo, 'USD', 130);

    await context.db.transaction(async (trx) => {
      await markPriceBookApplied(trx, context.tenantId, bookId, context.userId, TODAY);
      await publishStagedPriceBookRates(trx, context.tenantId, jobOne, bookId, TODAY);
    });
    await expect(context.db.transaction((trx) => publishStagedPriceBookRates(trx, context.tenantId, jobTwo, bookId, TODAY)))
      .rejects.toThrow(/already effective/);
    expect(Number((await context.db('service_prices').where({ service_id: serviceId, currency_code: 'USD', effective_date: TODAY }).first()).rate)).toBe(120);
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(120);

    await stage(jobThree, 'CAD', 80);
    await context.db.transaction((trx) => publishStagedPriceBookRates(trx, context.tenantId, jobThree, bookId, TODAY));
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(120);
  });

  it('keeps an existing CAD primary mirror when the book only changes EUR', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'CAD primary with EUR change', billing_method: 'fixed', default_rate: 1000, currency_code: 'CAD',
    });
    const bookId = await makeBook('EUR today', TODAY, 'draft');
    const migrationJobId = uuidv4();
    await context.db('migration_jobs').insert({
      tenant: context.tenantId,
      migration_job_id: migrationJobId,
      owner_user_id: context.userId,
      source_file_name: `${migrationJobId}.amp`,
      package_sha256: migrationJobId,
      state: 'applying',
      price_book_id: bookId,
      price_book_currency_code: 'EUR',
    });
    await context.db('catalog_price_book_staged_prices').insert({
      tenant: context.tenantId,
      staged_price_id: uuidv4(),
      migration_job_id: migrationJobId,
      price_book_id: bookId,
      price_id: uuidv4(),
      service_id: serviceId,
      currency_code: 'EUR',
      rate: 1250,
      effective_date: TODAY,
      primary_currency_code: 'EUR',
      created_by: context.userId,
    });

    await context.db.transaction(async (trx) => {
      await markPriceBookApplied(trx, context.tenantId, bookId, context.userId, TODAY);
      await publishStagedPriceBookRates(trx, context.tenantId, migrationJobId, bookId, TODAY);
    });

    const primary = await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD' })
      .where('effective_date', '<=', TODAY).orderBy('effective_date', 'desc').first();
    const imported = await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'EUR', effective_date: TODAY }).first();
    expect(primary).toMatchObject({ display_order: 0 });
    expect(Number(primary.rate)).toBe(1000);
    expect(Number(imported.rate)).toBe(1250);
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(1000);
  });

  it('keeps each currency display order from its effective published row when primary currency changes', async () => {
    await context.db('default_billing_settings')
      .insert({ tenant: context.tenantId, default_currency_code: 'CAD', zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false })
      .onConflict('tenant').merge({ default_currency_code: 'CAD' });
    const serviceId = await createTestService(context, {
      service_name: 'Switched primary currency', billing_method: 'fixed', default_rate: 900,
      currency_code: 'CAD', seedServicePrice: false,
    });
    const initialDate = addDays(TODAY, -60);
    const switchDate = addDays(TODAY, -30);
    const initialBook = await makeBook('CAD primary history', initialDate);
    const switchBook = await makeBook('EUR primary history', switchDate);
    await context.db('service_prices').insert([
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1000, effective_date: initialDate, display_order: 0, price_book_id: initialBook },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1100, effective_date: switchDate, display_order: 1, price_book_id: switchBook },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'EUR', rate: 900, effective_date: switchDate, display_order: 0, price_book_id: switchBook },
    ]);

    const firstDate = TODAY;
    const nextDate = addDays(firstDate, 1);
    const publishOne = async (date: string, currency: string, rate: number, name: string) => {
      const bookId = await makeBook(name, date, 'draft');
      const migrationJobId = uuidv4();
      await context.db('migration_jobs').insert({
        tenant: context.tenantId, migration_job_id: migrationJobId, owner_user_id: context.userId,
        source_file_name: `${name}.amp`, package_sha256: migrationJobId, state: 'applying',
        price_book_id: bookId, price_book_currency_code: currency,
      });
      await context.db('catalog_price_book_staged_prices').insert({
        tenant: context.tenantId, staged_price_id: uuidv4(), migration_job_id: migrationJobId,
        price_book_id: bookId, price_id: uuidv4(), service_id: serviceId,
        currency_code: currency, rate, effective_date: date, primary_currency_code: 'CAD', created_by: context.userId,
      });
      await context.db.transaction(async (trx) => {
        await markPriceBookApplied(trx, context.tenantId, bookId, context.userId, date);
        await publishStagedPriceBookRates(trx, context.tenantId, migrationJobId, bookId, date);
      });
    };

    await publishOne(firstDate, 'CAD', 1250, 'CAD price after currency switch');
    const cadAsOfFirstDate = await context.db('service_prices')
      .where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD' })
      .where('effective_date', '<=', firstDate).orderBy('effective_date', 'desc').first();
    expect([Number(cadAsOfFirstDate.rate), Number(cadAsOfFirstDate.display_order)]).toEqual([1250, 1]);
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(900);

    await publishOne(nextDate, 'EUR', 950, 'EUR price after currency switch');
    const eurAsOfNextDate = await context.db('service_prices')
      .where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'EUR' })
      .where('effective_date', '<=', nextDate).orderBy('effective_date', 'desc').first();
    expect([Number(eurAsOfNextDate.rate), Number(eurAsOfNextDate.display_order)]).toEqual([950, 0]);
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(950);
  });

  it('keeps the catalog-editor primary when publishing over a demoted currency with stale primary history', async () => {
    await context.db('default_billing_settings')
      .insert({ tenant: context.tenantId, default_currency_code: 'CAD', zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false })
      .onConflict('tenant').merge({ default_currency_code: 'CAD' });
    const serviceId = await createTestService(context, {
      service_name: 'Catalog editor currency switch', billing_method: 'fixed', default_rate: 1000,
      currency_code: 'CAD', seedServicePrice: false,
    });
    const staleCadDate = addDays(TODAY, -10);
    const cadDate = addDays(TODAY, -5);
    const eurDate = addDays(TODAY, -20);
    const staleCadBook = await makeBook('Stale CAD primary row', staleCadDate);
    const cadBook = await makeBook('Latest CAD rate', cadDate);
    const eurBook = await makeBook('Unchanged EUR rate', eurDate);
    await context.db('service_prices').insert([
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1000, effective_date: staleCadDate, display_order: 0, price_book_id: staleCadBook },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 1000, effective_date: cadDate, display_order: 0, price_book_id: cadBook },
      { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'EUR', rate: 900, effective_date: eurDate, display_order: 1, price_book_id: eurBook },
    ]);

    // Use the catalog editor service path to promote EUR's unchanged $9.00 row
    // and demote CAD while leaving the older CAD display-order row in history.
    const { ServiceCatalogService } = await import('@/lib/api/services/ServiceCatalogService');
    const service = new ServiceCatalogService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });
    await service.update(
      serviceId,
      { prices: [{ currency_code: 'EUR', rate: 900 }, { currency_code: 'CAD', rate: 1000 }] } as never,
      { tenant: context.tenantId, userId: context.userId } as never,
    );
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(900);

    const effectiveDate = addDays(TODAY, 1);
    const bookId = await makeBook('CAD import after editor switch', effectiveDate, 'draft');
    const migrationJobId = uuidv4();
    await context.db('migration_jobs').insert({
      tenant: context.tenantId, migration_job_id: migrationJobId, owner_user_id: context.userId,
      source_file_name: 'CAD-import.amp', package_sha256: migrationJobId, state: 'applying',
      price_book_id: bookId, price_book_currency_code: 'CAD',
    });
    await context.db('catalog_price_book_staged_prices').insert({
      tenant: context.tenantId, staged_price_id: uuidv4(), migration_job_id: migrationJobId,
      price_book_id: bookId, price_id: uuidv4(), service_id: serviceId, currency_code: 'CAD',
      rate: 1250, effective_date: effectiveDate, primary_currency_code: 'CAD', created_by: context.userId,
    });
    await context.db.transaction(async (trx) => {
      await markPriceBookApplied(trx, context.tenantId, bookId, context.userId, effectiveDate);
      await publishStagedPriceBookRates(trx, context.tenantId, migrationJobId, bookId, effectiveDate);
    });

    const cad = await context.db('service_prices').where({ service_id: serviceId, currency_code: 'CAD' })
      .where('effective_date', '<=', effectiveDate).orderBy('effective_date', 'desc').first();
    const eur = await context.db('service_prices').where({ service_id: serviceId, currency_code: 'EUR' })
      .where('effective_date', '<=', effectiveDate).orderBy('effective_date', 'desc').first();
    expect([Number(cad.rate), Number(cad.display_order)]).toEqual([1250, 1]);
    expect([Number(eur.rate), Number(eur.display_order)]).toEqual([900, 0]);
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(900);
  });

  it('preserves legacy CAD period history when EUR publishes first and CAD publishes the next day', async () => {
    await context.db('default_billing_settings')
      .insert({ tenant: context.tenantId, default_currency_code: 'CAD', zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false })
      .onConflict('tenant').merge({ default_currency_code: 'CAD' });
    const serviceId = await createTestService(context, {
      service_name: 'Legacy CAD service', billing_method: 'fixed', default_rate: 1000,
      currency_code: 'CAD', seedServicePrice: false,
    });
    const assignment = await createFixedPlanAssignment(context, serviceId, {
      planName: 'Legacy CAD period member', baseRateCents: 1000,
    });
    await context.db('contracts').where({ contract_id: assignment.contractId }).update({ currency_code: 'CAD' });
    await context.db('contract_lines').where({ contract_line_id: assignment.contractLineId })
      .update({ rate_provenance: 'inherited', custom_rate: null });
    await context.db('contract_line_service_fixed_config')
      .whereIn('config_id', context.db('contract_line_service_configuration').select('config_id').where({ contract_line_id: assignment.contractLineId }))
      .update({ rate_provenance: 'inherited', base_rate: null, base_rate_basis: null });

    const nextDay = addDays(TODAY, 1);
    const readPeriodRate = async (start: string, end: string) => {
      const inputs = await loadFixedLineRateInputs(context.db, context.tenantId, [assignment.contractLineId]);
      const bundle = inputs.get(assignment.contractLineId);
      if (!bundle) throw new Error('Expected a loaded fixed-line resolver bundle');
      return resolveFixedLineRate(toResolverInput(bundle, { start, end })).line.rateCents;
    };
    expect(await readPeriodRate(TODAY, nextDay)).toBe(1000);

    const makeStage = async (effectiveDate: string, currency: string, rate: number, name: string) => {
      const bookId = await makeBook(name, effectiveDate, 'draft');
      const jobId = uuidv4();
      await context.db('migration_jobs').insert({
        tenant: context.tenantId, migration_job_id: jobId, owner_user_id: context.userId,
        source_file_name: `${name}.csv`, package_sha256: jobId, state: 'applying',
        price_book_id: bookId, price_book_currency_code: currency,
      });
      await context.db('catalog_price_book_staged_prices').insert({
        tenant: context.tenantId, staged_price_id: uuidv4(), migration_job_id: jobId, price_book_id: bookId,
        price_id: uuidv4(), service_id: serviceId, currency_code: currency, rate,
        effective_date: effectiveDate, primary_currency_code: currency, created_by: context.userId,
      });
      return { bookId, jobId };
    };

    const eur = await makeStage(TODAY, 'EUR', 800, 'Legacy EUR first');
    await context.db.transaction(async (trx) => {
      await markPriceBookApplied(trx, context.tenantId, eur.bookId, context.userId, TODAY);
      await publishStagedPriceBookRates(trx, context.tenantId, eur.jobId, eur.bookId, TODAY);
    });
    expect(await readPeriodRate(TODAY, nextDay)).toBe(1000);
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(1000);
    expect(Number((await context.db('service_prices').where({ service_id: serviceId, currency_code: 'EUR' }).first()).display_order)).toBeGreaterThan(0);

    const cad = await makeStage(nextDay, 'CAD', 1250, 'Legacy CAD next day');
    await context.db.transaction(async (trx) => {
      await markPriceBookApplied(trx, context.tenantId, cad.bookId, context.userId, nextDay);
      await publishStagedPriceBookRates(trx, context.tenantId, cad.jobId, cad.bookId, nextDay);
    });
    expect(await readPeriodRate(TODAY, nextDay)).toBe(1000);
    expect(await readPeriodRate(nextDay, addDays(nextDay, 30))).toBe(1250);
    expect(Number((await context.db('service_catalog').where({ service_id: serviceId }).first()).default_rate)).toBe(1250);
    const cadHistory = await context.db('service_prices').where({ service_id: serviceId, currency_code: 'CAD' }).orderBy('effective_date');
    expect(cadHistory.map((row: any) => [Number(row.rate), String(new Date(row.effective_date).toISOString().slice(0, 10)), row.display_order]))
      .toEqual([[1000, '1970-01-01', 0], [1250, nextDay, 0]]);
  });

  describe('removing a currency (spec 3.3)', () => {
    it('previewServicePriceRemoval counts the rows a save would delete and names the price books, writing nothing', async () => {
      const serviceId = await createTestService(context, { service_name: 'Removal item', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('2024 CAD', '2024-01-01');
      const futureBookDate = addDays(TODAY, 45);
      const futureBook = await makeBook('Future CAD', futureBookDate);
      await context.db('service_prices').insert([
        { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 130, effective_date: '1970-01-01', display_order: 1 },
        { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 140, effective_date: '2024-01-01', display_order: 1, price_book_id: book },
        { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 150, effective_date: addDays(TODAY, 30), display_order: 1 },
        { price_id: uuidv4(), tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', rate: 160, effective_date: futureBookDate, display_order: 1, price_book_id: futureBook },
      ]);
      const total = (await tenantRows(serviceId)).length;

      const dropCad = await previewServicePriceRemoval(serviceId, ['USD']);
      // The future CAD row is outside the current window, so only the two historical rows count.
      expect(dropCad).toMatchObject({ removedCount: 2, currentRetiredCount: 1, ordinaryFutureClearedCount: 1, currencies: ['CAD'], priceBookNames: ['Future CAD'], preservedHistoricalCount: 2, preservedPublishedBookCount: 1 });
      expect(await previewServicePriceRemoval(serviceId, ['USD', 'CAD'])).toMatchObject({ removedCount: 0, currencies: [], preservedHistoricalCount: 0, preservedPublishedBookCount: 0 });
      expect(await previewServicePriceRemoval(serviceId, [])).toMatchObject({ removedCount: 3, currencies: ['CAD', 'USD'] });
      expect((await tenantRows(serviceId)).length).toBe(total);

      // And the writer deletes exactly what the preview said.
      await trxWrite(serviceId, { current: [{ currency_code: 'USD', rate: 100 }] });
      const retainedCad = (await tenantRows(serviceId)).filter((r: any) => r.currency_code === 'CAD');
      expect(retainedCad.map((r: any) => Number(r.rate))).toEqual([130, 140, 140, 160]);
      const retirement = retainedCad.find((r: any) => r.is_retired);
      expect(new Date(retirement.effective_date).toISOString().slice(0, 10)).toBe(TODAY);
    });

    it('retires a same-day published price without losing its book snapshot or audit identity', async () => {
      const serviceId = await createTestService(context, { service_name: 'Same-day retirement', billing_method: 'fixed', default_rate: 100 });
      const bookId = await makeBook('Same-day published book', TODAY);
      await stamp(serviceId, 1750, TODAY, bookId, 'CAD');

      const preview = await previewServicePriceRemoval(serviceId, ['USD']);
      expect(preview).toMatchObject({ currentRetiredCount: 1, ordinaryFutureClearedCount: 0, preservedPublishedBookCount: 0 });
      await trxWrite(serviceId, { current: [{ currency_code: 'USD', rate: 100 }] });

      const retired = await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId, currency_code: 'CAD', effective_date: TODAY }).first();
      expect(retired).toMatchObject({ price_book_id: bookId, is_retired: true, rate: 1750 });
      const audit = await context.db('audit_logs').where({ operation: 'service_price.price_book_row_retired', record_id: retired.price_id }).first();
      expect(audit.details).toMatchObject({ service_id: serviceId, currency_code: 'CAD', effective_date: TODAY, price_book_id: bookId });
      expect(Number(audit.changed_data.rate.old)).toBe(1750);

      const current = await loadCatalogAsOf(context.db, context.tenantId, TODAY, null, [serviceId]);
      expect(current.some((row) => row.serviceId === serviceId && row.currency === 'CAD')).toBe(false);
      const bookSnapshot = await loadCatalogAsOf(context.db, context.tenantId, TODAY, bookId, [serviceId]);
      expect(bookSnapshot.find((row) => row.serviceId === serviceId && row.currency === 'CAD')).toMatchObject({ rateMinor: 1750, priceBookId: bookId, fromThisPriceBook: true });
    });
  });

  describe('review repair: preview basis, assignments, line dates and scheduled order', () => {
    it('shows two offsetting catalog changes as a zero catalog delta, not a custom price', async () => {
      const serviceA = await createTestService(context, { service_name: 'Basis offset A', billing_method: 'fixed', default_rate: 100 });
      const serviceB = await createTestService(context, { service_name: 'Basis offset B', billing_method: 'fixed', default_rate: 100 });
      const assignment = await createFixedPlanAssignment(context, serviceA, {
        planName: 'Offsetting catalog line', baseRateCents: 200, quantity: 1,
      });
      await addServiceToFixedPlan(context, assignment.contractLineId, serviceB, { detailBaseRateCents: 100 });
      await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId })
        .update({ custom_rate: null, rate_provenance: 'inherited' });
      const configs = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId }).select('config_id');
      await context.db('contract_line_service_fixed_config')
        .whereIn('config_id', configs.map((config: any) => config.config_id))
        .update({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
      await context.db('service_prices').where({ tenant: context.tenantId }).whereIn('service_id', [serviceA, serviceB]).update({ rate: 100 });
      await materializeRecurringServicePeriods(context, assignment.contractLineId);

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId, [
        { serviceId: serviceA, currency: 'USD', newRateCents: 150 },
        { serviceId: serviceB, currency: 'USD', newRateCents: 50 },
      ], TODAY);
      const row = preview.willChange.find((candidate) => candidate.contractLineId === assignment.contractLineId);
      expect(row).toMatchObject({
        currentRateCents: 200, newRateCents: 200, deltaCents: 0, pricingBasis: 'catalog',
      });
      expect(preview.custom.some((candidate) => candidate.contractLineId === assignment.contractLineId)).toBe(false);
      expect(preview.totalMonthlyDeltaByCurrency.USD ?? 0).toBe(0);
    });

    it('shows a first usable catalog rate as a catalog change with an unknown prior amount', async () => {
      await context.db('default_billing_settings').where({ tenant: context.tenantId }).del();
      try {
        const serviceId = await createTestService(context, {
          service_name: 'First usable catalog rate', billing_method: 'fixed', default_rate: 800, seedServicePrice: false,
        });
        const assignment = await createFixedPlanAssignment(context, serviceId, {
          planName: 'First usable rate line', baseRateCents: 800, quantity: 1, startDate: '2027-01-01', billingTiming: 'advance',
        });
        await context.db('contracts').where({ tenant: context.tenantId, contract_id: assignment.contractId }).update({ currency_code: 'CAD' });
        await context.db('clients').where({ tenant: context.tenantId, client_id: context.clientId }).update({ default_currency_code: 'CAD' });
        const config = await context.db('contract_line_service_configuration')
          .where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId, service_id: serviceId }).first('config_id');
        await context.db('contract_line_service_fixed_config').where({ tenant: context.tenantId, config_id: config.config_id })
          .update({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
        await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId })
          .update({ custom_rate: null, rate_provenance: 'inherited' });
        await materializeRecurringServicePeriods(context, assignment.contractLineId);

        const preview = await previewCatalogPriceChanges(context.db, context.tenantId, [
          { serviceId, currency: 'CAD', newRateCents: 1200 },
        ], '2027-01-01');
        const row = preview.willChange.find((candidate) => candidate.contractLineId === assignment.contractLineId);
        expect(row).toMatchObject({
          currentRateCents: null, newRateCents: 1200, deltaCents: null, pricingBasis: 'catalog', provenance: 'inherited',
        });
        expect(preview.unreviewed.some((candidate) => candidate.contractLineId === assignment.contractLineId)).toBe(false);
      } finally {
        await context.db('default_billing_settings').insert({ tenant: context.tenantId, default_currency_code: 'USD' })
          .onConflict('tenant').merge({ default_currency_code: 'USD' });
      }
    });

    it('keeps a genuine override out of catalog changes and states its basis', async () => {
      const serviceId = await createTestService(context, { service_name: 'Override basis', billing_method: 'fixed', default_rate: 100 });
      const assignment = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Override basis line', baseRateCents: 3000, quantity: 1,
      });
      await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId })
        .update({ custom_rate: 3000, rate_provenance: 'custom' });
      const config = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId, service_id: serviceId }).first('config_id');
      await context.db('contract_line_service_fixed_config').where({ tenant: context.tenantId, config_id: config.config_id })
        .update({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
      await materializeRecurringServicePeriods(context, assignment.contractLineId);

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId, [
        { serviceId, currency: 'USD', newRateCents: 150 },
      ], TODAY);
      const row = preview.custom.find((candidate) => candidate.contractLineId === assignment.contractLineId);
      expect(row).toMatchObject({ currentRateCents: 3000, newRateCents: 3000, deltaCents: 0, pricingBasis: 'override' });
    });

    it('prices one preview row per active client assignment and scopes the invoice lookup to that client', async () => {
      const serviceId = await createTestService(context, { service_name: 'Two client assignment', billing_method: 'fixed', default_rate: 100 });
      const assignment = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Two client contracts', baseRateCents: 100, quantity: 1, startDate: TODAY, billingTiming: 'advance',
      });
      await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId })
        .update({ custom_rate: null, rate_provenance: 'inherited', cadence_owner: 'client', billing_timing: 'advance' });
      const config = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId, service_id: serviceId }).first('config_id');
      await context.db('contract_line_service_fixed_config').where({ tenant: context.tenantId, config_id: config.config_id })
        .update({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
      await context.db('clients').where({ tenant: context.tenantId, client_id: context.clientId }).update({ billing_cycle: 'monthly' });
      const secondClientId = await context.createEntity('clients', {
        client_name: 'Second assignment client', billing_cycle: 'monthly',
      }, 'client_id');
      for (const [clientId, day] of [[context.clientId, 1], [secondClientId, 15]] as const) {
        await context.db('client_billing_settings').insert({
          tenant: context.tenantId, client_id: clientId, zero_dollar_invoice_handling: 'normal',
          suppress_zero_dollar_invoices: false, enable_credit_expiration: false,
          billing_cycle_anchor_day_of_month: day,
        }).onConflict(['tenant', 'client_id']).merge({ billing_cycle_anchor_day_of_month: day });
      }
      await context.db('client_contracts').insert({
        tenant: context.tenantId, client_contract_id: uuidv4(), client_id: secondClientId,
        contract_id: assignment.contractId, start_date: TODAY, end_date: null, is_active: true, status: 'pending',
      });

      const changes = [{ serviceId, currency: 'USD', newRateCents: 115 }];
      const before = await previewCatalogPriceChanges(context.db, context.tenantId, changes, TODAY);
      const rows = before.willChange.filter((candidate) => candidate.contractLineId === assignment.contractLineId);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.clientId))).toEqual(new Set([context.clientId, secondClientId]));
      // Both assignments start on TODAY inside different billing cycles, so their
      // clipped partial-start windows share start=TODAY but end on distinct anchors.
      expect(new Set(rows.map((row) => `${row.servicePeriodStart}/${row.servicePeriodEnd}`)).size).toBe(2);
      expect(before.totalMonthlyDeltaByCurrency.USD).toBe(30);

      const clientARow = rows.find((row) => row.clientId === context.clientId)!;
      const cycleStart = clientARow.servicePeriodStart;
      const cycleEnd = clientARow.servicePeriodEnd;
      const cycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId, billing_cycle: 'monthly', effective_date: cycleStart,
        period_start_date: cycleStart, period_end_date: cycleEnd,
      }, 'billing_cycle_id');
      await context.createEntity('invoices', {
        invoice_number: `PB-${uuidv4().slice(0, 8)}`, invoice_date: cycleStart, due_date: cycleEnd,
        status: 'draft', client_id: context.clientId, currency_code: 'USD', is_manual: false, total_amount: 0,
        billing_cycle_id: cycleId,
      }, 'invoice_id');

      const after = await previewCatalogPriceChanges(context.db, context.tenantId, changes, TODAY);
      const afterRows = after.willChange.filter((candidate) => candidate.contractLineId === assignment.contractLineId);
      const afterA = afterRows.find((row) => row.clientId === context.clientId)!;
      const afterB = afterRows.find((row) => row.clientId === secondClientId)!;
      expect(afterA.servicePeriodStart > cycleStart).toBe(true);
      expect(afterA.skippedInvoicedPeriods?.map((period) => period.start)).toContain(cycleStart);
      // The other client's first eligible period is untouched by the first client's invoice.
      expect(afterB.servicePeriodStart).toBe(rows.find((row) => row.clientId === secondClientId)!.servicePeriodStart);
    });

    it('reconciles partial-start and partial-end fixed line previews with generated invoices', async () => {
      await setupClientTaxConfiguration(context, {
        regionCode: 'US-NY', regionName: 'New York', description: 'NY State Tax',
        startDate: '2020-01-01T00:00:00.000Z', taxPercentage: 0,
      });
      await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });
      await context.db('next_number').where({ tenant: context.tenantId, entity_type: 'INVOICE' }).del();
      await context.db('next_number').insert({
        tenant: context.tenantId, entity_type: 'INVOICE', prefix: 'INV-', last_number: 0, initial_value: 1, padding_length: 6,
      });

      const makeLine = async (name: string, lineStart: string, lineEnd: string | null, rate = 100) => {
        const serviceId = await createTestService(context, { service_name: name, billing_method: 'fixed', default_rate: rate });
        const assignment = await createFixedPlanAssignment(context, serviceId, {
          planName: name, baseRateCents: rate, quantity: 1, startDate: '2027-01-01', billingTiming: 'advance', enableProration: true,
        });
        await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId })
          .update({ custom_rate: null, rate_provenance: 'inherited', start_date: lineStart, end_date: lineEnd });
        const config = await context.db('contract_line_service_configuration')
          .where({ tenant: context.tenantId, contract_line_id: assignment.contractLineId, service_id: serviceId }).first('config_id');
        await context.db('contract_line_service_fixed_config').where({ tenant: context.tenantId, config_id: config.config_id })
          .update({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
        await materializeRecurringServicePeriods(context, assignment.contractLineId);
        return { serviceId, assignment, configId: String(config.config_id) };
      };

      // Pairs: the reference line stays on the old rate and is invoiced as the
      // current amount; the proposed line publishes the new rate and is invoiced
      // as the proposed amount. Both share exactly the same line bounds.
      const scenarios = [
        { name: 'partial end', start: '2027-01-01', end: '2027-01-20' },
        { name: 'partial start', start: '2027-01-10', end: null },
        { name: 'full-period control', start: '2027-01-01', end: null },
      ] as const;
      const pairs = [] as Array<{ name: string; reference: Awaited<ReturnType<typeof makeLine>>; proposed: Awaited<ReturnType<typeof makeLine>> }>;
      for (const scenario of scenarios) {
        pairs.push({
          name: scenario.name,
          reference: await makeLine(`Proration ${scenario.name} reference`, scenario.start, scenario.end, 100),
          proposed: await makeLine(`Proration ${scenario.name} proposed`, scenario.start, scenario.end, 100),
        });
      }

      const preview = await previewCatalogPriceChanges(context.db, context.tenantId,
        pairs.map((pair) => ({ serviceId: pair.proposed.serviceId, currency: 'USD', newRateCents: 120 })), '2027-01-01');

      // Publish the proposed rate from the period start so the invoice bills the
      // same catalog amount the preview showed.
      for (const pair of pairs) {
        await context.db('service_prices').insert({
          price_id: uuidv4(), tenant: context.tenantId, service_id: pair.proposed.serviceId, currency_code: 'USD',
          rate: 120, effective_date: '2027-01-01', display_order: 0, price_book_id: null,
        });
      }
      await context.db('client_billing_settings').insert({
        tenant: context.tenantId,
        client_id: context.clientId,
        zero_dollar_invoice_handling: 'normal',
        suppress_zero_dollar_invoices: false,
        enable_credit_expiration: false,
      }).onConflict(['tenant', 'client_id']).merge({
        zero_dollar_invoice_handling: 'normal',
        suppress_zero_dollar_invoices: false,
      });
      const cycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId, billing_cycle: 'monthly', effective_date: '2027-01-01',
        period_start_date: '2027-01-01', period_end_date: '2027-02-01',
      }, 'billing_cycle_id');
      const invoice = await generateInvoiceForCycle(cycleId);
      if (!invoice || !('invoice_id' in invoice)) throw new Error(`expected an invoice: ${JSON.stringify(invoice)}`);

      const configIds = pairs.flatMap((pair) => [pair.reference.configId, pair.proposed.configId]);
      const details = await context.db('invoice_charge_details as d')
        .join('invoice_charges as c', function joinCharge() {
          this.on('c.item_id', '=', 'd.item_id').andOn('c.tenant', '=', 'd.tenant');
        })
        .where('d.tenant', context.tenantId)
        .whereIn('d.config_id', configIds)
        .select(
          'd.config_id',
          'd.service_period_start',
          'd.service_period_end',
          'd.rate',
          'd.quantity',
          'c.unit_price',
          'c.net_amount',
        );
      const detailFor = (configId: string) => details.find((detail: any) => String(detail.config_id) === configId);
      const dateOf = (value: unknown) => new Date(value as string).toISOString().slice(0, 10);

      for (const pair of pairs) {
        const row = preview.willChange.find((candidate) => candidate.contractLineId === pair.proposed.assignment.contractLineId);
        if (!row) throw new Error(`expected ${pair.name} to change: ${JSON.stringify(preview)}`);
        const currentDetail = detailFor(pair.reference.configId);
        const proposedDetail = detailFor(pair.proposed.configId);
        // The preview reports a half-open service window; invoice detail rows
        // persist the inclusive last billed day. The window and the billed
        // amounts must both match what the engine generated.
        expect(row.servicePeriodStart).toBe(dateOf(currentDetail.service_period_start));
        expect(row.servicePeriodEnd).toBe(addDays(dateOf(currentDetail.service_period_end), 1));
        expect(row.currentRateCents).toBe(Number(currentDetail.rate));
        expect(row.newRateCents).toBe(Number(proposedDetail.rate));
        expect(row.deltaCents).toBe(row.newRateCents! - row.currentRateCents!);
        expect(Number(currentDetail.net_amount)).toBe(row.currentRateCents);
        expect(Number(proposedDetail.net_amount)).toBe(row.newRateCents);
        expect(Number(currentDetail.unit_price)).toBe(row.currentRateCents);
        expect(Number(proposedDetail.unit_price)).toBe(row.newRateCents);
      }

      // A period after the line end contributes no impact.
      const february = await previewCatalogPriceChanges(context.db, context.tenantId, [
        { serviceId: pairs.find((pair) => pair.name === 'partial end')!.proposed.serviceId, currency: 'USD', newRateCents: 130 },
      ], '2027-02-01');
      expect(february.willChange.some((row) => row.contractLineId === pairs.find((pair) => pair.name === 'partial end')!.proposed.assignment.contractLineId)).toBe(false);
      expect(february.totalMonthlyDeltaByCurrency.USD ?? 0).toBe(0);
    });

    it('keeps a preserved primary book rate as the only order-zero currency when a secondary is added at its date', async () => {
      const { ServiceCatalogService } = await import('@/lib/api/services/ServiceCatalogService');
      const { loadCatalogAsOf } = await import('@alga-psa/billing/lib/catalog/priceBooks');
      const serviceId = await createTestService(context, { service_name: 'Scheduled order collision', billing_method: 'fixed', default_rate: 100 });
      const book = await makeBook('Scheduled order book', FUTURE_2);
      await stamp(serviceId, 300, FUTURE_2, book, 'USD');
      const service = new ServiceCatalogService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db, tenant: context.tenantId });

      const save = () => service.update(
        serviceId,
        {
          scheduled_prices: [
            { currency_code: 'USD', rate: 300, effective_date: FUTURE_2 },
            { currency_code: 'CAD', rate: 200, effective_date: FUTURE_2 },
          ],
        } as never,
        { tenant: context.tenantId, userId: context.userId } as never,
      );
      await save();
      await save();

      const rows = await context.db('service_prices').where({
        tenant: context.tenantId, service_id: serviceId, effective_date: FUTURE_2,
      }).orderBy('currency_code');
      const orderZero = rows.filter((row: any) => Number(row.display_order) === 0);
      expect(orderZero).toHaveLength(1);
      expect(orderZero[0]).toMatchObject({ currency_code: 'USD', price_book_id: book });
      expect(rows.find((row: any) => row.currency_code === 'CAD')).toMatchObject({ display_order: 1, price_book_id: null });
      const asOf = await loadCatalogAsOf(context.db, context.tenantId, FUTURE_2, book);
      expect(asOf.find((row) => row.serviceId === serviceId && row.currency === 'USD'))
        .toMatchObject({ rateMinor: 300, fromThisPriceBook: true });
    });
  });

  describe('T16: the rollout preview honors configured tenant currency and falls back to DEFAULT_BILLING_CURRENCY when unconfigured', () => {
    it('uses the tenant default currency when the service has no price and none is passed', async () => {
      await context.db('default_billing_settings')
        .insert({ tenant: context.tenantId, default_currency_code: 'CAD', zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false })
        .onConflict('tenant').merge({ default_currency_code: 'CAD' });
      const serviceId = await createTestService(context, { service_name: 'Priceless', billing_method: 'fixed', default_rate: 0 });
      await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId }).del();
      const preview = await previewServicePriceChange(serviceId, 5000);
      expect('currency' in preview && preview.currency).toBe('CAD');
    });

    it('falls back to DEFAULT_BILLING_CURRENCY (USD) instead of failing when no tenant default is configured', async () => {
      await context.db('default_billing_settings').where({ tenant: context.tenantId }).update({ default_currency_code: null }).catch(() => undefined);
      const serviceId = await createTestService(context, { service_name: 'Priceless 2', billing_method: 'fixed', default_rate: 0 });
      await context.db('service_prices').where({ tenant: context.tenantId, service_id: serviceId }).del();
      const preview = await previewServicePriceChange(serviceId, 5000);
      expect('currency' in preview && preview.currency).toBe('USD');
    });
  });
});
