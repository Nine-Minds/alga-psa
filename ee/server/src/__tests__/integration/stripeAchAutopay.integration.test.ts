import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import type { PaymentWebhookEvent } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  publish: vi.fn(async (_event: { eventType: string }, _options?: { eventId?: string; strict?: boolean }) => undefined),
  recipient: null as string | null,
  sendEmail: vi.fn(),
  afterPayment: vi.fn(),
  afterReversal: vi.fn(),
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
  resolveInvoiceBillingRecipient: async () => ({ recipientEmail: mocks.recipient }),
}));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: async () => ({ sendEmail: mocks.sendEmail }) }));
vi.mock('@alga-psa/billing/lib/payments/invoicePaymentUrls', () => ({
  buildDurablePaymentUrl: async () => 'https://billing.example.test/pay/fixture',
  buildPortalInvoiceUrl: async () => null,
}));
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
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.recipient = null;
    mocks.sendEmail.mockReset().mockResolvedValue({ success: true });
    mocks.publish.mockReset().mockResolvedValue(undefined);
    mocks.afterPayment.mockReset();
    mocks.afterReversal.mockReset();
  });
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

  async function submit(fixture: Awaited<ReturnType<typeof seed>>) {
    await fixture.enroll();
    const scheduled = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
    if (!('attemptId' in scheduled)) throw new Error('Expected scheduled debit');
    const { attemptId } = scheduled;
    const intent = intentFor(fixture, attemptId);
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
      mocks.provider.retrieveAttemptPaymentIntent.mockResolvedValue(null);
      await fixture.autopay.reconcileStripeAchWork();
      expect(await row().first()).toMatchObject({ status, ach_review_at: expect.any(Date) });
      await expect(fixture.payments.getOrCreatePaymentLink(fixture.invoiceId)).rejects.toMatchObject({ code: 'payment_pending' });
      const intent = intentFor(fixture, attemptId);
      mocks.provider.retrieveAttemptPaymentIntent.mockResolvedValue({ ...intent, status: 'succeeded', amount_received: intent.amount });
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
    mocks.recipient = 'billing@example.test';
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

  it('rolls back posted accounting on an interrupted transition and replays settlement, reversal and notices', async () => {
    const fixture = await seed();
    const { intent, row, ledger } = await submit(fixture);
    mocks.recipient = 'billing@example.test';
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
    mocks.recipient = 'billing@example.test';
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
    mocks.recipient = 'billing@example.test';
    mocks.sendEmail.mockImplementationOnce(async (notice) => {
      await db('email_sending_logs').insert({ tenant: fixture.tenant, provider_id: 'fixture', provider_type: 'smtp',
        from_address: 'sender@example.test', to_addresses: JSON.stringify([mocks.recipient]), status: 'sent',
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

});
