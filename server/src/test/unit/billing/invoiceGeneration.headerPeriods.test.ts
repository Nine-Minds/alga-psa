import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';

// Step 5 of the charge-attribution chain reads the client's default billing
// profile from the database. These suites mock knex, so the read is stubbed —
// attribution is covered by the resolver unit tests and the profile integration
// suites, which run against a real schema.
vi.mock('@alga-psa/shared/billingClients/billingProfiles', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfilesModuleStub(importOriginal as any));
vi.mock('@alga-psa/shared/billingClients/billingProfileSettings', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfileSettingsModuleStub(importOriginal as any));


const mocks = vi.hoisted(() => {
  // Tenant timezone the stubbed resolveTenantToday reads (null = no saved timezone).
  const tenantTimeZone: { value: string | null } = { value: null };
  const state = {
    insertedInvoices: [] as Array<Record<string, any>>,
    invoiceUpdates: [] as Array<Record<string, any>>,
    materialUpdates: [] as Array<Record<string, any>>,
  };

  // After the content transaction commits, invoiceGeneration queries
  // `project_billing_schedule_entries` directly on the raw knex connection
  // (outside withTransaction), so the mocked connection must be callable.
  // A recurring (non-project) invoice finds no schedule rows, so `select`
  // resolves to an empty array.
  const createQueryBuilder = (tableName: string) => {
    const builder: any = {
      join: vi.fn(() => builder),
      leftJoin: vi.fn(() => builder),
      where: vi.fn(() => builder),
      andWhere: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      select: vi.fn(async () => []),
      first: vi.fn(async () => tableName === 'client_billing_cycles'
        ? { client_id: 'client-1', billing_profile_id: null }
        : tableName === 'client_billing_profiles'
          ? { billing_profile_id: 'unit-test-default-billing-profile' }
          : undefined),
      update: vi.fn(async () => 1),
      insert: vi.fn(async () => []),
      delete: vi.fn(async () => 0),
      del: vi.fn(async () => 0),
    };
    return builder;
  };
  const knexStub = vi.fn((_tableName: string) => createQueryBuilder(_tableName));
  const createTenantKnex = vi.fn(async () => ({ knex: knexStub }));
  const withTransaction = vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) => {
    const trx = ((tableName: string) => {
      const queryState = {
        tableName,
        where: undefined as Record<string, any> | undefined,
        andWhere: [] as Array<unknown[]>,
      };

      const builder: any = {
        insert: vi.fn((payload: Record<string, any>) => ({
          returning: vi.fn(async () => {
            const insertedRow = {
              invoice_id: payload.invoice_id ?? 'invoice-1',
              ...payload,
            };
            if (tableName === 'invoices') {
              state.insertedInvoices.push(insertedRow);
            }
            return [insertedRow];
          }),
        })),
        where: vi.fn((criteria: Record<string, any>) => {
          queryState.where = criteria;
          return builder;
        }),
        andWhere: vi.fn((...args: unknown[]) => {
          queryState.andWhere.push(args);
          return builder;
        }),
        // Draft reconciliation probes the invoice before touching it; no draft
        // adjustment exists in these header-period fixtures.
        first: vi.fn(async () => undefined),
        select: vi.fn(async () => []),
        whereIn: vi.fn(() => builder),
        update: vi.fn(async (patch: Record<string, any>) => {
          if (tableName === 'invoices') {
            state.invoiceUpdates.push({
              where: queryState.where,
              patch,
            });
          } else {
            state.materialUpdates.push({
              tableName,
              where: queryState.where,
              andWhere: [...queryState.andWhere],
              patch,
            });
          }
          return 1;
        }),
      };

      return builder;
    }) as any;

    return callback(trx);
  });
  const getNextNumber = vi.fn(async () => 'INV-1000');
  const persistInvoiceCharges = vi.fn(async () => 4200);
  // The shared automatic-adjustment evaluator reads persisted invoice rows and
  // discount configuration; these header-period suites mock knex, so it is
  // stubbed to its no-discount result. Discount settlement itself is covered by
  // the contract-invoice-adjustment DB suites.
  const reconcileAutomaticInvoiceAdjustments = vi.fn(async () => ({
    automaticDiscountAmount: 0,
  }));
  const calculateAndDistributeTax = vi.fn(async () => 550);
  const updateInvoiceTotalsAndRecordTransaction = vi.fn(async () => undefined);
  const getClientDetails = vi.fn(async () => ({
    client_id: 'client-1',
    client_name: 'Acme Corp',
  }));
  const getDueDate = vi.fn(async () => '2025-03-15');
  const getClientDefaultTaxRegionCode = vi.fn(async () => 'US-NY');
  const getInitialInvoiceTaxSource = vi.fn(async () => 'internal');
  const shouldUseTaxDelegation = vi.fn(async () => false);
  const resolveEffectiveTaxSourceForClientInternal = vi.fn(async () => ({
    taxSource: 'internal' as const,
    isOverride: false,
  }));
  const getClientCredit = vi.fn(async () => 0);
  const getClientContractPurchaseOrderContext = vi.fn(async () => ({ po_number: 'PO-100' }));
  const analyticsCapture = vi.fn();
  const getAnalyticsAsync = vi.fn(async () => ({
    analytics: {
      capture: analyticsCapture,
    },
    AnalyticsEvents: {
      INVOICE_GENERATED: 'invoice-generated',
    },
  }));

  return {
    state,
    createTenantKnex,
    withTransaction,
    knexStub,
    getNextNumber,
    persistInvoiceCharges,
    reconcileAutomaticInvoiceAdjustments,
    calculateAndDistributeTax,
    updateInvoiceTotalsAndRecordTransaction,
    getClientDetails,
    getDueDate,
    tenantTimeZone,
    getClientDefaultTaxRegionCode,
    getInitialInvoiceTaxSource,
    shouldUseTaxDelegation,
    resolveEffectiveTaxSourceForClientInternal,
    getClientCredit,
    getClientContractPurchaseOrderContext,
    analyticsCapture,
    getAnalyticsAsync,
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
  hasPermission: vi.fn(() => true),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(() => true),
}));

vi.mock('@alga-psa/db', () => ({
  // Stubbed at the helper boundary: real conversion, clock from Temporal.Now.instant
  // (fake timers), zone from mocks.tenantTimeZone.
  resolveTenantToday: async () => {
    const { localDateForInstant } = await import('../../../../../packages/db/src/lib/workDate');
    const { Temporal: T } = await import('@js-temporal/polyfill');
    return localDateForInstant(T.Now.instant(), mocks.tenantTimeZone.value);
  },
  tenantDb: (conn: any, tenant: string) => ({
    table: (tableExpr: string) => {
      const builder = conn(tableExpr);
      if (!builder || typeof builder.where !== 'function') {
        return builder;
      }
      const aliasMatch = /\bas\s+([A-Za-z0-9_]+)\s*$/i.exec(tableExpr.trim());
      const tenantColumn = aliasMatch ? `${aliasMatch[1]}.tenant` : 'tenant';
      builder.where({ [tenantColumn]: tenant });
      return {
        ...builder,
        where: (criteria: any, ...rest: any[]) =>
          criteria && typeof criteria === 'object' && !Array.isArray(criteria)
            ? builder.where({ [tenantColumn]: tenant, ...criteria })
            : builder.where(criteria, ...rest),
      };
    },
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
  withTransaction: mocks.withTransaction,
  createTenantKnex: mocks.createTenantKnex,
  runWithTenant: (_tenant: string, callback: () => unknown) => callback(),
  requireTenantId: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@alga-psa/shared/services/numberingService', () => ({
  SharedNumberingService: {
    getNextNumber: mocks.getNextNumber,
  },
}));

vi.mock('@alga-psa/shared/billingClients', () => ({
  getClientDefaultTaxRegionCode: mocks.getClientDefaultTaxRegionCode,
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: {},
}));

vi.mock('../../../../../packages/billing/src/services/invoiceService', () => ({
  persistInvoiceCharges: mocks.persistInvoiceCharges,
  calculateAndDistributeTax: mocks.calculateAndDistributeTax,
  updateInvoiceTotalsAndRecordTransaction: mocks.updateInvoiceTotalsAndRecordTransaction,
  getClientDetails: mocks.getClientDetails,
  validateClientBillingEmail: vi.fn(),
}));

vi.mock('../../../../../packages/billing/src/services/invoiceAutomaticAdjustments', () => ({
  reconcileAutomaticInvoiceAdjustments: mocks.reconcileAutomaticInvoiceAdjustments,
}));

vi.mock('../../../../../packages/billing/src/actions/billingAndTax', () => ({
  getNextBillingDate: vi.fn(),
  getDueDate: mocks.getDueDate,
}));

vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  getInitialInvoiceTaxSource: mocks.getInitialInvoiceTaxSource,
  shouldUseTaxDelegation: mocks.shouldUseTaxDelegation,
}));

vi.mock('../../../../../packages/billing/src/lib/billing/resolveEffectiveTaxSource', () => ({
  resolveEffectiveTaxSourceForClientInternal: mocks.resolveEffectiveTaxSourceForClientInternal,
}));

vi.mock('../../../../../packages/billing/src/services/purchaseOrderService', () => ({
  computePurchaseOrderOverage: vi.fn(),
  getClientContractPurchaseOrderContext: mocks.getClientContractPurchaseOrderContext,
  getPurchaseOrderConsumedCents: vi.fn(),
}));

vi.mock('../../../../../packages/billing/src/models/clientContractLine', () => ({
  default: {
    getClientCredit: mocks.getClientCredit,
  },
}));

vi.mock('../../../../../packages/billing/src/lib/authHelpers', () => ({
  getAnalyticsAsync: mocks.getAnalyticsAsync,
}));

vi.mock('../../../../../packages/billing/src/services/pdfGenerationService', () => ({
  createPDFGenerationService: vi.fn(),
}));

const { createInvoiceFromBillingResult } = await import(
  '../../../../../packages/billing/src/actions/invoiceGeneration'
);

describe('invoice generation header billing periods', () => {
  const recurringBillingResult = {
    charges: [
      {
        item_id: 'charge-1',
        type: 'product',
        description: 'Managed Router',
        quantity: 1,
        rate: 4200,
        total: 4200,
        tax_amount: 0,
        client_contract_id: 'assignment-1',
        client_contract_line_id: 'contract-line-1',
        servicePeriodStart: '2025-01-01',
        servicePeriodEnd: '2025-02-01',
      },
    ],
    discounts: [],
    adjustments: [],
    totalAmount: 4200,
    finalAmount: 4200,
    currency_code: 'USD',
  } as any;

  beforeEach(() => {
    mocks.state.insertedInvoices.length = 0;
    mocks.state.invoiceUpdates.length = 0;
    mocks.state.materialUpdates.length = 0;
    vi.clearAllMocks();
    mocks.tenantTimeZone.value = null;

    mocks.createTenantKnex.mockResolvedValue({ knex: mocks.knexStub });
    mocks.getNextNumber.mockResolvedValue('INV-1000');
    mocks.persistInvoiceCharges.mockResolvedValue(4200);
    mocks.calculateAndDistributeTax.mockResolvedValue(550);
    mocks.updateInvoiceTotalsAndRecordTransaction.mockResolvedValue(undefined);
    mocks.getClientDetails.mockResolvedValue({
      client_id: 'client-1',
      client_name: 'Acme Corp',
    });
    mocks.getDueDate.mockResolvedValue('2025-03-15');
    mocks.getClientDefaultTaxRegionCode.mockResolvedValue('US-NY');
    mocks.getInitialInvoiceTaxSource.mockResolvedValue('internal');
    mocks.shouldUseTaxDelegation.mockResolvedValue(false);
    mocks.resolveEffectiveTaxSourceForClientInternal.mockResolvedValue({
      taxSource: 'internal',
      isOverride: false,
    });
    mocks.getClientCredit.mockResolvedValue(0);
    mocks.getClientContractPurchaseOrderContext.mockResolvedValue({ po_number: 'PO-100' });
    mocks.getAnalyticsAsync.mockResolvedValue({
      analytics: {
        capture: mocks.analyticsCapture,
      },
      AnalyticsEvents: {
        INVOICE_GENERATED: 'invoice-generated',
      },
    });
  });

  it('T072: invoice headers keep billing_period_start and billing_period_end on the invoice window even when recurring detail periods differ', async () => {
    await createInvoiceFromBillingResult(
      recurringBillingResult,
      'client-1',
      '2025-02-01',
      '2025-03-01',
      'cycle-1',
      'user-1',
    );

    expect(mocks.state.insertedInvoices).toHaveLength(1);
    expect(mocks.state.insertedInvoices[0]).toMatchObject({
      billing_cycle_id: 'cycle-1',
      po_number: 'PO-100',
    });
    expect(mocks.state.insertedInvoices[0].billing_period_start.toString()).toBe(
      '2025-02-01',
    );
    expect(mocks.state.insertedInvoices[0].billing_period_end.toString()).toBe(
      '2025-03-01',
    );
    expect(mocks.state.insertedInvoices[0].billing_period_start.toString()).not.toBe(
      recurringBillingResult.charges[0].servicePeriodStart,
    );
    expect(mocks.state.insertedInvoices[0].billing_period_end.toString()).not.toBe(
      recurringBillingResult.charges[0].servicePeriodEnd,
    );
  });

  it('T073: invoice subtotal and total updates remain derived from persisted charges and tax, not recurring detail period boundaries', async () => {
    mocks.persistInvoiceCharges.mockResolvedValue(4200);
    mocks.calculateAndDistributeTax.mockResolvedValue(550);

    await createInvoiceFromBillingResult(
      recurringBillingResult,
      'client-1',
      '2025-02-01',
      '2025-03-01',
      'cycle-1',
      'user-1',
    );

    expect(mocks.persistInvoiceCharges).toHaveBeenCalledWith(
      expect.any(Function),
      'invoice-1',
      recurringBillingResult.charges,
      expect.objectContaining({ client_id: 'client-1' }),
      expect.objectContaining({
        user: expect.objectContaining({
          id: 'user-1',
          tenant: 'tenant-1',
        }),
      }),
      'tenant-1',
      // Recurring generation must claim a persisted recurring service period
      // for every recurring charge; only project invoices opt out.
      { requireRecurringServicePeriodLinkage: true },
    );
    expect(mocks.state.invoiceUpdates).toContainEqual({
      where: { invoice_id: 'invoice-1', tenant: 'tenant-1' },
      patch: {
        subtotal: 4200,
        tax: 550,
        total_amount: 4750,
        credit_applied: 0,
      },
    });
    expect(mocks.updateInvoiceTotalsAndRecordTransaction).toHaveBeenCalledWith(
      expect.any(Function),
      'invoice-1',
      expect.objectContaining({ client_id: 'client-1' }),
      'tenant-1',
      'INV-1000',
    );
  });

  it('T074: recurring invoice generation still enters the draft-plus-finalization pipeline after service-period-first timing selection', async () => {
    await createInvoiceFromBillingResult(
      recurringBillingResult,
      'client-1',
      '2025-02-01',
      '2025-03-01',
      'cycle-1',
      'user-1',
    );

    expect(mocks.state.insertedInvoices[0]).toMatchObject({
      invoice_number: 'INV-1000',
      status: 'draft',
      client_id: 'client-1',
      billing_cycle_id: 'cycle-1',
    });
    expect(
      mocks.persistInvoiceCharges.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.updateInvoiceTotalsAndRecordTransaction.mock.invocationCallOrder[0],
    );
    expect(mocks.analyticsCapture).toHaveBeenCalledWith(
      'invoice-generated',
      expect.objectContaining({
        invoice_id: 'invoice-1',
        client_id: 'client-1',
        billing_period_start: '2025-02-01',
        billing_period_end: '2025-03-01',
        charge_count: 1,
        discount_count: 0,
        is_manual: false,
      }),
      'user-1',
    );
  });

  it('T-EC6: an explicit invoiceDate override stamps invoice_date and dates the due date from the override', async () => {
    // The override is the tenant-local final calendar day the month-end close
    // computed; the server host clock may read any other date and must not win.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-30T22:00:00.000Z'));
    mocks.getDueDate.mockResolvedValue('2026-02-20');

    await createInvoiceFromBillingResult(
      recurringBillingResult,
      'client-1',
      '2026-02-01',
      '2026-03-01',
      'cycle-1',
      'user-1',
      { invoiceDate: '2026-01-31' },
    );

    expect(mocks.state.insertedInvoices[0].invoice_date).toBe('2026-01-31');
    // The stubbed profile identity sets no payment terms: Net 30 from the override.
    expect(mocks.state.insertedInvoices[0].due_date).toBe('2026-03-02');
    vi.useRealTimers();
  });

  it('T-EC7: without an override and no saved tenant timezone the invoice is stamped on the UTC date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T22:00:00.000Z'));
    mocks.getDueDate.mockResolvedValue('2026-02-20');

    await createInvoiceFromBillingResult(
      recurringBillingResult,
      'client-1',
      '2026-02-01',
      '2026-03-01',
      'cycle-1',
      'user-1',
    );

    expect(mocks.state.insertedInvoices[0].invoice_date).toBe('2026-10-18');
    expect(mocks.state.insertedInvoices[0].due_date).toBe('2026-11-17');
    vi.useRealTimers();
  });

  it('T-EC8: a Sydney tenant at 2026-10-18T22:00Z is invoiced on the 19th and due 30 days from the 19th', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T22:00:00.000Z'));
    mocks.tenantTimeZone.value = 'Australia/Sydney';
    mocks.getDueDate.mockResolvedValue('2026-02-20');

    await createInvoiceFromBillingResult(
      recurringBillingResult,
      'client-1',
      '2026-02-01',
      '2026-03-01',
      'cycle-1',
      'user-1',
    );

    expect(mocks.state.insertedInvoices[0].invoice_date).toBe('2026-10-19');
    expect(mocks.state.insertedInvoices[0].due_date).toBe('2026-11-18');
    vi.useRealTimers();
  });

  it('T-EC9: an explicit invoiceDate still wins over the tenant-local date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T22:00:00.000Z'));
    mocks.tenantTimeZone.value = 'Australia/Sydney';

    await createInvoiceFromBillingResult(
      recurringBillingResult,
      'client-1',
      '2026-02-01',
      '2026-03-01',
      'cycle-1',
      'user-1',
      { invoiceDate: '2026-10-01' },
    );

    expect(mocks.state.insertedInvoices[0].invoice_date).toBe('2026-10-01');
    expect(mocks.state.insertedInvoices[0].due_date).toBe('2026-10-31');
    vi.useRealTimers();
  });
});

// These fixtures characterize orchestration with no pending contract events.
// Database settlement and discount lifecycle are covered by the invoice integration suite.
vi.mock('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments')>()),
  resolveContractChangeChargesForWindow: vi.fn(async () => []),
  releaseOrphanedContractAdjustments: vi.fn(async () => undefined),
  reconcileContractChangeAdjustmentsForInvoice: vi.fn(async () => ({ changed: false, settledInvoiceId: null, amountCents: 0 })),
}));
vi.mock('@alga-psa/billing/lib/billing/reconcileAutomaticInvoiceDiscounts', () => ({
  reconcileAutomaticInvoiceAdjustments: vi.fn(async () => 0),
}));
