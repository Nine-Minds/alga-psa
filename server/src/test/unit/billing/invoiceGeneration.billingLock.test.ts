import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/shared/billingClients/billingProfiles', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfilesModuleStub(
    importOriginal as any,
  ),
);
vi.mock('@alga-psa/shared/billingClients/billingProfileSettings', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfileSettingsModuleStub(
    importOriginal as any,
  ),
);

const mocks = vi.hoisted(() => {
  const events: string[] = [];
  const state = {
    trxHasRaw: true,
  };

  const createQueryBuilder = (tableName: string) => {
    const builder: any = {
      join: vi.fn(() => builder),
      leftJoin: vi.fn(() => builder),
      where: vi.fn(() => builder),
      andWhere: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      select: vi.fn(async () => []),
      first: vi.fn(async () =>
        tableName === 'client_billing_cycles'
          ? { client_id: 'client-1', billing_profile_id: null }
          : tableName === 'client_billing_profiles'
            ? { billing_profile_id: 'unit-test-default-billing-profile' }
            : undefined,
      ),
      update: vi.fn(async () => 1),
      insert: vi.fn(async () => []),
      delete: vi.fn(async () => 0),
      del: vi.fn(async () => 0),
    };
    return builder;
  };

  const knexStub = vi.fn((tableName: string) => createQueryBuilder(tableName));
  const createTenantKnex = vi.fn(async () => ({ knex: knexStub }));

  const withTransaction = vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) => {
    const trx = ((tableName: string) => {
      const builder: any = {
        insert: vi.fn((payload: Record<string, any>) => ({
          returning: vi.fn(async () => {
            if (tableName === 'invoices') {
              events.push('invoices.insert');
            }
            return [{ invoice_id: payload.invoice_id ?? 'invoice-1', ...payload }];
          }),
        })),
        where: vi.fn(() => builder),
        andWhere: vi.fn(() => builder),
        whereIn: vi.fn(() => builder),
        first: vi.fn(async () => undefined),
        select: vi.fn(async () => []),
        update: vi.fn(async () => 1),
      };
      return builder;
    }) as any;

    if (state.trxHasRaw) {
      trx.raw = vi.fn(async () => ({ rows: [] }));
    }

    return callback(trx);
  });

  const lockTenantBilling = vi.fn(async () => {
    events.push('lockTenantBilling');
  });

  const reconcileContractChangeAdjustmentsForInvoice = vi.fn(async () => {
    events.push('reconcileContractChangeAdjustmentsForInvoice');
    return { changed: false, settledInvoiceId: null, amountCents: 0 };
  });

  const releaseOrphanedContractAdjustments = vi.fn(async () => undefined);
  const getNextNumber = vi.fn(async () => 'INV-LOCK-1');
  const persistInvoiceCharges = vi.fn(async () => 4200);
  const reconcileAutomaticInvoiceAdjustments = vi.fn(async () => ({ automaticDiscountAmount: 0 }));
  const calculateAndDistributeTax = vi.fn(async () => 0);
  const updateInvoiceTotalsAndRecordTransaction = vi.fn(async () => undefined);
  const getClientDetails = vi.fn(async () => ({ client_id: 'client-1', client_name: 'Acme Corp' }));
  const getClientDefaultTaxRegionCode = vi.fn(async () => 'US-NY');
  const resolveEffectiveTaxSourceForClientInternal = vi.fn(async () => ({
    taxSource: 'internal' as const,
    isOverride: false,
  }));
  const getClientCredit = vi.fn(async () => 0);
  const getClientContractPurchaseOrderContext = vi.fn(async () => ({ po_number: null }));
  const analyticsCapture = vi.fn();
  const getAnalyticsAsync = vi.fn(async () => ({
    analytics: { capture: analyticsCapture },
    AnalyticsEvents: { INVOICE_GENERATED: 'invoice-generated' },
  }));

  return {
    events,
    state,
    knexStub,
    createTenantKnex,
    withTransaction,
    lockTenantBilling,
    reconcileContractChangeAdjustmentsForInvoice,
    releaseOrphanedContractAdjustments,
    getNextNumber,
    persistInvoiceCharges,
    reconcileAutomaticInvoiceAdjustments,
    calculateAndDistributeTax,
    updateInvoiceTotalsAndRecordTransaction,
    getClientDetails,
    getClientDefaultTaxRegionCode,
    resolveEffectiveTaxSourceForClientInternal,
    getClientCredit,
    getClientContractPurchaseOrderContext,
    getAnalyticsAsync,
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) => action(testUser, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', () => ({
  resolveTenantToday: async () => ({ toString: () => '2026-01-31' }),
  tenantDb: (conn: any, tenant: string) => ({
    table: (tableExpr: string) => {
      const builder = conn(tableExpr);
      if (!builder || typeof builder.where !== 'function') return builder;
      builder.where({ tenant });
      return builder;
    },
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string) => q.join?.(t) ?? q,
    tenantJoinSubquery: (q: any, sub: any) => q.join?.(sub) ?? q,
    tenantWhereColumn: (q: any) => q,
  }),
  withTransaction: mocks.withTransaction,
  createTenantKnex: mocks.createTenantKnex,
  runWithTenant: (_tenant: string, callback: () => unknown) => callback(),
  requireTenantId: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@alga-psa/shared/services/numberingService', () => ({
  SharedNumberingService: { getNextNumber: mocks.getNextNumber },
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

vi.mock('../../../../../packages/billing/src/lib/billing/billingMutationLock', () => ({
  lockTenantBilling: mocks.lockTenantBilling,
}));

vi.mock('../../../../../packages/billing/src/lib/billing/reconcileContractChangeAdjustments', () => ({
  reconcileContractChangeAdjustmentsForInvoice: mocks.reconcileContractChangeAdjustmentsForInvoice,
  releaseOrphanedContractAdjustments: mocks.releaseOrphanedContractAdjustments,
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
  default: { getClientCredit: mocks.getClientCredit },
}));

vi.mock('../../../../../packages/billing/src/lib/authHelpers', () => ({
  getAnalyticsAsync: mocks.getAnalyticsAsync,
}));

vi.mock('../../../../../packages/billing/src/services/pdfGenerationService', () => ({
  createPDFGenerationService: vi.fn(),
}));

const testUser = {
  user_id: 'user-1',
  email: 'billing@example.com',
  first_name: 'Bill',
  last_name: 'Admin',
  username: 'billing-admin',
  icon: null,
  tenant: 'tenant-1',
  user_type: 'internal',
  contact_id: 'contact-1',
};

const { createInvoiceFromBillingResultImpl } = await import(
  '../../../../../packages/billing/src/actions/invoiceGeneration'
);

const sampleBillingResult = {
  charges: [
    {
      item_id: 'charge-1',
      type: 'product',
      description: 'Managed Seat',
      quantity: 1,
      rate: 4200,
      total: 4200,
      tax_amount: 0,
      client_contract_id: 'assignment-1',
    },
  ],
  discounts: [],
  adjustments: [],
  totalAmount: 4200,
  finalAmount: 4200,
  currency_code: 'USD',
} as any;

describe('createInvoiceFromBillingResultImpl billing lock ordering', () => {
  beforeEach(() => {
    mocks.events.length = 0;
    mocks.state.trxHasRaw = true;
    vi.clearAllMocks();
  });

  it('acquires lockTenantBilling before inserting into invoices and before reconcileContractChangeAdjustmentsForInvoice for direct/unlocked callers', async () => {
    await createInvoiceFromBillingResultImpl(
      testUser,
      { tenant: 'tenant-1' },
      sampleBillingResult,
      'client-1',
      '2026-01-01',
      '2026-02-01',
      null,
      'user-1',
      { projectId: 'project-1' },
    );

    expect(mocks.lockTenantBilling).toHaveBeenCalledTimes(1);
    expect(mocks.lockTenantBilling).toHaveBeenCalledWith(expect.any(Function), 'tenant-1');
    expect(mocks.events).toEqual([
      'lockTenantBilling',
      'invoices.insert',
      'reconcileContractChangeAdjustmentsForInvoice',
    ]);
    expect(mocks.reconcileContractChangeAdjustmentsForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        invoiceId: 'invoice-1',
        billingLockHeld: true,
      }),
    );
  });

  it('does not re-acquire lockTenantBilling when caller passes billingLockHeld: true', async () => {
    await createInvoiceFromBillingResultImpl(
      testUser,
      { tenant: 'tenant-1' },
      sampleBillingResult,
      'client-1',
      '2026-01-01',
      '2026-02-01',
      null,
      'user-1',
      { billingLockHeld: true },
    );

    expect(mocks.lockTenantBilling).not.toHaveBeenCalled();
    expect(mocks.events).toEqual([
      'invoices.insert',
      'reconcileContractChangeAdjustmentsForInvoice',
    ]);
    expect(mocks.reconcileContractChangeAdjustmentsForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        invoiceId: 'invoice-1',
        billingLockHeld: true,
      }),
    );
  });

  it('skips lockTenantBilling when mocked trx lacks .raw and forwards billingLockHeld: false', async () => {
    mocks.state.trxHasRaw = false;

    await createInvoiceFromBillingResultImpl(
      testUser,
      { tenant: 'tenant-1' },
      sampleBillingResult,
      'client-1',
      '2026-01-01',
      '2026-02-01',
      null,
      'user-1',
    );

    expect(mocks.lockTenantBilling).not.toHaveBeenCalled();
    expect(mocks.events).toEqual([
      'invoices.insert',
      'reconcileContractChangeAdjustmentsForInvoice',
    ]);
    expect(mocks.reconcileContractChangeAdjustmentsForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        invoiceId: 'invoice-1',
        billingLockHeld: false,
      }),
    );
  });
});
