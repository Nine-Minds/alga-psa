import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, STATE_VIEWS, startPaymentsHarness, type PaymentsHarness } from './helpers/payments';

let h: PaymentsHarness;
beforeAll(async () => { h = await startPaymentsHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

/** At least one row in every new state view. */
async function populate() {
  const customer = await h.raw('POST', '/v1/customers', { account: ACCOUNT, key: 'populate', form: { name: 'Payer' } });
  await h.seed('confirmation-token', { account: ACCOUNT, type: 'card' });
  await h.raw('POST', '/v1/setup_intents', {
    account: ACCOUNT,
    form: {
      customer: customer.body.id, confirm: 'true', 'payment_method_types[0]': 'card', payment_method: 'pm_card_visa',
    },
  });
  const charge = await h.seed('charge', { account: ACCOUNT, amount: 1000, applicationFeeAmount: 100 });
  await h.action('create-refund', { chargeId: charge.id, amount: 1 });
  await h.action('create-dispute', { chargeId: charge.id });
  return customer.body.id as string;
}

describe('state views and reset', () => {
  it('shows each new object with its owning account', async () => {
    await populate();
    for (const view of STATE_VIEWS) {
      const rows = await h.state(view);
      expect(rows.length, view).toBeGreaterThan(0);
      for (const row of rows) expect(row, view).toHaveProperty('owningAccount');
    }
    const [fee] = await h.state('application-fees');
    expect(fee).toMatchObject({ owningAccount: null, account: ACCOUNT });
    expect((await h.state('charges'))[0].owningAccount).toBe(ACCOUNT);
  });

  it('clears all new state, customer ownership and idempotency keys on reset', async () => {
    const customer = await populate();
    await h.reset();
    for (const view of STATE_VIEWS) expect(await h.state(view), view).toEqual([]);
    // The same customer id, recreated on the platform, carries no old ownership.
    await h.seed('customer', { id: customer, email: 'payer@example.test' });
    const response = await h.raw('POST', '/v1/setup_intents', {
      form: { customer, confirm: 'true', 'payment_method_types[0]': 'card', payment_method: 'pm_card_visa' },
    });
    expect(response.status).toBe(200);
    const replay = await h.raw('POST', '/v1/customers', { account: ACCOUNT, key: 'populate', form: { name: 'Other' } });
    expect(replay.status).toBe(200);
  });
});

describe('operation faults', () => {
  it.each([
    ['setup_intents.create', 'POST', '/v1/setup_intents'],
    ['setup_intents.retrieve', 'GET', '/v1/setup_intents/seti_x'],
    ['payment_methods.retrieve', 'GET', '/v1/payment_methods/pm_x'],
    ['refunds.retrieve', 'GET', '/v1/refunds/re_x'],
    ['charges.retrieve', 'GET', '/v1/charges/ch_x'],
    ['disputes.retrieve', 'GET', '/v1/disputes/dp_x'],
    ['application_fees.retrieve', 'GET', '/v1/application_fees/fee_x'],
    ['application_fees.refunds.retrieve', 'GET', '/v1/application_fees/fee_x/refunds/fr_x'],
    ['balance_transactions.retrieve', 'GET', '/v1/balance_transactions/txn_x'],
  ] as const)('fails %s once', async (operation, method, path) => {
    await h.ok('/control/stripe/faults/operation-fault/arm', { operation, status: 503, message: `down ${operation}` });
    const form = method === 'POST' ? {} : undefined;
    const failed = await h.raw(method, path, { form });
    expect(failed.status).toBe(503);
    expect(failed.body.error).toMatchObject({ type: 'api_error', message: `down ${operation}` });
    expect((await h.raw(method, path, { form })).status).not.toBe(503);
  });
});
