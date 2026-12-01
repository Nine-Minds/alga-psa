/**
 * Canonical recurring-value valuation (plan: contract-quantity-and-usage-semantics,
 * R7 / F018–F020, scenario T011).
 *
 * DB-backed proof that the shared valuation used by contract reports and the
 * report summary:
 *  - values a Fixed line at the rate the ENGINE would bill: the active
 *    `contract_pricing_schedules` row (line-scoped before contract-wide, newest
 *    first, a null rate on the latest row blocking older rows), else the line
 *    rate, else the member-derived fee;
 *  - states the value net of the recurring contract discounts (`discounts`
 *    attached through `contract_line_discounts` or
 *    `contract_discount_assignments`, including the rows quote conversion
 *    carries over), and ignores discounts outside their active window;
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
  getContractMonthlyFixedValuesByContract,
  getContractMonthlyValuesByAssignment,
  normalizeToMonthlyCents,
} from '@alga-psa/shared/billingClients/contractMonthlyValue';
import { insertContractLineDiscounts } from '@alga-psa/shared/billingClients/quoteConversionDiscounts';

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
        'contract_pricing_schedules',
        'contract_line_discounts',
        'contract_discount_assignments',
        'discounts',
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

  async function addPricingSchedule(contractId: string, params: {
    effectiveDate: string;
    endDate?: string | null;
    customRate: number | null;
    contractLineId?: string | null;
  }): Promise<void> {
    await context.db('contract_pricing_schedules').insert({
      schedule_id: uuidv4(),
      tenant: context.tenantId,
      contract_id: contractId,
      contract_line_id: params.contractLineId ?? null,
      effective_date: params.effectiveDate,
      end_date: params.endDate ?? null,
      custom_rate: params.customRate,
    });
  }

  /** A recurring contract discount, attached to a line or to the assignment. */
  async function addContractDiscount(params: {
    clientContractId: string;
    discountType: 'percentage' | 'fixed';
    /** `discounts.value`: a fraction for percentage, decimal currency for fixed. */
    value: number;
    contractLineId?: string | null;
    startDate?: string;
    endDate?: string | null;
    isActive?: boolean;
    /**
     * `discounts.scope`. The dialog offers it independently of the attachment,
     * so it is overridable here; null is a legacy row written before the
     * column existed. Defaults to the attachment's own scope.
     */
    priority?: number;
    serviceId?: string;
    scope?: 'invoice' | 'contract' | 'line' | 'service' | 'item' | null;
  }): Promise<string> {
    const discountId = uuidv4();
    await context.db('discounts').insert({
      discount_id: discountId,
      tenant: context.tenantId,
      discount_name: `${params.discountType} discount`,
      discount_type: params.discountType,
      value: params.value,
      priority: params.priority ?? null,
      scope_service_id: params.serviceId ?? null,
      start_date: `${params.startDate ?? '2023-01-01'}T00:00:00.000Z`,
      end_date: params.endDate ? `${params.endDate}T00:00:00.000Z` : null,
      is_active: params.isActive ?? true,
      scope: params.scope === undefined
        ? (params.contractLineId ? 'line' : 'contract')
        : params.scope,
    });
    if (params.contractLineId) {
      await context.db('contract_line_discounts').insert({
        tenant: context.tenantId,
        discount_id: discountId,
        contract_line_id: params.contractLineId,
        client_contract_id: params.clientContractId,
      });
    } else {
      await context.db('contract_discount_assignments').insert({
        tenant: context.tenantId,
        assignment_id: uuidv4(),
        discount_id: discountId,
        client_contract_id: params.clientContractId,
      });
    }
    return discountId;
  }

  const monthlyValueOf = async (clientContractId: string, asOf = '2023-01-15'): Promise<number> => {
    const values = await getContractMonthlyValuesByAssignment(
      context.db, context.tenantId, [clientContractId], asOf,
    );
    return values.get(clientContractId)!.monthlyValueCents;
  };

  it('values a line at the active pricing schedule rate, not the line rate', async () => {
    // The reported defect: a 500.00 line with an active 900.00 schedule showed
    // 500.00 in MRR while the invoice billed 900.00.
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 90000 });

    expect(await monthlyValueOf(clientContractId)).toBe(90000);
  });

  it('ignores expired and future pricing schedules', async () => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, {
      effectiveDate: '2022-12-01', endDate: '2022-12-31', customRate: 20000,
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-06-01', customRate: 70000 });

    expect(await monthlyValueOf(clientContractId)).toBe(50000);
    // …and the future schedule governs once its effective date arrives.
    expect(await monthlyValueOf(clientContractId, '2023-06-15')).toBe(70000);
  });

  it('applies a schedule that overlaps the period containing the valuation date', async () => {
    // Engine parity is period-based, not day-based: a schedule overlapping the
    // service period governs the whole period's charge. A 900.00 rate effective
    // the 1st to the 10th is billed for all of January, so the monthly value on
    // the 22nd must read 900.00 too (it read the 500.00 line rate before).
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, {
      effectiveDate: '2023-01-01', endDate: '2023-01-10', customRate: 90000,
    });

    expect(await monthlyValueOf(clientContractId, '2023-01-05')).toBe(90000);
    expect(await monthlyValueOf(clientContractId, '2023-01-22')).toBe(90000);
    // The next period is outside the schedule, and so is its value.
    expect(await monthlyValueOf(clientContractId, '2023-02-01')).toBe(50000);
  });

  it('applies a schedule starting later in the period containing the valuation date', async () => {
    // The mirror case: a rate effective the 23rd is billed for the whole month,
    // so a value taken on the 15th of that month states it.
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-23', customRate: 20000 });

    expect(await monthlyValueOf(clientContractId, '2023-01-15')).toBe(20000);
    // The period before it is unaffected.
    expect(await monthlyValueOf(clientContractId, '2022-12-15')).toBe(50000);
  });

  it('prefers a line-scoped schedule over the contract-wide one, per line', async () => {
    const scopedLineId = await createBundleFixedLine(50000);
    const otherLineId = await createBundleFixedLine(10000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, scopedLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await assignContractLineToClient(context, otherLineId, {
      contractId,
      clientContractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 90000 });
    await addPricingSchedule(contractId, {
      effectiveDate: '2023-01-01', customRate: 60000, contractLineId: scopedLineId,
    });

    // The scoped line takes 60000; its sibling still takes the contract-wide 90000.
    expect(await monthlyValueOf(clientContractId)).toBe(150000);
  });

  it('lets a null-rate latest schedule block older schedules and fall to the line rate', async () => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 90000 });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-10', customRate: null });

    // Engine parity: the latest row is selected first and its null rate blocks
    // the older schedule instead of falling through to it.
    expect(await monthlyValueOf(clientContractId)).toBe(50000);
  });

  it('lets a schedule replace the member-derived bundle fee', async () => {
    const contractLineId = await createInheritedBundleLine('share', [
      { quantity: 1, baseRate: 225 },
      { quantity: 3, baseRate: 675 },
    ]);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    expect(await monthlyValueOf(clientContractId)).toBe(900);

    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 1500 });
    expect(await monthlyValueOf(clientContractId)).toBe(1500);
  });

  it('never lets a schedule create a fee on a line with no fixed bundle part', async () => {
    // Observed on a live contract: a Fixed line whose only member is a product
    // (base_rate 0, catalog-priced) with an active contract-wide schedule.
    // `computeFixedCharges` resolves no planLevelBaseRate for such a line and
    // returns no charge at all — the members bill through the product family —
    // so the schedule has no fixed fee to override and the valuation must not
    // invent one (the simulator shows no fixed charge for exactly this shape).
    const { contractLineId } = await createProductLine([
      { name: 'Product only member', quantity: 1, catalogRateCents: 200 },
    ]);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    expect(await monthlyValueOf(clientContractId)).toBe(200);

    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 20000 });

    // Unchanged: the product keeps its own recurring value and the 20000
    // schedule rate attaches to nothing.
    expect(await monthlyValueOf(clientContractId)).toBe(200);
  });

  it('never lets a schedule create a fee on a line with no rate and no members', async () => {
    // Same rule with nothing to price at all: the engine's fixed family bails
    // out before the schedule can override a base rate.
    const contractLineId = await context.createEntity('contract_lines', {
      contract_line_name: 'Rateless bundle',
      billing_frequency: 'monthly',
      is_custom: false,
      contract_line_type: 'Fixed',
      custom_rate: null,
      rate_provenance: 'inherited',
    }, 'contract_line_id');
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 90000 });

    expect(await monthlyValueOf(clientContractId)).toBe(0);
  });

  it('never lets a schedule override unit-priced seat charges', async () => {
    const { contractLineId } = await createUnitPricedFixedLine([
      { name: 'Standard Seat', quantity: 10, unitRateCents: 10000 },
    ]);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, contractLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 90000 });

    // The engine bills seats as quantity × unit rate and never applies the
    // bundle/schedule fee to a pure-seats line.
    expect(await monthlyValueOf(clientContractId)).toBe(100000);
  });

  it('nets a line-attached fixed discount in the line cadence and keeps line headers gross', async () => {
    // 30000 a quarter less $60.00 of that quarter is 24000 a quarter: 8000 a month.
    // The quarter is the line's own cadence, so the line has to own it: under
    // the client's cadence the engine bills 30000 every client period and the
    // valuation follows the client cycle instead.
    const bundleLineId = await createBundleFixedLine(30000, {
      billingFrequency: 'quarterly',
      cadenceOwner: 'contract'
    });
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addContractDiscount({
      clientContractId, contractLineId: bundleLineId, discountType: 'fixed', value: 60,
    });

    expect(await monthlyValueOf(clientContractId)).toBe(8000);
    const byContract = await getContractMonthlyFixedValuesByContract(
      context.db, context.tenantId, [contractId], '2023-01-15',
    );
    // The line header prints the billed line fee; the engine bills gross
    // charges and records the discount as its own invoice item.
    expect(byContract.get(contractId)!.linePeriodCentsByLine.get(bundleLineId)).toBe(30000);
    expect(byContract.get(contractId)!.monthlyValueCents).toBe(8000);
  });

  it('nets a line-attached percentage discount off the scheduled rate', async () => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', customRate: 90000 });
    await addContractDiscount({
      clientContractId, contractLineId: bundleLineId, discountType: 'percentage', value: 0.1,
    });

    expect(await monthlyValueOf(clientContractId)).toBe(81000);
  });

  it('nets assignment-attached discounts off the monthly fixed gross', async () => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addContractDiscount({ clientContractId, discountType: 'percentage', value: 0.25 });
    // A fixed assignment-level amount is netted as a monthly amount.
    await addContractDiscount({ clientContractId, discountType: 'fixed', value: 150 });

    expect(await monthlyValueOf(clientContractId)).toBe(22500);
  });

  /** A contract with two fixed lines: 900.00 + 200.00 a month. */
  async function twoFixedLineContract(): Promise<{
    clientContractId: string;
    contractId: string;
    firstLineId: string;
    secondLineId: string;
  }> {
    const firstLineId = await createBundleFixedLine(90000);
    const secondLineId = await createBundleFixedLine(20000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, firstLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await assignContractLineToClient(context, secondLineId, {
      contractId,
      clientContractId,
      startDate: '2023-01-01',
    });
    return { clientContractId, contractId, firstLineId, secondLineId };
  }

  it('ignores a service-scoped discount, which reduces no recurring fixed charge', async () => {
    const { clientContractId, firstLineId } = await twoFixedLineContract();
    // A recurring fixed charge is persisted serviceless (one parent per
    // assignment + line), so the invoice's service-scoped discount lowers
    // nothing on these lines. Netting it anyway reported 990.00 where the
    // invoice bills 1100.00.
    await addContractDiscount({
      clientContractId, contractLineId: firstLineId, discountType: 'percentage', value: 0.1,
      scope: 'service',
    });
    await addContractDiscount({
      clientContractId, discountType: 'percentage', value: 0.1, scope: 'service',
    });
    // An item-scoped row targets one invoice item: never a recurring base.
    await addContractDiscount({
      clientContractId, discountType: 'fixed', value: 100, scope: 'item',
    });

    expect(await monthlyValueOf(clientContractId)).toBe(110000);
  });

  it('applies a contract-scoped percentage attached to one line across the contract', async () => {
    const { clientContractId, firstLineId } = await twoFixedLineContract();
    // Scope decides the base, the attachment only eligibility: the line link
    // of a contract-scoped definition is a trigger, never an implicit
    // narrowing (`resolveDiscountScope`), so the invoice takes 10% off every
    // charge of the assignment.
    await addContractDiscount({
      clientContractId, contractLineId: firstLineId, discountType: 'percentage', value: 0.1,
      scope: 'contract',
    });

    expect(await monthlyValueOf(clientContractId)).toBe(99000);
  });

  it('ignores a line-scoped discount with no line to scope to', async () => {
    const { clientContractId } = await twoFixedLineContract();
    // Assignment-attached and line-scoped: the evaluator needs a line id and
    // finds nothing in scope, so the invoice reduces nothing.
    await addContractDiscount({
      clientContractId, discountType: 'percentage', value: 0.5, scope: 'line',
    });

    expect(await monthlyValueOf(clientContractId)).toBe(110000);
  });

  it('keeps a legacy scope-less discount on its invoice-wide base', async () => {
    const { clientContractId, firstLineId } = await twoFixedLineContract();
    // Rows written before `discounts.scope` existed stay invoice-wide, and the
    // contract's fixed charges are part of that base.
    await addContractDiscount({
      clientContractId, contractLineId: firstLineId, discountType: 'percentage', value: 0.1,
      scope: null,
    });

    expect(await monthlyValueOf(clientContractId)).toBe(99000);
  });

  it('ignores discounts outside their active window', async () => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addContractDiscount({
      clientContractId, contractLineId: bundleLineId, discountType: 'fixed', value: 100,
      startDate: '2022-01-01', endDate: '2022-12-31',
    });
    await addContractDiscount({
      clientContractId, contractLineId: bundleLineId, discountType: 'fixed', value: 100,
      startDate: '2023-06-01',
    });
    await addContractDiscount({
      clientContractId, discountType: 'percentage', value: 0.5, isActive: false,
    });

    expect(await monthlyValueOf(clientContractId)).toBe(50000);
    // The future discount applies once it starts.
    expect(await monthlyValueOf(clientContractId, '2023-06-15')).toBe(40000);
  });

  it.each(['line', 'contract'] as const)('nets %s discounts by service-period overlap', async (scope) => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId, startDate: '2023-01-01',
    });
    const discountId = await addContractDiscount({
      clientContractId, contractLineId: scope === 'line' ? bundleLineId : null,
      scope, discountType: 'percentage', value: 0.1, endDate: '2023-01-10',
    });
    expect(await monthlyValueOf(clientContractId)).toBe(45000);
    await context.db('discounts').where({ tenant: context.tenantId, discount_id: discountId })
      .update({ start_date: '2023-01-20', end_date: null });
    expect(await monthlyValueOf(clientContractId)).toBe(45000);
    await context.db('discounts').where({ tenant: context.tenantId, discount_id: discountId })
      .update({ start_date: '2023-02-01' });
    expect(await monthlyValueOf(clientContractId)).toBe(50000);
    await context.db('discounts').where({ tenant: context.tenantId, discount_id: discountId })
      .update({ start_date: '2022-12-01', end_date: '2023-01-01' });
    expect(await monthlyValueOf(clientContractId)).toBe(50000);
  });

  it.each([
    ['inactive', { is_active: false }],
    ['future', { start_date: '2023-02-01' }],
    ['expired', { end_date: '2022-12-31' }],
  ])('keeps a sole %s assignment net in the overview', async (_label, changes) => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId, startDate: '2022-01-01',
    });
    await addContractDiscount({ clientContractId, discountType: 'percentage', value: 0.1 });
    await context.db('client_contracts').where({ tenant: context.tenantId, client_contract_id: clientContractId }).update(changes);
    const overview = await getContractMonthlyFixedValuesByContract(context.db, context.tenantId, [contractId], '2023-01-15');
    expect(overview.get(contractId)?.monthlyValueCents).toBe(45000);
    expect(await monthlyValueOf(clientContractId)).toBe(45000);
  });

  it('floors a discount larger than the line at zero', async () => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    await addContractDiscount({
      clientContractId, contractLineId: bundleLineId, discountType: 'fixed', value: 900,
    });

    expect(await monthlyValueOf(clientContractId)).toBe(0);
  });

  it('nets the discounts quote conversion carries onto the contract', async () => {
    const bundleLineId = await createBundleFixedLine(50000);
    const contractId = uuidv4();
    const { clientContractId } = await assignContractLineToClient(context, bundleLineId, {
      contractId,
      startDate: '2023-01-01',
    });
    // Written by the conversion helper itself, so the valuation is proved
    // against the rows conversion really persists (scope 'line', owner set).
    await insertContractLineDiscounts(context.db, context.tenantId, {
      clientContractId,
      startDate: '2023-01-01',
      contractLineIdByBaseQuoteItemId: new Map([['quote-item-1', bundleLineId]]),
      planned: [{
        quoteDiscountItemId: 'quote-discount-1',
        baseQuoteItemId: 'quote-item-1',
        discountName: 'Converted 10% off',
        discountType: 'percentage',
        storedValue: 0.1,
        percentage: 10,
        reductionCents: 5000,
        lineAmountCents: 50000,
        billingFrequency: 'monthly',
      }],
      nowIso: new Date().toISOString(),
    });

    expect(await monthlyValueOf(clientContractId)).toBe(45000);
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
  it('uses an anniversary period rather than the calendar month for schedules', async () => {
    const line = await createBundleFixedLine(50000);
    const { clientContractId, contractId } = await assignContractLineToClient(context, line, { startDate: '2023-01-15' });
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: line }).update({ cadence_owner: 'contract' });
    await addPricingSchedule(contractId, { effectiveDate: '2023-01-01', endDate: '2023-01-10', customRate: 90000 });
    expect(await monthlyValueOf(clientContractId, '2023-01-22')).toBe(50000);
  });

  it('caps a contract-scoped fixed reduction across the whole contract', async () => {
    const { clientContractId, firstLineId, secondLineId } = await twoFixedLineContract();
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: firstLineId }).update({ custom_rate: 10000 });
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: secondLineId }).update({ custom_rate: 90000 });
    await addContractDiscount({ clientContractId, contractLineId: firstLineId, scope: 'contract', discountType: 'fixed', value: 200 });
    expect(await monthlyValueOf(clientContractId)).toBe(80000);
  });

  it('settles overlapping scopes by priority and remaining eligible capacity', async () => {
    const { clientContractId, firstLineId, secondLineId } = await twoFixedLineContract();
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: firstLineId }).update({ custom_rate: 10000 });
    await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: secondLineId }).update({ custom_rate: 90000 });
    await addContractDiscount({ clientContractId, contractLineId: firstLineId, scope: 'line', discountType: 'percentage', value: 1, priority: 2 });
    await addContractDiscount({ clientContractId, scope: 'contract', discountType: 'percentage', value: 0.1, priority: 1 });
    expect(await monthlyValueOf(clientContractId)).toBe(81000);
  });

  it('nets a service discount on a recurring product while keeping its header gross', async () => {
    const { contractLineId, members } = await createUnitPricedFixedLine([{ name: 'Discounted Product', quantity: 1, unitRateCents: 10000 }]);
    const serviceId = members[0].serviceId;
    await context.db('service_catalog').where({ tenant: context.tenantId, service_id: serviceId }).update({ item_kind: 'product' });
    const { clientContractId, contractId } = await assignContractLineToClient(context, contractLineId, { startDate: '2023-01-01' });
    await addContractDiscount({ clientContractId, scope: 'service', serviceId, discountType: 'percentage', value: 0.1 });
    expect(await monthlyValueOf(clientContractId)).toBe(9000);
    const totals = await getContractMonthlyFixedValuesByContract(context.db, context.tenantId, [contractId], '2023-01-15');
    expect(totals.get(contractId)!.linePeriodCentsByLine.get(contractLineId)).toBe(10000);
  });

  it('preserves the sold service on cadence prepaid fees for discount scope', async () => {
    const line = await createBundleFixedLine(20000);
    const { clientContractId, contractId } = await assignContractLineToClient(context, line, { startDate: '2023-01-01' });
    const serviceId = await createTestService(context, {
      service_name: 'Recurring prepaid support', billing_method: 'fixed', default_rate: 10000, unit_of_measure: 'block',
    });
    await context.db('contract_line_prepaid_blocks').insert({
      tenant: context.tenantId, contract_line_id: line, sold_as_service_id: serviceId,
      block_minutes: 600, block_price: 10000, issue_mode: 'cadence', trigger_on_exhaustion: false,
    });
    await addContractDiscount({ clientContractId, scope: 'service', serviceId, discountType: 'percentage', value: 0.1 });
    expect(await monthlyValueOf(clientContractId)).toBe(29000);
    const values = await getContractMonthlyFixedValuesByContract(context.db, context.tenantId, [contractId], '2023-01-15');
    expect(values.get(contractId)?.linePeriodCentsByLine.get(line)).toBe(30000);
  });

  it.each(['percentage', 'fixed'] as const)('allocates a legacy %s across sibling contracts even when reading one', async (discountType) => {
    const firstLine = await createBundleFixedLine(10000);
    const secondLine = await createBundleFixedLine(10000);
    const first = await assignContractLineToClient(context, firstLine, { startDate: '2023-01-01' });
    const second = await assignContractLineToClient(context, secondLine, { startDate: '2023-01-01' });
    await addContractDiscount({ clientContractId: first.clientContractId, contractLineId: firstLine,
      scope: null, discountType, value: discountType === 'percentage' ? 0.1 : 30 });
    const expected = discountType === 'percentage' ? 9000 : 8500;
    expect(await monthlyValueOf(first.clientContractId)).toBe(expected);
    expect(await monthlyValueOf(second.clientContractId)).toBe(expected);
    const values = await getContractMonthlyFixedValuesByContract(context.db, context.tenantId, [second.contractId], '2023-01-15');
    expect([...values.keys()]).toEqual([second.contractId]);
    expect(values.get(second.contractId)?.monthlyValueCents).toBe(expected);
    const combined = await getContractMonthlyValuesByAssignment(context.db, context.tenantId,
      [first.clientContractId, second.clientContractId], '2023-01-15');
    expect([...combined.values()].reduce((sum, row) => sum + row.monthlyValueCents, 0)).toBe(2 * expected);
  });

});
