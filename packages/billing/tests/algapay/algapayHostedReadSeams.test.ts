import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  paymentTotalReadFails: false,
  totalPaid: null as number | null,
  delegationReadFails: false,
  liveReservation: false,
  directAttempt: null as string | null,
  directPin: null as string | null,
  flagEnabled: false,
  origin: null as string | null,
  currentUser: {
    user_id: 'user-1',
    tenant: '11111111-1111-4111-8111-111111111111',
    user_type: 'internal' as 'internal' | 'client',
    contact_id: undefined as string | undefined,
  },
  contactClientId: 'client-owner-1' as string | null,
  invoice: {
    invoice_id: '22222222-2222-4222-8222-222222222222',
    client_id: 'client-owner-1',
    status: 'sent',
    finalized_at: '2026-12-14T00:00:00Z',
    invoice_type: 'standard',
    total_amount: 12500,
    credit_applied: 0,
    payment_method: null as string | null,
  } as Record<string, unknown> | undefined,
  delegation: null as null | Record<string, unknown>,
  outboxUpdateCalled: false,
  hasPermissionAllowed: true,
  dispatchOutbox: vi.fn(async () => ({ succeeded: 1 })),
  getPaymentService: vi.fn(async () => ({
    hasEnabledProvider: async () => true,
    getPaymentSettings: async () => ({ paymentLinksInEmails: true, paymentLinkExpirationHours: 24 }),
  })),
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
  hasPermission: vi.fn(async () => state.hasPermissionAllowed),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  permissionError: (message: string) => ({ permissionError: message }),
}));
vi.mock('@alga-psa/db', () => {
  const knex = Object.assign(() => undefined, {
    isTransaction: true,
  });
  return {
  createTenantKnex: vi.fn(async () => ({ knex })),
  getConnection: vi.fn(async () => knex),
  getClientIdFromPortalUser: vi.fn(async (_conn: unknown, user: { user_type?: string; contact_id?: string | null }) =>
    user?.user_type === 'client' && user.contact_id ? state.contactClientId : null
  ),
  getPermittedBillingProfileIdsForPortalUser: vi.fn(async () => null),
  tenantDb: vi.fn(() => ({
    tenantJoin: () => undefined,
    table: (tableExpression: string) => {
      // The shared claim predicate aliases the link table.
      const name = tableExpression.replace(/^(invoice_payment_links) as link$/, '$1');
      let linkStatuses: string[] = [];
      const firstResult = async () => {
        if (name === 'algapay_invoice_delegations as d') return state.delegation;
        if (name === 'invoices') return state.invoice && { ...state.invoice, billing_profile_id: 'bp-1' };
        if (name === 'invoice_autopay_attempts' && state.directAttempt === 'processing') {
          return { attempt_id: 'direct-attempt' };
        }
        if (name === 'invoice_payment_links' && state.directPin === 'link' &&
            linkStatuses.includes('active')) return { link_id: 'direct-link' };
        if (name === 'billing_profile_autopay' && state.directPin === 'mandate') return { billing_profile_id: 'bp-1' };
        if (name === 'contacts') {
          return state.contactClientId ? { client_id: state.contactClientId } : undefined;
        }
        return undefined;
      };
      const query: any = {
        where: (filters?: { status?: string } | ((this: object) => void)) => {
          if (name !== 'invoice_payment_links') return query;
          if (typeof filters === 'function') {
            const checkoutStates = {
              whereIn: (_column: string, statuses: string[]) => {
                linkStatuses = statuses;
                return checkoutStates;
              },
              modify: () => checkoutStates,
              // This fixture has no completed or locally replaced Checkout.
              orWhere: () => checkoutStates,
            };
            filters.call(checkoutStates, checkoutStates);
          } else if (filters?.status) {
            linkStatuses = [filters.status];
          }
          return query;
        },
        forUpdate: () => query,
        sum: () => ({
          first: async () => {
            if (state.paymentTotalReadFails) throw new Error('Payment total unavailable');
            return { total: state.totalPaid };
          },
        }),
        whereIn: () => query,
        whereRaw: () => query,
        limit: () => query,
        as: () => query,
        select: () =>
          name === 'algapay_command_outbox as c'
            ? query
            : name.startsWith('client_portal_user_billing_profiles')
              ? Promise.resolve([])
              : { first: firstResult },
        first: firstResult,
      };
      return query;
    },
  })),
  algapayTables: vi.fn(() => ({
    // No outside-refund review is open in these read-seam fixtures.
    reconciliationDiscrepancies: () => {
      const query = {
        where: () => query,
        whereNot: () => query,
        first: async () => undefined,
      };
      return query;
    },
    invoiceDelegations: () => {
      const query = {
        where: () => query,
        forUpdate: () => query,
        first: async () => {
          if (state.delegationReadFails) throw new Error('Delegation lookup unavailable');
          return state.delegation;
        },
      };
      return query;
    },
    attemptReservations: () => {
      const query = {
        where: () => query,
        whereIn: () => query,
        first: async () => state.liveReservation ? { reservation_id: 'res-1' } : undefined,
      };
      return query;
    },
    commandOutbox: () => {
      const query = {
        where: () => query,
        whereIn: () => query,
        first: async () => undefined,
        update: async () => {
          state.outboxUpdateCalled = true;
          return 1;
        },
      };
      return query;
    },
  })),
  };
});
vi.mock('@alga-psa/tenancy/lib/tenantPortalUrl', () => ({
  getTenantPortalBaseUrl: vi.fn(async () => state.origin),
  buildTenantPortalUrl: vi.fn(async () =>
    state.origin ? `${state.origin}/client-portal/billing` : null,
  ),
}));
vi.mock('../../src/services/enterprisePaymentsBridge', () => ({
  isEnterpriseBuild: () => Boolean(state.directPin || state.directAttempt),
  loadEnterprisePaymentsModule: async () => ({ PaymentService: { create: state.getPaymentService } }),
}));
vi.mock('../../src/lib/authHelpers', () => ({
  getCurrentUserAsync: vi.fn(async () => state.currentUser),
}));
vi.mock('../../src/services/algapay/outboundServerFactory', () => ({
  createServerAlgaPayOutboundSyncEngine: vi.fn(async () => ({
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
import { getAlgaPayDelegationPromptSuppression, lookupAlgaPayInvoiceHostedLink } from '../../src/services/algapay/hostedLinkResolver';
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
    state.paymentTotalReadFails = false;
    state.totalPaid = null;
    state.delegationReadFails = false;
    state.liveReservation = false;
    state.directAttempt = null;
    state.directPin = null;
    state.origin = null; // Essentials appliance with NO public PSA origin
    state.currentUser = {
      user_id: 'user-1',
      tenant: TENANT,
      user_type: 'internal',
      contact_id: undefined,
    };
    state.contactClientId = 'client-owner-1';
    state.hasPermissionAllowed = true;
    state.invoice = {
      invoice_id: INVOICE,
      client_id: 'client-owner-1',
      status: 'sent',
      finalized_at: '2026-12-14T00:00:00Z',
      invoice_type: 'standard',
      total_amount: 12500,
      credit_applied: 0,
      payment_method: null,
    };
    state.outboxUpdateCalled = false;
    state.dispatchOutbox.mockReset().mockResolvedValue({ succeeded: 1 });
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      state: 'open',
      revision: 1,
      remote_request_id: 'pr_1',
      hosted_url: HOSTED_URL,
      effective_amount_minor: 12500,
      authority_expires_at: new Date('2099-12-15T00:00:00Z'),
    };
  });

  it.each(['link', 'mandate'])('withholds signed checkout for an inconsistent delegation pinned by a direct %s', async (pin) => {
    state.directPin = pin;
    state.origin = 'https://portal.example.test';
    const getCheckoutUrl = vi.fn(async () => 'https://checkout.example.test');
    const token = issuePaymentLinkToken({ tenantId: TENANT, invoiceId: INVOICE, lifetimeHours: 24 }, NOW).token;
    const resolve = () => resolvePayLink(token, {
      now: () => NOW,
      loadInvoice: async () => state.invoice as any,
      getCheckoutUrl,
      buildPortalUrl: async () => null,
    });
    state.delegation!.coordination_state = { pending_action: 'amend_pending' };
    expect(await resolve()).toMatchObject({ kind: 'fallback' });
    expect(await getInvoicePaymentLinkAction(INVOICE)).not.toHaveProperty('url');
    expect(await getInvoiceEmailLinkContext(TENANT, state.invoice as any)).not.toHaveProperty('paymentUrl');
    state.delegation!.coordination_state = {};
    state.invoice!.credit_applied = 2_500;
    expect(await resolve()).toMatchObject({ kind: 'fallback' });
    expect(await getInvoicePaymentLinkAction(INVOICE)).not.toHaveProperty('url');
    expect(await getInvoiceEmailLinkContext(TENANT, state.invoice as any)).not.toHaveProperty('paymentUrl');
    expect(getCheckoutUrl).not.toHaveBeenCalled();
    state.delegation!.effective_amount_minor = 10_000;
    expect(await resolve()).toMatchObject({ kind: 'redirect' });
    expect(await getInvoicePaymentLinkAction(INVOICE)).toMatchObject({ url: expect.stringContaining('/pay/') });
    expect(await getInvoiceEmailLinkContext(TENANT, state.invoice as any)).toMatchObject({
      paymentUrl: expect.stringContaining('/pay/'), durablePaymentLink: true,
    });
  });

  it('withholds collection until a processing direct debit definitively fails', async () => {
    state.directAttempt = 'processing';
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBe('payment_pending');
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({
      status: 'unavailable', reason: 'payment_pending',
    });
    await expect(getOrCreateInvoicePaymentLink(INVOICE)).rejects.toMatchObject({ code: 'payment_link_creation_failed' });
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkAction(INVOICE)).not.toHaveProperty('url');
    state.directAttempt = 'failed';
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBeNull();
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({ status: 'ready' });
  });

  it('withholds delegated checkout while the payment total is unavailable and recovers on retry', async () => {
    state.paymentTotalReadFails = true;
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({
      status: 'unavailable',
      reason: 'balance_refresh_pending',
    });
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkAction(INVOICE)).not.toHaveProperty('url');
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBe(
      'balance_refresh_pending',
    );

    state.paymentTotalReadFails = false;
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBeNull();
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({
      status: 'ready',
      url: HOSTED_URL,
    });
  });

  it.each([
    { invoice_type: 'prepayment', is_prepayment: false },
    { invoice_type: 'standard', is_prepayment: true },
  ])('uses net payments for a prepayment stored as $invoice_type (is_prepayment=$is_prepayment)', async (identity) => {
    state.invoice = { ...state.invoice, ...identity, credit_applied: 500 };
    state.totalPaid = 2_000;
    state.delegation = { ...state.delegation, effective_amount_minor: 10_000 };
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({ status: 'ready', url: HOSTED_URL });
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBeNull();

    state.invoice.payment_method = 'check';
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({ status: 'unavailable' });
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBe('nothing_due');
  });

  it('fails closed when the delegation query throws and recovers after the lookup succeeds', async () => {
    state.delegationReadFails = true;
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBe('balance_refresh_pending');
    await expect(lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).rejects.toThrow('Delegation lookup unavailable');
    state.delegationReadFails = false;
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBeNull();
  });

  it('suppresses hosted checkout and reminders for a live reservation before a pending marker exists', async () => {
    state.liveReservation = true;
    expect(await getAlgaPayDelegationPromptSuppression(undefined, TENANT, INVOICE)).toBe('payment_pending');
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({
      status: 'unavailable', reason: 'payment_pending',
    });
    state.liveReservation = false;
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({ status: 'ready' });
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
      state: 'pending',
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
      state: 'pending',
      remote_request_id: null,
      hosted_url: null,
      authority_expires_at: null,
    };
    state.dispatchOutbox.mockImplementationOnce(async () => {
      state.delegation = {
        delegation_id: 'del-1',
        connection_id: 'conn-1',
        state: 'open',
        revision: 1,
        remote_request_id: 'pr_1',
        hosted_url: HOSTED_URL,
        effective_amount_minor: 12500,
        authority_expires_at: new Date('2099-12-15T00:00:00Z'),
      };
      return { succeeded: 1 };
    });

    const retried = await retryAlgaPayInvoicePaymentLinkAction(INVOICE);
    expect(state.outboxUpdateCalled).toBe(true);
    expect(state.dispatchOutbox).toHaveBeenCalledWith(TENANT, 'conn-1', {
      limit: 5,
      operations: ['payment_request.publish'],
    });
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
      state: 'pending',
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

  it.each(['paid', 'withdrawn'])(
    'never returns ready or pending when delegation state is terminal (%s)',
    async (terminalState) => {
      // With a stored hosted_url
      state.delegation = {
        delegation_id: 'del-1',
        connection_id: 'conn-1',
        state: terminalState,
        remote_request_id: 'pr_1',
        hosted_url: HOSTED_URL,
        effective_amount_minor: 12500,
        authority_expires_at: new Date('2099-12-15T00:00:00Z'),
      };
      expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toEqual({
        status: 'not_found',
      });
      expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
      expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
      expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();
      expect(await getInvoicePaymentLinkAction(INVOICE)).toMatchObject({
        reason: 'link-unavailable',
      });

      const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice as any);
      expect(emailCtx.paymentUrl).toBeUndefined();
      expect(emailCtx.paymentLinkPending).toBeUndefined();

      // Even with hosted_url: null, terminal states must NOT report pending
      state.delegation = {
        delegation_id: 'del-1',
        connection_id: 'conn-1',
        state: terminalState,
        remote_request_id: null,
        hosted_url: null,
      };
      expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toEqual({
        status: 'not_found',
      });
      expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
    },
  );

  it('surfaces authority_expired without returning ready, pending, or falling back to Stripe', async () => {
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      state: 'expired',
      remote_request_id: 'pr_1',
      hosted_url: HOSTED_URL,
      authority_expires_at: new Date('2026-12-14T00:00:00Z'),
    };
    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({
      status: 'unavailable',
      reason: 'authority_expired',
    });
    expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkAction(INVOICE)).toMatchObject({
      reason: 'algapay-authority-expired',
    });

    const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice as any);
    expect(emailCtx.paymentUrl).toBeUndefined();
    expect(emailCtx.paymentLinkPending).toBeUndefined();
  });

  it('T023: invalidates stale hosted links while a local balance change awaits remote AlgaPay refresh', async () => {
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      state: 'open',
      revision: 1,
      remote_request_id: 'pr_1',
      hosted_url: HOSTED_URL,
      authority_expires_at: new Date('2099-12-15T00:00:00Z'),
      effective_amount_minor: 12500,
      pending_amount_minor: 10000,
      coordination_state: { pending_action: 'amend_pending' },
    };

    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({
      status: 'unavailable',
      reason: 'balance_refresh_pending',
    });
    expect(await getInvoicePaymentLinkAction(INVOICE)).toMatchObject({
      reason: 'algapay-balance-refresh-pending',
    });
    await expect(getOrCreateInvoicePaymentLink(INVOICE)).rejects.toMatchObject({
      name: 'PaymentLinkError',
      code: 'algapay_provisioning_pending',
    });
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();

    const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice as any);
    expect(emailCtx.paymentUrl).toBeUndefined();
    expect(emailCtx.paymentLinkPending).toBeUndefined();
    expect(emailCtx.paymentPending).toBeUndefined();

    const token = issuePaymentLinkToken(
      { tenantId: TENANT, invoiceId: INVOICE, lifetimeHours: 168 },
      NOW,
    ).token;
    const getCheckoutUrl = vi.fn(async () => 'https://checkout.stripe.com/c/pay/should_not_run');
    expect(
      await resolvePayLink(token, {
        now: () => NOW,
        loadInvoice: vi.fn(async () => state.invoice),
        getCheckoutUrl,
        buildPortalUrl: vi.fn(async () => null),
      }),
    ).toEqual({
      kind: 'fallback',
      reason: 'unavailable',
      portalUrl: null,
    });
    expect(getCheckoutUrl).not.toHaveBeenCalled();
  });

  it('T023: suppresses payment prompts and links when the invoice has zero amount due', async () => {
    state.invoice = { ...state.invoice, total_amount: 12500, credit_applied: 12500 };

    const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice as any);
    expect(emailCtx.paymentUrl).toBeUndefined();
    expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkAction(INVOICE)).toMatchObject({
      reason: 'nothing-due',
    });
  });

  it('suppresses competing checkout across all read seams while ACH/AlgaPay payment is pending', async () => {
    state.delegation = {
      delegation_id: 'del-1',
      connection_id: 'conn-1',
      state: 'collection_pending',
      remote_request_id: 'pr_1',
      hosted_url: HOSTED_URL,
      authority_expires_at: new Date('2099-12-15T00:00:00Z'),
      coordination_state: {
        pending_payment: {
          payment_id: 'pay_pending_1',
          transaction_id: 'txn_pending_1',
          amount_minor: 12500,
          currency: 'USD',
          method: 'ach_debit',
          started_at: '2026-12-14T00:00:00Z',
        },
      },
    };

    expect(await lookupAlgaPayInvoiceHostedLink(TENANT, INVOICE)).toMatchObject({
      status: 'unavailable',
      reason: 'payment_pending',
    });

    const emailCtx = await getInvoiceEmailLinkContext(TENANT, state.invoice as any);
    expect(emailCtx.paymentUrl).toBeUndefined();
    expect(emailCtx.paymentPending).toBe(true);

    expect(await getInvoicePaymentLinkAction(INVOICE)).toMatchObject({
      reason: 'algapay-payment-pending',
    });

    await expect(getOrCreateInvoicePaymentLink(INVOICE)).rejects.toMatchObject({
      name: 'PaymentLinkError',
      code: 'algapay_payment_pending',
    });
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
    expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();

    const token = issuePaymentLinkToken(
      { tenantId: TENANT, invoiceId: INVOICE, lifetimeHours: 168 },
      NOW,
    ).token;
    const getCheckoutUrl = vi.fn(async () => 'https://checkout.stripe.com/c/pay/should_not_run');
    expect(
      await resolvePayLink(token, {
        now: () => NOW,
        loadInvoice: vi.fn(async () => state.invoice),
        getCheckoutUrl,
        buildPortalUrl: vi.fn(async () => null),
      }),
    ).toEqual({
      kind: 'fallback',
      reason: 'unavailable',
      portalUrl: null,
    });
    expect(getCheckoutUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['paid', { status: 'paid' }],
    ['cancelled', { status: 'cancelled' }],
    ['void', { status: 'void' }],
    ['draft', { status: 'draft', finalized_at: null }],
    ['credit_note', { invoice_type: 'credit_note' }],
    ['zero balance', { total_amount: 10000, credit_applied: 10000 }],
  ])(
    'refuses direct paymentActions server-action calls for an ineligible (%s) invoice',
    async (_label, patch) => {
      state.invoice = { ...state.invoice, ...patch };
      expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
      expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
      expect(await getInvoicePaymentLinkUrlForEmail(TENANT, INVOICE)).toBeNull();
    },
  );

  it('refuses cross-client and missing-contact client-portal callers in paymentActions while permitting the owning client', async () => {
    // Different client in same tenant -> refused
    state.currentUser = {
      user_id: 'portal-user-2',
      tenant: TENANT,
      user_type: 'client',
      contact_id: 'contact-other',
    };
    state.contactClientId = 'client-other-2';
    expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();

    // Client user missing contact_id -> refused
    state.currentUser = {
      user_id: 'portal-user-no-contact',
      tenant: TENANT,
      user_type: 'client',
      contact_id: undefined,
    };
    expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();

    // Owning client -> permitted and returns hosted_url
    state.currentUser = {
      user_id: 'portal-user-1',
      tenant: TENANT,
      user_type: 'client',
      contact_id: 'contact-owner',
    };
    state.contactClientId = 'client-owner-1';
    expect(await getOrCreateInvoicePaymentLink(INVOICE)).toMatchObject({
      url: HOSTED_URL,
      provider: 'algapay',
    });
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBe(HOSTED_URL);
  });

  it('refuses internal MSP callers lacking billing:read permission in paymentActions', async () => {
    state.currentUser = {
      user_id: 'msp-user-no-billing',
      tenant: TENANT,
      user_type: 'internal',
      contact_id: undefined,
    };
    state.hasPermissionAllowed = false;
    expect(await getOrCreateInvoicePaymentLink(INVOICE)).toBeNull();
    expect(await getActiveInvoicePaymentLinkUrl(INVOICE)).toBeNull();
  });
});
