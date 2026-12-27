import { beforeEach, describe, expect, it, vi } from 'vitest';

/** No double collection: a delegated invoice never mints a direct Checkout session. */
const mocks = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  getOrCreatePaymentLink: vi.fn(async () => ({ url: 'https://checkout.test/s' })),
}));

vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../src/lib/authHelpers', () => ({ getCurrentUserAsync: vi.fn(async () => ({ tenant: 't1', user_type: 'internal' })) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getConnection: vi.fn(async () => ({})),
  tenantDb: vi.fn(() => ({ table: (name: string) => ({
    where: () => ({
      whereIn: () => ({ first: async () => undefined }),
      first: async () => name === 'invoices' ? {
        invoice_id: 'inv-1', client_id: 'client', status: 'sent', total_amount: 100,
        credit_applied: 0, finalized_at: '2026-01-02',
      } : undefined,
    }),
  }) })),
  algapayTables: () => ({ invoiceDelegations: () => ({ where: () => ({ first: async () => mocks.delegation }) }) }),
}));
vi.mock('../src/services/invoiceCollectionOwner', () => ({
  resolveInvoiceCollectionOwner: async () => ({ owner: mocks.delegation ? 'algapay' : 'stripe' }),
}));
vi.mock('@enterprise/lib/payments', () => ({
  createStripePaymentProvider: vi.fn(),
  PaymentService: {
    create: vi.fn(async () => ({
      hasEnabledProvider: async () => true,
      getPaymentSettings: async () => ({ paymentLinksInEmails: true }),
      getOrCreatePaymentLink: mocks.getOrCreatePaymentLink,
    })),
  },
}));

import { getOrCreateInvoicePaymentLink } from '../src/actions/paymentActions';

describe('paymentActions collection-owner guard', () => {
  beforeEach(() => {
    process.env.EDITION = 'ee';
    mocks.delegation = null;
    mocks.getOrCreatePaymentLink.mockClear();
  });

  it('no delegation row: unchanged, session is created', async () => {
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toEqual({ url: 'https://checkout.test/s' });
    expect(mocks.getOrCreatePaymentLink).toHaveBeenCalledTimes(1);
  });

  it('delegation row: returns null and creates nothing', async () => {
    mocks.delegation = { delegation_id: 'del-1' };
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
  });
});
