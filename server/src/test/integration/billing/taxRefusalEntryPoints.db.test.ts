import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../../packages/billing/src/actions/_dbTestUtils';
import { InvoiceService } from '../../../lib/api/services/InvoiceService';
import { QuoteService } from '../../../lib/api/services/QuoteService';
import { createManualInvoice } from '../../../../../ee/server/src/lib/extensions/invoicingHostApi';
import { ensureClientDefaultBillingProfile } from '@alga-psa/shared/billingClients/billingProfiles';
import { createClientWithDefaults } from '@alga-psa/shared/models/clientCreation';
import {
  convertQuoteToDraftContractAndInvoice,
  convertQuoteToDraftInvoice,
} from '../../../../../packages/billing/src/services/quoteConversionService';
import {
  convertQuoteToDraftContractAndInvoice as workerConvertQuoteToDraftContractAndInvoice,
  convertQuoteToDraftInvoice as workerConvertQuoteToDraftInvoice,
} from '../../../../../shared/workflow/runtime/actions/businessOperations/crmWorkerDal';

const taxProviderFlag = vi.hoisted(() => ({ on: true }));
vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isFeatureFlagEnabled: async () => taxProviderFlag.on,
}));

// Invoice numbering is an authenticated action; the API caller's own checks are stubbed.
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return {
    ...createAuthModuleMock(),
    hasPermission: async () => true,
    withAuth: (action: (...args: any[]) => unknown) => async (...args: unknown[]) => {
      const { requireTenantId } = await import('@alga-psa/db');
      const tenant = await requireTenantId();
      return action({ user_id: 'api', tenant, user_type: 'internal' }, { tenant }, ...args);
    },
  };
});

// The API and extension entry points share the manual-invoice tax calculation:
// an untaxable line is refused with its reason, and nothing is saved.

let db: Knex;
let tenant: string;
let userId: string;
let serviceId: string;

async function seedClient(): Promise<string> {
  const clientId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `Tax ${clientId.slice(0, 8)}` });
  return clientId;
}

const savedInvoices = (clientId: string) => db('invoices').where({ tenant, client_id: clientId });

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  tenant = (await db('tenants').first('tenant')).tenant;
  userId = (await db('users').where({ tenant }).first('user_id')).user_id;

  const taxRateId = uuidv4();
  const serviceTypeId = uuidv4();
  serviceId = uuidv4();
  await db('tax_regions').insert({ tenant, region_code: 'T-NORATE', region_name: 'No rate' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: taxRateId, region_code: 'T-NORATE', tax_percentage: 10,
    start_date: '2020-01-01', is_active: false,
  });
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Tax refusal', order_number: 987654 });
  await db('service_catalog').insert({
    tenant, service_id: serviceId, service_name: 'Unrated', custom_service_type_id: serviceTypeId,
    billing_method: 'fixed', default_rate: 10000, tax_rate_id: taxRateId,
  });
}, 600_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

describe('tax refusal at the API and extension entry points (DB-backed)', () => {
  it('REST manual invoice answers 422 and writes nothing', async () => {
    const clientId = await seedClient();
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);

    const attempt = runWithTenant(tenant, () => service.generateManualInvoice(
      { clientId, items: [{ service_id: serviceId, quantity: 1, rate: 10000, description: 'Work' }] } as any,
      { tenant, userId, user: { user_id: userId } } as any,
    ));

    await expect(attempt).rejects.toMatchObject({
      statusCode: 422,
      details: { code: 'NO_TAX_RATE', region: 'T-NORATE' },
    });
    expect(await savedInvoices(clientId)).toEqual([]);
  });

  it('extension invoicing returns the reason and writes nothing', async () => {
    const clientId = await seedClient();

    const result = await runWithTenant(tenant, () => createManualInvoice(
      { tenantId: tenant, installId: uuidv4(), versionId: uuidv4(), registryId: uuidv4() },
      { clientId, items: [{ serviceId, quantity: 1, rate: 10000, description: 'Work' }] },
    ));

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('No active tax rate') });
    expect(await savedInvoices(clientId)).toEqual([]);
  });
});

// A line with no region depends on the default rate: the client's own, else the
// tenant's. When that rate cannot be used the save is refused and names it.
describe('REST create when the default tax rate cannot be used (DB-backed)', () => {
  const ENDED = '2024-06-01';

  /** Every rate and default of the shared tenant, out of the way. */
  beforeEach(async () => {
    await db('tax_rates').where({ tenant }).update({ is_active: false, end_date: null });
    await db('tenant_settings').where({ tenant }).update({ default_tax_rate_id: null, default_tax_provider: null });
    taxProviderFlag.on = true;
  });

  async function addRegion(isActive = true): Promise<string> {
    const regionCode = `T-${uuidv4().slice(0, 8)}`;
    await db('tax_regions').insert({ tenant, region_code: regionCode, region_name: 'New York', is_active: isActive });
    return regionCode;
  }

  async function addRate(overrides: Record<string, unknown> = {}) {
    const regionCode = (overrides.region_code as string | undefined) ?? await addRegion();
    const taxRateId = uuidv4();
    await db('tax_rates').insert({
      tenant, tax_rate_id: taxRateId, region_code: regionCode, tax_percentage: 8.875,
      description: 'New York Tax', start_date: '2020-01-01', is_active: true, ...overrides,
    });
    return { taxRateId, regionCode, label: `New York Tax 8.875% (${regionCode})` };
  }

  const setTenantDefault = (taxRateId: string) => db('tenant_settings')
    .insert({ tenant, default_tax_rate_id: taxRateId })
    .onConflict('tenant').merge({ default_tax_rate_id: taxRateId });

  async function addSettingsRow(clientId: string, reverseCharge = false) {
    const profileId = await db.transaction((trx) => ensureClientDefaultBillingProfile(trx, tenant, clientId));
    await db('client_tax_settings').insert({
      tenant, client_id: clientId, billing_profile_id: profileId, is_reverse_charge_applicable: reverseCharge,
    });
  }

  const setClientDefault = (clientId: string, taxRateId: string) => db('client_tax_rates')
    .insert({ tenant, client_id: clientId, tax_rate_id: taxRateId, is_default: true });

  /** POST /api/v1/invoices with one $100.00 taxable line and no region. */
  function createRest(clientId: string, item: Record<string, unknown> = {}) {
    const service = new InvoiceService();
    vi.spyOn(service as any, 'assertInvoicePermission').mockResolvedValue(undefined);
    return runWithTenant(tenant, () => service.create(
      { client_id: clientId, items: [{ description: 'Work', quantity: 1, unit_price: 10000, ...item }] } as any,
      { tenant, userId, user: { user_id: userId } } as any,
    ));
  }

  async function expectTax(clientId: string, tax: number) {
    await createRest(clientId);
    const invoices = await savedInvoices(clientId);
    expect(invoices.map((invoice: any) => Number(invoice.tax))).toEqual([tax]);
  }

  async function expectRefusal(clientId: string, details: Record<string, unknown>, message: string) {
    await expect(createRest(clientId)).rejects.toMatchObject({
      statusCode: 422, details, message: expect.stringContaining(message),
    });
    expect(await savedInvoices(clientId)).toEqual([]);
  }

  it.each([
    ['ended', { end_date: ENDED }, `ended on ${ENDED}`],
    ['inactive', { is_active: false }, 'is inactive'],
    ['not_started', { start_date: '2099-01-01' }, 'does not start until 2099-01-01'],
    ['currency', { currency_code: 'EUR' }, "does not apply to this invoice's currency"],
  ])('refuses a tenant default that is %s, for a client with a settings row and no default', async (problem, overrides, reason) => {
    const rate = await addRate(overrides);
    await setTenantDefault(rate.taxRateId);
    const clientId = await seedClient();
    await addSettingsRow(clientId);

    await expectRefusal(clientId, { code: 'INVALID_DEFAULT_TAX_RATE', rate: rate.label, rateProblem: problem },
      `The default tax rate ${rate.label} ${reason}`);
  });

  it('refuses a tenant default in a switched-off region, and names it without a settings row too', async () => {
    const rate = await addRate({ region_code: await addRegion(false) });
    await setTenantDefault(rate.taxRateId);
    const clientId = await seedClient();

    await expectRefusal(clientId, { code: 'INVALID_DEFAULT_TAX_RATE', rate: rate.label, rateProblem: 'region_inactive' },
      'is in an inactive tax region');
  });

  it('taxes at the newer rate of the region when the tenant default has ended', async () => {
    const old = await addRate({ end_date: ENDED });
    await addRate({ region_code: old.regionCode, tax_percentage: 10, start_date: ENDED });
    await setTenantDefault(old.taxRateId);
    const clientId = await seedClient();
    await addSettingsRow(clientId);

    await expectTax(clientId, 1000);
  });

  it('refuses a tenant default the client holds for one location only, and says what to assign', async () => {
    const rate = await addRate();
    await setTenantDefault(rate.taxRateId);
    const clientId = await seedClient();
    await addSettingsRow(clientId);
    const locationId = uuidv4();
    await db('client_locations').insert({
      tenant, location_id: locationId, client_id: clientId, location_name: 'Branch',
      address_line1: '1 Branch Street', city: 'New York', country_code: 'US', country_name: 'United States',
    });
    await db('client_tax_rates').insert({
      tenant, client_id: clientId, tax_rate_id: rate.taxRateId, location_id: locationId, is_default: false,
    });

    // The region has an active rate; taxing at it would hide the conflict.
    await expectRefusal(clientId, { code: 'INVALID_DEFAULT_TAX_RATE', rate: rate.label, rateProblem: 'location_only' },
      `The default tax rate ${rate.label} is assigned to this client for one location only, so tax cannot be `
      + "calculated for this client. Under the client's \"Billing\" tab, in \"Tax rates\", assign a default tax rate, then try again.");
  });

  it('refuses when no default is set and the rate in use has ended', async () => {
    const rate = await addRate({ end_date: ENDED });
    const clientId = await seedClient();

    await expectRefusal(clientId, { code: 'INVALID_DEFAULT_TAX_RATE', rate: rate.label },
      `${rate.label} ended on ${ENDED}`);
  });

  it("refuses a client default that has ended and names the rate", async () => {
    const rate = await addRate({ end_date: ENDED });
    const clientId = await seedClient();
    await addSettingsRow(clientId);
    await setClientDefault(clientId, rate.taxRateId);

    await expectRefusal(clientId, { code: 'NO_TAX_RATE', region: rate.regionCode, rate: rate.label },
      `This client's default rate, ${rate.label}, ended on ${ENDED}.`);
  });

  it('saves with tax when the region of an ended client default has a newer rate', async () => {
    const old = await addRate({ end_date: ENDED });
    await addRate({ region_code: old.regionCode, tax_percentage: 10, start_date: ENDED });
    const clientId = await seedClient();
    await addSettingsRow(clientId);
    await setClientDefault(clientId, old.taxRateId);

    await expectTax(clientId, 1000);
  });

  it('taxes a client with a settings row but no default at the valid tenant default', async () => {
    const rate = await addRate({ tax_percentage: 10 });
    await setTenantDefault(rate.taxRateId);
    const clientId = await seedClient();
    await addSettingsRow(clientId);

    await expectTax(clientId, 1000);
  });

  it.each([
    ['there are no usable or ended rates at all', async () => seedClient()],
    ['every rate is switched off, even past its end date', async () => {
      await addRate({ is_active: false, end_date: ENDED });
      return seedClient();
    }],
    ['the only rate has not started', async () => {
      await addRate({ start_date: '2099-01-01' });
      return seedClient();
    }],
    ['the client is exempt', async () => {
      const rate = await addRate({ end_date: ENDED });
      await setTenantDefault(rate.taxRateId);
      const clientId = await seedClient();
      await db('clients').where({ tenant, client_id: clientId }).update({ is_tax_exempt: true });
      return clientId;
    }],
    ['the client is reverse charge', async () => {
      const rate = await addRate({ end_date: ENDED });
      await setTenantDefault(rate.taxRateId);
      const clientId = await seedClient();
      await addSettingsRow(clientId, true);
      return clientId;
    }],
  ])('saves $0 when %s', async (_name, arrange) => {
    await expectTax(await arrange(), 0);
  });

  it('REST quote conversion answers 422, names the rate and leaves the quote accepted', async () => {
    const rate = await addRate({ end_date: ENDED });
    await setTenantDefault(rate.taxRateId);
    const clientId = await seedClient();
    await addSettingsRow(clientId);
    const quoteId = uuidv4();
    await db('quotes').insert({
      tenant, quote_id: quoteId, quote_number: `Q-${quoteId.slice(0, 8)}`, client_id: clientId, title: 'Work',
      quote_date: '2024-07-01', status: 'accepted', accepted_at: '2024-07-02', version: 1, currency_code: 'USD',
      subtotal: 10000, tax: 0, total_amount: 10000, created_by: userId,
    });
    await db('quote_items').insert({
      tenant, quote_item_id: uuidv4(), quote_id: quoteId, description: 'Work', quantity: 1, unit_price: 10000,
      total_price: 10000, net_amount: 10000, tax_amount: 0, is_taxable: true, display_order: 1,
    });
    const service = new QuoteService();
    vi.spyOn(service as any, 'authorizeLockedQuote').mockResolvedValue(undefined);

    await expect(runWithTenant(tenant, () => service.convert(
      quoteId, { conversion_type: 'invoice' }, { tenant, userId, user: { user_id: userId } } as any,
    ))).rejects.toMatchObject({
      statusCode: 422,
      details: { code: 'INVALID_DEFAULT_TAX_RATE', rate: rate.label },
      message: expect.stringContaining(`The default tax rate ${rate.label} ended on ${ENDED}`),
    });

    expect(await savedInvoices(clientId)).toEqual([]);
    expect(await db('quotes').where({ tenant, quote_id: quoteId }).first())
      .toMatchObject({ status: 'accepted', converted_invoice_id: null });
  });

  describe('quote conversion for a line with no region while the tenant default has ended', () => {
    /** An accepted quote with one taxable one-time line, plus a recurring line for a contract. */
    async function acceptedQuote(withRecurring: boolean) {
      const rate = await addRate({ end_date: ENDED });
      await setTenantDefault(rate.taxRateId);
      const clientId = await seedClient();
      await addSettingsRow(clientId);
      const quoteId = uuidv4();
      await db('quotes').insert({
        tenant, quote_id: quoteId, quote_number: `Q-${quoteId.slice(0, 8)}`, client_id: clientId, title: 'Work',
        quote_date: '2024-07-01', status: 'accepted', accepted_at: '2024-07-02', version: 1, currency_code: 'USD',
        subtotal: 10000, tax: 0, total_amount: 10000, created_by: userId,
      });
      const item = {
        tenant, quote_id: quoteId, quantity: 1, unit_price: 10000, total_price: 10000, net_amount: 10000, tax_amount: 0,
      };
      await db('quote_items').insert({
        ...item, quote_item_id: uuidv4(), description: 'Work', is_taxable: true, display_order: 1,
      });
      if (withRecurring) {
        await db('quote_items').insert({
          ...item, quote_item_id: uuidv4(), description: 'Monitoring', service_id: serviceId, is_taxable: false,
          is_recurring: true, billing_frequency: 'monthly', billing_method: 'fixed', display_order: 2,
        });
      }
      return { clientId, quoteId, rate };
    }

    const useExternalTax = (clientId: string) => db('client_tax_settings')
      .where({ tenant, client_id: clientId }).update({ tax_source_override: 'external' });
    const useTaxProvider = () => db('tenant_settings').where({ tenant }).update({ default_tax_provider: 'fake' });

    const CONVERSIONS = [
      ['billing, to an invoice', false, convertQuoteToDraftInvoice],
      ['the workflow worker, to an invoice', false, workerConvertQuoteToDraftInvoice],
      ['billing, to a contract and an invoice', true, convertQuoteToDraftContractAndInvoice],
      ['the workflow worker, to a contract and an invoice', true, workerConvertQuoteToDraftContractAndInvoice],
    ] as const;
    const convertWith = (convert: (typeof CONVERSIONS)[number][2], quoteId: string) => runWithTenant(
      tenant, () => db.transaction((trx) => convert(trx, tenant, quoteId, userId)),
    );

    describe.each([
      ['an external-tax client', useExternalTax, { tax_source: 'pending_external', tax_provider: null }],
      ['a tax-provider client', useTaxProvider, { tax_source: 'internal', tax_provider: 'fake' }],
    ] as const)('for %s', (_client, arrange, invoice) => {
      it.each(CONVERSIONS)('converts through %s with no Alga tax', async (_path, withRecurring, convert) => {
        const { clientId, quoteId } = await acceptedQuote(withRecurring);
        await arrange(clientId);

        await convertWith(convert, quoteId);

        const invoices = await savedInvoices(clientId);
        expect(invoices).toMatchObject([invoice]);
        expect(Number(invoices[0].tax)).toBe(0);
        const charges = await db('invoice_charges').where({ tenant, invoice_id: invoices[0].invoice_id });
        expect(charges.map((charge: any) => [Number(charge.net_amount), Number(charge.tax_amount)])).toEqual([[10000, 0]]);
      });
    });

    describe.each([
      ['a client on Alga tax', true, async () => undefined],
      ['a client whose tax provider is behind a switched-off flag', false, useTaxProvider],
    ] as const)('for %s', (_client, flagOn, arrange) => {
      it.each(CONVERSIONS)('still refuses through %s and creates nothing', async (_path, withRecurring, convert) => {
        const { clientId, quoteId, rate } = await acceptedQuote(withRecurring);
        await arrange();
        taxProviderFlag.on = flagOn;

        await expect(convertWith(convert, quoteId)).rejects.toMatchObject({
          code: 'INVALID_DEFAULT_TAX_RATE',
          message: expect.stringContaining(`The default tax rate ${rate.label} ended on ${ENDED}`),
        });

        expect(await savedInvoices(clientId)).toEqual([]);
        expect(await db('contracts').where({ tenant, owner_client_id: clientId })).toEqual([]);
      });
    });
  });

  describe('the tax source of invoices created through the API and extension host', () => {
    // A catalog line cannot be region-less, so the manual-style paths reach the
    // default through a service rated at it: its region has no other rate.
    async function addService(taxRateId: string): Promise<string> {
      const id = uuidv4();
      const { custom_service_type_id } = await db('service_catalog').where({ tenant, service_id: serviceId }).first();
      await db('service_catalog').insert({
        tenant, service_id: id, service_name: `Rated ${id.slice(0, 8)}`, custom_service_type_id,
        billing_method: 'fixed', default_rate: 10000, tax_rate_id: taxRateId,
      });
      return id;
    }

    function createRestManual(clientId: string, ratedServiceId: string) {
      const service = new InvoiceService();
      vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);
      return runWithTenant(tenant, () => service.generateManualInvoice(
        { clientId, items: [{ service_id: ratedServiceId, quantity: 1, rate: 10000, description: 'Work' }] } as any,
        { tenant, userId, user: { user_id: userId } } as any,
      ));
    }

    const createByExtension = (clientId: string, ratedServiceId: string) => runWithTenant(tenant, () => createManualInvoice(
      { tenantId: tenant, installId: uuidv4(), versionId: uuidv4(), registryId: uuidv4() },
      { clientId, items: [{ serviceId: ratedServiceId, quantity: 1, rate: 10000, description: 'Work' }] },
    ));

    type Rate = Awaited<ReturnType<typeof addRate>>;
    const PATHS = [
      {
        path: 'POST /api/v1/invoices',
        create: (clientId: string, _rate: Rate) => createRest(clientId),
        createInRegion: (clientId: string, rate: Rate) => createRest(clientId, { tax_region: rate.regionCode }),
        expectRefused: (attempt: Promise<unknown>, rate: Rate) => expect(attempt).rejects.toMatchObject({
          statusCode: 422, details: { code: 'INVALID_DEFAULT_TAX_RATE', rate: rate.label },
        }),
        namesDefaultOnClient: false,
      },
      {
        path: 'POST /api/v1/invoices/manual',
        create: async (clientId: string, rate: Rate) => createRestManual(clientId, await addService(rate.taxRateId)),
        createInRegion: async (clientId: string, rate: Rate) => createRestManual(clientId, await addService(rate.taxRateId)),
        expectRefused: (attempt: Promise<unknown>, rate: Rate) => expect(attempt).rejects.toMatchObject({
          statusCode: 422, details: { code: 'NO_TAX_RATE', rate: rate.label },
        }),
        namesDefaultOnClient: true,
      },
      {
        path: 'the extension host API',
        create: async (clientId: string, rate: Rate) => createByExtension(clientId, await addService(rate.taxRateId)),
        createInRegion: async (clientId: string, rate: Rate) => createByExtension(clientId, await addService(rate.taxRateId)),
        expectRefused: async (attempt: Promise<unknown>, rate: Rate) => expect(await attempt).toMatchObject({
          success: false, error: expect.stringContaining(rate.label),
        }),
        namesDefaultOnClient: true,
      },
    ];

    async function clientWithDefault(rate: Rate, onClient: boolean): Promise<string> {
      await setTenantDefault(rate.taxRateId);
      const clientId = await seedClient();
      await addSettingsRow(clientId);
      if (onClient) await setClientDefault(clientId, rate.taxRateId);
      return clientId;
    }

    const useExternalTax = (clientId: string) => db('client_tax_settings')
      .where({ tenant, client_id: clientId }).update({ tax_source_override: 'external' });
    const useTaxProvider = () => db('tenant_settings').where({ tenant }).update({ default_tax_provider: 'fake' });

    async function expectSavedWithoutAlgaTax(clientId: string, stamp: Record<string, unknown>) {
      const invoices = await savedInvoices(clientId);
      expect(invoices).toMatchObject([stamp]);
      expect(Number(invoices[0].tax)).toBe(0);
      const charges = await db('invoice_charges').where({ tenant, invoice_id: invoices[0].invoice_id });
      expect(charges.map((charge: any) => [Number(charge.net_amount), Number(charge.tax_amount)])).toEqual([[10000, 0]]);
    }

    describe.each(PATHS)('through $path', ({ create, createInRegion, expectRefused, namesDefaultOnClient }) => {
      it.each([
        ['an external-tax client', [useExternalTax], { tax_source: 'pending_external', tax_provider: null }],
        ['a tax-provider client', [useTaxProvider], { tax_source: 'internal', tax_provider: 'fake' }],
        ['external tax over a tax provider', [useExternalTax, useTaxProvider],
          { tax_source: 'pending_external', tax_provider: null }],
      ])('saves %s with no Alga tax although the default rate has ended', async (_client, arrange, stamp) => {
        const rate = await addRate({ end_date: ENDED });
        const clientId = await clientWithDefault(rate, namesDefaultOnClient);
        for (const step of arrange) await step(clientId);

        await create(clientId, rate);

        await expectSavedWithoutAlgaTax(clientId, stamp);
      });

      it('charges an external-tax client no Alga tax for a line with a valid region and rate', async () => {
        const rate = await addRate();
        const clientId = await clientWithDefault(rate, namesDefaultOnClient);
        await useExternalTax(clientId);

        await createInRegion(clientId, rate);

        await expectSavedWithoutAlgaTax(clientId, { tax_source: 'pending_external', tax_provider: null });
      });

      it('refuses a client on Alga tax, names the rate and saves nothing', async () => {
        const rate = await addRate({ end_date: ENDED });
        const clientId = await clientWithDefault(rate, namesDefaultOnClient);

        await expectRefused(Promise.resolve(create(clientId, rate)), rate);

        expect(await savedInvoices(clientId)).toEqual([]);
      });
    });

    it('will not finalize an API invoice that is waiting for external tax', async () => {
      const rate = await addRate();
      const clientId = await clientWithDefault(rate, false);
      await useExternalTax(clientId);
      await createRest(clientId);
      const [{ invoice_id }] = await savedInvoices(clientId);
      const service = new InvoiceService();
      vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);

      await expect(runWithTenant(tenant, () => service.finalizeInvoice(
        { invoice_id }, { tenant, userId, user: { user_id: userId } } as any,
      ))).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('pending external tax') });

      expect(await savedInvoices(clientId)).toMatchObject([{ status: 'draft', finalized_at: null }]);
    });
  });

  it('still creates a client while every rate has expired', async () => {
    await addRate({ end_date: ENDED });

    const client = await db.transaction((trx) => createClientWithDefaults(
      trx, tenant, { client_name: `Created ${uuidv4().slice(0, 8)}` } as any, { initializeTax: true } as any,
    ));

    expect(await db('client_tax_settings').where({ tenant, client_id: client.client_id })).toHaveLength(1);
    expect(await db('client_tax_rates').where({ tenant, client_id: client.client_id })).toEqual([]);
  });
});
