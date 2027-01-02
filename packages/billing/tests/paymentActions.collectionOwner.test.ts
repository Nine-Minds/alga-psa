import { beforeEach, describe, expect, it, vi } from 'vitest';

/** No double collection: a delegated invoice never mints a direct Checkout session. */
const mocks = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  invoice: undefined as Record<string, unknown> | undefined,
  enabled: false,
  failDelegationLookup: false,
  directLink: false,
  pendingCheckout: false,
  directMandate: false,
  processingDebit: false,
  reservation: null as 'reserved' | 'confirmed' | null,
  failConflictLookup: false,
  failBalanceLookup: false,
  openMutation: false,
  getHostedLink: vi.fn(),
  getActivePaymentLink: vi.fn(async () => ({ url: 'https://checkout.test/s', amount: 15_000 })),
  getOrCreatePaymentLink: vi.fn(async () => ({ url: 'https://checkout.test/s' })),
}));

vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../src/lib/authHelpers', () => ({ getCurrentUserAsync: vi.fn(async () => ({ tenant: 't1', user_type: 'internal' })) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: { isTransaction: true } })),
  getConnection: vi.fn(async () => ({ isTransaction: true })),
  tenantDb: vi.fn(() => ({
    table: (tableExpression: string) => {
      // The shared claim predicate aliases the link table.
      const name = tableExpression.replace(/^(invoice_payment_links) as link$/, '$1');
      return {
      whereRaw() { return this.where({}); },
      where: (filters: { status?: string }) => {
        let linkStatuses = filters.status ? [filters.status] : [];
        const query = {
          // S11's ownership read joins the delegation to its outbox command.
          whereRaw: () => query,
          select: () => query,
          limit: () => query,
          as: () => query,
          where: (group: (this: object) => void) => {
            if (name === 'invoice_payment_links') {
              const checkoutStates = {
                whereIn: (_column: string, statuses: string[]) => {
                  linkStatuses = statuses;
                  return checkoutStates;
                },
                modify: () => checkoutStates,
                // This fixture has no completed or locally replaced Checkout.
                orWhere: () => checkoutStates,
              };
              group.call(checkoutStates, checkoutStates);
            }
            return query;
          },
          forUpdate: () => query,
          sum: () => query,
          whereIn: () => query,
          first: async () => {
            if (name === 'algapay_invoice_delegations as d') {
              if (mocks.failDelegationLookup) throw new Error('Initial delegation lookup failed');
              return mocks.delegation;
            }
            if (name === 'invoice_payment_links') {
              const found = (linkStatuses.includes('active') && mocks.directLink) ||
                (linkStatuses.includes('expire_pending') && mocks.pendingCheckout);
              return found ? { link_id: 'link-1' } : undefined;
            }
            if (name === 'billing_profile_autopay') return mocks.directMandate ? { billing_profile_id: 'profile-1' } : undefined;
            if (name === 'invoice_autopay_attempts' && filters.status === 'processing' && mocks.processingDebit) {
              return { attempt_id: 'direct-attempt' };
            }
            if (name === 'invoice_payments') {
              if (mocks.failBalanceLookup) throw new Error('Balance unavailable');
              return { total: null };
            }
            return name === 'invoices' ? mocks.invoice : undefined;
          },
        };
        return query;
      },
      };
    },
  })),
  algapayTables: () => ({
    // No outside-refund review is open in these fixtures.
    reconciliationDiscrepancies: () => {
      const query = { where: () => query, whereNot: () => query, first: async () => undefined };
      return query;
    },
    invoiceDelegations: () => {
      const first = async () => {
        if (mocks.failDelegationLookup) throw new Error('Initial delegation lookup failed');
        return mocks.delegation;
      };
      return { where: () => ({ first, forUpdate: () => ({ first }) }) };
    },
    commandOutbox: () => {
      const query = {
        where: () => query,
        whereIn: () => query,
        first: async () => mocks.openMutation ? { command_id: 'mutation' } : undefined,
      };
      return query;
    },
    attemptReservations: () => ({
      where: () => ({
        whereIn: (_field: string, statuses: string[]) => ({
          first: async () => {
            if (mocks.failConflictLookup) throw new Error('Reservation read failed');
            return mocks.reservation && statuses.includes(mocks.reservation) ? { reservation_id: 'res-1' } : undefined;
          },
        }),
      }),
    }),
  }),
}));
vi.mock('../src/services/algapay/hostedLinkResolver', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/services/algapay/hostedLinkResolver')>(),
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
  getOrCreateInvoicePaymentLink,
} from '../src/actions/paymentActions';

describe('paymentActions collection-owner guard', () => {
  beforeEach(() => {
    process.env.EDITION = 'ee';
    mocks.delegation = null;
    mocks.invoice = {
      invoice_id: 'inv-1', status: 'sent', finalized_at: new Date(),
      total_amount: 10_000, credit_applied: 0, invoice_type: 'standard',
    };
    mocks.enabled = false;
    mocks.failDelegationLookup = false;
    mocks.directLink = false;
    mocks.pendingCheckout = false;
    mocks.directMandate = false;
    mocks.processingDebit = false;
    mocks.reservation = null;
    mocks.failConflictLookup = false;
    mocks.failBalanceLookup = false;
    mocks.openMutation = false;
    mocks.getHostedLink.mockClear();
    mocks.getActivePaymentLink.mockClear();
    mocks.getOrCreatePaymentLink.mockClear();
  });

  it('no delegation row: unchanged, session is created', async () => {
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toEqual({ url: 'https://checkout.test/s' });
    expect(mocks.getOrCreatePaymentLink).toHaveBeenCalledTimes(1);
  });

  it('unreadable ownership never falls through to direct Checkout', async () => {
    mocks.invoice = { invoice_id: 'inv-1', status: 'sent', finalized_at: new Date(), total_amount: 50_000 };
    mocks.failDelegationLookup = true;
    await expect(getOrCreateInvoicePaymentLink('inv-1')).rejects.toMatchObject({ code: 'payment_link_creation_failed' });
    expect(await getActiveInvoicePaymentLinkUrl('inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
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
    await expect(getOrCreateInvoicePaymentLink('inv-1')).rejects.toMatchObject({ code: 'payment_link_creation_failed' });
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
  });

  it.each([
    { directLink: true, directMandate: false },
    { directLink: false, directMandate: true },
  ])('blocks direct checkout with a conflicting AlgaPay state for %j', async (pin) => {
    mocks.invoice = {
      invoice_id: 'inv-1', status: 'sent', finalized_at: new Date(),
      total_amount: 15_000, credit_applied: 5_000, invoice_type: 'standard', billing_profile_id: 'profile-1',
    };
    mocks.delegation = {
      invoice_id: 'inv-1', delegation_id: 'del-1', connection_id: 'conn-1', state: 'open',
      effective_amount_minor: 10_000, revision: 1, remote_request_id: 'request-1',
      authority_expires_at: new Date('2099-01-01'),
    };
    mocks.enabled = true;
    Object.assign(mocks, pin);

    const expectBlocked = async () => {
      await expect(getOrCreateInvoicePaymentLink('inv-1')).rejects.toMatchObject({ code: 'payment_link_creation_failed' });
      expect(await getActiveInvoicePaymentLinkUrl('inv-1')).toBeNull();
      expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
      expect(mocks.getActivePaymentLink).not.toHaveBeenCalled();
      expect(mocks.getHostedLink).not.toHaveBeenCalled();
    };

    for (const status of ['reserved', 'confirmed'] as const) {
      mocks.reservation = status;
      await expectBlocked();
    }
    mocks.reservation = null;
    for (const coordination_state of [
      { pending_payment: {} },
      { reconciliation_required: true },
      { pending_action: 'reconciliation_required' },
      { pending_action: 'amend_pending' },
      { outside_settlement_mismatches: [{ reconciled_at: null }] },
    ]) {
      mocks.delegation.coordination_state = coordination_state;
      await expectBlocked();
    }
    mocks.delegation.coordination_state = null;
    mocks.failConflictLookup = true;
    await expectBlocked();
    mocks.failConflictLookup = false;
    mocks.failBalanceLookup = true;
    await expectBlocked();
    mocks.failBalanceLookup = false;
    mocks.delegation.effective_amount_minor = 15_000;
    await expectBlocked();
    mocks.delegation.effective_amount_minor = 10_000;
    mocks.openMutation = true;
    await expectBlocked();
    mocks.openMutation = false;

    mocks.processingDebit = true;
    await expectBlocked();
    mocks.processingDebit = false;

    expect(await getActiveInvoicePaymentLinkUrl('inv-1')).toBeNull();
    mocks.getActivePaymentLink.mockResolvedValueOnce({ url: 'https://checkout.test/current', amount: 10_000 });
    expect(await getActiveInvoicePaymentLinkUrl('inv-1')).toBe('https://checkout.test/current');
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toEqual({ url: 'https://checkout.test/s' });
    expect(mocks.getOrCreatePaymentLink).toHaveBeenLastCalledWith('inv-1', { verifyCollection: true });

    // Passive reads remain held. An authenticated Pay Now request reaches the
    // provider service, which retries the expiration before creating a session.
    mocks.pendingCheckout = true;
    mocks.getActivePaymentLink.mockClear();
    mocks.getOrCreatePaymentLink.mockClear();
    expect(await getActiveInvoicePaymentLinkUrl('inv-1')).toBeNull();
    expect(mocks.getActivePaymentLink).not.toHaveBeenCalled();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
    await getOrCreateInvoicePaymentLink('inv-1');
    expect(mocks.getOrCreatePaymentLink).toHaveBeenCalledExactlyOnceWith('inv-1', { verifyCollection: true });
    mocks.pendingCheckout = false;

    mocks.enabled = false;
    mocks.reservation = 'confirmed';
    await expect(getOrCreateInvoicePaymentLink('inv-1')).rejects.toMatchObject({ code: 'payment_link_creation_failed' });
    mocks.reservation = null;
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toEqual({ url: 'https://checkout.test/s' });
  });

  it('missing invoice: refuses without contacting a payment provider', async () => {
    mocks.invoice = undefined;
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toBeNull();
    expect(await getActiveInvoicePaymentLinkUrl('inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
    expect(mocks.getActivePaymentLink).not.toHaveBeenCalled();
  });

  it('delegation row: returns null and creates nothing', async () => {
    mocks.delegation = { delegation_id: 'del-1' };
    expect(await getOrCreateInvoicePaymentLink('inv-1')).toBeNull();
    expect(mocks.getOrCreatePaymentLink).not.toHaveBeenCalled();
  });
});
