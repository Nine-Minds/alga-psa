import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingEngine } from '@alga-psa/billing/services';
import { TaxService } from '@alga-psa/billing/services/taxService';
import * as tenantCurrencyModule from '@alga-psa/billing/lib/catalog/tenantDefaultCurrency';

// Step 5 of the charge-attribution chain reads the client's default billing
// profile from the database. These suites mock knex, so the read is stubbed —
// attribution is covered by the resolver unit tests and the profile integration
// suites, which run against a real schema.
vi.mock('@alga-psa/shared/billingClients/billingProfiles', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfilesModuleStub(importOriginal as any));
vi.mock('@alga-psa/shared/billingClients/billingProfileSettings', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfileSettingsModuleStub(importOriginal as any));


function buildSelectBuilder(rows: Array<Record<string, any>>) {
  const builder: any = {};
  let resolvedRows = rows;

  const passthrough = () => builder;
  builder.join = vi.fn(passthrough);
  builder.leftJoin = vi.fn(passthrough);
  builder.joinRaw = vi.fn(passthrough);
  builder.where = vi.fn((condition: any) => {
    if (typeof condition === 'function') {
      condition.call(builder, builder);
    }
    return builder;
  });
  builder.andWhere = vi.fn(passthrough);
  builder.orWhere = vi.fn(passthrough);
  builder.whereNull = vi.fn(passthrough);
  builder.orWhereNull = vi.fn(passthrough);
  builder.whereRaw = vi.fn(passthrough);
  builder.whereNotNull = vi.fn(passthrough);
  builder.whereNotExists = vi.fn(passthrough);
  builder.whereIn = vi.fn(passthrough);
  builder.orderBy = vi.fn(passthrough);
  builder.select = vi.fn(() => {
    resolvedRows = rows;
    return builder;
  });
  builder.then = vi.fn((onFulfilled?: any, onRejected?: any) => Promise.resolve(resolvedRows).then(onFulfilled, onRejected));
  builder.first = vi.fn(async () => rows[0] ?? null);
  builder.update = vi.fn(async () => 1);

  return builder;
}

const eligibleLine = (clientContractLineId: string) => ({
  client_contract_line_id: clientContractLineId,
  billing_profile_id: null,
  contract_billing_profile_id: null,
});

describe('BillingEngine unresolved reconciliation', () => {
  let billingEngine: BillingEngine;

  beforeEach(() => {
    vi.restoreAllMocks();
    billingEngine = new BillingEngine();
    (billingEngine as any).tenant = 'tenant-1';
    vi.spyOn(billingEngine as any, 'getClientDefaultTaxRegionCode').mockResolvedValue(null);
    vi.spyOn(billingEngine as any, 'getTaxInfoFromService').mockResolvedValue({
      taxRegion: null,
      isTaxable: false,
    });
  });

  it('T005: deterministic time-entry attribution is proposed in memory and excluded from unresolved output', async () => {
    const clientsBuilder = buildSelectBuilder([{ client_id: 'client-1', tenant: 'tenant-1', is_tax_exempt: false, default_currency_code: 'USD' }]);
    const timeSelectBuilder = buildSelectBuilder([
      {
        entry_id: 'te-deterministic',
        service_id: 'svc-1',
        user_id: 'user-1',
        start_time: new Date('2026-03-01T09:00:00.000Z'),
        end_time: new Date('2026-03-01T10:00:00.000Z'),
        default_rate: 100,
        custom_rate: null,
        tax_rate_id: null,
        service_name: 'Service 1',
      },
    ]);
    const usageSelectBuilder = buildSelectBuilder([]);

    (billingEngine as any).knex = vi.fn((table: string) => {
      if (table === 'clients') return clientsBuilder;
      if (table === 'time_entries') return timeSelectBuilder;
      if (table === 'usage_tracking') return usageSelectBuilder;
      if (table === 'hour_block_time_allocations as marked_draw') return buildSelectBuilder([]);
      throw new Error(`Unexpected table ${table}`);
    });
    (billingEngine as any).knex.fn = { now: vi.fn(() => 'NOW') };
    // The unresolved-charges select carries raw COALESCEs (the work-item
    // billing profile from tickets/projects, and hour_block_time_allocations
    // minutes), so the stub needs raw() as well as fn.
    (billingEngine as any).knex.raw = vi.fn((sql: string) => ({ sql }));

    // Candidates rather than bare ids: the reconcile path narrows a
    // multi-candidate field by the work item's billing profile (F135), so the
    // assignments travel with each line.
    vi.spyOn(billingEngine as any, 'getEligibleContractLinesForServiceAtDate')
      .mockResolvedValue([eligibleLine('line-1')]);

    const unresolved = await (billingEngine as any).calculateUnresolvedNonContractCharges(
      'client-1',
      { startDate: '2026-03-01', endDate: '2026-04-01' },
    );

    expect(unresolved).toEqual([]);
    expect(timeSelectBuilder.update).not.toHaveBeenCalled();
  });

  it('T006: deterministic usage attribution is proposed in memory and excluded from unresolved output', async () => {
    const clientsBuilder = buildSelectBuilder([{ client_id: 'client-1', tenant: 'tenant-1', is_tax_exempt: false, default_currency_code: 'USD' }]);
    const timeSelectBuilder = buildSelectBuilder([]);
    const usageSelectBuilder = buildSelectBuilder([
      {
        usage_id: 'usage-deterministic',
        service_id: 'svc-1',
        quantity: 3,
        usage_date: '2026-03-05',
        default_rate: 100,
        custom_rate: null,
        tax_rate_id: null,
        service_name: 'Service 1',
      },
    ]);
    (billingEngine as any).knex = vi.fn((table: string) => {
      if (table === 'clients') return clientsBuilder;
      if (table === 'time_entries') return timeSelectBuilder;
      if (table === 'usage_tracking') return usageSelectBuilder;
      if (table === 'hour_block_time_allocations as marked_draw') return buildSelectBuilder([]);
      throw new Error(`Unexpected table ${table}`);
    });
    (billingEngine as any).knex.fn = { now: vi.fn(() => 'NOW') };
    // The unresolved-charges select carries raw COALESCEs (the work-item
    // billing profile from tickets/projects, and hour_block_time_allocations
    // minutes), so the stub needs raw() as well as fn.
    (billingEngine as any).knex.raw = vi.fn((sql: string) => ({ sql }));

    vi.spyOn(billingEngine as any, 'getEligibleContractLinesForServiceAtDate')
      .mockResolvedValue([eligibleLine('line-2')]);

    const unresolved = await (billingEngine as any).calculateUnresolvedNonContractCharges(
      'client-1',
      { startDate: '2026-03-01', endDate: '2026-04-01' },
    );

    expect(unresolved).toEqual([]);
    expect(usageSelectBuilder.update).not.toHaveBeenCalled();
  });

  it('T007: ambiguous/no-match rows remain unresolved while deterministic rows are reconciled', async () => {
    const clientsBuilder = buildSelectBuilder([{ client_id: 'client-1', tenant: 'tenant-1', is_tax_exempt: false, default_currency_code: 'USD' }]);
    const timeSelectBuilder = buildSelectBuilder([
      {
        entry_id: 'te-ambiguous',
        service_id: 'svc-ambiguous',
        user_id: 'user-1',
        start_time: new Date('2026-03-03T09:00:00.000Z'),
        end_time: new Date('2026-03-03T10:00:00.000Z'),
        default_rate: 100,
        custom_rate: null,
        tax_rate_id: null,
        service_name: 'Service Ambiguous',
      },
      {
        entry_id: 'te-deterministic',
        service_id: 'svc-single',
        user_id: 'user-1',
        start_time: new Date('2026-03-04T09:00:00.000Z'),
        end_time: new Date('2026-03-04T10:00:00.000Z'),
        default_rate: 100,
        custom_rate: null,
        tax_rate_id: null,
        service_name: 'Service Single',
      },
    ]);
    const usageSelectBuilder = buildSelectBuilder([
      {
        usage_id: 'usage-no-match',
        service_id: 'svc-none',
        quantity: 2,
        usage_date: '2026-03-07',
        default_rate: 100,
        custom_rate: null,
        tax_rate_id: null,
        service_name: 'Service None',
      },
      {
        usage_id: 'usage-deterministic',
        service_id: 'svc-single-usage',
        quantity: 4,
        usage_date: '2026-03-08',
        default_rate: 100,
        custom_rate: null,
        tax_rate_id: null,
        service_name: 'Service Single Usage',
      },
    ]);
    (billingEngine as any).knex = vi.fn((table: string) => {
      if (table === 'clients') return clientsBuilder;
      if (table === 'time_entries') return timeSelectBuilder;
      if (table === 'usage_tracking') return usageSelectBuilder;
      if (table === 'hour_block_time_allocations as marked_draw') return buildSelectBuilder([]);
      throw new Error(`Unexpected table ${table}`);
    });
    (billingEngine as any).knex.fn = { now: vi.fn(() => 'NOW') };
    // The unresolved-charges select carries raw COALESCEs (the work-item
    // billing profile from tickets/projects, and hour_block_time_allocations
    // minutes), so the stub needs raw() as well as fn.
    (billingEngine as any).knex.raw = vi.fn((sql: string) => ({ sql }));

    const eligibleSpy = vi.spyOn(billingEngine as any, 'getEligibleContractLinesForServiceAtDate');
    eligibleSpy.mockImplementation(async ({ serviceId }: { serviceId: string }) => {
      // No candidate carries a profile, so narrowing cannot break the tie and
      // the ambiguous case stays ambiguous — which is the point of the test.
      if (serviceId === 'svc-ambiguous') return [eligibleLine('line-a'), eligibleLine('line-b')];
      if (serviceId === 'svc-single') return [eligibleLine('line-single')];
      if (serviceId === 'svc-none') return [];
      if (serviceId === 'svc-single-usage') return [eligibleLine('line-single-usage')];
      return [];
    });

    const unresolved = await (billingEngine as any).calculateUnresolvedNonContractCharges(
      'client-1',
      { startDate: '2026-03-01', endDate: '2026-04-01' },
    );

    expect(unresolved).toHaveLength(2);
    expect(unresolved.map((charge: any) => charge.entryId ?? charge.usageId).sort()).toEqual([
      'te-ambiguous',
      'usage-no-match',
    ]);
    expect(timeSelectBuilder.update).not.toHaveBeenCalled();
    expect(usageSelectBuilder.update).not.toHaveBeenCalled();
  });

  it.each([
    ['tenant default differs from invoice currency', 'USD', 'CAD'],
    ['tenant has no default currency', null, 'CAD'],
  ])('calculates unresolved time and usage tax in the %s case', async (_label, _tenantCurrency, invoiceCurrency) => {
    const clientsBuilder = buildSelectBuilder([{ client_id: 'client-1', tenant: 'tenant-1', is_tax_exempt: false, default_currency_code: 'CAD' }]);
    const timeSelectBuilder = buildSelectBuilder([{
      entry_id: 'te-tax-currency', service_id: 'svc-time', user_id: 'user-1',
      start_time: new Date('2026-03-01T09:00:00.000Z'), end_time: new Date('2026-03-01T10:00:00.000Z'),
      billable_duration: 60, hourly_rate: 17500, default_rate: 17500, custom_rate: null,
      tax_rate_id: 'tax-time', service_name: 'Taxable time',
    }]);
    const usageSelectBuilder = buildSelectBuilder([{
      usage_id: 'usage-tax-currency', service_id: 'svc-usage', quantity: 2,
      usage_date: '2026-03-05', default_rate: 500, custom_rate: null,
      tax_rate_id: 'tax-usage', service_name: 'Taxable usage',
    }]);
    (billingEngine as any).knex = vi.fn((table: string) => {
      if (table === 'clients') return clientsBuilder;
      if (table === 'time_entries') return timeSelectBuilder;
      if (table === 'usage_tracking') return usageSelectBuilder;
      if (table === 'hour_block_time_allocations as marked_draw') return buildSelectBuilder([]);
      throw new Error(`Unexpected table ${table}`);
    });
    (billingEngine as any).knex.fn = { now: vi.fn(() => 'NOW') };
    (billingEngine as any).knex.raw = vi.fn((sql: string) => ({ sql }));
    vi.spyOn(billingEngine as any, 'getEligibleContractLinesForServiceAtDate').mockResolvedValue([]);
    vi.spyOn(billingEngine as any, 'getTaxInfoFromService').mockResolvedValue({ taxRegion: 'US-CA', isTaxable: true });
    const tenantCurrencySpy = vi.spyOn(tenantCurrencyModule, 'getEffectiveTenantDefaultCurrency').mockResolvedValue(_tenantCurrency);
    const configuredCurrencySpy = vi.spyOn(tenantCurrencyModule, 'getTenantDefaultCurrency').mockResolvedValue(_tenantCurrency);
    const taxSpy = vi.spyOn(TaxService.prototype, 'calculateTax').mockResolvedValue({ taxRate: 10, taxAmount: 123 } as any);

    const charges = await (billingEngine as any).calculateUnresolvedNonContractCharges(
      'client-1', { startDate: '2026-03-01', endDate: '2026-04-01' },
      { timeEntryIds: ['te-tax-currency'], usageRecordIds: ['usage-tax-currency'], invoiceCurrency },
    );

    expect(charges.map((charge: any) => [charge.type, charge.tax_rate, charge.tax_amount])).toEqual([
      ['time', 10, 123], ['usage', 10, 123],
    ]);
    expect(taxSpy).toHaveBeenCalledTimes(2);
    expect(taxSpy.mock.calls.map((call) => call[5])).toEqual(['CAD', 'CAD']);
    expect(tenantCurrencySpy).not.toHaveBeenCalled();
    expect(configuredCurrencySpy).not.toHaveBeenCalled();
  });

  it('skips tenant currency lookup when contract lines have currencies and memoizes when fallback is needed', async () => {
    const clientsBuilder = buildSelectBuilder([{ client_id: 'client-1', default_currency_code: null }]);
    const lineRows = [{
      client_contract_line_id: 'ccl-1',
      client_id: 'client-1',
      contract_line_id: 'cl-1',
      start_date: '2026-03-01',
      end_date: '2026-04-01',
      line_start_date: null,
      line_end_date: null,
      currency_code: 'CAD',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
    }];
    const contractsBuilder = buildSelectBuilder(lineRows);
    const tenantCurrencySpy = vi.spyOn(tenantCurrencyModule, 'getEffectiveTenantDefaultCurrency').mockResolvedValue('CAD');

    (billingEngine as any).knex = vi.fn((table: string) => {
      if (table === 'clients') return clientsBuilder;
      if (table.startsWith('client_contracts')) return contractsBuilder;
      throw new Error(`Unexpected table ${table}`);
    });
    (billingEngine as any).knex.raw = vi.fn((sql: string) => ({ sql }));

    const linesWithCurrency = await (billingEngine as any).getClientContractLinesForBillingPeriod(
      'client-1',
      { startDate: '2026-03-01', endDate: '2026-04-01' },
    );
    expect(linesWithCurrency[0].currency_code).toBe('CAD');
    expect(tenantCurrencySpy).not.toHaveBeenCalled();

    lineRows[0].currency_code = null as any;
    const firstFallback = await (billingEngine as any).getClientContractLinesForBillingPeriod(
      'client-1',
      { startDate: '2026-03-01', endDate: '2026-04-01' },
    );
    lineRows[0].currency_code = null as any;
    const secondFallback = await (billingEngine as any).getClientContractLinesForBillingPeriod(
      'client-1',
      { startDate: '2026-03-01', endDate: '2026-04-01' },
    );
    expect(firstFallback[0].currency_code).toBe('CAD');
    expect(secondFallback[0].currency_code).toBe('CAD');
    expect(tenantCurrencySpy).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent default tax settings provisioning per profile in loadChargeComputeTaxContext', async () => {
    let created = false;
    const taxRatesBuilder = buildSelectBuilder([{
      tax_rate_id: 'tr-1',
      region_code: 'US-NY',
      tax_percentage: 8.875,
      is_active: true,
      start_date: '2024-01-01',
      end_date: null,
      currency_code: null,
      cap_amount: null,
    }]);
    const profilesBuilder = buildSelectBuilder([{ billing_profile_id: 'bp-1', is_tax_exempt: false }]);
    const settingsBuilder = () => buildSelectBuilder(
      created ? [{ billing_profile_id: 'bp-1', is_reverse_charge_applicable: false }] : [],
    );

    (billingEngine as any).knex = vi.fn((table: string) => {
      if (table === 'tax_rates') return taxRatesBuilder;
      if (table === 'client_billing_profiles') return profilesBuilder;
      if (table === 'client_tax_settings') return settingsBuilder();
      throw new Error(`Unexpected table ${table}`);
    });
    vi.spyOn(billingEngine as any, 'getClientDefaultBillingProfileId').mockResolvedValue('bp-1');
    vi.spyOn(billingEngine as any, 'loadLocationTaxRegionCodes').mockResolvedValue(new Map());
    vi.spyOn(billingEngine as any, 'getClientDefaultTaxRegionCode').mockResolvedValue('US-NY');

    let resolveCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { resolveCreate = resolve; });
    const createSpy = vi.spyOn(TaxService.prototype, 'createDefaultTaxSettings').mockImplementation(async () => {
      await createGate;
      created = true;
      return { client_id: 'client-1', billing_profile_id: 'bp-1', is_reverse_charge_applicable: false } as any;
    });

    const input = {
      client: { client_id: 'client-1', is_tax_exempt: false },
      locationId: null,
      services: [{ tax_rate_id: 'tr-1' }],
      billingProfileIds: ['bp-1'],
    };
    const pendingBoth = Promise.all([
      (billingEngine as any).loadChargeComputeTaxContext(input),
      (billingEngine as any).loadChargeComputeTaxContext(input),
    ]);
    await vi.waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    resolveCreate();
    const [ctxA, ctxB] = await pendingBoth;

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(ctxA.calculateTax('client-1', 10000, '2026-03-15', 'US-NY', true, 'USD', 'bp-1')).toEqual({
      taxRate: 8.875,
      taxAmount: 888,
    });
    expect(ctxB.calculateTax('client-1', 10000, '2026-03-15', 'US-NY', true, 'USD', 'bp-1')).toEqual({
      taxRate: 8.875,
      taxAmount: 888,
    });
  });
});
