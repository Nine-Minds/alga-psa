import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  // Same shape as billing's PaymentLinkError; a client-portal test must not import billing (feature-to-feature).
  PaymentLinkError: class PaymentLinkError extends Error {
    constructor(readonly code: string, message: string, options?: { cause?: unknown }) {
      super(message, options);
      this.name = 'PaymentLinkError';
    }
  },
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getOrCreateInvoicePaymentLinkUrl: vi.fn(async () => 'https://checkout.test/session'),
  getActiveInvoicePaymentLinkUrl: vi.fn(),
  getInvoicePaymentStatus: vi.fn(),
  expireInvoicePaymentLinksForTerminalStatus: vi.fn(),
  loggerError: vi.fn(),
  loggerInfo: vi.fn(),
  totalPaid: 0,
  invoice: {
    invoice_id: 'invoice-1',
    client_id: 'client-1',
    finalized_at: '2026-09-01T00:00:00Z',
    status: 'sent',
    invoice_type: 'standard',
    total_amount: 10_000,
    credit_applied: 0,
    payment_method: null as string | null,
  },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action(
      { user_id: 'portal-user', contact_id: 'contact-1' },
      { tenant: 'tenant-1' },
      ...args,
    ),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: async (_knex: unknown, callback: (trx: unknown) => unknown) => callback({}),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (tableName: string) => {
      const query: any = {
        where: () => query,
        select: () =>
          tableName.startsWith('client_portal_user_billing_profiles')
            ? Promise.resolve([])
            : query,
        sum: () => query,
        first: async () => tableName === 'contacts'
          ? { client_id: 'client-1' }
          : tableName === 'invoice_payments'
            ? { total: String(mocks.totalPaid) }
            : mocks.invoice,
      };
      return query;
    },
  }),
}));

vi.mock('@alga-psa/billing/actions/paymentLinkError', () => ({ PaymentLinkError: mocks.PaymentLinkError }));

vi.mock('@alga-psa/billing/actions/paymentActions', () => ({
  getActiveInvoicePaymentLinkUrl: mocks.getActiveInvoicePaymentLinkUrl,
  getInvoicePaymentStatus: mocks.getInvoicePaymentStatus,
  getOrCreateInvoicePaymentLinkUrl: mocks.getOrCreateInvoicePaymentLinkUrl,
  expireInvoicePaymentLinksForTerminalStatus: mocks.expireInvoicePaymentLinksForTerminalStatus,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    error: mocks.loggerError,
    info: mocks.loggerInfo,
    warn: vi.fn(),
  },
}));

import { getClientPortalInvoicePaymentLink } from './clientPaymentActions';
const { PaymentLinkError } = mocks;

describe('getClientPortalInvoicePaymentLink — offline payment methods', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoice.payment_method = null;
    mocks.invoice.credit_applied = 0;
    mocks.totalPaid = 0;
  });

  it.each(['check', 'bank_transfer'])(
    'rejects %s invoices before creating an online checkout session',
    async (paymentMethod) => {
      mocks.invoice.payment_method = paymentMethod;

      const result = await getClientPortalInvoicePaymentLink('invoice-1');

      expect(result).toMatchObject({
        success: false,
        error: { code: 'offline_payment_method' },
      });
      expect(mocks.getOrCreateInvoicePaymentLinkUrl).not.toHaveBeenCalled();
    },
  );

  it.each(['credit_card', null])(
    'keeps checkout available when the payment method is %s',
    async (paymentMethod) => {
      mocks.invoice.payment_method = paymentMethod;

      const result = await getClientPortalInvoicePaymentLink('invoice-1');

      expect(result).toEqual({
        success: true,
        data: { paymentUrl: 'https://checkout.test/session' },
      });
      expect(mocks.getOrCreateInvoicePaymentLinkUrl).toHaveBeenCalledWith('invoice-1');
    },
  );

  it('keeps unknown provider permissions out of portal administrator detail', async () => {
    const cause = Object.assign(new Error('Permission denied: unknown_future_write'), {
      type: 'StripePermissionError',
    });
    mocks.getOrCreateInvoicePaymentLinkUrl.mockRejectedValueOnce(
      new PaymentLinkError('payment_link_creation_failed', 'Checkout failed', { cause }),
    );

    const result = await getClientPortalInvoicePaymentLink('invoice-1');
    expect(result.error?.code).toBe('payment_link_creation_failed');
    expect(result.error?.stripePermission).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('unknown_future_write');
  });

  it('returns only the allowlisted Checkout permission diagnosis and does not make denial retryable', async () => {
    mocks.getOrCreateInvoicePaymentLinkUrl.mockRejectedValueOnce(new PaymentLinkError(
      'payment_link_creation_failed',
      'Checkout session creation failed',
      { cause: Object.assign(new Error('Stripe rejected request'), { stripePermissionId: 'checkout_session_write', stripeCapability: 'core-payments' }) },
    ));

    const result = await getClientPortalInvoicePaymentLink('invoice-1');

    expect(result).toEqual({
      success: false,
      error: {
        code: 'stripe_permission_denied',
        message: 'Your payment could not be started. Please contact your tenant administrator.',
        retryable: false,
        stripePermission: { permissionId: 'checkout_session_write', capability: 'core-payments' },
      },
    });
    expect(mocks.loggerError).toHaveBeenCalled();
  });

  it.each([
    "Enabling one of the following permissions ('checkout_session_write') would allow this request to continue.",
    "Having the 'rak_checkout_session_write' permission would allow this request to continue.",
  ])('shows the administrator guidance, not the retry message, for a refusal worded "%s"', async (wording) => {
    // The shape EE's permission translation gives a refusal worded either way (covered in EE).
    const cause = Object.assign(new Error(wording), { stripePermissionId: 'checkout_session_write', stripeCapability: 'core-payments' });
    mocks.getOrCreateInvoicePaymentLinkUrl.mockRejectedValueOnce(new PaymentLinkError('payment_link_creation_failed', 'Checkout failed', { cause }));
    const result = await getClientPortalInvoicePaymentLink('invoice-1');
    expect(result).toMatchObject({ success: false, error: {
      code: 'stripe_permission_denied', retryable: false,
      message: 'Your payment could not be started. Please contact your tenant administrator.',
    } });
    expect(JSON.stringify(result)).not.toContain('Enabling');
    expect(JSON.stringify(result)).not.toContain('rak_');
  });

  it('carries an ID-less customer write denial to the payer without offering retry', async () => {
    // The shape EE's permission translation gives an ID-less denial (covered in EE, which owns it);
    // the portal must not depend on EE code.
    const cause = Object.assign(new Error('Permission denied.'), { type: 'StripePermissionError', statusCode: 403, stripePermissionId: 'customer_write', stripeCapability: 'core-payments' });
    mocks.getOrCreateInvoicePaymentLinkUrl.mockRejectedValueOnce(new PaymentLinkError('payment_link_creation_failed', 'Customer update failed', { cause }));

    const result = await getClientPortalInvoicePaymentLink('invoice-1');
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'stripe_permission_denied',
        message: expect.stringContaining('contact your tenant administrator'),
        retryable: false,
        stripePermission: { permissionId: 'customer_write', capability: 'core-payments' },
      },
    });
    expect(JSON.stringify(result)).toContain('customer_write');
    expect(JSON.stringify(result)).not.toContain('Permission denied');
  });
});

describe('getClientPortalInvoicePaymentLink — amount due nets payments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoice.payment_method = null;
    mocks.invoice.credit_applied = 0;
    mocks.totalPaid = 0;
  });

  it('reports no_amount_due when payments cover the whole total', async () => {
    mocks.totalPaid = 10_000;

    const result = await getClientPortalInvoicePaymentLink('invoice-1');

    expect(result).toMatchObject({ success: false, error: { code: 'no_amount_due' } });
    expect(mocks.getOrCreateInvoicePaymentLinkUrl).not.toHaveBeenCalled();
  });

  it('reports no_amount_due when credit plus payments cover the total', async () => {
    mocks.invoice.credit_applied = 4_000;
    mocks.totalPaid = 6_000;

    const result = await getClientPortalInvoicePaymentLink('invoice-1');

    expect(result).toMatchObject({ success: false, error: { code: 'no_amount_due' } });
  });

  it('keeps checkout available for a partial payment', async () => {
    mocks.totalPaid = 1_000;

    const result = await getClientPortalInvoicePaymentLink('invoice-1');

    expect(result).toMatchObject({ success: true });
  });
});
