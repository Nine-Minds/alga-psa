import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
const dbMocks = vi.hoisted(() => ({
  tenantDb: vi.fn(),
  algapayTables: vi.fn(),
  startInvoiceAutopay: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({})),
  tenantDb: dbMocks.tenantDb,
  algapayTables: dbMocks.algapayTables,
}));
vi.mock('@enterprise/lib/payments', () => ({
  AutopayService: { startInvoiceAutopay: dbMocks.startInvoiceAutopay },
  SavedPaymentMethodService: undefined,
}));

import {
  ownerPermitsDirectAutopay,
  resolveInvoiceCollectionOwner,
  type CollectionOwnerDeps,
} from '../src/services/invoiceCollectionOwner';

const base = {
  invoice_id: 'inv-1',
  status: 'sent',
  finalized_at: '2026-09-01T00:00:00Z',
  invoice_type: 'standard',
  total_amount: 10_000,
  credit_applied: 0,
  payment_method: null as string | null,
};

function deps(overrides: Partial<CollectionOwnerDeps> = {}): Partial<CollectionOwnerDeps> {
  return {
    hasDelegation: vi.fn(async () => false),
    hasOutstandingDirect: vi.fn(async () => false),
    hasDirectMandate: vi.fn(async () => false),
    getPaymentService: vi.fn(async () => ({ hasEnabledProvider: vi.fn(async () => true) })),
    isEnterpriseBuild: () => true,
    ...overrides,
  };
}

const resolve = (invoice: typeof base, d: Partial<CollectionOwnerDeps>, extra: object = {}) =>
  resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', invoice, deps: d, ...extra });

describe('resolveInvoiceCollectionOwner', () => {
  it('direct Stripe: enabled provider, no delegation', async () => {
    const r = await resolve(base, deps());
    expect(r.owner).toBe('direct');
    expect(r.paymentService).toBeDefined();
  });

  it.each(['check', 'bank_transfer'])('offline snapshot %s -> offline without probing the provider', async (payment_method) => {
    const d = deps();
    const r = await resolve({ ...base, payment_method }, d);
    expect(r.owner).toBe('offline');
    expect(d.getPaymentService).not.toHaveBeenCalled();
  });

  it('credit card and unset method stay eligible for direct', async () => {
    expect((await resolve({ ...base, payment_method: 'credit_card' }, deps())).owner).toBe('direct');
  });

  it('unconnected install (no service, or provider disabled) -> none', async () => {
    expect((await resolve(base, deps({ getPaymentService: async () => null }))).owner).toBe('none');
    const disabled = deps({ getPaymentService: async () => ({ hasEnabledProvider: async () => false }) });
    expect((await resolve(base, disabled)).owner).toBe('none');
  });

  it.each([
    ['draft', { status: 'draft' }],
    ['not finalized', { finalized_at: null }],
    ['paid', { status: 'paid' }],
    ['cancelled', { status: 'cancelled' }],
    ['credit note', { invoice_type: 'credit_note' }],
    ['zero balance', { credit_applied: 10_000 }],
  ])('not eligible (%s) -> none', async (_n, patch) => {
    const d = deps();
    expect((await resolve({ ...base, ...patch }, d)).owner).toBe('none');
    expect(d.getPaymentService).not.toHaveBeenCalled();
  });

  it('provider initialisation failure -> none with providerError, never throws', async () => {
    const boom = new Error('init failed');
    const r = await resolve(base, deps({ getPaymentService: async () => { throw boom; } }));
    expect(r).toMatchObject({ owner: 'none', providerError: boom });
  });

  it('skipProviderProbe resolves direct without touching the provider', async () => {
    const d = deps();
    expect((await resolve(base, d, { skipProviderProbe: true })).owner).toBe('direct');
    expect(d.getPaymentService).not.toHaveBeenCalled();
  });

  describe('algapay branch (stubbed delegation row)', () => {
    it('a delegation row resolves algapay and never probes the direct provider', async () => {
      const d = deps({ hasDelegation: async () => true });
      const r = await resolve(base, d);
      expect(r.owner).toBe('algapay');
      expect(d.getPaymentService).not.toHaveBeenCalled();
    });

    it('delegation beats the offline snapshot', async () => {
      const r = await resolve({ ...base, payment_method: 'check' }, deps({ hasDelegation: async () => true }));
      expect(r.owner).toBe('algapay');
    });

    it('an outstanding direct attempt / active link session beats the delegation row', async () => {
      const r = await resolve(base, deps({ hasDelegation: async () => true, hasOutstandingDirect: async () => true }));
      expect(r).toMatchObject({ owner: 'direct', reason: 'pinned-direct' });
      // Link builders (MSP copy link, invoice email) need the provider service.
      expect(r.paymentService).toBeDefined();
    });

    it('pinned direct with the provider since disabled resolves none, never algapay', async () => {
      const r = await resolve(base, deps({
        hasDelegation: async () => true,
        hasOutstandingDirect: async () => true,
        getPaymentService: async () => ({ hasEnabledProvider: async () => false }),
      }));
      expect(r).toMatchObject({ owner: 'none', reason: 'no-provider' });
    });

    it('pinned direct with skipProviderProbe stays direct without probing', async () => {
      const getPaymentService = vi.fn();
      const r = await resolve(base, deps({ hasDelegation: async () => true, hasOutstandingDirect: async () => true, getPaymentService }), { skipProviderProbe: true });
      expect(r).toMatchObject({ owner: 'direct', reason: 'pinned-direct' });
      expect(getPaymentService).not.toHaveBeenCalled();
    });

    it('a failing delegation lookup degrades to today\'s behavior', async () => {
      const r = await resolve(base, deps({ hasDelegation: async () => { throw new Error('no table'); } }));
      expect(r.owner).toBe('direct');
    });
  });

  describe('autopay purpose', () => {
    it('ignores eligibility, offline method and provider probe', async () => {
      const d = deps();
      const r = await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay', deps: d });
      expect(r.owner).toBe('direct');
      expect(d.getPaymentService).not.toHaveBeenCalled();
    });
    it('strict direct autopay fails closed on unreadable ownership and recovers without a delegation', async () => {
      const failure = new Error('Delegation lookup failed');
      const hasDelegation = vi.fn<CollectionOwnerDeps['hasDelegation']>()
        .mockRejectedValueOnce(failure).mockResolvedValue(false);
      const d = deps({ hasDelegation, hasAlgaPayAutopayAuthorization: async () => false });
      const options = { purpose: 'autopay', directAutopay: {}, failClosedOnDirectLookupError: true };
      expect(await resolve(base, d, options)).toEqual({
        owner: 'none', reason: 'provider-error', providerError: failure,
      });
      const query = { where: () => query, first: async () => undefined };
      dbMocks.tenantDb.mockReturnValueOnce({ table: () => query })
        .mockReturnValueOnce({ table: () => query })
        .mockReturnValueOnce({ table: () => query });
      expect(await resolve(base, d, options)).toEqual({ owner: 'direct', reason: 'direct-assumed' });
      expect(d.hasOutstandingDirect).not.toHaveBeenCalled();
    });

    it('is none in CE and algapay when delegated', async () => {
      expect((await resolveInvoiceCollectionOwner({ tenantId: 't', invoiceId: 'i', purpose: 'autopay', deps: deps({ isEnterpriseBuild: () => false }) })).owner).toBe('none');
      const r = await resolveInvoiceCollectionOwner({ tenantId: 't', invoiceId: 'i', purpose: 'autopay', deps: deps({ hasDelegation: async () => true }) });
      expect(r.owner).toBe('algapay');
      expect(ownerPermitsDirectAutopay(r)).toBe(false);
    });
  });

  it('allows undelegated direct autopay and rejects a manual-only repayment even with a direct mandate', async () => {
    const undelegated = await resolve(base, deps(), { purpose: 'autopay' });
    expect(ownerPermitsDirectAutopay(undelegated)).toBe(true);
    const ce = await resolve(base, deps({ isEnterpriseBuild: () => false }), { purpose: 'autopay' });
    expect(ownerPermitsDirectAutopay(ce)).toBe(true);
    const manual = await resolve(base, deps({
      hasDelegation: async () => ({ manualOnly: true }),
      hasDirectMandate: async () => true,
    }), { purpose: 'autopay' });
    expect(manual).toEqual({ owner: 'none', reason: 'algapay-collection-conflict' });
    expect(ownerPermitsDirectAutopay(manual)).toBe(false);
  });
});

describe('existing direct mandate pins a delegated invoice to direct', () => {
  const delegated = (o: Partial<CollectionOwnerDeps> = {}) => deps({ hasDelegation: vi.fn(async () => true), ...o });

  it('autopay purpose: mandate, no outstanding attempt -> direct/pinned-direct without probing', async () => {
    const d = delegated({ hasDirectMandate: vi.fn(async () => true) });
    const r = await resolve(base, d, { purpose: 'autopay' });
    expect(r).toEqual({ owner: 'direct', reason: 'pinned-direct' });
    expect(d.getPaymentService).not.toHaveBeenCalled();
  });

  it('checkout purpose: mandate -> direct/pinned-direct with the payment service', async () => {
    const d = delegated({ hasDirectMandate: vi.fn(async () => true) });
    const r = await resolve(base, d);
    expect(r.owner).toBe('direct');
    expect(r.reason).toBe('pinned-direct');
    expect(r.paymentService).toBeDefined();
  });

  it('delegation, no mandate, no attempt -> algapay', async () => {
    const r = await resolve(base, delegated());
    expect(r).toEqual({ owner: 'algapay', reason: 'delegated' });
  });

  it('non-delegated invoices never run the mandate lookup', async () => {
    const d = deps();
    await resolve(base, d);
    expect(d.hasDirectMandate).not.toHaveBeenCalled();
  });

  it('a throwing injected mandate lookup degrades to algapay', async () => {
    const d = delegated({ hasDirectMandate: vi.fn(async () => { throw new Error('boom'); }) });
    expect((await resolve(base, d)).owner).toBe('algapay');
  });

  describe('default lookup (stubbed tenantDb)', () => {
    function stubDb(rows: Record<string, any>, failOn?: string) {
      dbMocks.tenantDb.mockImplementation(() => ({
        table: (name: string) => ({
          where: () => ({
            first: async () => {
              if (failOn === name) throw new Error(`relation "${name}" does not exist`);
              return rows[name];
            },
          }),
        }),
      }));
    }
    beforeEach(() => {
      dbMocks.tenantDb.mockReset();
      dbMocks.algapayTables.mockReset();
      dbMocks.algapayTables.mockImplementation(() => ({
        invoiceDelegations: () => ({ where: () => ({ first: async () => ({ delegation_id: 'd1' }) }) }),
        // No outside-refund review is open in these fixtures.
        reconciliationDiscrepancies: () => {
          const query = { where: () => query, whereNot: () => query, first: async () => undefined };
          return query;
        },
      }));
      dbMocks.startInvoiceAutopay.mockClear();
      process.env.EDITION = 'ee';
    });

    it('invoice profile with an enabled mandate -> direct', async () => {
      stubDb({ invoices: { billing_profile_id: 'bp1', client_id: 'c1' }, billing_profile_autopay: { billing_profile_id: 'bp1' } });
      const r = await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay' });
      expect(r).toEqual({ owner: 'direct', reason: 'pinned-direct' });
    });

    it('null invoice profile falls back to the client default profile', async () => {
      stubDb({ invoices: { billing_profile_id: null, client_id: 'c1' }, client_billing_profiles: { billing_profile_id: 'bp9' }, billing_profile_autopay: { billing_profile_id: 'bp9' } });
      const r = await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay' });
      expect(r.owner).toBe('direct');
    });

    it('no profile at all -> algapay', async () => {
      stubDb({ invoices: { billing_profile_id: null, client_id: 'c1' } });
      const r = await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay' });
      expect(r.owner).toBe('algapay');
    });

    it('missing billing_profile_autopay table (CE) -> algapay, never throws', async () => {
      stubDb({ invoices: { billing_profile_id: 'bp1', client_id: 'c1' } }, 'billing_profile_autopay');
      const r = await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay' });
      expect(r).toEqual({ owner: 'algapay', reason: 'delegated' });
    });

    it('startInvoiceAutopay still reaches the EE scheduler for delegation + mandate', async () => {
      stubDb({ invoices: { billing_profile_id: 'bp1', client_id: 'c1' }, billing_profile_autopay: { billing_profile_id: 'bp1' } });
      const { startInvoiceAutopay } = await import('../src/services/autopayBridge');
      await startInvoiceAutopay({}, 't1', 'inv-1');
      expect(dbMocks.startInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1');
    });

    it('startInvoiceAutopay skips the EE scheduler for delegation without a mandate', async () => {
      stubDb({ invoices: { billing_profile_id: 'bp1', client_id: 'c1' } });
      const { startInvoiceAutopay } = await import('../src/services/autopayBridge');
      await startInvoiceAutopay({}, 't1', 'inv-1');
      expect(dbMocks.startInvoiceAutopay).not.toHaveBeenCalled();
    });

    it('CE transaction safety: checks to_regclass before querying missing EE tables and never aborts trx', async () => {
      const queriedTables: string[] = [];
      dbMocks.tenantDb.mockImplementation(() => ({
        table: (name: string) => {
          queriedTables.push(name);
          return {
            where: () => ({
              whereIn: () => ({
                first: async () => {
                  throw Object.assign(new Error(`relation "${name}" does not exist`), { code: '42P01' });
                },
              }),
              first: async () => {
                throw Object.assign(new Error(`relation "${name}" does not exist`), { code: '42P01' });
              },
            }),
          };
        },
      }));

      const rawMock = vi.fn(async (_sql: string, bindings: string[]) => {
        const target = bindings[0];
        const exists =
          target !== 'public.invoice_autopay_attempts' &&
          target !== 'public.invoice_payment_links' &&
          target !== 'public.payment_webhook_events' &&
          target !== 'public.billing_profile_autopay';
        return { rows: [{ exists }] };
      });
      const ceTrx = Object.assign(() => undefined, { raw: rawMock });

      const r = await resolveInvoiceCollectionOwner({
        tenantId: 't1',
        invoiceId: 'inv-1',
        purpose: 'autopay',
        knex: ceTrx,
        failClosedOnDirectLookupError: true,
      });

      expect(r).toEqual({ owner: 'algapay', reason: 'delegated' });
      expect(rawMock).toHaveBeenCalledTimes(4);
      expect(queriedTables).toEqual([]);
    });

    it('failClosedOnDirectLookupError returns none/provider-error on unexpected EE DB failure', async () => {
      const boom = Object.assign(new Error('connection reset by peer'), { code: '08006' });
      dbMocks.tenantDb.mockImplementation(() => ({
        table: (name: string) => ({
          where: () => ({
            whereIn: () => ({
              first: async () => {
                if (name === 'invoice_autopay_attempts') throw boom;
                return undefined;
              },
            }),
            first: async () => undefined,
          }),
        }),
      }));
      const eeTrx = Object.assign(() => undefined, {
        raw: vi.fn(async () => ({ rows: [{ exists: true }] })),
      });

      const r = await resolveInvoiceCollectionOwner({
        tenantId: 't1',
        invoiceId: 'inv-1',
        purpose: 'autopay',
        knex: eeTrx,
        failClosedOnDirectLookupError: true,
      });

      expect(r).toEqual({ owner: 'none', reason: 'provider-error', providerError: boom });
    });
  });
});
