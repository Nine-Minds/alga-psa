import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';
import { dueDateForPaymentTerms } from '@alga-psa/shared/billingClients/paymentDueDate';
import { builtInTerms } from '@alga-psa/shared/billingClients/paymentTermRules';
import type { resolveInvoiceBillingTerms } from '../../../../../packages/billing/src/lib/billing/invoiceDueDate';

// generateInvoiceForSalesOrder: the date handed to the terms resolver and the inserted
// invoice_date must be the same tenant-local "today" (resolved once per order).
// The real resolveTenantToday runs against the fake DB below; only the clock
// (Temporal.Now.instant) is stubbed.

const mocks = vi.hoisted(() => ({
  settings: undefined as Record<string, unknown> | undefined,
  insertedInvoices: [] as Array<Record<string, any>>,
  resolveInvoiceBillingTerms: vi.fn<typeof resolveInvoiceBillingTerms>(),
}));

function makeBuilder(table: string) {
  const rows = () => {
    if (table === 'sales_order_lines') {
      return [{ so_line_id: 'l1', service_id: 's1', quantity_ordered: 2, quantity_fulfilled: 0, quantity_invoiced: 0, unit_price: 100 }];
    }
    if (table === 'service_catalog') return [{ service_id: 's1', service_name: 'Widget Pro' }];
    return [];
  };
  const qb: any = {
    where: () => qb,
    whereIn: () => qb,
    andWhere: () => qb,
    select: () => qb,
    forUpdate: () => qb,
    orderBy: () => qb,
    whereExists: () => qb,
    update: async () => 1,
    insert: async (row: Record<string, any>) => {
      if (table === 'invoices') mocks.insertedInvoices.push(row);
    },
    first: async () => {
      if (table === 'sales_orders') {
        return { so_id: 'so-1', so_number: 'SO-1', client_id: 'client-1', currency_code: 'USD', status: 'confirmed', invoice_mode: 'manual' };
      }
      if (table === 'tenant_settings') return mocks.settings ? { settings: mocks.settings } : undefined;
      return undefined;
    },
    then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
  };
  return qb;
}

const fakeDb: any = vi.fn((table: string) => makeBuilder(table));
fakeDb.raw = vi.fn(() => ({}));
fakeDb.fn = { now: vi.fn(() => 'now') };

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: 'tenant-1' }, ...args),
  getSession: vi.fn(),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: vi.fn(async () => ({ knex: fakeDb })),
  withTransaction: vi.fn(async (_knex: any, cb: (trx: any) => Promise<unknown>) => cb(fakeDb)),
}));
vi.mock('@alga-psa/inventory/actions/fulfillmentActions', () => ({ fulfillSalesOrderLine: vi.fn() }));
vi.mock('@alga-psa/inventory/actions/dropShipActions', () => ({ confirmDropShipShipment: vi.fn() }));
vi.mock('../../../../../packages/billing/src/actions/invoiceGeneration', () => ({
  generateInvoiceNumber: vi.fn(async () => 'INV-1'),
}));
vi.mock('../../../../../packages/billing/src/lib/billing/invoiceDueDate', () => ({
  resolveInvoiceBillingTerms: mocks.resolveInvoiceBillingTerms,
}));
vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  getInitialInvoiceTaxSource: vi.fn(async () => 'internal'),
}));
vi.mock('../../../../../packages/billing/src/services/taxService', () => ({ TaxService: class {} }));
const persistManualInvoiceCharges = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../../../packages/billing/src/services/invoiceService', () => ({
  validateSessionAndTenant: vi.fn(async () => ({ session: { user: { id: 'u1' } } })),
  getClientDetails: vi.fn(async () => ({ client_id: 'client-1', client_name: 'Acme' })),
  validateClientBillingEmail: vi.fn(async () => ({ valid: true })),
  persistManualInvoiceCharges,
  calculateAndDistributeTax: vi.fn(async () => undefined),
  updateInvoiceTotalsAndRecordTransaction: vi.fn(async () => undefined),
}));

import { generateInvoiceForSalesOrder } from '../../../../../packages/billing/src/actions/salesOrderInvoicingActions';

describe('generateInvoiceForSalesOrder tenant-local invoice date', () => {
  beforeEach(() => {
    mocks.settings = undefined;
    mocks.insertedInvoices.length = 0;
    const term = builtInTerms.find(item => item.id === 'net_30')!;
    mocks.resolveInvoiceBillingTerms.mockReset();
    mocks.resolveInvoiceBillingTerms.mockImplementation(async (_trx, _tenant, _clientId, base) => ({
      billingProfileId: 'profile-1',
      paymentMethod: null,
      term,
      source: 'profile' as const,
      dueDate: dueDateForPaymentTerms(base, term.rule),
    }));
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-10-18T22:00:00Z'));
  });
  afterEach(() => vi.restoreAllMocks());

  it('Sydney tenant at 2026-10-18T22:00Z: due-date base and invoice_date are both 2026-10-19', async () => {
    mocks.settings = { timezone: 'Australia/Sydney' };

    const result = await (generateInvoiceForSalesOrder as any)('so-1');

    expect(result).toMatchObject({ success: true });
    expect(mocks.resolveInvoiceBillingTerms).toHaveBeenCalledTimes(1);
    expect(mocks.resolveInvoiceBillingTerms).toHaveBeenCalledWith(fakeDb, 'tenant-1', 'client-1', '2026-10-19');
    expect(mocks.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-11-18',
      payment_term_id: 'net_30',
      payment_term_name: 'Net 30',
      payment_term_rule: { kind: 'days', days: 30 },
      payment_term_source: 'profile',
      due_date_overridden: false,
    });
  });

  it('no saved timezone: both use the UTC date', async () => {
    const result = await (generateInvoiceForSalesOrder as any)('so-1');

    expect(result).toMatchObject({ success: true });
    expect(mocks.resolveInvoiceBillingTerms).toHaveBeenCalledWith(fakeDb, 'tenant-1', 'client-1', '2026-10-18');
    expect(mocks.insertedInvoices[0].invoice_date).toBe('2026-10-18');
    expect(mocks.insertedInvoices[0].due_date).toBe('2026-11-17');
  });

  it('charge description is the catalog item name, not the SO number', async () => {
    persistManualInvoiceCharges.mockClear();
    const result = await (generateInvoiceForSalesOrder as any)('so-1');

    expect(result).toMatchObject({ success: true });
    const items = (persistManualInvoiceCharges.mock.calls[0] as any[])[2];
    expect(items).toEqual([expect.objectContaining({ service_id: 's1', description: 'Widget Pro' })]);
  });
});
