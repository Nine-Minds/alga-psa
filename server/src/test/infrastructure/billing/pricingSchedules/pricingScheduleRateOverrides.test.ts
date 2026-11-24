import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import '../../../../../test-utils/nextApiMock';
import { setupCommonMocks } from '../../../../../test-utils/testMocks';

import { v4 as uuidv4 } from 'uuid';
import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../../test-utils/testContext';
import { createTestDateISO } from '../../../../../test-utils/dateUtils';
import {
  createTestService,
  createFixedPlanAssignment,
  materializeRecurringServicePeriods,
  setupClientTaxConfiguration,
  assignServiceTaxRate,
  generateInvoiceForCycle,
} from '../../../../../test-utils/billingTestHelpers';
import {
  getContractMonthlyFixedValuesByContract,
  getContractMonthlyValuesByAssignment,
} from '@alga-psa/shared/billingClients/contractMonthlyValue';

// Override DB_PORT to connect directly to PostgreSQL instead of pgbouncer
process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;
process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;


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

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  withTransaction: vi.fn(async (knex, callback) => callback(knex)),
  withAdminTransaction: vi.fn(async (callback, existingConnection) => callback(existingConnection as any))
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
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
    create: vi.fn(),
  },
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

describe('Billing Invoice Generation – Pricing Schedule Rate Overrides', () => {
  let context: TestContext;
  async function attachPlanToContract(params: {
    contractId: string;
    clientContractId: string;
    contractLineId: string;
    clientContractLineId?: string;
  }) {
    const { contractId, clientContractId, contractLineId, clientContractLineId } = params;

    await context.db('contract_lines')
      .where({
        tenant: context.tenantId,
        contract_line_id: contractLineId
      })
      .update({
        contract_id: contractId,
        display_order: 1,
        custom_rate: null
      });

    if (clientContractLineId && await context.db.schema.hasTable('client_contract_lines')) {
      await context.db('client_contract_lines')
        .where({
          tenant: context.tenantId,
          client_contract_line_id: clientContractLineId
        })
        .update({
          client_contract_id: clientContractId,
          contract_line_id: contractLineId,
          is_active: true
        });
    }
  }

  async function ensureClientPlanBundlesTable(): Promise<void> {
    const hasTable = await context.db.schema.hasTable('client_plan_bundles');
    if (!hasTable) {
      await context.db.schema.createTable('client_plan_bundles', (table) => {
        table.uuid('bundle_id').primary();
        table.uuid('client_id').notNullable();
        table.uuid('tenant').notNullable();
        table.boolean('is_active').notNullable().defaultTo(true);
        table.timestamp('start_date').notNullable();
        table.timestamp('end_date');
        table.boolean('po_required').notNullable().defaultTo(false);
        table.string('po_number');
        table.timestamps(true, true);
      });
    }
  }

  async function configureDefaultTax() {
    await setupClientTaxConfiguration(context, {
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY State Tax',
      startDate: '2020-01-01T00:00:00.000Z',
      taxPercentage: 8.875
    });
    await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });
  }

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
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
        'client_tax_rates',
        'next_number'
      ],
      clientName: 'Pricing Schedule Test Client',
      userType: 'internal'
    });

    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });


    await configureDefaultTax();
    await ensureClientPlanBundlesTable();
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();

    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });

    // Set up invoice numbering settings
    const nextNumberRecord = {
      tenant: context.tenantId,
      entity_type: 'INVOICE',
      prefix: 'INV-',
      last_number: 0,
      initial_value: 1,
      padding_length: 6
    };
    await context.db('next_number').insert(nextNumberRecord);

    await configureDefaultTax();
    await ensureClientPlanBundlesTable();
  }, 30000);

  afterEach(async () => {
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 30000);

  describe('Pricing Schedule Override Rates', () => {
    it('should use pricing schedule rate instead of contract base rate', async () => {
      // Arrange - Create a fixed plan with base rate
      const serviceId = await createTestService(context, {
        service_name: 'Consulting Service',
        billing_method: 'fixed',
        default_rate: 10000, // $100/hour default
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Consulting Plan',
        billingFrequency: 'monthly',
        baseRateCents: 10000, // $100 base rate
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      // Create a contract to hold the pricing schedule
      const contractId = await context.createEntity('contracts', {
        contract_name: 'Client Contract',
        billing_frequency: 'monthly',
        is_active: true,
        // Recurring service periods resolve through
        // contract_lines -> contracts -> clients on owner_client_id, so an
        // ownerless contract yields no periods for the invoice window.
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      // Link the contract to the client
      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        contractLineId,
        clientContractLineId
      });

      // The fixture only materializes on request, and the schedule has to be
      // anchored on the contract the invoice will be read through.
      await materializeRecurringServicePeriods(context, contractLineId);

      // Add pricing schedule with higher rate
      const scheduleId = uuidv4();
      await context.db('contract_pricing_schedules').insert({
        schedule_id: scheduleId,
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        custom_rate: 15000, // $150/hour override rate
        notes: 'Q1 rate increase'
      });

      // Create billing cycle
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      // Act
      const result = await generateInvoiceForCycle(billingCycleId);

      // Assert - Invoice should use pricing schedule rate
      expect(result).not.toBeNull();
      expect(result!.subtotal).toBe(15000);

      const invoiceItems = await context.db('invoice_charges')
        .where('invoice_id', result!.invoice_id)
        .select('*');

      expect(invoiceItems).toHaveLength(1);
      const item = invoiceItems[0];
      expect(parseInt(item.net_amount)).toBe(15000);
      expect(parseInt(item.unit_price ?? item.net_amount)).toBe(15000);
    });

    it('agrees with the invoice: the contract monthly value is the scheduled fixed charge', async () => {
      // Reports, the overview MRR and the invoice must state the same number
      // for the same contract and date (monthly cadence, so direct equality).
      const serviceId = await createTestService(context, {
        service_name: 'Valuation Parity Service',
        billing_method: 'fixed',
        default_rate: 10000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Valuation Parity Plan',
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      const contractId = await context.createEntity('contracts', {
        contract_name: 'Valuation Parity Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        contractLineId,
        clientContractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        custom_rate: 15000,
        notes: 'Q1 rate increase'
      });

      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      const result = await generateInvoiceForCycle(billingCycleId);
      expect(result).not.toBeNull();

      const fixedCharges = await context.db('invoice_charges')
        .where({ invoice_id: result!.invoice_id, tenant: context.tenantId })
        .select('net_amount');
      const invoicedFixedTotal = fixedCharges.reduce(
        (sum: number, charge: { net_amount: number | string }) => sum + Number(charge.net_amount),
        0
      );

      // A date inside the invoiced service period.
      const values = await getContractMonthlyFixedValuesByContract(
        context.db,
        context.tenantId,
        [contractId],
        '2023-01-15'
      );

      expect(invoicedFixedTotal).toBe(15000);
      expect(values.get(contractId)!.monthlyValueCents).toBe(invoicedFixedTotal);
    });

    it('agrees invoice, simulator and monthly value per line on scope and precedence', async () => {
      // The rule is the engine's: a schedule scoped to a line prices THAT line
      // and beats contract-wide rows; a contract-wide row prices every fixed
      // line; once they end each line bills its own rate. The invoice, the
      // simulator and the contract's monthly value must agree line by line —
      // the simulator used to drop the scope and price the newest
      // contract-wide row onto every line.
      const { simulateContractScenario, snapshotContractToScenario } = await import(
        '@ee/lib/billing/simulator'
      );

      const scopedServiceId = await createTestService(context, {
        service_name: 'Scoped Support',
        billing_method: 'fixed',
        default_rate: 10000,
        tax_region: 'US-NY'
      });
      const otherServiceId = await createTestService(context, {
        service_name: 'Second Support',
        billing_method: 'fixed',
        default_rate: 7000,
        tax_region: 'US-NY'
      });

      const scoped = await createFixedPlanAssignment(context, scopedServiceId, {
        planName: 'Scoped Support',
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });
      const other = await createFixedPlanAssignment(context, otherServiceId, {
        planName: 'Second Support',
        billingFrequency: 'monthly',
        baseRateCents: 7000,
        detailBaseRateCents: 7000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      const contractId = await context.createEntity('contracts', {
        contract_name: 'Scope Parity Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      for (const line of [scoped, other]) {
        await attachPlanToContract({
          contractId,
          clientContractId,
          contractLineId: line.contractLineId,
          clientContractLineId: line.clientContractLineId
        });
        await materializeRecurringServicePeriods(context, line.contractLineId);
      }

      // A 900.00 rate scoped to the first line and a 200.00 contract-wide rate,
      // both active over January only (end_date is exclusive against the
      // service-period start, so February takes neither).
      await context.db('contract_pricing_schedules').insert([
        {
          schedule_id: uuidv4(),
          tenant: context.tenantId,
          contract_id: contractId,
          contract_line_id: scoped.contractLineId,
          effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
          end_date: createTestDateISO({ year: 2023, month: 2, day: 1 }),
          custom_rate: 90000
        },
        {
          schedule_id: uuidv4(),
          tenant: context.tenantId,
          contract_id: contractId,
          contract_line_id: null,
          effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
          end_date: createTestDateISO({ year: 2023, month: 2, day: 1 }),
          custom_rate: 20000
        }
      ]);

      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      const invoice = await generateInvoiceForCycle(billingCycleId);
      expect(invoice).not.toBeNull();
      const invoiceCharges = await context.db('invoice_charges')
        .where({ invoice_id: invoice!.invoice_id, tenant: context.tenantId })
        .whereNot({ is_discount: true })
        .select('description', 'net_amount');
      // A consolidated fixed charge is keyed to its line, not to a catalog
      // service (`service_id` is null on both sides), so the line's name is the
      // per-line identity the invoice and the simulator share.
      const invoicedByLine = Object.fromEntries(
        invoiceCharges.map((charge: { description: string; net_amount: number | string }) => [
          charge.description,
          Number(charge.net_amount)
        ])
      );

      // The engine: the scoped rate on its line, the contract-wide rate on the other.
      expect(invoicedByLine).toEqual({
        'Scoped Support': 90000,
        'Second Support': 20000
      });

      const scenario = await snapshotContractToScenario(context.db, context.tenantId, {
        contractId,
        clientContractId
      });
      scenario.horizon = { start_date: '2023-01-01T00:00:00Z', period_count: 2 };
      const simulated = await simulateContractScenario(context.db, context.tenantId, scenario);
      const simulatedByLine = (periodIndex: number) => Object.fromEntries(
        (simulated.periods[periodIndex]?.lines ?? [])
          .filter((line) => line.charge_type === 'fixed')
          .map((line) => [line.service_name, line.net_amount])
      );

      // The simulator, line by line, for the same period.
      expect(simulatedByLine(0)).toEqual(invoicedByLine);

      // And the monthly value, per line and in total.
      const january = await getContractMonthlyFixedValuesByContract(
        context.db,
        context.tenantId,
        [contractId],
        '2023-01-15'
      );
      expect(Object.fromEntries(january.get(contractId)!.linePeriodCentsByLine)).toEqual({
        [scoped.contractLineId]: 90000,
        [other.contractLineId]: 20000
      });
      expect(january.get(contractId)!.monthlyValueCents).toBe(110000);

      // February: both schedules have ended, so all three fall to the line rates.
      expect(simulatedByLine(1)).toEqual({
        'Scoped Support': 10000,
        'Second Support': 7000
      });
      const february = await getContractMonthlyFixedValuesByContract(
        context.db,
        context.tenantId,
        [contractId],
        '2023-02-15'
      );
      expect(Object.fromEntries(february.get(contractId)!.linePeriodCentsByLine)).toEqual({
        [scoped.contractLineId]: 10000,
        [other.contractLineId]: 7000
      });
      expect(february.get(contractId)!.monthlyValueCents).toBe(17000);
    });

    it('agrees invoice, simulator and monthly value on a contract-wide recurring discount', async () => {
      // The simulator read only the line-attached discount construct, so a
      // recurring discount attached to the client-contract assignment showed
      // "0 discounts" and a gross period total while the invoice and the
      // contract's monthly value were both net of it.
      const { simulateContractScenario, snapshotContractToScenario } = await import(
        '@ee/lib/billing/simulator'
      );

      const serviceId = await createTestService(context, {
        service_name: 'Discounted Maintenance',
        billing_method: 'fixed',
        default_rate: 50000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Discounted Maintenance',
        billingFrequency: 'monthly',
        baseRateCents: 50000,
        detailBaseRateCents: 50000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      const contractId = await context.createEntity('contracts', {
        contract_name: 'Discount Parity Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        contractLineId,
        clientContractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        custom_rate: 90000
      });

      // 10% recurring, attached to the assignment rather than to a line.
      // `discounts.value` holds a percentage as a fraction.
      const discountId = uuidv4();
      await context.db('discounts').insert({
        discount_id: discountId,
        tenant: context.tenantId,
        discount_name: 'Loyalty',
        discount_type: 'percentage',
        value: 0.1,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true,
        scope: 'contract'
      });
      await context.db('contract_discount_assignments').insert({
        tenant: context.tenantId,
        assignment_id: uuidv4(),
        discount_id: discountId,
        client_contract_id: clientContractId
      });

      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      const invoice = await generateInvoiceForCycle(billingCycleId);
      expect(invoice).not.toBeNull();
      const charges = await context.db('invoice_charges')
        .where({ invoice_id: invoice!.invoice_id, tenant: context.tenantId })
        .select('net_amount', 'is_discount');
      // The engine bills the scheduled 900.00 gross and settles the discount as
      // its own negative row.
      expect(charges
        .filter((charge: { is_discount: boolean }) => charge.is_discount)
        .map((charge: { net_amount: number | string }) => Number(charge.net_amount))).toEqual([-9000]);
      const invoicedNet = charges.reduce(
        (sum: number, charge: { net_amount: number | string }) => sum + Number(charge.net_amount),
        0
      );
      expect(invoicedNet).toBe(81000);

      const scenario = await snapshotContractToScenario(context.db, context.tenantId, {
        contractId,
        clientContractId
      });
      // An assignment-attached row has no line scope: empty keys are the
      // contract-wide settlement the evaluator prices.
      expect(scenario.discounts).toEqual([
        expect.objectContaining({
          discount_id: discountId,
          discount_type: 'percentage',
          value: 0.1,
          contract_line_keys: []
        })
      ]);
      scenario.horizon = { start_date: '2023-01-01T00:00:00Z', period_count: 1 };
      const simulated = await simulateContractScenario(context.db, context.tenantId, scenario);
      expect(simulated.periods[0]!.lines
        .filter((line) => line.charge_type === 'discount')
        .map((line) => line.net_amount)).toEqual([-9000]);
      expect(simulated.periods[0]!.subtotal).toBe(invoicedNet);

      // And the valuation the reports and the overview MRR read.
      const values = await getContractMonthlyValuesByAssignment(
        context.db,
        context.tenantId,
        [clientContractId],
        '2023-01-15'
      );
      expect(values.get(clientContractId)!.monthlyValueCents).toBe(invoicedNet);
    });

    it('agrees invoice, simulator and monthly value on a service-scoped recurring discount', async () => {
      // The Contract Discounts dialog offers the scope independently of the
      // attachment, so a discount can be attached to the client contract and
      // scoped to a service or to a single invoice item. The invoice settles
      // neither against a recurring fixed charge — that charge is persisted
      // serviceless and an item scope needs a specific item — and the monthly
      // value leaves both gross. The simulator priced every candidate
      // invoice-wide, so it alone showed a discount line and a reduced total.
      const { simulateContractScenario, snapshotContractToScenario } = await import(
        '@ee/lib/billing/simulator'
      );

      const serviceId = await createTestService(context, {
        service_name: 'Scope Parity Maintenance',
        billing_method: 'fixed',
        default_rate: 90000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Scope Parity Maintenance',
        billingFrequency: 'monthly',
        baseRateCents: 90000,
        detailBaseRateCents: 90000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      const contractId = await context.createEntity('contracts', {
        contract_name: 'Discount Scope Parity Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        contractLineId,
        clientContractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      // Both scopes whose base holds none of the contract's recurring charges:
      // a service-scoped percentage naming this contract's own service, and an
      // item-scoped fixed amount, attached both ways so neither attachment can
      // smuggle one in.
      const serviceScopedId = uuidv4();
      await context.db('discounts').insert({
        discount_id: serviceScopedId,
        tenant: context.tenantId,
        discount_name: 'Service Loyalty',
        discount_type: 'percentage',
        value: 0.1,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true,
        scope: 'service',
        scope_service_id: serviceId
      });
      await context.db('contract_discount_assignments').insert({
        tenant: context.tenantId,
        assignment_id: uuidv4(),
        discount_id: serviceScopedId,
        client_contract_id: clientContractId
      });

      const itemScopedId = uuidv4();
      await context.db('discounts').insert({
        discount_id: itemScopedId,
        tenant: context.tenantId,
        discount_name: 'Item Credit',
        discount_type: 'fixed',
        value: 25,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true,
        scope: 'item'
      });
      await context.db('contract_line_discounts').insert({
        tenant: context.tenantId,
        discount_id: itemScopedId,
        contract_line_id: contractLineId,
        client_contract_id: clientContractId
      });

      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      const invoice = await generateInvoiceForCycle(billingCycleId);
      expect(invoice).not.toBeNull();
      const charges = await context.db('invoice_charges')
        .where({ invoice_id: invoice!.invoice_id, tenant: context.tenantId })
        .select('net_amount', 'is_discount');
      expect(charges.filter((charge: { is_discount: boolean }) => charge.is_discount)).toEqual([]);
      const invoicedNet = charges.reduce(
        (sum: number, charge: { net_amount: number | string }) => sum + Number(charge.net_amount),
        0
      );
      expect(invoicedNet).toBe(90000);

      // Both policies survive the snapshot; shared settlement finds no charge
      // in either scope, so neither produces a simulated discount.
      const scenario = await snapshotContractToScenario(context.db, context.tenantId, {
        contractId,
        clientContractId
      });
      expect(scenario.discounts).toHaveLength(2);
      scenario.horizon = { start_date: '2023-01-01T00:00:00Z', period_count: 1 };
      const simulated = await simulateContractScenario(context.db, context.tenantId, scenario);
      expect(simulated.periods[0]!.lines.filter((line) => line.charge_type === 'discount')).toEqual([]);
      expect(simulated.periods[0]!.subtotal).toBe(invoicedNet);

      const values = await getContractMonthlyValuesByAssignment(
        context.db,
        context.tenantId,
        [clientContractId],
        '2023-01-15'
      );
      expect(values.get(clientContractId)!.monthlyValueCents).toBe(invoicedNet);
    });

    it.each([
      ['line percentage', 99000],
      ['contract fixed', 80000],
      ['overlapping priority', 81000],
      ['product service', 99000],
      ['legacy invoice', 90000],
      ['line discount ending mid-period', 99000],
      ['contract discount ending mid-period', 90000],
      ['contract discount starting mid-period', 90000],
      ['non-calendar expired schedule', 100000],
      ['non-calendar overlapping schedule', 180000],
    ] as const)('agrees invoice, simulator and MRR on %s', async (kind, expected) => {
      const anniversary = kind.startsWith('non-calendar');
      const start = anniversary ? '2023-01-15' : '2023-01-01';
      const end = anniversary ? '2023-02-15' : '2023-02-01';
      const { simulateContractScenario, snapshotContractToScenario } = await import('@ee/lib/billing/simulator');
      const contractId = await context.createEntity('contracts', {
        contract_name: 'Scoped Discount Parity', billing_frequency: 'monthly',
        is_active: true, owner_client_id: context.clientId, status: 'active',
      }, 'contract_id');
      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId, contract_id: contractId,
        start_date: start, end_date: null, is_active: true,
      }, 'client_contract_id');
      const lines: string[] = [];
      const services: string[] = [];
      for (const amount of [10000, 90000]) {
        const serviceId = await createTestService(context, {
          service_name: `Scope ${amount}`, billing_method: 'fixed', default_rate: amount, tax_region: 'US-NY',
        });
        const line = await createFixedPlanAssignment(context, serviceId, {
          contractId, clientContractId,
          planName: `Scope ${amount}`, billingFrequency: 'monthly', baseRateCents: amount,
          detailBaseRateCents: amount, quantity: 1, startDate: `${start}T00:00:00Z`, billingTiming: 'advance',
          cadenceOwner: anniversary ? 'contract' : 'client',
        });
        await attachPlanToContract({ ...line, contractId, clientContractId });
        if (kind === 'product service' && amount === 10000) {
          await context.db('service_catalog').where({ tenant: context.tenantId, service_id: serviceId }).update({ item_kind: 'product' });
        }
        await materializeRecurringServicePeriods(context, line.contractLineId);
        lines.push(line.contractLineId);
        services.push(serviceId);
      }
      const addDiscount = async (scope: string | null, type: string, value: number, priority: number, linked: string[]) => {
        const id = uuidv4();
        await context.db('discounts').insert({
          tenant: context.tenantId, discount_id: id, discount_name: kind, discount_type: type, value,
          scope, priority, scope_service_id: scope === 'service' ? services[0] : null,
          start_date: kind === 'contract discount starting mid-period' ? '2023-01-20' : '2023-01-01',
          end_date: kind.endsWith('ending mid-period') ? '2023-01-10' : null, is_active: true,
        });
        if (kind.startsWith('contract discount')) {
          await context.db('contract_discount_assignments').insert({
            tenant: context.tenantId, assignment_id: uuidv4(), client_contract_id: clientContractId, discount_id: id,
          });
          return;
        }
        for (const lineId of linked) await context.db('contract_line_discounts').insert({
          tenant: context.tenantId, client_contract_id: clientContractId, contract_line_id: lineId, discount_id: id,
        });
      };
      if (anniversary) await context.db('contract_pricing_schedules').insert({
        tenant: context.tenantId, schedule_id: uuidv4(), contract_id: contractId, custom_rate: 90000,
        effective_date: kind === 'non-calendar expired schedule' ? '2023-01-01' : '2023-02-10',
        end_date: kind === 'non-calendar expired schedule' ? '2023-01-10' : null,
      });
      else if (kind === 'contract fixed') await addDiscount('contract', 'fixed', 200, 1, [lines[0]]);
      else if (kind === 'legacy invoice') await addDiscount(null, 'percentage', 0.1, 1, [lines[0]]);
      else if (kind.startsWith('contract discount')) await addDiscount('contract', 'percentage', 0.1, 1, []);
      else if (kind === 'overlapping priority') {
        await addDiscount('contract', 'percentage', 0.1, 1, [lines[1]]);
        await addDiscount('line', 'percentage', 1, 2, [lines[0]]);
      } else if (kind === 'product service') await addDiscount('service', 'percentage', 0.1, 1, [lines[0]]);
      else await addDiscount('line', 'percentage', 0.1, 1, [lines[0]]);
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId, billing_cycle: 'monthly', effective_date: start,
        period_start_date: start, period_end_date: end,
      }, 'billing_cycle_id');
      const invoice = await generateInvoiceForCycle(billingCycleId);
      expect(invoice).not.toBeNull();
      const charges = await context.db('invoice_charges')
        .where({ tenant: context.tenantId, invoice_id: invoice!.invoice_id }).select('net_amount');
      const net = charges.reduce((sum: number, row: { net_amount: number | string }) => sum + Number(row.net_amount), 0);
      expect(net).toBe(expected);
      const scenario = await snapshotContractToScenario(context.db, context.tenantId, { contractId, clientContractId });
      if (kind === 'legacy invoice') expect(scenario.discounts?.[0].scope).toBeNull();
      scenario.horizon = { start_date: `${start}T00:00:00Z`, period_count: 1 };
      const simulated = await simulateContractScenario(context.db, context.tenantId, scenario);
      expect(simulated.periods[0]?.subtotal).toBe(net);
      const values = await getContractMonthlyValuesByAssignment(context.db, context.tenantId, [clientContractId], anniversary ? '2023-01-22' : '2023-01-15');
      expect(values.get(clientContractId)?.monthlyValueCents).toBe(net);
    });

    it('snapshots both recurring discount constructs in the evaluator units', async () => {
      // `discounts.value` means different things per type — a fraction for a
      // percentage, decimal currency for a fixed amount — and the scenario model
      // holds the evaluator's units (integer minor units for fixed). A raw
      // pass-through simulated a $50.00 discount as $0.50.
      const { snapshotContractToScenario } = await import('@ee/lib/billing/simulator');

      const serviceId = await createTestService(context, {
        service_name: 'Discount Units Service',
        billing_method: 'fixed',
        default_rate: 50000,
        tax_region: 'US-NY'
      });
      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Discount Units Plan',
        billingFrequency: 'monthly',
        baseRateCents: 50000,
        detailBaseRateCents: 50000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });
      const contractId = await context.createEntity('contracts', {
        contract_name: 'Discount Units Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');
      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');
      await attachPlanToContract({ contractId, clientContractId, contractLineId, clientContractLineId });

      const addDiscount = async (params: {
        name: string;
        value: number;
        contractLineId?: string;
      }): Promise<string> => {
        const discountId = uuidv4();
        await context.db('discounts').insert({
          discount_id: discountId,
          tenant: context.tenantId,
          discount_name: params.name,
          discount_type: 'fixed',
          value: params.value,
          start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
          end_date: null,
          is_active: true,
          scope: params.contractLineId ? 'line' : 'contract'
        });
        if (params.contractLineId) {
          await context.db('contract_line_discounts').insert({
            tenant: context.tenantId,
            discount_id: discountId,
            contract_line_id: params.contractLineId,
            client_contract_id: clientContractId
          });
        } else {
          await context.db('contract_discount_assignments').insert({
            tenant: context.tenantId,
            assignment_id: uuidv4(),
            discount_id: discountId,
            client_contract_id: clientContractId
          });
        }
        return discountId;
      };

      const lineDiscountId = await addDiscount({ name: 'Line credit', value: 50, contractLineId });
      const contractDiscountId = await addDiscount({ name: 'Contract credit', value: 25 });

      const scenario = await snapshotContractToScenario(context.db, context.tenantId, {
        contractId,
        clientContractId
      });

      expect(new Map((scenario.discounts ?? []).map((discount) => [
        discount.discount_id,
        { value: discount.value, keys: discount.contract_line_keys }
      ]))).toEqual(new Map([
        [lineDiscountId, { value: 5000, keys: [contractLineId] }],
        [contractDiscountId, { value: 2500, keys: [] }]
      ]));
    });

    it('agrees with the invoice when the schedule ends mid-period', async () => {
      // The engine selects a schedule that OVERLAPS the service period, so a
      // rate effective the 1st to the 10th is billed for all of January. A
      // value taken on the 22nd — after the schedule's end date, inside the
      // billed period — has to state the same figure.
      const serviceId = await createTestService(context, {
        service_name: 'Mid Period Parity Service',
        billing_method: 'fixed',
        default_rate: 10000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Mid Period Parity Plan',
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      const contractId = await context.createEntity('contracts', {
        contract_name: 'Mid Period Parity Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        contractLineId,
        clientContractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: createTestDateISO({ year: 2023, month: 1, day: 10 }),
        custom_rate: 15000,
        notes: 'Ends inside the billed period'
      });

      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      const result = await generateInvoiceForCycle(billingCycleId);
      expect(result).not.toBeNull();

      const fixedCharges = await context.db('invoice_charges')
        .where({ invoice_id: result!.invoice_id, tenant: context.tenantId })
        .select('net_amount');
      const invoicedFixedTotal = fixedCharges.reduce(
        (sum: number, charge: { net_amount: number | string }) => sum + Number(charge.net_amount),
        0
      );
      expect(invoicedFixedTotal).toBe(15000);

      const values = await getContractMonthlyFixedValuesByContract(
        context.db,
        context.tenantId,
        [contractId],
        '2023-01-22'
      );

      expect(values.get(contractId)!.monthlyValueCents).toBe(invoicedFixedTotal);
    });

    it('agrees with the invoice: a schedule adds nothing when the line has no fixed bundle part', async () => {
      // A Fixed line whose only member is a product has no plan-level base rate,
      // so computeFixedCharges returns no fixed charge and the schedule rate
      // never reaches an invoice. The valuation has to agree: it may not invent
      // the scheduled fee (observed on a live contract whose simulator showed no
      // fixed charge while the overview MRR showed the schedule).
      const serviceId = await createTestService(context, {
        service_name: 'Catalog Product',
        billing_method: 'fixed',
        default_rate: 200,
        tax_region: 'US-NY'
      });
      await context.db('service_catalog')
        .where({ tenant: context.tenantId, service_id: serviceId })
        .update({ item_kind: 'product' });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Product Only Plan',
        billingFrequency: 'monthly',
        baseRateCents: 0,
        detailBaseRateCents: 0,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });
      // The wizard shape of a product line: no line rate, a placeholder 0 base.
      await context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_line_id: contractLineId })
        .update({ custom_rate: null, rate_provenance: 'inherited' });

      const contractId = await context.createEntity('contracts', {
        contract_name: 'Product Only Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        contractLineId,
        clientContractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        custom_rate: 20000,
        notes: 'Contract-wide increase'
      });

      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      const result = await generateInvoiceForCycle(billingCycleId);

      const charges = result
        ? await context.db('invoice_charges')
            .where({ invoice_id: result.invoice_id, tenant: context.tenantId })
            .select('net_amount')
        : [];
      // The engine never bills the scheduled rate for this line shape.
      expect(charges.map((charge: { net_amount: number | string }) => Number(charge.net_amount)))
        .not.toContain(20000);
      expect(result?.subtotal ?? 0).not.toBe(20000);

      const values = await getContractMonthlyFixedValuesByContract(
        context.db,
        context.tenantId,
        [contractId],
        '2023-01-15'
      );

      // And neither does the valuation.
      expect(values.get(contractId)?.monthlyValueCents ?? 0).not.toBe(20000);
    });

    it('should fall back to contract rate when no pricing schedule exists', async () => {
      // Arrange
      const serviceId = await createTestService(context, {
        service_name: 'Default Service',
        billing_method: 'fixed',
        default_rate: 10000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Default Plan',
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      const contractId = await context.createEntity('contracts', {
        contract_name: 'Default Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        contractLineId,
        clientContractLineId
      });

      // The fixture only materializes on request, and the schedule has to be
      // anchored on the contract the invoice will be read through.
      await materializeRecurringServicePeriods(context, contractLineId);

      // Create billing cycle (without pricing schedule)
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      // Act
      const result = await generateInvoiceForCycle(billingCycleId);

      // Assert - Should use contract rate since no pricing schedule
      expect(result).not.toBeNull();
      expect(result!.subtotal).toBe(10000); // Should use base rate

      const invoiceItems = await context.db('invoice_charges')
        .where('invoice_id', result!.invoice_id)
        .select('*');

      expect(invoiceItems).toHaveLength(1);
      expect(parseInt(invoiceItems[0].net_amount)).toBe(10000);
    });

    it('should apply correct pricing schedule for specific billing period', async () => {
      // Arrange - Create service
      const serviceId = await createTestService(context, {
        service_name: 'Rate Changing Service',
        billing_method: 'fixed',
        default_rate: 10000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Flexible Rate Plan',
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      // Create contract with two pricing schedules
      const contractId = await context.createEntity('contracts', {
        contract_name: 'Multi-Rate Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        clientContractLineId,
        contractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      // Schedule 1: Jan-Feb @ $100/hour
      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: createTestDateISO({ year: 2023, month: 2, day: 28 }),
        custom_rate: 10000,
        notes: 'January rate'
      });

      // Schedule 2: Mar+ @ $150/hour
      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 3, day: 1 }),
        end_date: null,
        custom_rate: 15000,
        notes: 'Q1 rate increase'
      });

      // Create January billing cycle
      const januaryBillingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      // Create March billing cycle
      const marchBillingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 3, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 3, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 4, day: 1 })
      }, 'billing_cycle_id');

      // Act - Generate invoices for both periods
      const januaryInvoice = await generateInvoiceForCycle(januaryBillingCycleId);
      const marchInvoice = await generateInvoiceForCycle(marchBillingCycleId);

      // Assert - Both should succeed with different rates active
      expect(januaryInvoice).not.toBeNull();
      expect(marchInvoice).not.toBeNull();

      expect(januaryInvoice!.subtotal).toBe(10000);
      expect(marchInvoice!.subtotal).toBe(15000);

      const januaryItems = await context.db('invoice_charges')
        .where('invoice_id', januaryInvoice!.invoice_id)
        .select('*');
      const marchItems = await context.db('invoice_charges')
        .where('invoice_id', marchInvoice!.invoice_id)
        .select('*');

      expect(januaryItems).toHaveLength(1);
      expect(parseInt(januaryItems[0].net_amount)).toBe(10000);
      expect(marchItems).toHaveLength(1);
      expect(parseInt(marchItems[0].net_amount)).toBe(15000);
    });
  });

  describe('Pricing Schedule Edge Cases', () => {
    it('should handle null custom_rate in pricing schedule gracefully', async () => {
      // Arrange
      const serviceId = await createTestService(context, {
        service_name: 'Service with null rate',
        billing_method: 'fixed',
        default_rate: 10000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Null Rate Plan',
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      // Create contract with null rate pricing schedule
      const contractId = await context.createEntity('contracts', {
        contract_name: 'Null Rate Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        clientContractLineId,
        contractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      // Add pricing schedule with null rate
      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        custom_rate: null, // Null rate should be skipped
        notes: 'Placeholder schedule'
      });

      // Create billing cycle
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      // Act
      const result = await generateInvoiceForCycle(billingCycleId);

      // Assert - Should fall back to contract rate
      expect(result).not.toBeNull();
      expect(result!.subtotal).toBe(10000); // Falls back to base rate

      const invoiceItems = await context.db('invoice_charges')
        .where('invoice_id', result!.invoice_id)
        ;

      expect(invoiceItems).toHaveLength(1);
      expect(parseInt(invoiceItems[0].net_amount)).toBe(10000);
    });

    it('should handle expired pricing schedules correctly', async () => {
      // Arrange
      const serviceId = await createTestService(context, {
        service_name: 'Service with expired schedule',
        billing_method: 'fixed',
        default_rate: 10000,
        tax_region: 'US-NY'
      });

      const { contractLineId, clientContractLineId } = await createFixedPlanAssignment(context, serviceId, {
        planName: 'Expired Schedule Plan',
        billingFrequency: 'monthly',
        baseRateCents: 10000,
        detailBaseRateCents: 10000,
        quantity: 1,
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        billingTiming: 'advance'
      });

      // Create contract with expired pricing schedule
      const contractId = await context.createEntity('contracts', {
        contract_name: 'Expired Schedule Contract',
        billing_frequency: 'monthly',
        is_active: true,
        owner_client_id: context.clientId,
        status: 'active'
      }, 'contract_id');

      const clientContractId = await context.createEntity('client_contracts', {
        client_id: context.clientId,
        contract_id: contractId,
        start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        end_date: null,
        is_active: true
      }, 'client_contract_id');

      await attachPlanToContract({
        contractId,
        clientContractId,
        clientContractLineId,
        contractLineId
      });

      await materializeRecurringServicePeriods(context, contractLineId);

      // Add pricing schedule that expired before billing period
      await context.db('contract_pricing_schedules').insert({
        schedule_id: uuidv4(),
        contract_id: contractId,
        tenant: context.tenantId,
        effective_date: createTestDateISO({ year: 2022, month: 12, day: 1 }),
        end_date: createTestDateISO({ year: 2022, month: 12, day: 31 }), // Ended in Dec
        custom_rate: 20000 // Higher rate
      });

      // Create billing cycle for January (after schedule expires)
      const billingCycleId = await context.createEntity('client_billing_cycles', {
        client_id: context.clientId,
        billing_cycle: 'monthly',
        effective_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_start_date: createTestDateISO({ year: 2023, month: 1, day: 1 }),
        period_end_date: createTestDateISO({ year: 2023, month: 2, day: 1 })
      }, 'billing_cycle_id');

      // Act
      const result = await generateInvoiceForCycle(billingCycleId);

      // Assert - Should use base rate since schedule expired
      expect(result).not.toBeNull();
      expect(result!.subtotal).toBe(10000); // Uses base rate, not schedule rate

      const invoiceItems = await context.db('invoice_charges')
        .where('invoice_id', result!.invoice_id)
        ;

      expect(invoiceItems).toHaveLength(1);
      expect(parseInt(invoiceItems[0].net_amount)).toBe(10000);
    });
  });
});
