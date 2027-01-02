import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** No double collection: a non-direct owner never gets a direct auto-pay scheduler (F010/F012). */
const mocks = vi.hoisted(() => ({
  ownerByInvoice: {} as Record<string, string>,
  defaultOwner: 'direct' as string,
  enabled: false,
  collectionConflict: false,
  conflictLookupFailed: false,
  pendingCheckout: false,
  conflictAfterExpiration: false,
  verifiedBalanceDue: undefined as number | undefined,
  startInvoiceAutopay: vi.fn(async () => undefined),
  signalInvoiceAutopay: vi.fn(async () => true),
  chargeSavedPaymentMethod: vi.fn(async (_request: Record<string, unknown>) => ({ status: 'succeeded', paymentIntentId: 'pi_1' })),
  recordAutoPaySuccess: vi.fn(async () => ({ success: true })),
  expireActiveLinksForInvoice: vi.fn(async () => {
    if (mocks.conflictAfterExpiration) mocks.collectionConflict = true;
  }),
  getConnection: vi.fn(),
  tenantDb: vi.fn(),
  getSecretProviderInstance: vi.fn(),
  createPaymentIntent: vi.fn(),
  retrieveAttemptPaymentIntent: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
}));

vi.mock('stripe', () => ({
  default: class {
    accounts = { retrieve: async () => ({ id: 'acct_tenant' }) };
    paymentIntents = { create: mocks.createPaymentIntent };
  },
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: mocks.getSecretProviderInstance }));
vi.mock('@alga-psa/db', () => ({ getConnection: mocks.getConnection, tenantDb: mocks.tenantDb }));
vi.mock('../../../lib/payments/PaymentService', () => ({
  PaymentService: {
    create: vi.fn(async () => ({
      expireActiveLinksForInvoice: mocks.expireActiveLinksForInvoice,
      recordAutoPaySuccess: mocks.recordAutoPaySuccess,
    })),
  },
}));
vi.mock('../../../lib/payments/StripePaymentProvider', async (importOriginal) => ({
  ...await importOriginal(),
  createStripePaymentProvider: vi.fn(() => ({
    capabilities: () => ({ supportedCurrencies: ['USD', 'EUR'] }),
    chargeSavedPaymentMethod: async (request: Record<string, unknown>, verifyAmount?: () => Promise<number | null>) => {
      if (!verifyAmount) return mocks.chargeSavedPaymentMethod(request);
      const amount = await verifyAmount();
      return amount === null ? null : mocks.chargeSavedPaymentMethod({ ...request, amount });
    },
    prepareSavedPaymentMethodCharge: async (request: Record<string, unknown>) => () => mocks.chargeSavedPaymentMethod(request),
    retrieveAttemptPaymentIntent: mocks.retrieveAttemptPaymentIntent,
  })),
}));
vi.mock('../../../lib/temporal/invoiceAutopay', () => ({
  startInvoiceAutopay: mocks.startInvoiceAutopay,
  signalInvoiceAutopay: mocks.signalInvoiceAutopay,
  signalProfileAutopayChanged: vi.fn(),
}));
vi.mock('../../../lib/payments/stripeWebhookEvents', () => ({ reconcileStripeWebhookEvents: vi.fn() }));
vi.mock('@alga-psa/billing/services/directCollectionState', () => ({
  hasUnreconciledStripeRefund: vi.fn(async () => false),
  hasDirectCheckoutExposure: vi.fn(async () => mocks.pendingCheckout),
  hasGuardedActiveDirectCheckout: vi.fn(async () => false),
  hasPendingDirectCheckout: vi.fn(async () => mocks.pendingCheckout),
}));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({ resolveInvoiceBillingRecipient: vi.fn() }));
vi.mock('@alga-psa/billing/lib/payments/invoicePaymentUrls', () => ({ buildDurablePaymentUrl: vi.fn(), buildPortalInvoiceUrl: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('@alga-psa/billing/services/invoiceCollectionOwner')),
  resolveInvoiceCollectionOwner: vi.fn(async ({
    invoiceId, directAutopay, allowDirectCheckoutRecovery,
  }: { invoiceId: string; directAutopay?: { attemptId?: string }; allowDirectCheckoutRecovery?: boolean }) => {
    if (directAutopay && mocks.conflictLookupFailed) return { owner: 'none', reason: 'provider-error' };
    if (directAutopay && (mocks.collectionConflict || (mocks.pendingCheckout && !allowDirectCheckoutRecovery))) return { owner: 'none', reason: 'algapay-collection-conflict' };
    return {
      owner: mocks.ownerByInvoice[invoiceId] ?? mocks.defaultOwner,
      verifiedBalanceDue: directAutopay ? mocks.verifiedBalanceDue : undefined,
    };
  }),
}));

vi.mock('@alga-psa/billing/services/algapay/hostedLinkResolver', () => ({
  computeVerifiedAlgaPayBalance: vi.fn((invoice, paid) => Number(invoice.total_amount) - Number(invoice.credit_applied) - Number(paid)),
  isAlgaPayFlagEnabled: vi.fn(async () => mocks.enabled),
  hasAlgaPayPendingPayment: vi.fn(async () => false),
}));

import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { AutopayService } from '../../../lib/payments/AutopayService';
import { createStripePaymentProvider, StripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';

function createChainBuilder(rowsByTable: Record<string, any>, updates: Array<{ table: string; patch: any }>, inserts: Array<{ table: string; row: any }>) {
  return (tableName: string) => {
    const state = { where: {} as Record<string, any> };
    const builder: any = {
      where(arg: any) {
        if (arg && typeof arg === 'object') Object.assign(state.where, arg);
        return builder;
      },
      forUpdate() { return builder; },
      whereIn() { return builder; },
      whereNotNull() { return builder; },
      whereNotExists() { return builder; },
      whereExists() { return builder; },
      join() { return builder; },
      whereRaw() { return builder; },
      sum() { return builder; },
      select: async () => rowsByTable[tableName] ?? [],
      first: async () => {
        const entry = rowsByTable[tableName];
        if (typeof entry === 'function') return entry(state.where);
        return Array.isArray(entry) ? entry[0] : entry;
      },
      insert: async (row: any) => {
        inserts.push({ table: tableName, row });
        return [row];
      },
      update: async (patch: any) => {
        updates.push({ table: tableName, patch });
        return 1;
      },
    };
    return builder;
  };
}

describe('AutopayService collection-owner guard', () => {
  beforeEach(() => {
    mocks.defaultOwner = 'direct';
    mocks.enabled = false;
    mocks.collectionConflict = false;
    mocks.conflictLookupFailed = false;
    mocks.pendingCheckout = false;
    mocks.conflictAfterExpiration = false;
    mocks.verifiedBalanceDue = undefined;
    mocks.ownerByInvoice = {};
    mocks.startInvoiceAutopay.mockClear();
    mocks.signalInvoiceAutopay.mockClear();
    mocks.chargeSavedPaymentMethod.mockClear();
    mocks.recordAutoPaySuccess.mockClear();
    mocks.expireActiveLinksForInvoice.mockClear();
    mocks.getSecretProviderInstance.mockReset();
    mocks.createPaymentIntent.mockReset();
    mocks.getConnection.mockReset();
    mocks.tenantDb.mockReset();
    mocks.retrieveAttemptPaymentIntent.mockReset().mockResolvedValue(null);
  });

  it('direct owner: kickoff and charge-now start/signal the Temporal workflow as before', async () => {
    await AutopayService.startInvoiceAutopay('t1', 'inv-1');
    expect(mocks.startInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1');
    expect(await AutopayService.chargeInvoiceNow('t1', 'inv-1')).toBe(true);
    expect(mocks.signalInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1', 'chargeNow');
  });

  it.each(['algapay', 'offline', 'none'])('%s owner: no workflow is started and charge-now is refused', async (owner) => {
    mocks.defaultOwner = owner;
    await AutopayService.startInvoiceAutopay('t1', 'inv-1');
    expect(await AutopayService.chargeInvoiceNow('t1', 'inv-1')).toBe(false);
    expect(mocks.startInvoiceAutopay).not.toHaveBeenCalled();
    expect(mocks.signalInvoiceAutopay).not.toHaveBeenCalled();
  });

  it('prepareInvoiceAutopay skips AlgaPay-owned invoices without creating an attempt', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue({ ...knex, transaction: (work: (trx: unknown) => unknown) => work(knex) });
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder({}, updates, inserts),
    }));
    mocks.ownerByInvoice['inv-algapay'] = 'algapay';

    const service = await AutopayService.create('t1');
    const result = await service.prepareInvoiceAutopay('inv-algapay');
    expect(result).toEqual({ status: 'skip', reason: 'not_direct_owner' });
    expect(inserts).toEqual([]);
  });

  it.each(['flag-off', 'aligned', 'blocked', 'lookup-failed', 'checkout-awaiting-settlement'])('prepares a direct mandate with collection state %s', async (scenario) => {
    mocks.enabled = scenario !== 'flag-off';
    mocks.collectionConflict = scenario === 'blocked' || scenario === 'flag-off';
    mocks.conflictLookupFailed = scenario === 'lookup-failed';
    mocks.pendingCheckout = scenario === 'checkout-awaiting-settlement';
    mocks.verifiedBalanceDue = 10_000;
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue({ ...knex, transaction: (work: (trx: unknown) => unknown) => work(knex) });
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder(
        {
          invoices: { invoice_id: 'inv-direct', status: 'sent', invoice_type: 'standard', billing_profile_id: 'bp-1', client_id: 'c-1', total_amount: 12500, credit_applied: 0, currency_code: 'USD' },
          invoice_autopay_attempts: undefined,
          payment_provider_configs: { settings: { autopayEnabled: true } },
          billing_profile_autopay: { billing_profile_id: 'bp-1', is_enabled: true, payment_method_id: 'pm-1' },
          invoice_payments: { total: 0 },
          payment_methods: { payment_method_id: 'pm-1', external_payment_method_id: 'pm_ext_1', external_customer_id: 'cus_ext_1' },
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-direct'] = 'direct';

    const service = await AutopayService.create('t1');
    const result = await service.prepareInvoiceAutopay('inv-direct');
    if (['blocked', 'lookup-failed', 'checkout-awaiting-settlement'].includes(scenario)) {
      expect(result).toEqual({ status: 'skip', reason: 'not_direct_owner' });
      expect(inserts).toHaveLength(0);
      return;
    }
    expect('attemptId' in result).toBe(true);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      table: 'invoice_autopay_attempts',
      row: { amount: scenario === 'aligned' ? 10_000 : 12_500 },
    });
  });

  it('executeAttempt cancels and never charges Stripe when owner is algapay', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue({ ...knex, transaction: (work: (trx: unknown) => unknown) => work(knex) });
    let callCount = 0;
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder(
        {
          invoice_autopay_attempts: () => {
            callCount += 1;
            return {
              attempt_id: 'att-1',
              invoice_id: 'inv-algapay',
              billing_profile_id: 'bp-1',
              status: callCount === 1 ? 'scheduled' : 'processing',
              updated_at: new Date().toISOString(),
            };
          },
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-algapay'] = 'algapay';

    const service = await AutopayService.create('t1');
    const result = await service.executeAttempt('att-1');
    expect(result).toEqual({ status: 'cancelled', reason: 'not_direct_owner' });
    expect(mocks.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(updates.some((u) => u.table === 'invoice_autopay_attempts' && u.patch.status === 'cancelled')).toBe(true);
  });

  it('records a successful charge on a restarted attempt whose owner is no longer direct', async () => {
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue(knex);
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder({ invoice_autopay_attempts: { attempt_id: 'att-1', invoice_id: 'inv-algapay', status: 'processing',
        currency: 'USD', updated_at: new Date().toISOString() } }, updates, []),
    }));
    mocks.ownerByInvoice['inv-algapay'] = 'algapay';
    mocks.retrieveAttemptPaymentIntent.mockResolvedValue({ id: 'pi_1', status: 'succeeded', amount_received: 10_000 });

    const service = await AutopayService.create('t1');
    await expect(service.executeAttempt('att-1')).resolves.toEqual({ status: 'succeeded' });
    expect(mocks.recordAutoPaySuccess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 10_000, paymentIntentId: 'pi_1' }));
    expect(updates.map(({ patch }) => patch.status)).toEqual(['succeeded']);
    expect(mocks.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    const { getSystemEmailService } = await import('@alga-psa/email');
    expect(getSystemEmailService).not.toHaveBeenCalled();
  });

  it.each(['flag-off', 'nondelegated', 'aligned', 'reserved-before-execute', 'reserved-during-execute', 'lookup-failed',
    'lookup-lost-after-claim-flag-off', 'lookup-lost-on-recovery-flag-off',
    'checkout-awaiting-settlement', 'checkout-hold-flag-off', 'checkout-recovered',
    'pre-charge-retry', 'pre-charge-retry-with-reservation', 'pre-charge-retry-with-ambiguous-response',
    'stripe-initialization-retry', 'stripe-request-construction-retry', 'stripe-conflict-during-initialization',
    'stripe-initialization-retry-with-lost-response', 'stripe-request-construction-retry-with-lost-response'])(
    'executes a direct-owned attempt with collection state %s', async (scenario) => {
    mocks.enabled = !scenario.endsWith('flag-off');
    mocks.verifiedBalanceDue = scenario === 'nondelegated' ? undefined : 10_000;
    mocks.collectionConflict = scenario === 'reserved-before-execute';
    mocks.conflictLookupFailed = scenario === 'lookup-failed';
    mocks.conflictAfterExpiration = scenario === 'reserved-during-execute';
    mocks.pendingCheckout = scenario.startsWith('checkout-');
    if (scenario === 'checkout-recovered') {
      mocks.expireActiveLinksForInvoice.mockImplementationOnce(async () => { mocks.pendingCheckout = false; });
    }
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue({ ...knex, transaction: (work: (trx: unknown) => unknown) => work(knex) });
    let currency = scenario.startsWith('stripe-request-construction-retry') ? null : 'USD';
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder(
        {
          invoice_autopay_attempts: () => {
            return {
              attempt_id: 'att-direct',
              invoice_id: 'inv-direct',
              billing_profile_id: 'bp-1',
              payment_method_id: 'pm-1',
              idempotency_key: 'idem-1',
              currency,
              status: updates.reduce((status, { patch }) => patch.status ?? status,
                scenario === 'lookup-lost-on-recovery-flag-off' ? 'processing' : 'scheduled'),
              updated_at: new Date().toISOString(),
            };
          },
          invoices: { invoice_id: 'inv-direct', status: 'sent', finalized_at: new Date(), client_id: 'c-1', invoice_number: 'INV-1', total_amount: 12500, credit_applied: 0, currency_code: 'USD' },
          // The real provider in the stripe-* scenarios reads the tenant's own bound connection.
          payment_provider_configs: { settings: { autopayEnabled: true }, config_id: 'cfg-1', is_enabled: true,
            credentials_vault_path: 'tenant/t1/stripe_payment_secret_key',
            configuration: { publishable_key: 'pk_test', stripe_account_id: 'acct_tenant',
              stripe_credential_fingerprint: createHash('sha256').update('sk_test_tenant').digest('hex') } },
          billing_profile_autopay: { billing_profile_id: 'bp-1', is_enabled: true, payment_method_id: 'pm-1' },
          payment_methods: { payment_method_id: 'pm-1', external_payment_method_id: 'pm_ext_1', external_customer_id: 'cus_ext_1' },
          invoice_payments: { total: 0 },
          invoice_payment_links: () => mocks.pendingCheckout ? { link_id: 'checkout-link' } : undefined,
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-direct'] = 'direct';

    const service = await AutopayService.create('t1');
    if (scenario.startsWith('stripe-')) {
      vi.mocked(createStripePaymentProvider)
        .mockImplementationOnce((tenantId) => new StripePaymentProvider(tenantId));
      vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
      const tenantSecrets = { getTenantSecret: async () => 'sk_test_tenant' };
      mocks.getSecretProviderInstance.mockResolvedValue(tenantSecrets);
      if (scenario === 'stripe-conflict-during-initialization') {
        mocks.getSecretProviderInstance.mockImplementationOnce(async () => {
          mocks.collectionConflict = true;
          return tenantSecrets;
        });
        mocks.createPaymentIntent.mockResolvedValueOnce({ id: 'pi_unexpected', status: 'succeeded' });
        await expect(service.executeAttempt('att-direct')).resolves.toEqual({
          status: 'cancelled', reason: 'not_direct_owner',
        });
        expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
        expect(updates.at(-1)?.patch).toMatchObject({ status: 'cancelled' });
        return;
      }
      const failsInitialization = scenario.startsWith('stripe-initialization-retry');
      vi.mocked(createStripePaymentProvider).mockImplementationOnce((tenantId) => new StripePaymentProvider(tenantId));
      if (failsInitialization) {
        mocks.getSecretProviderInstance.mockRejectedValueOnce(new Error('Stripe configuration temporarily unavailable'));
      }

      await expect(service.executeAttempt('att-direct')).rejects.toThrow(
        failsInitialization ? 'Stripe configuration temporarily unavailable' : 'toLowerCase',
      );
      expect(mocks.createPaymentIntent).not.toHaveBeenCalled();
      expect(updates.at(-1)?.patch).toMatchObject({ status: 'scheduled' });

      mocks.verifiedBalanceDue = 7_500;
      currency = 'USD';
      if (scenario.endsWith('with-lost-response')) {
        mocks.createPaymentIntent.mockRejectedValueOnce(new Error('Stripe response lost'));
        await expect(service.executeAttempt('att-direct')).resolves.toMatchObject({ status: 'processing' });
        await expect(service.executeAttempt('att-direct')).resolves.toMatchObject({ status: 'processing' });
        expect(mocks.createPaymentIntent).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ amount: 7_500 }), { idempotencyKey: 'idem-1' },
        );
        expect(updates.filter(({ patch }) => patch.status).at(-1)?.patch).toMatchObject({ status: 'processing' });
        expect(mocks.recordAutoPaySuccess).not.toHaveBeenCalled();
        return;
      }
      mocks.createPaymentIntent.mockResolvedValueOnce({ id: 'pi_retry', status: 'succeeded' });
      await expect(service.executeAttempt('att-direct')).resolves.toEqual({ status: 'succeeded' });
      await expect(service.executeAttempt('att-direct')).resolves.toEqual({ status: 'succeeded' });
      expect(mocks.createPaymentIntent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ amount: 7_500 }), { idempotencyKey: 'idem-1' },
      );
      expect(mocks.recordAutoPaySuccess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 7_500 }));
      return;
    }
    if (scenario.startsWith('pre-charge-retry')) {
      mocks.expireActiveLinksForInvoice.mockRejectedValueOnce(new Error('Checkout cleanup unavailable'));
      await expect(service.executeAttempt('att-direct')).rejects.toThrow('Checkout cleanup unavailable');
      expect(mocks.chargeSavedPaymentMethod).not.toHaveBeenCalled();
      expect(updates.at(-1)?.patch).toMatchObject({ status: 'scheduled' });

      mocks.verifiedBalanceDue = 7_500;
      mocks.collectionConflict = scenario === 'pre-charge-retry-with-reservation';
      if (scenario === 'pre-charge-retry-with-ambiguous-response') {
        mocks.chargeSavedPaymentMethod.mockRejectedValueOnce(new Error('Stripe response lost'));
        await expect(service.executeAttempt('att-direct')).resolves.toMatchObject({ status: 'processing' });
        await expect(service.executeAttempt('att-direct')).resolves.toMatchObject({ status: 'processing' });
        await expect(service.reconcileAttempt('att-direct', true)).resolves.toMatchObject({ status: 'unresolved' });
        expect(updates.filter(({ patch }) => patch.status).at(-1)?.patch).toMatchObject({ status: 'processing' });
        expect(mocks.chargeSavedPaymentMethod).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 7_500 }));
        expect(mocks.recordAutoPaySuccess).not.toHaveBeenCalled();
        return;
      }
      if (mocks.collectionConflict) {
        await expect(service.executeAttempt('att-direct')).resolves.toMatchObject({ status: 'cancelled', reason: 'not_direct_owner' });
        expect(mocks.chargeSavedPaymentMethod).not.toHaveBeenCalled();
        return;
      }
      await expect(service.executeAttempt('att-direct')).resolves.toEqual({ status: 'succeeded' });
      expect(mocks.chargeSavedPaymentMethod).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 7_500 }));
      expect(mocks.recordAutoPaySuccess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 7_500 }));
      return;
    }
    if (scenario.startsWith('lookup-lost-')) {
      vi.mocked(resolveInvoiceCollectionOwner)
        .mockResolvedValueOnce({ owner: 'direct', reason: 'direct-assumed' })
        .mockResolvedValueOnce({ owner: 'none', reason: 'provider-error' });
    }
    const result = await service.executeAttempt('att-direct');
    if (scenario === 'lookup-lost-on-recovery-flag-off') {
      expect(result).toMatchObject({ status: 'processing' });
      expect(mocks.chargeSavedPaymentMethod).not.toHaveBeenCalled();
      expect(updates).toHaveLength(0);
      return;
    }
    if (mocks.enabled) {
      expect(resolveInvoiceCollectionOwner).toHaveBeenCalledWith(expect.objectContaining({
        failClosedOnDirectLookupError: true, verifyDelegatedCheckout: true, directAutopay: { attemptId: 'att-direct' },
      }));
    }
    if (scenario.startsWith('reserved') || scenario === 'lookup-failed' || scenario === 'lookup-lost-after-claim-flag-off' ||
        scenario === 'checkout-awaiting-settlement' || scenario === 'checkout-hold-flag-off') {
      expect(result).toEqual({ status: 'cancelled', reason: 'not_direct_owner' });
      expect(mocks.chargeSavedPaymentMethod).not.toHaveBeenCalled();
      expect(updates.some(({ patch }) => patch.status === 'cancelled')).toBe(true);
      return;
    }
    expect(result).toEqual({ status: 'succeeded' });
    expect(mocks.chargeSavedPaymentMethod).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      amount: scenario === 'aligned' || scenario === 'checkout-recovered' ? 10_000 : 12_500,
    }));
    if (scenario === 'aligned') {
      expect(updates).toContainEqual({ table: 'invoice_autopay_attempts', patch: { amount: 10_000 } });
    }
  });

  it('listAutopayReconcileWork filters out AlgaPay-owned invoices and preserves direct invoices', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue({ ...knex, transaction: (work: (trx: unknown) => unknown) => work(knex) });
    mocks.tenantDb.mockImplementation(() => ({
      tenantJoin: (builder: unknown) => builder,
      table: createChainBuilder(
        {
          invoice_autopay_attempts: [{ invoice_id: 'inv-direct-open' }],
          invoices: [{ invoice_id: 'inv-algapay-missed' }, { invoice_id: 'inv-direct-missed' }],
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-direct-open'] = 'direct';
    mocks.ownerByInvoice['inv-direct-missed'] = 'direct';
    mocks.ownerByInvoice['inv-algapay-missed'] = 'algapay';

    const service = await AutopayService.create('t1');
    const work = await service.listAutopayReconcileWork();
    expect(work).toEqual([
      { invoiceId: 'inv-direct-missed', hasOpenAttempt: false },
      { invoiceId: 'inv-direct-open', hasOpenAttempt: true },
    ]);
  });
});
