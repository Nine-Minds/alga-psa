import { beforeEach, describe, expect, it, vi } from 'vitest';
import { commercialTimeEntryRowFilter } from '../../../../test-utils/commercialTimeEntryMock';
import { buildClientCadenceDueSelectionInput } from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';

vi.mock('@alga-psa/shared/billingClients/billingProfiles', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfilesModuleStub(importOriginal as any));
vi.mock('@alga-psa/shared/billingClients/billingProfileSettings', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfileSettingsModuleStub(importOriginal as any));

type Row = Record<string, any>;

function normalizeTableName(tableName: string): string {
  return tableName.split(/\s+as\s+/i)[0].trim();
}

function normalizeColumn(column: string): string {
  return column.replace(/^.*\./, '').replace(/\s+as\s+.*$/i, '').trim();
}

function buildClientCadenceServicePeriodRow(overrides: Row = {}): Row {
  return {
    record_id: 'rsp-client-1',
    tenant: 'tenant-1',
    cadence_owner: 'client',
    obligation_id: 'contract-line-1',
    owner_client_id: 'client-1',
    client_id: 'client-1',
    schedule_key: 'schedule:tenant-1:contract-line-1:client:advance',
    period_key: 'period:2025-02-01:2025-03-01',
    service_period_start: '2025-02-01',
    service_period_end: '2025-03-01',
    invoice_window_start: '2025-02-01',
    invoice_window_end: '2025-03-01',
    lifecycle_state: 'generated',
    revision: 1,
    invoice_id: null,
    ...overrides,
  };
}

function createQueryBuilder(rows: Row[], tableName: string) {
  let resultRows = [...rows];
  let insertedRow: Row | null = null;

  const matchesValue = (row: Row, column: string, expected: any) => {
    const value = row[normalizeColumn(column)];
    return value === undefined ? true : value === expected;
  };

  const applyWhere = (...args: any[]) => {
    if (typeof args[0] === 'function') return builder;
    if (typeof args[0] === 'object' && args[0] !== null) {
      const criteria: Record<string, any> = args[0];
      resultRows = resultRows.filter((row) =>
        Object.entries(criteria).every(([key, expected]) => matchesValue(row, key, expected)),
      );
      return builder;
    }
    if (args.length === 2) {
      resultRows = resultRows.filter((row) => matchesValue(row, args[0], args[1]));
      return builder;
    }
    if (args.length === 3 && args[1] === '=') {
      resultRows = resultRows.filter((row) => matchesValue(row, args[0], args[2]));
    }
    return builder;
  };

  const builder: any = {
    where: vi.fn(applyWhere),
    andWhere: vi.fn(applyWhere),
    whereNotNull: vi.fn((column: string) => {
      resultRows = resultRows.filter((row) => row[normalizeColumn(column)] != null);
      return builder;
    }),
    whereNull: vi.fn((column: string) => {
      resultRows = resultRows.filter((row) => row[normalizeColumn(column)] == null);
      return builder;
    }),
    whereIn: vi.fn((column: string, values: any[]) => {
      resultRows = resultRows.filter((row) => {
        const value = row[normalizeColumn(column)];
        return value === undefined ? true : values.includes(value);
      });
      return builder;
    }),
    whereNotIn: vi.fn((column: string, values: any[]) => {
      resultRows = resultRows.filter((row) => {
        const value = row[normalizeColumn(column)];
        return value === undefined ? true : !values.includes(value);
      });
      return builder;
    }),
    // These fixtures have no marked allocations to exclude.
    whereNotExists: vi.fn(() => builder),
    whereRaw: vi.fn((sql: string) => {
      if (tableName === 'hour_block_time_allocations' && sql === '?? = ?? AND ?? = ??') return builder;
      const commercialOnly = commercialTimeEntryRowFilter(sql);
      if (!commercialOnly) throw new Error(`Unsupported whereRaw expression: ${sql}`);
      resultRows = resultRows.filter(commercialOnly);
      return builder;
    }),
    modify: vi.fn((callback: (qb: any) => void) => {
      callback(builder);
      return builder;
    }),
    select: vi.fn(() => builder),
    distinct: vi.fn(() => builder),
    first: vi.fn(async () => resultRows[0]),
    join: vi.fn(() => builder),
    leftJoin: vi.fn(() => builder),
    joinRaw: vi.fn(() => builder),
    orderBy: vi.fn(() => builder),
    update: vi.fn(async (values: Row) => {
      resultRows.forEach((row) => Object.assign(row, values));
      return resultRows.length;
    }),
    delete: vi.fn(async () => {
      const deletedCount = resultRows.length;
      for (const row of resultRows) {
        const index = rows.indexOf(row);
        if (index !== -1) rows.splice(index, 1);
      }
      resultRows = [];
      return deletedCount;
    }),
    insert: vi.fn((payload: Row) => {
      insertedRow = {
        invoice_id: payload.invoice_id ?? 'invoice-created',
        ...payload,
      };
      rows.push(insertedRow);
      resultRows = [insertedRow];
      return builder;
    }),
    returning: vi.fn(async () => (insertedRow ? [insertedRow] : [])),
    raw: vi.fn((sql: string) => sql),
    then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(resultRows).then(resolve, reject),
  };

  return builder;
}

const mocks = vi.hoisted(() => {
  const rowsByTable: Record<string, Row[]> = {
    client_billing_profiles: [{
      billing_profile_id: 'unit-test-default-billing-profile',
      tenant: 'tenant-1',
      client_id: 'client-1',
      is_default: true,
      is_active: true,
    }],
    client_billing_cycles: [{
      billing_cycle_id: 'cycle-1',
      tenant: 'tenant-1',
      client_id: 'client-1',
      effective_date: '2025-02-01',
    }],
    clients: [{
      client_id: 'client-1',
      tenant: 'tenant-1',
      client_name: 'Acme Corp',
    }],
    invoices: [],
    recurring_service_periods: [buildClientCadenceServicePeriodRow()],
    client_billing_settings: [],
    default_billing_settings: [],
    ticket_materials: [],
    project_materials: [],
  };

  const knex = vi.fn((tableName: string) => {
    const table = normalizeTableName(tableName);
    return createQueryBuilder(rowsByTable[table] ?? [], table);
  }) as any;
  knex.raw = vi.fn((sql: string) => sql);

  const calculateBilling = vi.fn(async () => ({
    charges: [{
      type: 'fixed',
      serviceName: 'Managed Support',
      rate: 15000,
      total: 15000,
      quantity: 1,
      client_contract_line_id: 'contract-line-1',
      servicePeriodStart: '2025-02-01',
      servicePeriodEnd: '2025-03-01',
      billingTiming: 'advance',
    }],
    discounts: [],
    adjustments: [],
    totalAmount: 15000,
    finalAmount: 15000,
    currency_code: 'USD',
  }));

  return {
    rowsByTable,
    knex,
    createTenantKnex: vi.fn(async () => ({ knex })),
    withTransaction: vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) =>
      callback(knex),
    ),
    validateClientBillingEmail: vi.fn(async () => ({ valid: true })),
    getClientDetails: vi.fn(async () => ({
      client_id: 'client-1',
      client_name: 'Acme Corp',
      tax_region: 'US-WA',
    })),
    calculateAndDistributeTax: vi.fn(async () => 0),
    claimRecurringServicePeriodsForSelectionInputs: vi.fn(async () => undefined),
    persistInvoiceCharges: vi.fn(async () => 0),
    reconcileAutomaticInvoiceAdjustments: vi.fn(async () => ({ automaticDiscountAmount: 0 })),
    updateInvoiceTotalsAndRecordTransaction: vi.fn(async () => undefined),
    getNextBillingDate: vi.fn(async () => '2025-03-01T00:00:00.000Z'),
    getDueDate: vi.fn(async () => '2025-03-15'),
    selectDueRecurringServicePeriodsForBillingWindow: vi.fn(async () => ({
      'contract-line-1': {
        duePosition: 'advance',
        servicePeriodStart: '2025-02-01',
        servicePeriodEnd: '2025-03-01',
        servicePeriodStartExclusive: '2025-02-01',
        servicePeriodEndExclusive: '2025-03-01',
        coverageRatio: 1,
      },
    })),
    calculateBilling,
    calculateBillingForExecutionWindow: vi.fn(async (...args: any[]) => calculateBilling(...args)),
    getFullInvoiceById: vi.fn(async (_knex: unknown, _tenant: string, invoiceId: string) => ({
      invoice_id: invoiceId,
      status: 'draft',
      invoice_charges: [],
    })),
    getClientDefaultTaxRegionCode: vi.fn(async () => 'US-WA'),
    getInitialInvoiceTaxSource: vi.fn(async () => 'internal'),
    shouldUseTaxDelegation: vi.fn(async () => false),
    resolveEffectiveTaxSourceForClientInternal: vi.fn(async () => ({ taxSource: 'internal', isOverride: false })),
    getClientContractPurchaseOrderContext: vi.fn(async () => ({ po_number: null })),
    getPurchaseOrderConsumedCents: vi.fn(async () => 0),
    computePurchaseOrderOverage: vi.fn(),
    getClientCredit: vi.fn(async () => 0),
    applyCreditToInvoice: vi.fn(async () => undefined),
    finalizeInvoiceWithKnex: vi.fn(async () => undefined),
    getAnalyticsAsync: vi.fn(async () => ({
      analytics: { capture: vi.fn() },
      AnalyticsEvents: { INVOICE_GENERATED: 'invoice_generated' },
    })),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        {
          user_id: 'user-1',
          email: 'billing@example.com',
          tenant: 'tenant-1',
          user_type: 'internal',
        },
        { tenant: 'tenant-1' },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(() => true),
}));

vi.mock('@alga-psa/db', () => ({
  resolveTenantToday: async () => (await import('@js-temporal/polyfill')).Temporal.Now.plainDateISO('UTC'),
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: mocks.withTransaction,
  requireTenantId: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@alga-psa/shared/services/numberingService', () => ({
  SharedNumberingService: {
    getNextNumber: vi.fn(async () => 'INV-2001'),
  },
}));

vi.mock('../../../../../packages/billing/src/services/invoiceService', () => ({
  validateClientBillingEmail: mocks.validateClientBillingEmail,
  getClientDetails: mocks.getClientDetails,
  calculateAndDistributeTax: mocks.calculateAndDistributeTax,
  claimRecurringServicePeriodsForSelectionInputs: mocks.claimRecurringServicePeriodsForSelectionInputs,
  persistInvoiceCharges: mocks.persistInvoiceCharges,
  updateInvoiceTotalsAndRecordTransaction: mocks.updateInvoiceTotalsAndRecordTransaction,
}));

vi.mock('../../../../../packages/billing/src/services/invoiceAutomaticAdjustments', () => ({
  reconcileAutomaticInvoiceAdjustments: mocks.reconcileAutomaticInvoiceAdjustments,
}));

vi.mock('../../../../../packages/billing/src/actions/billingAndTax', () => ({
  getNextBillingDate: mocks.getNextBillingDate,
  getDueDate: mocks.getDueDate,
}));

vi.mock('../../../../../packages/billing/src/lib/billing/billingEngine', () => ({
  UnresolvedCatalogPricingError: class UnresolvedCatalogPricingError extends Error {},
  BillingEngine: class {
    static forTransaction() {
      return new this();
    }
    selectDueRecurringServicePeriodsForBillingWindow =
      mocks.selectDueRecurringServicePeriodsForBillingWindow;
    calculateBilling = mocks.calculateBilling;
    calculateBillingForExecutionWindow = mocks.calculateBillingForExecutionWindow;
    rolloverUnapprovedTime = vi.fn(async () => undefined);
  },
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: {
    getFullInvoiceById: mocks.getFullInvoiceById,
  },
}));

vi.mock('@alga-psa/shared/billingClients', () => ({
  getClientDefaultTaxRegionCode: mocks.getClientDefaultTaxRegionCode,
}));

vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  getInitialInvoiceTaxSource: mocks.getInitialInvoiceTaxSource,
  shouldUseTaxDelegation: mocks.shouldUseTaxDelegation,
}));

vi.mock('../../../../../packages/billing/src/lib/billing/resolveEffectiveTaxSource', () => ({
  resolveEffectiveTaxSourceForClientInternal: mocks.resolveEffectiveTaxSourceForClientInternal,
}));

vi.mock('../../../../../packages/billing/src/services/purchaseOrderService', () => ({
  computePurchaseOrderOverage: mocks.computePurchaseOrderOverage,
  getClientContractPurchaseOrderContext: mocks.getClientContractPurchaseOrderContext,
  getPurchaseOrderConsumedCents: mocks.getPurchaseOrderConsumedCents,
}));

vi.mock('../../../../../packages/billing/src/models/clientContractLine', () => ({
  default: {
    getClientCredit: mocks.getClientCredit,
  },
}));

vi.mock('../../../../../packages/billing/src/actions/creditActions', () => ({
  applyCreditToInvoice: mocks.applyCreditToInvoice,
}));

vi.mock('../../../../../packages/billing/src/actions/invoiceModification', () => ({
  finalizeInvoiceWithKnex: mocks.finalizeInvoiceWithKnex,
}));

vi.mock('../../../../../packages/billing/src/services/taxService', () => ({
  TaxService: class TaxService {
    ensureDefaultTaxSettings = vi.fn(async () => undefined);
  },
}));

vi.mock('../../../../../packages/billing/src/lib/authHelpers', () => ({
  getAnalyticsAsync: mocks.getAnalyticsAsync,
}));

vi.mock('../../../../../packages/billing/src/actions/recurringApprovalBlockers', () => ({
  detectRecurringApprovalBlockers: vi.fn(async () => new Map()),
  formatApprovalBlockedReason: vi.fn((count: number) => `Blocked: ${count}`),
}));

vi.mock('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments')>()),
  resolveContractChangeChargesForWindow: vi.fn(async () => []),
  releaseOrphanedContractAdjustments: vi.fn(async () => undefined),
  reconcileContractChangeAdjustmentsForInvoice: vi.fn(async () => ({
    changed: false,
    settledInvoiceId: null,
    amountCents: 0,
  })),
}));

vi.mock('@alga-psa/billing/lib/billing/reconcileAutomaticInvoiceDiscounts', () => ({
  reconcileAutomaticInvoiceAdjustments: vi.fn(async () => 0),
}));

const { generateInvoiceForNormalizedSelectionInputs } = await import(
  '../../../../../packages/billing/src/actions/invoiceGeneration'
);

const mockUser = {
  user_id: 'user-1',
  email: 'billing@example.com',
  tenant: 'tenant-1',
  user_type: 'internal',
} as any;

function buildSelection() {
  return [
    buildClientCadenceDueSelectionInput({
      clientId: 'client-1',
      scheduleKey: 'schedule:tenant-1:contract-line-1:client:advance',
      periodKey: 'period:2025-02-01:2025-03-01',
      windowStart: '2025-02-01',
      windowEnd: '2025-03-01',
    }),
  ];
}

describe('generateInvoiceForNormalizedSelectionInputs billing settings fallback & precedence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rowsByTable.invoices.length = 0;
    mocks.rowsByTable.client_billing_settings.length = 0;
    mocks.rowsByTable.default_billing_settings.length = 0;
    mocks.rowsByTable.recurring_service_periods.splice(
      0,
      mocks.rowsByTable.recurring_service_periods.length,
      buildClientCadenceServicePeriodRow(),
    );
  });

  it('succeeds for a positive-amount invoice when neither client_billing_settings nor default_billing_settings exists', async () => {
    mocks.calculateBilling.mockResolvedValueOnce({
      charges: [{
        type: 'fixed',
        serviceName: 'Managed Support',
        rate: 15000,
        total: 15000,
        quantity: 1,
        client_contract_line_id: 'contract-line-1',
        servicePeriodStart: '2025-02-01',
        servicePeriodEnd: '2025-03-01',
        billingTiming: 'advance',
      }],
      discounts: [],
      adjustments: [],
      totalAmount: 15000,
      finalAmount: 15000,
      currency_code: 'USD',
    });

    const result = await generateInvoiceForNormalizedSelectionInputs({
      user: mockUser,
      tenant: 'tenant-1',
      knex: mocks.knex,
      normalizedSelectorInputs: buildSelection(),
      bridgeMetadata: { billingCycleId: 'cycle-1' },
    });

    expect(result).toMatchObject({ invoice_id: 'invoice-created' });
    expect(mocks.rowsByTable.invoices).toHaveLength(1);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });

  it('creates a zero-dollar invoice as normal (not suppressed, not auto-finalized) when no settings rows exist', async () => {
    mocks.calculateBilling.mockResolvedValueOnce({
      charges: [],
      discounts: [],
      adjustments: [],
      totalAmount: 0,
      finalAmount: 0,
      currency_code: 'USD',
    });

    const result = await generateInvoiceForNormalizedSelectionInputs({
      user: mockUser,
      tenant: 'tenant-1',
      knex: mocks.knex,
      normalizedSelectorInputs: buildSelection(),
      bridgeMetadata: { billingCycleId: 'cycle-1' },
    });

    expect(result).toMatchObject({ invoice_id: 'invoice-created', status: 'draft' });
    expect(mocks.rowsByTable.invoices).toHaveLength(1);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });

  it('uses default_billing_settings over in-memory defaults for suppression and auto-finalization', async () => {
    mocks.rowsByTable.default_billing_settings.push({
      tenant: 'tenant-1',
      suppress_zero_dollar_invoices: true,
      zero_dollar_invoice_handling: 'finalized',
    });

    // Empty zero-dollar invoice -> suppressed by default_billing_settings
    mocks.calculateBilling.mockResolvedValueOnce({
      charges: [],
      discounts: [],
      adjustments: [],
      totalAmount: 0,
      finalAmount: 0,
      currency_code: 'USD',
    });

    const suppressed = await generateInvoiceForNormalizedSelectionInputs({
      user: mockUser,
      tenant: 'tenant-1',
      knex: mocks.knex,
      normalizedSelectorInputs: buildSelection(),
      bridgeMetadata: { billingCycleId: 'cycle-1' },
    });
    expect(suppressed).toBeNull();
    expect(mocks.rowsByTable.invoices).toHaveLength(0);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();

    // Zero-dollar invoice with persistable charge -> not suppressed, finalized per default_billing_settings
    mocks.calculateBilling.mockResolvedValueOnce({
      charges: [{
        type: 'fixed',
        serviceName: 'Included Support',
        rate: 0,
        total: 0,
        quantity: 1,
        client_contract_line_id: 'contract-line-1',
        servicePeriodStart: '2025-02-01',
        servicePeriodEnd: '2025-03-01',
        billingTiming: 'advance',
      }],
      discounts: [],
      adjustments: [],
      totalAmount: 0,
      finalAmount: 0,
      currency_code: 'USD',
    });

    const finalized = await generateInvoiceForNormalizedSelectionInputs({
      user: mockUser,
      tenant: 'tenant-1',
      knex: mocks.knex,
      normalizedSelectorInputs: buildSelection(),
      bridgeMetadata: { billingCycleId: 'cycle-1' },
    });
    expect(finalized).toMatchObject({ invoice_id: 'invoice-created' });
    expect(mocks.finalizeInvoiceWithKnex).toHaveBeenCalledWith(
      'invoice-created',
      mocks.knex,
      'tenant-1',
      'user-1',
    );
  });

  it('prefers client_billing_settings over default_billing_settings per field', async () => {
    mocks.rowsByTable.default_billing_settings.push({
      tenant: 'tenant-1',
      suppress_zero_dollar_invoices: true,
      zero_dollar_invoice_handling: 'finalized',
    });
    mocks.rowsByTable.client_billing_settings.push({
      tenant: 'tenant-1',
      client_id: 'client-1',
      suppress_zero_dollar_invoices: false,
      zero_dollar_invoice_handling: 'normal',
    });

    mocks.calculateBilling.mockResolvedValueOnce({
      charges: [],
      discounts: [],
      adjustments: [],
      totalAmount: 0,
      finalAmount: 0,
      currency_code: 'USD',
    });

    const result = await generateInvoiceForNormalizedSelectionInputs({
      user: mockUser,
      tenant: 'tenant-1',
      knex: mocks.knex,
      normalizedSelectorInputs: buildSelection(),
      bridgeMetadata: { billingCycleId: 'cycle-1' },
    });

    // Client override disables suppression and sets handling to 'normal'
    expect(result).toMatchObject({ invoice_id: 'invoice-created' });
    expect(mocks.rowsByTable.invoices).toHaveLength(1);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();

    // Reverse: client enables finalized handling while default_billing_settings is absent
    mocks.rowsByTable.invoices.length = 0;
    mocks.rowsByTable.default_billing_settings.length = 0;
    mocks.rowsByTable.client_billing_settings[0] = {
      tenant: 'tenant-1',
      client_id: 'client-1',
      suppress_zero_dollar_invoices: false,
      zero_dollar_invoice_handling: 'finalized',
    };

    mocks.calculateBilling.mockResolvedValueOnce({
      charges: [],
      discounts: [],
      adjustments: [],
      totalAmount: 0,
      finalAmount: 0,
      currency_code: 'USD',
    });

    await generateInvoiceForNormalizedSelectionInputs({
      user: mockUser,
      tenant: 'tenant-1',
      knex: mocks.knex,
      normalizedSelectorInputs: buildSelection(),
      bridgeMetadata: { billingCycleId: 'cycle-1' },
    });

    expect(mocks.finalizeInvoiceWithKnex).toHaveBeenCalledTimes(1);
  });
});
