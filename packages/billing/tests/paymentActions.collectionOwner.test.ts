import { beforeEach, describe, expect, it, vi } from 'vitest';

/** No double collection: a delegated invoice never mints a direct Checkout session. */
const mocks = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  invoice: undefined as Record<string, unknown> | undefined,
  enabled: false,
  failDelegationLookup: false,
  getHostedLink: vi.fn(),
  getActivePaymentLink: vi.fn(),
  getOrCreatePaymentLink: vi.fn(async () => ({ url: 'https://checkout.test/s' })),
}));

vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../src/lib/authHelpers', () => ({ getCurrentUserAsync: vi.fn(async () => ({ tenant: 't1', user_type: 'internal' })) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getConnection: vi.fn(async () => ({})),
  tenantDb: vi.fn(() => ({ table: () => ({ where: () => ({ whereIn: () => ({ first: async () => undefined }), first: async () => mocks.invoice }) }) })),
  algapayTables: () => ({
    invoiceDelegations: () => ({
      where: () => ({
        first: async () => {
          if (mocks.failDelegationLookup) throw new Error('Initial delegation lookup failed');
          return mocks.delegation;
        },
      }),
    }),
  }),
}));
vi.mock('../src/services/algapay/hostedLinkResolver', () => ({
  isAlgaPayFlagEnabled: vi.fn(async () => mocks.enabled),
  lookupAlgaPayInvoiceHostedLink: mocks.getHostedLink,
}));
vi.mock('@enterprise/lib/payments', () => ({
  createStripePaymentProvider: vi.fn(),
  PaymentService: {
    create: vi.fn(async () => ({
      hasEnabledProvider: async () => true,
      getPaymentSettings: async () => ({ paymentLinksInEmails: true }),
      getOrCreatePaymentLink: mocks.getOrCreatePaymentLink,
      getActivePaymentLink: mocks.getActivePaymentLink,
    })),
  },
}));

import {
  getActiveInvoicePaymentLinkUrl,
  getInvoicePaymentLinkUrlForEmail,
  getOrCreateInvoicePaymentLink,
} from '../src/actions/paymentActions';

describe('paymentActions collection-owner guard', () => {
  beforeEach(() => {
    process.env.EDITION = 'ee';
    mocks.delegation = null;
    mocks.invoice = undefined;
    mocks.enabled = false;
    mocks.failDelegationLookup = false;
    mocks.getHostedLink.mockClear();
    mocks.getActivePaymentLink.mockClear();
    mocks.getOrCreatePaymentLink.mockClear();
  });

  it('no delegation row: unchanged, session is created', async () => {
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toEqual({ url: 'https://checkout.test/s' });
    expect(await getInvoicePaymentLinkUrlForEmail('t1', 'inv-1')).toBe('https://checkout.test/s');
    expect(mocks.getOrCreatePaymentLink).toHaveBeenCalledTimes(2);
  });

  it('refuses checkout and cached links when delegation ownership cannot be read', async () => {
    mocks.invoice = {
      invoice_id: 'inv-1', status: 'sent', finalized_at: new Date(),
      total_amount: 10_000, credit_applied: 0, invoice_type: 'standard',
    };
    mocks.enabled = true;
    mocks.failDelegationLookup = true;
    await expect(getOrCreateInvoicePaymentLink('inv-1')).rejects.toMatchObject({
      code: 'payment_link_creation_failed',
      message: 'We could not start the payment. Please try again.',
    });
    expect(await getActiveInvoicePaymentLinkUrl('inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
    expect(mocks.getActivePaymentLink).not.toHaveBeenCalled();
    expect(mocks.getHostedLink).not.toHaveBeenCalled();

    mocks.enabled = false;
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toEqual({ url: 'https://checkout.test/s' });
  });

  it('delegation row: both paths return null and create nothing', async () => {
    mocks.delegation = { delegation_id: 'del-1' };
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail('t1', 'inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
  });
});
