import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/payments/paymentServiceInternal', () => ({
  getPaymentService: vi.fn(),
  expireInvoicePaymentLinksForTerminalStatus: vi.fn(),
}));
vi.mock('@alga-psa/tenancy/lib/portalDomainStatus', () => ({ getPortalDomainStatusForTenant: vi.fn() }));
const delegation = vi.hoisted(() => ({ row: null as null | Record<string, unknown>, fail: false }));
const directCollection = vi.hoisted(() => ({ totalPaid: 0, processing: false, isAch: false, hasActiveLink: false }));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({ isTransaction: true })),
  tenantDb: vi.fn(() => ({
    table: (name: string) => {
      const filter: Record<string, unknown> = {};
      let statuses: string[] = [];
      const query: any = {
        where: (next: unknown) => {
          // Grouped claim predicates add their status list in the first callback.
          if (typeof next === 'function') next.call(query, query);
          else if (next && typeof next === 'object') {
            Object.assign(filter, next);
            if (typeof filter.status === 'string') statuses = [filter.status];
          }
          return query;
        },
        whereIn: (column: string, values: string[]) => {
          if (column.endsWith('status')) statuses = values;
          return query;
        },
        // This fixture has no completed or replaced links.
        orWhere: () => query,
        modify: (next: (builder: unknown) => void) => {
          next(query);
          return query;
        },
        whereRaw: () => query,
        forUpdate: () => query,
        select: () => query,
        limit: () => query,
        sum: () => query,
        as: () => query,
        first: async () => {
          if (name === 'algapay_invoice_delegations as d') {
            if (delegation.fail) throw new Error('Initial delegation lookup failed');
            return delegation.row;
          }
          if (name === 'invoices') return payable;
          if (name === 'invoice_payments') return { total: directCollection.totalPaid };
          if (name.startsWith('invoice_payment_links') && statuses.includes('active') && directCollection.hasActiveLink) {
            return { link_id: 'link-1' };
          }
          if (name === 'invoice_autopay_attempts' && filter.status === 'processing' && directCollection.processing &&
              (!filter.is_ach || directCollection.isAch)) {
            return { attempt_id: 'processing-attempt' };
          }
          return undefined;
        },
      };
      return query;
    },
  })),
  algapayTables: vi.fn(() => {
    const empty = { where: () => empty, whereIn: () => empty, whereNot: () => empty, first: async () => undefined };
    const readDelegation = {
      forUpdate: () => readDelegation,
      first: async () => {
        if (delegation.fail) throw new Error('Initial delegation lookup failed');
        return delegation.row;
      },
    };
    return {
      invoiceDelegations: () => ({ where: () => readDelegation }),
      attemptReservations: () => empty,
      commandOutbox: () => empty,
      // No outside-refund review is open in these fixtures.
      reconciliationDiscrepancies: () => empty,
    };
  }),
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { resolvePayLink, isSafeCheckoutRedirect, type PayLinkDeps } from './payLinkResolver';
import { issuePaymentLinkToken } from '../lib/payments/paymentLinkToken';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INVOICE = '22222222-2222-4222-8222-222222222222';
const PORTAL = 'https://psa.example.test/client-portal/billing?tab=invoices&invoiceId=' + INVOICE;
const NOW = new Date('2026-10-01T00:00:00Z');
const payable = {
  invoice_id: INVOICE,
  status: 'sent',
  finalized_at: '2026-09-01T00:00:00Z',
  invoice_type: 'standard',
  total_amount: 10_000,
  credit_applied: 0,
  payment_method: null,
};

function deps(overrides: Partial<PayLinkDeps> = {}): PayLinkDeps {
  return {
    now: () => NOW,
    loadInvoice: vi.fn(async () => payable),
    getCheckoutUrl: vi.fn(async () => 'https://checkout.stripe.com/c/pay/cs_test_1'),
    buildPortalUrl: vi.fn(async () => PORTAL),
    ...overrides,
  };
}
const token = (hours = 168) => issuePaymentLinkToken({ tenantId: TENANT, invoiceId: INVOICE, lifetimeHours: hours }, NOW).token;

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'unit-test-secret';
  delegation.row = null;
  delegation.fail = false;
  directCollection.totalPaid = 0;
  directCollection.processing = false;
  directCollection.isAch = false;
  directCollection.hasActiveLink = false;
});

describe('resolvePayLink', () => {
  it('redirects to the provider session for an eligible invoice, scoped to the token tenant', async () => {
    const d = deps();
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'redirect', url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
    expect(d.loadInvoice).toHaveBeenCalledWith(TENANT, INVOICE);
    expect(d.getCheckoutUrl).toHaveBeenCalledWith(TENANT, INVOICE);
  });

  it.each([true, false])('blocks an unreadable delegation with alga-pay enabled=%s', async (enabled) => {
    const d = deps({
      isAlgaPayEnabled: vi.fn(async () => enabled),
      getAlgaPayHostedUrl: vi.fn(async () => 'https://sandbox.pay.algapay.example/checkout'),
    });
    delegation.fail = true;
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'fallback', reason: 'unavailable', portalUrl: PORTAL });
    expect(d.getCheckoutUrl).not.toHaveBeenCalled();
    expect(d.getAlgaPayHostedUrl).not.toHaveBeenCalled();

    delegation.fail = false;
    expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'redirect' });
    expect(d.getCheckoutUrl).toHaveBeenCalledOnce();
  });

  it.each(['paid', 'cancelled', 'draft'])('falls back to the portal for a %s invoice without creating a session', async (status) => {
    const d = deps({ loadInvoice: vi.fn(async () => ({ ...payable, status })) });
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'fallback', reason: 'not_payable', portalUrl: PORTAL });
    expect(d.getCheckoutUrl).not.toHaveBeenCalled();
  });

  it('withholds a direct checkout for a processing debit or a balance already covered by cash', async () => {
    const d = deps({ isAlgaPayEnabled: vi.fn(async () => true) });
    directCollection.processing = true;
    expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });

    directCollection.processing = false;
    directCollection.totalPaid = payable.total_amount;
    expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'fallback', reason: 'not_payable' });
    expect(d.getCheckoutUrl).not.toHaveBeenCalled();

    directCollection.totalPaid -= 5_000;
    expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'redirect' });
    expect(d.getCheckoutUrl).toHaveBeenCalledOnce();
  });

  it.each([true, false])('explains a pending bank debit with alga-pay enabled=%s', async (enabled) => {
    const d = deps({ isAlgaPayEnabled: vi.fn(async () => enabled) });
    directCollection.processing = true;
    directCollection.isAch = true;
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'fallback', reason: 'payment_pending', portalUrl: PORTAL });
    expect(d.getCheckoutUrl).not.toHaveBeenCalled();
  });

  it('falls back for offline-payment invoices, missing invoices, and fully credited invoices', async () => {
    for (const row of [{ ...payable, payment_method: 'check' }, null, { ...payable, credit_applied: 10_000 }]) {
      const d = deps({ loadInvoice: vi.fn(async () => row) });
      expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'fallback', reason: 'not_payable' });
      expect(d.getCheckoutUrl).not.toHaveBeenCalled();
    }
  });

  it('falls back without creating a session while the invoice waits for its Xero number', async () => {
    // alga-2026-0002746: the provider keeps the description, which would quote the provisional number.
    const d = deps({ loadInvoice: vi.fn(async () => ({ ...payable, invoice_number_source: 'pending_external' })) });
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'fallback', reason: 'not_payable', portalUrl: PORTAL });
    expect(d.getCheckoutUrl).not.toHaveBeenCalled();

    const settled = deps({ loadInvoice: vi.fn(async () => ({ ...payable, invoice_number_source: 'external' })) });
    expect(await resolvePayLink(token(), settled)).toMatchObject({ kind: 'redirect' });
  });

  it('falls back (not_payable) when the payment service yields no session (balance settled / no provider)', async () => {
    const d = deps({ getCheckoutUrl: vi.fn(async () => null) });
    expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'fallback', reason: 'not_payable', portalUrl: PORTAL });
  });

  it('falls back with the portal URL for an expired token and touches nothing', async () => {
    const d = deps({ now: () => new Date(NOW.getTime() + 169 * 3600_000) });
    expect(await resolvePayLink(token(168), d)).toEqual({ kind: 'fallback', reason: 'expired', portalUrl: null });
    expect(d.loadInvoice).not.toHaveBeenCalled();
    expect(d.getCheckoutUrl).not.toHaveBeenCalled();
  });

  it('falls back for invalid or tampered tokens and touches nothing', async () => {
    const d = deps();
    const t = token();
    for (const bad of ['garbage', t.slice(0, -3) + 'AAA', '']) {
      expect(await resolvePayLink(bad, d)).toEqual({ kind: 'fallback', reason: 'invalid', portalUrl: null });
    }
    expect(d.loadInvoice).not.toHaveBeenCalled();
  });

  it('never throws: provider failure becomes an "unavailable" fallback', async () => {
    const d = deps({ getCheckoutUrl: vi.fn(async () => { throw new Error('Simulated Stripe outage'); }) });
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'fallback', reason: 'unavailable', portalUrl: PORTAL });
  });

  it('refuses to redirect to an unsafe URL', async () => {
    for (const url of ['javascript:alert(1)', '//evil.test/x', 'https://user:pw@evil.test/', '/relative']) {
      const d = deps({ getCheckoutUrl: vi.fn(async () => url) });
      expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
    }
  });
});

describe('isSafeCheckoutRedirect', () => {
  it('accepts absolute https URLs only (http only outside production)', () => {
    expect(isSafeCheckoutRedirect('https://checkout.stripe.com/c/pay/x')).toBe(true);
    expect(isSafeCheckoutRedirect('ftp://x.test')).toBe(false);
    expect(isSafeCheckoutRedirect(undefined)).toBe(false);
    const env = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = 'production';
    expect(isSafeCheckoutRedirect('http://checkout.test/x')).toBe(false);
    (process.env as Record<string, string>).NODE_ENV = env as string;
  });

  // One collection owner per invoice: an AlgaPay-delegated invoice never mints a direct Checkout session.
  it('falls back not_payable and creates no Checkout session when the invoice is delegated to AlgaPay', async () => {
    delegation.row = { delegation_id: 'del-1' };
    const d = deps();
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'fallback', reason: 'not_payable', portalUrl: PORTAL });
    expect(d.getCheckoutUrl).not.toHaveBeenCalled();
  });

  it.each([true, false])('verifies an aligned direct link before redirect with alga-pay enabled=%s', async (enabled) => {
    delegation.row = {
      invoice_id: INVOICE, delegation_id: 'del-1', connection_id: 'conn-1', state: 'open',
      effective_amount_minor: payable.total_amount, revision: 1, remote_request_id: 'request-1',
      authority_expires_at: new Date('2099-01-01'),
    };
    directCollection.hasActiveLink = true;
    const d = deps({ isAlgaPayEnabled: async () => enabled });
    expect(await resolvePayLink(token(), d)).toEqual({ kind: 'redirect', url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
    expect(d.getCheckoutUrl).toHaveBeenCalledWith(TENANT, INVOICE, { verifyCollection: true });

    directCollection.totalPaid = 5_000;
    expect(await resolvePayLink(token(), d)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
    expect(d.getCheckoutUrl).toHaveBeenCalledOnce();
  });
});
