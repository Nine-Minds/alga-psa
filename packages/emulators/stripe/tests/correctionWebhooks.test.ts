import type Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, startPaymentsHarness, WEBHOOK_SECRET, type PaymentsHarness } from './helpers/payments';

let h: PaymentsHarness;
beforeAll(async () => { h = await startPaymentsHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const charge = (params: Record<string, unknown> = {}) =>
  h.seed('charge', { account: ACCOUNT, amount: 1000, ...params });

/** Every correction that sends a webhook, once. */
async function everyCorrection() {
  const refunded = await charge({ applicationFeeAmount: 100 });
  const { object: refund } = await h.action('create-refund', { chargeId: refunded.id, amount: 100 });
  await h.action('update-refund', { refundId: refund.id, status: 'failed' });

  const { object: dispute } = await h.action('create-dispute', { chargeId: (await charge()).id });
  await h.action('update-dispute', { disputeId: dispute.id, status: 'under_review' });
  await h.action('update-dispute', { disputeId: dispute.id, status: 'won' });

  const bank = await charge({ method: 'us_bank_account' });
  await h.action('return-ach-charge', { chargeId: bank.id, mode: 'charge_failed' });

  const { object: fee } = await h.action('refund-application-fee', { feeId: refunded.application_fee, amount: 10 });
  await h.action('update-application-fee-refund', {
    feeId: fee.id, feeRefundId: fee.refunds.data[0].id, metadata: { note: 'x' },
  });
}

const EVENT_TYPES = [
  'refund.created', 'charge.refunded', 'refund.updated', 'charge.refund.updated', 'refund.failed',
  'charge.dispute.created', 'charge.dispute.funds_withdrawn', 'charge.dispute.updated',
  'charge.dispute.funds_reinstated', 'charge.dispute.closed', 'charge.failed',
  'application_fee.refunded', 'application_fee.refund.updated',
];

describe('correction webhooks', () => {
  it('signs every event type, with event.account on connected-account events only', async () => {
    await everyCorrection();
    const events = h.events();
    expect([...new Set(events.map((event) => event.type))].sort()).toEqual([...EVENT_TYPES].sort());
    for (const event of events) {
      if (event.type.startsWith('application_fee.')) expect(event).not.toHaveProperty('account');
      else expect(event.account, event.type).toBe(ACCOUNT);
      expect(event.data.object).not.toHaveProperty('owningAccount');
    }
    for (const { payload, signature } of h.received) {
      expect(() => h.stripe.webhooks.constructEvent(payload, signature, 'whsec_wrong')).toThrow(/signature/i);
      expect(h.stripe.webhooks.constructEvent(payload, signature, WEBHOOK_SECRET).livemode).toBe(false);
    }
  });

  it('carries the unexpanded object of the right type', async () => {
    await everyCorrection();
    const objects: Record<string, string> = {
      'refund.created': 'refund', 'charge.refunded': 'charge', 'charge.refund.updated': 'refund',
      'charge.failed': 'charge', 'charge.dispute.closed': 'dispute',
      'application_fee.refunded': 'application_fee', 'application_fee.refund.updated': 'fee_refund',
    };
    for (const event of h.events()) {
      const object = event.data.object as any;
      if (objects[event.type]) expect(object.object).toBe(objects[event.type]);
      if (object.object === 'charge') expect(object).not.toHaveProperty('refunds');
      if (object.object === 'refund') expect(typeof object.balance_transaction).toBe('string');
    }
  });

  it('carries previous_attributes on updates', async () => {
    await everyCorrection();
    const previous = (type: string) =>
      (h.events().find((event) => event.type === type)!.data as Stripe.Event.Data).previous_attributes as any;
    expect(previous('charge.refunded')).toEqual({ amount_refunded: 0 });
    expect(previous('refund.updated')).toMatchObject({ status: 'succeeded' });
    expect(previous('charge.dispute.updated')).toEqual({ status: 'needs_response' });
    expect(previous('charge.dispute.closed')).toMatchObject({ status: 'under_review' });
    expect(previous('charge.failed')).toMatchObject({ status: 'succeeded', paid: true, failure_code: null });
    expect(previous('application_fee.refunded')).toMatchObject({ amount_refunded: 0 });
    expect(previous('application_fee.refund.updated')).toEqual({ metadata: {} });
    expect(previous('refund.created')).toBeUndefined();
    expect(previous('charge.dispute.created')).toBeUndefined();
  });

  it('routes connected events to connect endpoints and fee events to platform endpoints', async () => {
    await h.seed('webhook-endpoint', { id: 'we_connect', url: `${h.sinkBase}/connect`, connect: true });
    await h.seed('webhook-endpoint', { id: 'we_platform', url: `${h.sinkBase}/platform`, connect: false });
    await everyCorrection();
    const types = (path: string) =>
      h.received.filter((delivery) => delivery.path === path).map((delivery) => JSON.parse(delivery.payload).type);
    expect(types('/platform').sort()).toEqual(['application_fee.refund.updated', 'application_fee.refunded']);
    expect(types('/connect').length).toBe(types('/cli').length - 2);
    expect(types('/connect').some((type) => type.startsWith('application_fee.'))).toBe(false);
  });

  it('stores events without sending when deliver is false, and redelivers them in any order', async () => {
    const seeded = await charge();
    const { eventIds } = await h.action('create-dispute', { chargeId: seeded.id, deliver: false });
    expect(eventIds).toHaveLength(2);
    expect(h.received).toEqual([]);
    const stored = await h.state('events');
    expect(stored.map((event) => event.id)).toEqual(eventIds);

    for (const eventId of [...eventIds].reverse()) await h.action('redeliver-event', { eventId });
    expect(h.events().map((event) => event.type)).toEqual(['charge.dispute.funds_withdrawn', 'charge.dispute.created']);
  });

  it.each([
    ['create-refund', {}],
    ['create-dispute', {}],
  ])('honours deliver: false on %s', async (name, params) => {
    await h.action(name, { chargeId: (await charge()).id, deliver: false, ...params });
    expect(h.received).toEqual([]);
  });

  it('honours deliver: false on every other action', async () => {
    const seeded = await charge({ applicationFeeAmount: 100 });
    const { object: refund } = await h.action('create-refund', { chargeId: seeded.id, amount: 1, deliver: false });
    await h.action('update-refund', { refundId: refund.id, status: 'failed', deliver: false });
    const { object: dispute } = await h.action('create-dispute', { chargeId: seeded.id, deliver: false });
    await h.action('update-dispute', { disputeId: dispute.id, status: 'lost', deliver: false });
    const bank = await charge({ method: 'us_bank_account' });
    await h.action('return-ach-charge', { chargeId: bank.id, deliver: false });
    const { object: fee } = await h.action('refund-application-fee', { feeId: seeded.application_fee, amount: 1, deliver: false });
    await h.action('update-application-fee-refund', {
      feeId: fee.id, feeRefundId: fee.refunds.data[0].id, metadata: { a: 'b' }, deliver: false,
    });
    expect(h.received).toEqual([]);
  });

  it('keeps the snapshot taken when the event was emitted', async () => {
    const seeded = await charge();
    const { object: refund, eventIds } = await h.action('create-refund', { chargeId: seeded.id, amount: 100 });
    await h.action('update-refund', { refundId: refund.id, status: 'failed' });
    h.received.length = 0;
    for (const eventId of eventIds) await h.action('redeliver-event', { eventId });
    const [created, refunded] = h.events().map((event) => event.data.object as any);
    expect(created).toMatchObject({ status: 'succeeded' });
    expect(created).not.toHaveProperty('failure_balance_transaction');
    expect(refunded.amount_refunded).toBe(100);
  });
});
