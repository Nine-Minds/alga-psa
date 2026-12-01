/**
 * Canonical recurring-value valuation (plan: contract-quantity-and-usage-semantics,
 * R7 / F018–F020, scenario T011).
 *
 * DB-backed proof that the shared valuation used by contract reports and the
 * report summary:
 *  - values explicitly unit-priced Fixed lines as Σ quantity × unit rate
 *    (the 10/9/1 seat example totals 189000 minor units);
 *  - honors the latest unit-pricing revision effective at/before the as-of
 *    date, ignores future-dated (scheduled) revisions, and supersedes earlier
 *    revisions;
 *  - keeps bundle Fixed lines on their line-level rate;
 *  - normalizes non-monthly cadences to a monthly value, by the cadence the
 *    engine bills the line on: its own frequency under contract cadence, the
 *    owning client's billing cycle under client cadence;
 *  - flags Usage lines as variable revenue instead of valuing them as zero;
 *  - aggregates currencies separately, never summing CAD and USD minor units.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import '../../../../../test-utils/nextApiMock';
import { v4 as uuidv4 } from 'uuid';
import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../../test-utils/testContext';
import { assignContractLineToClient, createTestService, updateCatalogPrice } from '../../../../../test-utils/billingTestHelpers';
import {
  aggregateCentsByCurrency,
  getContractMonthlyValuesByAssignment,
  normalizeToMonthlyCents,
} from '@alga-psa/shared/billingClients/contractMonthlyValue';

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext
} = TestContext.createHelpers();

describe('Canonical recurring-value valuation (R7 / T011)', () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
      cleanupTables: [
        'contract_line_unit_pricing_revisions',
        'client_contracts',
        'contract_line_service_fixed_config',
        'contract_line_service_usage_config',
        'contract_line_service_configuration',
        'contract_line_services',
        'service_catalog',
        'contract_lines',
        'contracts'
      ],
      clientName: 'Recurring Value Reporting Client',
      userType: 'internal'
    });
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
  }, 60000);

  afterEach(async () => {
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 30000);

  interface SeatSpec {
    name: string;
    quantity: number | null;
    unitRateCents: number;
  }

  async function createUnitPricedFixedLine(seats: SeatSpec[], options: {
    billingFrequency?: string;
  } = {}): Promise<{ contractLineId: string; members: Array<{ serviceId: string; configId: string }> }> {
    const contractLineId = await context.createEntity('contract_lines', {
      contract_line_name: 'Recurring Seats',
      billing_frequency: options.billingFrequency ?? 'monthly',
      is_custom: false,
      contract_line_type: 'Fixed'
    }, 'contract_line_id');

    const members: Array<{ serviceId: string; configId: string }> = [];
    for (const seat of seats) {
      const serviceId = await createTestService(context, {
        service_name: seat.name,
        billing_method: 'fixed',
        default_rate: seat.unitRateCents,
        unit_of_measure: 'seat'
      });

      const configId = uuidv4();
      await context.db('contract_line_service_configuration').insert({
        config_id: configId,
        contract_line_id: contractLineId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        quantity: seat.quantity,
        tenant: context.tenantId
      });
      await context.db('contract_line_service_fixed_config').insert({
        config_id: configId,
        tenant: context.tenantId,
        base_rate: seat.unitRateCents,
        base_rate_basis: 'per_unit',
        pricing_basis: 'unit'
      });
      members.push({ serviceId, configId });
    }

    return { contractLineId, members };
  }

  async function createBundleFixedLine(customRateCents: number, options: {
    billingFrequency?: string;
    cadenceOwner?: 'client' | 'contract';
  } = {}): Promise<string> {
    return context.createEntity('contract_lines', {
      contract_line_name: 'Fixed Bundle',
      billing_frequency: options.billingFrequency ?? 'monthly',
      is_custom: false,
      contract_line_type: 'Fixed',
      custom_rate: customRateCents,
      // Default 'client' (the column default) only bills per client period, so
      // a non-monthly frequency here needs the contract's own cadence to mean
      // anything. Stated explicitly wherever the frequency matters.
      cadence_owner: options.cadenceOwner ?? 'client'
    }, 'contract_line_id');
  }

  async function createUsageLine(): Promise<string> {
    const serviceId = await createTestService(context, {
      service_name: 'Metered Usage',
      billing_method: 'usage',
      default_rate: 1000,
      unit_of_measure: 'unit'
    });
    const contractLineId = await context.createEntity('contract_lines', {
      contract_line_name: 'Usage Line',
      billing_frequency: 'monthly',
      is_custom: false,
      contract_line_type: 'Usage'
    }, 'contract_line_id');
    const configId = uuidv4();
    await context.db('contract_line_service_configuration').insert({
      config_id: configId,
      contract_line_id: contractLineId,
      service_id: serviceId,
      configuration_type: 'Usage',
      quantity: null,
      tenant: context.tenantId
    });
    return contractLineId;
  }

  async function setContractCurrency(contractId: string, currencyCode: string) {
    await context.db('contracts')
      .where({ tenant: context.tenantId, contract_id: contractId })
      .update({ currency_code: currencyCode });
  }

  interface ProductSpec {
    name: string;
    quantity: number;
    catalogRateCents: number;
  }

  /** A wizard-shaped product Fixed line: base_rate=0, catalog price is the baseline. */
  async function createProductLine(products: ProductSpec[]): Promise<{
    contractLineId: string;
    members: Array<{ serviceId: string; configId: string }>;
  }> {
    const contractLineId = await context.createEntity('contract_lines', {
      contract_line_name: 'Managed package',
      billing_frequency: 'monthly',
      is_custom: false,
      contract_line_type: 'Fixed',
      custom_rate: null,
    }, 'contract_line_id');

    const members: Array<{ serviceId: string; configId: string }> = [];
    for (const product of products) {
      const serviceId = await createTestService(context, {
        service_name: product.name,
        billing_method: 'fixed',
        default_rate: product.catalogRateCents,
        unit_of_measure: 'unit',
      });
      await context.db('service_catalog')
        .where({ tenant: context.tenantId, service_id: serviceId })
        .update({ item_kind: 'product' });
      const configId = uuidv4();
      await context.db('contract_line_service_configuration').insert({
        config_id: configId,
        contract_line_id: contractLineId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        quantity: product.quantity,
        tenant: context.tenantId,
      });
      await context.db('contract_line_service_fixed_config').insert({
        config_id: configId,
        tenant: context.tenantId,
        base_rate: 0,
        base_rate_basis: 'per_unit',
        pricing_basis: 'bundle',
      });
      members.push({ serviceId, configId });
    }
    return { contractLineId, members };
  }

  async function scheduleCatalogRevision(member: { serviceId: string; configId: string }, contractLineId: string, quantity: number, effective: string) {
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: member.serviceId,
      config_id: member.configId,
      quantity,
      unit_rate_cents: null,
      price_policy: 'catalog',
      version: 1,
      effective_period_start: effective,
    });
  }

  it('catalog fallback, mixed service bases and Usage configurations on Fixed lines match their billing semantics', async () => {
    const {contractLineId, members} = await createUnitPricedFixedLine([
      {name: 'Catalog-priced seats', quantity: 2, unitRateCents: 1500},
      {name: 'Legacy bundle allocation', quantity: 4, unitRateCents: 500},
    ]);
    await context.db('contract_line_service_fixed_config').where({tenant: context.tenantId, config_id: members[0].configId}).update({base_rate: null, base_rate_basis: null});
    await context.db('contract_line_service_fixed_config').where({tenant: context.tenantId, config_id: members[1].configId}).update({pricing_basis: null});
    await context.db('contract_lines').where({tenant: context.tenantId, contract_line_id: contractLineId}).update({custom_rate: 9000});
    const usageService = await createTestService(context, {service_name: 'Variable storage', billing_method: 'usage', default_rate: 500});
    await context.db('contract_line_service_configuration').insert({tenant: context.tenantId, config_id: uuidv4(), contract_line_id: contractLineId,
      service_id: usageService, configuration_type: 'Usage', quantity: 999});
    const {clientContractId} = await assignContractLineToClient(context, contractLineId, {startDate: '2023-01-01'});
    const values = await getContractMonthlyValuesByAssignment(context.db, context.tenantId, [clientContractId], '2023-01-15');
    expect(values.get(clientContractId)).toMatchObject({monthlyValueCents: 12000, hasVariableUsage: true});
  });

  // base_rate_basis (card c150b8de): an inherited bundle line is valued as the
  // sum of its members' CONTRIBUTIONS - a share as-is, a per-unit rate x quantity.
  async function createInheritedBundleLine(
    basis: 'share' | 'per_unit',
    members: Array<{ quantity: number; baseRate: number }>,
  ): Promise<string> {
    const contractLineId = await context.createEntity('contract_lines', {
      contract_line_name: `Inherited ${basis} bundle`,
      billing_frequency: 'monthly',
      is_custom: false,
      contract_line_type: 'Fixed',
      custom_rate: null,
      rate_provenance: 'inherited'
    }, 'contract_line_id');
    for (const [index, member] of members.entries()) {
      const serviceId = await createTestService(context, {
        service_name: `${basis} member ${index}`,
        default_rate: 0
      });
      const configId = uuidv4();
      await context.db('contract_line_service_configuration').insert({
        config_id: configId,
        contract_line_id: contractLineId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        quantity: member.quantity,
        tenant: context.tenantId
      });
      await context.db('contract_line_service_fixed_config').insert({
        config_id: configId,
        tenant: context.tenantId,
        base_rate: member.baseRate,
        base_rate_basis: basis,
        rate_provenance: 'custom',
        pricing_basis: 'bundle'
      });
    }
    return contractLineId;
  }

  it.each([
    ['share', [{ quantity: 1, baseRate: 225 }, { quantity: 3, baseRate: 675 }]],
    ['per_unit', [{ quantity: 1, baseRate: 225 }, { quantity: 3, baseRate: 225 }]],
  ] as const)('values an inherited %s bundle line at the sum of its members contributions (900)', async (basis, members) => {
    const contractLineId = await createInheritedBundleLine(basis, [...members]);
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, { startDate: '2023-01-01' });
    const values = await getContractMonthlyValuesByAssignment(context.db, context.tenantId, [clientContractId], '2023-01-15');
    // A share of 675 on quantity 3 must NOT be tripled (symptom 2: 2,250).
    expect(values.get(clientContractId)!.monthlyValueCents).toBe(900);
  });

  it('values the 10/9/1 recurring-seat example at 189000 minor units with no usage rows', async () => {
    const { contractLineId } = await createUnitPricedFixedLine([
      { name: 'Standard Seat', quantity: 10, unitRateCents: 10000 },
      { name: 'Basic Seat', quantity: 9, unitRateCents: 8500 },
      { name: 'Server', quantity: 1, unitRateCents: 12500 },
    ]);
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      startDate: '2023-01-01'
    });

    const values = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-01-15'
    );

    const value = values.get(clientContractId);
    expect(value).toBeDefined();
    expect(value!.monthlyValueCents).toBe(189000);
    expect(value!.hasVariableUsage).toBe(false);
  });

  it('applies the latest effective unit-pricing revision, excludes future ones, and supersedes older ones', async () => {
    const { contractLineId, members } = await createUnitPricedFixedLine([
      { name: 'Standard Seat', quantity: 10, unitRateCents: 10000 },
      { name: 'Basic Seat', quantity: 9, unitRateCents: 8500 },
      { name: 'Server', quantity: 1, unitRateCents: 12500 },
    ]);
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      startDate: '2023-01-01'
    });

    const [standardSeat] = members;
    // Superseded: 11 seats effective January…
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: standardSeat.serviceId,
      config_id: standardSeat.configId,
      quantity: 11,
      unit_rate_cents: 10000,
      effective_period_start: '2023-01-01'
    });
    // …superseding revision: 12 seats effective February…
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: standardSeat.serviceId,
      config_id: standardSeat.configId,
      quantity: 12,
      unit_rate_cents: 10000,
      effective_period_start: '2023-02-01'
    });
    // …and a scheduled future change that must not count yet.
    await context.db('contract_line_unit_pricing_revisions').insert({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: standardSeat.serviceId,
      config_id: standardSeat.configId,
      quantity: 20,
      unit_rate_cents: 10000,
      effective_period_start: '2023-06-01'
    });

    const februaryValues = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-02-15'
    );
    // 12 × 10000 + 9 × 8500 + 1 × 12500
    expect(februaryValues.get(clientContractId)!.monthlyValueCents).toBe(209000);

    // Before any revision took effect the configured quantities hold — the
    // 2023-01-01 revision applies within January, the Feb/Jun ones do not.
    const januaryValues = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-01-15'
    );
    // 11 × 10000 + 9 × 8500 + 1 × 12500
    expect(januaryValues.get(clientContractId)!.monthlyValueCents).toBe(199000);
  });

  it('values revision-managed product lines from the currency catalog and follows dated catalog changes', async () => {
    const { contractLineId, members } = await createProductLine([
      { name: 'SMOKE Users', quantity: 20, catalogRateCents: 10000 },
      { name: 'SMOKE Endpoints', quantity: 30, catalogRateCents: 5000 },
    ]);
    const [users, endpoints] = members;
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await setContractCurrency(contractId, 'CAD');

    // The contract is CAD; the effective catalog price is the currency-tagged
    // `service_prices` row, not the untagged `service_catalog.default_rate`.
    await updateCatalogPrice(context, users.serviceId, { rateCents: 11000, currency: 'CAD' });
    await updateCatalogPrice(context, endpoints.serviceId, { rateCents: 6000, currency: 'CAD' });

    // Before any revision applies: a line custom_rate of 0 on a line with priced
    // product members is ignored, so the members are valued from the
    // contract-currency catalog even before any revision applies (alga-2026-0002714).
    const baseline = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-01-15',
    );
    // 20 × 11000 + 30 × 6000 (CAD catalog)
    expect(baseline.get(clientContractId)!.monthlyValueCents).toBe(400000);

    // Users schedule a catalog-policy increase for February. Once one member of
    // the line is revision-managed, every product member is valued with the
    // product rate chain, not just the revised sibling.
    await scheduleCatalogRevision(users, contractLineId, 23, '2023-02-01');

    const february = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-02-15',
    );
    // 23 × 11000 (Users) + 30 × 6000 (Endpoints, untouched sibling)
    expect(february.get(clientContractId)!.monthlyValueCents).toBe(433000);

    // Catalog inheritance is dynamic: a dated CAD price change after the
    // revision is followed for periods at/after its effective date.
    await updateCatalogPrice(context, users.serviceId, {
      rateCents: 12000,
      currency: 'CAD',
      effectiveDate: '2023-03-01',
    });
    const march = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-03-15',
    );
    expect(march.get(clientContractId)!.monthlyValueCents).toBe(456000);
  });

  it('keeps bundle Fixed lines on their line rate, normalizes cadence, and flags usage as variable', async () => {
    // Quarterly bundle billing on the CONTRACT's own schedule, which is where
    // the engine reads `billing_frequency`: 30000 per quarter is 10000 a month.
    const bundleLineId = await createBundleFixedLine(30000, {
      billingFrequency: 'quarterly',
      cadenceOwner: 'contract'
    });
    const usageLineId = await createUsageLine();
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01'
    });
    await assignContractLineToClient(context, usageLineId, {
      contractId,
      clientContractId,
      startDate: '2023-01-01'
    });

    const values = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-01-15'
    );
    const value = values.get(clientContractId)!;
    expect(value.monthlyValueCents).toBe(normalizeToMonthlyCents(30000, 'quarterly'));
    expect(value.monthlyValueCents).toBe(10000);
    // The usage line is flagged as variable revenue, not valued at zero.
    expect(value.hasVariableUsage).toBe(true);
  });

  // A client-cadence line takes its service periods from the client's billing
  // cycle and the engine never reads its own `billing_frequency`, so a
  // "quarterly" line on a monthly client invoices 30000 EVERY month. The
  // valuation normalizes by the cadence actually billed, so reports match the
  // invoices instead of showing a third of them.
  it('values a client-cadence line by the client cycle, not its stored frequency', async () => {
    const bundleLineId = await createBundleFixedLine(30000, {
      billingFrequency: 'quarterly',
      cadenceOwner: 'client'
    });
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      startDate: '2023-01-01'
    });

    const values = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-01-15'
    );
    // The client bills monthly, so the full line rate lands every month.
    expect(values.get(clientContractId)!.monthlyValueCents).toBe(30000);
    expect(values.get(clientContractId)!.monthlyValueCents)
      .not.toBe(normalizeToMonthlyCents(30000, 'quarterly'));
  });

  it('treats a zero seat quantity as zero, never one', async () => {
    const { contractLineId } = await createUnitPricedFixedLine([
      { name: 'Standard Seat', quantity: 0, unitRateCents: 10000 },
      { name: 'Server', quantity: 1, unitRateCents: 12500 },
    ]);
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      startDate: '2023-01-01'
    });

    const values = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], '2023-01-15'
    );
    expect(values.get(clientContractId)!.monthlyValueCents).toBe(12500);
  });

  it('aggregates CAD and USD assignments separately without a cross-currency sum', async () => {
    const { contractLineId: cadLine } = await createUnitPricedFixedLine([
      { name: 'CAD Seat', quantity: 10, unitRateCents: 10000 },
    ]);
    const cadContractId = uuidv4();
    const { clientContractId: cadAssignment } = await assignContractLineToClient(context, cadLine, {
      contractId: cadContractId,
      startDate: '2023-01-01'
    });
    await setContractCurrency(cadContractId, 'CAD');

    const usdBundle = await createBundleFixedLine(25000);
    const { clientContractId: usdAssignment } = await assignContractLineToClient(context, usdBundle, {
      startDate: '2023-01-01'
    });

    const values = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [cadAssignment, usdAssignment], '2023-01-15'
    );
    expect(values.get(cadAssignment)!.currencyCode).toBe('CAD');
    expect(values.get(usdAssignment)!.currencyCode).toBe('USD');

    const aggregated = aggregateCentsByCurrency(
      Array.from(values.values()).map((value) => ({
        currencyCode: value.currencyCode,
        amountCents: value.monthlyValueCents,
      })),
    );
    expect(aggregated).toEqual([
      { currencyCode: 'CAD', totalCents: 100000 },
      { currencyCode: 'USD', totalCents: 25000 },
    ]);
  });
});
