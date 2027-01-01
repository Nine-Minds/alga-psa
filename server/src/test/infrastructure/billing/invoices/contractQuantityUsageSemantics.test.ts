import { BillingEngine } from '@alga-psa/billing/lib/billing/billingEngine';
import { grantUserPermissions } from '../../../../../test-utils/rbacTestHelpers';
import {
  reconcileContractChangeAdjustmentsForInvoice,
  resolveContractChangeAdjustmentTargets,
  releaseOrphanedContractAdjustments,
} from '@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments';
import { getAvailableRecurringDueWork } from '@alga-psa/billing/actions/billingAndTax';
import { repairMissingRecurringServicePeriods, repairAllRecurringServicePeriodsForTenant } from '@alga-psa/billing/actions/recurringServicePeriodActions';
import { createCustomContractLine } from '@alga-psa/billing/actions/contractLinePresetActions';
import { getConfigurationWithDetails, updateConfiguration, deleteConfiguration } from '@alga-psa/billing/actions/contractLineServiceConfigurationActions';
import knexFactory from 'knex';
import { getContractOverview } from '@alga-psa/billing/actions/contractActions';
import * as invoiceService from '@alga-psa/billing/services/invoiceService';
import { getInvoiceForRendering } from '@alga-psa/billing/actions/invoiceQueries';
import * as tenantDbModule from '@alga-psa/db';
import { generateGroupedInvoicesAsRecurringBillingRun, generateInvoicesAsRecurringBillingRun } from '@alga-psa/billing/actions/recurringBillingRunActions';
import { updateContractLineService } from '@alga-psa/billing/actions/contractLineServiceActions';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import '../../../../../test-utils/nextApiMock';
import { setupCommonMocks, setMockUser, createMockUser } from '../../../../../test-utils/testMocks';
import { generateInvoiceForSelectionInput, previewGroupedInvoicesForSelectionInputs, previewRecurringRevisionInvoiceImpact, previewInvoice } from '@alga-psa/billing/actions/invoiceGeneration';
import {
  USAGE_CALCULATION_ERROR_MESSAGE_KEY,
  USAGE_PERIOD_TOTAL_STALE_MESSAGE_KEY,
  USAGE_RECORDS_MISSING_ACK_REQUIRED_MESSAGE_KEY,
  RECURRING_PRICING_STALE_MESSAGE_KEY,
} from '@alga-psa/billing/actions/invoiceGeneration.constants';
import { buildClientCadenceDueSelectionInput, buildContractCadenceDueSelectionInput } from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import {
  upsertUsagePeriodTotal,
  deleteUsagePeriodTotal,
  getUsagePeriodTotals,
} from '@alga-psa/billing/actions/usagePeriodTotalActions';
import { createUsageRecord, updateUsageRecord } from '@alga-psa/billing/actions/usageActions';
import {
  getEffectiveRecurringUnitPricing,
  scheduleUnitPricingRevision,
  scheduleRecurringUnitPricingRevision,
} from '@alga-psa/billing/actions/contractLineUnitPricingActions';
import { previewCatalogPriceChanges } from '@alga-psa/billing/lib/catalog/previewCatalogPriceChanges';
import { getNextContractServiceBoundary, setUsageMeasurementMode } from '@alga-psa/billing/actions/contractLineSemanticsActions';
import { deleteDraftInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { ContractLineServiceConfigurationService } from '@alga-psa/billing/services/contractLineServiceConfigurationService';
import { rejectBilledSeatBoundary, scheduleRecurringUnitRevisionInTransaction } from '@alga-psa/billing/lib/billing/seatRevisions';
import { v4 as uuidv4 } from 'uuid';
import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../../test-utils/testContext';
import { createTestDateISO } from '../../../../../test-utils/dateUtils';
import {
  setupClientTaxConfiguration,
  assignServiceTaxRate,
  assignContractLineToClient,
  createTestService,
  ensureClientPlanBundlesTable,
  updateCatalogPrice,
  unwrapInvoiceResult,
  materializeRecurringServicePeriods,
  generateInvoiceForCycle,
} from '../../../../../test-utils/billingTestHelpers';

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;

let mockedTenantId = '11111111-1111-1111-1111-111111111111';
let mockedUserId = 'mock-user-id';

vi.mock('@alga-psa/auth/rbac', () => ({hasPermission: vi.fn(async () => true)}));
vi.mock('@alga-psa/billing/lib/authHelpers', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrentUserAsync: async () => ({user_id: mockedUserId, tenant: mockedTenantId}),
  hasPermissionAsync: async () => true,
}));

vi.mock('@alga-psa/auth/withAuth', async () => {
  const { createAuthModuleMock } = await import('../../../../../test-utils/authModuleMock');
  return {withAuth: createAuthModuleMock().withAuth};
});

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});

vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: { capture: vi.fn(), identify: vi.fn(), trackPerformance: vi.fn(), getClient: () => null }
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

vi.mock('@alga-psa/workflows/persistence', () => ({ WorkflowEventModel: { create: vi.fn() } }));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/workflow-streams')>()),
  getRedisStreamClient: () => ({ publishEvent: vi.fn() }),
  toStreamEvent: (event: unknown) => event,
}));

vi.mock('server/src/lib/auth/rbac', () => ({ hasPermission: vi.fn(() => Promise.resolve(true)) }));

vi.mock('@alga-psa/users/actions', () => ({
  getCurrentUser: vi.fn(async () => ({
    user_id: mockedUserId,
    tenant: mockedTenantId,
    user_type: 'internal',
    roles: []
  }))
}));

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext
} = TestContext.createHelpers();

describe('Contract quantity & usage semantics — period totals and recurring seats', () => {
  let context: TestContext;

  async function ensureDefaultTaxConfiguration() {
    await setupClientTaxConfiguration(context, {
      regionCode: 'US-NY',
      regionName: 'New York',
      description: 'NY Tax',
      startDate: '2023-01-01T00:00:00.000Z',
      taxPercentage: 10
    });
    await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });
  }

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
      cleanupTables: [
        'usage_period_total_requests',
        'usage_measurement_revisions',
        'usage_period_totals',
        'contract_line_unit_pricing_revisions',
        'contract_line_unit_pricing_revision_history',
        'contract_recurring_unit_adjustments',
        'recurring_service_periods',
        'invoice_charges',
        'invoices',
        'usage_tracking',
        'bucket_usage',
        'time_entries',
        'client_billing_cycles',
        'client_contract_lines',
        'client_contracts',
        'contract_line_service_rate_tiers',
        'contract_line_service_fixed_config',
        'contract_line_service_usage_config',
        'contract_line_service_configuration',
        'contract_line_services',
        'service_catalog',
        'contract_lines',
        'contracts',
        'tax_rates',
        'tax_regions',
        'client_tax_settings',
        'client_tax_rates',
        'next_number'
      ],
      clientName: 'Quantity & Usage Semantics Client',
      userType: 'internal'
    });

    const mockContext = setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });
    mockedTenantId = mockContext.tenantId;
    mockedUserId = mockContext.userId;

    await ensureDefaultTaxConfiguration();
    await ensureClientPlanBundlesTable(context);
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    await grantUserPermissions(context.db, context.tenantId, context.userId,
      ['create', 'read', 'update', 'delete'].map((action) => ({ resource: 'billing', action })),
    );
    const mockContext = setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });
    mockedTenantId = mockContext.tenantId;
    mockedUserId = mockContext.userId;

    await context.db('next_number').insert({
      tenant: context.tenantId,
      entity_type: 'INVOICE',
      prefix: 'INV-',
      last_number: 0,
      initial_value: 1,
      padding_length: 6
    });
    await ensureDefaultTaxConfiguration();
    await ensureClientPlanBundlesTable(context);
  }, 60000);

  afterEach(async () => {
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 30000);

  const JAN_PERIOD = { period_start: '2023-01-01', period_end: '2023-01-31' };

  /**
   * A monthly Usage line whose January service period is invoiced by a
   * February invoice window (usage lines default to arrears; this mirrors
   * usageRecordDrivenBilling.test.ts).
   */
  async function setupUsageLine(options: {
    serviceName?: string;
    minimumUsage?: number;
    measurementMode?: 'additive' | 'period_total';
    defaultRateCents?: number;
  } = {}) {
    const serviceId = await createTestService(context, {
      service_name: options.serviceName ?? 'Usage Service',
      billing_method: 'usage',
      default_rate: options.defaultRateCents ?? 1000,
      unit_of_measure: 'unit',
      tax_region: 'US-NY'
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

    await context.db('contract_line_service_usage_config').insert({
      config_id: configId,
      tenant: context.tenantId,
      unit_of_measure: 'unit',
      enable_tiered_pricing: false,
      minimum_usage: options.minimumUsage ?? 0,
      measurement_mode: options.measurementMode ?? 'additive',
      base_rate: options.defaultRateCents ?? 1000
    });

    await context.db('contract_line_services').insert({
      contract_line_id: contractLineId,
      service_id: serviceId,
      tenant: context.tenantId
    });

    const assignment = await assignContractLineToClient(context, contractLineId, {
      startDate: createTestDateISO({ year: 2023, month: 1, day: 1 })
    });

    const billingCycleId = await setupInvoiceCycle(2023, 2, 1);

    return { serviceId, contractLineId, configId, billingCycleId, ...assignment };
  }

  describe('pre-effective recurring gaps deploy mitigation', () => {
    const dateOnly = (value: unknown) => new Date(value as string).toISOString().slice(0, 10);

    async function setupSeptemberLedger(boundaryKind: 'billed' | 'draft') {
      const setup = await setupUsageLine();
      await context.db('recurring_service_periods').where({tenant: context.tenantId}).delete();
      await context.db('client_billing_cycles').where({tenant: context.tenantId}).delete();
      await context.db('client_contracts').where({tenant: context.tenantId, contract_id: setup.contractId})
        .update({start_date: '2026-09-01', is_active: true});
      await context.db('clients').where({tenant: context.tenantId, client_id: context.clientId}).update({billing_cycle: 'monthly'});
      for (const month of [9, 10, 11, 12]) await setupInvoiceCycle(2026, month, 1);
      const draftInvoiceId = boundaryKind === 'draft' ? uuidv4() : null;
      if (draftInvoiceId) await context.db('invoices').insert({
        tenant: context.tenantId, invoice_id: draftInvoiceId, client_id: context.clientId,
        invoice_number: `SYNTHETIC-${uuidv4()}`, invoice_date: '2026-09-05', due_date: '2026-10-05',
        total_amount: 0, status: 'draft', subtotal: 0, tax: 0, is_manual: false,
        is_prepayment: false, currency_code: 'USD', tax_source: 'internal',
      });
      // A draft consumes the obligation: its ledger lifecycle is already billed.
      await context.db('recurring_service_periods').insert({
        tenant: context.tenantId, record_id: uuidv4(),
        schedule_key: `schedule:${context.tenantId}:${setup.contractLineId}:client:arrears`,
        period_key: 'period:2026-09-01:2026-10-01', revision: 1,
        obligation_id: setup.contractLineId, charge_family: 'usage',
        cadence_owner: 'client', due_position: 'arrears', lifecycle_state: 'billed',
        service_period_start: '2026-09-01', service_period_end: '2026-10-01',
        invoice_window_start: '2026-10-01', invoice_window_end: '2026-11-01',
        invoice_charge_detail_id: boundaryKind === 'draft' ? uuidv4() : null,
        invoice_id: draftInvoiceId,
        invoice_charge_id: boundaryKind === 'draft' ? uuidv4() : null,
        invoice_linked_at: boundaryKind === 'draft' ? new Date() : null,
        provenance_kind: 'generated', source_rule_version: 'synthetic-september-ledger', reason_code: 'initial_materialization',
        created_at: new Date(), updated_at: new Date(),
      });
      const lines: string[] = [];
      for (const type of ['Fixed', 'Usage'] as const) {
        const lineId = await createCustomContractLine(setup.contractId, {
          contract_line_name: `September ${type}`, contract_line_type: type, billing_frequency: 'monthly',
          cadence_owner: 'client', billing_timing: 'arrears',
          services: [{service_id: setup.serviceId, custom_rate: 1000,
            ...(type === 'Fixed' ? {pricing_basis: 'unit' as const, quantity: 10} : {measurement_mode: 'period_total' as const})}],
          base_rate: null,
        });
        expect(typeof lineId).toBe('string');
        lines.push(lineId as string);
      }
      return lines;
    }

    async function discover() {
      const result = await getAvailableRecurringDueWork({pageSize: 100, dateRange: {from: '2026-09-01', to: '2026-12-31'}});
      if ('permissionError' in result) throw new Error(JSON.stringify(result));
      return result;
    }
    async function periods(lines: string[]) {
      return context.db('recurring_service_periods').where({tenant: context.tenantId}).whereIn('obligation_id', lines)
        .whereNotIn('lifecycle_state', ['superseded', 'archived']).orderBy('service_period_start');
    }

    it.each(['billed', 'draft'] as const)('does not discover September gaps for Fixed/unit and Usage/period-total with a %s boundary', async boundaryKind => {
      const lines = await setupSeptemberLedger(boundaryKind);
      for (const line of lines) expect(dateOnly((await periods([line]))[0].service_period_start)).toBe('2026-10-01');
      const result = await discover();
      expect(result.materializationGaps.filter(gap => lines.some(line => gap.scheduleKey.includes(line)))).toEqual([]);
      const members = result.invoiceCandidates.flatMap(candidate => candidate.members)
        .filter(member => lines.some(line => member.scheduleKey?.includes(line)));
      for (const line of lines) {
        expect(members.filter(member => member.scheduleKey?.includes(line) && dateOnly(member.servicePeriodStart) === '2026-10-01')).toHaveLength(1);
      }
      expect(await discover()).toEqual(result);
      expect(await context.db('usage_period_totals').where({tenant: context.tenantId})).toHaveLength(0);
      expect(await context.db('usage_tracking').where({tenant: context.tenantId})).toHaveLength(0);
    });

    it.each(['individual', 'bulk'] as const)('%s repair rejects pre-effective September implicitly and heals eligible October exactly once', async repairKind => {
      const lines = await setupSeptemberLedger('draft');
      const before = await periods(lines);
      const invoicesBefore = await context.db('invoices').where({tenant: context.tenantId});
      const repair = async () => {
        if (repairKind === 'bulk') return repairAllRecurringServicePeriodsForTenant();
        for (const line of lines) {
          // A stale September warning submits this same schedule key; the action
          // must resolve its current eligibility rather than trusting that warning.
          await repairMissingRecurringServicePeriods(`schedule:${context.tenantId}:${line}:client:arrears`);
        }
      };
      await repair();
      expect(await periods(lines)).toEqual(before);
      await context.db('recurring_service_periods').where({tenant: context.tenantId, service_period_start: '2026-10-01'})
        .whereIn('obligation_id', lines).delete();
      const missing = (await discover()).materializationGaps.filter(gap => lines.some(line => gap.scheduleKey.includes(line)));
      expect(missing).toHaveLength(2);
      expect(missing.every(gap => dateOnly(gap.servicePeriodStart) === '2026-10-01')).toBe(true);
      await repair();
      const repaired = await periods(lines);
      expect(repaired.filter(row => dateOnly(row.service_period_start) === '2026-09-01')).toHaveLength(0);
      expect(repaired.filter(row => dateOnly(row.service_period_start) === '2026-10-01')).toHaveLength(2);
      expect(new Set(repaired.map(row => `${row.schedule_key}:${row.period_key}`)).size).toBe(repaired.length);
      const ready = await discover();
      expect(ready.materializationGaps.filter(gap => lines.some(line => gap.scheduleKey.includes(line)))).toEqual([]);
      await repair();
      expect(await periods(lines)).toEqual(repaired);
      expect(await discover()).toEqual(ready);
      expect(await context.db('invoices').where({tenant: context.tenantId})).toEqual(invoicesBefore);
    });
  });

  describe('active custom-line UI persistence boundary', () => {
    it.each(['additive', 'period_total'] as const)('persists %s measurement, minimum and tier rates through the custom-line creation action', async measurementMode => {
      const setup = await setupUsageLine();
      const lineId = await createCustomContractLine(setup.contractId, {
        contract_line_name: 'Explicit usage intent', contract_line_type: 'Usage', billing_frequency: 'monthly',
        services: [{ service_id: setup.serviceId, custom_rate: 8525, unit_of_measure: 'seat',
          measurement_mode: measurementMode, minimum_usage: 5, enable_tiered_pricing: true,
          rate_tiers: [{ min_quantity: 0, max_quantity: null, rate: 7500 }] }],
      });
      expect(typeof lineId).toBe('string');
      const config = await context.db('contract_line_service_configuration').where({tenant: context.tenantId, contract_line_id: lineId}).first();
      const usage = await context.db('contract_line_service_usage_config').where({tenant: context.tenantId, config_id: config.config_id}).first();
      expect(config.quantity).toBeNull();
      expect(usage).toMatchObject({measurement_mode: measurementMode, minimum_usage: 5, enable_tiered_pricing: true, unit_of_measure: 'seat'});
      expect(Number(usage.base_rate)).toBe(8525);
      const tiers = await context.db('contract_line_service_rate_tiers').where({tenant: context.tenantId, config_id: config.config_id});
      expect(tiers).toHaveLength(1);
      expect(Number(tiers[0].rate)).toBe(7500);
      expect(tiers[0].max_quantity).toBeNull();
      expect(await context.db('usage_tracking').where({tenant: context.tenantId})).toHaveLength(0);
      expect(await context.db('usage_period_totals').where({tenant: context.tenantId})).toHaveLength(0);
    });

    it.each([10, 0])('persists recurring unit pricing and quantity %s without creating usage or invoices', async quantity => {
      const setup = await setupUsageLine();
      const lineId = await createCustomContractLine(setup.contractId, {
        contract_line_name: 'Recurring seats', contract_line_type: 'Fixed', billing_frequency: 'monthly',
        services: [{service_id: setup.serviceId, pricing_basis: 'unit', quantity, custom_rate: 10025}],
        base_rate: null,
      });
      expect(typeof lineId).toBe('string');
      const config = await context.db('contract_line_service_configuration').where({tenant: context.tenantId, contract_line_id: lineId}).first();
      const fixed = await context.db('contract_line_service_fixed_config').where({tenant: context.tenantId, config_id: config.config_id}).first();
      expect(Number(config.quantity)).toBe(quantity);
      expect(fixed.pricing_basis).toBe('unit');
      expect(Number(fixed.base_rate)).toBe(10025);
      expect(await context.db('invoices').where({tenant: context.tenantId})).toHaveLength(0);
    });

    it('rejects invalid recurring unit pricing before creating a line', async () => {
      const setup = await setupUsageLine();
      const before = await context.db('contract_lines').where({tenant: context.tenantId});
      const result = await createCustomContractLine(setup.contractId, {
        contract_line_name: 'Invalid seats', contract_line_type: 'Fixed', billing_frequency: 'monthly',
        services: [{service_id: setup.serviceId, pricing_basis: 'unit', quantity: -1, custom_rate: 10000}],
      });
      expect(result).toHaveProperty('actionError');
      expect(await context.db('contract_lines').where({tenant: context.tenantId})).toHaveLength(before.length);
    });

    it('the active editor action schedules mode and pricing together and keeps the previous period unchanged', async () => {
      const setup = await setupUsageLine({measurementMode: 'additive', minimumUsage: 2});
      await setupInvoiceCycle(2023, 3, 1);
      expect(await updateConfiguration(setup.configId, {custom_rate: 2000}, {
        measurement_mode: 'period_total', minimum_usage: 7, base_rate: 2000,
        enable_tiered_pricing: true, unit_of_measure: 'seat', effective_period_start: '2023-02-01',
      }, [{min_quantity: 0, max_quantity: undefined, rate: 1500}])).toBe(true);
      const january: any = await getConfigurationWithDetails(setup.configId, '2023-01-01');
      const february: any = await getConfigurationWithDetails(setup.configId, '2023-02-01');
      expect(january.typeConfig).toMatchObject({measurement_mode: 'additive', minimum_usage: 2});
      expect(Number(january.typeConfig.base_rate)).toBe(1000);
      expect(february.typeConfig).toMatchObject({measurement_mode: 'period_total', minimum_usage: 7, base_rate: 2000, enable_tiered_pricing: true});
      expect(Number(february.rateTiers[0].rate)).toBe(1500);
      expect(await context.db('invoices').where({tenant: context.tenantId})).toHaveLength(0);
    });
  });

  async function setupInvoiceCycle(year: number, month: number, day: number) {
    const endDate = new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
    const billingCycleId = await context.createEntity('client_billing_cycles', {
      client_id: context.clientId,
      billing_cycle: 'monthly',
      effective_date: createTestDateISO({ year, month, day }),
      period_start_date: createTestDateISO({ year, month, day }),
      period_end_date: endDate
    }, 'billing_cycle_id');
    return billingCycleId;
  }

  function totalsTable() {
    return context.db('usage_period_totals');
  }

  describe('draft review mitigation production paths', () => {
    const reportInput = (setup: Awaited<ReturnType<typeof setupUsageLine>>, quantity = 10) => ({
      client_id: context.clientId, client_contract_line_id: setup.contractLineId,
      service_id: setup.serviceId, config_id: setup.configId, ...JAN_PERIOD, quantity, request_id: uuidv4(),
    });
    const currentPreview = async (setup: Awaited<ReturnType<typeof setupUsageLine>>) => {
      const preview = await previewInvoice(setup.billingCycleId);
      if (!preview.success) throw new Error(JSON.stringify(preview));
      expect(preview.expectedUsagePeriodTotals?.[0]).toMatchObject({periodTotalId: expect.any(String), billingInputsHash: expect.any(String)});
      return preview.expectedUsagePeriodTotals!;
    };
    it('quantity-only additive correction preserves canonical stored date', async () => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      const created: any = await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId,
        contract_line_id: setup.contractLineId, usage_date: '2023-01-10', quantity: 4, request_id: uuidv4()});
      expect(created).toHaveProperty('usage_id');
      const stored = await context.db('usage_tracking').where({tenant: context.tenantId, usage_id: created.usage_id}).first();
      expect(stored.usage_date).toBeInstanceOf(Date);
      const updated = await updateUsageRecord({usage_id: created.usage_id, quantity: 5});
      expect(updated).not.toHaveProperty('actionError');
      if ('actionError' in updated) throw new Error(JSON.stringify(updated));
      expect(Number(updated.quantity)).toBe(5);
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(5000);
    });
    it.each([false, true])('later mode-only transition preserves prior effective rate (legacy null snapshot: %s)', async (legacyNull) => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      await setupInvoiceCycle(2023, 3, 1);
      const aprilCycle = await setupInvoiceCycle(2023, 4, 1);
      expect(await updateContractLineService(setup.contractLineId, setup.serviceId, { customRate: 2000, typeConfig: {
        measurement_mode: 'period_total', effective_period_start: '2023-02-01', base_rate: 2000,
      }})).toBe(true);
      expect(await setUsageMeasurementMode({config_id: setup.configId, contract_line_id: setup.contractLineId,
        service_id: setup.serviceId, measurement_mode: 'additive', effective_period_start: '2023-03-01'}))
        .toMatchObject({measurement_mode: 'additive'});
      if (legacyNull) {
        // Existing mode-only revisions from before this repair have no price snapshot.
        await context.db('usage_measurement_revisions').where({tenant: context.tenantId,
          config_id: setup.configId, effective_period_start: '2023-03-01'}).update({pricing: null});
      }
      expect(await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId,
        contract_line_id: setup.contractLineId, usage_date: '2023-03-10', quantity: 4, request_id: uuidv4()})).toHaveProperty('usage_id');
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(aprilCycle)).subtotal).toBe(8000);
    });
    it('same-mode dated pricing edit retains earlier period price', async () => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      const marchCycle = await setupInvoiceCycle(2023, 3, 1);
      expect(await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId,
        contract_line_id: setup.contractLineId, usage_date: '2023-01-10', quantity: 4, request_id: uuidv4()})).toHaveProperty('usage_id');
      expect(await updateContractLineService(setup.contractLineId, setup.serviceId, { customRate: 2000, typeConfig: {
        measurement_mode: 'additive', effective_period_start: '2023-02-01', base_rate: 2000,
      }})).toBe(true);
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(4000);
      expect(await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId,
        contract_line_id: setup.contractLineId, usage_date: '2023-02-10', quantity: 4, request_id: uuidv4()})).toHaveProperty('usage_id');
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(marchCycle)).subtotal).toBe(8000);
      const baseline = await context.db('contract_line_service_usage_config').where({tenant: context.tenantId, config_id: setup.configId}).first();
      expect(Number(baseline.base_rate)).toBe(1000);
    });


    it.each(['mode-only', 'partial-edit'] as const)('%s transition inherits effective minimums, prices and tiers at its boundary', async (edit) => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      await setupInvoiceCycle(2023, 3, 1);
      const aprilCycle = await setupInvoiceCycle(2023, 4, 1);
      const tiers = [{tenant: context.tenantId, config_id: setup.configId, tier_id: uuidv4(),
        min_quantity: 1, rate: 3000, created_at: new Date(), updated_at: new Date()}];
      expect(await updateContractLineService(setup.contractLineId, setup.serviceId, {customRate: 2000, typeConfig: {
        measurement_mode: 'period_total', effective_period_start: '2023-02-01', base_rate: 2000,
        minimum_usage: 6, enable_tiered_pricing: true, unit_of_measure: 'seat',
      }}, tiers)).toBe(true);
      // A later scheduled price must not leak backwards into the March change.
      expect(await updateContractLineService(setup.contractLineId, setup.serviceId, {customRate: 9000, typeConfig: {
        effective_period_start: '2023-04-01', minimum_usage: 20,
      }})).toBe(true);
      if (edit === 'mode-only') {
        expect(await setUsageMeasurementMode({config_id: setup.configId, contract_line_id: setup.contractLineId,
          service_id: setup.serviceId, measurement_mode: 'additive', effective_period_start: '2023-03-01'}))
          .toMatchObject({measurement_mode: 'additive'});
      } else {
        expect(await updateContractLineService(setup.contractLineId, setup.serviceId, {typeConfig: {
          measurement_mode: 'additive', effective_period_start: '2023-03-01', unit_of_measure: 'item',
        }})).toBe(true);
      }
      const revision = await context.db('usage_measurement_revisions').where({tenant: context.tenantId,
        config_id: setup.configId, effective_period_start: '2023-03-01'}).first();
      expect(revision.pricing).toMatchObject({baseConfig: {custom_rate: 2000}, typeConfig: {
        base_rate: 2000, minimum_usage: 6, enable_tiered_pricing: true,
        unit_of_measure: edit === 'mode-only' ? 'seat' : 'item',
      }, rateTiers: [{min_quantity: 1, rate: 3000}]});
      expect(await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId,
        contract_line_id: setup.contractLineId, usage_date: '2023-03-10', quantity: 4, request_id: uuidv4()})).toHaveProperty('usage_id');
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(aprilCycle)).subtotal).toBe(18000);
    });

    it('partial dated pricing permits explicit zero, false, null and empty tiers', async () => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      await setupInvoiceCycle(2023, 3, 1);
      const aprilCycle = await setupInvoiceCycle(2023, 4, 1);
      expect(await updateContractLineService(setup.contractLineId, setup.serviceId, {customRate: 2000, typeConfig: {
        measurement_mode: 'period_total', effective_period_start: '2023-02-01', base_rate: 2000,
        minimum_usage: 6, enable_tiered_pricing: true,
      }}, [{tenant: context.tenantId, config_id: setup.configId, tier_id: uuidv4(), min_quantity: 1, rate: 3000, created_at: new Date(), updated_at: new Date()}])).toBe(true);
      expect(await updateContractLineService(setup.contractLineId, setup.serviceId, {customRate: null, typeConfig: {
        measurement_mode: 'additive', effective_period_start: '2023-03-01', minimum_usage: 0,
        enable_tiered_pricing: false, base_rate: null,
      }}, [])).toBe(true);
      const revision = await context.db('usage_measurement_revisions').where({tenant: context.tenantId,
        config_id: setup.configId, effective_period_start: '2023-03-01'}).first();
      expect(revision.pricing).toMatchObject({baseConfig: {custom_rate: null}, typeConfig: {
        base_rate: null, minimum_usage: 0, enable_tiered_pricing: false,
      }, rateTiers: []});
      expect(await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId,
        contract_line_id: setup.contractLineId, usage_date: '2023-03-10', quantity: 4, request_id: uuidv4()})).toHaveProperty('usage_id');
      // Cleared prices fall back to the 1000-cent catalog rate, with no minimum.
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(aprilCycle)).subtotal).toBe(4000);
    });

    it('deleting a pre-history report must retain its consumed request id', async () => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      const input = reportInput(setup);
      const first: any = await upsertUsagePeriodTotal(input);
      expect(first).toHaveProperty('total');
      // Simulate an existing report created before the request-history migration.
      await context.db('usage_period_total_requests').where({tenant: context.tenantId, request_id: input.request_id}).delete();
      expect(await deleteUsagePeriodTotal({period_total_id: first.total.period_total_id, expected_revision: 1})).toBeUndefined();
      expect(await upsertUsagePeriodTotal(input)).toHaveProperty('actionError');
      expect(await totalsTable().where({tenant: context.tenantId})).toHaveLength(0);
      expect(await upsertUsagePeriodTotal({...input, quantity: input.quantity + 1})).toHaveProperty('actionError');
      const preview = await previewInvoice(setup.billingCycleId);
      expect(preview).toMatchObject({success: false, code: 'USAGE_RECORDS_MISSING'});
      expect(await generateInvoiceForCycle(setup.billingCycleId)).toHaveProperty('actionError');
      expect(await context.db('invoices').where({tenant: context.tenantId})).toHaveLength(0);
    });

    it('historical replay A after B, changed request reuse and stale deletion never restore or remove B', async () => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      const a = reportInput(setup);
      const first: any = await upsertUsagePeriodTotal(a);
      const b = {...a, quantity: 12, request_id: uuidv4(), expected_revision: 1};
      await upsertUsagePeriodTotal(b);
      const replay: any = await upsertUsagePeriodTotal(a);
      expect(replay.total.quantity).toBe(12);
      expect(await upsertUsagePeriodTotal({...a, quantity: 30})).toHaveProperty('actionError');
      expect(await deleteUsagePeriodTotal({period_total_id: first.total.period_total_id, expected_revision: 1})).toHaveProperty('actionError');
      expect(await upsertUsagePeriodTotal({...b, request_id: uuidv4(), expected_revision: 1})).toHaveProperty('actionError');
      expect(await totalsTable().where({tenant: context.tenantId}).first()).toMatchObject({quantity: 12, revision: 2});
      expect(await context.db('usage_period_total_requests').where({tenant: context.tenantId})).toHaveLength(2);
    });
    it.each(['replacement', 'rate', 'same-amount-config'].flatMap(reason => [false, true].map(grouped => ({reason, grouped}))))('automatic submission refuses stale $reason preview (grouped=$grouped) and persists no invoice', async ({reason, grouped}) => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      const written: any = await upsertUsagePeriodTotal(reportInput(setup));
      const expectedUsagePeriodTotals = await currentPreview(setup);
      if (reason === 'replacement') {
        await deleteUsagePeriodTotal({period_total_id: written.total.period_total_id, expected_revision: 1});
        await upsertUsagePeriodTotal(reportInput(setup));
      } else {
        await context.db('contract_line_service_usage_config').where({tenant: context.tenantId, config_id: setup.configId})
          .update(reason === 'rate' ? {base_rate: 2000} : {minimum_usage: 1});
      }
      const persisted = await context.db('recurring_service_periods').where({tenant: context.tenantId, obligation_id: setup.contractLineId}).first();
      const selectorInput = buildClientCadenceDueSelectionInput({clientId: context.clientId,
        scheduleKey: persisted.schedule_key, periodKey: persisted.period_key, windowStart: '2023-02-01', windowEnd: '2023-03-01'});
      const result: any = grouped ? await generateGroupedInvoicesAsRecurringBillingRun({groupedTargets: [{groupKey: 'reviewed-group', selectorInputs: [selectorInput], billingCycleId: setup.billingCycleId, expectedUsagePeriodTotals}]}) : await generateInvoicesAsRecurringBillingRun({targets: [{selectorInput, executionWindow: selectorInput.executionWindow,
        billingCycleId: setup.billingCycleId, expectedUsagePeriodTotals}]});
      expect(result.failures?.[0]?.code).toBe('USAGE_PERIOD_TOTAL_STALE');
      expect(await context.db('invoices').where({tenant: context.tenantId})).toHaveLength(0);
      expect((await totalsTable().where({tenant: context.tenantId}).first()).lifecycle_state).toBe('recorded');
      // The first phrasing of this six-case matrix pays the suite's cold import
      // cost (~21s measured) and trips the suite's 20s global testTimeout
      // non-deterministically. Give just this matrix room; the other cases run
      // in a few seconds. Test-only, no product code involved.
    }, 120000);
    it('a newly reported previously absent service invalidates a mixed preview', async () => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      await upsertUsagePeriodTotal(reportInput(setup));
      const serviceId = await createTestService(context, {billing_method: 'usage', default_rate: 1000});
      const configId = uuidv4();
      await context.db('contract_line_services').insert({tenant: context.tenantId, contract_line_id: setup.contractLineId, service_id: serviceId});
      await context.db('contract_line_service_configuration').insert({tenant: context.tenantId, config_id: configId, contract_line_id: setup.contractLineId, service_id: serviceId, configuration_type: 'Usage'});
      await context.db('contract_line_service_usage_config').insert({tenant: context.tenantId, config_id: configId, measurement_mode: 'period_total', unit_of_measure: 'unit', base_rate: 1000});
      const preview = await previewInvoice(setup.billingCycleId);
      expect(preview.success).toBe(true);
      expect(preview.expectedUsagePeriodTotals).toHaveLength(2);
      expect(preview.expectedUsagePeriodTotals).toContainEqual(expect.objectContaining({serviceId, revision: 0}));
      await upsertUsagePeriodTotal({...reportInput(setup), config_id: configId, service_id: serviceId});
      expect(await generateInvoiceForCycle(setup.billingCycleId, {expectedUsagePeriodTotals: preview.expectedUsagePeriodTotals, acknowledgeUnreportedUsage: true}))
        .toMatchObject({messageKey: USAGE_PERIOD_TOTAL_STALE_MESSAGE_KEY});
      expect(await context.db('invoices').where({tenant: context.tenantId})).toHaveLength(0);
    });
    it('configuration writes wait until invoice consumption commits on independent connections', async () => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      await upsertUsagePeriodTotal(reportInput(setup));
      const connection = context.db.client.config.connection;
      await context.transaction!.commit();
      const pool = knexFactory({client: 'pg', connection, pool: {min: 0, max: 8}});
      const original = vi.mocked(tenantDbModule.createTenantKnex).getMockImplementation()!;
      vi.mocked(tenantDbModule.createTenantKnex).mockImplementation(async () => ({knex: pool, tenant: context.tenantId}));
      let release!: () => void;
      const gate = new Promise<void>(resolve => {release = resolve;});
      let reached!: () => void;
      const validated = new Promise<void>(resolve => {reached = resolve;});
      const persist = invoiceService.persistInvoiceCharges;
      const spy = vi.spyOn(invoiceService, 'persistInvoiceCharges').mockImplementation(async (...args) => { reached(); await gate; return persist(...args); });
      const pending: Promise<unknown>[] = [];
      try {
        const preview = await previewInvoice(setup.billingCycleId);
        const generation = generateInvoiceForCycle(setup.billingCycleId, {expectedUsagePeriodTotals: preview.expectedUsagePeriodTotals});
        pending.push(generation.catch(() => undefined));
        await Promise.race([validated, generation.then(() => { throw new Error('Generation finished before the persistence gate'); })]);
        let updated = false;
        const update = pool('contract_line_service_usage_config').where({tenant: context.tenantId, config_id: setup.configId}).update({base_rate: 2000}).then(() => {updated = true;});
        pending.push(update.catch(() => undefined));
        // Observe the database lock wait, not an arbitrary timing assertion.
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const state = await pool.raw("select 1 from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event_type='Lock' and query like '%contract_line_service_usage_config%' and query like 'update%' ");
          if (state.rows.length) {waiting = true; break;}
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(waiting).toBe(true);
        expect(updated).toBe(false);
        release();
        const invoice = unwrapInvoiceResult(await generation);
        await update;
        expect(invoice.subtotal).toBe(10000);
        expect(await pool('usage_period_totals').where({tenant: context.tenantId}).first()).toMatchObject({lifecycle_state: 'billed', invoice_id: invoice.invoice_id});
      } finally {
        release();
        // A failed lock assertion must not destroy a pool with generation or
        // configuration writes still in flight and hide the original failure.
        await Promise.all(pending);
        spy.mockRestore();
        vi.mocked(tenantDbModule.createTenantKnex).mockImplementation(original);
        await pool.destroy();
      }
    });
    it('rejects forged assignments and noncanonical periods, while preserving explicit zero and minimum', async () => {
      const setup = await setupUsageLine({measurementMode: 'period_total', minimumUsage: 5});
      const input = reportInput(setup, 0);
      for (const invalid of [{period_start: '2023-01-02'}, {period_end: '2023-02-01'}, {client_id: uuidv4()}, {service_id: uuidv4()}]) {
        expect(await upsertUsagePeriodTotal({...input, ...invalid})).toHaveProperty('actionError');
      }
      expect(await totalsTable().where({tenant: context.tenantId})).toHaveLength(0);
      const absent = await previewInvoice(setup.billingCycleId);
      expect(absent).toMatchObject({success: false, code: 'USAGE_RECORDS_MISSING'});
      await upsertUsagePeriodTotal(input);
      const preview = await previewInvoice(setup.billingCycleId);
      expect(preview.usageServicePeriodStatuses?.[0]).toMatchObject({quantity: 0, billable_quantity: 5, status: 'minimum_raised_zero'});
    });
    // Usage lines always bill in arrears; the authoring policy and the DB CHECK constraint reject 'advance'.
    it.each(['arrears'])('uses authoritative %s timing when accepting a reported service period', async timing => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      await context.db('contract_lines').where({tenant: context.tenantId, contract_line_id: setup.contractLineId}).update({billing_timing: timing});
      const canonical = JAN_PERIOD;
      expect(await upsertUsagePeriodTotal({...reportInput(setup), ...canonical})).toHaveProperty('total');
      expect(await upsertUsagePeriodTotal({...reportInput(setup), ...canonical, period_end: '2023-02-27'})).toHaveProperty('actionError');
    });
    it.each(['inactive-assignment', 'future-assignment', 'ended-assignment'])('rejects %s even when client dates look canonical', async reason => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      await context.db('client_contracts').where({tenant: context.tenantId, client_contract_id: setup.clientContractId})
        .update(reason === 'inactive-assignment' ? {is_active: false} : reason === 'future-assignment' ? {start_date: '2023-02-01'} : {end_date: '2022-12-31'});
      expect(await upsertUsagePeriodTotal(reportInput(setup))).toHaveProperty('actionError');
      expect(await totalsTable().where({tenant: context.tenantId})).toHaveLength(0);
    });
    it('failed mode plus pricing edit rolls back all related state', async () => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId, contract_line_id: setup.contractLineId,
        quantity: 3, usage_date: '2023-01-10', request_id: uuidv4()});
      const result = await updateContractLineService(setup.contractLineId, setup.serviceId, { typeConfig: {
        measurement_mode: 'period_total', effective_period_start: '2023-01-01', base_rate: 9900,
      }}).catch(error => error);
      expect(result instanceof Error || 'actionError' in Object(result)).toBe(true);
      expect(await context.db('contract_line_service_usage_config').where({tenant: context.tenantId, config_id: setup.configId}).first())
        .toMatchObject({measurement_mode: 'additive', base_rate: '1000.00'});
      expect(await context.db('usage_measurement_revisions').where({tenant: context.tenantId})).toHaveLength(0);
    });
    it('all-error preview preserves calculation diagnostics and refuses generation', async () => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      await context.db('service_prices').where({tenant: context.tenantId, service_id: setup.serviceId}).delete();
      await context.db('contract_line_service_usage_config').where({tenant: context.tenantId, config_id: setup.configId}).update({base_rate: null});
      await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId, contract_line_id: setup.contractLineId,
        usage_date: '2023-01-10', quantity: 4, request_id: uuidv4()});
      const preview = await previewInvoice(setup.billingCycleId);
      expect(preview).toMatchObject({success: false, code: 'USAGE_CALCULATION_ERROR'});
      expect(preview.usageServicePeriodStatuses).toEqual([expect.objectContaining({service_id: setup.serviceId,
        service_period_start: '2023-01-01', service_period_end: '2023-01-31', status: 'calculation_error', quantity: 4})]);
      expect(await generateInvoiceForCycle(setup.billingCycleId)).toMatchObject({messageKey: USAGE_CALCULATION_ERROR_MESSAGE_KEY});
      expect(await context.db('invoices').where({tenant: context.tenantId})).toHaveLength(0);
    });
    it('a dated measurement transition preserves earlier additive interpretation and applies the new period mode only prospectively', async () => {
      const setup = await setupUsageLine({measurementMode: 'additive'});
      await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId, contract_line_id: setup.contractLineId,
        usage_date: '2023-01-10', quantity: 4, request_id: uuidv4()});
      const marchCycle = await setupInvoiceCycle(2023, 3, 1);
      expect(await setUsageMeasurementMode({config_id: setup.configId, contract_line_id: setup.contractLineId, service_id: setup.serviceId,
        measurement_mode: 'period_total', effective_period_start: '2023-02-01'})).toMatchObject({measurement_mode: 'period_total'});
      expect(await totalsTable().where({tenant: context.tenantId})).toHaveLength(0);
      expect(await upsertUsagePeriodTotal({...reportInput(setup, 12), period_start: '2023-02-01', period_end: '2023-02-28'})).toHaveProperty('total');
      expect(await createUsageRecord({client_id: context.clientId, service_id: setup.serviceId, contract_line_id: setup.contractLineId,
        usage_date: '2023-02-10', quantity: 3, request_id: uuidv4()})).toHaveProperty('actionError');
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(4000);
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(marchCycle)).subtotal).toBe(12000);
      const overview: any = await getContractOverview(setup.contractId);
      expect(overview.contractLines[0].services[0]).toMatchObject({measurement_mode: 'period_total', quantity: null});
      expect(await context.db('contract_line_service_usage_config').where({tenant: context.tenantId, config_id: setup.configId}).first())
        .toMatchObject({measurement_mode: 'additive'});
    });
    it('real independent PostgreSQL connections serialize creation, replacement and invoice consumption', async () => {
      const setup = await setupUsageLine({measurementMode: 'period_total'});
      const input = reportInput(setup);
      const connection = context.db.client.config.connection;
      await context.transaction!.commit();
      const pool = knexFactory({client: 'pg', connection, pool: {min: 0, max: 8}});
      const original = vi.mocked(tenantDbModule.createTenantKnex).getMockImplementation()!;
      vi.mocked(tenantDbModule.createTenantKnex).mockImplementation(async () => ({knex: pool, tenant: context.tenantId}));
      try {
        const [a, b]: any[] = await Promise.all([upsertUsagePeriodTotal(input), upsertUsagePeriodTotal({...input, request_id: uuidv4()})]);
        expect(a.total.period_total_id).toBe(b.total.period_total_id);
        const edits: any[] = await Promise.all([12, 14].map(quantity => upsertUsagePeriodTotal({...input, quantity, request_id: uuidv4(), expected_revision: 1})));
        expect(edits.filter(edit => edit.total)).toHaveLength(1);
        expect(edits.filter(edit => edit.actionError)).toHaveLength(1);
        const preview = await previewInvoice(setup.billingCycleId);
        if (!preview.success) throw new Error(JSON.stringify(preview));
        const results: any[] = await Promise.all([1, 2].map(() => generateInvoiceForCycle(setup.billingCycleId, {expectedUsagePeriodTotals: preview.expectedUsagePeriodTotals}).catch(error => error)));
        expect(results.filter(result => result?.invoice_id)).toHaveLength(1);
        expect(await pool('invoices').where({tenant: context.tenantId})).toHaveLength(1);
        expect(await pool('usage_period_totals').where({tenant: context.tenantId}).first()).toMatchObject({lifecycle_state: 'billed', revision: 2});
      } finally {
        vi.mocked(tenantDbModule.createTenantKnex).mockImplementation(original);
        await pool.destroy();
      }
    });
  });

  describe('period-total reports (R3 / F006–F009)', () => {
    it('bills one reported period total once and consumes exactly its revision', async () => {
      const { serviceId, contractLineId, configId, billingCycleId } = await setupUsageLine({
        measurementMode: 'period_total'
      });

      const created = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 10,
        request_id: uuidv4()
      });
      if ('actionError' in (created as object)) throw new Error(JSON.stringify(created));

      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
      expect(invoice).toMatchObject({ subtotal: 10000, tax: 1000, total_amount: 11000, status: 'draft' });

      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ quantity: 10, revision: 1, lifecycle_state: 'billed' });
      expect(rows[0].invoice_id).toBe(invoice.invoice_id);
    });

    it('replace 10 with 12 bills 12 once, never 22, and replays do not double bill', async () => {
      const { serviceId, contractLineId, configId, billingCycleId } = await setupUsageLine({
        measurementMode: 'period_total'
      });
      const requestId = uuidv4();

      const first = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 10,
        request_id: requestId
      });
      if ('actionError' in (first as object)) throw new Error(JSON.stringify(first));

      // Replay of the identical save returns the same row and adds nothing.
      const replay = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 10,
        request_id: requestId
      });
      if ('actionError' in (replay as object)) throw new Error(JSON.stringify(replay));
      expect((replay as any).total.quantity).toBe(10);

      // Reusing the request id with different content is rejected.
      const changedReplay = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 12,
        request_id: requestId
      });
      expect('actionError' in (changedReplay as object)).toBe(true);

      // Edit replaces: 10 → 12, one logical row only.
      const replaced = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 12,
        request_id: uuidv4(), expected_revision: 1
      });
      if ('actionError' in (replaced as object)) throw new Error(JSON.stringify(replaced));

      const rowsBefore = await totalsTable().where({ tenant: context.tenantId });
      expect(rowsBefore).toHaveLength(1);
      expect(rowsBefore[0]).toMatchObject({ quantity: 12, revision: 2, lifecycle_state: 'recorded' });

      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
      expect(invoice).toMatchObject({ subtotal: 12000, tax: 1200, total_amount: 13200 });

      const rowsAfter = await totalsTable().where({ tenant: context.tenantId });
      expect(rowsAfter).toHaveLength(1);
      expect(rowsAfter[0]).toMatchObject({ quantity: 12, revision: 2, lifecycle_state: 'billed' });

      // Re-generating the same window must not create a second charge.
      const second = await generateInvoiceForCycle(billingCycleId).catch((error: unknown) => error);
      expect(second === null || second instanceof Error || 'actionError' in (second ?? {})).toBe(true);
    });

    it('stale writers are rejected; competing revision updates do not silently overwrite', async () => {
      const { serviceId, contractLineId, configId } = await setupUsageLine({ measurementMode: 'period_total' });

      await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 10
      });

      // Writer A wins: revision 1 → 2.
      const winner = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 12,
        request_id: uuidv4(), expected_revision: 1
      });
      if ('actionError' in (winner as object)) throw new Error(JSON.stringify(winner));

      // Writer B still thinks revision 1 → rejected, not silently applied.
      const loser = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 99,
        request_id: uuidv4(), expected_revision: 1
      });
      expect('actionError' in (loser as object)).toBe(true);

      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows).toHaveLength(1);
      expect(rows[0].quantity).toBe(12);
    });

    it('simultaneous creates of the same period yield one logical total', async () => {
      const { serviceId, contractLineId, configId, billingCycleId } = await setupUsageLine({ measurementMode: 'period_total' });

      const [a, b] = await Promise.all([
        upsertUsagePeriodTotal({
          client_id: context.clientId,
          client_contract_line_id: contractLineId,
          service_id: serviceId,
          config_id: configId,
          period_start: JAN_PERIOD.period_start,
          period_end: JAN_PERIOD.period_end,
          quantity: 10,
          request_id: uuidv4()
        }),
        upsertUsagePeriodTotal({
          client_id: context.clientId,
          client_contract_line_id: contractLineId,
          service_id: serviceId,
          config_id: configId,
          period_start: JAN_PERIOD.period_start,
          period_end: JAN_PERIOD.period_end,
          quantity: 10,
          request_id: uuidv4()
        }),
      ]);
      for (const result of [a, b]) {
        expect('actionError' in (result as object)).toBe(false);
      }

      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows).toHaveLength(1);

      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
      expect(invoice.subtotal).toBe(10000);
    });

    it('a regenerated period identity cannot create a second total (key survives)', async () => {
      const { serviceId, contractLineId, configId } = await setupUsageLine({ measurementMode: 'period_total' });
      const requestId = uuidv4();
      await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 7,
        request_id: requestId
      });

      // Regeneration would re-run the same create: still one total.
      const again = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 7,
        request_id: requestId
      });
      expect('actionError' in (again as object)).toBe(false);
      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows).toHaveLength(1);
      expect(rows[0].quantity).toBe(7);
    });

    it('explicit zero is a valid report; an unreported next period carries no charge and no carry-forward', async () => {
      const { serviceId, contractLineId, configId, billingCycleId } = await setupUsageLine({
        measurementMode: 'period_total',
        minimumUsage: 0
      });

      // January: explicit zero report.
      const zero = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 0
      });
      if ('actionError' in (zero as object)) throw new Error(JSON.stringify(zero));

      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
      // Zero bills zero (no minimum). The report is consumed.
      expect(invoice.subtotal).toBe(0);

      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows[0].lifecycle_state).toBe('billed');
    });

    it('applies minimum/tier pricing once to the effective total', async () => {
      const { serviceId, contractLineId, configId, billingCycleId } = await setupUsageLine({
        measurementMode: 'period_total',
        minimumUsage: 5
      });

      const zero = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 0
      });
      if ('actionError' in (zero as object)) throw new Error(JSON.stringify(zero));

      // The floor applies once to the period total: 5 × $10.
      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
      expect(invoice).toMatchObject({ subtotal: 5000 });
    });

    it('an invoiced total cannot be edited, deleted, or recreated as another unbilled total', async () => {
      const { serviceId, contractLineId, configId, billingCycleId } = await setupUsageLine({ measurementMode: 'period_total' });
      await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 10
      });
      await generateInvoiceForCycle(billingCycleId);

      const edit = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 12
      });
      expect('actionError' in (edit as object)).toBe(true);

      const del = await deleteUsagePeriodTotal({ period_total_id: (await totalsTable().where({ tenant: context.tenantId }).first())!.period_total_id });
      expect('actionError' in (del as object)).toBe(true);

      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows[0]).toMatchObject({ quantity: 10, lifecycle_state: 'billed' });
    });

    it('negative / non-finite quantity is rejected', async () => {
      const { serviceId, contractLineId, configId } = await setupUsageLine({ measurementMode: 'period_total' });
      const result = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: -1
      });
      expect('actionError' in (result as object)).toBe(true);
    });

    it('an unreported period is reported as unreported, never an implicit zero', async () => {
      const { billingCycleId } = await setupUsageLine({ measurementMode: 'period_total' });
      const preview = await previewInvoice(billingCycleId);
      expect(preview.success).toBe(false);
      if (preview.success) throw new Error('unreachable');
      expect(preview.code).toBe('USAGE_RECORDS_MISSING');
    });
  });

  describe('mode guards and additive compatibility (R4 / F010–F011)', () => {
    it('additive entries are rejected for a period-total configuration', async () => {
      const { serviceId, contractLineId, configId } = await setupUsageLine({
        measurementMode: 'period_total',
        serviceName: 'PT Only Service'
      });
      const result = await createUsageRecord({
        client_id: context.clientId,
        service_id: serviceId,
        quantity: 3,
        usage_date: '2023-01-15',
        contract_line_id: contractLineId
      });
      expect('actionError' in (result as object)).toBe(true);

      const rows = await context.db('usage_tracking').where({ tenant: context.tenantId });
      expect(rows).toHaveLength(0);
      void configId;
    });

    it('separate additive entries still bill additively and keep per-entry semantics', async () => {
      const { serviceId, contractLineId, billingCycleId } = await setupUsageLine({
        measurementMode: 'additive',
        minimumUsage: 0
      });
      await createUsageRecord({ client_id: context.clientId, service_id: serviceId, quantity: 10, usage_date: '2023-01-10', contract_line_id: contractLineId });
      await createUsageRecord({ client_id: context.clientId, service_id: serviceId, quantity: 12, usage_date: '2023-01-12', contract_line_id: contractLineId });

      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
      expect(invoice).toMatchObject({ subtotal: 22000, tax: 2200, total_amount: 24200 });

      const rows = await context.db('usage_tracking').where({ tenant: context.tenantId });
      expect(rows).toHaveLength(2);
      expect(rows.every((row: any) => row.invoiced === true)).toBe(true);
    });

    it('converting a config with unbilled additive entries to period_total is blocked', async () => {
      const { serviceId, contractLineId, configId } = await setupUsageLine({ measurementMode: 'additive', minimumUsage: 0 });
      await createUsageRecord({ client_id: context.clientId, service_id: serviceId, quantity: 3, usage_date: '2023-01-15', contract_line_id: contractLineId });

      const blocked = await setUsageMeasurementMode({
        config_id: configId,
        contract_line_id: contractLineId,
        service_id: serviceId,
        measurement_mode: 'period_total'
      });
      expect('actionError' in (blocked as object)).toBe(true);
    });

    it('converting a clean additive config to period_total succeeds', async () => {
      const { serviceId, contractLineId, configId } = await setupUsageLine({ measurementMode: 'additive' });
      const ok = await setUsageMeasurementMode({
        config_id: configId,
        contract_line_id: contractLineId,
        service_id: serviceId,
        measurement_mode: 'period_total'
      });
      expect('actionError' in (ok as object)).toBe(false);
      const config = await context.db('contract_line_service_usage_config').where({ tenant: context.tenantId, config_id: configId }).first();
      expect(config?.measurement_mode).toBe('additive');
      const revision = await context.db('usage_measurement_revisions').where({tenant: context.tenantId, config_id: configId}).first();
      expect(revision?.measurement_mode).toBe('period_total');
    });

    it('an identical additive request-id replay is one event; changed content is rejected; distinct ids stay separate', async () => {
      const { serviceId, contractLineId, billingCycleId } = await setupUsageLine({ measurementMode: 'additive', minimumUsage: 0 });
      const requestId = uuidv4();

      const first = await createUsageRecord({
        client_id: context.clientId,
        service_id: serviceId,
        quantity: 10,
        usage_date: '2023-01-10',
        contract_line_id: contractLineId,
        request_id: requestId
      });
      if ('actionError' in (first as object)) throw new Error(JSON.stringify(first));

      // Identical replay: returns the original record, no second row.
      const replay = await createUsageRecord({
        client_id: context.clientId,
        service_id: serviceId,
        quantity: 10,
        usage_date: '2023-01-10',
        contract_line_id: contractLineId,
        request_id: requestId
      });
      expect('actionError' in (replay as object)).toBe(false);
      expect((replay as any).usage_id).toBe((first as any).usage_id);

      // Reusing the id with different content is rejected.
      const changed = await createUsageRecord({
        client_id: context.clientId,
        service_id: serviceId,
        quantity: 12,
        usage_date: '2023-01-10',
        contract_line_id: contractLineId,
        request_id: requestId
      });
      expect('actionError' in (changed as object)).toBe(true);

      // Distinct request ids with identical content are separate legitimate events.
      const second = await createUsageRecord({
        client_id: context.clientId,
        service_id: serviceId,
        quantity: 10,
        usage_date: '2023-01-10',
        contract_line_id: contractLineId,
        request_id: uuidv4()
      });
      expect('actionError' in (second as object)).toBe(false);

      const rows = await context.db('usage_tracking').where({ tenant: context.tenantId });
      expect(rows).toHaveLength(2);

      // 10 + 10 bill additively.
      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
      expect(invoice).toMatchObject({ subtotal: 20000 });
    });
  });

  describe('recurring seats (R2 / F004–F005)', () => {
    async function addSeatService(lineId: string, options: {
      serviceName: string;
      quantity: number;
      unitRateCents: number;
      taxRegion: string;
    }) {
      const serviceId = await createTestService(context, {
        service_name: options.serviceName,
        billing_method: 'fixed',
        default_rate: options.unitRateCents,
        unit_of_measure: 'unit',
        tax_region: options.taxRegion
      });
      const configId = uuidv4();
      await context.db('contract_line_services').insert({
        contract_line_id: lineId,
        service_id: serviceId,
        tenant: context.tenantId
      });
      await context.db('contract_line_service_configuration').insert({
        config_id: configId,
        contract_line_id: lineId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        quantity: options.quantity,
        tenant: context.tenantId
      });
      await context.db('contract_line_service_fixed_config').insert({
        config_id: configId,
        tenant: context.tenantId,
        base_rate: options.unitRateCents,
        base_rate_basis: 'per_unit',
        pricing_basis: 'unit'
      });
      return { serviceId, configId };
    }

    async function setupSeatLine(cycleStart: { year: number; month: number; day: number }) {
      const contractLineId = await context.createEntity('contract_lines', {
        contract_line_name: 'Seat Line',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Fixed',
        custom_rate: null,
        billing_timing: 'arrears'
      }, 'contract_line_id');

      const standard = await addSeatService(contractLineId, { serviceName: 'Standard', quantity: 10, unitRateCents: 10000, taxRegion: 'US-NY' });
      const basic = await addSeatService(contractLineId, { serviceName: 'Basic', quantity: 9, unitRateCents: 8500, taxRegion: 'US-NY' });
      const server = await addSeatService(contractLineId, { serviceName: 'Server', quantity: 1, unitRateCents: 12500, taxRegion: 'US-NY' });

      const assignment = await assignContractLineToClient(context, contractLineId, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 })
      });
      const billingCycleId = await setupInvoiceCycle(cycleStart.year, cycleStart.month, cycleStart.day);
      return { contractLineId, standard, basic, server, billingCycleId, ...assignment };
    }

    it('normal seat authoring schedules the displayed boundary and mixed bases preserve siblings', async () => {
      const setup = await setupSeatLine({year: 2023, month: 2, day: 1});
      const febCycle = await setupInvoiceCycle(2023, 3, 1);
      expect(await updateContractLineService(setup.contractLineId, setup.standard.serviceId, {quantity: 12,
        typeConfig: {effective_period_start: '2023-02-01'}})).toBe(true);
      expect(await context.db('contract_line_service_configuration').where({tenant: context.tenantId, config_id: setup.standard.configId}).first()).toMatchObject({quantity: 10});
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(189000);
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(febCycle)).subtotal).toBe(209000);
      const overview: any = await getContractOverview(setup.contractId);
      expect(overview.totalEstimatedMonthlyValue).toBe(209000);
      expect(overview.contractLines[0].services.find((service: any) => service.service_id === setup.standard.serviceId)).toMatchObject({quantity: 12, unit_rate: 10000});
      const refused = await updateContractLineService(setup.contractLineId, setup.standard.serviceId, {quantity: 15,
        typeConfig: {effective_period_start: '2023-01-15'}}).catch(error => error);
      expect(refused instanceof Error || 'actionError' in Object(refused)).toBe(true);
    });
    it('mixed per-service pricing and catalog fallback match the invoice calculation', async () => {
      const setup = await setupSeatLine({year: 2023, month: 2, day: 1});
      await context.db('contract_line_service_fixed_config').where({tenant: context.tenantId, config_id: setup.standard.configId}).update({base_rate: null, base_rate_basis: null});
      await context.db('contract_line_service_fixed_config').where({tenant: context.tenantId, config_id: setup.basic.configId}).update({pricing_basis: null});
      await context.db('contract_line_service_fixed_config').where({tenant: context.tenantId, config_id: setup.server.configId}).update({pricing_basis: 'bundle'});
      await context.db('contract_lines').where({tenant: context.tenantId, contract_line_id: setup.contractLineId}).update({custom_rate: 90000});
      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
      expect(invoice.subtotal).toBe(190000); // 10 catalog-priced seats plus the unchanged bundle total.
      expect(await context.db('contract_line_service_fixed_config').where({tenant: context.tenantId, config_id: setup.basic.configId}).first()).toMatchObject({pricing_basis: null});
    });
    it('T19: two configs of the same service each apply their own unit revision', async () => {
      // One service, two seat configurations on the same line. A revision map
      // keyed on service_id alone would drop the second config's revision.
      const serviceId = await createTestService(context, {
        service_name: 'Shared Seat Service',
        billing_method: 'fixed',
        default_rate: 10000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY'
      });

      const contractLineId = await context.createEntity('contract_lines', {
        contract_line_name: 'Two-config seat line',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Fixed',
        custom_rate: null,
        billing_timing: 'arrears'
      }, 'contract_line_id');

      const configA = uuidv4();
      const configB = uuidv4();
      await context.db('contract_line_services').insert({
        contract_line_id: contractLineId,
        service_id: serviceId,
        tenant: context.tenantId
      });
      for (const [configId, quantity] of [[configA, 2], [configB, 3]] as const) {
        await context.db('contract_line_service_configuration').insert({
          config_id: configId,
          contract_line_id: contractLineId,
          service_id: serviceId,
          configuration_type: 'Fixed',
          quantity,
          tenant: context.tenantId
        });
        await context.db('contract_line_service_fixed_config').insert({
          config_id: configId,
          tenant: context.tenantId,
          base_rate: 10000,
          base_rate_basis: 'per_unit',
          pricing_basis: 'unit'
        });
      }

      await assignContractLineToClient(context, contractLineId, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 })
      });
      const januaryCycle = await setupInvoiceCycle(2023, 2, 1);
      const first = unwrapInvoiceResult(await generateInvoiceForCycle(januaryCycle));
      expect(first.subtotal).toBe(50000); // (2 + 3) × 10000

      const revisionA = await scheduleUnitPricingRevision({
        contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configA,
        quantity: 5,
        unit_rate_cents: 10000,
        effective_period_start: '2023-02-01'
      });
      if ('actionError' in (revisionA as object)) throw new Error(JSON.stringify(revisionA));
      const revisionB = await scheduleUnitPricingRevision({
        contract_line_id: contractLineId,
        service_id: serviceId,
        config_id: configB,
        quantity: 7,
        unit_rate_cents: 10000,
        effective_period_start: '2023-02-01'
      });
      if ('actionError' in (revisionB as object)) throw new Error(JSON.stringify(revisionB));

      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const second = unwrapInvoiceResult(await generateInvoiceForCycle(februaryCycle));
      expect(second.subtotal).toBe(120000); // (5 + 7) × 10000
    }, 120000);
    it('10/9/1 seats bill CA$1890 equivalent without usage rows', async () => {
      const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
      const invoice1 = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
      // 10×10000 + 9×8500 + 1×12500 = 189000 minor units ($1,890.00).
      expect(invoice1).toMatchObject({ subtotal: 189000, tax: 18900, total_amount: 207900 });

      const usageRows = await context.db('usage_tracking').where({ tenant: context.tenantId });
      expect(usageRows).toHaveLength(0);

      // No period-total row is created either — seats are not usage.
      const totalRows = await totalsTable().where({ tenant: context.tenantId });
      expect(totalRows).toHaveLength(0);
    });

    it('a scheduled 10 → 12 change bills 209000 at the next unbilled boundary; the earlier billed period is unchanged', async () => {
      // Window 1 (Feb) invoices January at the original 10 units.
      const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
      const invoice1 = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
      expect(invoice1.subtotal).toBe(189000);

      // Schedule Standard 10 → 12 effective at the next unbilled boundary.
      const scheduled = await scheduleUnitPricingRevision({
        contract_line_id: setup.contractLineId,
        service_id: setup.standard.serviceId,
        config_id: setup.standard.configId,
        quantity: 12,
        unit_rate_cents: 10000,
        effective_period_start: '2023-02-01'
      });
      if ('actionError' in (scheduled as object)) throw new Error(JSON.stringify(scheduled));

      // Window 2 (Mar) invoices February with the revision.
      const cycle2 = await setupInvoiceCycle(2023, 3, 1);
      const invoice2 = unwrapInvoiceResult(await generateInvoiceForCycle(cycle2));
      expect(invoice2.subtotal).toBe(209000);

      // The earlier invoice row is untouched.
      const earlier = await context.db('invoices').where({ tenant: context.tenantId, invoice_id: invoice1.invoice_id }).first();
      expect(Number(earlier?.subtotal)).toBe(189000);
    });

    it('a unit-priced service switching to catalog inheritance bills the currency catalog price, not zero', async () => {
      // A seat service whose explicit base_rate is 10,000 but whose schedule
      // switches to catalog inheritance. The old billing path did
      // `Number(revision.unit_rate_cents)` on a catalog revision (null) and
      // passed 0 as service_base_rate, billing nothing; valuation instead
      // resolved the catalog price. They must agree.
      const contractLineId = await context.createEntity('contract_lines', {
        contract_line_name: 'Catalog Seat Line',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Fixed',
        custom_rate: null,
        billing_timing: 'arrears'
      }, 'contract_line_id');
      const seat = await addSeatService(contractLineId, { serviceName: 'Catalog Seat', quantity: 10, unitRateCents: 10000, taxRegion: 'US-NY' });
      await assignContractLineToClient(context, contractLineId, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 })
      });
      // A future currency price exists so the catalog revision has a resolver.
      await updateCatalogPrice(context, seat.serviceId, { rateCents: 12000, effectiveDate: '2023-02-01' });

      const januaryCycle = await setupInvoiceCycle(2023, 2, 1);
      expect(unwrapInvoiceResult(await generateInvoiceForCycle(januaryCycle)).subtotal).toBe(100000);

      const scheduled = await scheduleUnitPricingRevision({
        contract_line_id: contractLineId,
        service_id: seat.serviceId,
        config_id: seat.configId,
        quantity: 10,
        price_policy: 'catalog',
        unit_rate_cents: null,
        effective_period_start: '2023-02-01'
      });
      if ('actionError' in (scheduled as object)) throw new Error(JSON.stringify(scheduled));

      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const preview = await previewInvoice(februaryCycle);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      expect(preview.data!.subtotal).toBe(120000); // 10 × $120 catalog, never 0

      const february = unwrapInvoiceResult(await generateInvoiceForCycle(februaryCycle));
      expect(february.subtotal).toBe(120000);

      // Catalog inheritance stays dynamic: a later catalog price change applies.
      await updateCatalogPrice(context, seat.serviceId, { rateCents: 13000, effectiveDate: '2023-03-01' });
      const march = unwrapInvoiceResult(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 4, 1)));
      expect(march.subtotal).toBe(130000);

      // Overview valuation agrees with the billed catalog revisions.
      const overview: any = await getContractOverview(await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: contractLineId }).first().then((row: any) => row.contract_id));
      expect(overview.totalEstimatedMonthlyValue).toBe(130000);
    });

    it('T9: a price book rate moves a catalog-policy unit revision (preview and billing) and leaves an override revision alone', async () => {
      await context.db('default_billing_settings')
        .insert({ tenant: context.tenantId, default_currency_code: 'USD' })
        .onConflict('tenant')
        .merge({ default_currency_code: 'USD' });
      const seatLine = async (name: string, policy: 'catalog' | 'override', overrideRate: number | null) => {
        const contractLineId = await context.createEntity('contract_lines', {
          contract_line_name: name, billing_frequency: 'monthly', is_custom: false, contract_line_type: 'Fixed',
          custom_rate: null, billing_timing: 'arrears',
        }, 'contract_line_id');
        const seat = await addSeatService(contractLineId, { serviceName: name, quantity: 10, unitRateCents: 10000, taxRegion: 'US-NY' });
        await assignContractLineToClient(context, contractLineId, { startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }) });
        if (policy === 'catalog') {
          // First catalog price is published in March. February follows the
          // configured-currency legacy default at 12000 cents.
          await context.db('service_prices')
            .where({ tenant: context.tenantId, service_id: seat.serviceId })
            .del();
          await context.db('service_catalog')
            .where({ tenant: context.tenantId, service_id: seat.serviceId })
            .update({ default_rate: 12000 });
        } else {
          await updateCatalogPrice(context, seat.serviceId, { rateCents: 12000, effectiveDate: '2023-02-01' });
        }
        const scheduled = await scheduleUnitPricingRevision({
          // Deliberately differs from the stored member quantity (10): preview
          // and billing must both use the effective revision quantity.
          contract_line_id: contractLineId, service_id: seat.serviceId, config_id: seat.configId, quantity: policy === 'catalog' ? 12 : 10,
          price_policy: policy, unit_rate_cents: overrideRate, effective_period_start: '2023-02-01',
        });
        if ('actionError' in (scheduled as object)) throw new Error(JSON.stringify(scheduled));
        return { contractLineId, ...seat };
      };
      const catalogLine = await seatLine('Catalog Policy Seat', 'catalog', null);
      // The catalog-policy line follows the catalog: no stored rate, inherited provenance.
      await context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: catalogLine.configId })
        .update({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
      await context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_line_id: catalogLine.contractLineId })
        .update({ rate_provenance: 'inherited', custom_rate: null });
      const overrideLine = await seatLine('Override Policy Seat', 'override', 9000);

      // Contract-impact preview: the catalog-policy line follows, the override line does not.
      const preview = await previewCatalogPriceChanges(
        context.db, context.tenantId,
        [catalogLine, overrideLine].map((line) => ({ serviceId: line.serviceId, currency: 'USD', newRateCents: 13000 })),
        '2023-03-01',
      );
      expect(preview.willChange.map((row) => row.contractLineId)).toEqual([catalogLine.contractLineId]);
      expect(preview.willChange[0]).toMatchObject({ currentRateCents: 144000, newRateCents: 156000, deltaCents: 12000 });
      expect(preview.totalMonthlyDeltaByCurrency.USD).toBe(12000);
      expect([...preview.custom, ...preview.unreviewed].map((row) => row.contractLineId)).toEqual([overrideLine.contractLineId]);
      expect(preview.custom.find((row) => row.contractLineId === overrideLine.contractLineId)).toMatchObject({
        currentRateCents: 90000,
        newRateCents: 90000,
        deltaCents: 0,
      });

      // Applying the price book (dated March) raises both catalog prices to 130.
      const bookId = uuidv4();
      await context.db('catalog_price_books').insert({ tenant: context.tenantId, price_book_id: bookId, name: `T9 ${bookId.slice(0, 6)}`, effective_date: '2023-03-01', status: 'scheduled' });
      for (const line of [catalogLine, overrideLine]) {
        await context.db('service_prices').insert({
          tenant: context.tenantId, price_id: uuidv4(), service_id: line.serviceId, currency_code: 'USD', rate: 13000,
          effective_date: '2023-03-01', display_order: 0, price_book_id: bookId,
        });
      }

      // Billing uses the catalog revision's effective quantity (12), while
      // the explicit override revision remains custom at its own quantity (10).
      const february = unwrapInvoiceResult(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
      expect(february.subtotal).toBe(144000 + 90000);
      const march = unwrapInvoiceResult(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 4, 1)));
      expect(march.subtotal).toBe(156000 + 90000);
      const catalogLineInvoiceTotal = async (invoiceId: string) => {
        const charge = await context.db('invoice_charges as ic')
          .join('invoice_charge_details as iid', function joinDetail() {
            this.on('iid.item_id', '=', 'ic.item_id').andOn('iid.tenant', '=', 'ic.tenant');
          })
          .join('contract_line_service_configuration as clsc', function joinConfiguration() {
            this.on('clsc.config_id', '=', 'iid.config_id').andOn('clsc.tenant', '=', 'iid.tenant');
          })
          .where('ic.tenant', context.tenantId)
          .where('ic.invoice_id', invoiceId)
          .where('clsc.contract_line_id', catalogLine.contractLineId)
          .first('ic.net_amount');
        return Number(charge?.net_amount ?? NaN);
      };
      const februaryCatalogTotal = await catalogLineInvoiceTotal(february.invoice_id);
      const marchCatalogTotal = await catalogLineInvoiceTotal(march.invoice_id);
      expect(februaryCatalogTotal).toBe(144000);
      expect(marchCatalogTotal).toBe(156000);
      expect(preview.willChange[0].currentRateCents).toBe(februaryCatalogTotal);
      expect(preview.willChange[0].newRateCents).toBe(marchCatalogTotal);
      expect(preview.willChange[0].deltaCents).toBe(marchCatalogTotal - februaryCatalogTotal);
    });

    it('refuses to delete a configuration that carries scheduled revisions (stop via zero instead)', async () => {
      const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
      const scheduled = await scheduleUnitPricingRevision({
        contract_line_id: setup.contractLineId,
        service_id: setup.standard.serviceId,
        config_id: setup.standard.configId,
        quantity: 12,
        unit_rate_cents: 10000,
        effective_period_start: '2023-02-01'
      });
      if ('actionError' in (scheduled as object)) throw new Error(JSON.stringify(scheduled));

      const refused = await deleteConfiguration(setup.standard.configId).catch((error) => error);
      expect(refused instanceof Error || 'actionError' in Object(refused)).toBe(true);

      // The configuration and its scheduled history survive.
      const config = await context.db('contract_line_service_configuration')
        .where({ tenant: context.tenantId, config_id: setup.standard.configId }).first();
      expect(config).toBeTruthy();
      const revisions = await context.db('contract_line_unit_pricing_revisions')
        .where({ tenant: context.tenantId, config_id: setup.standard.configId });
      expect(revisions).toHaveLength(1);
    });

    it('refuses to delete a configuration that appears on an issued invoice and keeps its provenance', async () => {
      const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
      await generateInvoiceForCycle(setup.billingCycleId);

      const before = await context.db('invoice_charge_details')
        .where({ tenant: context.tenantId, config_id: setup.standard.configId }).first();
      expect(before).toBeTruthy();

      const refused = await deleteConfiguration(setup.standard.configId).catch((error) => error);
      expect(refused instanceof Error || 'actionError' in Object(refused)).toBe(true);

      // The persisted charge detail still points at the configuration.
      const after = await context.db('invoice_charge_details')
        .where({ tenant: context.tenantId, config_id: setup.standard.configId }).first();
      expect(after).toBeTruthy();
      expect(after.item_detail_id).toBe(before.item_detail_id);
    });

    it('the inline editor cannot silently replace an existing scheduled revision', async () => {
      const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
      const scheduled = await scheduleUnitPricingRevision({
        contract_line_id: setup.contractLineId,
        service_id: setup.standard.serviceId,
        config_id: setup.standard.configId,
        quantity: 12,
        unit_rate_cents: 10000,
        effective_period_start: '2023-02-01'
      });
      if ('actionError' in (scheduled as object)) throw new Error(JSON.stringify(scheduled));

      const refused = await updateContractLineService(setup.contractLineId, setup.standard.serviceId, {
        quantity: 15,
        typeConfig: { effective_period_start: '2023-02-01' }
      }).catch((error) => error);
      expect(refused instanceof Error || 'actionError' in Object(refused)).toBe(true);

      const revision = await context.db('contract_line_unit_pricing_revisions')
        .where({ tenant: context.tenantId, config_id: setup.standard.configId, effective_period_start: '2023-02-01' }).first();
      expect(Number(revision.quantity)).toBe(12);
    });

    it('scheduling a change inside an already-billed service period is rejected at the boundary guard', async () => {
      const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });

      // A billed recurring service period for the seat line covering January
      // [2023-01-01, 2023-02-01): retroactively changing seats inside it must
      // be refused (billed periods are immutable).
      await context.db('recurring_service_periods').insert({
        tenant: context.tenantId,
        record_id: uuidv4(),
        schedule_key: uuidv4(),
        period_key: uuidv4(),
        revision: 1,
        obligation_id: setup.contractLineId,
        charge_family: 'fixed',
        cadence_owner: 'client',
        due_position: 'arrears',
        lifecycle_state: 'billed',
        service_period_start: '2023-01-01',
        service_period_end: '2023-02-01',
        invoice_window_start: '2023-02-01',
        invoice_window_end: '2023-03-01',
        provenance_kind: 'generated',
        source_rule_version: 'test|monthly'
      });

      const insideBilled = await scheduleUnitPricingRevision({
        contract_line_id: setup.contractLineId,
        service_id: setup.standard.serviceId,
        config_id: setup.standard.configId,
        quantity: 12,
        unit_rate_cents: 10000,
        effective_period_start: '2023-01-15'
      });
      expect('actionError' in (insideBilled as object)).toBe(true);

      // The boundary exactly on the billed period's end is the legal next
      // period and remains schedulable.
      const nextBoundary = await scheduleUnitPricingRevision({
        contract_line_id: setup.contractLineId,
        service_id: setup.standard.serviceId,
        config_id: setup.standard.configId,
        quantity: 12,
        unit_rate_cents: 10000,
        effective_period_start: '2023-02-01'
      });
      expect('actionError' in (nextBoundary as object)).toBe(false);
    });

    describe('periods released by deleting their draft invoice', () => {
      const seatPeriod = (contractLineId: string, start: string) => context.db('recurring_service_periods')
        .where({ tenant: context.tenantId, obligation_id: contractLineId, service_period_start: start })
        .whereNotIn('lifecycle_state', ['superseded', 'archived'])
        .first();

      async function generateThenDeleteDraft(contractLineId: string, billingCycleId: string, periodStart: string) {
        const draft = unwrapInvoiceResult(await generateInvoiceForCycle(billingCycleId));
        expect(await seatPeriod(contractLineId, periodStart)).toMatchObject({ lifecycle_state: 'billed', invoice_id: draft.invoice_id });
        expect(await deleteDraftInvoice(draft.invoice_id)).toEqual({ success: true });
        expect(await seatPeriod(contractLineId, periodStart)).toMatchObject({ lifecycle_state: 'locked', invoice_id: null });
        return draft;
      }

      const scheduleStandard = (
        setup: Awaited<ReturnType<typeof setupSeatLine>>,
        change: Partial<Parameters<typeof scheduleRecurringUnitPricingRevision>[0]>,
      ) => scheduleRecurringUnitPricingRevision({
        contract_line_id: setup.contractLineId,
        service_id: setup.standard.serviceId,
        config_id: setup.standard.configId,
        quantity: 10,
        unit_rate_cents: 10000,
        price_policy: 'override',
        effective_period_start: '2023-01-01',
        ...change,
      });

      const readStandard = (setup: Awaited<ReturnType<typeof setupSeatLine>>, periodStart: string) =>
        getEffectiveRecurringUnitPricing({
          contract_line_id: setup.contractLineId,
          service_id: setup.standard.serviceId,
          config_id: setup.standard.configId,
          service_period_start: periodStart,
        });

      it.each([
        ['quantity', { quantity: 12 }, 209000],
        ['price', { unit_rate_cents: 11000 }, 199000],
      ] as const)('regenerates the same period with a corrected %s', async (_kind, change, expectedSubtotal) => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        const draft = await generateThenDeleteDraft(setup.contractLineId, setup.billingCycleId, '2023-01-01');
        expect(draft.subtotal).toBe(189000);

        expect(await scheduleStandard(setup, change)).toHaveProperty('revision_id');
        const regenerated = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(regenerated.subtotal).toBe(expectedSubtotal);

        // Back on an invoice, the period is protected again.
        expect(await scheduleStandard(setup, { quantity: 15, expected_version: 1 })).toHaveProperty('actionError');
      });

      it('accepts a mid-period quantity change inside the released period', async () => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        await generateThenDeleteDraft(setup.contractLineId, setup.billingCycleId, '2023-01-01');

        expect(await scheduleStandard(setup, {
          quantity: 12,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        })).toHaveProperty('revision_id');
        // 2 × $100 × 16/31 on top of the January standing amount.
        const regenerated = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(regenerated.subtotal).toBe(189000 + 10323);
      });

      it.each([
        ['correcting the mid-period quantity', { quantity: 13, allow_mid_period: true, mid_period_effective_date: '2023-01-16' }, 'pending', 15484],
        ['returning to a boundary-only change', { quantity: 13 }, 'cancelled', 0],
      ] as const)('frees a mid-period change settled on the deleted draft: %s', async (_name, change, status, trueUp) => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        expect(await scheduleStandard(setup, {
          quantity: 12, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        })).toHaveProperty('revision_id');
        const draft = await generateThenDeleteDraft(setup.contractLineId, setup.billingCycleId, '2023-01-01');
        expect(draft.subtotal).toBe(189000 + 10323);

        expect(await scheduleStandard(setup, {
          ...change, effective_period_start: '2023-02-01', expected_version: 1,
        })).toMatchObject({ quantity: 13, version: 2 });
        const adjustments = await context.db('contract_recurring_unit_adjustments')
          .where({ tenant: context.tenantId, contract_line_id: setup.contractLineId });
        expect(adjustments).toHaveLength(1);
        expect(adjustments[0]).toMatchObject({ status, settled_invoice_id: null, settled_charge_id: null, settled_at: null });

        const regenerated = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(regenerated.subtotal).toBe(189000 + trueUp);
      });

      it.each([
        ['the starting quantity', { quantity: 11, effective_period_start: '2023-01-01', expected_version: null }, 199000 + 5162],
        ['the starting quantity to the mid-period quantity', { quantity: 12, effective_period_start: '2023-01-01', expected_version: null }, 209000],
        ['the starting price', { quantity: 10, unit_rate_cents: 11000, effective_period_start: '2023-01-01', expected_version: null }, 199000 + 11355],
        ['the mid-period quantity', {
          quantity: 13, allow_mid_period: true, mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01', expected_version: 1,
        }, 189000 + 15484],
      ] as const)('previews the invoice that generation will create after correcting %s', async (_name, change, expectedAfter) => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        expect(await scheduleStandard(setup, {
          quantity: 12, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        })).toHaveProperty('revision_id');
        const draft = await generateThenDeleteDraft(setup.contractLineId, setup.billingCycleId, '2023-01-01');

        const impact = await previewRecurringRevisionInvoiceImpact({
          contract_line_id: setup.contractLineId, service_id: setup.standard.serviceId, config_id: setup.standard.configId,
          unit_rate_cents: 10000, price_policy: 'override', ...change,
        });
        if (!impact.success) throw new Error(impact.error);
        expect(impact.before.subtotal).toBe(draft.subtotal);
        expect(impact.after.subtotal).toBe(expectedAfter);

        expect(await scheduleStandard(setup, change)).toHaveProperty('revision_id');
        const preview = await previewInvoice(setup.billingCycleId);
        expect(preview.success && preview.data.subtotal).toBe(expectedAfter);
        const regenerated = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(regenerated.subtotal).toBe(expectedAfter);
      });

      it('keeps the mid-period quantity through repeated corrections of the starting quantity', async () => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        expect(await scheduleStandard(setup, {
          quantity: 12, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        })).toHaveProperty('revision_id');
        await generateThenDeleteDraft(setup.contractLineId, setup.billingCycleId, '2023-01-01');

        const trueUp = async () => {
          const rows = await context.db('contract_recurring_unit_adjustments')
            .where({ tenant: context.tenantId, contract_line_id: setup.contractLineId });
          expect(rows).toHaveLength(1);
          return [rows[0].status, rows[0].previous_quantity, rows[0].new_quantity, Number(rows[0].amount_cents)];
        };
        // 12 from 16 January is what was entered; only the start moves.
        expect(await scheduleStandard(setup, { quantity: 12 })).toHaveProperty('revision_id');
        expect(await trueUp()).toEqual(['cancelled', 12, 12, 0]);
        expect(await scheduleStandard(setup, { quantity: 14, expected_version: 1 })).toHaveProperty('revision_id');
        expect(await trueUp()).toEqual(['pending', 14, 12, -10323]);
        expect(await scheduleStandard(setup, { quantity: 9, expected_version: 2 })).toHaveProperty('revision_id');
        expect(await trueUp()).toEqual(['pending', 9, 12, 15484]);

        // A cancelled mid-period change stays cancelled when the start moves.
        expect(await scheduleStandard(setup, {
          quantity: 12, effective_period_start: '2023-02-01', expected_version: 1,
        })).toHaveProperty('revision_id');
        expect(await scheduleStandard(setup, { quantity: 8, expected_version: 3 })).toHaveProperty('revision_id');
        expect((await trueUp())[0]).toBe('cancelled');
        const regenerated = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(regenerated.subtotal).toBe(169000);
      });

      it('reprices dated segments, including a return to the old starting quantity', async () => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        expect(await context.db.transaction((trx) => scheduleRecurringUnitRevisionInTransaction({
          trx, tenant: context.tenantId, userId: null,
          contractLineId: setup.contractLineId, serviceId: setup.standard.serviceId, configId: setup.standard.configId,
          kind: 'service', quantity: 10, pricePolicy: 'override', unitRateCents: 10000,
          effectivePeriodStart: '2023-02-01', allowMidPeriod: true, expectedVersion: null,
          midPeriodSegments: [
            { segmentStart: '2023-01-01', segmentEnd: '2023-01-11', quantity: 10 },
            { segmentStart: '2023-01-11', segmentEnd: '2023-01-21', quantity: 12 },
            { segmentStart: '2023-01-21', segmentEnd: '2023-02-01', quantity: 10 },
          ],
        }))).toMatchObject({ ok: true });
        const draft = await generateThenDeleteDraft(setup.contractLineId, setup.billingCycleId, '2023-01-01');
        expect(draft.subtotal).toBe(189000 + 6452);

        // 11 for the month, +1 for 10/31 days, then -1 for 11/31 days.
        expect(await scheduleStandard(setup, { quantity: 11 })).toHaveProperty('revision_id');
        const regenerated = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(regenerated.subtotal).toBe(199000 + 3226 - 3549);
      });

      it.each([
        ['the scheduler', (setup: Awaited<ReturnType<typeof setupSeatLine>>) =>
          scheduleStandard(setup, { quantity: 11, effective_period_start: '2023-02-01' })],
        ['the configuration service', (setup: Awaited<ReturnType<typeof setupSeatLine>>) =>
          new ContractLineServiceConfigurationService(context.db, context.tenantId).updateConfiguration(
            setup.standard.configId, { quantity: 11 }, { effective_period_start: '2023-02-01' } as any,
          )],
      ] as const)('reprices a later true-up already on an editable draft through %s', async (_name, correctFebruary) => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        await setupInvoiceCycle(2023, 3, 1);
        expect(await scheduleStandard(setup, {
          quantity: 12, allow_mid_period: true, mid_period_effective_date: '2023-02-15', effective_period_start: '2023-03-01',
        })).toHaveProperty('revision_id');
        // The January draft is the earliest eligible invoice, so it carries the February true-up.
        const draft = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(draft.subtotal).toBe(189000 + 10000);

        const result = await correctFebruary(setup);
        expect(result).not.toHaveProperty('actionError');
        const updated = await context.db('invoices').where({ tenant: context.tenantId, invoice_id: draft.invoice_id }).first();
        expect(Number(updated.subtotal)).toBe(189000 + 5000);
      });

      it('frees dated segments settled on the deleted draft', async () => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        const scheduleSegments = (middle: number, last: number, expectedVersion: number | null) =>
          context.db.transaction((trx) => scheduleRecurringUnitRevisionInTransaction({
            trx, tenant: context.tenantId, userId: null,
            contractLineId: setup.contractLineId, serviceId: setup.standard.serviceId, configId: setup.standard.configId,
            kind: 'service', quantity: last, pricePolicy: 'override', unitRateCents: 10000,
            effectivePeriodStart: '2023-02-01', allowMidPeriod: true, expectedVersion,
            midPeriodSegments: [
              { segmentStart: '2023-01-01', segmentEnd: '2023-01-11', quantity: 10 },
              { segmentStart: '2023-01-11', segmentEnd: '2023-01-21', quantity: middle },
              { segmentStart: '2023-01-21', segmentEnd: '2023-02-01', quantity: last },
            ],
          }));
        expect(await scheduleSegments(12, 14, null)).toMatchObject({ ok: true });
        // 2 × $100 × 10/31 and 4 × $100 × 11/31, rounded up.
        const draft = await generateThenDeleteDraft(setup.contractLineId, setup.billingCycleId, '2023-01-01');
        expect(draft.subtotal).toBe(189000 + 6452 + 14194);

        // One segment is corrected in place, the other is no longer needed.
        expect(await scheduleSegments(13, 10, 1)).toMatchObject({ ok: true, settledInvoiceId: null, settledInvoiceIds: [] });
        const segments = await context.db('contract_recurring_unit_adjustment_segments')
          .where({ tenant: context.tenantId, contract_line_id: setup.contractLineId })
          .orderBy('mid_period_effective_date');
        expect(segments.map((row) => [row.status, row.settled_invoice_id])).toEqual([['pending', null], ['cancelled', null]]);

        const regenerated = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        expect(regenerated.subtotal).toBe(189000 + 9678);
      });

      it('does not block an earlier period that was never invoiced', async () => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        const marchCycle = await setupInvoiceCycle(2023, 3, 1);
        await generateThenDeleteDraft(setup.contractLineId, marchCycle, '2023-02-01');

        expect(await scheduleStandard(setup, { quantity: 12 })).toHaveProperty('revision_id');
      });

      it('suggests the first open period after the last invoiced one', async () => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        const january = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        unwrapInvoiceResult(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
        expect(await deleteDraftInvoice(january.invoice_id)).toEqual({ success: true });

        // January is open but sits before the invoiced February.
        expect(await scheduleStandard(setup, { quantity: 12 })).toHaveProperty('actionError');
        const suggested = await getNextContractServiceBoundary(setup.contractLineId);
        expect(suggested).toBe('2023-03-01');
        expect(await scheduleStandard(setup, { quantity: 12, effective_period_start: '2023-03-01' })).toHaveProperty('revision_id');
      });

      it('reports protection from the current covering period, ignoring superseded copies', async () => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        const draft = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
        const { record_id: _recordId, ...billed } = await seatPeriod(setup.contractLineId, '2023-01-01');
        await context.db('recurring_service_periods').insert({
          ...billed,
          revision: Number(billed.revision) + 1,
          lifecycle_state: 'superseded',
          service_period_end: '2023-04-01',
          invoice_id: null,
          invoice_charge_id: null,
          invoice_charge_detail_id: null,
          invoice_linked_at: null,
        });

        expect(await readStandard(setup, '2023-01-01')).toMatchObject({
          periodProtected: true, protectedLifecycle: 'billed', coveredEnd: '2023-02-01',
        });
        expect(await deleteDraftInvoice(draft.invoice_id)).toEqual({ success: true });
        expect(await readStandard(setup, '2023-01-01')).toMatchObject({
          periodProtected: false, coveredEnd: '2023-02-01',
        });
      });

      it.each([
        ['billed', true],
        ['locked', false],
      ] as const)('boundary guard for an unlinked %s period refuses: %s', async (lifecycleState, refused) => {
        const setup = await setupSeatLine({ year: 2023, month: 2, day: 1 });
        // No invoice charge details here, so only the lifecycle rule can refuse.
        const updated = await context.db('recurring_service_periods')
          .where({ tenant: context.tenantId, obligation_id: setup.contractLineId, service_period_start: '2023-01-01' })
          .update({ lifecycle_state: lifecycleState });
        expect(updated).toBe(1);

        for (const clientContractId of [undefined, setup.clientContractId]) {
          const result = await context.db.transaction((trx) => rejectBilledSeatBoundary({
            trx, tenant: context.tenantId, contractLineId: setup.contractLineId,
            effectivePeriodStart: '2023-01-01', clientContractId,
          }));
          if (refused) expect(result).toContain('already-billed');
          else expect(result).toBeNull();
        }
      });
    });

    it('zero agreed quantity bills zero, never a fallback to one', async () => {
      const contractLineId = await context.createEntity('contract_lines', {
        contract_line_name: 'Zero Seat Line',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Fixed',
        custom_rate: null,
        billing_timing: 'arrears'
      }, 'contract_line_id');
      const zero = await addSeatService(contractLineId, { serviceName: 'Zero Seats', quantity: 0, unitRateCents: 10000, taxRegion: 'US-NY' });
      void zero;
      await assignContractLineToClient(context, contractLineId, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 })
      });
      const cycle = await setupInvoiceCycle(2023, 2, 1);
      // No charge may come from a zero-quantity seat (0 × $100 = $0).
      const invoice = await generateInvoiceForCycle(cycle).catch((e) => e);
      const isError = invoice === null || invoice instanceof Error || 'actionError' in (invoice ?? {});
      if (!isError) {
        expect(invoice.subtotal).toBe(0);
      } else {
        // Refusing to bill an all-zero line is also correct (no phantom seat).
        expect(true).toBe(true);
      }
    });
  });

  describe('recurring products (parity with unit services)', () => {
    type ScheduledRevision = { revision_id: string; version: number; quantity: number };

    async function addProductConfig(lineId: string, options: {
      serviceName: string;
      quantity: number;
      catalogRateCents: number;
      currency?: string;
      taxRegion?: string;
      /** Wizard placeholder `base_rate`; must never become the effective price. */
      baseRate?: number;
    }) {
      const serviceId = await createTestService(context, {
        service_name: options.serviceName,
        billing_method: 'fixed',
        default_rate: options.catalogRateCents,
        unit_of_measure: 'unit',
        tax_region: options.taxRegion ?? 'US-NY',
        currency_code: options.currency ?? 'USD',
      });
      // Catalog classification decides only presentation/routing: a product is
      // billed through the recurring product path, never the Fixed bundle path.
      await context.db('service_catalog')
        .where({ tenant: context.tenantId, service_id: serviceId })
        .update({ item_kind: 'product' });

      const configId = uuidv4();
      await context.db('contract_line_services').insert({
        contract_line_id: lineId,
        service_id: serviceId,
        tenant: context.tenantId,
      });
      await context.db('contract_line_service_configuration').insert({
        config_id: configId,
        contract_line_id: lineId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        quantity: options.quantity,
        tenant: context.tenantId,
      });
      // Wizard shape: a Fixed config whose placeholder base_rate is 0 while the
      // currency catalog price is the real baseline.
      await context.db('contract_line_service_fixed_config').insert({
        config_id: configId,
        tenant: context.tenantId,
        base_rate: options.baseRate ?? 0,
        base_rate_basis: 'share',
        pricing_basis: 'bundle',
      });
      return { serviceId, configId };
    }

    async function setupProductLine() {
      const contractLineId = await context.createEntity('contract_lines', {
        contract_line_name: 'Managed package',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Fixed',
        custom_rate: null,
        billing_timing: 'arrears',
      }, 'contract_line_id');
      const users = await addProductConfig(contractLineId, { serviceName: 'Users', quantity: 20, catalogRateCents: 10000 });
      const endpoints = await addProductConfig(contractLineId, { serviceName: 'Endpoints', quantity: 30, catalogRateCents: 5000 });
      const locations = await addProductConfig(contractLineId, { serviceName: 'Locations', quantity: 2, catalogRateCents: 20000 });
      const assignment = await assignContractLineToClient(context, contractLineId, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      });
      const billingCycleId = await setupInvoiceCycle(2023, 2, 1);
      return { contractLineId, users, endpoints, locations, billingCycleId, ...assignment };
    }

    async function scheduleProduct(
      setup: { contractLineId: string },
      member: { serviceId: string; configId: string },
      changes: {
        quantity: number;
        effective_period_start: string;
        price_policy?: 'override' | 'catalog';
        unit_rate_cents?: number | null;
        expected_version?: number | null;
        allow_mid_period?: boolean;
        mid_period_effective_date?: string | null;
      },
    ): Promise<ScheduledRevision | { actionError?: string; permissionError?: string }> {
      return await scheduleRecurringUnitPricingRevision({
        contract_line_id: setup.contractLineId,
        service_id: member.serviceId,
        config_id: member.configId,
        quantity: changes.quantity,
        price_policy: changes.price_policy ?? 'catalog',
        unit_rate_cents: changes.unit_rate_cents ?? null,
        effective_period_start: changes.effective_period_start,
        allow_mid_period: changes.allow_mid_period,
        mid_period_effective_date: changes.mid_period_effective_date ?? null,
        expected_version: changes.expected_version ?? null,
        kind: 'product',
      }) as ScheduledRevision | { actionError?: string; permissionError?: string };
    }

    function expectScheduled(result: ScheduledRevision | { actionError?: string; permissionError?: string }): ScheduledRevision {
      if ('actionError' in result || 'permissionError' in result) {
        throw new Error(`expected a scheduled revision, got ${JSON.stringify(result)}`);
      }
      return result;
    }

    it('bills 20/30/2 at $3,900, then 23 users at $4,200 from the next boundary, preserving the earlier invoice', async () => {
      const setup = await setupProductLine();

      const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
      expect(january.subtotal).toBe(390000);

      const scheduled = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      expect(scheduled.version).toBe(1);

      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const februaryPreview = await previewInvoice(februaryCycle);
      expect(februaryPreview.success, JSON.stringify(februaryPreview)).toBe(true);
      if (!februaryPreview.success) throw new Error('unreachable');
      expect(februaryPreview.data.subtotal).toBe(420000);

      const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(februaryCycle));
      expect(february.subtotal).toBe(420000);

      const earlier = await context.db('invoices')
        .where({ tenant: context.tenantId, invoice_id: january.invoice_id })
        .first();
      expect(Number(earlier?.subtotal)).toBe(390000);

      const overview: any = await getContractOverview(setup.contractId);
      expect(overview.totalEstimatedMonthlyValue).toBe(420000);
    });

    it('handles decrease, a zero stop and later resumption as separate effective periods', async () => {
      const setup = await setupProductLine();
      expect(unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(390000);

      expectScheduled(await scheduleProduct(setup, setup.users, { quantity: 18, effective_period_start: '2023-02-01' }));
      const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
      expect(february.subtotal).toBe(370000); // 18×100 + 30×50 + 2×200

      expectScheduled(await scheduleProduct(setup, setup.users, { quantity: 0, effective_period_start: '2023-03-01' }));
      const march = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 4, 1)));
      expect(march.subtotal).toBe(190000); // users stopped; endpoints + locations only

      expectScheduled(await scheduleProduct(setup, setup.users, { quantity: 20, effective_period_start: '2023-04-01' }));
      const april = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 5, 1)));
      expect(april.subtotal).toBe(390000);
    });

    it('applies an explicit override and keeps catalog-policy revisions following the catalog price', async () => {
      const setup = await setupProductLine();
      expect(unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(390000);

      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        price_policy: 'override',
        unit_rate_cents: 11000,
        effective_period_start: '2023-02-01',
      }));
      // A catalog-policy revision does not pin the rate: a later catalog price
      // change applies to its periods.
      expectScheduled(await scheduleProduct(setup, setup.endpoints, {
        quantity: 30,
        price_policy: 'catalog',
        effective_period_start: '2023-02-01',
      }));

      const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
      expect(february.subtotal).toBe(443000); // 23×$110 + 30×$50 + 2×$200

      await updateCatalogPrice(context, setup.endpoints.serviceId, { rateCents: 6000, effectiveDate: '2023-03-01' });
      const march = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 4, 1)));
      expect(march.subtotal).toBe(473000); // 23×$110 + 30×$60 + 2×$200
    });

    it('an all-zero contract reaches a stable no-charge period without duplicate invoices', async () => {
      const setup = await setupProductLine();
      expect(unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(390000);

      // Stop every product at the next boundary.
      for (const member of [setup.users, setup.endpoints, setup.locations]) {
        expectScheduled(await scheduleProduct(setup, member, {
          quantity: 0,
          effective_period_start: '2023-02-01',
        }));
      }

      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const february = await generateInvoiceForCycle(februaryCycle).catch((error) => error);
      // A deliberate no-charge outcome: either no invoice or a zero-total one,
      // never an error and never a phantom unit.
      if (february instanceof Error) throw february;
      if (february && !('actionError' in february) && !('code' in february)) {
        expect(Number((february as any).subtotal)).toBe(0);
        expect(Number((february as any).total_amount)).toBe(0);
      }

      // Not endlessly retryable: a second generation of the same window must not
      // create another invoice.
      const before = await context.db('invoices').where({ tenant: context.tenantId, client_id: context.clientId });
      await generateInvoiceForCycle(februaryCycle).catch(() => null);
      const after = await context.db('invoices').where({ tenant: context.tenantId, client_id: context.clientId });
      expect(after.length).toBe(before.length);
      // The stop is recorded: every product carries its zero revision.
      const zeroRevisions = await context.db('contract_line_unit_pricing_revisions')
        .where({ tenant: context.tenantId, contract_line_id: setup.contractLineId, effective_period_start: '2023-02-01' });
      expect(zeroRevisions).toHaveLength(3);
      expect(zeroRevisions.every((row: any) => Number(row.quantity) === 0)).toBe(true);
    });

    it('applies and persists percentage and fixed contract discounts plus tax to revised product subtotals', async () => {
      const setup = await setupProductLine();
      const discountId = uuidv4();
      await context.db('discounts').insert({
        tenant: context.tenantId,
        discount_id: discountId,
        discount_name: 'Ten percent contract',
        discount_type: 'percentage',
        value: 0.1,
        start_date: '2022-01-01',
        end_date: null,
        is_active: true,
      });
      await context.db('contract_line_discounts').insert({
        tenant: context.tenantId,
        discount_id: discountId,
        contract_line_id: setup.contractLineId,
        client_id: context.clientId,
        client_contract_id: setup.clientContractId,
      });

      const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
      // invoice.subtotal is net of discounts; the gross 390000 is reduced by 10%.
      expect(january.subtotal).toBe(351000);
      // Tax follows the discount: 10% of the discounted base 351000.
      expect(Number(january.tax)).toBe(35100);
      expect(Number(january.total_amount)).toBe(386100);
      const janDiscount = await context.db('invoice_charges')
        .where({ tenant: context.tenantId, invoice_id: january.invoice_id, is_discount: true }).first();
      expect(janDiscount).toBeTruthy();
      expect(Number(janDiscount.total_price ?? janDiscount.net_amount)).toBe(-39000);

      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const preview = await previewInvoice(februaryCycle);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      expect(preview.data!.subtotal).toBe(378000);
      expect(preview.data.tax).toBe(37800);
      expect(preview.data.total).toBe(415800);
      expect(preview.data.items.find(item => item.total < 0)?.total).toBe(-42000);

      const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(februaryCycle));
      expect(february.subtotal).toBe(378000);
      expect(Number(february.tax)).toBe(37800);
      expect(Number(february.total_amount)).toBe(415800);
      const febDiscount = await context.db('invoice_charges')
        .where({ tenant: context.tenantId, invoice_id: february.invoice_id, is_discount: true }).first();
      expect(febDiscount).toBeTruthy();
      expect(Number(febDiscount.total_price ?? febDiscount.net_amount)).toBe(-42000);
      const earlier = await context.db('invoices')
        .where({ tenant: context.tenantId, invoice_id: january.invoice_id }).first();
      expect(Number(earlier?.subtotal)).toBe(351000);
    });

    it('applies and persists a fixed contract discount to revised product subtotals', async () => {
      const setup = await setupProductLine();
      const discountId = uuidv4();
      await context.db('discounts').insert({
        tenant: context.tenantId,
        discount_id: discountId,
        discount_name: 'Hundred off contract',
        discount_type: 'fixed',
        value: 100,
        start_date: '2022-01-01',
        end_date: null,
        is_active: true,
      });
      await context.db('contract_line_discounts').insert({
        tenant: context.tenantId,
        discount_id: discountId,
        contract_line_id: setup.contractLineId,
        client_id: context.clientId,
        client_contract_id: setup.clientContractId,
      });

      const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
      expect(january.subtotal).toBe(380000); // 390000 gross − 10000 fixed
      expect(Number(january.tax)).toBe(38000); // 10% of the discounted 380000
      expect(Number(january.total_amount)).toBe(418000);

      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
      expect(february.subtotal).toBe(410000); // 420000 gross − 10000 fixed
      expect(Number(february.tax)).toBe(41000);
      expect(Number(february.total_amount)).toBe(451000);
      const febDiscount = await context.db('invoice_charges')
        .where({ tenant: context.tenantId, invoice_id: february.invoice_id, is_discount: true }).first();
      expect(Number(febDiscount.total_price ?? febDiscount.net_amount)).toBe(-10000);
    });

    describe('mid-period recurring quantity true-up (opt-in, quantity-only)', () => {
      const dateOnly = (value: unknown) =>
        value instanceof Date
          ? value.toISOString().slice(0, 10)
          : String(value ?? '').slice(0, 10);

      async function cloneDraftBase(invoiceId: string) {
        const source = await context.db('invoices').where({ tenant: context.tenantId, invoice_id: invoiceId }).first();
        const id = uuidv4();
        await context.db('invoices').insert({ ...source, invoice_id: id, invoice_number: `COPY-${id}`, billing_cycle_id: null,
          created_at: '2099-01-03T00:00:00Z' });
        const charges = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: invoiceId, is_discount: false })
          .whereNull('adjustment_source_kind');
        for (const charge of charges) {
          const itemId = uuidv4();
          await context.db('invoice_charges').insert({ ...charge, item_id: itemId, invoice_id: id });
          const details = await context.db('invoice_charge_details').where({ tenant: context.tenantId, item_id: charge.item_id });
          for (const detail of details) {
            await context.db('invoice_charge_details').insert({ ...detail, item_id: itemId, item_detail_id: uuidv4() });
          }
        }
        return id;
      }

      it.each(['client', 'currency', 'line', 'assignment', 'future'] as const)(
        'does not settle a tenant ledger row with an ineligible %s', async mismatch => {
          const setup = await setupProductLine();
          const revision = expectScheduled(await scheduleProduct(setup, setup.users, {
            quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
          }));
          const ledger = await context.db('contract_recurring_unit_adjustments').where({ tenant: context.tenantId, revision_id: revision.revision_id }).first();
          const invalid = { ...ledger, adjustment_id: uuidv4(), revision_id: uuidv4() };
          if (mismatch === 'client') invalid.client_id = uuidv4();
          if (mismatch === 'currency') invalid.currency_code = 'EUR';
          if (mismatch === 'line') invalid.contract_line_id = uuidv4();
          if (mismatch === 'assignment') invalid.client_contract_id = uuidv4();
          if (mismatch === 'future') {
            invalid.adjustment_period_start = '2024-01-01';
            invalid.adjustment_period_end = '2024-02-01';
            invalid.mid_period_effective_date = '2024-01-16';
          }
          // Exercise the supplied-row selector, including its synthetic preview candidate.
          const selected = await resolveContractChangeAdjustmentTargets({
            conn: context.db, tenant: context.tenantId, clientId: context.clientId, currencyCode: 'USD',
            window: { start: '2023-02-01', end: '2023-03-01' }, lineIds: [setup.contractLineId],
            clientContractIds: [ledger.client_contract_id], adjustments: [ledger, invalid],
          });
          expect(selected.adjustments.map(row => row.adjustment_id)).toEqual([ledger.adjustment_id]);
          // The persistence caller reads the entire tenant ledger. Keep both
          // rows present so this proves it scopes supplied rows too.
          await context.db('contract_recurring_unit_adjustments').insert(invalid);
          const invoice = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
          expect(invoice.subtotal).toBe(405484);
          const rows = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: invoice.invoice_id, adjustment_source_kind: 'contract_change' });
          expect(rows).toHaveLength(1);
          expect(rows[0].adjustment_source_id).toBe(revision.revision_id);
        },
      );

      it('selects one invoice identity for equal windows and counts only its persisted settlement', async () => {
        const setup = await setupProductLine();
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        }));
        const owner = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        const otherId = await cloneDraftBase(owner.invoice_id);
        await context.db.transaction(async trx => {
          const other = await reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId: otherId });
          expect(other.amountCents).toBe(0);
          const first = await reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId: owner.invoice_id });
          expect(first.amountCents).toBe(15484);
          const retried = await reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId: otherId });
          expect(retried.amountCents).toBe(0);
        });
        const rows = await context.db('invoice_charges').where({ tenant: context.tenantId, adjustment_source_kind: 'contract_change' });
        expect(rows).toHaveLength(1);
        expect(rows[0].invoice_id).toBe(owner.invoice_id);
      });

      it.each(['validating', 'delivered'] as const)(
        'skips an %s export draft and leaves its totals, charges, and manual rows unchanged', async exportStatus => {
          const setup = await setupProductLine();
          expectScheduled(await scheduleProduct(setup, setup.users, {
            quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
          }));
          const owner = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
          const otherId = await cloneDraftBase(owner.invoice_id);

          // Release the generated settlement so this test can exercise target
          // selection and the guarded writer independently on both drafts.
          await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: owner.invoice_id, adjustment_source_kind: 'contract_change' }).delete();
          await context.db('contract_recurring_unit_adjustments').where({ tenant: context.tenantId }).update({
            status: 'pending', settled_invoice_id: null, settled_charge_id: null, settled_at: null,
          });
          const manualId = uuidv4();
          await context.db('invoice_charges').insert({
            tenant: context.tenantId, item_id: manualId, invoice_id: owner.invoice_id,
            description: 'Reviewer manual line', quantity: 1, unit_price: 700, net_amount: 700,
            total_price: 700, tax_amount: 0, is_manual: true, is_discount: false,
          });
          const beforeInvoice = await context.db('invoices').where({ tenant: context.tenantId, invoice_id: owner.invoice_id }).first();
          const beforeCharges = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: owner.invoice_id }).orderBy('item_id');

          const batchId = uuidv4();
          await context.db('accounting_export_batches').insert({
            tenant: context.tenantId, batch_id: batchId, adapter_type: 'xero_csv', export_type: 'invoice', status: exportStatus,
          });
          await context.db('accounting_export_lines').insert({
            tenant: context.tenantId, batch_id: batchId, line_id: uuidv4(), document_id: owner.invoice_id,
            amount_cents: 100, currency_code: 'USD', status: exportStatus === 'delivered' ? 'delivered' : 'validating',
          });

          await context.db.transaction(async trx => {
            const locked = await reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId: owner.invoice_id });
            expect(locked).toMatchObject({ changed: false, amountCents: 0 });
            const eligible = await reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId: otherId });
            expect(eligible.amountCents).toBe(15484);
          });

          expect(await context.db('invoices').where({ tenant: context.tenantId, invoice_id: owner.invoice_id }).first()).toEqual(beforeInvoice);
          expect(await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: owner.invoice_id }).orderBy('item_id')).toEqual(beforeCharges);
          expect(await context.db('invoice_charges').where({ tenant: context.tenantId, item_id: manualId }).first()).toEqual(
            beforeCharges.find((charge: any) => charge.item_id === manualId),
          );
          const settlements = await context.db('invoice_charges').where({ tenant: context.tenantId, adjustment_source_kind: 'contract_change' });
          expect(settlements).toHaveLength(1);
          expect(settlements[0].invoice_id).toBe(otherId);
        },
      );

      it('serializes competing invoice claims on independent database connections', async () => {
        const setup = await setupProductLine();
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        }));
        const owner = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        const otherId = await cloneDraftBase(owner.invoice_id);
        await context.db('invoice_charges').where({ tenant: context.tenantId, adjustment_source_kind: 'contract_change' }).delete();
        await context.db('contract_recurring_unit_adjustments').where({ tenant: context.tenantId }).update({
          status: 'pending', settled_invoice_id: null, settled_charge_id: null, settled_at: null,
        });
        const connection = context.db.client.config.connection;
        await context.transaction!.commit();
        const pool = knexFactory({ client: 'pg', connection, pool: { min: 0, max: 4 } });
        try {
          const results = await Promise.all([owner.invoice_id, otherId].map(invoiceId =>
            pool.transaction(trx => reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId })),
          ));
          expect(results.map(result => result.amountCents)).toEqual([15484, 0]);
          const rows = await pool('invoice_charges').where({ tenant: context.tenantId, adjustment_source_kind: 'contract_change' });
          expect(rows).toHaveLength(1);
          expect(Number(rows[0].net_amount)).toBe(results.reduce((sum, result) => sum + result.amountCents, 0));
          expect(rows[0].invoice_id).toBe(owner.invoice_id);
        } finally {
          await pool.destroy();
        }
      });

      it('releases a draft settlement after its currency changes and carries it to an eligible invoice', async () => {
        const setup = await setupProductLine();
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        }));
        const owner = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        const nextId = await cloneDraftBase(owner.invoice_id);
        await context.db('invoices').where({ tenant: context.tenantId, invoice_id: owner.invoice_id }).update({ currency_code: 'EUR' });
        await context.db.transaction(async trx => {
          expect((await reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId: owner.invoice_id })).amountCents).toBe(0);
          expect((await reconcileContractChangeAdjustmentsForInvoice({ trx, tenant: context.tenantId, invoiceId: nextId })).amountCents).toBe(15484);
        });
        const rows = await context.db('invoice_charges').where({ tenant: context.tenantId, adjustment_source_kind: 'contract_change' });
        expect(rows).toHaveLength(1);
        expect(rows[0].invoice_id).toBe(nextId);
        expect(dateOnly(rows[0].adjustment_period_end)).toBe('2023-02-01');
      });

      it.each(['percentage', 'fixed'] as const)('keeps %s discount parity for older coverage and cancellation', async discountType => {
        const setup = await setupProductLine();
        const discountId = uuidv4();
        await context.db('discounts').insert({ tenant: context.tenantId, discount_id: discountId,
          discount_name: 'January only', discount_type: discountType, value: discountType === 'percentage' ? 0.1 : 4000,
          start_date: '2023-01-01', end_date: '2023-02-01', is_active: true });
        await context.db('contract_line_discounts').insert({ tenant: context.tenantId, discount_id: discountId, contract_line_id: setup.contractLineId, client_id: context.clientId, client_contract_id: setup.clientContractId });
        const first = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        }));
        const preview = await previewInvoice(setup.billingCycleId);
        expect(preview.success).toBe(true);
        const invoice = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        const expected = discountType === 'percentage' ? 364936 : 5484;
        expect(Number(invoice.subtotal)).toBe(expected);
        if (preview.success) expect(Number(preview.data!.subtotal)).toBe(expected);
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23, effective_period_start: '2023-02-01', expected_version: first.version,
        }));
        await new BillingEngine().recalculateInvoice(invoice.invoice_id);
        await new BillingEngine().recalculateInvoice(invoice.invoice_id);
        const refreshed = await context.db('invoices').where({ tenant: context.tenantId, invoice_id: invoice.invoice_id }).first();
        expect(Number(refreshed.subtotal)).toBe(discountType === 'percentage' ? 351000 : 0);
        const rows = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: invoice.invoice_id, is_discount: true });
        expect(rows).toHaveLength(1);
        expect(Number(rows[0].net_amount)).toBe(discountType === 'percentage' ? -39000 : -390000);
      });

      it('bills an in-advance mid-period event once and starts the new quantity at the next boundary', async () => {
        const setup = await setupProductLine();
        await context.db('contract_lines').where({ tenant: context.tenantId, contract_line_id: setup.contractLineId })
          .update({ billing_timing: 'advance' });
        const januaryCycle = await setupInvoiceCycle(2023, 1, 1);
        await materializeRecurringServicePeriods(context, setup.contractLineId);
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(januaryCycle));
        expect(Number(january.subtotal)).toBe(405484);
        const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        expect(Number(february.subtotal)).toBe(420000);
        const adjustments = await context.db('invoice_charges').where({ tenant: context.tenantId, adjustment_source_kind: 'contract_change' });
        expect(adjustments).toHaveLength(1);
        expect(adjustments[0].invoice_id).toBe(january.invoice_id);
      });

      it('carries a pending adjustment past a finalized invoice with its original discount coverage', async () => {
        const setup = await setupProductLine();
        const revision = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // Model the original invoice finalizing before the valid pending event
        // is materialized: keep its base charges and release its unbilled event.
        await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: january.invoice_id, adjustment_source_kind: 'contract_change' }).delete();
        await context.db('contract_recurring_unit_adjustments').where({ tenant: context.tenantId, revision_id: revision.revision_id }).update({
          status: 'pending', settled_invoice_id: null, settled_charge_id: null, settled_at: null,
        });
        await context.db('invoices').where({ tenant: context.tenantId, invoice_id: january.invoice_id })
          .update({ status: 'sent', finalized_at: new Date().toISOString(), subtotal: 390000 });
        const before = await context.db('invoices').where({ tenant: context.tenantId, invoice_id: january.invoice_id }).first();
        const discountId = uuidv4();
        await context.db('discounts').insert({ tenant: context.tenantId, discount_id: discountId,
          discount_name: 'January event discount', discount_type: 'percentage', value: 0.1, scope: 'invoice',
          start_date: '2023-01-01', end_date: '2023-02-01', is_active: true });
        await context.db('contract_line_discounts').insert({ tenant: context.tenantId, discount_id: discountId, contract_line_id: setup.contractLineId, client_id: context.clientId, client_contract_id: setup.clientContractId });
        const cycle = await setupInvoiceCycle(2023, 3, 1);
        const preview = await previewInvoice(cycle);
        expect(preview.success).toBe(true);
        const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(cycle));
        // The discount's active interval ends at the Feb boundary. The invoice
        // carries the Jan true-up, but the unrelated Feb recurring charge is
        // outside the discount's eligible source coverage.
        expect(Number(february.subtotal)).toBe(435484 - 1548);
        if (preview.success) expect(Number(preview.data!.subtotal)).toBe(Number(february.subtotal));
        const settlement = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: february.invoice_id,
          adjustment_source_kind: 'discount', adjustment_source_id: discountId }).first();
        expect(Number(settlement.net_amount)).toBe(-1548);
        const settlementItemId = settlement.item_id;
        await new BillingEngine().recalculateInvoice(february.invoice_id);
        const afterReload = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: february.invoice_id,
          adjustment_source_kind: 'discount', adjustment_source_id: discountId }).first();
        expect(afterReload.item_id).toBe(settlementItemId);
        expect(Number(afterReload.net_amount)).toBe(-1548);
        expect(Number((await context.db('invoices').where({ tenant: context.tenantId, invoice_id: february.invoice_id }).first()).subtotal)).toBe(433936);
        const row = await context.db('invoice_charges').where({ tenant: context.tenantId, invoice_id: february.invoice_id, adjustment_source_kind: 'contract_change' }).first();
        expect(dateOnly(row.adjustment_period_start)).toBe('2023-01-01');
        expect(dateOnly(row.adjustment_period_end)).toBe('2023-02-01');
        expect(await context.db('invoices').where({ tenant: context.tenantId, invoice_id: january.invoice_id }).first()).toEqual(before);
      });

      it('keeps legacy generation and draft refresh working without the additive ledger', async () => {
        const setup = await setupProductLine();
        const discountId = uuidv4();
        await context.db('discounts').insert({ tenant: context.tenantId, discount_id: discountId,
          discount_name: 'Legacy discount', discount_type: 'percentage', value: 0.1,
          start_date: '2022-01-01', end_date: null, is_active: true });
        await context.db('contract_line_discounts').insert({ tenant: context.tenantId, discount_id: discountId, contract_line_id: setup.contractLineId, client_id: context.clientId, client_contract_id: setup.clientContractId });
        await context.db.schema.renameTable('contract_recurring_unit_adjustments', 'test_hidden_contract_adjustments');
        try {
          const invoice = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
          expect(invoice.subtotal).toBe(351000);
          await new BillingEngine().recalculateInvoice(invoice.invoice_id);
          await context.db.transaction(trx => releaseOrphanedContractAdjustments({ trx, tenant: context.tenantId }));
        } finally {
          await context.db.schema.renameTable('test_hidden_contract_adjustments', 'contract_recurring_unit_adjustments');
        }
      });

      it('records one prorated charge, bills the new standing quantity next period, and persists source provenance', async () => {
        const setup = await setupProductLine();
        const scheduled = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));

        // The canonical revision keeps the next boundary; the true mid-period
        // date is stored alongside it.
        const revision = await context.db('contract_line_unit_pricing_revisions')
          .where({ tenant: context.tenantId, revision_id: scheduled.revision_id })
          .first();
        expect(dateOnly(revision.effective_period_start)).toBe('2023-02-01');
        expect(dateOnly(revision.mid_period_effective_date)).toBe('2023-01-16');

        const preview = await previewInvoice(setup.billingCycleId);
        expect(preview.success).toBe(true);
        if (!preview.success) throw new Error('True-up preview failed unexpectedly');
        const previewTrueUp = preview.data!.items.find((item: any) => item.description.includes('Users: increase (+3 units)'));
        expect(previewTrueUp?.description).toContain('2023-01-16 through 2023-02-01 (end date exclusive)');
        expect(previewTrueUp?.description).toContain('USD $100.00');
        expect(previewTrueUp?.description).toContain('16/31 days');
        expect(previewTrueUp?.total).toBe(15484);

        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // 20/30/2 at $3,900 + 3 x $100 x 16/31 days = +$154.84
        expect(january.subtotal).toBe(405484);

        const adjustment = await context.db('invoice_charges')
          .where({
            tenant: context.tenantId,
            invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change',
          })
          .first();
        expect(adjustment).toBeTruthy();
        expect(Number(adjustment.net_amount)).toBe(15484);
        expect(String(adjustment.adjustment_source_id)).toBe(scheduled.revision_id);
        expect(Number(adjustment.adjustment_source_revision)).toBe(1);
        expect(dateOnly(adjustment.adjustment_period_start)).toBe('2023-01-01');
        expect(dateOnly(adjustment.adjustment_period_end)).toBe('2023-02-01');
        // The recurrence itself bills the old quantity in the affected period;
        // the customer text uses the same canonical source values as preview.
        expect(String(adjustment.description)).toContain('Users: increase (+3 units)');
        expect(String(adjustment.description)).toContain('2023-01-16 through 2023-02-01 (end date exclusive)');
        expect(String(adjustment.description)).toContain('USD $100.00');
        expect(String(adjustment.description)).toContain('16/31 days');
        expect(Number(adjustment.quantity)).toBe(3);
        expect(Number(adjustment.unit_price)).toBe(10000);
        expect(Number(adjustment.net_amount)).toBe(15484);
        expect(String(adjustment.adjustment_source_id)).toBe(scheduled.revision_id);

        const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
        expect(february.subtotal).toBe(420000);

        const ledger = await context.db('contract_recurring_unit_adjustments')
          .where({ tenant: context.tenantId, revision_id: scheduled.revision_id })
          .first();
        expect(ledger.status).toBe('settled');
        expect(String(ledger.settled_invoice_id)).toBe(january.invoice_id);
      });

      it('uses the October effective date for the 19/31 preview and persisted true-up', async () => {
        const setup = await setupProductLine();
        const scheduled = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2026-10-13',
          effective_period_start: '2026-11-01',
        }));
        const octoberCycle = await setupInvoiceCycle(2026, 11, 1);
        const preview = await previewInvoice(octoberCycle);
        expect(preview.success).toBe(true);
        if (!preview.success) throw new Error('October true-up preview failed unexpectedly');
        const previewTrueUp = preview.data!.items.find((item: any) => item.description.includes('Users: increase (+3 units)'));
        expect(previewTrueUp?.description).toContain('2026-10-13 through 2026-11-01 (end date exclusive)');
        expect(previewTrueUp?.description).toContain('19/31 days');
        expect(previewTrueUp?.total).toBe(18388);

        const octoberInvoice = unwrapInvoiceResult<any>(await generateInvoiceForCycle(octoberCycle));
        const settledCharge = await context.db('invoice_charges')
          .where({ tenant: context.tenantId, invoice_id: octoberInvoice.invoice_id, adjustment_source_kind: 'contract_change' })
          .first();
        expect(settledCharge).toBeTruthy();
        expect(String(settledCharge.description)).toContain('2026-10-13 through 2026-11-01 (end date exclusive)');
        expect(String(settledCharge.description)).toContain('19/31 days');
        expect(Number(settledCharge.net_amount)).toBe(18388);
        expect(String(settledCharge.adjustment_source_id)).toBe(scheduled.revision_id);

        await context.db('invoice_charges').where({ tenant: context.tenantId, item_id: settledCharge.item_id })
          .update({ description: 'Mid-period quantity change: Users' });
        const invoiceProjection: any = await getInvoiceForRendering(octoberInvoice.invoice_id);
        const projectedTrueUp = invoiceProjection.invoice_charges.find((charge: any) => charge.item_id === settledCharge.item_id);
        expect(projectedTrueUp.description).toBe(previewTrueUp.description);
        expect((await context.db('invoice_charges').where({ tenant: context.tenantId, item_id: settledCharge.item_id }).first()).description)
          .toBe('Mid-period quantity change: Users');
      });

      it('describes a decrease as a source-linked credit without changing its settled amount', async () => {
        const setup = await setupProductLine();
        const scheduled = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 19, allow_mid_period: true, mid_period_effective_date: '2023-01-16', effective_period_start: '2023-02-01',
        }));
        const preview = await previewInvoice(setup.billingCycleId);
        expect(preview.success).toBe(true);
        if (!preview.success) throw new Error('True-up credit preview failed unexpectedly');
        const previewCredit = preview.data!.items.find((item: any) => item.description.includes('Users: credit (-1 units)'));
        expect(previewCredit?.description).toContain('16/31 days');
        expect(previewCredit?.total).toBe(-5162);
        const invoice = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        const adjustment = await context.db('invoice_charges')
          .where({ tenant: context.tenantId, invoice_id: invoice.invoice_id, adjustment_source_kind: 'contract_change' })
          .first();
        expect(String(adjustment.description)).toContain('Users: credit (-1 units)');
        expect(String(adjustment.description)).toContain('2023-01-16 through 2023-02-01 (end date exclusive)');
        expect(String(adjustment.description)).toContain('USD $100.00');
        expect(String(adjustment.description)).toContain('16/31 days');
        expect(Number(adjustment.quantity)).toBe(1);
        expect(Number(adjustment.unit_price)).toBe(10000);
        expect(Number(adjustment.net_amount)).toBe(-5162);
        expect(String(adjustment.adjustment_source_id)).toBe(scheduled.revision_id);
      });

      it('reconciles an edited pending version on the same revision instead of duplicating the adjustment', async () => {
        const setup = await setupProductLine();
        const first = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const second = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 25,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
          expected_version: 1,
        }));
        expect(second.revision_id).toBe(first.revision_id);
        expect(second.version).toBe(2);

        const ledgerRows = await context.db('contract_recurring_unit_adjustments')
          .where({ tenant: context.tenantId, revision_id: first.revision_id });
        expect(ledgerRows).toHaveLength(1);
        expect(Number(ledgerRows[0].new_quantity)).toBe(25);
        expect(Number(ledgerRows[0].revision_version)).toBe(2);

        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        const adjustments = await context.db('invoice_charges')
          .where({
            tenant: context.tenantId,
            invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change',
          });
        expect(adjustments).toHaveLength(1);
        // 5 x $100 x 16/31 = 25806.45 -> 25807
        expect(Number(adjustments[0].net_amount)).toBe(25807);
        expect(String(adjustments[0].description)).toContain('Users: increase (+5 units)');
        expect(String(adjustments[0].description)).toContain('16/31 days');
        expect(january.subtotal).toBe(390000 + 25807);
        const chargeId = adjustments[0].item_id;
        const manualItemId = uuidv4();
        await context.db('invoice_charges').insert({
          tenant: context.tenantId, item_id: manualItemId, invoice_id: january.invoice_id,
          service_id: setup.users.serviceId, client_contract_id: setup.clientContractId,
          description: 'Retained manual fixture line', quantity: 1, unit_price: 500,
          net_amount: 500, total_price: 500, tax_amount: 0, tax_rate: 0,
          is_manual: true, is_discount: false, is_taxable: false,
        });
        await new BillingEngine().recalculateInvoice(january.invoice_id);
        await new BillingEngine().recalculateInvoice(january.invoice_id);
        const retried = await context.db('invoice_charges').where({
          tenant: context.tenantId, invoice_id: january.invoice_id, adjustment_source_kind: 'contract_change',
        });
        expect(retried).toHaveLength(1);
        expect(retried[0].item_id).toBe(chargeId);
        expect(Number(retried[0].net_amount)).toBe(25807);
        expect(String(retried[0].adjustment_source_id)).toBe(first.revision_id);
        const retainedManual = await context.db('invoice_charges').where({
          tenant: context.tenantId, invoice_id: january.invoice_id, item_id: manualItemId,
        }).first();
        expect(retainedManual).toMatchObject({ description: 'Retained manual fixture line', is_manual: true });
        expect(Number(retainedManual.net_amount)).toBe(500);
        const refreshedInvoice = await context.db('invoices')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id }).first();
        expect(Number(refreshedInvoice.subtotal)).toBe(390000 + 25807 + 500);
      });

      it('records a credit for a mid-period decrease and stops the item with a larger credit', async () => {
        const setup = await setupProductLine();
        const decrease = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 10,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        // Replacing the pending version with a full stop reconciles the same
        // source rather than leaving two billable versions.
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 0,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
          expected_version: decrease.version,
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // 20 x $100 x 16/31 = 103225.8 -> 103226 credit for the stopped item.
        expect(january.subtotal).toBe(390000 - 103226);
        const credits = await context.db('invoice_charges')
          .where({
            tenant: context.tenantId,
            invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change',
          });
        expect(credits).toHaveLength(1);
        expect(Number(credits[0].net_amount)).toBe(-103226);
        // Zero remains zero: February bills only Endpoints + Locations.
        const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
        expect(february.subtotal).toBe(190000);
      });

      it('prorates a first-day change over the whole period', async () => {
        const setup = await setupProductLine();
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-01',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // 3 x $100 x 31/31 = +$300
        expect(january.subtotal).toBe(390000 + 30000);
      });

      it('prorates a last-day change over a single day', async () => {
        const setup = await setupProductLine();
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-31',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // 3 x $100 x 1/31 = 9.677 -> +$9.68
        expect(january.subtotal).toBe(390000 + 968);
      });

      it('rejects a mid-period date that is not inside an eligible unbilled period', async () => {
        const setup = await setupProductLine();
        const result = await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2030-05-16',
          effective_period_start: '2030-06-01',
        });
        expect('actionError' in result || 'permissionError' in result).toBe(true);
      });

      it('does not duplicate the true-up when the same window is regenerated and leaves other invoices alone', async () => {
        const setup = await setupProductLine();
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        await generateInvoiceForCycle(setup.billingCycleId);
        const invoices = await context.db('invoices')
          .where({ tenant: context.tenantId, client_id: context.clientId })
          .orderBy('invoice_date', 'asc');
        const adjustmentRows = await context.db('invoice_charges')
          .where({ tenant: context.tenantId, adjustment_source_kind: 'contract_change' });
        expect(adjustmentRows).toHaveLength(1);
        expect(String(adjustmentRows[0].invoice_id)).toBe(january.invoice_id);
        // No extra invoice or adjustment row appeared.
        expect(invoices.length).toBe(1);
      });

      it('protects a settled mid-period change from a later same-period edit', async () => {
        const setup = await setupProductLine();
        const first = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        expect(january.subtotal).toBe(405484);

        // Once the affected period is billed, a second mid-period edit inside it
        // is refused and the settled adjustment is left untouched.
        const retried = await scheduleProduct(setup, setup.users, {
          quantity: 25,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-20',
          effective_period_start: '2023-02-01',
          expected_version: first.version,
        });
        expect('actionError' in retried || 'permissionError' in retried).toBe(true);

        const adjustments = await context.db('invoice_charges')
          .where({
            tenant: context.tenantId,
            invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change',
          });
        expect(adjustments).toHaveLength(1);
        expect(Number(adjustments[0].net_amount)).toBe(15484);
        const ledger = await context.db('contract_recurring_unit_adjustments')
          .where({ tenant: context.tenantId, revision_id: first.revision_id })
          .first();
        expect(ledger.status).toBe('settled');
      });

      it('removes the draft adjustment when the mid-period change is cancelled', async () => {
        const setup = await setupProductLine();
        const first = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        expect(january.subtotal).toBe(405484);

        // Return to boundary-only at the same boundary: reconcile removes the
        // true-up row instead of leaving stale billable money on the draft.
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: false,
          effective_period_start: '2023-02-01',
          expected_version: first.version,
        }));
        const adjustments = await context.db('invoice_charges')
          .where({
            tenant: context.tenantId,
            invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change',
          });
        expect(adjustments).toHaveLength(0);
        const januaryAfter = await context.db('invoices')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id })
          .first();
        expect(Number(januaryAfter.subtotal)).toBe(390000);
        const ledger = await context.db('contract_recurring_unit_adjustments')
          .where({ tenant: context.tenantId, revision_id: first.revision_id })
          .first();
        expect(ledger.status).toBe('cancelled');
      });

      it('rolls back a scheduled edit and reports failure when draft recalculation fails', async () => {
        const setup = await setupProductLine();
        const first = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        expect(Number(january.subtotal)).toBe(405484);

        const recalculate = vi.spyOn(BillingEngine.prototype, 'recalculateInvoice')
          .mockImplementationOnce(async (invoiceId, trx) => {
            if (!trx) throw new Error('Draft recalculation must share the revision transaction');
            await trx('invoices').where({ tenant: context.tenantId, invoice_id: invoiceId })
              .update({ subtotal: 0 });
            throw new Error('forced draft recalculation failure after partial invoice write');
          });
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let result: Awaited<ReturnType<typeof scheduleProduct>>;
        try {
          result = await scheduleProduct(setup, setup.users, {
            quantity: 23,
            allow_mid_period: false,
            effective_period_start: '2023-02-01',
            expected_version: first.version,
          });
        } finally {
          recalculate.mockRestore();
          errorLog.mockRestore();
        }

        expect(result).toMatchObject({
          actionError: expect.stringContaining('contract change was not saved'),
        });
        const revision = await context.db('contract_line_unit_pricing_revisions')
          .where({ tenant: context.tenantId, revision_id: first.revision_id }).first();
        expect(Number(revision.version)).toBe(first.version);
        expect(Number(revision.quantity)).toBe(23);
        expect(dateOnly(revision.mid_period_effective_date)).toBe('2023-01-16');
        const ledger = await context.db('contract_recurring_unit_adjustments')
          .where({ tenant: context.tenantId, revision_id: first.revision_id }).first();
        expect(Number(ledger.revision_version)).toBe(first.version);
        expect(Number(ledger.amount_cents)).toBe(15484);
        const invoice = await context.db('invoices')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id }).first();
        expect(Number(invoice.subtotal)).toBe(405484);
        const adjustment = await context.db('invoice_charges')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change' }).first();
        expect(Number(adjustment.net_amount)).toBe(15484);
      });

      it('never resets a finalized settlement', async () => {
        const setup = await setupProductLine();
        const first = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        await context.db('invoices')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id })
          .update({ status: 'sent', finalized_at: new Date().toISOString() });

        // A later boundary-only edit must not delete or move the finalized
        // settlement.
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 24,
          allow_mid_period: false,
          effective_period_start: '2023-02-01',
          expected_version: first.version,
        }));
        const adjustment = await context.db('invoice_charges')
          .where({
            tenant: context.tenantId,
            invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change',
          })
          .first();
        expect(adjustment).toBeTruthy();
        expect(Number(adjustment.net_amount)).toBe(15484);
        const ledger = await context.db('contract_recurring_unit_adjustments')
          .where({ tenant: context.tenantId, revision_id: first.revision_id })
          .first();
        expect(ledger.status).toBe('settled');
        expect(String(ledger.settled_invoice_id)).toBe(january.invoice_id);
      });

      it('bills a mid-period true-up in a non-USD contract currency', async () => {
        const setup = await setupProductLine();
        await context.db('contracts')
          .where({ tenant: context.tenantId, contract_id: setup.contractId })
          .update({ currency_code: 'EUR' });
        for (const [member, rate] of [
          [setup.users, 9000],
          [setup.endpoints, 5000],
          [setup.locations, 20000],
        ] as const) {
          await updateCatalogPrice(context, member.serviceId, {
            rateCents: rate,
            currency: 'EUR',
            effectiveDate: '2023-01-01',
          });
        }
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // 20x9000 + 30x5000 + 2x20000 = 370000 base; true-up 3 x 9000 x 16/31 = 13936
        expect(january.subtotal).toBe(370000 + 13936);
        const adjustment = await context.db('invoice_charges')
          .where({
            tenant: context.tenantId,
            invoice_id: january.invoice_id,
            adjustment_source_kind: 'contract_change',
          })
          .first();
        expect(Number(adjustment.net_amount)).toBe(13936);
        expect(Number(adjustment.unit_price)).toBe(9000);
      });

      it('does not discount a credit; the contract discount lowers the tax base', async () => {
        const setup = await setupProductLine();
        const discountId = uuidv4();
        await context.db('discounts').insert({
          tenant: context.tenantId,
          discount_id: discountId,
          discount_name: 'Ten percent contract',
          discount_type: 'percentage',
          value: 0.1,
          start_date: '2022-01-01',
          end_date: null,
          is_active: true,
        });
        await context.db('contract_line_discounts').insert({
          tenant: context.tenantId,
          discount_id: discountId,
          contract_line_id: setup.contractLineId,
          client_id: context.clientId,
          client_contract_id: setup.clientContractId,
        });
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 10,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // Positive gross 390000, credit -51613, discount 10% of the positive
        // base only (39000); tax is on the positive base less that discount
        // (351000), the automatic credit does not enter the tax base.
        expect(january.subtotal).toBe(390000 - 51613 - 39000);
        expect(Number(january.tax)).toBe(35100);
        const discounts = await context.db('invoice_charges')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id, is_discount: true });
        expect(discounts).toHaveLength(1);
        expect(Number(discounts[0].total_price ?? discounts[0].net_amount)).toBe(-39000);
      });

      it('applies a contract percentage discount to the positive mid-period true-up exactly once', async () => {
        const setup = await setupProductLine();
        const discountId = uuidv4();
        await context.db('discounts').insert({
          tenant: context.tenantId,
          discount_id: discountId,
          discount_name: 'Ten percent contract',
          discount_type: 'percentage',
          value: 0.1,
          start_date: '2022-01-01',
          end_date: null,
          is_active: true,
        });
        await context.db('contract_line_discounts').insert({
          tenant: context.tenantId,
          discount_id: discountId,
          contract_line_id: setup.contractLineId,
          client_id: context.clientId,
          client_contract_id: setup.clientContractId,
        });
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        const january = unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId));
        // gross 405484; one 10% discount line, and the adjustment stays positive.
        const discounts = await context.db('invoice_charges')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id, is_discount: true });
        expect(discounts).toHaveLength(1);
        expect(january.subtotal).toBe(405484 - 40548);
        const adjustment = await context.db('invoice_charges')
          .where({ tenant: context.tenantId, invoice_id: january.invoice_id, adjustment_source_kind: 'contract_change' })
          .first();
        expect(Number(adjustment.net_amount)).toBe(15484);
      });

      it('rejects generation when the reviewed mid-period true-up changed or was cancelled', async () => {
        const setup = await setupProductLine();
        const first = expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-16',
          effective_period_start: '2023-02-01',
        }));
        // The reviewed source set must now include the true-up so a later
        // revision edit cannot change the current-period adjustment unnoticed.
        const preview = await previewInvoice(setup.billingCycleId);
        expect(preview.success, JSON.stringify(preview)).toBe(true);
        if (!preview.success) throw new Error('unreachable');
        const reviewed = preview.expectedRecurringPricingSources ?? [];
        expect(reviewed.some((source) => source.serviceId?.startsWith('contract-change:'))).toBe(true);

        // Move the mid-period date; the amount changes behind the reviewed preview.
        expectScheduled(await scheduleProduct(setup, setup.users, {
          quantity: 23,
          allow_mid_period: true,
          mid_period_effective_date: '2023-01-20',
          effective_period_start: '2023-02-01',
          expected_version: first.version,
        }));
        const refused = await generateInvoiceForCycle(setup.billingCycleId, {
          expectedRecurringPricingSources: reviewed,
        } as any).catch((error) => error);
        const isRefused =
          refused instanceof Error ||
          'actionError' in Object(refused) ||
          'code' in Object(refused ?? {});
        expect(isRefused, JSON.stringify(refused)).toBe(true);
        expect((refused as { messageKey?: string }).messageKey).toBe(
          RECURRING_PRICING_STALE_MESSAGE_KEY,
        );
      });
    });

    it('persists revision provenance and rejects generation after the reviewed revision changed', async () => {
      const setup = await setupProductLine();
      expect(unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(390000);

      const first = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      expect(first.version).toBe(1);

      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const preview = await previewInvoice(februaryCycle);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      expect(preview.data!.subtotal).toBe(420000);
      const reviewed = preview.expectedRecurringPricingSources ?? [];
      expect(reviewed.length).toBeGreaterThan(0);
      expect(reviewed.find((source) => source.serviceId === setup.users.serviceId)).toMatchObject({
        revisionId: first.revision_id,
        version: 1,
        pricePolicy: 'catalog',
      });

      // A concurrent editor replaces the pending revision before generation.
      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 25,
        effective_period_start: '2023-02-01',
        expected_version: 1,
      }));

      const refused = await generateInvoiceForCycle(februaryCycle, {
        expectedRecurringPricingSources: reviewed,
      } as any).catch((error) => error);
      const isRefused =
        refused instanceof Error ||
        'actionError' in Object(refused) ||
        'code' in Object(refused ?? {});
      expect(isRefused, JSON.stringify(refused)).toBe(true);
      // The refusal is the coded, localized stale-pricing failure, not a raw
      // exception: the UI must offer "re-run the preview", not a stack trace.
      expect((refused as { messageKey?: string }).messageKey).toBe(
        RECURRING_PRICING_STALE_MESSAGE_KEY,
      );

      // Nothing was finalized for that window.
      const invoices = await context.db('invoices')
        .where({ tenant: context.tenantId, client_id: context.clientId })
        .orderBy('invoice_date', 'asc');
      expect(invoices).toHaveLength(1);
      expect(Number(invoices[0].subtotal)).toBe(390000);
    });

    it('persists the effective pricing provenance on generated invoice details', async () => {
      const setup = await setupProductLine();
      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
      expect(february.subtotal).toBe(420000);

      const detail = await context.db('invoice_charge_details')
        .where({ tenant: context.tenantId, config_id: setup.users.configId })
        .orderBy('created_at', 'desc')
        .first();
      expect(detail).toBeTruthy();
      const provenance =
        typeof detail.effective_pricing === 'string'
          ? JSON.parse(detail.effective_pricing)
          : detail.effective_pricing;
      expect(Number(detail.quantity)).toBe(23);
      expect(provenance).toMatchObject({ pricePolicy: 'catalog', version: 1 });
      expect(provenance.revisionId).toBeTruthy();
      expect(provenance.effectivePeriodStart).toBe('2023-02-01');
      expect(provenance.catalogEffectiveDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('rejects generation when the inherited catalog price changed after preview', async () => {
      const setup = await setupProductLine();
      expectScheduled(await scheduleProduct(setup, setup.endpoints, {
        quantity: 30,
        effective_period_start: '2023-02-01',
      }));
      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const preview = await previewInvoice(februaryCycle);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      const reviewed = preview.expectedRecurringPricingSources ?? [];
      const endpointsSource = reviewed.find((source) => source.serviceId === setup.endpoints.serviceId);
      expect(endpointsSource).toMatchObject({ pricePolicy: 'catalog' });
      expect(endpointsSource?.catalogPriceId).toBeTruthy();

      // Catalog price moves before generation: the reviewed source is stale.
      await updateCatalogPrice(context, setup.endpoints.serviceId, { rateCents: 6000, effectiveDate: '2023-02-01' });

      const refused = await generateInvoiceForCycle(februaryCycle, {
        expectedRecurringPricingSources: reviewed,
      } as any).catch((error) => error);
      const isRefused =
        refused instanceof Error ||
        'actionError' in Object(refused) ||
        'code' in Object(refused ?? {});
      expect(isRefused, JSON.stringify(refused)).toBe(true);
    });

    it('an untouched preview binds an empty reviewed set and refuses generation once a first revision appears (single and grouped)', async () => {
      const setup = await setupProductLine();
      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);

      // Preview BEFORE any revision: the reviewed set is present and empty, not
      // absent. An absent set let a concurrent first revision bill silently.
      const preview = await previewInvoice(februaryCycle);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      expect(preview.expectedRecurringPricingSources).toEqual([]);

      // Grouped generation refuses the same way, per-group expected sources.
      const day = (value: unknown): string =>
        value instanceof Date
          ? value.toISOString().slice(0, 10)
          : String(value).slice(0, 10);
      const persisted = await context.db('recurring_service_periods')
        .where({ tenant: context.tenantId, obligation_id: setup.contractLineId })
        .where('service_period_start', '>=', '2023-02-01')
        .orderBy('service_period_start', 'asc')
        .first();
      expect(persisted).toBeTruthy();
      const selectorInput = buildClientCadenceDueSelectionInput({
        clientId: context.clientId,
        scheduleKey: persisted.schedule_key,
        periodKey: persisted.period_key,
        // The materialized row keys the client-cadence window by its invoice
        // window (arrears), not the covered service period.
        windowStart: day(persisted.invoice_window_start),
        windowEnd: day(persisted.invoice_window_end),
      });
      const groupedPreview = await previewGroupedInvoicesForSelectionInputs([{
        previewGroupKey: 'reviewed-group', selectorInputs: [selectorInput],
      }]);
      expect(groupedPreview.success, JSON.stringify(groupedPreview)).toBe(true);
      if (!groupedPreview.success) throw new Error('unreachable');
      expect(groupedPreview.previews[0].expectedRecurringPricingSources).toEqual([]);

      // A concurrent operator schedules the first applicable revision.
      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));

      // Single (billing-cycle) generation with the reviewed empty set refuses.
      const refusedSingle = await generateInvoiceForCycle(februaryCycle, {
        expectedRecurringPricingSources: preview.expectedRecurringPricingSources,
      } as any).catch((error) => error);
      expect(
        (refusedSingle as { messageKey?: string })?.messageKey,
        JSON.stringify(refusedSingle),
      ).toBe(RECURRING_PRICING_STALE_MESSAGE_KEY);

      const grouped: any = await generateGroupedInvoicesAsRecurringBillingRun({
        groupedTargets: [{
          groupKey: 'reviewed-group',
          selectorInputs: [selectorInput],
          billingCycleId: februaryCycle,
          expectedRecurringPricingSources: groupedPreview.previews[0].expectedRecurringPricingSources,
        }],
      });
      expect(grouped.failures?.[0]?.code).toBe('RECURRING_PRICING_STALE');
      // Neither path persisted an invoice.
      expect(await context.db('invoices')
        .where({ tenant: context.tenantId, client_id: context.clientId })).toHaveLength(0);
    });

    it('resolves an override and a dated currency catalog price independently; missing prices reject positive scheduling but allow stopping', async () => {
      const setup = await setupProductLine();
      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23, effective_period_start: '2023-02-01', price_policy: 'override', unit_rate_cents: 12000,
      }));
      await updateCatalogPrice(context, setup.users.serviceId, { rateCents: 11000, currency: 'USD', effectiveDate: '2023-02-01' });
      const input = { contract_line_id: setup.contractLineId, service_id: setup.users.serviceId,
        config_id: setup.users.configId, service_period_start: '2023-02-01' };
      expect(await getEffectiveRecurringUnitPricing(input)).toMatchObject({
        resolvedUnitRateCents: 12000, catalogUnitRateCents: 11000,
      });
      await context.db('service_prices').where({ tenant: context.tenantId, service_id: setup.users.serviceId }).del();
      expect(await getEffectiveRecurringUnitPricing(input)).toMatchObject({
        resolvedUnitRateCents: 12000, catalogUnitRateCents: null,
      });
      const rejected = await scheduleProduct(setup, setup.users, {
        quantity: 23, effective_period_start: '2023-03-01',
      });
      expect(rejected).toHaveProperty('actionError');
      expect(JSON.stringify(rejected)).toContain('USD catalog price');
      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 0, effective_period_start: '2023-03-01',
      }));
    });

    it('displays the contract currency and boundary catalog price instead of the USD default', async () => {
      const setup = await setupProductLine();
      await context.db('contracts').where({ tenant: context.tenantId, contract_id: setup.contractId })
        .update({ currency_code: 'EUR' });
      await updateCatalogPrice(context, setup.users.serviceId, { rateCents: 9000, currency: 'EUR', effectiveDate: '2023-01-01' });
      await updateCatalogPrice(context, setup.users.serviceId, { rateCents: 9500, currency: 'EUR', effectiveDate: '2023-03-01' });
      const input = { contract_line_id: setup.contractLineId, service_id: setup.users.serviceId,
        config_id: setup.users.configId, service_period_start: '2023-02-01' };
      expect(await getEffectiveRecurringUnitPricing(input)).toMatchObject({ currencyCode: 'EUR', catalogUnitRateCents: 9000 });
      expect(await getEffectiveRecurringUnitPricing({ ...input, service_period_start: '2023-03-01' }))
        .toMatchObject({ currencyCode: 'EUR', catalogUnitRateCents: 9500 });
    });

    it('previews proposed invoice totals with discounts and tax without persisting revisions or history', async () => {
      const setup = await setupProductLine();
      const discountId = uuidv4();
      await context.db('discounts').insert({ tenant: context.tenantId, discount_id: discountId,
        discount_name: 'Preview fixed discount', discount_type: 'fixed', value: 100,
        start_date: '2022-01-01', is_active: true });
      await context.db('contract_line_discounts').insert({ tenant: context.tenantId,
        discount_id: discountId, contract_line_id: setup.contractLineId,
        client_id: context.clientId, client_contract_id: setup.clientContractId });
      await setupInvoiceCycle(2023, 3, 1);
      const impact = await previewRecurringRevisionInvoiceImpact({
        contract_line_id: setup.contractLineId, service_id: setup.users.serviceId, config_id: setup.users.configId,
        quantity: 23, price_policy: 'catalog', unit_rate_cents: null,
        effective_period_start: '2023-02-01', expected_version: null,
      });
      expect(impact.success, JSON.stringify(impact)).toBe(true);
      if (!impact.success) throw new Error('unreachable');
      expect(impact.before).toMatchObject({ subtotal: 380000, tax: 38000, total: 418000 });
      expect(impact.after).toMatchObject({ subtotal: 410000, tax: 41000, total: 451000 });
      expect(await context.db('contract_line_unit_pricing_revisions').where({ tenant: context.tenantId })).toHaveLength(0);
      expect(await context.db('contract_line_unit_pricing_revision_history').where({ tenant: context.tenantId })).toHaveLength(0);
      expect(await context.db('invoices').where({ tenant: context.tenantId })).toHaveLength(0);
      const missing = await previewRecurringRevisionInvoiceImpact({
        contract_line_id: setup.contractLineId, service_id: setup.users.serviceId, config_id: setup.users.configId,
        quantity: 23, price_policy: 'catalog', unit_rate_cents: null,
        effective_period_start: '2099-02-01', expected_version: null,
      });
      expect(missing).toMatchObject({ success: false });
    });

    it('replaces a pending boundary with compare-and-set and retains superseded history', async () => {
      const setup = await setupProductLine();

      const first = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      expect(first.version).toBe(1);

      const replaced = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 25,
        effective_period_start: '2023-02-01',
        expected_version: first.version,
      }));
      expect(replaced.version).toBe(2);
      expect(replaced.quantity).toBe(25);

      const stale = await scheduleProduct(setup, setup.users, {
        quantity: 26,
        effective_period_start: '2023-02-01',
        expected_version: 1,
      });
      expect('actionError' in stale).toBe(true);

      const canonical = await context.db('contract_line_unit_pricing_revisions')
        .where({ tenant: context.tenantId, config_id: setup.users.configId })
        .first();
      expect(canonical).toMatchObject({ quantity: 25, version: 2 });

      const history = await context.db('contract_line_unit_pricing_revision_history')
        .where({ tenant: context.tenantId, config_id: setup.users.configId });
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ quantity: 23, version: 1 });
    });

    it('rejects a second create when two editors both saw an empty boundary', async () => {
      const setup = await setupProductLine();

      // Editor A and editor B both loaded the boundary and saw no revision, so
      // both send expected_version=null. The first create wins; the second must
      // be rejected instead of silently replacing it.
      const editorA = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      expect(editorA.version).toBe(1);
      const editorB = await scheduleProduct(setup, setup.users, {
        quantity: 99,
        effective_period_start: '2023-02-01',
      });
      expect('actionError' in editorB).toBe(true);

      const canonical = await context.db('contract_line_unit_pricing_revisions')
        .where({ tenant: context.tenantId, config_id: setup.users.configId })
        .first();
      expect(canonical).toMatchObject({ quantity: 23, version: 1 });

      // A genuine replacement still requires the matching version token.
      const replaced = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 25,
        effective_period_start: '2023-02-01',
        expected_version: 1,
      }));
      expect(replaced.version).toBe(2);
    });

    it('preserves the original author while recording the replacing actor', async () => {
      const setup = await setupProductLine();
      const userA = createMockUser('internal', { user_id: 'editor-a', tenant: context.tenantId });
      const userB = createMockUser('internal', { user_id: 'editor-b', tenant: context.tenantId });

      setMockUser(userA, ['billing:update']);
      const first = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      expect(first.version).toBe(1);

      setMockUser(userB, ['billing:update']);
      const replaced = expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 25,
        effective_period_start: '2023-02-01',
        expected_version: 1,
      }));
      expect(replaced.version).toBe(2);

      const canonical = await context.db('contract_line_unit_pricing_revisions')
        .where({ tenant: context.tenantId, config_id: setup.users.configId })
        .first();
      // The original author is not overwritten by the replacer.
      expect(canonical).toMatchObject({ created_by: 'editor-a', updated_by: 'editor-b' });

      const history = await context.db('contract_line_unit_pricing_revision_history')
        .where({ tenant: context.tenantId, config_id: setup.users.configId });
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        superseded_by: 'editor-b',
        original_created_by: 'editor-a',
      });
    });

    it('rejects a product change inside an already-billed period and allows the next boundary', async () => {
      const setup = await setupProductLine();
      expect(unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(390000);

      const insideBilled = await scheduleProduct(setup, setup.users, {
        quantity: 25,
        effective_period_start: '2023-01-15',
      });
      expect('actionError' in insideBilled).toBe(true);

      const nextBoundary = await scheduleProduct(setup, setup.users, {
        quantity: 25,
        effective_period_start: '2023-02-01',
      });
      expect('actionError' in nextBoundary).toBe(false);
    });

    it('does not duplicate a revised period on repeated generation', async () => {
      const setup = await setupProductLine();
      expect(unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(390000);

      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-02-01',
      }));
      const februaryCycle = await setupInvoiceCycle(2023, 3, 1);
      const first = unwrapInvoiceResult<any>(await generateInvoiceForCycle(februaryCycle));
      expect(first.subtotal).toBe(420000);

      // A second generation of the same window must not create a second invoice
      // (or a duplicate charge) for the already-persisted February period.
      await generateInvoiceForCycle(februaryCycle).catch(() => undefined);
      const invoices = await context.db('invoices').where({ tenant: context.tenantId });
      expect(invoices).toHaveLength(2);
    });

    it('leaves untouched products on their legacy pricing until a revision applies', async () => {
      const setup = await setupProductLine();
      expect(unwrapInvoiceResult<any>(await generateInvoiceForCycle(setup.billingCycleId)).subtotal).toBe(390000);

      // A future revision on Users must not reprice the older February period
      // when it is billed late; only the applicable boundary changes.
      expectScheduled(await scheduleProduct(setup, setup.users, {
        quantity: 23,
        effective_period_start: '2023-03-01',
      }));
      const february = unwrapInvoiceResult<any>(await generateInvoiceForCycle(await setupInvoiceCycle(2023, 3, 1)));
      expect(february.subtotal).toBe(390000);
    });
  });

  describe('stale-preview consistency lock (R3 / F009)', () => {
    async function reportJanuaryTotal(
      setup: { serviceId: string; contractLineId: string; configId: string },
      quantity: number,
      expectedRevision?: number,
    ) {
      const result = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: setup.contractLineId,
        service_id: setup.serviceId,
        config_id: setup.configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity,
        ...(expectedRevision != null ? { request_id: uuidv4(), expected_revision: expectedRevision } : {}),
      });
      if ('actionError' in ((result ?? {}) as object)) throw new Error(JSON.stringify(result));
      return result as { total: { period_total_id: string; revision: number } };
    }

    /** The previewed period-total identity (line/service/period/revision). */
    async function previewBillableTotal(billingCycleId: string, serviceId: string) {
      const preview = await previewInvoice(billingCycleId);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      const status = (preview.usageServicePeriodStatuses ?? []).find(
        (candidate) => candidate.service_id === serviceId && candidate.status === 'billable',
      );
      if (!status) {
        throw new Error(
          `preview did not surface a billable period-total status: ${JSON.stringify(preview.usageServicePeriodStatuses)}`,
        );
      }
      const identity = preview.expectedUsagePeriodTotals?.find(item => item.serviceId === serviceId);
      if (!identity) throw new Error('Preview did not bind persisted report inputs');
      return identity;
    }

    it('preview surfaces the priced revision; editing the total after preview invalidates it until re-preview', async () => {
      const setup = await setupUsageLine({ measurementMode: 'period_total' });
      await reportJanuaryTotal(setup, 10);

      const previewed = await previewBillableTotal(setup.billingCycleId, setup.serviceId);
      expect(previewed.revision).toBe(1);

      // The operator's colleague replaces 10 with 12 after the preview.
      await reportJanuaryTotal(setup, 12, 1);

      // Generating against the stale previewed revision is refused, and no
      // invoice exists afterwards. Preview itself marked nothing invoiced.
      const stale = await generateInvoiceForCycle(setup.billingCycleId, {
        expectedUsagePeriodTotals: [previewed],
      });
      expect('actionError' in ((stale ?? {}) as object)).toBe(true);
      expect((stale as { messageKey?: string }).messageKey).toBe(USAGE_PERIOD_TOTAL_STALE_MESSAGE_KEY);
      expect(await context.db('invoices').where({ tenant: context.tenantId })).toHaveLength(0);
      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ quantity: 12, revision: 2, lifecycle_state: 'recorded' });

      // Re-preview shows the current revision; generating with it succeeds and
      // consumes exactly that revision.
      const repreviewed = await previewBillableTotal(setup.billingCycleId, setup.serviceId);
      expect(repreviewed.revision).toBe(2);
      const invoice = unwrapInvoiceResult(
        await generateInvoiceForCycle(setup.billingCycleId, {
          expectedUsagePeriodTotals: [repreviewed],
        }),
      );
      expect(invoice).toMatchObject({ subtotal: 12000 });
      const consumed = await totalsTable().where({ tenant: context.tenantId });
      expect(consumed).toHaveLength(1);
      expect(consumed[0]).toMatchObject({ quantity: 12, revision: 2, lifecycle_state: 'billed' });
    });

    it('deleting the total after preview invalidates the previewed revision and creates no invoice', async () => {
      const setup = await setupUsageLine({ measurementMode: 'period_total' });
      const created = await reportJanuaryTotal(setup, 10);

      const previewed = await previewBillableTotal(setup.billingCycleId, setup.serviceId);

      // Deletes carry the reviewed revision: a blind delete is refused so a
      // report someone else just corrected cannot vanish.
      const deletion = await deleteUsagePeriodTotal({
        period_total_id: created.total.period_total_id,
        expected_revision: Number(created.total.revision),
      });
      expect(deletion === undefined || !('actionError' in ((deletion ?? {}) as object))).toBe(true);

      const stale = await generateInvoiceForCycle(setup.billingCycleId, {
        expectedUsagePeriodTotals: [previewed],
      });
      expect('actionError' in ((stale ?? {}) as object)).toBe(true);
      expect((stale as { messageKey?: string }).messageKey).toBe(USAGE_PERIOD_TOTAL_STALE_MESSAGE_KEY);
      expect(await context.db('invoices').where({ tenant: context.tenantId })).toHaveLength(0);

      // Re-reporting and generating with the fresh previewed revision succeeds.
      await reportJanuaryTotal(setup, 7);
      const repreviewed = await previewBillableTotal(setup.billingCycleId, setup.serviceId);
      const invoice = unwrapInvoiceResult(
        await generateInvoiceForCycle(setup.billingCycleId, {
          expectedUsagePeriodTotals: [repreviewed],
        }),
      );
      expect(invoice).toMatchObject({ subtotal: 7000 });
    });

    it('generation retries cannot consume the previewed revision twice', async () => {
      // True cross-connection races are settled by the conditional
      // recorded+revision UPDATE in the consumption lock (invoiceService);
      // this harness shares one test transaction, so the observable exactly-
      // once contract is proven through the retry path: the first generation
      // consumes revision 1, and every subsequent attempt with the same
      // previewed revision refuses without another charge.
      const setup = await setupUsageLine({ measurementMode: 'period_total' });
      await reportJanuaryTotal(setup, 10);
      const previewed = await previewBillableTotal(setup.billingCycleId, setup.serviceId);

      const invoice = unwrapInvoiceResult(
        await generateInvoiceForCycle(setup.billingCycleId, { expectedUsagePeriodTotals: [previewed] }),
      );
      expect(invoice).toMatchObject({ subtotal: 10000 });

      // The single logical total was consumed exactly once, at revision 1.
      const rows = await totalsTable().where({ tenant: context.tenantId });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ quantity: 10, revision: 1, lifecycle_state: 'billed' });

      // A retry with the same previewed revision refuses and adds no charge.
      const retry = await generateInvoiceForCycle(setup.billingCycleId, {
        expectedUsagePeriodTotals: [previewed],
      }).catch((error: unknown) => error);
      const retryIsRefusal =
        retry instanceof Error || 'actionError' in ((retry ?? {}) as object);
      expect(retryIsRefusal).toBe(true);
      const after = await totalsTable().where({ tenant: context.tenantId });
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ revision: 1, lifecycle_state: 'billed' });
      expect(after[0].invoice_id).toBe(invoice.invoice_id);
      const invoices = await context.db('invoices').where({ tenant: context.tenantId });
      expect(invoices).toHaveLength(1);
    });

    it('legacy callers that pass no expected revision keep the recompute-from-database behavior', async () => {
      const setup = await setupUsageLine({ measurementMode: 'period_total' });
      await reportJanuaryTotal(setup, 10);
      // Edit after an (unpassed) preview: generation without an expectation
      // simply bills the current stored report.
      await reportJanuaryTotal(setup, 12, 1);
      const invoice = unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));
      expect(invoice).toMatchObject({ subtotal: 12000 });
    });
  });

  describe('diagnostic matrix completeness (R6 / F015)', () => {
    it('usage excluded by unresolved attribution is reported distinctly, never as missing usage', async () => {
      // Line 1: a period-total service with a recorded report (keeps the
      // window billable) plus an additive service S.
      const line1 = await setupUsageLine({
        measurementMode: 'period_total',
        serviceName: 'Reported PT Service',
      });
      const sharedServiceId = await createTestService(context, {
        service_name: 'Ambiguous Shared Service',
        billing_method: 'usage',
        default_rate: 1000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
      });
      const addSharedServiceToLine = async (lineId: string) => {
        const configId = uuidv4();
        await context.db('contract_line_service_configuration').insert({
          config_id: configId,
          contract_line_id: lineId,
          service_id: sharedServiceId,
          configuration_type: 'Usage',
          quantity: null,
          tenant: context.tenantId,
        });
        await context.db('contract_line_service_usage_config').insert({
          config_id: configId,
          tenant: context.tenantId,
          unit_of_measure: 'unit',
          enable_tiered_pricing: false,
          minimum_usage: 0,
          measurement_mode: 'additive',
          base_rate: 1000,
        });
        await context.db('contract_line_services').insert({
          contract_line_id: lineId,
          service_id: sharedServiceId,
          tenant: context.tenantId,
        });
      };
      await addSharedServiceToLine(line1.contractLineId);

      // Line 2 also covers S for the same client: S is no longer uniquely
      // assignable, so an unassigned entry cannot be attributed.
      const line2Id = await context.createEntity('contract_lines', {
        contract_line_name: 'Second Usage Line',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Usage',
      }, 'contract_line_id');
      await addSharedServiceToLine(line2Id);
      await assignContractLineToClient(context, line2Id, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      });

      // An in-period entry with no contract line: excluded by attribution.
      await context.db('usage_tracking').insert({
        tenant: context.tenantId,
        usage_id: uuidv4(),
        service_id: sharedServiceId,
        client_id: context.clientId,
        usage_date: '2023-01-10',
        quantity: 3,
        invoiced: false,
        contract_line_id: null,
      });

      const reported = await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: line1.contractLineId,
        service_id: line1.serviceId,
        config_id: line1.configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 5,
      });
      if ('actionError' in (reported as object)) throw new Error(JSON.stringify(reported));

      const preview = await previewInvoice(line1.billingCycleId);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      const statuses = preview.usageServicePeriodStatuses ?? [];
      const sharedStatuses = statuses.filter((status) => status.service_id === sharedServiceId);
      expect(sharedStatuses.length).toBeGreaterThan(0);
      expect(sharedStatuses.every((status) => status.status === 'attribution_excluded')).toBe(true);
      // The excluded record never charges on either line, and the report is
      // never conflated with "record usage".
      expect(statuses.some(
        (status) => status.service_id === sharedServiceId && status.status === 'missing_usage',
      )).toBe(false);
    });

    it('a per-service pricing failure is a calculation error, not unreported, and generation refuses', async () => {
      const setup = await setupUsageLine({
        measurementMode: 'additive',
        serviceName: 'Priced Additive Service',
      });
      // A second additive service on the same line with no resolvable pricing
      // (no contract-currency catalog price, no custom rate, no tiers).
      const unpricedServiceId = await createTestService(context, {
        service_name: 'Unpriced Additive Service',
        billing_method: 'usage',
        default_rate: 1000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
        seedServicePrice: false,
      });
      const unpricedConfigId = uuidv4();
      await context.db('contract_line_service_configuration').insert({
        config_id: unpricedConfigId,
        contract_line_id: setup.contractLineId,
        service_id: unpricedServiceId,
        configuration_type: 'Usage',
        quantity: null,
        tenant: context.tenantId,
      });
      await context.db('contract_line_service_usage_config').insert({
        config_id: unpricedConfigId,
        tenant: context.tenantId,
        unit_of_measure: 'unit',
        enable_tiered_pricing: false,
        minimum_usage: 0,
        measurement_mode: 'additive',
        base_rate: null,
      });
      await context.db('contract_line_services').insert({
        contract_line_id: setup.contractLineId,
        service_id: unpricedServiceId,
        tenant: context.tenantId,
      });

      await createUsageRecord({
        client_id: context.clientId,
        service_id: setup.serviceId,
        quantity: 2,
        usage_date: '2023-01-10',
        contract_line_id: setup.contractLineId,
      });
      await createUsageRecord({
        client_id: context.clientId,
        service_id: unpricedServiceId,
        quantity: 4,
        usage_date: '2023-01-12',
        contract_line_id: setup.contractLineId,
      });

      // Preview succeeds for the priced service and reports the broken one as
      // a typed calculation error carrying the recorded quantity.
      const preview = await previewInvoice(setup.billingCycleId);
      expect(preview.success, JSON.stringify(preview)).toBe(true);
      if (!preview.success) throw new Error('unreachable');
      const statuses = preview.usageServicePeriodStatuses ?? [];
      const errored = statuses.find((status) => status.service_id === unpricedServiceId);
      expect(errored?.status).toBe('calculation_error');
      expect(Number(errored?.quantity)).toBe(4);
      expect(statuses.some(
        (status) => status.service_id === unpricedServiceId
          && (status.status === 'missing_usage' || status.status === 'unreported'),
      )).toBe(false);

      // Generation refuses rather than silently omitting the recorded charge.
      const refused = await generateInvoiceForCycle(setup.billingCycleId);
      expect('actionError' in ((refused ?? {}) as object)).toBe(true);
      expect((refused as { messageKey?: string }).messageKey).toBe(USAGE_CALCULATION_ERROR_MESSAGE_KEY);
      expect(await context.db('invoices').where({ tenant: context.tenantId })).toHaveLength(0);
      const records = await context.db('usage_tracking').where({ tenant: context.tenantId });
      expect(records.every((row: { invoiced: boolean }) => row.invoiced === false)).toBe(true);
    });

    it('an already-invoiced period never re-prompts recording as missing usage', async () => {
      const setup = await setupUsageLine({ measurementMode: 'period_total' });
      await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: setup.contractLineId,
        service_id: setup.serviceId,
        config_id: setup.configId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 10,
      });
      unwrapInvoiceResult(await generateInvoiceForCycle(setup.billingCycleId));

      // Re-previewing the same window: the consumed total is evidence of
      // reporting, so the failure must not be the coded "record usage" state;
      // it is the explained nothing-to-bill refusal instead.
      const preview = await previewInvoice(setup.billingCycleId);
      expect(preview.success).toBe(false);
      if (preview.success) throw new Error('unreachable');
      expect(preview.code).not.toBe('USAGE_RECORDS_MISSING');
      expect(preview.code).toBe('NOTHING_TO_BILL');
    });
  });

  describe('mixed-invoice omission acknowledgement (R6 / F016)', () => {
    /**
     * One client window (February invoices January) with:
     *  - a Fixed seat line on the client cadence (10 × $100 = $1,000), and
     *  - a period-total Usage line on the contract cadence, unreported.
     */
    async function setupMixedWindow() {
      const seatLineId = await context.createEntity('contract_lines', {
        contract_line_name: 'Mixed Seat Line',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Fixed',
        custom_rate: null,
        billing_timing: 'arrears',
      }, 'contract_line_id');
      const seatServiceId = await createTestService(context, {
        service_name: 'Mixed Seat Service',
        billing_method: 'fixed',
        default_rate: 10000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
      });
      const seatConfigId = uuidv4();
      await context.db('contract_line_services').insert({
        contract_line_id: seatLineId,
        service_id: seatServiceId,
        tenant: context.tenantId,
      });
      await context.db('contract_line_service_configuration').insert({
        config_id: seatConfigId,
        contract_line_id: seatLineId,
        service_id: seatServiceId,
        configuration_type: 'Fixed',
        quantity: 10,
        tenant: context.tenantId,
      });
      await context.db('contract_line_service_fixed_config').insert({
        config_id: seatConfigId,
        tenant: context.tenantId,
        base_rate: 10000,
        base_rate_basis: 'per_unit',
        pricing_basis: 'unit',
      });
      await assignContractLineToClient(context, seatLineId, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      });

      const usageLineId = await context.createEntity('contract_lines', {
        contract_line_name: 'Mixed Usage Line',
        billing_frequency: 'monthly',
        is_custom: false,
        contract_line_type: 'Usage',
        billing_timing: 'arrears',
        cadence_owner: 'contract',
      }, 'contract_line_id');
      const usageServiceId = await createTestService(context, {
        service_name: 'Mixed Usage Service',
        billing_method: 'usage',
        default_rate: 1000,
        unit_of_measure: 'unit',
        tax_region: 'US-NY',
      });
      const usageConfigId = uuidv4();
      await context.db('contract_line_service_configuration').insert({
        config_id: usageConfigId,
        contract_line_id: usageLineId,
        service_id: usageServiceId,
        configuration_type: 'Usage',
        quantity: null,
        tenant: context.tenantId,
      });
      await context.db('contract_line_service_usage_config').insert({
        config_id: usageConfigId,
        tenant: context.tenantId,
        unit_of_measure: 'unit',
        enable_tiered_pricing: false,
        minimum_usage: 0,
        measurement_mode: 'period_total',
        base_rate: 1000,
      });
      await context.db('contract_line_services').insert({
        contract_line_id: usageLineId,
        service_id: usageServiceId,
        tenant: context.tenantId,
      });
      const usageAssignment = await assignContractLineToClient(context, usageLineId, {
        startDate: createTestDateISO({ year: 2023, month: 1, day: 1 }),
      });

      const billingCycleId = await setupInvoiceCycle(2023, 2, 1);
      return {
        seatLineId,
        seatServiceId,
        usageLineId,
        usageServiceId,
        usageConfigId,
        usageContractId: usageAssignment.contractId,
        billingCycleId,
      };
    }

    function usageRecurringPeriods(usageLineId: string) {
      return context.db('recurring_service_periods').where({
        tenant: context.tenantId,
        obligation_id: usageLineId,
      });
    }

    it('without acknowledgement, a mixed window fails coded, lists the omitted services, and creates nothing', async () => {
      const setup = await setupMixedWindow();

      const refused = await generateInvoiceForCycle(setup.billingCycleId);
      expect('actionError' in ((refused ?? {}) as object)).toBe(true);
      const failure = refused as { messageKey?: string; messageParams?: Record<string, string> };
      expect(failure.messageKey).toBe(USAGE_RECORDS_MISSING_ACK_REQUIRED_MESSAGE_KEY);
      expect(failure.messageParams?.services).toContain('Mixed Usage Service');
      // The marker the recurring run and the UI use to offer an explicit
      // generate-anyway acknowledgement (automated runs never pass it).
      expect(failure.messageParams?.acknowledgeRequired).toBe('true');

      expect(await context.db('invoices').where({ tenant: context.tenantId })).toHaveLength(0);
      expect(await context.db('invoice_charges').where({ tenant: context.tenantId })).toHaveLength(0);
    });

    it('with acknowledgement, generates the fixed charges only and the omitted usage obligation stays billable exactly once', async () => {
      const setup = await setupMixedWindow();

      const invoice = unwrapInvoiceResult(
        await generateInvoiceForCycle(setup.billingCycleId, { acknowledgeUnreportedUsage: true }),
      );
      // 10 seats × $100 and nothing else.
      expect(invoice).toMatchObject({ subtotal: 100000 });

      // The omitted usage obligation is not marked fulfilled: no period total
      // exists or was consumed, and the usage line's recurring period is not
      // billed/linked to the invoice.
      expect(await totalsTable().where({ tenant: context.tenantId })).toHaveLength(0);
      const usagePeriods = await usageRecurringPeriods(setup.usageLineId);
      expect(usagePeriods.length).toBeGreaterThan(0);
      expect(usagePeriods.every(
        (row: { lifecycle_state: string; invoice_id: string | null }) =>
          row.lifecycle_state !== 'billed' && row.invoice_id == null,
      )).toBe(true);

      // Later, the operator reports January and bills just the usage line's
      // contract-cadence window: the omitted obligation is billed exactly once.
      await upsertUsagePeriodTotal({
        client_id: context.clientId,
        client_contract_line_id: setup.usageLineId,
        service_id: setup.usageServiceId,
        config_id: setup.usageConfigId,
        period_start: JAN_PERIOD.period_start,
        period_end: JAN_PERIOD.period_end,
        quantity: 4,
      });
      const usageSelectorInput = buildContractCadenceDueSelectionInput({
        clientId: context.clientId,
        contractId: setup.usageContractId,
        contractLineId: setup.usageLineId,
        windowStart: '2023-02-01',
        windowEnd: '2023-03-01',
      });
      const usageInvoice = unwrapInvoiceResult(
        await generateInvoiceForSelectionInput(usageSelectorInput),
      );
      expect(usageInvoice).toMatchObject({ subtotal: 4000 });
      const totals = await totalsTable().where({ tenant: context.tenantId });
      expect(totals).toHaveLength(1);
      expect(totals[0]).toMatchObject({ quantity: 4, lifecycle_state: 'billed' });

      // Exactly once: a retry refuses and consumes nothing further.
      const retry = await generateInvoiceForSelectionInput(usageSelectorInput)
        .catch((error: unknown) => error);
      const retryIsRefusal =
        retry === null || retry instanceof Error || 'actionError' in ((retry ?? {}) as object);
      expect(retryIsRefusal).toBe(true);
      const totalsAfterRetry = await totalsTable().where({ tenant: context.tenantId });
      expect(totalsAfterRetry).toHaveLength(1);
      expect(totalsAfterRetry[0]).toMatchObject({ quantity: 4, lifecycle_state: 'billed' });
      expect(totalsAfterRetry[0].invoice_id).toBe(usageInvoice.invoice_id);
    });
  });
});
