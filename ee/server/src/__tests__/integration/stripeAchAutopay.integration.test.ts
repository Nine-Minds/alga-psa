import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import type { PaymentWebhookEvent } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  publish: vi.fn(async (_event: { eventType: string }) => undefined),
  provider: {
    providerType: 'stripe',
    capabilities: () => ({ supportedCurrencies: ['USD', 'EUR'] }),
    hasUsableBankMandate: vi.fn(async () => true),
    chargeSavedPaymentMethod: vi.fn(),
    retrieveAttemptPaymentIntent: vi.fn(),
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
vi.mock('../../lib/payments/StripePaymentProvider', () => ({ createStripePaymentProvider: () => mocks.provider }));
vi.mock('../../lib/payments/stripeWebhookEvents', () => ({ reconcileStripeWebhookEvents: async () => true }));
vi.mock('../../lib/temporal/invoiceAutopay', () => ({
  signalInvoiceAutopay: vi.fn(), signalProfileAutopayChanged: vi.fn(), startInvoiceAutopay: vi.fn(),
}));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', () => ({
  resolveInvoiceCollectionOwner: async () => ({ owner: 'direct' }),
  ownerPermitsDirectAutopay: (owner: string) => owner === 'direct',
}));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({
  resolveInvoiceBillingRecipient: async () => ({ recipientEmail: null }),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal: () => Promise<typeof import('@alga-psa/event-bus/publishers')>) => ({
  ...await importOriginal(),
  publishWorkflowEvent: mocks.publish,
}));

import { AutopayService } from '../../lib/payments/AutopayService';
import { SavedPaymentMethodService } from '../../lib/payments/SavedPaymentMethodService';
import { PaymentService } from '../../lib/payments/PaymentService';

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
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'ACH test', default_currency_code: clientCurrency });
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

describe('direct Stripe ACH settlement with isolated Postgres', () => {
  beforeAll(async () => { mocks.db = db = await createTestDbConnection({ runSeeds: false }); }, 590_000);
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => { await db?.destroy(); });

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
    mocks.provider.retrieveAttemptPaymentIntent.mockResolvedValue(null);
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
  });

});
