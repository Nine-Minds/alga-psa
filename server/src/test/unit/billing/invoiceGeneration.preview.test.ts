import { beforeEach, describe, expect, it, vi } from 'vitest';
import { commercialTimeEntryRowFilter } from '../../../../test-utils/commercialTimeEntryMock';
import { Temporal } from '@js-temporal/polyfill';
import {
  buildClientCadenceDueSelectionInput,
  buildContractCadenceDueSelectionInput,
} from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import { ManualInvoiceError } from '../../../../../packages/billing/src/errors/manualInvoiceErrors';

// Step 5 of the charge-attribution chain reads the client's default billing
// profile from the database. These suites mock knex, so the read is stubbed —
// attribution is covered by the resolver unit tests and the profile integration
// suites, which run against a real schema.
vi.mock('@alga-psa/shared/billingClients/billingProfiles', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfilesModuleStub(importOriginal as any));
vi.mock('@alga-psa/shared/billingClients/billingProfileSettings', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfileSettingsModuleStub(importOriginal as any));


type Row = Record<string, any>;

const adjustmentPreview = vi.hoisted(() => vi.fn());
vi.mock('../../../../../packages/billing/src/services/invoiceAutomaticAdjustments', () => ({
  previewAutomaticInvoiceDiscounts: adjustmentPreview,
  reconcileAutomaticInvoiceAdjustments: vi.fn(async () => ({ automaticDiscountAmount: 0 })),
}));

// The preview taxes through the tenant's TaxService, which resolves its own
// tenant (createTenantKnex) and rate tables. This suite mocks knex with no
// tenant context, so replace only the TaxService-backed edge: the real
// discount allocation (computeTaxAfterDiscounts) still runs, with a
// deterministic 5% regional calculator matching the fixtures' tax_rate.
const previewTax = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../../../../../packages/billing/src/lib/billing/taxAfterDiscounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../packages/billing/src/lib/billing/taxAfterDiscounts')>();
  previewTax.fn.mockImplementation(async (charges, _clientId, _cycleEnd, defaultTaxRegion, _currency, adjustments) =>
    actual.computeTaxAfterDiscounts({
      charges,
      chargeItemIds: adjustments?.chargeItemIds ?? [],
      discounts: adjustments?.discounts ?? [],
      defaultTaxRegion,
      calculateRegionTax: async (_region, taxableBase) => Math.round(taxableBase * 0.05),
    }),
  );
  return { ...actual, calculatePreviewTaxAfterDiscounts: previewTax.fn };
});

// Unknown preview failures surface only a coded UNEXPECTED result whose message
// carries a short support reference; the raw cause stays in the server log.
const UNEXPECTED_PREVIEW_FAILURE = {
  error: expect.stringMatching(
    /^Something went wrong generating the invoice\. Quote reference [0-9a-f]{8} when contacting support\.$/,
  ),
  code: 'UNEXPECTED',
  params: { ref: expect.stringMatching(/^[0-9a-f]{8}$/) },
};

function expectReferenceInMessage(result: any): void {
  expect(result.error).toContain(result.params.ref);
}

function normalizeTableName(tableName: string): string {
  return tableName.split(/\s+as\s+/i)[0].trim();
}

function normalizeColumn(column: string): string {
  return column.replace(/^.*\./, '').replace(/\s+as\s+.*$/i, '').trim();
}

function applyOperator(rowValue: any, operator: string, expected: any): boolean {
  switch (operator) {
    case '=':
      return rowValue === expected;
    case '>=':
      return String(rowValue) >= String(expected);
    case '<=':
      return String(rowValue) <= String(expected);
    case '>':
      return String(rowValue) > String(expected);
    case '<':
      return String(rowValue) < String(expected);
    default:
      return rowValue === expected;
  }
}

function buildClientCadenceServicePeriodRow(overrides: Row = {}): Row {
  return {
    record_id: 'rsp-client-1',
    tenant: 'tenant-1',
    cadence_owner: 'client',
    obligation_id: 'line-1',
    // This query stub supplies joined rows, including the contract owner.
    owner_client_id: 'client-1',
    client_id: 'client-1',
    schedule_key: 'schedule:tenant-1:line-1:client:arrears',
    period_key: 'period:2025-01-01:2025-02-01',
    service_period_start: '2025-01-01',
    service_period_end: '2025-02-01',
    invoice_window_start: '2025-02-01',
    invoice_window_end: '2025-03-01',
    lifecycle_state: 'generated',
    revision: 1,
    invoice_id: null,
    ...overrides,
  };
}

function buildContractCadenceServicePeriodRow(overrides: Row = {}): Row {
  return {
    record_id: 'rsp-contract-1',
    tenant: 'tenant-1',
    cadence_owner: 'contract',
    obligation_id: 'line-1',
    client_id: 'client-1',
    contract_id: 'contract-1',
    schedule_key: 'schedule:tenant-1:line-1:contract:arrears',
    period_key: 'period:2025-01-01:2025-02-01',
    service_period_start: '2025-01-01',
    service_period_end: '2025-02-01',
    invoice_window_start: '2025-02-08',
    invoice_window_end: '2025-03-08',
    lifecycle_state: 'generated',
    revision: 1,
    invoice_id: null,
    ...overrides,
  };
}

// Rows written through the stubbed knex, so creation can be compared with preview.
const insertedRows: Array<{ table: string; row: Record<string, any> }> = [];

function createQueryBuilder(rows: Row[], raw: (sql: string) => string, tableName = '') {
  let resultRows = [...rows];

  const builder: any = {
    where: vi.fn((columnOrCriteria: string | Record<string, any> | ((this: any) => void), operatorOrValue?: any, maybeValue?: any) => {
      if (typeof columnOrCriteria === 'function') {
        const scopedWhere: any = {
          where: vi.fn(() => scopedWhere),
          orWhere: vi.fn(() => scopedWhere),
          orWhereNull: vi.fn(() => scopedWhere),
          orWhereNotNull: vi.fn(() => scopedWhere),
        };
        columnOrCriteria.call(scopedWhere, scopedWhere);
        return builder;
      }

      if (typeof columnOrCriteria === 'string') {
        const column = normalizeColumn(columnOrCriteria);
        const operator = maybeValue === undefined ? '=' : operatorOrValue;
        const expected = maybeValue === undefined ? operatorOrValue : maybeValue;
        resultRows = resultRows.filter((row) => applyOperator(row[column], operator, expected));
        return builder;
      }

      const criteria = columnOrCriteria;
      resultRows = resultRows.filter((row) =>
        Object.entries(criteria).every(([key, expected]) => row[normalizeColumn(key)] === expected),
      );
      return builder;
    }),
    orWhere: vi.fn(() => builder),
    andWhere: vi.fn(() => builder),
    whereIn: vi.fn((column: string, values: any[]) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => values.includes(row[normalized]));
      return builder;
    }),
    whereNotNull: vi.fn((column: string) => {
      resultRows = resultRows.filter((row) => row[normalizeColumn(column)] != null);
      return builder;
    }),
    whereNull: vi.fn((column: string) => {
      resultRows = resultRows.filter((row) => row[normalizeColumn(column)] == null);
      return builder;
    }),
    whereNotIn: vi.fn((column: string, values: any[]) => {
      resultRows = resultRows.filter((row) => !values.includes(row[normalizeColumn(column)]));
      return builder;
    }),
    whereRaw: vi.fn((sql: string) => {
      const commercialOnly = commercialTimeEntryRowFilter(sql);
      if (!commercialOnly) throw new Error(`Unsupported whereRaw expression: ${sql}`);
      resultRows = resultRows.filter(commercialOnly);
      return builder;
    }),
    distinct: vi.fn(() => builder),
    select: vi.fn(() => builder),
    first: vi.fn(async () => resultRows[0]),
    join: vi.fn(() => builder),
    leftJoin: vi.fn(() => builder),
    // The ticket→project resolver is joined as raw SQL (alga-2026-0002622).
    joinRaw: vi.fn(() => builder),
    orderBy: vi.fn(() => builder),
    // fetchTenantParty orders tenant locations billing-address-first.
    orderByRaw: vi.fn(() => builder),
    insert: vi.fn((row: Record<string, any>) => {
      insertedRows.push({ table: tableName, row });
      return { returning: async () => [{ ...row, invoice_id: 'created-invoice-1' }] };
    }),
    update: vi.fn(async () => 1),
    delete: vi.fn(async () => 1),
    forUpdate: vi.fn(() => builder),
    raw,
    then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(resultRows).then(resolve, reject),
  };

  return builder;
}

// Tenant timezone the stubbed resolveTenantToday reads (null = no saved timezone).
const tenantTimeZone = vi.hoisted(() => ({ value: null as string | null }));

const mocks = vi.hoisted(() => {
  const missingTables = new Set<string>();
  const rowsByTable: Record<string, Row[]> = {
    client_billing_profiles: [{
      billing_profile_id: 'unit-test-default-billing-profile',
      tenant: 'tenant-1',
      client_id: 'client-1',
      is_default: true,
      is_active: true,
    }],
    client_billing_cycles: [
      {
        billing_cycle_id: 'cycle-1',
        tenant: 'tenant-1',
        client_id: 'client-1',
        effective_date: '2025-02-01',
      },
    ],
    clients: [
      {
        client_id: 'client-1',
        tenant: 'tenant-1',
        client_name: 'Acme Corp',
      },
      {
        client_id: 'tenant-client-1',
        tenant: 'tenant-1',
        client_name: 'AlgaPSA',
        address: '500 Billing Ave',
      },
    ],
    tenant_companies: [
      {
        tenant: 'tenant-1',
        is_default: true,
        client_id: 'tenant-client-1',
      },
    ],
    // Joined contract-line / client-assignment row for selection ownership checks.
    contract_lines: [{
      contract_line_id: 'line-1',
      contract_id: 'contract-1',
      tenant: 'tenant-1',
      client_id: 'client-1',
      line_profile_id: null,
      contract_profile_id: null,
    }],
    recurring_service_periods: [buildClientCadenceServicePeriodRow()],
  };

  const raw = vi.fn((sql: string) => sql);
  const knex = vi.fn((tableName: string) => {
    const normalizedTableName = normalizeTableName(tableName);
    if (missingTables.has(normalizedTableName)) {
      throw new Error(`relation "${normalizedTableName}" does not exist`);
    }

    return createQueryBuilder(rowsByTable[normalizedTableName] ?? [], raw, normalizedTableName);
  }) as any;
  knex.raw = raw;

  const createTenantKnex = vi.fn(async () => ({ knex }));
  const withTransaction = vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) =>
    callback(knex),
  );
  const getClientDetails = vi.fn(async () => ({
    client_id: 'client-1',
    client_name: 'Acme Corp',
    location_address: '100 Main St',
    tax_region: 'US-NY',
  }));
  const validateClientBillingEmail = vi.fn(async () => ({ valid: true }));
  const getNextBillingDate = vi.fn(async () => '2025-03-01');
  const getDueDate = vi.fn(async () => '2025-03-15');
  const getClientDefaultTaxRegionCode = vi.fn(async () => 'US-NY');
  const getClientLogoUrl = vi.fn(async () => null);
  const getClientContractPurchaseOrderContext = vi.fn(async () => ({ po_number: null, po_amount: null }));
  const getPurchaseOrderConsumedCents = vi.fn(async () => 0);
  const computePurchaseOrderOverage = vi.fn(
    ({
      authorizedCents,
      consumedCents,
      invoiceTotalCents,
    }: {
      authorizedCents: number;
      consumedCents: number;
      invoiceTotalCents: number;
    }) => ({
      authorizedCents,
      consumedCents,
      remainingCents: authorizedCents - consumedCents,
      invoiceTotalCents,
      overageCents: Math.max(0, invoiceTotalCents - Math.max(0, authorizedCents - consumedCents)),
    }),
  );
  const hasPermission = vi.fn(() => true);
  const selectDueRecurringServicePeriodsForBillingWindow = vi.fn(async () => ({
    'contract-line-1': {
      duePosition: 'arrears',
      servicePeriodStart: '2025-01-01',
      servicePeriodEnd: '2025-02-01',
      servicePeriodStartExclusive: '2025-01-01',
      servicePeriodEndExclusive: '2025-02-01',
      coverageRatio: 1,
    },
  }));
  const calculateBilling = vi.fn(async () => ({
    charges: [
      {
        type: 'product',
        serviceId: 'service-1',
        serviceName: 'Managed Router',
        quantity: 1,
        rate: 4000,
        total: 4000,
        tax_amount: 200,
        tax_rate: 5,
        tax_region: 'US-NY',
        is_taxable: true,
        servicePeriodStart: '2025-01-01',
        servicePeriodEnd: '2025-02-01',
        billingTiming: 'arrears',
      },
    ],
    discounts: [],
    adjustments: [],
    totalAmount: 4000,
    finalAmount: 4000,
    currency_code: 'USD',
  }));

  return {
    missingTables,
    rowsByTable,
    createTenantKnex,
    withTransaction,
    getClientDetails,
    validateClientBillingEmail,
    getNextBillingDate,
    getDueDate,
    getClientDefaultTaxRegionCode,
    getClientLogoUrl,
    getClientContractPurchaseOrderContext,
    getPurchaseOrderConsumedCents,
    computePurchaseOrderOverage,
    hasPermission,
    selectDueRecurringServicePeriodsForBillingWindow,
    calculateBilling,
    calculateBillingForExecutionWindow: vi.fn(async (...args: any[]) => calculateBilling(...args)),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        {
          user_id: 'user-1',
          email: 'billing@example.com',
          first_name: 'Bill',
          last_name: 'Admin',
          username: 'billing-admin',
          image: null,
          tenant: 'tenant-1',
          user_type: 'internal',
          contact_id: 'contact-1',
        },
        { tenant: 'tenant-1' },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: mocks.hasPermission,
}));

vi.mock('@alga-psa/db', () => ({
  // Real conversion at the helper boundary; clock from Temporal.Now.instant (fake timers).
  resolveTenantToday: async () => {
    const { localDateForInstant } = await import('../../../../../packages/db/src/lib/workDate');
    const { Temporal: T } = await import('@js-temporal/polyfill');
    return localDateForInstant(T.Now.instant(), tenantTimeZone.value);
  },
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: mocks.withTransaction,
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('../../../../../packages/billing/src/services/invoiceService', () => ({
  getClientDetails: mocks.getClientDetails,
  validateClientBillingEmail: mocks.validateClientBillingEmail,
  calculateAndDistributeTax: vi.fn(),
  persistInvoiceCharges: vi.fn(),
  updateInvoiceTotalsAndRecordTransaction: vi.fn(),
}));

vi.mock('../../../../../packages/billing/src/actions/billingAndTax', () => ({
  getNextBillingDate: mocks.getNextBillingDate,
  getDueDate: mocks.getDueDate,
}));

vi.mock('@alga-psa/shared/services/numberingService', () => ({
  SharedNumberingService: { getNextNumber: vi.fn(async () => 'INV-1000') },
}));

vi.mock('@alga-psa/shared/billingClients', () => ({
  getClientDefaultTaxRegionCode: mocks.getClientDefaultTaxRegionCode,
}));

vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrl: mocks.getClientLogoUrl,
  getClientDocumentLogoUrl: mocks.getClientLogoUrl,
}));

vi.mock('../../../../../packages/billing/src/services/purchaseOrderService', () => ({
  computePurchaseOrderOverage: mocks.computePurchaseOrderOverage,
  getClientContractPurchaseOrderContext: mocks.getClientContractPurchaseOrderContext,
  getPurchaseOrderConsumedCents: mocks.getPurchaseOrderConsumedCents,
}));

vi.mock('../../../../../packages/billing/src/lib/billing/billingEngine', () => ({
  // Re-exported from the real module: generation catches this to surface the
  // unresolved-item block (D10), so a mock without it turns a caught,
  // explained refusal into an unrelated crash.
  UnresolvedCatalogPricingError: class UnresolvedCatalogPricingError extends Error {
    items: Array<{ kind: string; id: string; label: string }>;
    constructor(message: string, items: Array<{ kind: string; id: string; label: string }> = []) {
      super(message);
      this.name = 'UnresolvedCatalogPricingError';
      this.items = items;
    }
  },
  BillingEngine: class {
    static forTransaction() {
      return new this();
    }
    selectDueRecurringServicePeriodsForBillingWindow =
      mocks.selectDueRecurringServicePeriodsForBillingWindow;
    calculateBilling = mocks.calculateBilling;
    calculateBillingForExecutionWindow = mocks.calculateBillingForExecutionWindow;
  },
}));

// Creation (used by the preview-vs-created date test) runs with no pending contract events.
vi.mock('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments')>()),
  resolveContractChangeChargesForWindow: vi.fn(async () => []),
  releaseOrphanedContractAdjustments: vi.fn(async () => undefined),
  reconcileContractChangeAdjustmentsForInvoice: vi.fn(async () => ({ changed: false, settledInvoiceId: null, amountCents: 0 })),
}));
vi.mock('../../../../../packages/billing/src/models/clientContractLine', () => ({
  default: { getClientCredit: vi.fn(async () => 0) },
}));
vi.mock('../../../../../packages/billing/src/lib/authHelpers', () => ({
  getAnalyticsAsync: vi.fn(async () => ({ analytics: { capture: vi.fn() }, AnalyticsEvents: { INVOICE_GENERATED: 'invoice_generated' } })),
}));
vi.mock('../../../../../packages/billing/src/services/pdfGenerationService', () => ({
  createPDFGenerationService: vi.fn(),
}));
vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  getInitialInvoiceTaxSource: vi.fn(async () => 'internal'),
  shouldUseTaxDelegation: vi.fn(async () => false),
}));
vi.mock('../../../../../packages/billing/src/lib/billing/resolveEffectiveTaxSource', () => ({
  resolveEffectiveTaxSourceForClientInternal: vi.fn(async () => ({ taxSource: 'internal', isOverride: false })),
}));

const {
  previewInvoice,
  previewInvoiceForSelectionInput,
  getPurchaseOrderOverageForSelectionInput,
  generateInvoiceForSelectionInput,
  createInvoiceFromBillingResult,
} = await import(
  '../../../../../packages/billing/src/actions/invoiceGeneration'
);

describe('invoice preview recurring timing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    tenantTimeZone.value = null;
    insertedRows.length = 0;
    adjustmentPreview.mockResolvedValue({ discounts: [] });
    mocks.missingTables.clear();
    mocks.hasPermission.mockReturnValue(true);
    mocks.validateClientBillingEmail.mockResolvedValue({ valid: true });
    mocks.getClientDetails.mockResolvedValue({
      client_id: 'client-1',
      client_name: 'Acme Corp',
      location_address: '100 Main St',
      tax_region: 'US-NY',
    });
    mocks.getNextBillingDate.mockResolvedValue('2025-03-01');
    mocks.getDueDate.mockResolvedValue('2025-03-15');
    mocks.getClientDefaultTaxRegionCode.mockResolvedValue('US-NY');
    mocks.getClientLogoUrl.mockResolvedValue(null);
    mocks.getClientContractPurchaseOrderContext.mockResolvedValue({ po_number: null, po_amount: null });
    mocks.getPurchaseOrderConsumedCents.mockResolvedValue(0);
    mocks.rowsByTable.recurring_service_periods.splice(
      0,
      mocks.rowsByTable.recurring_service_periods.length,
      buildClientCadenceServicePeriodRow(),
      buildContractCadenceServicePeriodRow(),
    );
    mocks.computePurchaseOrderOverage.mockImplementation(
      ({
        authorizedCents,
        consumedCents,
        invoiceTotalCents,
      }: {
        authorizedCents: number;
        consumedCents: number;
        invoiceTotalCents: number;
      }) => ({
        authorizedCents,
        consumedCents,
        remainingCents: authorizedCents - consumedCents,
        invoiceTotalCents,
        overageCents: Math.max(0, invoiceTotalCents - Math.max(0, authorizedCents - consumedCents)),
      }),
    );
    mocks.selectDueRecurringServicePeriodsForBillingWindow.mockResolvedValue({
      'contract-line-1': {
        duePosition: 'arrears',
        servicePeriodStart: '2025-01-01',
        servicePeriodEnd: '2025-02-01',
        servicePeriodStartExclusive: '2025-01-01',
        servicePeriodEndExclusive: '2025-02-01',
        coverageRatio: 1,
      },
    });
    mocks.calculateBilling.mockResolvedValue({
      charges: [
        {
          type: 'product',
          serviceId: 'service-1',
          serviceName: 'Managed Router',
          quantity: 1,
          rate: 4000,
          total: 4000,
          tax_amount: 200,
          tax_rate: 5,
          tax_region: 'US-NY',
          is_taxable: true,
          servicePeriodStart: '2025-01-01',
          servicePeriodEnd: '2025-02-01',
          billingTiming: 'arrears',
        },
      ],
      discounts: [],
      adjustments: [],
      totalAmount: 4000,
      finalAmount: 4000,
      currency_code: 'USD',
    });
    mocks.calculateBillingForExecutionWindow.mockResolvedValue({
      charges: [
        {
          type: 'product',
          serviceId: 'service-1',
          serviceName: 'Managed Router',
          quantity: 1,
          rate: 4000,
          total: 4000,
          tax_amount: 200,
          tax_rate: 5,
          tax_region: 'US-NY',
          is_taxable: true,
          client_contract_id: 'contract-1',
          contract_name: 'Zenith Annual Support',
          servicePeriodStart: '2025-01-01',
          servicePeriodEnd: '2025-02-01',
          billingTiming: 'arrears',
        },
      ],
      discounts: [],
      adjustments: [],
      totalAmount: 4000,
      finalAmount: 4000,
      currency_code: 'USD',
    });
  });

  it('renders shared automatic settlements instead of the legacy engine discount estimate', async () => {
    const calculated = await mocks.calculateBillingForExecutionWindow();
    mocks.calculateBillingForExecutionWindow.mockResolvedValue({
      ...calculated,
      discounts: [{ discount_id: 'legacy', discount_name: 'Wrong legacy base', amount: 3200 }],
    } as any);
    const automaticDiscounts = [
      { discount_id: 'line-term', discount_name: 'Line 10%', discount_type: 'percentage', value: 10, amount: 400 },
      { discount_id: 'contract-term', discount_name: 'Contract fixed', discount_type: 'fixed', value: 2500, amount: 2500 },
    ];
    adjustmentPreview.mockResolvedValue({ discounts: automaticDiscounts, chargeItemIds: ['charge-line-1'] });
    const result = await previewInvoice('cycle-1');
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ description: 'Line 10%', total: -400 }),
      expect.objectContaining({ description: 'Contract fixed', total: -2500 }),
    ]));
    expect(result.data.items.some((item) => item.description === 'Wrong legacy base')).toBe(false);
    expect(result.data.subtotal).toBe(1100);
    // Discounts lower the taxable base before tax: 4000 - 400 - 2500 = 1100,
    // taxed at 5% = 55 (not 5% of the pre-discount 4000 = 200).
    expect(result.data.tax).toBe(55);
    expect(result.data.total).toBe(1155);
    // The preview hands the helper the discounts and line ids it allocates by.
    expect(previewTax.fn).toHaveBeenCalledWith(
      calculated.charges, 'client-1', expect.any(String), expect.any(String), 'USD',
      { discounts: automaticDiscounts, chargeItemIds: ['charge-line-1'] },
    );
    expect(adjustmentPreview).toHaveBeenCalledWith(
      expect.anything(), 'tenant-1', 'client-1', calculated.charges, expect.any(String),
    );
  });

  it('previews the tenant-local invoice date: Sydney at 2026-10-18T22:00Z is due Net 30 from the 19th', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T22:00:00.000Z'));
    tenantTimeZone.value = 'Australia/Sydney';

    const result = await previewInvoice('cycle-1');

    expect(result).toMatchObject({ success: true, data: { dueDate: '2026-11-18' } });
    vi.useRealTimers();
  });

  it('preview issue date equals the created invoice_date (Sydney, 2026-10-18T22:00Z)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T22:00:00.000Z'));
    tenantTimeZone.value = 'Australia/Sydney';

    const preview = await previewInvoice('cycle-1');
    const billingResult = await mocks.calculateBillingForExecutionWindow();
    await createInvoiceFromBillingResult(
      billingResult as any, 'client-1', '2025-02-01', '2025-03-01', 'cycle-1', 'user-1',
    );

    const created = insertedRows.find((r) => r.table === 'invoices')?.row;
    expect(created?.invoice_date).toBe('2026-10-19');
    expect(preview).toMatchObject({ success: true, data: { issueDate: '2026-10-19' } });
    expect((preview as any).data.issueDate).toBe(created?.invoice_date);
    expect((preview as any).data.dueDate).toBe(created?.due_date);
    vi.useRealTimers();
  });

  it('T076: one-cycle invoice preview uses canonical service periods and still matches expected recurring totals', async () => {
    const result = await previewInvoice('cycle-1');

    expect(
      mocks.selectDueRecurringServicePeriodsForBillingWindow,
    ).toHaveBeenCalledWith('client-1', '2025-02-01', '2025-03-01');
    expect(mocks.calculateBillingForExecutionWindow).toHaveBeenCalledWith(
      'client-1',
      '2025-02-01',
      '2025-03-01',
      {
        recurringTimingSelections: {
          'contract-line-1': {
            duePosition: 'arrears',
            servicePeriodStart: '2025-01-01',
            servicePeriodEnd: '2025-02-01',
            servicePeriodStartExclusive: '2025-01-01',
            servicePeriodEndExclusive: '2025-02-01',
            coverageRatio: 1,
          },
        },
        recurringTimingSelectionSource: 'persisted',
        nonContractSelection: {
          include: false,
          timeEntryIds: [],
          usageRecordIds: [],
        },
      },
    );
    expect(result).toEqual({
      success: true,
      expectedRecurringPricingSources: [],
      data: expect.objectContaining({
        invoiceNumber: 'PREVIEW',
        // The stubbed profile identity sets no payment terms, so the preview
        // is due on Net 30 from today.
        dueDate: Temporal.Now.plainDateISO('UTC').add({ days: 30 }).toString(),
        currencyCode: 'USD',
        subtotal: 4000,
        tax: 200,
        total: 4200,
        customer: {
          name: 'Acme Corp',
          address: '100 Main St',
        },
        items: expect.arrayContaining([
          expect.objectContaining({
            description: 'Managed Router',
            quantity: 1,
            unitPrice: 4000,
            total: 4000,
          }),
        ]),
      }),
    });
  });

  it('T083: recurring invoice preview surfaces canonical service periods in preview state', async () => {
    const result = await previewInvoice('cycle-1');
    const recurringItem =
      result.success
        ? result.data.items.find((item) => item.description === 'Managed Router')
        : null;

    expect(result).toMatchObject({ success: true });
    expect(recurringItem).toMatchObject({
      description: 'Managed Router',
      servicePeriodStart: '2025-01-01',
      servicePeriodEnd: '2025-02-01',
      billingTiming: 'arrears',
    });
  });

  it('T194: preview rows keep canonical recurring detail periods when one preview charge spans multiple periods', async () => {
    const multiPeriodResult = {
      charges: [
        {
          type: 'product',
          serviceId: 'service-1',
          serviceName: 'Managed Router',
          quantity: 1,
          rate: 4000,
          total: 4000,
          tax_amount: 200,
          tax_rate: 5,
          tax_region: 'US-NY',
          is_taxable: true,
          recurringDetailPeriods: [
            {
              servicePeriodStart: '2025-01-01',
              servicePeriodEnd: '2025-02-01',
              billingTiming: 'arrears',
            },
            {
              servicePeriodStart: '2025-02-01',
              servicePeriodEnd: '2025-03-01',
              billingTiming: 'advance',
            },
          ],
        },
      ],
      discounts: [],
      adjustments: [],
      totalAmount: 4000,
      finalAmount: 4000,
      currency_code: 'USD',
    };
    mocks.calculateBilling.mockResolvedValueOnce(multiPeriodResult);
    mocks.calculateBillingForExecutionWindow.mockResolvedValueOnce(multiPeriodResult);

    const result = await previewInvoice('cycle-1');
    const recurringItem =
      result.success
        ? result.data.items.find((item) => item.description === 'Managed Router')
        : null;

    expect(result).toMatchObject({ success: true });
    expect(recurringItem).toMatchObject({
      description: 'Managed Router',
      servicePeriodStart: '2025-01-01',
      servicePeriodEnd: '2025-03-01',
      billingTiming: null,
      recurringDetailPeriods: [
        {
          servicePeriodStart: '2025-01-01',
          servicePeriodEnd: '2025-02-01',
          billingTiming: 'arrears',
        },
        {
          servicePeriodStart: '2025-02-01',
          servicePeriodEnd: '2025-03-01',
          billingTiming: 'advance',
        },
      ],
    });
  });

  it('T041: selector-input preview action validates invoice permissions the same way as the billing-cycle wrapper', async () => {
    mocks.hasPermission.mockReturnValue(false);

    const result = await previewInvoiceForSelectionInput(
      buildContractCadenceDueSelectionInput({
        clientId: 'client-1',
        contractId: 'contract-1',
        contractLineId: 'line-1',
        windowStart: '2025-02-08',
        windowEnd: '2025-03-08',
      }),
    );

    expect(result).toMatchObject({
      success: false,
      error: 'Permission denied: Cannot preview invoices',
      executionIdentityKey: 'contract_cadence_window:contract:client-1:contract-1:line-1:2025-02-08:2025-03-08',
    });
    expect(mocks.selectDueRecurringServicePeriodsForBillingWindow).not.toHaveBeenCalled();
  });

  it('T044: recurring preview/generation error contracts no longer expose billingCycleId as a primary diagnostic key', async () => {
    mocks.hasPermission.mockReturnValue(false);

    const unauthorizedResult = await previewInvoice('cycle-1');

    expect(unauthorizedResult).toEqual({
      success: false,
      error: 'Permission denied: Cannot preview invoices',
    });
    expect(unauthorizedResult).not.toHaveProperty('executionIdentityKey');
    expect(unauthorizedResult).not.toHaveProperty('billingCycleId');

    mocks.hasPermission.mockReturnValue(true);

    const invalidResult = await previewInvoice('missing-cycle');

    expect(invalidResult).toEqual({
      success: false,
      error: 'Invalid billing cycle',
    });
    expect(invalidResult).not.toHaveProperty('executionIdentityKey');
    expect(invalidResult).not.toHaveProperty('billingCycleId');
  });

  it.each([
    ['client_billing_profiles', 'client_id'],
    ['client_billing_profiles', 'tenant'],
    ['contract_lines', 'client_id'],
    ['contract_lines', 'tenant'],
  ])('rejects preview when %s has a foreign %s', async (table, column) => {
    const row = mocks.rowsByTable[table][0];
    const original = row[column];
    row[column] = 'foreign-owner';
    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    try {
      const result = await previewInvoiceForSelectionInput(selectorInput);
      expect(result).toMatchObject({
        success: false,
        ...UNEXPECTED_PREVIEW_FAILURE,
        executionIdentityKey: selectorInput.executionWindow.identityKey,
      });
      expectReferenceInMessage(result);
      expect(mocks.calculateBillingForExecutionWindow).not.toHaveBeenCalled();
    } finally {
      row[column] = original;
    }
  });

  it('T005: selector-input preview action resolves a client-cadence execution window without `client_contract_lines`', async () => {
    mocks.missingTables.add('client_contract_lines');

    const selectorInput = buildClientCadenceDueSelectionInput({
      clientId: 'client-1',
      scheduleKey: 'schedule:tenant-1:line-1:client:arrears',
      periodKey: 'period:2025-01-01:2025-02-01',
      windowStart: '2025-02-01',
      windowEnd: '2025-03-01',
    });

    const legacyResult = await previewInvoice('cycle-1');
    const selectorResult = await previewInvoiceForSelectionInput(selectorInput);

    expect(selectorResult).toEqual({
      success: true,
      billingProfileId: 'unit-test-default-billing-profile',
      expectedRecurringPricingSources: [],
      data: expect.objectContaining({
        dueDate: legacyResult.success ? legacyResult.data.dueDate : undefined,
        subtotal: legacyResult.success ? legacyResult.data.subtotal : undefined,
        tax: legacyResult.success ? legacyResult.data.tax : undefined,
        total: legacyResult.success ? legacyResult.data.total : undefined,
        items: expect.arrayContaining([
          expect.objectContaining({
            description: 'Managed Router',
            servicePeriodStart: '2025-01-01',
            servicePeriodEnd: '2025-02-01',
            billingTiming: 'arrears',
          }),
        ]),
      }),
    });
  });

  it('T034/T036: selector-input preview scopes recurring timing selections to the selected client-cadence assignment', async () => {
    mocks.selectDueRecurringServicePeriodsForBillingWindow.mockResolvedValueOnce({
      'line-1': {
        duePosition: 'arrears',
        servicePeriodStart: '2025-01-01',
        servicePeriodEnd: '2025-02-01',
        servicePeriodStartExclusive: '2025-01-01',
        servicePeriodEndExclusive: '2025-02-01',
        coverageRatio: 1,
      },
      'line-2': {
        duePosition: 'arrears',
        servicePeriodStart: '2025-01-01',
        servicePeriodEnd: '2025-02-01',
        servicePeriodStartExclusive: '2025-01-01',
        servicePeriodEndExclusive: '2025-02-01',
        coverageRatio: 1,
      },
    });

    const selectorInput = buildClientCadenceDueSelectionInput({
      clientId: 'client-1',
      scheduleKey: 'schedule:tenant-1:line-1:client:arrears',
      periodKey: 'period:2025-01-01:2025-02-01',
      windowStart: '2025-02-01',
      windowEnd: '2025-03-01',
    });

    const result = await previewInvoiceForSelectionInput(selectorInput);

    expect(result).toMatchObject({ success: true });
    expect(mocks.calculateBillingForExecutionWindow).toHaveBeenCalledWith(
      'client-1',
      '2025-02-01',
      '2025-03-01',
      expect.objectContaining({
        recurringTimingSelections: {
          'line-1': expect.any(Object),
        },
      }),
    );
    expect(mocks.calculateBillingForExecutionWindow).not.toHaveBeenCalledWith(
      'client-1',
      '2025-02-01',
      '2025-03-01',
      expect.objectContaining({
        recurringTimingSelections: expect.objectContaining({
          'line-2': expect.any(Object),
        }),
      }),
    );
  });

  it('T007: selector-input preview action still returns correct contract-cadence details after client-line table removal cleanup', async () => {
    mocks.missingTables.add('client_contract_lines');

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    const result = await previewInvoiceForSelectionInput(selectorInput);

    expect(mocks.selectDueRecurringServicePeriodsForBillingWindow).toHaveBeenCalledWith(
      'client-1',
      '2025-02-08',
      '2025-03-08',
    );
    expect(mocks.calculateBillingForExecutionWindow).toHaveBeenCalledWith(
      'client-1',
      '2025-02-08',
      '2025-03-08',
      {
        recurringTimingSelections: {
          'contract-line-1': {
            duePosition: 'arrears',
            servicePeriodStart: '2025-01-01',
            servicePeriodEnd: '2025-02-01',
            servicePeriodStartExclusive: '2025-01-01',
            servicePeriodEndExclusive: '2025-02-01',
            coverageRatio: 1,
          },
        },
        recurringTimingSelectionSource: 'persisted',
        nonContractSelection: {
          include: false,
          timeEntryIds: [],
          usageRecordIds: [],
        },
      },
    );
    expect(result).toMatchObject({ success: true });
    expect(result.success && result.data.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          description: 'Managed Router',
          servicePeriodStart: '2025-01-01',
          servicePeriodEnd: '2025-02-01',
          billingTiming: 'arrears',
        }),
      ]),
    );
  });

  it('rejects selector-input preview when the requested execution window does not match a persisted recurring service period', async () => {
    mocks.rowsByTable.recurring_service_periods.splice(
      0,
      mocks.rowsByTable.recurring_service_periods.length,
      buildClientCadenceServicePeriodRow(),
      buildContractCadenceServicePeriodRow({
        invoice_window_end: '2025-03-15',
      }),
    );

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    const result = await previewInvoiceForSelectionInput(selectorInput);

    expect(result).toMatchObject({
      success: false,
      code: 'RECURRING_PERIODS_NOT_MATERIALIZED',
      error: expect.stringContaining("Service periods haven't been generated"),
      executionIdentityKey: selectorInput.executionWindow.identityKey,
    });
    expect(JSON.stringify(result)).not.toContain('were not materialized');
    expect(mocks.calculateBillingForExecutionWindow).not.toHaveBeenCalled();
  });

  it.each([
    [
      'No active contract lines found for this client in the selected billing period.',
      'NO_ACTIVE_CONTRACT_LINES',
      'No contract line is active for this billing period',
    ],
  ])('returns a stable code and actionable message when the engine refuses with "%s"', async (engineMessage, code, fallback) => {
    mocks.calculateBillingForExecutionWindow.mockRejectedValueOnce(new Error(engineMessage));

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    const result = await previewInvoiceForSelectionInput(selectorInput);

    expect(result).toMatchObject({
      success: false,
      code,
      error: expect.stringContaining(fallback),
      executionIdentityKey: selectorInput.executionWindow.identityKey,
    });
    expect((result as { error: string }).error).not.toBe(engineMessage);
  });

  it('returns NO_BILLABLE_ACTIVITY with window dates and no arrears wording when the engine produces an empty window', async () => {
    mocks.calculateBillingForExecutionWindow.mockResolvedValueOnce({
      charges: [],
      discounts: [],
      adjustments: [],
      totalAmount: 0,
      finalAmount: 0,
      currency_code: 'USD',
      emptyReason: {
        code: 'NO_BILLABLE_ACTIVITY',
        periodStart: '2025-01-01',
        periodEnd: '2025-01-31',
      },
    });

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    const result = await previewInvoiceForSelectionInput(selectorInput);

    expect(result).toMatchObject({
      success: false,
      code: 'NO_BILLABLE_ACTIVITY',
      params: { periodStart: '2025-01-01', periodEnd: '2025-01-31' },
      error: expect.stringContaining('2025-01-01 to 2025-01-31'),
      executionIdentityKey: selectorInput.executionWindow.identityKey,
    });
    expect((result as { error: string }).error.toLowerCase()).not.toContain('arrears');
  });

  it('T044: selector-input PO-overage action returns null when the preview spans no PO-governed client contract', async () => {
    mocks.calculateBillingForExecutionWindow.mockResolvedValueOnce({
      charges: [
        {
          type: 'product',
          serviceId: 'service-1',
          serviceName: 'Managed Router',
          quantity: 1,
          rate: 4000,
          total: 4000,
          tax_amount: 200,
          tax_rate: 5,
          tax_region: 'US-NY',
          is_taxable: true,
          servicePeriodStart: '2025-01-01',
          servicePeriodEnd: '2025-02-01',
          billingTiming: 'arrears',
          client_contract_id: null,
          contract_name: null,
        },
      ],
      discounts: [],
      adjustments: [],
      totalAmount: 4000,
      finalAmount: 4000,
      currency_code: 'USD',
    });

    const result = await getPurchaseOrderOverageForSelectionInput(
      buildContractCadenceDueSelectionInput({
        clientId: 'client-1',
        contractId: 'contract-1',
        contractLineId: 'line-1',
        windowStart: '2025-02-08',
        windowEnd: '2025-03-08',
      }),
    );

    expect(result).toBeNull();
    expect(mocks.getClientContractPurchaseOrderContext).not.toHaveBeenCalled();
    expect(mocks.computePurchaseOrderOverage).not.toHaveBeenCalled();
  });

  it('T045: selector-input PO-overage action computes overage correctly for a contract-cadence execution window', async () => {
    mocks.calculateBillingForExecutionWindow.mockResolvedValueOnce({
      charges: [
        {
          type: 'product',
          serviceId: 'service-1',
          serviceName: 'Managed Router',
          quantity: 1,
          rate: 4000,
          total: 4000,
          tax_amount: 200,
          tax_rate: 5,
          tax_region: 'US-NY',
          is_taxable: true,
          servicePeriodStart: '2025-01-01',
          servicePeriodEnd: '2025-02-01',
          billingTiming: 'arrears',
          client_contract_id: 'contract-1',
          contract_name: 'Zenith Annual Support',
        },
      ],
      discounts: [],
      adjustments: [],
      totalAmount: 4000,
      finalAmount: 4000,
      currency_code: 'USD',
    });
    mocks.getClientContractPurchaseOrderContext.mockResolvedValueOnce({
      po_number: 'PO-CONTRACT',
      po_amount: 3000,
    });
    mocks.getPurchaseOrderConsumedCents.mockResolvedValueOnce(500);

    const result = await getPurchaseOrderOverageForSelectionInput(
      buildContractCadenceDueSelectionInput({
        clientId: 'client-1',
        contractId: 'contract-1',
        contractLineId: 'line-1',
        windowStart: '2025-02-08',
        windowEnd: '2025-03-08',
      }),
    );

    expect(mocks.computePurchaseOrderOverage).toHaveBeenCalledWith({
      authorizedCents: 3000,
      consumedCents: 500,
      invoiceTotalCents: 4200,
    });
    expect(result).toEqual({
      client_contract_id: 'contract-1',
      po_number: 'PO-CONTRACT',
      authorized_cents: 3000,
      consumed_cents: 500,
      remaining_cents: 2500,
      invoice_total_cents: 4200,
      overage_cents: 1700,
    });
  });

  it('T045: a missing billing email is advisory for selector-input preview and never gates generation', async () => {
    mocks.validateClientBillingEmail.mockResolvedValue({
      valid: false,
      code: 'NO_BILLING_EMAIL',
      error: 'Billing email is required before generating recurring invoices.',
      params: { clientName: 'Acme Corp' },
    });

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    // The address is only consumed when the invoice is emailed or a payment
    // link is created, so the preview renders and carries a warning instead.
    const previewResult = await previewInvoiceForSelectionInput(selectorInput);
    expect(previewResult).toMatchObject({
      success: true,
      billingEmailWarning: { code: 'NO_BILLING_EMAIL', params: { clientName: 'Acme Corp' } },
    });
    expect(previewResult).not.toHaveProperty('error');
    expect(previewResult).not.toHaveProperty('billingCycleId');
    expect(mocks.validateClientBillingEmail).toHaveBeenCalledTimes(1);

    // Generation does not consult the address at all.
    const generationResult = await generateInvoiceForSelectionInput(selectorInput).catch((error) => error);
    expect(mocks.validateClientBillingEmail).toHaveBeenCalledTimes(1);
    expect(generationResult).not.toMatchObject({
      messageKey: 'msp/invoicing:manualInvoices.errors.NO_BILLING_EMAIL',
    });
    expect(JSON.stringify(generationResult ?? null)).not.toContain('Billing email is required');
  });

  it('keeps unknown preview failures generic instead of exposing the raw internal message', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    mocks.calculateBillingForExecutionWindow.mockRejectedValueOnce(
      new Error("TypeError: Cannot read properties of undefined (reading 'client_contract_id')"),
    );

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    const result = await previewInvoiceForSelectionInput(selectorInput);

    expect(result).toMatchObject({
      success: false,
      ...UNEXPECTED_PREVIEW_FAILURE,
      executionIdentityKey: selectorInput.executionWindow.identityKey,
    });
    expectReferenceInMessage(result);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('client_contract_id');
    expect(serialized).not.toContain('TypeError');

    // The full cause stays server-side.
    expect(consoleErrorSpy).toHaveBeenCalled();
    const [, , loggedError] = consoleErrorSpy.mock.calls[0] as [string, unknown, unknown];
    expect(loggedError).toBeInstanceOf(Error);
    expect((loggedError as Error).message).toContain('client_contract_id');
    // The reference shown to the operator is logged next to that cause.
    const refLog = consoleErrorSpy.mock.calls.find(
      ([, context]) => (context as { ref?: string } | undefined)?.ref === (result as any).params.ref,
    );
    expect(refLog?.[2]).toBe(loggedError);

    consoleErrorSpy.mockRestore();
  });

  it('routes unsupported coded validation errors to the generic path instead of surfacing them raw', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    mocks.calculateBillingForExecutionWindow.mockRejectedValue(
      new ManualInvoiceError('SERVICE_NOT_FOUND', 'Service "service-9" could not be found.', { serviceId: 'service-9' }),
    );

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    const previewResult = await previewInvoiceForSelectionInput(selectorInput);
    expect(previewResult).toMatchObject({
      success: false,
      ...UNEXPECTED_PREVIEW_FAILURE,
    });
    expectReferenceInMessage(previewResult);
    expect(JSON.stringify(previewResult)).not.toContain('service-9');

    // The generation boundary must not return the raw coded message as an action
    // error: it re-throws so the recurring run's generic catch owns it.
    const generationError = await generateInvoiceForSelectionInput(selectorInput).catch((error) => error);
    expect(generationError).toBeInstanceOf(Error);
    expect(generationError).not.toHaveProperty('actionError');
    expect(generationError).not.toHaveProperty('messageKey');

    consoleErrorSpy.mockRestore();
  });

  it('T050: selector-input recurring generation still enforces PO-required contract validation', async () => {
    mocks.calculateBillingForExecutionWindow.mockResolvedValueOnce({
      charges: [
        {
          type: 'product',
          serviceId: 'service-1',
          serviceName: 'Managed Router',
          quantity: 1,
          rate: 4000,
          total: 4000,
          tax_amount: 200,
          tax_rate: 5,
          tax_region: 'US-NY',
          is_taxable: true,
          servicePeriodStart: '2025-01-01',
          servicePeriodEnd: '2025-02-01',
          billingTiming: 'arrears',
          client_contract_id: 'contract-1',
          contract_name: 'Zenith Annual Support',
        },
      ],
      discounts: [],
      adjustments: [],
      totalAmount: 4000,
      finalAmount: 4000,
      currency_code: 'USD',
    });
    mocks.getClientContractPurchaseOrderContext.mockResolvedValueOnce({
      po_number: null,
      po_amount: null,
      po_required: true,
    });

    const selectorInput = buildContractCadenceDueSelectionInput({
      clientId: 'client-1',
      contractId: 'contract-1',
      contractLineId: 'line-1',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    });

    await expect(generateInvoiceForSelectionInput(selectorInput)).resolves.toEqual({
      actionError:
        'Purchase Order is required for this contract but has not been provided. Please add a PO number to the contract before generating invoices.',
    });
  });
});
