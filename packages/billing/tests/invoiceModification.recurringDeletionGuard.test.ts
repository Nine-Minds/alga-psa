import { beforeEach, describe, expect, it, vi } from 'vitest';

const lockTenantBilling = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling }));

const state = {
  invoice: {
    invoice_id: 'invoice-1',
    client_id: 'client-1',
    credit_applied: 0,
    status: 'draft',
  } as Record<string, any> | null,
  hasCanonicalRecurringDetails: true,
  queriedTables: [] as string[],
};

function createQueryBuilder(table: string) {
  const builder: any = {};
  builder.join = vi.fn(() => builder);
  builder.where = vi.fn(() => builder);
  builder.andWhere = vi.fn(() => builder);
  builder.whereNotNull = vi.fn(() => builder);
  builder.select = vi.fn(() => builder);
  builder.forUpdate = vi.fn(() => builder);
  builder.first = vi.fn(async () => {
    if (table === 'invoices') {
      return state.invoice;
    }

    if (table === 'invoice_charge_details as iid') {
      return state.hasCanonicalRecurringDetails ? { item_detail_id: 'detail-1' } : undefined;
    }

    return undefined;
  });
  return builder;
}

function createMockTrx() {
  return ((table: string) => {
    state.queriedTables.push(table);
    return createQueryBuilder(table);
  }) as any;
}

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
  getSession: vi.fn(async () => ({ user: { id: 'user-1' } })),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn().mockResolvedValue(true),
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return {
    ...actual,
    // knex must be callable: hardDeleteInvoice queries
    // tenant_external_entity_mappings directly before opening the transaction.
    createTenantKnex: vi.fn(async () => ({ knex: createMockTrx() })),
    withTransaction: vi.fn(async (_knex: any, callback: any) => callback(createMockTrx())),
  };
});

vi.mock('../src/models/clientContractLine', () => ({
  default: {
    updateClientCredit: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/actions/creditActions', () => ({
  applyCreditToInvoice: vi.fn(),
}));

vi.mock('../src/lib/billing/billingEngine', () => ({
  BillingEngine: class BillingEngine {},
}));

vi.mock('../src/services/invoiceService', () => ({
  persistInvoiceCharges: vi.fn(),
  persistManualInvoiceCharges: vi.fn(),
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: {},
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('../src/actions/taxSourceActions', () => ({
  validateInvoiceFinalization: vi.fn(async () => ({ canFinalize: true })),
}));

describe('hardDeleteInvoice recurring detail safeguards', () => {
  beforeEach(() => {
    state.invoice = {
      invoice_id: 'invoice-1',
      client_id: 'client-1',
      credit_applied: 0,
      status: 'draft',
    };
    state.hasCanonicalRecurringDetails = true;
    state.queriedTables = [];
    lockTenantBilling.mockReset();
  });

  it('waits for the billing lock before locking rows even without recurring details', async () => {
    const { deleteInvoiceWithKnex } = await import('../src/actions/invoiceModification.ts');
    state.hasCanonicalRecurringDetails = false;
    lockTenantBilling.mockRejectedValueOnce(new Error('billing lock timeout'));

    await expect(deleteInvoiceWithKnex(createMockTrx(), 'tenant-1', 'invoice-1', 'user-1'))
      .rejects.toThrow('billing lock timeout');
    expect(lockTenantBilling).toHaveBeenCalledWith(expect.any(Function), 'tenant-1');
    expect(state.queriedTables).toEqual(['tenant_external_entity_mappings']);
  });

  it('T205: blocks hard deletion once canonical recurring detail periods exist on the invoice', async () => {
    const { hardDeleteInvoice } = await import('../src/actions/invoiceModification.ts');

    await expect(hardDeleteInvoice('invoice-1')).resolves.toEqual({
      actionError: 'Cannot delete invoice invoice-1: canonical recurring detail periods already exist. Cancel the invoice instead of deleting it.',
    });

    expect(state.queriedTables).toContain('invoices');
    expect(state.queriedTables).toContain('invoice_charge_details as iid');
    expect(state.queriedTables).not.toContain('transactions');
  });
});
