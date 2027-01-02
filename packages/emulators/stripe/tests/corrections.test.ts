import type Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, startPaymentsHarness, type PaymentsHarness } from './helpers/payments';

let h: PaymentsHarness;
beforeAll(async () => { h = await startPaymentsHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const connected = { stripeAccount: ACCOUNT };
const charge = (params: Record<string, unknown> = {}) =>
  h.seed('charge', { account: ACCOUNT, amount: 10_000, ...params });
/** AlgaPay's raw query strings. */
/** `null` reads on the platform. */
const read = async (path: string, account: string | null = ACCOUNT) => {
  const response = await h.raw('GET', path, { account: account ?? undefined });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body;
};
const balanceTransaction = (id: unknown) => read(`/v1/balance_transactions/${id as string}`);

describe('charge reads', () => {
  it('reads a card charge with and without expansion', async () => {
    const seeded = await charge({ applicationFeeAmount: 500, metadata: { alga_pay_attempt_id: 'att_1' } });
    expect(seeded.id).toMatch(/^ch_/);

    const plain = await h.stripe.charges.retrieve(seeded.id, {}, connected);
    expect(plain).toMatchObject({
      object: 'charge', status: 'succeeded', paid: true, captured: true, amount: 10_000, amount_captured: 10_000,
      amount_refunded: 0, refunded: false, disputed: false, application_fee_amount: 500,
      failure_code: null, failure_message: null, failure_balance_transaction: null,
      outcome: { type: 'authorized' }, payment_method_details: { type: 'card', card: { last4: '4242' } },
      metadata: { alga_pay_attempt_id: 'att_1' }, livemode: false,
    });
    expect(plain.application_fee).toMatch(/^fee_/);
    expect(plain.payment_intent).toMatch(/^pi_/);
    expect(plain.balance_transaction).toMatch(/^txn_/);
    expect(plain).not.toHaveProperty('refunds');
    expect(plain).not.toHaveProperty('account');
    expect(await h.state('payment-intents')).toEqual([]);
    expect(h.received).toEqual([]);

    await h.action('create-refund', { chargeId: seeded.id, amount: 1000 });
    await h.action('create-refund', { chargeId: seeded.id, amount: 2000 });
    const expanded = await read(
      `/v1/charges/${seeded.id}?expand[]=balance_transaction&expand[]=failure_balance_transaction&expand[]=refunds.data.balance_transaction`,
    );
    expect(expanded.balance_transaction).toMatchObject({ object: 'balance_transaction', amount: 10_000 });
    expect(expanded.application_fee).toBe(plain.application_fee);
    expect(expanded.refunds).toMatchObject({ object: 'list', has_more: false, url: `/v1/charges/${seeded.id}/refunds` });
    expect(expanded.refunds.data.map((r: Stripe.Refund) => r.amount)).toEqual([2000, 1000]);
    expect(expanded.refunds.data[0].balance_transaction).toMatchObject({ amount: -2000 });

    const listed = await read(`/v1/charges/${seeded.id}?expand[0]=refunds`);
    expect(typeof listed.refunds.data[0].balance_transaction).toBe('string');
  });

  it('uses py_ for ACH and accepts id overrides', async () => {
    const ach = await charge({ method: 'us_bank_account' });
    expect(ach.id).toMatch(/^py_/);
    expect(ach.payment_method_details).toMatchObject({ type: 'us_bank_account', us_bank_account: { last4: '6789' } });

    const named = await charge({
      id: 'ch_named', paymentIntentId: 'pi_named', applicationFeeId: 'fee_named', applicationFeeAmount: 100,
      created: 1_700_000_000, currency: 'EUR',
    });
    expect(named).toMatchObject({
      id: 'ch_named', payment_intent: 'pi_named', application_fee: 'fee_named', created: 1_700_000_000, currency: 'eur',
    });
  });

  it('copies the details of a saved method and customer', async () => {
    await h.seed('customer', { id: 'cus_payer', email: 'payer@example.test', account: ACCOUNT });
    await h.seed('payment-method', { id: 'pm_saved', account: ACCOUNT, type: 'card', card: { last4: '1881' } });
    const seeded = await charge({ customer: 'cus_payer', paymentMethod: 'pm_saved' });
    expect(seeded).toMatchObject({
      customer: 'cus_payer', payment_method: 'pm_saved', payment_method_details: { card: { last4: '1881' } },
    });
  });

  it('rejects impossible charge seeds', async () => {
    await charge({ id: 'ch_taken', applicationFeeId: 'fee_taken', applicationFeeAmount: 1 });
    const before = await h.snapshot();
    for (const params of [
      { amount: 0 },
      { account: 'acct_unknown', amount: 100 },
      { amount: 100, applicationFeeAmount: 1 },
      { account: ACCOUNT, amount: 100, applicationFeeAmount: 101 },
      { account: ACCOUNT, amount: 100, applicationFeeId: 'fee_x' },
      { account: ACCOUNT, amount: 100, id: 'ch_taken' },
      { account: ACCOUNT, amount: 100, applicationFeeAmount: 1, applicationFeeId: 'fee_taken' },
      { account: ACCOUNT, amount: 100, customer: 'cus_missing' },
      { account: ACCOUNT, amount: 100, method: 'us_bank_account', paymentMethod: 'pm_missing', customer: 'cus_missing' },
    ]) {
      const response = await h.trySeed('charge', params);
      expect(response.body.ok, JSON.stringify(params)).toBe(false);
      expect(response.status).toBeLessThan(500);
    }
    expect(await h.snapshot()).toEqual(before);
  });
});

describe('refund, dispute and fee reads', () => {
  it('reads a refund with and without expansion', async () => {
    const seeded = await charge();
    const { object } = await h.action('create-refund', { chargeId: seeded.id, amount: 2500, reason: 'duplicate' });
    expect(object.id).toMatch(/^re_/);

    const plain = await h.stripe.refunds.retrieve(object.id, {}, connected);
    expect(plain).toMatchObject({
      object: 'refund', status: 'succeeded', amount: 2500, charge: seeded.id, payment_intent: seeded.payment_intent,
      reason: 'duplicate', destination_details: { type: 'card' },
    });
    expect(plain).not.toHaveProperty('livemode');
    expect(plain).not.toHaveProperty('failure_reason');
    expect(plain).not.toHaveProperty('failure_balance_transaction');

    const expanded = await read(`/v1/refunds/${object.id}?expand[]=balance_transaction`);
    expect(expanded.balance_transaction.id).toBe(plain.balance_transaction);
    const viaSdk = await h.stripe.refunds.retrieve(object.id, { expand: ['charge'] }, connected);
    expect(viaSdk.charge).toMatchObject({ id: seeded.id, amount_refunded: 2500 });
  });

  it('reads an ACH refund with a pyr_ id, pending by default', async () => {
    const seeded = await charge({ method: 'us_bank_account' });
    const { object } = await h.action('create-refund', { chargeId: seeded.id });
    expect(object.id).toMatch(/^pyr_/);
    expect(object).toMatchObject({ status: 'pending', amount: 10_000, destination_details: { type: 'us_bank_transfer' } });

    const named = await h.action('create-refund', {
      chargeId: (await charge({ method: 'us_bank_account' })).id, id: 're_for_algapay', status: 'succeeded',
    });
    expect((await h.stripe.refunds.retrieve(named.object.id, {}, connected)).status).toBe('succeeded');
  });

  it('reads a dispute with embedded balance transactions', async () => {
    const seeded = await charge();
    const { object } = await h.action('create-dispute', { chargeId: seeded.id, evidenceDueBy: 1_900_000_000 });
    expect(object.id).toMatch(/^dp_/);

    const dispute = await h.stripe.disputes.retrieve(object.id, {}, connected);
    expect(dispute).toMatchObject({
      object: 'dispute', status: 'needs_response', reason: 'fraudulent', amount: 10_000, charge: seeded.id,
      is_charge_refundable: false, evidence_details: { due_by: 1_900_000_000, has_evidence: false },
      payment_method_details: { type: 'card' },
    });
    expect(dispute.balance_transactions).toHaveLength(1);
    expect(dispute.balance_transactions[0]).toMatchObject({ object: 'balance_transaction', amount: -10_000 });
    const expanded = await read(`/v1/disputes/${object.id}?expand[]=charge`);
    expect(expanded.charge).toMatchObject({ id: seeded.id, disputed: true });

    const ach = await h.action('create-dispute', { chargeId: (await charge({ method: 'us_bank_account' })).id });
    expect(ach.object).not.toHaveProperty('payment_method_details');
  });

  it('reads an application fee and its refunds on the platform', async () => {
    const seeded = await charge({ applicationFeeAmount: 500 });
    const feeId = seeded.application_fee;
    const fee = await h.stripe.applicationFees.retrieve(feeId);
    expect(fee).toMatchObject({
      object: 'application_fee', account: ACCOUNT, charge: seeded.id, originating_transaction: null,
      amount: 500, amount_refunded: 0, refunded: false, fee_source: { type: 'charge', charge: seeded.id },
      refunds: { object: 'list', data: [] },
    });

    const { object } = await h.action('refund-application-fee', { feeId, amount: 200 });
    const refundId = object.refunds.data[0].id;
    expect(refundId).toMatch(/^fr_/);
    const refund = await h.stripe.applicationFees.retrieveRefund(feeId, refundId);
    expect(refund).toMatchObject({ object: 'fee_refund', fee: feeId, amount: 200 });
    expect(refund).not.toHaveProperty('livemode');

    const expanded = await read(
      `/v1/application_fees/${feeId}?expand[]=balance_transaction&expand[]=refunds.data.balance_transaction`, null,
    );
    expect(expanded.balance_transaction).toMatchObject({ amount: 500 });
    expect(expanded.refunds.data[0].balance_transaction).toMatchObject({ amount: -200 });
    expect(expanded).toMatchObject({ amount_refunded: 200, refunded: false });
    const one = await read(`/v1/application_fees/${feeId}/refunds/${refundId}?expand[]=balance_transaction`, null);
    expect(one.balance_transaction.object).toBe('balance_transaction');

    const missing = await h.raw('GET', `/v1/application_fees/${feeId}/refunds/fr_missing`);
    expect(missing.status).toBe(404);
  });

  it('rejects expansions of non-expandable fields', async () => {
    const seeded = await charge({ applicationFeeAmount: 500 });
    const { object: refund } = await h.action('create-refund', { chargeId: seeded.id, amount: 1 });
    const other = await charge();
    const { object: dispute } = await h.action('create-dispute', { chargeId: other.id });
    const fee = await h.action('refund-application-fee', { feeId: seeded.application_fee, amount: 1 });
    const feeRefund = `/v1/application_fees/${seeded.application_fee}/refunds/${fee.object.refunds.data[0].id}`;

    for (const [path, account] of [
      [`/v1/charges/${seeded.id}?expand[]=application_fee`, ACCOUNT],
      [`/v1/refunds/${refund.id}?expand[0]=payment_intent`, ACCOUNT],
      [`/v1/disputes/${dispute.id}?expand=balance_transactions`, ACCOUNT],
      [`/v1/application_fees/${seeded.application_fee}?expand[]=charge`, undefined],
      [`${feeRefund}?expand[]=fee`, undefined],
      [`/v1/balance_transactions/${seeded.balance_transaction}?expand[]=source`, ACCOUNT],
    ] as const) {
      const response = await h.raw('GET', path, { account });
      expect(response.status, path).toBe(400);
      expect(response.body.error).toMatchObject({ type: 'invalid_request_error', param: 'expand' });
    }
  });
});

describe('balance transactions', () => {
  const check = (transaction: any, expected: Record<string, unknown>) => {
    expect(transaction).toMatchObject({ object: 'balance_transaction', currency: 'usd', ...expected });
    expect(transaction.net).toBe(transaction.amount - transaction.fee);
  };

  it.each([
    ['card', 10_000, 320, 'charge', 'refund', 'payment_method_card'],
    ['us_bank_account', 10_000, 80, 'payment', 'payment_refund', 'ach'],
    ['us_bank_account', 1_000_000, 500, 'payment', 'payment_refund', 'capped ach'],
  ])('records a %s charge of %i with its processor and application fee', async (method, amount, processorFee, type, refundType) => {
    const seeded = await charge({ method, amount, applicationFeeAmount: 50 });
    const transaction = await balanceTransaction(seeded.balance_transaction);
    check(transaction, { amount, fee: processorFee + 50, type, reporting_category: 'charge', source: seeded.id });
    expect(transaction.fee_details.map((d: any) => [d.type, d.amount])).toEqual([
      ['stripe_fee', processorFee], ['application_fee', 50],
    ]);

    const { object: refund } = await h.action('create-refund', { chargeId: seeded.id, amount: 400 });
    check(await balanceTransaction(refund.balance_transaction), {
      amount: -400, fee: 0, type: refundType, reporting_category: 'refund', source: refund.id,
    });
    const { object: failed } = await h.action('update-refund', { refundId: refund.id, status: 'failed' });
    check(await balanceTransaction(failed.failure_balance_transaction), {
      amount: 400, fee: 0, type: 'refund_failure', reporting_category: 'refund_failure', source: refund.id,
    });
  });

  it('lets every fee be overridden, including a returned processor fee', async () => {
    const seeded = await charge({ processorFee: 7 });
    check(await balanceTransaction(seeded.balance_transaction), { fee: 7 });
    const { object: refund } = await h.action('create-refund', { chargeId: seeded.id, amount: 100, processorFee: -3 });
    check(await balanceTransaction(refund.balance_transaction), { amount: -100, fee: -3, net: -97 });
  });

  it('records dispute withdrawal and reinstatement', async () => {
    const seeded = await charge();
    const { object } = await h.action('create-dispute', { chargeId: seeded.id });
    check(object.balance_transactions[0], {
      amount: -10_000, fee: 1500, type: 'adjustment', reporting_category: 'dispute', source: object.id,
    });
    const won = await h.action('update-dispute', { disputeId: object.id, status: 'won' });
    check(won.object.balance_transactions[1], {
      amount: 10_000, fee: 0, type: 'adjustment', reporting_category: 'dispute_reversal', source: object.id,
    });
    expect(await balanceTransaction(won.object.balance_transactions[1].id)).toEqual(won.object.balance_transactions[1]);

    const custom = await h.action('create-dispute', { chargeId: (await charge()).id, disputeFee: 2000 });
    check(custom.object.balance_transactions[0], { fee: 2000 });
  });

  it.each([
    [{}, 0],
    [{ returnFee: 400 }, 400],
    [{ processorFeeRefund: 80 }, -80],
  ])('records an ACH return with %o', async (fees, fee) => {
    const seeded = await charge({ method: 'us_bank_account' });
    const { object } = await h.action('return-ach-charge', { chargeId: seeded.id, mode: 'charge_failed', ...fees });
    check(await balanceTransaction(object.failure_balance_transaction), {
      amount: -10_000, fee, type: 'payment_failure_refund', reporting_category: 'charge_failure', source: seeded.id,
    });
  });

  it('records application fees and their refunds on the platform', async () => {
    const seeded = await charge({ applicationFeeAmount: 500 });
    const fee = await h.stripe.applicationFees.retrieve(seeded.application_fee);
    check(await h.stripe.balanceTransactions.retrieve(fee.balance_transaction as string), {
      amount: 500, fee: 0, type: 'application_fee', reporting_category: 'platform_earning', source: fee.id,
    });
    const { object } = await h.action('refund-application-fee', { feeId: fee.id });
    const refund = object.refunds.data[0];
    check(await h.stripe.balanceTransactions.retrieve(refund.balance_transaction), {
      amount: -500, fee: 0, type: 'application_fee_refund', reporting_category: 'platform_earning_refund', source: refund.id,
    });
  });
});
