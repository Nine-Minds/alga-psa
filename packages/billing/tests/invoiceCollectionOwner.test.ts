import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
const dbMocks = vi.hoisted(() => ({
  tenantDb: vi.fn(),
  // No outside-refund review is open unless a test says otherwise.
  algapayTables: vi.fn((): unknown => {
    const query = { where: () => query, whereNot: () => query, first: async () => undefined };
    return { reconciliationDiscrepancies: () => query };
  }),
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
    getDelegationCollectionState: vi.fn(async () => undefined),
    hasOutstandingDirect: vi.fn(async () => false),
    hasDirectMandate: vi.fn(async () => false),
    hasAlgaPayAutopayAuthorization: vi.fn(async () => false),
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
      const d = deps({ getDelegationCollectionState: async () => 'legacy' });
      const r = await resolve(base, d);
      expect(r.owner).toBe('algapay');
      expect(d.getPaymentService).not.toHaveBeenCalled();
    });

    it('delegation beats the offline snapshot', async () => {
      const r = await resolve({ ...base, payment_method: 'check' }, deps({ getDelegationCollectionState: async () => 'legacy' }));
      expect(r.owner).toBe('algapay');
    });

    it('an outstanding direct attempt / active link session beats the delegation row', async () => {
      const r = await resolve(base, deps({ getDelegationCollectionState: async () => 'legacy', hasOutstandingDirect: async () => true }));
      expect(r).toMatchObject({ owner: 'direct', reason: 'pinned-direct' });
      // Link builders (MSP copy link, invoice email) need the provider service.
      expect(r.paymentService).toBeDefined();
    });

    it('pinned direct with the provider since disabled resolves none, never algapay', async () => {
      const r = await resolve(base, deps({
        getDelegationCollectionState: async () => 'legacy',
        hasOutstandingDirect: async () => true,
        getPaymentService: async () => ({ hasEnabledProvider: async () => false }),
      }));
      expect(r).toMatchObject({ owner: 'none', reason: 'no-provider' });
    });

    it('pinned direct with skipProviderProbe stays direct without probing', async () => {
      const getPaymentService = vi.fn();
      const r = await resolve(base, deps({ getDelegationCollectionState: async () => 'legacy', hasOutstandingDirect: async () => true, getPaymentService }), { skipProviderProbe: true });
      expect(r).toMatchObject({ owner: 'direct', reason: 'pinned-direct' });
      expect(getPaymentService).not.toHaveBeenCalled();
    });

    it.each(['checkout', 'autopay'])('fails closed on a delegation lookup error for %s', async (purpose) => {
      const error = new Error('delegation lookup failed');
      const d = deps({ getDelegationCollectionState: async () => { throw error; } });
      const r = await resolve(base, d, { purpose });
      expect(r).toEqual({ owner: 'none', reason: 'provider-error', providerError: error });
      expect(d.getPaymentService).not.toHaveBeenCalled();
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
      const getDelegationCollectionState = vi.fn<CollectionOwnerDeps['getDelegationCollectionState']>()
        .mockRejectedValueOnce(failure).mockResolvedValue(undefined);
      const d = deps({ getDelegationCollectionState, hasAlgaPayAutopayAuthorization: async () => false });
      const options = { purpose: 'autopay', directAutopay: {}, failClosedOnDirectLookupError: true };
      expect(await resolve(base, d, options)).toEqual({
        owner: 'none', reason: 'provider-error', providerError: failure,
      });
      const query = {
        where: () => query, whereIn: () => query, whereNot: () => query, whereRaw: () => query,
        select: () => query, first: async () => undefined,
      };
      dbMocks.tenantDb.mockImplementation(() => ({ table: () => query }));
      expect(await resolve(base, d, options)).toEqual({ owner: 'direct', reason: 'direct-assumed' });
      expect(d.hasOutstandingDirect).not.toHaveBeenCalled();
    });

    it('is none without an edition, still permitted as direct-assumed, and algapay when delegated', async () => {
      const ce = await resolveInvoiceCollectionOwner({ tenantId: 't', invoiceId: 'i', purpose: 'autopay', deps: deps({ isEnterpriseBuild: () => false }) });
      expect(ce).toEqual({ owner: 'none', reason: 'direct-assumed' });
      expect(ownerPermitsDirectAutopay(ce)).toBe(true);
      const r = await resolveInvoiceCollectionOwner({ tenantId: 't', invoiceId: 'i', purpose: 'autopay', deps: deps({ getDelegationCollectionState: async () => 'legacy' }) });
      expect(r.owner).toBe('algapay');
      expect(ownerPermitsDirectAutopay(r)).toBe(false);
    });
  });

  it('ownerPermitsDirectAutopay accepts direct or direct-assumed and blocks every other none', () => {
    expect(ownerPermitsDirectAutopay({ owner: 'direct', reason: 'pinned-direct' })).toBe(true);
    expect(ownerPermitsDirectAutopay({ owner: 'none', reason: 'direct-assumed' })).toBe(true);
    for (const reason of ['provider-error', 'credit-held', 'collection-pending', 'algapay-collection-conflict', 'not-eligible', 'no-provider'] as const) {
      expect(ownerPermitsDirectAutopay({ owner: 'none', reason })).toBe(false);
    }
    expect(ownerPermitsDirectAutopay({ owner: 'offline', reason: 'offline-method' })).toBe(false);
    expect(ownerPermitsDirectAutopay({ owner: 'algapay', reason: 'delegated' })).toBe(false);
  });

  it('allows undelegated direct autopay and rejects a manual-only repayment even with a direct mandate', async () => {
    const undelegated = await resolve(base, deps(), { purpose: 'autopay' });
    expect(ownerPermitsDirectAutopay(undelegated)).toBe(true);
    const ce = await resolve(base, deps({ isEnterpriseBuild: () => false }), { purpose: 'autopay' });
    expect(ownerPermitsDirectAutopay(ce)).toBe(true);
    const manual = await resolve(base, deps({
      getDelegationCollectionState: async () => ({ manualOnly: true }),
      hasDirectMandate: async () => true,
    }), { purpose: 'autopay' });
    expect(manual).toEqual({ owner: 'none', reason: 'algapay-collection-conflict' });
    expect(ownerPermitsDirectAutopay(manual)).toBe(false);
  });
});

describe('outside-refund hold on a delegated invoice', () => {
  const pinned = () => deps({
    getDelegationCollectionState: async () => 'legacy',
    hasDirectMandate: async () => true,
  });

  it.each(['checkout', 'autopay'] as const)('keeps AlgaPay as owner over a direct pin (%s)', async (purpose) => {
    const query = { where: () => query, whereNot: () => query, first: async () => ({ discrepancy_id: 'x' }) };
    dbMocks.algapayTables.mockImplementationOnce(() => ({ reconciliationDiscrepancies: () => query }));
    const r = await resolve(base, pinned(), { purpose });
    expect(r).toEqual({ owner: 'algapay', reason: 'delegated' });
    expect(ownerPermitsDirectAutopay(r)).toBe(false);
  });

  it.each(['checkout', 'autopay'] as const)('refuses collection when the hold cannot be read (%s)', async (purpose) => {
    const failure = new Error('refund-hold lookup failed');
    dbMocks.algapayTables.mockImplementationOnce(() => { throw failure; });
    const r = await resolve(base, pinned(), { purpose });
    expect(r).toEqual({ owner: 'none', reason: 'provider-error', providerError: failure });
    expect(ownerPermitsDirectAutopay(r)).toBe(false);
  });
});

describe('existing direct mandate pins a delegated invoice to direct', () => {
  const delegated = (o: Partial<CollectionOwnerDeps> = {}) => deps({ getDelegationCollectionState: async () => 'legacy', ...o });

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

  it('a throwing injected mandate lookup leaves ownership indeterminate', async () => {
    const d = delegated({ hasDirectMandate: vi.fn(async () => { throw new Error('boom'); }) });
    expect(await resolve(base, d)).toMatchObject({ owner: 'none', reason: 'provider-error' });
  });

  describe('default lookup (stubbed tenantDb)', () => {
    function stubDb(rows: Record<string, any>, failOn?: string) {
      dbMocks.tenantDb.mockImplementation(() => ({
        table: (name: string) => collectionTable(name, () => {
          const query = {
            where: () => query,
            whereIn: () => query,
            whereRaw: () => query,
            select: () => query,
            first: async () => {
              if (name === 'invoice_payment_links as link' && failOn === 'invoice_payments') {
                throw Object.assign(new Error('relation "invoice_payments" does not exist'), { code: '42P01' });
              }
              if (failOn === name) throw new Error(`relation "${name}" does not exist`);
              return rows[name];
            },
          };
          return query;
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

    function collectionTable(
      name: string, fallback: (name: string) => object, delegation: object = { state: 'published' },
    ) {
      if (name === 'algapay_invoice_delegations as d') {
        return { where: () => ({ first: async () => delegation }) };
      }
      if (name === 'algapay_command_outbox as c') {
        const query = {
          whereRaw: () => query, where: () => query, select: () => query, limit: () => query, as: () => query,
        };
        return query;
      }
      return fallback(name);
    }

    // Every competing direct claim is present: an enrolled mandate and a
    // processing attempt. A repayment hold must still outrank all of them.
    function stubRepayment(delegation: object) {
      const rows: Record<string, object> = {
        invoices: { billing_profile_id: 'bp1', client_id: 'c1' },
        billing_profile_autopay: { billing_profile_id: 'bp1' },
        invoice_autopay_attempts: { attempt_id: 'a1' },
      };
      dbMocks.tenantDb.mockImplementation(() => ({
        table: (name: string) => collectionTable(name, () => {
          const query = { where: () => query, whereIn: () => query, first: async () => rows[name] };
          return query;
        }, delegation),
      }));
    }

    const held = { repayment_hold_adjustment_id: 'adj-1' };
    const releasedManually = { repayment_manual_request_revision: 3 };
    const releasedToDirect = { initial_credit_resolved: true, initial_credit_released_to_direct: true };

    it.each([
      ['a direct mandate', { state: 'open', coordination_state: held }, false],
      ['credit released to direct', { state: 'withdrawn', coordination_state: { ...releasedToDirect, ...held } }, true],
      ['resolved credit', { state: 'open', coordination_state: { initial_credit_resolved: true, ...releasedManually } }, true],
      ['a pending collection after credit', {
        state: 'collection_pending', coordination_state: { initial_credit_resolved: true, ...held },
      }, true],
    ])('a repayment hold over %s is manual-only', async (_case, delegation, history) => {
      stubRepayment(delegation);
      const credit = history ? { initialCreditResolved: true } : {};
      const autopay = await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay' });
      expect(autopay).toStrictEqual({ owner: 'none', reason: 'algapay-collection-conflict', ...credit });
      expect(ownerPermitsDirectAutopay(autopay)).toBe(false);
      expect(await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', invoice: base }))
        .toStrictEqual({ owner: 'algapay', reason: 'delegated', ...credit });
    });

    it('an unresolved credit hold still outranks the repayment hold', async () => {
      stubRepayment({ state: 'pending', coordination_state: held, initial_credit_hold: 'cmd-1' });
      expect(await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay' }))
        .toStrictEqual({ owner: 'algapay', reason: 'credit-held' });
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

    it('fails closed when the Checkout query cannot read posted payments', async () => {
      stubDb({}, 'invoice_payments');
      expect(await resolveInvoiceCollectionOwner({ tenantId: 't1', invoiceId: 'inv-1', purpose: 'autopay' }))
        .toMatchObject({ owner: 'none', reason: 'provider-error' });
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
        table: (name: string) => collectionTable(name, () => {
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
        }),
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

    it.each([false, true])('returns none/provider-error on unexpected EE DB failure (strict %s)', async (strict) => {
      const boom = Object.assign(new Error('connection reset by peer'), { code: '08006' });
      dbMocks.tenantDb.mockImplementation(() => ({
        table: (name: string) => collectionTable(name, () => ({
          where: () => ({
            whereIn: () => ({
              first: async () => {
                if (name === 'invoice_autopay_attempts') throw boom;
                return undefined;
              },
            }),
            first: async () => undefined,
          }),
        })),
      }));
      const eeTrx = Object.assign(() => undefined, {
        raw: vi.fn(async () => ({ rows: [{ exists: true }] })),
      });

      const r = await resolveInvoiceCollectionOwner({
        tenantId: 't1',
        invoiceId: 'inv-1',
        purpose: 'autopay',
        knex: eeTrx,
        failClosedOnDirectLookupError: strict,
      });

      expect(r).toEqual({ owner: 'none', reason: 'provider-error', providerError: boom });
    });
  });
});
