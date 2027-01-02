import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const deleteCalls: Array<{ table: string; criteria: Record<string, any> }> = [];
  const updateCalls: Array<{ table: string; criteria: Record<string, any>; payload: Record<string, any> }> = [];
  const invoice = {
    invoice_id: 'invoice-1',
    tenant: 'tenant-1',
    client_id: 'client-1',
    invoice_number: 'INV-1',
    status: 'draft',
    is_manual: true,
  };

  function createTableBuilder(table: string) {
    let criteria: Record<string, any> = {};
    const rows = () => (table === 'invoices' ? [invoice]
      : table === 'clients' ? [{ client_id: 'client-1', client_name: 'Acme Corp', tax_region: 'US-NY' }]
      : []);
    const builder: any = {
      where: vi.fn((next: unknown) => {
        if (next && typeof next === 'object') criteria = { ...criteria, ...(next as object) };
        return builder;
      }),
      andWhere: vi.fn(() => builder),
      whereIn: vi.fn((column: string, values: unknown) => {
        criteria = { ...criteria, [column]: values };
        return builder;
      }),
      whereNotIn: vi.fn(() => builder),
      whereNull: vi.fn(() => builder),
      pluck: vi.fn(async () => []),
      whereNotNull: vi.fn(() => builder),
      forUpdate: vi.fn(() => builder),
      select: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      first: vi.fn(async () => rows()[0]),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve),
      update: vi.fn(async (payload: Record<string, any>) => {
        updateCalls.push({ table, criteria, payload });
        return 1;
      }),
      increment: vi.fn(async () => 1),
      delete: vi.fn(async () => {
        deleteCalls.push({ table, criteria });
        return 1;
      }),
    };
    return builder;
  }

  return {
    deleteCalls,
    updateCalls,
    invoice,
    createTableBuilder,
    persistManualInvoiceCharges: vi.fn(async () => undefined),
    recalculateInvoice: vi.fn(async () => undefined),
    getFullInvoiceById: vi.fn(async () => ({
      invoice_id: 'invoice-1',
      invoice_charges: [
        {
          item_id: 'recurring-1',
          description: 'Managed Router',
          service_period_start: '2025-01-01T00:00:00.000Z',
          service_period_end: '2025-02-01T00:00:00.000Z',
          billing_timing: 'arrears',
          recurring_detail_periods: [
            {
              service_period_start: '2025-01-01T00:00:00.000Z',
              service_period_end: '2025-02-01T00:00:00.000Z',
              billing_timing: 'arrears',
            },
          ],
        },
        { item_id: 'manual-1', description: 'Manual adjustment' },
      ],
    })),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const trx = {};
  return {
    ...(await importOriginal<typeof import('@alga-psa/db')>()),
    createTenantKnex: vi.fn(async () => ({ knex: trx, tenant: 'tenant-1' })),
    withTransaction: vi.fn(async (_knex: unknown, work: (conn: unknown) => unknown) => work(trx)),
    tenantDb: () => ({
      table: (table: string) => mocks.createTableBuilder(table),
      tenantJoin: vi.fn(),
    }),
  };
});

vi.mock('@alga-psa/auth', () => ({
  AuthenticationError: class AuthenticationError extends Error {},
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  getSession: vi.fn(async () => ({ user: { id: 'user-1' } })),
}));

vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));

vi.mock('../../../../../packages/billing/src/lib/algapayLinkedRecords', () => ({
  findLinkedRefundNoteRefusal: vi.fn(async () => null),
  findLinkedReopenRefusal: vi.fn(async () => null),
}));

vi.mock('../../../../../packages/billing/src/services/invoiceAdjustmentEditability', () => ({
  inspectInvoiceEditable: vi.fn(async () => ({
    invoice: mocks.invoice,
    capability: { editable: true, code: null, reason: null },
  })),
}));

vi.mock('../../../../../packages/billing/src/services/invoiceService', () => ({
  persistManualInvoiceCharges: mocks.persistManualInvoiceCharges,
  recalculatePercentageDiscountInvoiceCharges: vi.fn(async () => undefined),
  validateManualChargeAttribution: vi.fn(async () => undefined),
}));

vi.mock('../../../../../packages/billing/src/services/invoiceAutomaticAdjustments', () => ({
  reconcileAutomaticInvoiceAdjustments: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: { getFullInvoiceById: mocks.getFullInvoiceById },
}));

vi.mock('../../../../../packages/billing/src/lib/billing/billingEngine', () => ({
  BillingEngine: class {
    recalculateInvoice = mocks.recalculateInvoice;
  },
}));

const actions = await import('../../../../../packages/billing/src/actions/manualInvoiceActions');
const { updateInvoiceManualItems } = await import(
  '../../../../../packages/billing/src/actions/invoiceModification'
);

const replaceManualLine = () => updateInvoiceManualItems('invoice-1', {
  removedItemIds: ['manual-0'],
  updatedItems: [],
  newItems: [{ service_id: 'service-1', quantity: 1, description: 'Manual adjustment', rate: 1500 } as any],
});

describe('manual invoice edit and viewing compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteCalls.length = 0;
    mocks.updateCalls.length = 0;
  });

  it('does not expose the legacy wholesale manual invoice editor', () => {
    expect(actions).not.toHaveProperty('updateManualInvoice');
  });

  it('T085: manual invoice editing and viewing continue to work when invoice detail rows include canonical recurring periods', async () => {
    const result: any = await replaceManualLine();

    expect(mocks.persistManualInvoiceCharges).toHaveBeenCalledTimes(1);
    expect(mocks.recalculateInvoice).toHaveBeenCalledWith('invoice-1', expect.anything(), 'tenant-1');
    expect(mocks.getFullInvoiceById).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'invoice-1');
    // Only the removed line is deleted; the recurring charge stays.
    expect(mocks.deleteCalls.filter(({ table }) => table === 'invoice_charges')).toEqual([
      { table: 'invoice_charges', criteria: { invoice_id: 'invoice-1', is_manual: true, item_id: ['manual-0'] } },
    ]);
    expect(mocks.updateCalls).toContainEqual(expect.objectContaining({
      table: 'invoices',
      criteria: expect.objectContaining({ invoice_id: 'invoice-1' }),
    }));
    expect(result.invoice_charges[0]).toMatchObject({
      item_id: 'recurring-1',
      service_period_start: '2025-01-01T00:00:00.000Z',
      service_period_end: '2025-02-01T00:00:00.000Z',
      billing_timing: 'arrears',
    });
  });

  it('T266: manual invoice actions remain stable when operating on invoices that also contain canonical recurring detail-backed charges', async () => {
    const result: any = await replaceManualLine();

    expect(mocks.persistManualInvoiceCharges).toHaveBeenCalledTimes(1);
    expect(mocks.recalculateInvoice).toHaveBeenCalledWith('invoice-1', expect.anything(), 'tenant-1');

    const recurringCharge = result.invoice_charges.find((charge: any) => charge.item_id === 'recurring-1');
    const manualCharge = result.invoice_charges.find((charge: any) => charge.item_id === 'manual-1');

    expect(recurringCharge).toMatchObject({
      recurring_detail_periods: [
        {
          service_period_start: '2025-01-01T00:00:00.000Z',
          service_period_end: '2025-02-01T00:00:00.000Z',
          billing_timing: 'arrears',
        },
      ],
    });
    expect(recurringCharge).not.toHaveProperty('recurring_projection');
    expect(manualCharge).not.toHaveProperty('recurring_detail_periods');
    expect(manualCharge).not.toHaveProperty('service_period_start');
    expect(manualCharge).not.toHaveProperty('service_period_end');
  });
});
