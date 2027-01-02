import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import type { PaymentWebhookEvent } from '@alga-psa/types';
import { verifyPaymentLinkToken } from '@alga-psa/billing/lib/payments/paymentLinkToken';
import { recoverAlgaPayInvoiceCredit } from '@alga-psa/billing/services/algapay';

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  owner: null as string | null,
  ownerReason: undefined as string | undefined,
  realCheckoutOwner: false,
  algaPay: false,
  publish: vi.fn(async (_event: { eventType: string }, _options?: { eventId?: string; strict?: boolean }) => undefined),
  sendEmail: vi.fn(),
  notifyTerminalStatus: vi.fn(),
  afterPayment: vi.fn(),
  afterReversal: vi.fn(),
  provider: {
    providerType: 'stripe',
    capabilities: () => ({ supportedCurrencies: ['USD', 'EUR'] }),
    hasUsableBankMandate: vi.fn(async () => true),
    savedPaymentMethodStanding: vi.fn(),
    assertSavedPaymentMethodOwnership: vi.fn(),
    getVerifiedAccountId: vi.fn(),
    chargeSavedPaymentMethod: vi.fn(),
    retrieveAttemptPaymentIntent: vi.fn(),
    retrieveAchAttemptPaymentIntent: vi.fn(),
    parseWebhookEvent: vi.fn(),
    getPaymentLinkStatus: vi.fn(),
    expirePaymentLink: vi.fn(),
    getAutopayIntent: vi.fn(),
    getAutopayCharge: vi.fn(),
    getSetupIntent: vi.fn(),
    readBankSetup: vi.fn(),
    updateSavedPaymentMethodMetadata: vi.fn(),
    createPaymentLink: vi.fn(),
  },
}));
vi.mock('@alga-psa/db', async (importOriginal: () => Promise<typeof import('@alga-psa/db')>) => ({
  ...await importOriginal(),
  getConnection: async () => mocks.db,
}));
// Credit recovery reaches payments through the edition alias, which this config points at the CE stub.
vi.mock('@enterprise/lib/payments', async () => ({
  PaymentService: (await import('../../lib/payments/PaymentService')).PaymentService,
}));
vi.mock('../../lib/payments/StripePaymentProvider', () => ({ createStripePaymentProvider: () => mocks.provider }));
vi.mock('../../lib/payments/stripeWebhookEvents', () => ({ reconcileStripeWebhookEvents: async () => true }));
vi.mock('../../lib/temporal/invoiceAutopay', () => ({
  signalInvoiceAutopay: vi.fn(), signalProfileAutopayChanged: vi.fn(), startInvoiceAutopay: vi.fn(),
}));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', async (
  importOriginal: () => Promise<typeof import('@alga-psa/billing/services/invoiceCollectionOwner')>,
) => {
  const collection = await importOriginal();
  return {
    ...collection,
    // Auto-pay uses the real resolver, so worker environment differences stay visible here.
    resolveInvoiceCollectionOwner: async (input: Parameters<typeof collection.resolveInvoiceCollectionOwner>[0]) =>
      mocks.owner ? { owner: mocks.owner, reason: mocks.ownerReason }
        : input.purpose === 'autopay' || mocks.realCheckoutOwner
          ? collection.resolveInvoiceCollectionOwner(input) : { owner: 'direct' },
  };
});
vi.mock('@alga-psa/billing/services/algapay/hostedLinkResolver', async (
  importOriginal: () => Promise<typeof import('@alga-psa/billing/services/algapay/hostedLinkResolver')>,
) => ({ ...await importOriginal(), isAlgaPayFlagEnabled: async () => mocks.algaPay }));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: async () => ({ sendEmail: mocks.sendEmail }) }));
vi.mock('@alga-psa/tenancy/lib/tenantPortalUrl', async (importOriginal: () => Promise<typeof import('@alga-psa/tenancy/lib/tenantPortalUrl')>) => ({
  ...await importOriginal(),
  getTenantPortalBaseUrl: async () => 'https://billing.example.test',
}));
vi.mock('@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers', async (
  importOriginal: () => Promise<typeof import('@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers')>,
) => {
  const handlers = await importOriginal();
  return {
    ...handlers,
    notifyInvoiceTerminalStatus: async (...args: Parameters<typeof handlers.notifyInvoiceTerminalStatus>) => {
      mocks.notifyTerminalStatus(...args);
      await handlers.notifyInvoiceTerminalStatus(...args);
    },
  };
});
vi.mock('@alga-psa/billing/services/accountingSync/recordExternalPayment', async (
  importOriginal: () => Promise<typeof import('@alga-psa/billing/services/accountingSync/recordExternalPayment')>,
) => {
  const accounting = await importOriginal();
  return {
    ...accounting,
    recordExternalPayment: async (...args: Parameters<typeof accounting.recordExternalPayment>) => {
      const result = await accounting.recordExternalPayment(...args);
      await mocks.afterPayment();
      return result;
    },
    reverseExternalPayment: async (...args: Parameters<typeof accounting.reverseExternalPayment>) => {
      const result = await accounting.reverseExternalPayment(...args);
      await mocks.afterReversal();
      return result;
    },
  };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal: () => Promise<typeof import('@alga-psa/event-bus/publishers')>) => ({
  ...await importOriginal(),
  publishWorkflowEvent: mocks.publish,
}));

import { AutopayService } from '../../lib/payments/AutopayService';
import { SavedPaymentMethodService } from '../../lib/payments/SavedPaymentMethodService';
import { PaymentService } from '../../lib/payments/PaymentService';
import { StripeAchSubmissionRejected } from '../../lib/payments/stripeAchPolicy';

let db: Knex;
async function seed(clientCurrency = 'USD', invoiceCurrency = 'USD') {
  const tenant = randomUUID();
  const clientId = randomUUID();
  const billingProfileId = randomUUID();
  const invoiceId = randomUUID();
  const methodId = randomUUID();
  const customer = 'cus_test';
  const paymentMethod = 'pm_testbank';
  await db('tenants').insert({ tenant, client_name: 'Bank test', email: `${tenant}@example.test` });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'ACH test', default_currency_code: clientCurrency,
    billing_email: 'billing@example.test' });
  await db('client_billing_profiles').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId, name: 'ACH', is_default: true });
  await db('client_payment_customers').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId,
    provider_type: 'stripe', external_customer_id: customer });
  await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true, settings: { autopayEnabled: true } });
  await db('payment_methods').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId, payment_method_id: methodId,
    type: 'bank_account', last4: '1234', provider_type: 'stripe', external_customer_id: customer, external_payment_method_id: paymentMethod,
    bank_name: 'Bank fixture', bank_account_type: 'checking', bank_verification_status: 'verified', stripe_setup_intent_id: 'seti_bank',
    stripe_mandate_id: 'mandate_bank', mandate_acceptance_type: 'online', mandate_accepted_at: new Date(), status: 'active' });
  await db('invoices').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId, invoice_id: invoiceId,
    invoice_number: `INV-${invoiceId.slice(0, 8)}`, invoice_date: new Date(), due_date: new Date(), finalized_at: new Date(),
    status: 'sent', total_amount: 10000, credit_applied: 0, currency_code: invoiceCurrency });
  const autopay = await AutopayService.create(tenant);
  const payments = await PaymentService.create(tenant);
  const enroll = () => autopay.enroll(billingProfileId, methodId, { userId: null, source: 'msp', consentTextVersion: '1' });
  return { tenant, clientId, invoiceId, billingProfileId, methodId, customer, paymentMethod, autopay, payments, enroll };
}

function intentFor(fixture: Awaited<ReturnType<typeof seed>>, attemptId: string): Stripe.PaymentIntent {
  return {
    id: 'pi_bank', amount: 10000, amount_received: 0, status: 'processing', currency: 'usd', payment_method_types: ['us_bank_account'],
    customer: fixture.customer, payment_method: fixture.paymentMethod, latest_charge: 'ch_bank',
    metadata: { tenant_id: fixture.tenant, invoice_id: fixture.invoiceId, client_id: fixture.clientId,
      billing_profile_id: fixture.billingProfileId, autopay_attempt_id: attemptId },
  } as unknown as Stripe.PaymentIntent;
}

function delivery(type: string, intent: Stripe.PaymentIntent): PaymentWebhookEvent {
  return { eventId: `evt_${randomUUID()}`, eventType: type, provider: 'stripe', autopayAttemptId: intent.metadata.autopay_attempt_id,
    paymentIntentId: intent.id, invoiceId: intent.metadata.invoice_id, customerId: String(intent.customer),
    status: 'pending', payload: { data: { object: intent } } };
}

function chargeFailure(intent: Stripe.PaymentIntent, networkCode: string): PaymentWebhookEvent {
  return {
    ...delivery('charge.failed', intent),
    autopayAttemptId: undefined,
    paymentIntentId: undefined,
    payload: { data: { object: {
      id: intent.latest_charge, payment_intent: intent.id, payment_method: intent.payment_method,
      outcome: { network_decline_code: networkCode }, status: 'failed',
      payment_method_details: { type: 'us_bank_account' },
    } } },
  };
}

describe('direct Stripe ACH settlement with isolated Postgres', () => {
  beforeAll(async () => { mocks.db = db = await createTestDbConnection({ runSeeds: false }); }, 590_000);
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.owner = null;
    mocks.ownerReason = undefined;
    mocks.realCheckoutOwner = false;
    mocks.algaPay = false;
    mocks.provider.createPaymentLink.mockReset();
    mocks.provider.savedPaymentMethodStanding.mockReset().mockResolvedValue('attached');
    mocks.provider.hasUsableBankMandate.mockReset().mockResolvedValue(true);
    mocks.provider.getVerifiedAccountId.mockReset().mockResolvedValue('acct_test');
    mocks.provider.getPaymentLinkStatus.mockReset().mockResolvedValue(null);
    mocks.provider.expirePaymentLink.mockReset().mockResolvedValue(undefined);
    vi.stubEnv('NEXTAUTH_SECRET', 'stripe-ach-integration-fixture');
    mocks.sendEmail.mockReset().mockResolvedValue({ success: true });
    mocks.publish.mockReset().mockResolvedValue(undefined);
    mocks.afterPayment.mockReset();
    mocks.afterReversal.mockReset();
  });
  afterAll(async () => { vi.unstubAllEnvs(); await db?.destroy(); });

  it('submits once under concurrency, holds after 72 hours, settles once and reverses a late return once', async () => {
    const fixture = await seed();
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error(`Expected a scheduled debit, got ${scheduled.reason}`);
    const { attemptId } = scheduled;
    const intent = intentFor(fixture, attemptId);
    const invoice = () => db('invoices').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId }).first();
    const attempt = () => db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId }).first();
    const ledger = () => db('invoice_payments').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId }).orderBy('amount', 'desc');
    mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: intent.id });
    mocks.provider.getAutopayIntent.mockResolvedValue(intent);
    await Promise.all([fixture.autopay.executeAttempt(attemptId), fixture.autopay.executeAttempt(attemptId)]);
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
    expect(await invoice()).toMatchObject({ status: 'sent' });
    expect(await ledger()).toEqual([]);
    expect(mocks.publish).not.toHaveBeenCalled();
    await db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId })
      .update({ updated_at: new Date(Date.now() - 96 * 60 * 60 * 1000) });
    expect(await fixture.autopay.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'processing', durablePending: true });
    await expect(fixture.payments.getOrCreatePaymentLink(fixture.invoiceId)).rejects.toMatchObject({ code: 'payment_pending' });
    expect(mocks.provider.createPaymentLink).not.toHaveBeenCalled();

    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });
    for (const type of ['payment_intent.succeeded', 'payment_intent.processing', 'payment_intent.succeeded']) {
      expect(await fixture.payments.processWebhookEvent(delivery(type, intent))).toMatchObject({ success: true });
    }
    expect(await invoice()).toMatchObject({ status: 'paid' });
    expect(await ledger()).toHaveLength(1);
    expect(mocks.publish.mock.calls.filter(([event]) => event.eventType === 'PAYMENT_RECORDED')).toHaveLength(1);

    mocks.provider.getAutopayCharge.mockResolvedValue({ id: 'ch_bank', payment_intent: intent.id, payment_method: fixture.paymentMethod,
      payment_method_details: { type: 'us_bank_account' } });
    for (let n = 0; n < 2; n++) {
      const dispute = { ...delivery('charge.dispute.created', intent), autopayAttemptId: undefined,
        payload: { data: { object: { charge: 'ch_bank', payment_intent: intent.id, reason: 'debit_not_authorized', status: 'lost' } } } };
      expect(await fixture.payments.processWebhookEvent(dispute)).toMatchObject({ success: true });
    }
    expect(await fixture.payments.processWebhookEvent(delivery('payment_intent.succeeded', intent))).toMatchObject({ success: true });
    expect(await invoice()).toMatchObject({ status: 'sent' });
    expect((await ledger()).map(row => Number(row.amount))).toEqual([10000, -10000]);
    expect(await attempt()).toMatchObject({ status: 'failed', ach_returned_at: expect.any(Date) });
    expect(await db('payment_methods').where({ tenant: fixture.tenant, payment_method_id: fixture.methodId }).first())
      .toMatchObject({ status: 'requires_update', brand: null, exp_month: null, exp_year: null });
    expect(await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId)).toMatchObject({ status: 'skip' });
  });

  it.each([
    ['temporal worker', 'enterprise', ''],
    ['worker without an edition', '', ''],
    ['web server', 'enterprise', 'enterprise'],
  ])('submits the debit under the %s environment', async (_name, edition, publicEdition) => {
    vi.stubEnv('EDITION', edition);
    vi.stubEnv('NEXT_PUBLIC_EDITION', publicEdition);
    const fixture = await seed();
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    const intent = intentFor(fixture, scheduled.attemptId);
    mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: intent.id });
    mocks.provider.getAutopayIntent.mockResolvedValue(intent);
    expect(await fixture.autopay.executeAttempt(scheduled.attemptId)).toMatchObject({ status: 'processing' });
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  it.each(['algapay', 'offline'])('never debits a bank account when the invoice owner becomes %s', async (owner) => {
    const fixture = await seed();
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    mocks.owner = owner;
    expect(await fixture.autopay.executeAttempt(scheduled.attemptId)).toMatchObject({ status: 'cancelled' });
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
  });

  it('records a restarted card charge once after consent is withdrawn and never cancels it', async () => {
    const fixture = await seed();
    await db('payment_methods').where({ tenant: fixture.tenant, payment_method_id: fixture.methodId }).update({ type: 'credit_card',
      brand: 'visa', exp_month: '10', exp_year: '2032', bank_name: null, bank_account_type: null, bank_verification_status: null,
      stripe_setup_intent_id: null, stripe_mandate_id: null, mandate_acceptance_type: null, mandate_accepted_at: null });
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected a scheduled charge');
    const { attemptId } = scheduled;
    const attempt = () => db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId }).first();
    // "Charge now" ran before the due date, and the worker died after Stripe took the money: claimed, nothing recorded.
    await db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId })
      .update({ status: 'processing', scheduled_for: new Date(Date.now() + 10 * 86_400_000) });
    const restarted = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in restarted)) throw new Error('Expected the open attempt');
    expect(restarted).toMatchObject({ attemptId, processingStartedAt: expect.any(String) });
    expect(new Date(restarted.scheduledFor).getTime()).toBeLessThanOrEqual(Date.now());
    await fixture.autopay.disenroll(fixture.billingProfileId, 'Consent withdrawn', null);
    mocks.provider.retrieveAttemptPaymentIntent.mockResolvedValue({ ...intentFor(fixture, attemptId), id: 'pi_card',
      payment_method_types: ['card'], status: 'succeeded', amount_received: 10000 });

    expect(await fixture.autopay.executeAttempt(attemptId)).toEqual({ status: 'succeeded' });
    expect(await fixture.autopay.executeAttempt(attemptId)).toEqual({ status: 'succeeded' });

    const ledger = await db('invoice_payments').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId });
    expect(ledger.map((row) => Number(row.amount))).toEqual([10000]);
    expect(await attempt()).toMatchObject({ status: 'succeeded', payment_intent_id: 'pi_card' });
    expect(await db('invoices').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId }).first()).toMatchObject({ status: 'paid' });
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('requires USD enrollment and checks actual invoice currency before submitting', async () => {
    const nonUsdProfile = await seed('EUR');
    await expect(nonUsdProfile.enroll()).rejects.toThrow('USD');
    const fixture = await seed();
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    await db('invoices').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId }).update({ currency_code: 'EUR' });
    expect(await fixture.autopay.executeAttempt(scheduled.attemptId)).toMatchObject({ status: 'cancelled' });
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
  });

  it('never resubmits an ambiguous debit and releases the hold only after confirmed failure', async () => {
    const fixture = await seed();
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    mocks.provider.chargeSavedPaymentMethod.mockRejectedValue(new Error('Connection closed'));
    mocks.provider.retrieveAchAttemptPaymentIntent.mockResolvedValue(null);
    const { attemptId } = scheduled;
    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
    expect(await fixture.autopay.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'processing', durablePending: true });
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
    const intent = intentFor(fixture, attemptId);
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'requires_payment_method',
      last_payment_error: { code: 'insufficient_funds' } });
    expect(await fixture.payments.processWebhookEvent(delivery('payment_intent.payment_failed', intent))).toMatchObject({ success: true });
    expect(await fixture.autopay.reconcileAttempt(attemptId)).toMatchObject({ status: 'failed', retryAt: null });
    expect(await db('invoice_payments').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId })).toEqual([]);
  });
  it('saves pending and verified setups without card data and retains a legacy card default', async () => {
    const fixture = await seed();
    const cardId = randomUUID();
    await db('payment_methods').insert({ tenant: fixture.tenant, client_id: fixture.clientId, billing_profile_id: fixture.billingProfileId,
      payment_method_id: cardId, type: 'credit_card', last4: '1111', exp_month: '10', exp_year: '2032', brand: 'visa', is_default: true });
    const setup = { id: 'seti_new', customer: fixture.customer, payment_method: 'pm_newbank', status: 'requires_action',
      payment_method_types: ['us_bank_account'],
      metadata: { tenant_id: fixture.tenant, client_id: fixture.clientId, billing_profile_id: fixture.billingProfileId } };
    const pendingBank = { attached: false, last4: '4321', bankName: 'New test bank', accountType: 'checking', fingerprint: null,
      evidence: { verification: 'pending', reason: 'bank-verification-pending', setupIntentId: setup.id, authorization: null } };
    mocks.provider.getSetupIntent.mockResolvedValue(setup);
    mocks.provider.readBankSetup.mockResolvedValue(pendingBank);
    const service = await SavedPaymentMethodService.create(fixture.tenant);
    const saved = await service.completeSetup(setup.id);
    expect(saved.verification).toBe('pending');
    const stored = () => db('payment_methods').where({ tenant: fixture.tenant, payment_method_id: saved.paymentMethodId }).first();
    expect(await stored()).toMatchObject({ status: 'requires_update', is_default: false, bank_verification_status: 'pending',
      exp_month: null, exp_year: null, stripe_mandate_id: null });

    mocks.provider.getSetupIntent.mockResolvedValue({ ...setup, status: 'succeeded' });
    mocks.provider.readBankSetup.mockResolvedValue({ ...pendingBank, attached: true, evidence: {
      verification: 'verified', reason: null, setupIntentId: setup.id,
      authorization: { mandateId: 'mandate_new', acceptedAt: 1700000000, acceptanceType: 'online' },
    } });
    expect(await service.completeSetup(setup.id)).toEqual({ paymentMethodId: saved.paymentMethodId, verification: 'verified' });
    expect(await stored()).toMatchObject({ status: 'active', bank_verification_status: 'verified', type: 'bank_account',
      stripe_mandate_id: 'mandate_new', is_default: false, brand: null, exp_month: null, exp_year: null });
    expect(await db('payment_methods').where({ tenant: fixture.tenant, payment_method_id: cardId }).first())
      .toMatchObject({ type: 'credit_card', brand: 'visa', exp_month: '10', exp_year: '2032', is_default: true });
    expect(mocks.provider.updateSavedPaymentMethodMetadata).toHaveBeenLastCalledWith('pm_newbank', {
      tenant_id: fixture.tenant, client_id: fixture.clientId, billing_profile_id: fixture.billingProfileId, stripe_account_id: 'acct_test',
    });
  });

  describe('bank account ownership', () => {
    const attemptRow = (fixture: Awaited<ReturnType<typeof seed>>, attemptId: string) =>
      db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId }).first();
    async function scheduled(fixture: Awaited<ReturnType<typeof seed>>) {
      await fixture.enroll();
      const result = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
      if (!('attemptId' in result)) throw new Error('Expected scheduled debit');
      return result.attemptId;
    }

    it.each(['refused', 'unattached'])('neither enrolls nor makes default a bank account whose standing is %s', async (standing) => {
      const fixture = await seed();
      mocks.provider.savedPaymentMethodStanding.mockResolvedValue(standing);
      await expect(fixture.enroll()).rejects.toThrow('bank account');
      await expect(fixture.autopay.assertDefaultEligible(fixture.methodId)).rejects.toThrow();
      expect(mocks.provider.savedPaymentMethodStanding).toHaveBeenCalledWith(
        fixture.paymentMethod, fixture.customer, fixture.clientId, fixture.billingProfileId);
      expect(await db('billing_profile_autopay').where({ tenant: fixture.tenant, is_enabled: true })).toEqual([]);
    });

    it('does not debit a bank account that is no longer this profile\'s', async () => {
      const fixture = await seed();
      const attemptId = await scheduled(fixture);
      mocks.provider.savedPaymentMethodStanding.mockResolvedValue('refused');
      expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled', reason: 'no_chargeable_method' });
      expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    });

    it('leaves the debit retryable when Stripe cannot be asked', async () => {
      const fixture = await seed();
      const attemptId = await scheduled(fixture);
      mocks.provider.savedPaymentMethodStanding.mockRejectedValueOnce(new Error('Stripe is unavailable'));
      await expect(fixture.autopay.executeAttempt(attemptId)).rejects.toThrow('Stripe is unavailable');
      expect(await attemptRow(fixture, attemptId)).toMatchObject({ status: 'scheduled', stripe_submission_started_at: null });
      expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();

      mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: 'pi_bank' });
      mocks.provider.getAutopayIntent.mockResolvedValue(intentFor(fixture, attemptId));
      expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
      expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
    });

    it('settles a submitted debit without asking about ownership again', async () => {
      const fixture = await seed();
      const attemptId = await scheduled(fixture);
      const intent = intentFor(fixture, attemptId);
      mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: intent.id });
      mocks.provider.getAutopayIntent.mockResolvedValue(intent);
      await fixture.autopay.executeAttempt(attemptId);
      mocks.provider.savedPaymentMethodStanding.mockClear().mockResolvedValue('refused');
      mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });

      await fixture.autopay.executeAttempt(attemptId);
      expect(await fixture.autopay.reconcileAttempt(attemptId)).toMatchObject({ status: 'succeeded' });
      expect(mocks.provider.savedPaymentMethodStanding).not.toHaveBeenCalled();
      expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
    });

    it('does not complete a bank setup for an account that belongs elsewhere', async () => {
      const fixture = await seed();
      const setup = { id: 'seti_foreign', customer: fixture.customer, payment_method: 'pm_foreign', status: 'succeeded',
        payment_method_types: ['us_bank_account'],
        metadata: { tenant_id: fixture.tenant, client_id: fixture.clientId, billing_profile_id: fixture.billingProfileId } };
      mocks.provider.getSetupIntent.mockResolvedValue(setup);
      mocks.provider.readBankSetup.mockResolvedValue({ attached: true, last4: '4321', bankName: 'Other bank', accountType: 'checking',
        fingerprint: null, evidence: { verification: 'verified', reason: null, setupIntentId: setup.id,
          authorization: { mandateId: 'mandate_foreign', acceptedAt: 1700000000, acceptanceType: 'online' } } });
      mocks.provider.savedPaymentMethodStanding.mockResolvedValue('refused');
      await expect((await SavedPaymentMethodService.create(fixture.tenant)).completeSetup(setup.id)).rejects.toThrow('already owned');
      expect(mocks.provider.updateSavedPaymentMethodMetadata).not.toHaveBeenCalled();
      expect(await db('payment_methods').where({ tenant: fixture.tenant, external_payment_method_id: 'pm_foreign' })).toEqual([]);
    });
  });

  async function submit(fixture: Awaited<ReturnType<typeof seed>>, intentId = 'pi_bank') {
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    const { attemptId } = scheduled;
    const intent = { ...intentFor(fixture, attemptId), id: intentId };
    mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: intent.id });
    mocks.provider.getAutopayIntent.mockResolvedValue(intent);
    await fixture.autopay.executeAttempt(attemptId);
    return {
      intent, attemptId,
      row: () => db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId }),
      ledger: () => db('invoice_payments').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId }).orderBy('amount', 'desc'),
    };
  }

  it.each(['succeeded', 'requires_payment_method'] as const)('recovers %s after 96 hours without a webhook or workflow restart', async (status) => {
    const fixture = await seed();
    const { row, intent, ledger } = await submit(fixture);
    const old = new Date(Date.now() - 96 * 60 * 60 * 1000);
    await row().update({ stripe_submission_started_at: old, updated_at: old });
    // Turning off collections cannot disable recovery of a debit already sent.
    await db('payment_provider_configs').where({ tenant: fixture.tenant }).update({ settings: { autopayEnabled: false } });
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status, latest_charge: null,
      amount_received: status === 'succeeded' ? intent.amount : 0,
      last_payment_error: status === 'succeeded' ? null : { code: 'insufficient_funds' } });

    await fixture.autopay.reconcileStripeAchWork();

    expect(await row().first()).toMatchObject({ status: status === 'succeeded' ? 'succeeded' : 'failed', ach_effects: {} });
    expect(await ledger()).toHaveLength(status === 'succeeded' ? 1 : 0);
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ type: 'StripeInvalidRequestError', statusCode: 400, code: 'payment_method_mandate_invalid' }, 'failed', 'ach_unauthorized'],
    [{ type: 'StripePermissionError', statusCode: 403 }, 'failed', 'ach_submission_rejected'],
    [new StripeAchSubmissionRejected('stripe_configuration_unavailable'), 'failed', 'ach_submission_rejected'],
    [{ type: 'StripeConnectionError' }, 'processing', null],
    [{ type: 'StripeAPIError', statusCode: 500 }, 'processing', null],
    [{ type: 'StripeInvalidRequestError', statusCode: 409, code: 'idempotency_key_in_use' }, 'processing', null],
  ] as const)('classifies Stripe submission error %j without another debit', async (error, status, failure_code) => {
    const fixture = await seed();
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    mocks.provider.chargeSavedPaymentMethod.mockRejectedValue(error);
    const { attemptId } = scheduled;
    await expect(fixture.autopay.executeAttempt(attemptId)).resolves.toMatchObject({ status });
    const row = () => db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId });
    expect(await row().first()).toMatchObject({ status, failure_code });
    if (status === 'processing') {
      await row().update({ stripe_submission_started_at: new Date(Date.now() - 96 * 60 * 60 * 1000) });
      mocks.provider.retrieveAchAttemptPaymentIntent.mockResolvedValue(null);
      await fixture.autopay.reconcileStripeAchWork();
      expect(await row().first()).toMatchObject({ status, ach_review_at: expect.any(Date) });
      await expect(fixture.payments.getOrCreatePaymentLink(fixture.invoiceId)).rejects.toMatchObject({ code: 'payment_pending' });
      const intent = intentFor(fixture, attemptId);
      mocks.provider.retrieveAchAttemptPaymentIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });
      await row().update({ ach_work_after: null });
      await fixture.autopay.reconcileStripeAchWork();
      expect(await row().first()).toMatchObject({ status: 'succeeded', ach_review_at: null });
    } else {
      expect(await fixture.payments.getInvoicePaymentStatus(fixture.invoiceId)).toBeNull();
    }
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['R01', false, 'ach_insufficient_funds', 'active'], ['R01', true, 'ach_insufficient_funds', 'active'],
    ['R02', false, 'ach_account_closed', 'requires_update'], ['R02', true, 'ach_account_closed', 'requires_update'],
    ['R10', false, 'ach_unauthorized', 'requires_update'], ['R10', true, 'ach_unauthorized', 'requires_update'],
  ])('retains %s from charge.failed when the charge arrives first=%s', async (code, chargeFirst, failure_code, methodStatus) => {
    const fixture = await seed();
    const { intent, row, ledger } = await submit(fixture);
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'requires_payment_method', last_payment_error: { code: 'payment_method_provider_decline' } });
    const intentFailure = delivery('payment_intent.payment_failed', intent);
    const chargeFailure = { ...delivery('charge.failed', intent), autopayAttemptId: undefined, paymentIntentId: undefined,
      payload: { data: { object: { id: 'ch_bank', payment_intent: intent.id, payment_method: fixture.paymentMethod,
        failure_code: chargeFirst ? code : 'payment_method_provider_decline', outcome: chargeFirst ? null : { network_decline_code: code },
        status: 'failed', payment_method_details: { type: 'us_bank_account' } } } } };
    for (const event of chargeFirst ? [chargeFailure, intentFailure] : [intentFailure, chargeFailure]) {
      expect(await fixture.payments.processWebhookEvent(event)).toMatchObject({ success: true });
    }
    expect(await fixture.payments.processWebhookEvent(chargeFailure)).toMatchObject({ success: true });
    expect(await row().first()).toMatchObject({ status: 'failed', failure_code, decline_code: code });
    expect(await db('payment_methods').where({ tenant: fixture.tenant, payment_method_id: fixture.methodId }).first()).toMatchObject({ status: methodStatus });
    expect(await ledger()).toEqual([]);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(['failure', 'return'] as const)('sends an ACH %s notice and signed link to the invoice profile contact', async (kind) => {
    const fixture = await seed();
    const { tenant, clientId, invoiceId, billingProfileId } = fixture;
    const parentContact = randomUUID();
    const profileContact = randomUUID();
    await db('contacts').insert([
      { tenant, client_id: clientId, contact_name_id: parentContact, full_name: 'Parent Billing', email: 'parent@example.test' },
      { tenant, client_id: clientId, contact_name_id: profileContact, full_name: 'Profile Billing', email: 'profile@example.test' },
    ]);
    await db('clients').where({ tenant, client_id: clientId }).update({ billing_contact_id: parentContact });
    await db.transaction(async (trx) => {
      await trx('client_billing_profiles').where({ tenant, billing_profile_id: billingProfileId })
        .update({ billing_contact_id: profileContact, is_default: false });
      await trx('client_billing_profiles').insert({ tenant, client_id: clientId, name: 'Parent', is_default: true });
    });
    const { intent } = await submit(fixture);
    if (kind === 'return') {
      mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });
      expect(await fixture.payments.processWebhookEvent(delivery('payment_intent.succeeded', intent))).toMatchObject({ success: true });
    } else {
      mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'requires_payment_method' });
    }
    expect(await fixture.payments.processWebhookEvent(chargeFailure(intent, 'R02'))).toMatchObject({ success: true });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const [notice] = mocks.sendEmail.mock.calls[0];
    expect(notice.to).toBe('profile@example.test');
    const [paymentUrl] = notice.text.match(/https:\/\/\S+/);
    const url = new URL(paymentUrl);
    expect(url.origin).toBe('https://billing.example.test');
    expect(notice.html).toContain(url.toString());
    expect(verifyPaymentLinkToken(url.pathname.split('/').pop())).toMatchObject({ ok: true, tenantId: tenant, invoiceId });
  });

  it.each([
    ['R02', 'ach_account_closed'], ['R10', 'ach_unauthorized'],
  ])('keeps the method blocked after %s on a different invoice supersedes a provisional park', async (hardCode, failureCode) => {
    const fixture = await seed();
    const first = await submit(fixture);
    const { tenant, clientId, billingProfileId, methodId } = fixture;
    const secondInvoiceId = randomUUID();
    await db('invoices').insert({ tenant, client_id: clientId, billing_profile_id: billingProfileId,
      invoice_id: secondInvoiceId, invoice_number: 'INV-SECOND', invoice_date: new Date(), due_date: new Date(),
      finalized_at: new Date(), status: 'sent', total_amount: 10000, credit_applied: 0, currency_code: 'USD' });
    const second = await submit({ ...fixture, invoiceId: secondInvoiceId }, 'pi_second');
    const method = () => db('payment_methods').where({ tenant, payment_method_id: methodId }).first();

    const firstFailed = { ...first.intent, status: 'requires_payment_method', last_payment_error: { code: 'payment_method_provider_decline' } };
    mocks.provider.getAutopayIntent.mockResolvedValue(firstFailed);
    expect(await fixture.payments.processWebhookEvent(delivery('payment_intent.payment_failed', first.intent))).toMatchObject({ success: true });
    expect(await first.row().first()).toMatchObject({ failure_code: 'ach_return_review', ach_parked_method_at: expect.any(Date) });
    expect(await method()).toMatchObject({ status: 'requires_update' });

    mocks.provider.getAutopayIntent.mockResolvedValue({ ...second.intent, status: 'requires_payment_method' });
    expect(await fixture.payments.processWebhookEvent(chargeFailure(second.intent, hardCode))).toMatchObject({ success: true });
    expect(await second.row().first()).toMatchObject({ failure_code: failureCode });

    mocks.provider.getAutopayIntent.mockResolvedValue(firstFailed);
    expect(await fixture.payments.processWebhookEvent(chargeFailure(first.intent, 'R01'))).toMatchObject({ success: true });
    expect(await first.row().first()).toMatchObject({ failure_code: 'ach_insufficient_funds', ach_parked_method_at: null });
    expect(await method()).toMatchObject({ status: 'requires_update', is_default: false });
  });

  it('cancels undelivered success effects when a return arrives during an event-bus outage', async () => {
    const fixture = await seed();
    const { intent, row, ledger } = await submit(fixture);
    const success = delivery('payment_intent.succeeded', intent);
    const returned = chargeFailure(intent, 'R02');
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });
    mocks.publish.mockRejectedValue(new Error('Event bus unavailable'));
    expect(await fixture.payments.processWebhookEvent(success)).toMatchObject({ success: true });
    const { ach_effects: pendingSuccess } = await row().first();
    expect(pendingSuccess).toMatchObject({ settled: expect.any(Object), applied: expect.any(Object) });

    expect(await fixture.payments.processWebhookEvent(returned)).toMatchObject({ success: true });
    expect(await row().first()).toMatchObject({ status: 'failed', ach_returned_at: expect.any(Date) });
    const { ach_effects: pendingReturn } = await row().first();
    expect(Object.keys(pendingReturn).sort()).toEqual(['returned', 'reversed']);
    const invoice = await db('invoices').where({ tenant: fixture.tenant, invoice_id: fixture.invoiceId }).first();
    expect(invoice.status).toBe('sent');
    const [payment, reversal] = await ledger();
    expect(Number(payment.amount)).toBe(10000);
    expect(Number(reversal.amount)).toBe(-10000);
    expect(reversal.metadata).toMatchObject({ reversed_payment_id: payment.payment_id });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail.mock.calls[0][0].text).toContain('Your bank returned the auto-pay debit');
    expect(mocks.publish.mock.calls.filter(([event]) => event.eventType === 'PAYMENT_RECORDED')).toHaveLength(1);
    expect(mocks.notifyTerminalStatus).not.toHaveBeenCalled();

    // Reconcile a returned attempt also if the previous implementation left success effects on its row.
    await row().update({ ach_effects: { ...pendingSuccess, ...pendingReturn } });
    mocks.publish.mockReset().mockResolvedValue(undefined);
    await fixture.autopay.reconcileStripeAchWork();
    expect(await fixture.payments.processWebhookEvent(success)).toMatchObject({ success: true });
    expect(await row().first()).toMatchObject({ status: 'failed', ach_effects: {} });
    expect(mocks.publish.mock.calls.map(([event]) => event.eventType)).toEqual(['PAYMENT_REVERSED', 'PAYMENT_FAILED']);
    expect(mocks.notifyTerminalStatus).not.toHaveBeenCalled();
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('rolls back posted accounting on an interrupted transition and replays settlement, reversal and notices', async () => {
    const fixture = await seed();
    const { intent, row, ledger } = await submit(fixture);
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });
    const success = delivery('payment_intent.succeeded', intent);
    mocks.afterPayment.mockRejectedValueOnce(new Error('Injected interruption after the AR write'));
    expect(await fixture.payments.processWebhookEvent(success)).toMatchObject({ success: false });
    expect(await ledger()).toEqual([]);
    expect(await row().first()).toMatchObject({ status: 'processing', ach_effects: {} });

    mocks.publish.mockRejectedValueOnce(new Error('Injected event bus outage'));
    expect(await fixture.payments.processWebhookEvent(success)).toMatchObject({ success: true });
    expect(await ledger()).toHaveLength(1);
    expect(await row().first()).toMatchObject({ status: 'succeeded', ach_effects: { settled: expect.any(Object), applied: expect.any(Object) } });
    await fixture.autopay.reconcileStripeAchWork();
    expect(await row().first()).toMatchObject({ ach_effects: {} });
    expect(await ledger()).toHaveLength(1);
    const recorded = mocks.publish.mock.calls.filter(([event]) => event.eventType === 'PAYMENT_RECORDED');
    expect(recorded).toHaveLength(2);
    expect(recorded[0][1]).toMatchObject({ eventId: recorded[1][1]?.eventId, strict: true });
    expect(mocks.publish.mock.calls.filter(([event]) => event.eventType === 'PAYMENT_APPLIED')).toHaveLength(1);
    expect(mocks.notifyTerminalStatus).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: fixture.invoiceId, newStatus: 'paid' }));

    mocks.provider.getAutopayCharge.mockResolvedValue({ id: 'ch_bank', payment_intent: intent.id, payment_method: fixture.paymentMethod,
      payment_method_details: { type: 'us_bank_account' } });
    const dispute = { ...delivery('charge.dispute.created', intent), autopayAttemptId: undefined,
      payload: { data: { object: { charge: 'ch_bank', payment_intent: intent.id, reason: 'debit_not_authorized', status: 'lost' } } } };
    mocks.afterReversal.mockRejectedValueOnce(new Error('Injected interruption after the AR reversal'));
    expect(await fixture.payments.processWebhookEvent(dispute)).toMatchObject({ success: false });
    expect(await ledger()).toHaveLength(1);
    expect(await row().first()).toMatchObject({ status: 'succeeded', ach_returned_at: null });

    mocks.sendEmail.mockResolvedValueOnce({ success: false, metadata: { definitelyNotSent: true } });
    expect(await fixture.payments.processWebhookEvent(dispute)).toMatchObject({ success: true });
    expect(await row().first()).toMatchObject({ status: 'failed', ach_effects: { returnNotice: expect.any(Object) } });
    await fixture.autopay.reconcileStripeAchWork();
    expect(await row().first()).toMatchObject({ ach_effects: {} });
    expect(await fixture.payments.processWebhookEvent(dispute)).toMatchObject({ success: true });
    expect((await ledger()).map(entry => Number(entry.amount))).toEqual([10000, -10000]);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(2);
    expect(mocks.sendEmail.mock.calls[0][0].headers).toEqual(mocks.sendEmail.mock.calls[1][0].headers);
    expect(mocks.publish.mock.calls.filter(([event]) => event.eventType === 'PAYMENT_REVERSED')).toHaveLength(1);
  });

  it('holds an ambiguous notice for review without sending it twice', async () => {
    const fixture = await seed();
    const { intent, row } = await submit(fixture);
    mocks.sendEmail.mockRejectedValueOnce(new Error('Connection dropped after message handoff'));
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'requires_payment_method', last_payment_error: { code: 'insufficient_funds' } });
    const failed = delivery('payment_intent.payment_failed', intent);
    expect(await fixture.payments.processWebhookEvent(failed)).toMatchObject({ success: true });
    const { ach_effects } = await row().first();
    expect(ach_effects.failureNotice.claimedAt).toBeTruthy();
    ach_effects.failureNotice.claimedAt = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    await row().update({ ach_effects });
    await fixture.autopay.reconcileStripeAchWork();
    expect(await row().first()).toMatchObject({ ach_review_at: expect.any(Date) });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('recovers delivery from the email log after handoff was accepted but the dispatcher stopped', async () => {
    const fixture = await seed();
    const { intent, row } = await submit(fixture);
    mocks.sendEmail.mockImplementationOnce(async (notice) => {
      await db('email_sending_logs').insert({ tenant: fixture.tenant, provider_id: 'fixture', provider_type: 'smtp',
        from_address: 'sender@example.test', to_addresses: JSON.stringify([notice.to]), status: 'sent',
        rfc_message_id: notice.headers['Message-ID'], sent_at: new Date() });
      throw new Error('Dispatcher no longer has the send result');
    });
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'requires_payment_method', last_payment_error: { code: 'insufficient_funds' } });
    expect(await fixture.payments.processWebhookEvent(delivery('payment_intent.payment_failed', intent))).toMatchObject({ success: true });
    expect(await row().first()).toMatchObject({ ach_effects: { failureNotice: expect.any(Object) } });
    await fixture.autopay.reconcileStripeAchWork();
    expect(await row().first()).toMatchObject({ ach_effects: {} });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  async function scheduleDebit(fixture: Awaited<ReturnType<typeof seed>>) {
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    const intent = intentFor(fixture, scheduled.attemptId);
    mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: intent.id });
    mocks.provider.getAutopayIntent.mockResolvedValue(intent);
    return { attemptId: scheduled.attemptId, intent };
  }

  const attemptRow = (tenant: string, attemptId: string) =>
    db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first();

  function insertLink(fixture: Awaited<ReturnType<typeof seed>>, status: string, fields: Record<string, unknown> = {}) {
    const linkId = randomUUID();
    return db('invoice_payment_links').insert({ tenant: fixture.tenant, link_id: linkId, invoice_id: fixture.invoiceId,
      provider_type: 'stripe', external_link_id: `creating:${linkId}`, url: '', amount: 10000, currency: 'USD', status,
      expires_at: new Date(Date.now() + 3_600_000), ...fields });
  }

  const holds: Array<[string, (fixture: Awaited<ReturnType<typeof seed>>) => Promise<unknown>]> = [
    ['an unreconciled refund', (fixture) => db('payment_webhook_events').insert({ tenant: fixture.tenant, provider_type: 'stripe',
      external_event_id: `evt_${randomUUID()}`, event_type: 'charge.refunded', event_data: {}, invoice_id: fixture.invoiceId,
      processed: false, processing_status: 'failed', processing_error: 'stripe_refund_reconciliation_required' })],
    ['a Checkout reservation', (fixture) => insertLink(fixture, 'checkout_creating')],
    ['a legacy Checkout reservation', (fixture) => insertLink(fixture, 'creating')],
  ];

  describe.each(holds)('collection held by %s', (_name, hold) => {
    it.each(['before the attempt runs', 'after the pre-check'])('stops the debit when it appears %s', async (when) => {
      const fixture = await seed();
      const { attemptId } = await scheduleDebit(fixture);
      if (when === 'after the pre-check') {
        mocks.provider.hasUsableBankMandate.mockImplementationOnce(async () => { await hold(fixture); return true; });
      } else await hold(fixture);
      expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled', reason: 'not_direct_owner' });
      expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
      expect(await attemptRow(fixture.tenant, attemptId)).toMatchObject({ status: 'cancelled', stripe_submission_started_at: null });
    });
  });

  it.each(['provider-error', 'algapay-collection-conflict'])('treats owner none with %s as a hold', async (reason) => {
    const fixture = await seed();
    const { attemptId } = await scheduleDebit(fixture);
    mocks.owner = 'none';
    mocks.ownerReason = reason;
    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled', reason: 'not_direct_owner' });
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
  });

  it('resumes a reserved, unsubmitted debit exactly once', async () => {
    const fixture = await seed();
    const { attemptId } = await scheduleDebit(fixture);
    await db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId })
      .update({ status: 'processing', is_ach: true });
    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  // Finalization leaves this behind when AlgaPay publication waits for automatic credit.
  async function holdForCredit(fixture: Awaited<ReturnType<typeof seed>>) {
    const { tenant, clientId, invoiceId } = fixture;
    const [connectionId, mappingId, delegationId, commandId, actorId, transactionId] = Array.from({ length: 6 }, () => randomUUID());
    await db('users').insert({ tenant, user_id: actorId, username: actorId, email: `${actorId}@example.test`,
      hashed_password: 'unused', user_type: 'internal' });
    await db('invoice_charges').insert({ tenant, invoice_id: invoiceId, description: 'Service', quantity: 1,
      unit_price: 10000, total_price: 10000, net_amount: 10000, tax_rate: 0, is_manual: true });
    await db('transactions').insert({ tenant, transaction_id: transactionId, client_id: clientId, amount: 1000,
      type: 'credit_issuance', status: 'completed', currency_code: 'USD' });
    await db('credit_tracking').insert({ tenant, credit_id: randomUUID(), client_id: clientId, transaction_id: transactionId,
      amount: 1000, remaining_amount: 1000, currency_code: 'USD', is_expired: false });
    await db('algapay_connections').insert({ tenant, connection_id: connectionId, installation_ref: 'install', tenant_ref: tenant, status: 'ready' });
    await db('algapay_merchant_mappings').insert({ tenant, connection_id: connectionId, mapping_id: mappingId, merchant_ref: 'merchant', provider: 'stripe' });
    await db('algapay_invoice_delegations').insert({ tenant, connection_id: connectionId, delegation_id: delegationId,
      invoice_id: invoiceId, mapping_id: mappingId, merchant_ref: 'merchant', provider: 'stripe' });
    await db('algapay_command_outbox').insert({ tenant, connection_id: connectionId, command_id: commandId, delegation_id: delegationId,
      operation: 'payment_request.publish', idempotency_key: commandId, status: 'held_for_credit', next_attempt_at: new Date(),
      payload: { invoice_id: invoiceId, credit_actor_user_id: actorId, credit_finalized_at: new Date().toISOString() } });
    // Finalization writes the hold, after any enrollment recovery may release the invoice to.
    await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ finalized_at: db.fn.now() });
    let clock = Date.now();
    return {
      recover: () => recoverAlgaPayInvoiceCredit(db, tenant, new Date(clock += 120_000)),
      command: () => db('algapay_command_outbox').where({ tenant, command_id: commandId }).first(),
      allocations: async () => (await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).map((row) => Number(row.amount)),
    };
  }

  it('reserves and submits no debit while the invoice is held for credit, then debits the net amount', async () => {
    const fixture = await seed();
    const { attemptId, intent } = await scheduleDebit(fixture);
    const hold = await holdForCredit(fixture);
    await expect(fixture.autopay.executeAttempt(attemptId)).rejects.toThrow('credit resolution is still pending');
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(await attemptRow(fixture.tenant, attemptId))
      .toMatchObject({ status: 'scheduled', is_ach: false, stripe_submission_started_at: null });

    await hold.recover();
    expect(await hold.allocations()).toEqual([1000]);
    expect(await hold.command()).toMatchObject({ status: 'cancelled', last_error_code: 'direct_collection_before_publish' });
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, amount: 9000 });
    await fixture.autopay.executeAttempt(attemptId);
    await fixture.autopay.executeAttempt(attemptId);
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
    expect(mocks.provider.chargeSavedPaymentMethod.mock.calls[0][0]).toMatchObject({ amount: 9000 });
  });

  it('keeps credit off a submitted debit, and the debit out of card recovery, until its outcome is recorded', async () => {
    const fixture = await seed();
    const { attemptId, intent } = await submit(fixture);
    const submitted = await attemptRow(fixture.tenant, attemptId);
    const hold = await holdForCredit(fixture);

    await hold.recover();
    await fixture.autopay.finishAutopayWithFallback(fixture.invoiceId, attemptId, 'fallback');
    await fixture.autopay.executeAttempt(attemptId);
    expect(await hold.command()).toMatchObject({ status: 'held_for_credit', last_error_code: 'automatic_credit_resolution_failed' });
    expect(await hold.allocations()).toEqual([]);
    expect(await attemptRow(fixture.tenant, attemptId)).toMatchObject({ status: 'processing', submission_pending: null,
      payment_intent_id: intent.id, stripe_submission_started_at: submitted.stripe_submission_started_at });
    expect(mocks.provider.retrieveAttemptPaymentIntent).not.toHaveBeenCalled();
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);

    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'requires_payment_method',
      last_payment_error: { code: 'insufficient_funds' } });
    await fixture.payments.processWebhookEvent(delivery('payment_intent.payment_failed', intent));
    await hold.recover();
    expect(await hold.allocations()).toEqual([1000]);
    expect(await hold.command()).not.toMatchObject({ status: 'held_for_credit' });
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  async function addSecondBankAccount(fixture: Awaited<ReturnType<typeof seed>>) {
    const methodId = randomUUID();
    await db('payment_methods').insert({ tenant: fixture.tenant, client_id: fixture.clientId, billing_profile_id: fixture.billingProfileId,
      payment_method_id: methodId, type: 'bank_account', last4: '5678', provider_type: 'stripe', external_customer_id: fixture.customer,
      external_payment_method_id: 'pm_secondbank', bank_name: 'Second bank fixture', bank_account_type: 'checking',
      bank_verification_status: 'verified', stripe_setup_intent_id: 'seti_second', stripe_mandate_id: 'mandate_second',
      mandate_acceptance_type: 'online', mandate_accepted_at: new Date(), status: 'active' });
    const enroll = () => fixture.autopay.enroll(fixture.billingProfileId, methodId, { userId: null, source: 'msp', consentTextVersion: '1' });
    return { methodId, enroll };
  }

  const reserveDebit = (tenant: string, attemptId: string) =>
    db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).update({ status: 'processing', is_ach: true });

  it.each(['executeAttempt', 'reconcileAttempt'] as const)(
    'moves a reserved, unsubmitted debit to the newly enrolled account through %s', async (resume) => {
      const fixture = await seed();
      const { attemptId, intent } = await scheduleDebit(fixture);
      await reserveDebit(fixture.tenant, attemptId);
      const second = await addSecondBankAccount(fixture);
      await second.enroll();
      mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, payment_method: 'pm_secondbank' });

      await fixture.autopay[resume](attemptId);
      await fixture.autopay[resume](attemptId);

      expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
      expect(mocks.provider.chargeSavedPaymentMethod.mock.calls[0][0])
        .toMatchObject({ paymentMethodId: 'pm_secondbank', achMandateId: 'mandate_second' });
      expect(await attemptRow(fixture.tenant, attemptId)).toMatchObject({ status: 'processing',
        payment_method_id: second.methodId, stripe_submission_started_at: expect.any(Date) });
    });

  it('keeps a submitted debit on its original account after enrollment changes', async () => {
    const fixture = await seed();
    const { attemptId } = await submit(fixture);
    await (await addSecondBankAccount(fixture)).enroll();

    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
    expect(await fixture.autopay.reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved', durablePending: true });

    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
    expect(await attemptRow(fixture.tenant, attemptId))
      .toMatchObject({ status: 'processing', payment_method_id: fixture.methodId });
    await expect(fixture.payments.getOrCreatePaymentLink(fixture.invoiceId)).rejects.toMatchObject({ code: 'payment_pending' });
  });

  it('abandons a reserved debit when the newly enrolled account already failed on this invoice', async () => {
    const fixture = await seed();
    const { attemptId } = await scheduleDebit(fixture);
    await reserveDebit(fixture.tenant, attemptId);
    const second = await addSecondBankAccount(fixture);
    await db('invoice_autopay_attempts').insert({ tenant: fixture.tenant, attempt_id: randomUUID(), invoice_id: fixture.invoiceId,
      billing_profile_id: fixture.billingProfileId, payment_method_id: second.methodId, attempt_number: 1, scheduled_for: new Date(),
      status: 'failed', is_ach: true, amount: 10000, currency: 'USD', provider_type: 'stripe', idempotency_key: randomUUID() });
    await second.enroll();

    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled', reason: 'no_chargeable_method' });

    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(await attemptRow(fixture.tenant, attemptId))
      .toMatchObject({ status: 'cancelled', payment_method_id: fixture.methodId, stripe_submission_started_at: null });
    mocks.realCheckoutOwner = true;
    stubGuardedCheckout(fixture);
    await expect(fixture.payments.getOrCreatePaymentLink(fixture.invoiceId, { verifyCollection: true }))
      .resolves.toMatchObject({ url: 'https://checkout.example.test/session' });
  });

  it('does not submit when the attempt is rebound to another account before submission', async () => {
    const fixture = await seed();
    const { attemptId } = await scheduleDebit(fixture);
    const second = await addSecondBankAccount(fixture);
    // Another worker moves the reservation while this one still holds the first account.
    const cleanup = vi.spyOn(PaymentService.prototype, 'clearCheckoutBeforeAch').mockImplementationOnce(async () => {
      await db('invoice_autopay_attempts').where({ tenant: fixture.tenant, attempt_id: attemptId })
        .update({ payment_method_id: second.methodId });
      return true;
    });

    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled' });

    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    cleanup.mockRestore();
  });

  it.each(['cancelled', 'active'])('blocks the debit while a %s replaced session may still be open', async (status) => {
    const fixture = await seed();
    const { attemptId } = await scheduleDebit(fixture);
    await insertLink(fixture, status, { external_link_id: 'cs_open', metadata: status === 'cancelled' ? { replaced: true } : {} });
    mocks.provider.expirePaymentLink.mockRejectedValue(new Error('Stripe unavailable'));
    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled' });
    expect(mocks.provider.expirePaymentLink).toHaveBeenCalledWith('cs_open');
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
  });

  it('debits once a replaced session is confirmed expired', async () => {
    const fixture = await seed();
    const { attemptId } = await scheduleDebit(fixture);
    await insertLink(fixture, 'cancelled', { external_link_id: 'cs_replaced', metadata: { replaced: true } });
    expect(await fixture.autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
    expect(mocks.provider.expirePaymentLink).toHaveBeenCalledWith('cs_replaced');
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  function stubGuardedCheckout(fixture: Awaited<ReturnType<typeof seed>>) {
    const sessionId = `cs_${randomUUID()}`;
    let linkId = '';
    mocks.provider.createPaymentLink.mockImplementation(async (request) => {
      linkId = (await request.reserveCheckout?.()) ?? '';
      const url = 'https://checkout.example.test/session';
      await db('invoice_payment_links').where({ tenant: fixture.tenant, link_id: linkId })
        .update({ external_link_id: sessionId, url, status: 'active', metadata: { collection_guarded: true } });
      return { paymentLinkId: linkId, externalLinkId: sessionId, url, provider: 'stripe' };
    });
    mocks.provider.getPaymentLinkStatus.mockImplementation(async () => ({
      paymentId: sessionId, status: 'pending', amount: 10000, currency: 'USD',
      checkout: { sessionId, status: 'open', paymentStatus: 'unpaid',
        metadata: { tenant_id: fixture.tenant, invoice_id: fixture.invoiceId, payment_link_id: linkId } },
    }));
  }

  // A row lock held around link creation would hang reserveCheckout here.
  it.each([true, false])('creates a Checkout link with collection enforcement on (explicit=%s)', async (explicit) => {
    const fixture = await seed();
    mocks.realCheckoutOwner = true;
    mocks.algaPay = !explicit;
    stubGuardedCheckout(fixture);
    await expect(fixture.payments.getOrCreatePaymentLink(fixture.invoiceId, explicit ? { verifyCollection: true } : undefined))
      .resolves.toMatchObject({ url: 'https://checkout.example.test/session' });
  }, 30_000);

  it.each([true, false])('blocks Checkout and card collection while a bank debit is pending (enforcement=%s)', async (enforced) => {
    const fixture = await seed();
    const { row } = await submit(fixture);
    await row().update({ updated_at: new Date(Date.now() - 96 * 60 * 60 * 1000) });
    mocks.realCheckoutOwner = true;
    mocks.algaPay = enforced;
    await expect(fixture.payments.getOrCreatePaymentLink(fixture.invoiceId, enforced ? { verifyCollection: true } : undefined))
      .rejects.toMatchObject({ code: 'payment_pending' });
    expect(mocks.provider.createPaymentLink).not.toHaveBeenCalled();

    // A card attempt cannot sit beside the pending debit, so card collection has nothing to run.
    await expect(db('invoice_autopay_attempts').insert({ tenant: fixture.tenant, attempt_id: randomUUID(),
      invoice_id: fixture.invoiceId, billing_profile_id: fixture.billingProfileId, payment_method_id: fixture.methodId,
      attempt_number: 2, scheduled_for: new Date(), status: 'scheduled', amount: 10000, currency: 'USD',
      provider_type: 'stripe', idempotency_key: randomUUID() })).rejects.toThrow('invoice_autopay_one_open_per_invoice');
    expect(mocks.provider.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  it('applies a refund held before the bank debit settled, from its minimized event', async () => {
    const fixture = await seed();
    const { intent, ledger } = await submit(fixture);
    const { StripePaymentProvider } = await vi.importActual<typeof import('../../lib/payments/StripePaymentProvider')>(
      '../../lib/payments/StripePaymentProvider');
    const parser = new StripePaymentProvider(fixture.tenant);
    mocks.provider.parseWebhookEvent.mockImplementation((payload: string) => parser.parseWebhookEvent(payload));
    mocks.algaPay = true;
    const refund = parser.parseWebhookEvent(JSON.stringify({ id: `evt_${randomUUID()}`, type: 'charge.refunded', data: { object: {
      id: 'ch_bank', payment_intent: intent.id, amount_refunded: 2500, refunded: false, currency: 'usd',
      metadata: { tenant_id: fixture.tenant, invoice_id: fixture.invoiceId },
      billing_details: { name: 'Account holder' }, payment_method_details: { type: 'us_bank_account' },
    } } }));
    expect(await fixture.payments.processWebhookEvent(refund)).toMatchObject({ success: false });
    const stored = await db('payment_webhook_events').where({ tenant: fixture.tenant, external_event_id: refund.eventId }).first();
    expect(JSON.stringify(stored.event_data)).not.toContain('Account holder');

    mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });
    expect(await fixture.payments.processWebhookEvent(delivery('payment_intent.succeeded', intent))).toMatchObject({ success: true });
    expect((await ledger()).map(entry => Number(entry.amount))).toEqual([10000, -2500]);
    expect(await db('payment_webhook_events').where({ tenant: fixture.tenant, external_event_id: refund.eventId }).first())
      .toMatchObject({ processed: true });
  });

  describe('repeat partial refunds with AlgaPay off', () => {
    const CAPTURED = 125_000;

    async function parser(tenant: string) {
      const { StripePaymentProvider } = await vi.importActual<typeof import('../../lib/payments/StripePaymentProvider')>(
        '../../lib/payments/StripePaymentProvider');
      return new StripePaymentProvider(tenant);
    }

    /** A settled $1,250 Stripe payment, landed by card webhook or by the bank debit path. */
    async function paid(method: 'card' | 'ach') {
      const fixture = await seed();
      const { tenant, invoiceId } = fixture;
      await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ total_amount: CAPTURED });
      const stripe = await parser(tenant);
      let intentId = `pi_card_${randomUUID()}`;
      let settle: () => Promise<unknown>;
      let returnDebit: (() => Promise<unknown>) | undefined;
      if (method === 'card') {
        const settlement = stripe.parseWebhookEvent(JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment_intent.succeeded',
          data: { object: { id: intentId, amount: CAPTURED, currency: 'usd', metadata: { tenant_id: tenant, invoice_id: invoiceId } } } }));
        settle = () => fixture.payments.processWebhookEvent(settlement);
      } else {
        await fixture.enroll();
        const scheduled = await fixture.autopay.prepareInvoiceAutopay(invoiceId);
        if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
        const intent = { ...intentFor(fixture, scheduled.attemptId), amount: CAPTURED };
        intentId = intent.id;
        mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: intent.id });
        mocks.provider.getAutopayIntent.mockResolvedValue(intent);
        await fixture.autopay.executeAttempt(scheduled.attemptId);
        settle = () => {
          mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: CAPTURED });
          return fixture.payments.processWebhookEvent(delivery('payment_intent.succeeded', intent));
        };
        returnDebit = () => {
          mocks.provider.getAutopayIntent.mockResolvedValue({ ...intent, status: 'requires_payment_method' });
          return fixture.payments.processWebhookEvent(chargeFailure(intent, 'R02'));
        };
      }
      const refundEvent = (cumulative: number, eventId = `evt_${randomUUID()}`) => stripe.parseWebhookEvent(JSON.stringify({
        id: eventId, type: 'charge.refunded', data: { object: {
          id: 'ch_refund', payment_intent: intentId, amount_refunded: cumulative, refunded: cumulative === CAPTURED,
          currency: 'usd', metadata: { tenant_id: tenant, invoice_id: invoiceId },
        } },
      }));
      const deliver = async (event: PaymentWebhookEvent) => {
        const result = await fixture.payments.processWebhookEvent(event);
        expect(result).toMatchObject({ success: true });
        return result;
      };
      const ledger = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId });
      const refunds = async () => (await ledger().where({ payment_method: 'stripe_refund' }))
        .map(row => -Number(row.amount)).sort((a, b) => a - b);
      const netPaid = async () => (await ledger()).reduce((sum, row) => sum + Number(row.amount), 0);
      const status = async () => (await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).status;
      return { ...fixture, intentId, settle, returnDebit, refundEvent, deliver, ledger, refunds, netPaid, status };
    }

    async function settled(method: 'card' | 'ach') {
      const payment = await paid(method);
      expect(await payment.settle()).toMatchObject({ success: true });
      expect(await payment.netPaid()).toBe(CAPTURED);
      return payment;
    }

    it.each(['card', 'ach'] as const)('records only the new amount of a second %s refund', async (method) => {
      const payment = await settled(method);
      await payment.deliver(payment.refundEvent(10_000));
      expect(await payment.status()).toBe('partially_applied');
      await payment.deliver(payment.refundEvent(CAPTURED));

      expect(await payment.refunds()).toEqual([10_000, 115_000]);
      expect(await payment.netPaid()).toBe(0);
      expect(await payment.status()).toBe('sent');
      const transactions = await db('transactions').where({ tenant: payment.tenant, invoice_id: payment.invoiceId })
        .whereIn('type', ['refund_partial', 'refund_full']);
      expect(transactions.map(row => -Number(row.amount)).sort((a, b) => a - b)).toEqual([10_000, 115_000]);
      const published = mocks.publish.mock.calls.map(([event]) => event as unknown as { eventType: string; payload: { amount: unknown } })
        .filter(event => event.eventType === 'PAYMENT_REFUNDED');
      expect(published.map(event => Number(event.payload.amount))).toEqual([10_000, 115_000]);
    });

    it('records a single full refund once', async () => {
      const payment = await settled('card');
      await payment.deliver(payment.refundEvent(CAPTURED));
      expect(await payment.refunds()).toEqual([CAPTURED]);
      expect(await payment.status()).toBe('sent');
    });

    it('stays correct across several refunds, redelivery and reordering', async () => {
      const payment = await settled('card');
      const first = payment.refundEvent(10_000);
      await payment.deliver(first);
      await payment.deliver(payment.refundEvent(30_000));
      // Higher snapshot first, then the older lower one.
      const latest = payment.refundEvent(90_000);
      await payment.deliver(latest);
      await payment.deliver(payment.refundEvent(60_000));
      expect(await payment.refunds()).toEqual([10_000, 20_000, 60_000]);

      await payment.deliver(latest);
      // The ledger row committed but the event was never marked processed.
      for (const event of [first, latest]) {
        await db('payment_webhook_events').where({ tenant: payment.tenant, external_event_id: event.eventId })
          .update({ processed: false, processing_status: 'processing' });
        await payment.deliver(event);
      }
      await payment.deliver(payment.refundEvent(90_000));
      expect(await payment.refunds()).toEqual([10_000, 20_000, 60_000]);

      await payment.deliver(payment.refundEvent(CAPTURED));
      expect(await payment.refunds()).toEqual([10_000, 20_000, 35_000, 60_000]);
    });

    it('keeps later refunds unguarded, leaving Checkout and AlgaPay delegation alone', async () => {
      const payment = await settled('card');
      const { tenant, invoiceId } = payment;
      await insertLink(payment, 'active', { external_link_id: 'cs_untouched' });
      const connectionId = randomUUID();
      const mappingId = randomUUID();
      await db('algapay_connections').insert({ tenant, connection_id: connectionId, installation_ref: connectionId,
        tenant_ref: tenant, status: 'ready' });
      await db('algapay_merchant_mappings').insert({ tenant, connection_id: connectionId, mapping_id: mappingId,
        merchant_ref: mappingId, provider: 'stripe' });
      await db('algapay_invoice_delegations').insert({ tenant, connection_id: connectionId, mapping_id: mappingId,
        delegation_id: randomUUID(), invoice_id: invoiceId, merchant_ref: mappingId, provider: 'stripe', state: 'open',
        remote_request_id: 'request_fixture', revision: 1, effective_amount_minor: CAPTURED,
        authority_expires_at: new Date(Date.now() + 3_600_000) });
      const delegation = () => db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).first();
      const before = await delegation();

      await payment.deliver(payment.refundEvent(10_000));
      await payment.deliver(payment.refundEvent(30_000));

      expect(await payment.refunds()).toEqual([10_000, 20_000]);
      expect((await payment.ledger().where({ payment_method: 'stripe_refund' })).map(row => row.metadata))
        .toEqual([expect.objectContaining({ collection_guarded: false }), expect.objectContaining({ collection_guarded: false })]);
      expect(await db('invoice_payment_links').where({ tenant, invoice_id: invoiceId }).first()).toMatchObject({ status: 'active' });
      expect(await delegation()).toEqual(before);
      expect(await db('algapay_command_outbox').where({ tenant })).toEqual([]);
      expect(mocks.provider.expirePaymentLink).not.toHaveBeenCalled();
    });

    it('counts an older refund row that has no event id', async () => {
      const payment = await settled('card');
      await db('invoice_payments').insert({ tenant: payment.tenant, invoice_id: payment.invoiceId, amount: -10_000,
        payment_method: 'stripe_refund', reference_number: payment.intentId, status: 'refunded' });
      await payment.deliver(payment.refundEvent(30_000));
      expect(await payment.refunds()).toEqual([10_000, 20_000]);
    });

    it.each([[0, [] as number[]], [10_000, [10_000]]])(
      'does not take a returned bank debit below zero (refunded before the return: %s)', async (earlier, expected) => {
      const payment = await settled('ach');
      if (earlier) await payment.deliver(payment.refundEvent(earlier));
      expect(await payment.returnDebit!()).toMatchObject({ success: true });
      expect(await payment.netPaid()).toBe(0);

      await payment.deliver(payment.refundEvent(CAPTURED));

      expect(await payment.refunds()).toEqual(expected);
      expect(await payment.netPaid()).toBe(0);
      expect(await payment.status()).toBe('sent');
    });

    it('clamps a refund to what other offsets left of the payment', async () => {
      const payment = await settled('card');
      const original = await payment.ledger().where({ payment_method: 'stripe' }).first();
      await db('invoice_payments').insert({ tenant: payment.tenant, invoice_id: payment.invoiceId, amount: -100_000,
        payment_method: 'stripe', reference_number: 'reversal_fixture', status: 'reversed',
        metadata: { reversed_payment_id: original.payment_id } });
      await payment.deliver(payment.refundEvent(40_000));
      expect(await payment.refunds()).toEqual([25_000]);
      expect(await payment.netPaid()).toBe(0);
    });

    it('still posts a refund that arrives before its payment, without a hold', async () => {
      const payment = await paid('card');
      const early = payment.refundEvent(10_000);
      await payment.deliver(early);
      expect(await payment.refunds()).toEqual([10_000]);
      expect(await db('payment_webhook_events').where({ tenant: payment.tenant, external_event_id: early.eventId }).first())
        .toMatchObject({ processed: true, processing_error: null });
    });

    it('keeps the total right when AlgaPay is turned on afterwards', async () => {
      const payment = await settled('card');
      const unguarded = payment.refundEvent(10_000);
      await payment.deliver(unguarded);

      mocks.algaPay = true;
      await payment.deliver(payment.refundEvent(40_000));
      await db('payment_webhook_events').where({ tenant: payment.tenant, external_event_id: unguarded.eventId })
        .update({ processed: false });
      await payment.deliver(unguarded);
      expect(await payment.refunds()).toEqual([10_000, 30_000]);

      // The guarded row pins the payment after the flag is turned off again.
      mocks.algaPay = false;
      await payment.deliver(payment.refundEvent(CAPTURED));
      expect(await payment.refunds()).toEqual([10_000, 30_000, 85_000]);
      const guarded = (await payment.ledger().where({ payment_method: 'stripe_refund' }))
        .filter(row => row.metadata?.collection_guarded === undefined);
      expect(guarded.map(row => -Number(row.amount)).sort((a, b) => a - b)).toEqual([30_000, 85_000]);
    });
  });

});
