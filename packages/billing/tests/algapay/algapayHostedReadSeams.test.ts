import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  flagEnabled: false,
  origin: null as string | null,
  invoice: {
    invoice_id: '22222222-2222-4222-8222-222222222222',
    status: 'sent',
    finalized_at: '2026-12-14T00:00:00Z',
    invoice_type: 'standard',
    total_amount: 12500,
    credit_applied: 0,
    payment_method: null as string | null,
  },
  delegation: null as null | Record<string, unknown>,
  outboxUpdateCalled: false,
  dispatchOutbox: vi.fn(async () => ({ succeeded: 1 })),
  getPaymentService: vi.fn(async () => null as any),
}));

vi.mock('@alga-psa/core/server', () => ({
  featureFlags: {
    isEnabled: vi.fn(async () => state.flagEnabled),
  },
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action({ user_id: 'user-1' }, { tenant: '11111111-1111-4111-8111-111111111111' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  permissionError: (message: string) => ({ permissionError: message }),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getConnection: vi.fn(async () => ({})),
  tenantDb: vi.fn(() => ({
    table: (name: string) => ({
      where: () => ({
        whereIn: () => ({ first: async () => undefined }),
        first: async () => (name === 'invoices' ? state.invoice : undefined),
      }),
    }),
  })),
  algapayTables: vi.fn(() => ({
    invoiceDelegations: () => ({
      where: () => ({ first: async () => state.delegation }),
    }),
    commandOutbox: () => ({
      where: () => ({
        update: async () => {
          state.outboxUpdateCalled = true;
          return 1;
        },
      }),
    }),
  })),
}));
vi.mock('@alga-psa/tenancy/lib/tenantPortalUrl', () => ({
  getTenantPortalBaseUrl: vi.fn(async () => state.origin),
  buildTenantPortalUrl: vi.fn(async () =>
    state.origin ? `${state.origin}/client-portal/billing` : null,
  ),
}));
vi.mock('../../src/services/enterprisePaymentsBridge', () => ({
  isEnterpriseBuild: () => false,
  loadEnterprisePaymentsModule: async () => null,
}));
vi.mock('../../src/lib/authHelpers', () => ({
  getCurrentUserAsync: vi.fn(async () => ({
    user_id: 'user-1',
    tenant: '11111111-1111-4111-8111-111111111111',
  })),
}));
vi.mock('../../src/services/algapay/serverFactory', () => ({
  createServerAlgaPaySyncEngine: vi.fn(async () => ({
    dispatchOutbox: state.dispatchOutbox,
  })),
}));

import { getInvoiceEmailLinkContext } from '../../src/actions/invoiceEmailLinkContext';
import {
  getInvoicePaymentLinkAction,
  retryAlgaPayInvoicePaymentLinkAction,
} from '../../src/actions/invoicePaymentLinkActions';
import { resolvePayLink, type PayLinkDeps } from '../../src/actions/payLinkResolver';
import {
  getActiveInvoicePaymentLinkUrl,
  getInvoicePaymentLinkUrlForEmail,
  getOrCreateInvoicePaymentLink,
} from '../../src/actions/paymentActions';
import { PaymentLinkError } from '../../src/actions/paymentLinkError';
import { issuePaymentLinkToken } from '../../src/lib/payments/paymentLinkToken';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INVOICE = '22222222-2222-4222-8222-222222222222';
const HOSTED_URL = 'https://sandbox.pay.algapay.com/r/prtok_hosted_123';
const NOW = new Date('2026-12-14T00:00:00Z');

describe('AlgaPay hosted link read seams (CE / no public origin + pending + flag-off)', () => {
  beforeEach(() => {
    process.env.NEXTAUTH_SECRET = 'unit-test-secret';
    process.env.ALGAPAY_ENVIRONMENT = 'sandbox';
    process.env.ALGAPAY_INSTALLATION_ID = 'install-read-seam-test';
    state.flagEnabled = true;
    state.origin = null; // Essentials appliance with NO public PSA origin
    state.outboxUpdateCalled = false;
    state.dispatchOutbox.mockReset().mockResolvedValue({ succeeded: 1 });
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      remote_request_id: 'pr_1',
      hosted_url: HOSTED_URL,
      authority_expires_at: new Date('2026-12-15T00:00:00Z'),
    };
  });

  it('returns hosted_url from email context and copy-link action with NO public PSA origin configured', async () => {
    const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice);
    expect(emailCtx.portalUrl).toBeUndefined();
    expect(emailCtx.paymentUrl).toBe(HOSTED_URL);
    expect(emailCtx.paymentLinkPending).toBeUndefined();

    const copyLink = await getInvoicePaymentLinkAction(INVOICE);
    expect(copyLink).toEqual({ url: HOSTED_URL });
  });

  it('surfaces pending state without falling back to direct Stripe when hosted_url is not yet provisioned', async () => {
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      remote_request_id: null,
      hosted_url: null,
      authority_expires_at: null,
    };

    const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice);
    expect(emailCtx.paymentUrl).toBeUndefined();
    expect(emailCtx.paymentLinkPending).toBe(true);

    const copyLink = await getInvoicePaymentLinkAction(INVOICE);
    expect(copyLink).toMatchObject({ reason: 'algapay-provisioning-pending' });

    await expect(getOrCreateInvoicePaymentLink(INVOICE)).rejects.toMatchObject({
      name: 'PaymentLinkError',
      code: 'algapay_provisioning_pending',
    });
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();
  });

  it('retryAlgaPayInvoicePaymentLinkAction nudges outbox and returns hosted_url once provisioned', async () => {
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      remote_request_id: null,
      hosted_url: null,
      authority_expires_at: null,
    };
    state.dispatchOutbox.mockImplementationOnce(async () => {
      state.delegation = {
        delegation_id: 'del-1',
        connection_id: 'conn-1',
        remote_request_id: 'pr_1',
        hosted_url: HOSTED_URL,
        authority_expires_at: new Date('2026-12-15T00:00:00Z'),
      };
      return { succeeded: 1 };
    });

    const retried = await retryAlgaPayInvoicePaymentLinkAction(INVOICE);
    expect(state.outboxUpdateCalled).toBe(true);
    expect(state.dispatchOutbox).toHaveBeenCalledWith(TENANT, 'conn-1', { limit: 5 });
    expect(retried).toEqual({ url: HOSTED_URL });
  });

  it('resolvePayLink redirects safely to AlgaPay hosted_url without calling direct getCheckoutUrl, and falls back unavailable when pending', async () => {
    const token = issuePaymentLinkToken(
      { tenantId: TENANT, invoiceId: INVOICE, lifetimeHours: 168 },
      NOW,
    ).token;
    const getCheckoutUrl = vi.fn(async () => 'https://checkout.stripe.com/c/pay/should_not_run');
    const baseDeps: PayLinkDeps = {
      now: () => NOW,
      loadInvoice: vi.fn(async () => state.invoice),
      getCheckoutUrl,
      buildPortalUrl: vi.fn(async () => null),
    };

    expect(await resolvePayLink(token, baseDeps)).toEqual({
      kind: 'redirect',
      url: HOSTED_URL,
    });
    expect(getCheckoutUrl).not.toHaveBeenCalled();

    // Provisioning lagging -> unavailable fallback, still zero direct Checkout calls
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      hosted_url: null,
    };
    expect(await resolvePayLink(token, baseDeps)).toEqual({
      kind: 'fallback',
      reason: 'unavailable',
      portalUrl: null,
    });
    expect(getCheckoutUrl).not.toHaveBeenCalled();
  });

  it('returns hosted_url from CE paymentActions when alga-pay flag is enabled', async () => {
    const link = await getOrCreateInvoicePaymentLink(INVOICE);
    expect(link).toMatchObject({
      paymentLinkId: 'del-1',
      externalLinkId: 'pr_1',
      url: HOSTED_URL,
      provider: 'algapay',
    });
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBe(HOSTED_URL);
    expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBe(HOSTED_URL);
  });

  it('preserves exact S6 behavior across all read seams when alga-pay flag is off', async () => {
    state.flagEnabled = false;
    state.origin = 'https://psa.example.test';

    const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice);
    expect(emailCtx.paymentUrl).toBeUndefined();
    expect(emailCtx.paymentLinkPending).toBeUndefined();
    expect(emailCtx.portalUrl).toBe('https://psa.example.test/client-portal/billing');

    expect(await getInvoicePaymentLinkAction(INVOICE)).toMatchObject({
      reason: 'online-payments-off',
    });
    expect(await retryAlgaPayInvoicePaymentLinkAction(INVOICE)).toMatchObject({
      reason: 'online-payments-off',
    });

    const token = issuePaymentLinkToken(
      { tenantId: TENANT, invoiceId: INVOICE, lifetimeHours: 168 },
      NOW,
    ).token;
    const getCheckoutUrl = vi.fn();
    expect(
      await resolvePayLink(token, {
        now: () => NOW,
        loadInvoice: vi.fn(async () => state.invoice),
        getCheckoutUrl,
        buildPortalUrl: vi.fn(async () => 'https://psa.example.test/client-portal/billing'),
      }),
    ).toEqual({
      kind: 'fallback',
      reason: 'not_payable',
      portalUrl: 'https://psa.example.test/client-portal/billing',
    });
    expect(getCheckoutUrl).not.toHaveBeenCalled();

    expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();

    // Sanity check PaymentLinkError class export
    const err = new PaymentLinkError('algapay_provisioning_pending', 'pending');
    expect(err.code).toBe('algapay_provisioning_pending');
  });
});
