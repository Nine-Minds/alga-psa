import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, startPaymentsHarness, type PaymentsHarness } from './helpers/payments';

let h: PaymentsHarness;
beforeAll(async () => { h = await startPaymentsHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const card = (params: Record<string, unknown> = {}) => h.seed('charge', { account: ACCOUNT, amount: 1000, ...params });
const ach = (params: Record<string, unknown> = {}) => card({ method: 'us_bank_account', ...params });
const chargeState = async (id: string) => (await h.state('charges')).find((row) => row.id === id);
const sentTypes = () => h.events().map((event) => event.type);

/** Runs an action and returns its result and the webhook types it delivered, in order. */
async function run(name: string, params: Record<string, unknown>) {
  h.received.length = 0;
  const result = await h.action(name, params);
  expect(h.events().map((event) => event.id)).toEqual(result.eventIds);
  return { ...result, types: sentTypes() };
}

async function rejected(name: string, params: Record<string, unknown>, status = 400) {
  const before = await h.snapshot();
  h.received.length = 0;
  const response = await h.tryAction(name, params);
  expect(response.status, `${name} ${JSON.stringify(params)} ${JSON.stringify(response.body)}`).toBe(status);
  expect(response.body.ok).toBe(false);
  expect(await h.snapshot()).toEqual(before);
  expect(h.received).toEqual([]);
}

describe('create-refund', () => {
  it('raises amount_refunded and sends refund.created then charge.refunded', async () => {
    const charge = await card();
    const first = await run('create-refund', { chargeId: charge.id, amount: 300 });
    expect(first.types).toEqual(['refund.created', 'charge.refunded']);
    expect(await chargeState(charge.id)).toMatchObject({ amount_refunded: 300, refunded: false });

    const rest = await run('create-refund', { chargeId: charge.id });
    expect(rest.object.amount).toBe(700);
    expect(await chargeState(charge.id)).toMatchObject({ amount_refunded: 1000, refunded: true });
    await rejected('create-refund', { chargeId: charge.id });
  });

  it('can start pending', async () => {
    const charge = await card();
    const { object, types } = await run('create-refund', { chargeId: charge.id, status: 'pending' });
    expect(object.status).toBe('pending');
    expect(types).toEqual(['refund.created', 'charge.refunded']);
  });

  it('rejects too much, unknown charges, duplicate ids, disputed and failed charges', async () => {
    const charge = await card();
    await h.action('create-refund', { chargeId: charge.id, id: 're_one', amount: 600 });
    await rejected('create-refund', { chargeId: charge.id, amount: 401 });
    await rejected('create-refund', { chargeId: charge.id, amount: 1, id: 're_one' });
    await rejected('create-refund', { chargeId: 'ch_missing' }, 404);

    const disputed = await card();
    await h.action('create-dispute', { chargeId: disputed.id });
    await rejected('create-refund', { chargeId: disputed.id });

    const returned = await ach();
    await h.action('return-ach-charge', { chargeId: returned.id, mode: 'charge_failed' });
    await rejected('create-refund', { chargeId: returned.id });
  });

  it('refunds a charge under inquiry or after a won dispute', async () => {
    const inquiry = await card();
    await h.action('create-dispute', { chargeId: inquiry.id, status: 'warning_needs_response' });
    await h.action('create-refund', { chargeId: inquiry.id, amount: 1 });

    const won = await card();
    const { object } = await h.action('create-dispute', { chargeId: won.id });
    await h.action('update-dispute', { disputeId: object.id, status: 'won' });
    await h.action('create-refund', { chargeId: won.id, amount: 1 });
  });

  it('never refunds the application fee with the charge', async () => {
    const charge = await card({ applicationFeeAmount: 100 });
    await h.action('create-refund', { chargeId: charge.id });
    expect((await h.stripe.applicationFees.retrieve(charge.application_fee)).amount_refunded).toBe(0);
  });
});

describe('update-refund', () => {
  async function refund(method: 'card' | 'ach', status: 'pending' | 'succeeded' = 'pending') {
    const charge = method === 'card' ? await card() : await ach();
    const { object } = await h.action('create-refund', { chargeId: charge.id, amount: 400, status });
    return { charge, refund: object };
  }

  it('walks pending, requires_action and succeeded', async () => {
    const { refund: created } = await refund('card');
    for (const status of ['requires_action', 'pending', 'requires_action', 'succeeded']) {
      const result = await run('update-refund', { refundId: created.id, status });
      expect(result.object.status).toBe(status);
      expect(result.types).toEqual(['refund.updated', 'charge.refund.updated']);
    }
  });

  it.each(['pending', 'succeeded'] as const)('fails a %s refund, lowering amount_refunded', async (from) => {
    const { charge, refund: created } = await refund('ach', from);
    const { object, types } = await run('update-refund', { refundId: created.id, status: 'failed', failureReason: 'declined' });
    expect(types).toEqual(['refund.updated', 'charge.refund.updated', 'refund.failed']);
    expect(object).toMatchObject({ status: 'failed', failure_reason: 'declined' });
    expect(object.failure_balance_transaction).toMatch(/^txn_/);
    expect(await chargeState(charge.id)).toMatchObject({ amount_refunded: 0, refunded: false });
    // The charge is refundable again in full.
    await h.action('create-refund', { chargeId: charge.id, amount: 1000 });
  });

  it('cancels a card refund', async () => {
    const { charge, refund: created } = await refund('card');
    const { object, types } = await run('update-refund', { refundId: created.id, status: 'canceled' });
    expect(types).toEqual(['refund.updated', 'charge.refund.updated']);
    expect(object).toMatchObject({ status: 'canceled', failure_reason: 'merchant_request' });
    expect(object.failure_balance_transaction).toMatch(/^txn_/);
    expect((await chargeState(charge.id)).amount_refunded).toBe(0);
  });

  it('updates metadata', async () => {
    const { refund: created } = await refund('card');
    const { object, types } = await run('update-refund', { refundId: created.id, metadata: { note: 'x' } });
    expect(object.metadata).toEqual({ note: 'x' });
    expect(types).toEqual(['refund.updated', 'charge.refund.updated']);
  });

  it('rejects impossible transitions', async () => {
    const { refund: succeeded } = await refund('card', 'succeeded');
    for (const status of ['succeeded', 'pending', 'requires_action', 'canceled']) {
      await rejected('update-refund', { refundId: succeeded.id, status });
    }
    const { refund: failed } = await refund('card');
    await h.action('update-refund', { refundId: failed.id, status: 'failed' });
    const { refund: canceled } = await refund('card');
    await h.action('update-refund', { refundId: canceled.id, status: 'canceled' });
    for (const id of [failed.id, canceled.id]) {
      for (const status of ['pending', 'succeeded', 'failed']) await rejected('update-refund', { refundId: id, status });
    }
    const { refund: bank } = await refund('ach');
    await rejected('update-refund', { refundId: bank.id, status: 'canceled' });
    await rejected('update-refund', { refundId: bank.id });
    await rejected('update-refund', { refundId: bank.id, status: 'succeeded', failureReason: 'no' });
    await rejected('update-refund', { refundId: 're_missing', status: 'failed' }, 404);
  });
});

describe('disputes', () => {
  async function dispute(params: Record<string, unknown> = {}) {
    const charge = await card();
    const result = await run('create-dispute', { chargeId: charge.id, ...params });
    return { charge, ...result };
  }
  const update = (disputeId: string, params: Record<string, unknown>) => run('update-dispute', { disputeId, ...params });

  it('opens a chargeback and withdraws funds', async () => {
    const { charge, object, types } = await dispute({ amount: 600, reason: 'duplicate' });
    expect(types).toEqual(['charge.dispute.created', 'charge.dispute.funds_withdrawn']);
    expect(object).toMatchObject({ status: 'needs_response', amount: 600, reason: 'duplicate' });
    expect(object.balance_transactions).toHaveLength(1);
    expect((await chargeState(charge.id)).disputed).toBe(true);
  });

  it('updates status and evidence, then wins and reinstates funds', async () => {
    const { object } = await dispute();
    const evidence = await update(object.id, { evidence: { customer_name: 'Payer' } });
    expect(evidence.types).toEqual(['charge.dispute.updated']);
    expect(evidence.object).toMatchObject({
      evidence: { customer_name: 'Payer' }, evidence_details: { has_evidence: true, submission_count: 1 },
    });
    expect((await update(object.id, { status: 'under_review' })).types).toEqual(['charge.dispute.updated']);
    const won = await update(object.id, { status: 'won' });
    expect(won.types).toEqual(['charge.dispute.funds_reinstated', 'charge.dispute.closed']);
    expect(won.object.balance_transactions.map((t: any) => t.amount)).toEqual([-1000, 1000]);
  });

  it('loses, and allows a late win', async () => {
    const { object } = await dispute();
    expect((await update(object.id, { status: 'lost' })).types).toEqual(['charge.dispute.closed']);
    const late = await update(object.id, { status: 'won' });
    expect(late.types).toEqual(['charge.dispute.funds_reinstated', 'charge.dispute.closed']);
  });

  it('moves no money for an inquiry, until it escalates', async () => {
    const { object, types } = await dispute({ status: 'warning_needs_response' });
    expect(types).toEqual(['charge.dispute.created']);
    expect(object).toMatchObject({
      balance_transactions: [], is_charge_refundable: true, payment_method_details: { card: { case_type: 'inquiry' } },
    });
    expect((await update(object.id, { status: 'warning_under_review' })).types).toEqual(['charge.dispute.updated']);
    const escalated = await update(object.id, { status: 'needs_response' });
    expect(escalated.types).toEqual(['charge.dispute.updated', 'charge.dispute.funds_withdrawn']);
    expect(escalated.object).toMatchObject({
      is_charge_refundable: false, payment_method_details: { card: { case_type: 'chargeback' } },
    });
    expect(escalated.object.balance_transactions.map((t: any) => t.amount)).toEqual([-1000]);
  });

  it('closes an inquiry without moving money', async () => {
    const { object } = await dispute({ status: 'warning_under_review' });
    const closed = await update(object.id, { status: 'warning_closed' });
    expect(closed.types).toEqual(['charge.dispute.closed']);
    expect(closed.object.balance_transactions).toEqual([]);
  });

  it('accepts several disputes on a card charge and one on an ACH charge', async () => {
    const { charge } = await dispute({ amount: 100 });
    await h.action('create-dispute', { chargeId: charge.id, amount: 100 });
    const bank = await ach();
    await h.action('create-dispute', { chargeId: bank.id });
    await rejected('create-dispute', { chargeId: bank.id });
  });

  it('rejects impossible disputes and transitions', async () => {
    const { charge, object } = await dispute();
    await rejected('create-dispute', { chargeId: charge.id, amount: 1001 });
    await rejected('create-dispute', { chargeId: charge.id, id: object.id });
    await rejected('create-dispute', { chargeId: 'ch_missing' }, 404);
    await rejected('update-dispute', { disputeId: 'dp_missing', status: 'won' }, 404);
    await rejected('update-dispute', { disputeId: object.id });
    for (const status of ['needs_response', 'warning_needs_response', 'warning_closed']) {
      await rejected('update-dispute', { disputeId: object.id, status });
    }
    await rejected('update-dispute', { disputeId: object.id, evidence: { made_up: 'x' } });

    await h.action('update-dispute', { disputeId: object.id, status: 'won' });
    for (const status of ['lost', 'won', 'under_review']) {
      await rejected('update-dispute', { disputeId: object.id, status });
    }
    await rejected('update-dispute', { disputeId: object.id, evidence: { customer_name: 'late' } });

    const inquiry = await dispute({ status: 'warning_needs_response' });
    for (const status of ['won', 'lost', 'under_review']) {
      await rejected('update-dispute', { disputeId: inquiry.object.id, status });
    }
  });
});

describe('return-ach-charge', () => {
  it('records a lost dispute by default and leaves the charge succeeded', async () => {
    const charge = await ach();
    const { object, types } = await run('return-ach-charge', { chargeId: charge.id });
    expect(types).toEqual(['charge.dispute.created', 'charge.dispute.funds_withdrawn', 'charge.dispute.closed']);
    expect(object).toMatchObject({ status: 'lost', reason: 'insufficient_funds', amount: 1000 });
    expect(await chargeState(charge.id)).toMatchObject({ status: 'succeeded', disputed: true });
    await rejected('return-ach-charge', { chargeId: charge.id });
    await rejected('return-ach-charge', { chargeId: charge.id, mode: 'charge_failed' });
    await rejected('create-dispute', { chargeId: charge.id });
  });

  it.each(['incorrect_account_details', 'bank_cannot_process', 'debit_not_authorized'])('takes the reason %s', async (reason) => {
    const { object } = await run('return-ach-charge', { chargeId: (await ach()).id, reason });
    expect(object.reason).toBe(reason);
  });

  it('fails the charge in charge_failed mode', async () => {
    const charge = await ach();
    const { object, types } = await run('return-ach-charge', {
      chargeId: charge.id, mode: 'charge_failed', failureCode: 'account_closed', failureMessage: 'Closed.',
    });
    expect(types).toEqual(['charge.failed']);
    expect(object).toMatchObject({ status: 'failed', paid: false, failure_code: 'account_closed', failure_message: 'Closed.' });
    expect(object.failure_balance_transaction).toMatch(/^txn_/);
    expect(await h.state('disputes')).toEqual([]);
    await rejected('return-ach-charge', { chargeId: charge.id, mode: 'charge_failed' });
    await rejected('create-dispute', { chargeId: charge.id });
  });

  it('rejects card charges and parameters of the other mode', async () => {
    await rejected('return-ach-charge', { chargeId: (await card()).id });
    const charge = await ach();
    await rejected('return-ach-charge', { chargeId: charge.id, returnFee: 1 });
    await rejected('return-ach-charge', { chargeId: charge.id, mode: 'charge_failed', disputeFee: 1 });
    await rejected('return-ach-charge', { chargeId: charge.id, mode: 'charge_failed', returnFee: 1, processorFeeRefund: 1 });
    await rejected('return-ach-charge', { chargeId: 'py_missing' }, 404);
    expect(await h.state('events')).toEqual([]);
  });
});

describe('application fees', () => {
  async function fee() {
    return (await card({ applicationFeeAmount: 100 })).application_fee as string;
  }

  it('refunds in parts and sends application_fee.refunded', async () => {
    const feeId = await fee();
    const part = await run('refund-application-fee', { feeId, amount: 40, metadata: { why: 'goodwill' } });
    expect(part.types).toEqual(['application_fee.refunded']);
    expect(part.object).toMatchObject({ amount_refunded: 40, refunded: false });
    const rest = await run('refund-application-fee', { feeId });
    expect(rest.object).toMatchObject({ amount_refunded: 100, refunded: true });
    expect(rest.object.refunds.data.map((r: any) => r.amount)).toEqual([60, 40]);
    await rejected('refund-application-fee', { feeId });
  });

  it('updates fee refund metadata', async () => {
    const feeId = await fee();
    const { object } = await h.action('refund-application-fee', { feeId, amount: 10, id: 'fr_named' });
    const result = await run('update-application-fee-refund', {
      feeId, feeRefundId: object.refunds.data[0].id, metadata: { note: 'x' },
    });
    expect(result.types).toEqual(['application_fee.refund.updated']);
    expect(result.object).toMatchObject({ id: 'fr_named', metadata: { note: 'x' } });

    await rejected('update-application-fee-refund', { feeId, feeRefundId: 'fr_named', metadata: { note: 'x' } });
    await rejected('update-application-fee-refund', { feeId, feeRefundId: 'fr_missing', metadata: {} }, 404);
    await rejected('refund-application-fee', { feeId, amount: 91 });
    await rejected('refund-application-fee', { feeId, amount: 1, id: 'fr_named' });
    await rejected('refund-application-fee', { feeId: 'fee_missing' }, 404);
  });
});
