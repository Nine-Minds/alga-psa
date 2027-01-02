import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock(import('@alga-psa/billing/services/directCollectionState'), async (importOriginal) => ({
  ...await importOriginal(),
  hasGuardedActiveDirectCheckout: async () => false,
}));

const stripeCharge = vi.fn();
const isAlgaPayFlagEnabled = vi.fn();
const retrieveAttemptPaymentIntent = vi.fn();
const recordAutoPaySuccess = vi.fn();
const expireActiveLinksForInvoice = vi.fn();
const getOrCreatePaymentLink = vi.fn();
const getPaymentSettings = vi.fn();
const sendEmail = vi.fn();
const resolveRecipient = vi.fn();
const buildDurablePaymentUrl = vi.fn();
const buildPortalInvoiceUrl = vi.fn();
const currentPaymentMethod = { payment_method_id: 'pm-new', external_payment_method_id: 'stripe-pm-new', external_customer_id: 'cus-1' };

vi.mock('@alga-psa/billing/services/algapay/hostedLinkResolver', async (importOriginal) => ({
  ...await importOriginal(),
  isAlgaPayFlagEnabled: (...args: unknown[]) => isAlgaPayFlagEnabled(...args),
}));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(),
  registerAfterCommit: vi.fn(),
  tenantDb: vi.fn((knex: any) => ({ table: (name: string) => knex.table(name) })),
  algapayTables: (knex: any) => ({
    invoiceDelegations: () => knex.table('algapay_invoice_delegations'),
    billingProfileAuthorizations: () => knex.table('algapay_billing_profile_authorizations'),
  }),
}));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('@alga-psa/billing/services/invoiceCollectionOwner')),
  resolveInvoiceCollectionOwner: vi.fn(async () => ({ owner: 'direct', reason: 'direct-assumed' })),
}));
vi.mock('../../../lib/payments/PaymentService', () => ({ PaymentService: { create: vi.fn(async () => ({ recordAutoPaySuccess, expireActiveLinksForInvoice, getOrCreatePaymentLink, getPaymentSettings })) } }));
vi.mock('../../../lib/payments/StripePaymentProvider', () => ({
  createStripePaymentProvider: vi.fn(() => ({
    // Ordinary debits charge directly; recovered ones prepare before claiming.
    chargeSavedPaymentMethod: (input: unknown) => stripeCharge(input),
    prepareSavedPaymentMethodCharge: async (input: unknown) => () => stripeCharge(input),
    retrieveAttemptPaymentIntent,
  })),
}));
vi.mock('../../../lib/temporal/invoiceAutopay', () => ({ startInvoiceAutopay: vi.fn(), signalInvoiceAutopay: vi.fn(), signalProfileAutopayChanged: vi.fn() }));
vi.mock('../../../lib/payments/stripeWebhookEvents', () => ({ reconcileStripeWebhookEvents: vi.fn() }));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: vi.fn(async () => ({ sendEmail })) }));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({ resolveInvoiceBillingRecipient: (...a: unknown[]) => resolveRecipient(...a) }));
vi.mock('@alga-psa/billing/lib/payments/invoicePaymentUrls', () => ({ buildDurablePaymentUrl: (...a: unknown[]) => buildDurablePaymentUrl(...a), buildPortalInvoiceUrl: (...a: unknown[]) => buildPortalInvoiceUrl(...a) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(), publishEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));

import { getConnection, registerAfterCommit } from '@alga-psa/db';
import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { signalProfileAutopayChanged } from '../../../lib/temporal/invoiceAutopay';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { PaymentWebhookEvent } from '@alga-psa/types';
import { AutopayService } from '../../../lib/payments/AutopayService';
import { createStripePaymentProvider } from '../../../lib/payments/StripePaymentProvider';

function makeKnex(updatedAt = new Date(), invoiceStatus = 'sent', attemptStatus = 'processing') {
  const attempt = {
    attempt_id: 'attempt-1', invoice_id: 'invoice-1', billing_profile_id: 'profile-1',
    payment_method_id: 'pm-old', attempt_number: 1, status: attemptStatus, amount: 5000, currency: 'USD', payment_intent_id: null, submission_pending: null,
    submission_reservation: null,
    provider_type: 'stripe', idempotency_key: 'autopay:tenant-1:invoice-1:attempt-1', created_at: new Date(), updated_at: updatedAt,
  };
  const rows: Record<string, any> = {
    invoice_autopay_attempts: attempt,
    invoices: { invoice_id: 'invoice-1', status: invoiceStatus, total_amount: 5000, credit_applied: 0, currency_code: 'USD', client_id: 'client-1', invoice_number: 'INV-1' },
    payment_provider_configs: { settings: { autopayEnabled: true, autopayRetryDays: [3, 5, 7] } },
    billing_profile_autopay: { payment_method_id: 'pm-new', is_enabled: true },
    payment_methods: currentPaymentMethod,
    invoice_payments: { total: 0 },
  };
  const whereClauses: Record<string, any>[] = [];
  const updates: Array<{ table: string; where: Record<string, any>[]; values: Record<string, any> }> = [];
  const knex: any = {
    fn: { now: () => new Date() },
    raw: (sql: string) => sql,
    table(name: string) {
      const scopedWhere: Record<string, any>[] = [];
      const query: any = {
        where: (clause: Record<string, any>) => { whereClauses.push(clause); scopedWhere.push(clause); return query; },
        whereIn: () => query,
        modify: (configure: (builder: typeof query) => void) => {
          configure(query);
          return query;
        },
        whereNotNull: (column: string) => {
          if (rows[name]?.[column] == null) query.first = async () => undefined;
          return query;
        },
        update: async (values: Record<string, any>) => {
          updates.push({ table: name, where: scopedWhere, values });
          if (name === 'invoice_autopay_attempts') {
            const matches = Object.entries(Object.assign({}, ...scopedWhere))
              .every(([key, value]) => rows[name][key] === value);
            if (!matches) return 0;
            Object.assign(attempt, values);
          }
          return 1;
        },
        first: async () => rows[name],
        sum: () => query,
      };
      return query;
    },
  };
  return { knex, attempt, whereClauses, updates };
}

describe('AutopayService single-attempt executor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAlgaPayFlagEnabled.mockResolvedValue(false);
    const { knex } = makeKnex();
    vi.mocked(getConnection).mockResolvedValue(knex);
    stripeCharge.mockResolvedValue({ status: 'succeeded', paymentIntentId: 'pi-1' });
    retrieveAttemptPaymentIntent.mockResolvedValue(null);
    recordAutoPaySuccess.mockResolvedValue({ success: true });
    expireActiveLinksForInvoice.mockResolvedValue(undefined);
    getOrCreatePaymentLink.mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_live_dying' });
    getPaymentSettings.mockResolvedValue({ paymentLinkExpirationHours: 720 });
    resolveRecipient.mockResolvedValue({ recipientEmail: 'billing@example.test' });
    sendEmail.mockResolvedValue({ success: true });
    buildDurablePaymentUrl.mockResolvedValue('https://app.example.test/pay/TOKEN');
    buildPortalInvoiceUrl.mockResolvedValue('https://app.example.test/client-portal/billing?tab=invoices&invoiceId=invoice-1');
  });

  it('writes enrollment changes on the supplied transaction and signals only after commit', async () => {
    const { knex: trx, updates } = makeKnex();
    trx.isTransaction = true;
    const service = await AutopayService.create('tenant-1', trx);
    await service.disenroll('profile-1', 'msp_request', 'user-1');
    expect(updates).toEqual([expect.objectContaining({
      table: 'billing_profile_autopay',
      where: [{ billing_profile_id: 'profile-1', is_enabled: true }],
      values: expect.objectContaining({ is_enabled: false, disabled_by_user_id: 'user-1' }),
    })]);
    expect(getConnection).not.toHaveBeenCalled();
    expect(signalProfileAutopayChanged).not.toHaveBeenCalled();
    expect(registerAfterCommit).toHaveBeenCalledWith(trx, expect.any(Function), expect.any(String));
    const [, afterCommit] = vi.mocked(registerAfterCommit).mock.calls[0];
    await afterCommit();
    expect(getConnection).toHaveBeenCalledWith('tenant-1');
    expect(signalProfileAutopayChanged).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'profile-1');
  });

  it('leaves a recovered attempt with a known intent for reconciliation without using the current enrolled card', async () => {
    const ownership = { owner: 'direct', reason: 'pinned-direct', initialCreditResolved: true } as const;
    vi.mocked(resolveInvoiceCollectionOwner).mockResolvedValueOnce(ownership).mockResolvedValueOnce(ownership);
    const { knex, attempt, updates } = makeKnex();
    Object.assign(attempt, { payment_intent_id: 'pi-previous' });
    vi.mocked(getConnection).mockResolvedValue(knex);
    const service = await AutopayService.create('tenant-1');
    await expect(service.executeAttempt('attempt-1')).resolves.toMatchObject({ status: 'processing', recoveryPending: true });
    expect(stripeCharge).not.toHaveBeenCalled();
    expect(retrieveAttemptPaymentIntent).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('replays an ordinary processing attempt without an intent using its original idempotency key', async () => {
    const { knex, attempt } = makeKnex();
    vi.mocked(getConnection).mockResolvedValue(knex);
    const service = await AutopayService.create('tenant-1');
    await expect(service.executeAttempt('attempt-1')).resolves.toEqual({ status: 'succeeded' });
    expect(stripeCharge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      idempotencyKey: attempt.idempotency_key,
      paymentMethodId: currentPaymentMethod.external_payment_method_id,
    }));
  });

  it('keeps a processing debit held after a replay and an inconclusive intent lookup', async () => {
    isAlgaPayFlagEnabled.mockResolvedValue(true);
    const { knex, attempt, updates } = makeKnex();
    Object.assign(attempt, { payment_intent_id: 'pi-1' });
    vi.mocked(getConnection).mockResolvedValue(knex);
    const service = await AutopayService.create('tenant-1');

    await expect(service.executeAttempt('attempt-1')).resolves.toMatchObject({ status: 'processing' });
    await expect(service.reconcileAttempt('attempt-1', true)).resolves.toMatchObject({ status: 'unresolved' });
    expect(retrieveAttemptPaymentIntent).toHaveBeenCalledWith('attempt-1', 'pi-1');
    expect(stripeCharge).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it('releases a processing debit only when the provider confirms the failed intent', async () => {
    isAlgaPayFlagEnabled.mockResolvedValue(true);
    const { knex, updates } = makeKnex();
    vi.mocked(getConnection).mockResolvedValue(knex);
    const service = await AutopayService.create('tenant-1');
    const event: PaymentWebhookEvent = {
      eventId: 'evt-failed', provider: 'stripe', eventType: 'payment_intent.payment_failed',
      payload: {}, status: 'failed', autopayAttemptId: 'attempt-1', paymentIntentId: 'pi-1',
    };
    retrieveAttemptPaymentIntent.mockResolvedValueOnce({ status: 'succeeded', id: 'pi-1' });
    await service.handleProviderEvent(event);
    expect(updates).toHaveLength(0);

    retrieveAttemptPaymentIntent.mockResolvedValueOnce({ status: 'requires_payment_method', id: 'pi-1' });
    await service.handleProviderEvent(event);
    expect(updates).toContainEqual(expect.objectContaining({
      table: 'invoice_autopay_attempts', values: expect.objectContaining({ status: 'failed' }),
    }));
  });

  it.each([true, false])('reconciles failed local posting with AlgaPay enabled=%s', async (enabled) => {
    isAlgaPayFlagEnabled.mockResolvedValue(enabled);
    const { knex, updates } = makeKnex();
    vi.mocked(getConnection).mockResolvedValue(knex);
    retrieveAttemptPaymentIntent.mockResolvedValue({ id: 'pi-1', status: 'succeeded', amount_received: 5000 });
    recordAutoPaySuccess.mockResolvedValueOnce({ success: false, error: 'Posting unavailable' });
    const service = await AutopayService.create('tenant-1');

    if (enabled) {
      await expect(service.reconcileAttempt('attempt-1')).rejects.toThrow('Posting unavailable');
      expect(updates).toHaveLength(0);
    }
    await expect(service.reconcileAttempt('attempt-1')).resolves.toEqual({ status: 'succeeded' });
    expect(updates).toMatchObject([{ values: { status: 'succeeded', payment_intent_id: 'pi-1' } }]);
    expect(stripeCharge).not.toHaveBeenCalled();
  });

  it('looks up an old processing attempt instead of issuing a new Stripe charge', async () => {
    const { knex } = makeKnex(new Date(Date.now() - 25 * 60 * 60 * 1000));
    vi.mocked(getConnection).mockResolvedValue(knex);
    const service = await AutopayService.create('tenant-1');
    await expect(service.executeAttempt('attempt-1')).resolves.toMatchObject({ status: 'processing' });
    expect(retrieveAttemptPaymentIntent).toHaveBeenCalledWith('attempt-1', null, { firstMatch: true });
    expect(stripeCharge).not.toHaveBeenCalled();
  });

  describe('restarted card attempt: Stripe is asked before anything is cancelled', () => {
    // Recent on purpose: card rows carry no submission marker, so age proves nothing.
    function restarted(change: 'consent-withdrawn' | 'card-removed') {
      const fixture = makeKnex();
      const table = fixture.knex.table;
      fixture.knex.table = (name: string) => {
        const query = table(name);
        if (name === (change === 'consent-withdrawn' ? 'billing_profile_autopay' : 'payment_methods')) {
          query.first = async () => undefined;
        }
        return query;
      };
      vi.mocked(getConnection).mockResolvedValue(fixture.knex);
      return fixture;
    }

    const expectNoCancelChargeOrEmail = (updates: Array<{ values: Record<string, any> }>) => {
      expect(updates.filter(({ values }) => values.status === 'cancelled')).toEqual([]);
      expect(stripeCharge).not.toHaveBeenCalled();
      expect(sendEmail).not.toHaveBeenCalled();
    };

    it.each(['consent-withdrawn', 'card-removed'] as const)('records an unrecorded successful charge after %s', async (change) => {
      const { updates } = restarted(change);
      retrieveAttemptPaymentIntent.mockResolvedValue({ id: 'pi-1', status: 'succeeded', amount: 5000, amount_received: 5000 });
      const service = await AutopayService.create('tenant-1');

      await expect(service.executeAttempt('attempt-1')).resolves.toEqual({ status: 'succeeded' });

      expect(recordAutoPaySuccess).toHaveBeenCalledExactlyOnceWith({ invoiceId: 'invoice-1', amount: 5000,
        currency: 'USD', paymentIntentId: 'pi-1', attemptId: 'attempt-1' });
      expect(updates).toMatchObject([{ values: { status: 'succeeded', payment_intent_id: 'pi-1' } }]);
      expectNoCancelChargeOrEmail(updates);
    });

    it('leaves the attempt processing when a successful charge cannot be recorded', async () => {
      const { updates } = restarted('consent-withdrawn');
      retrieveAttemptPaymentIntent.mockResolvedValue({ id: 'pi-1', status: 'succeeded', amount_received: 5000 });
      recordAutoPaySuccess.mockResolvedValueOnce({ success: false, error: 'Posting unavailable' });
      const service = await AutopayService.create('tenant-1');

      await expect(service.executeAttempt('attempt-1')).rejects.toThrow('Posting unavailable');
      expect(updates).toEqual([]);
    });

    it.each(['lookup', 'provider creation'])('stays processing when the %s fails', async (failure) => {
      const { updates } = restarted('consent-withdrawn');
      const error = new Error('Stripe configuration not found');
      if (failure === 'lookup') retrieveAttemptPaymentIntent.mockRejectedValueOnce(error);
      else vi.mocked(createStripePaymentProvider).mockImplementationOnce(() => { throw error; });
      const service = await AutopayService.create('tenant-1');

      await expect(service.executeAttempt('attempt-1')).resolves.toMatchObject({ status: 'processing' });
      expect(updates).toEqual([]);
      expectNoCancelChargeOrEmail(updates);
    });

    it.each([
      ['no intent', null],
      ['a processing intent', { id: 'pi-1', status: 'processing' }],
      ['an intent requiring action', { id: 'pi-1', status: 'requires_action' }],
    ])('stays processing with %s even though consent is withdrawn', async (_label, intent) => {
      const { updates } = restarted('consent-withdrawn');
      retrieveAttemptPaymentIntent.mockResolvedValue(intent);
      const service = await AutopayService.create('tenant-1');

      await expect(service.executeAttempt('attempt-1')).resolves.toMatchObject({ status: 'processing' });
      expectNoCancelChargeOrEmail(updates);
    });

    it('still cancels a never-submitted attempt that is no longer eligible', async () => {
      const { attempt, updates } = restarted('consent-withdrawn');
      attempt.status = 'scheduled';
      const service = await AutopayService.create('tenant-1');

      await expect(service.executeAttempt('attempt-1')).resolves.toEqual({ status: 'cancelled', reason: 'no_chargeable_method' });
      expect(retrieveAttemptPaymentIntent).not.toHaveBeenCalled();
      expect(updates.at(-1)?.values).toMatchObject({ status: 'cancelled' });
      expect(stripeCharge).not.toHaveBeenCalled();
    });

    it.each(['requires_payment_method', 'canceled'])('cancels once Stripe reports %s and consent is withdrawn', async (status) => {
      const { updates } = restarted('consent-withdrawn');
      retrieveAttemptPaymentIntent.mockResolvedValue({ id: 'pi-1', status });
      const service = await AutopayService.create('tenant-1');

      await expect(service.executeAttempt('attempt-1')).resolves.toEqual({ status: 'cancelled', reason: 'no_chargeable_method' });
      expect(updates).toMatchObject([{ values: { status: 'cancelled' } }]);
      expect(stripeCharge).not.toHaveBeenCalled();
    });

    it('fails an eligible attempt whose charge was declined, without charging or parking the newly enrolled card', async () => {
      const { updates } = makeKnexAsConnection();
      retrieveAttemptPaymentIntent.mockResolvedValue({ id: 'pi-1', status: 'requires_payment_method',
        last_payment_error: { code: 'authentication_required' } });
      const service = await AutopayService.create('tenant-1');

      await expect(service.executeAttempt('attempt-1')).resolves.toMatchObject({ status: 'failed' });
      expect(stripeCharge).not.toHaveBeenCalled();
      expect(updates.find((u) => u.table === 'payment_methods')?.where).toContainEqual({ payment_method_id: 'pm-old' });
    });

    it.each(['processing', 'requires_action'])('never gives up on a %s intent after 72 hours', async (status) => {
      const { updates } = makeKnexAsConnection();
      retrieveAttemptPaymentIntent.mockResolvedValue({ id: 'pi-1', status });
      const service = await AutopayService.create('tenant-1');

      await expect(service.reconcileAttempt('attempt-1')).resolves.toMatchObject({ status: 'unresolved' });
      await expect(service.reconcileAttempt('attempt-1', true)).rejects.toThrow(`still ${status}`);
      expectNoCancelChargeOrEmail(updates);
    });

    it('retrieves a known intent by id', async () => {
      const { attempt } = restarted('consent-withdrawn');
      Object.assign(attempt, { payment_intent_id: 'pi-known' });
      const service = await AutopayService.create('tenant-1');

      await service.executeAttempt('attempt-1');
      expect(retrieveAttemptPaymentIntent).toHaveBeenCalledExactlyOnceWith('attempt-1', 'pi-known', { firstMatch: true });
    });

    function makeKnexAsConnection() {
      const fixture = makeKnex();
      vi.mocked(getConnection).mockResolvedValue(fixture.knex);
      return fixture;
    }
  });

  it('does not create a pay link or fallback side effects for an already paid invoice', async () => {
    const { knex } = makeKnex(new Date(), 'paid');
    vi.mocked(getConnection).mockResolvedValue(knex);
    const service = await AutopayService.create('tenant-1');
    await service.finishAutopayWithFallback('invoice-1', 'attempt-1', 'payment_failed');
    expect(getOrCreatePaymentLink).not.toHaveBeenCalled();
  });

  it('emails the durable /pay/<token> link with the configured lifetime and never pre-creates a Checkout session', async () => {
    const service = await AutopayService.create('tenant-1');
    await service.finishAutopayWithFallback('invoice-1', 'attempt-1', 'payment_failed');
    expect(getOrCreatePaymentLink).not.toHaveBeenCalled();
    expect(buildDurablePaymentUrl).toHaveBeenCalledWith('tenant-1', 'invoice-1', 720);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0][0];
    expect(email.html).toContain('/pay/TOKEN');
    // A payment link is for the payer alone: invoice copy recipients never get this notice.
    expect(email).not.toHaveProperty('cc');
    expect(email.text).toContain('https://app.example.test/pay/TOKEN');
    expect(email.html + email.text).not.toContain('stripe.com');
  });

  it('uses the shared max lifetime when no payment settings exist', async () => {
    getPaymentSettings.mockResolvedValue(undefined);
    const service = await AutopayService.create('tenant-1');
    await service.finishAutopayWithFallback('invoice-1', 'attempt-1', 'payment_failed');
    expect(buildDurablePaymentUrl).toHaveBeenCalledWith('tenant-1', 'invoice-1', 720);
  });

  it('falls back to the portal URL, never a Stripe URL, when there is no public base for the durable link', async () => {
    buildDurablePaymentUrl.mockResolvedValue(null);
    const service = await AutopayService.create('tenant-1');
    await service.finishAutopayWithFallback('invoice-1', 'attempt-1', 'payment_failed');
    const email = sendEmail.mock.calls[0][0];
    expect(email.text).toContain('/client-portal/billing');
    expect(email.html).toContain('invoiceId=invoice-1');
    expect(email.html).toContain('&amp;');
    expect(email.html + email.text).not.toContain('stripe.com');
    expect(getOrCreatePaymentLink).not.toHaveBeenCalled();
  });

  it('sends no email when neither a durable nor a portal URL can be built, but still publishes the failure event', async () => {
    buildDurablePaymentUrl.mockResolvedValue(null);
    buildPortalInvoiceUrl.mockResolvedValue(null);
    const service = await AutopayService.create('tenant-1');
    await service.finishAutopayWithFallback('invoice-1', 'attempt-1', 'payment_failed');
    expect(sendEmail).not.toHaveBeenCalled();
    expect(getOrCreatePaymentLink).not.toHaveBeenCalled();
    const { publishWorkflowEvent } = await import('@alga-psa/event-bus/publishers');
    expect(publishWorkflowEvent).toHaveBeenCalled();
  });

  it('does not cancel a processing row through the invoice-settled cancellation path', async () => {
    const { knex, attempt, whereClauses } = makeKnex();
    vi.mocked(getConnection).mockResolvedValue(knex);
    const service = await AutopayService.create('tenant-1');
    await service.cancelAttemptById('attempt-1');
    expect(attempt.status).toBe('processing');
    expect(whereClauses).toContainEqual({ attempt_id: 'attempt-1' });
    expect(whereClauses).toContainEqual({ status: 'scheduled' });
    expect(whereClauses).not.toContainEqual({ attempt_id: 'attempt-1', status: 'processing' });
  });

  it('parks the card as requires_update and still emits PAYMENT_FAILED on authentication_required (not a hard decline)', async () => {
    const { knex, updates } = makeKnex(new Date(), 'sent', 'scheduled');
    vi.mocked(getConnection).mockResolvedValue(knex);
    stripeCharge.mockResolvedValue({ status: 'failed', paymentIntentId: 'pi-sca', failureCode: 'authentication_required', message: 'Authentication required' });
    const service = await AutopayService.create('tenant-1');

    const outcome = await service.executeAttempt('attempt-1');

    expect(outcome).toMatchObject({ status: 'failed', hard: false });
    const parked = updates.find((u) => u.table === 'payment_methods');
    expect(parked?.values).toMatchObject({ status: 'requires_update' });
    expect(parked?.where).toContainEqual({ payment_method_id: 'pm-new' });
    expect(publishWorkflowEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'PAYMENT_FAILED', idempotencyKey: 'autopay_failed:attempt-1' }));
  });

  it('does not park the card for an ordinary soft decline', async () => {
    const { knex, updates } = makeKnex(new Date(), 'sent', 'scheduled');
    vi.mocked(getConnection).mockResolvedValue(knex);
    stripeCharge.mockResolvedValue({ status: 'failed', paymentIntentId: 'pi-soft', failureCode: 'card_declined', declineCode: 'insufficient_funds' });
    const service = await AutopayService.create('tenant-1');
    await service.executeAttempt('attempt-1');
    expect(updates.find((u) => u.table === 'payment_methods')).toBeUndefined();
    expect(publishWorkflowEvent).toHaveBeenCalled();
  });
});

describe('AutopayService profile overview', () => {
  const unavailable = { enabled: false, status: 'unavailable' };
  const configured = { is_enabled: true, settings: { autopayEnabled: true } };
  const missingRelation = (table: string) => Object.assign(
    new Error(`select * from "billing_profile_autopay" - relation "${table}" does not exist`),
    { code: '42P01' },
  );

  async function overviewFor(
    options: {
      config: typeof configured | undefined;
      user?: Record<string, unknown>;
      failures?: Record<string, Error>;
    },
  ) {
    const rows: Record<string, unknown> = {
      client_billing_profiles: { client_id: 'client-1' },
      payment_provider_configs: options.config,
      billing_profile_autopay: { is_enabled: true, authorized_by_user_id: 'user-1' },
      users: options.user,
    };
    const table = (name: string) => {
      const result = async (value: unknown) => {
        if (options.failures?.[name]) throw options.failures[name];
        return value;
      };
      let enabledOnly = false;
      const query = {
        where: (where: { is_enabled?: boolean }) => {
          enabledOnly = where.is_enabled === true;
          return query;
        },
        orderBy: () => query,
        select: () => result([]),
        limit: () => result([]),
        first: () => result(enabledOnly && !options.config?.is_enabled ? undefined : rows[name]),
      };
      return query;
    };
    vi.mocked(getConnection).mockResolvedValue({ table } as any);
    const service = await AutopayService.create('tenant-1');
    return service.getProfileOverview('profile-1');
  }

  it.each([
    ['absent', undefined],
    ['disabled', { ...configured, is_enabled: false }],
    ['configured without auto-pay', { ...configured, settings: { autopayEnabled: false } }],
  ])('returns unavailable when Stripe is %s without querying enrollment', async (_label, config) => {
    await expect(overviewFor({
      config,
      failures: { billing_profile_autopay: new Error('Unexpected enrollment query') },
    })).resolves.toEqual(unavailable);
  });

  it.each(['payment_provider_configs', 'billing_profile_autopay', 'payment_methods', 'invoice_autopay_attempts'])(
    'returns unavailable when %s is missing',
    async (table) => {
      await expect(overviewFor({
        config: configured, failures: { [table]: missingRelation(table) },
      })).resolves.toEqual(unavailable);
    },
  );

  it.each([
    missingRelation('other_table'),
    Object.assign(missingRelation('billing_profile_autopay'), { table: 'other_table' }),
    Object.assign(new Error('permission denied for relation billing_profile_autopay'), { code: '42501' }),
    Object.assign(new Error('connection lost'), { code: '08006' }),
  ])('propagates unexpected failures even when another overview dependency is missing ($message)', async (error) => {
    await expect(overviewFor({
      config: configured,
      failures: { billing_profile_autopay: error, invoice_autopay_attempts: missingRelation('invoice_autopay_attempts') },
    })).rejects.toBe(error);
  });

  it('uses structured relation metadata when present', async () => {
    const error = Object.assign(new Error('Undefined table'), { code: '42P01', table: 'billing_profile_autopay' });
    await expect(overviewFor({
      config: configured, failures: { billing_profile_autopay: error },
    })).resolves.toEqual(unavailable);
  });

  it('returns the existing enabled overview and resolves the authorization display name', async () => {
    await expect(overviewFor({ config: configured })).resolves.toMatchObject({
      enabled: true, consentText: '', consentTextVersion: '1',
      enrollment: { authorized_by_display_name: null }, methods: [], chargeableMethods: [], attempts: [],
    });
    await expect(overviewFor({ config: configured, user: { email: 'ada@example.test' } })).resolves.toMatchObject({
      enrollment: { authorized_by_display_name: 'ada@example.test' },
    });
  });
});

describe('AutopayService invoice render context', () => {
  async function loadContexts(error: Error) {
    const query = {
      join: () => query,
      where: () => query,
      whereIn: () => query,
      select: () => query,
      orderBy: async () => { throw error; },
    };
    vi.mocked(getConnection).mockResolvedValue({ table: () => query, ref: vi.fn() } as any);
    const service = await AutopayService.create('tenant-1');
    return service.getInvoiceAutopayContexts(['invoice-1']);
  }

  it('keeps invoice rendering available when the auto-pay tables are absent', async () => {
    const error = Object.assign(new Error('relation "invoice_autopay_attempts" does not exist'), { code: '42P01' });
    await expect(loadContexts(error)).resolves.toEqual({});
  });

  it('propagates unexpected database errors', async () => {
    const error = Object.assign(new Error('relation "other_table" does not exist'), { code: '42P01' });
    await expect(loadContexts(error)).rejects.toBe(error);
  });
});
