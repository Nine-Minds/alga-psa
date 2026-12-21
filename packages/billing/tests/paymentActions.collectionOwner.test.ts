import { beforeEach, describe, expect, it, vi } from 'vitest';

/** No double collection: a delegated invoice never mints a direct Checkout session. */
const mocks = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  delegationLookupFails: false,
  invoiceExists: false,
  getOrCreatePaymentLink: vi.fn(async () => ({ url: 'https://checkout.test/s' })),
}));

vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../src/lib/authHelpers', () => ({ getCurrentUserAsync: vi.fn(async () => ({ tenant: 't1', user_type: 'internal' })) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getConnection: vi.fn(async () => ({})),
  tenantDb: vi.fn(() => ({
    table: (name: string) => {
      const query = {
        where: () => query,
        whereIn: () => query,
        whereRaw: () => query,
        select: () => query,
        limit: () => query,
        as: () => query,
        first: async () => {
          if (name === 'algapay_invoice_delegations as d') {
            if (mocks.delegationLookupFails) throw new Error('ownership lookup interrupted');
            return mocks.delegation;
          }
          if (name === 'invoices' && mocks.invoiceExists) {
            return { invoice_id: 'inv-1', status: 'sent', finalized_at: new Date(), total_amount: 50_000 };
          }
          return undefined;
        },
      };
      return query;
    },
  })),
  algapayTables: () => ({ invoiceDelegations: () => ({ where: () => ({ first: async () => mocks.delegation }) }) }),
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

import { getOrCreateInvoicePaymentLink, getInvoicePaymentLinkUrlForEmail } from '../src/actions/paymentActions';

describe('paymentActions collection-owner guard', () => {
  beforeEach(() => {
    process.env.EDITION = 'ee';
    mocks.delegation = null;
    mocks.delegationLookupFails = false;
    mocks.invoiceExists = false;
    mocks.getOrCreatePaymentLink.mockClear();
  });

  it('no delegation row: unchanged, session is created', async () => {
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toEqual({ url: 'https://checkout.test/s' });
    expect(await getInvoicePaymentLinkUrlForEmail('t1', 'inv-1')).toBe('https://checkout.test/s');
    expect(mocks.getOrCreatePaymentLink).toHaveBeenCalledTimes(2);
  });

  it('unreadable ownership never falls through to direct Checkout', async () => {
    mocks.invoiceExists = true;
    mocks.delegationLookupFails = true;
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail('t1', 'inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
  });

  it('delegation row: both paths return null and create nothing', async () => {
    mocks.delegation = { delegation_id: 'del-1' };
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail('t1', 'inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
  });
});
