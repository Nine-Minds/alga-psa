import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, OTHER_ACCOUNT, startPaymentsHarness, type PaymentsHarness } from './helpers/payments';

let h: PaymentsHarness;
beforeAll(async () => { h = await startPaymentsHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

/** One object of every kind, owned by the given account (`undefined` is the platform). */
async function world(account: string | undefined) {
  const method = await h.seed('payment-method', { account, type: 'card' });
  const customer = await h.raw('POST', '/v1/customers', { account, form: { name: 'Payer' } });
  const setup = await h.raw('POST', '/v1/setup_intents', {
    account,
    form: { customer: customer.body.id, confirm: 'true', 'payment_method_types[0]': 'card', payment_method: method.id },
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  const charge = await h.seed('charge', { account, amount: 1000 });
  const { object: refund } = await h.action('create-refund', { chargeId: charge.id, amount: 10 });
  const disputed = await h.seed('charge', { account, amount: 1000 });
  const { object: dispute } = await h.action('create-dispute', { chargeId: disputed.id });
  return {
    customer: customer.body.id as string,
    paths: [
      ['setup_intent', `/v1/setup_intents/${setup.body.id}`],
      ['payment_method', `/v1/payment_methods/${method.id}`],
      ['charge', `/v1/charges/${charge.id}`],
      ['refund', `/v1/refunds/${refund.id}`],
      ['dispute', `/v1/disputes/${dispute.id}`],
      ['balance_transaction', `/v1/balance_transactions/${charge.balance_transaction}`],
      ['balance_transaction', `/v1/balance_transactions/${refund.balance_transaction}`],
      ['balance_transaction', `/v1/balance_transactions/${dispute.balance_transactions[0].id}`],
    ] as const,
  };
}

async function platformFeePaths() {
  const charge = await h.seed('charge', { account: ACCOUNT, amount: 1000, applicationFeeAmount: 100 });
  const { object: fee } = await h.action('refund-application-fee', { feeId: charge.application_fee, amount: 1 });
  const refund = fee.refunds.data[0];
  return [
    ['application_fee', `/v1/application_fees/${fee.id}`],
    ['application_fee', `/v1/application_fees/${fee.id}/refunds/${refund.id}`],
    ['balance_transaction', `/v1/balance_transactions/${fee.balance_transaction}`],
    ['balance_transaction', `/v1/balance_transactions/${refund.balance_transaction}`],
  ] as const;
}

async function expectAnswer(path: string, account: string | undefined, status: number, label?: string) {
  const response = await h.raw('GET', path, { account });
  expect(response.status, `${account ?? 'platform'} ${path}`).toBe(status);
  if (status === 404) {
    expect(response.body.error).toMatchObject({ type: 'invalid_request_error', code: 'resource_missing' });
    // A fee-refund path looks the fee up first, so it is the fee that is missing.
    const id = path.startsWith('/v1/application_fees/') ? path.split('/')[3] : path.split('/').at(-1);
    expect(response.body.error.message).toBe(`No such ${label}: '${id}'`);
  }
  if (status === 403) expect(response.body.error.code).toBe('account_invalid');
}

describe('account scope', () => {
  it('answers each new route by owner, other account, no header and unknown account', async () => {
    const { paths } = await world(ACCOUNT);
    for (const [label, path] of paths) {
      await expectAnswer(path, ACCOUNT, 200);
      await expectAnswer(path, OTHER_ACCOUNT, 404, label);
      await expectAnswer(path, undefined, 404, label);
      await expectAnswer(path, 'acct_unknown', 403);
    }
  });

  it('keeps platform objects on the platform', async () => {
    const { paths } = await world(undefined);
    for (const [label, path] of paths) {
      await expectAnswer(path, undefined, 200);
      await expectAnswer(path, ACCOUNT, 404, label);
      await expectAnswer(path, 'acct_unknown', 403);
    }
  });

  it('reads application fees on the platform only', async () => {
    for (const [label, path] of await platformFeePaths()) {
      await expectAnswer(path, undefined, 200);
      await expectAnswer(path, ACCOUNT, 404, label);
      await expectAnswer(path, OTHER_ACCOUNT, 404, label);
      await expectAnswer(path, 'acct_unknown', 403);
    }
  });

  it('answers 403 when creating a SetupIntent for an unknown account', async () => {
    const response = await h.raw('POST', '/v1/setup_intents', { account: 'acct_unknown', form: {}, key: 'k' });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('account_invalid');
  });

  it('enforces customer ownership on setup intents only', async () => {
    const { customer } = await world(ACCOUNT);
    for (const account of [OTHER_ACCOUNT, undefined]) {
      const response = await h.raw('POST', '/v1/setup_intents', {
        account,
        form: { customer, confirm: 'true', 'payment_method_types[0]': 'card', payment_method: 'pm_card_visa' },
      });
      expect(response.body.error).toMatchObject({ code: 'resource_missing', param: 'customer' });
      expect((await h.raw('GET', `/v1/customers/${customer}`, { account })).status).toBe(200);
      expect((await h.raw('GET', '/v1/customers', { account })).body.data.map((c: any) => c.id)).toContain(customer);
    }
  });

  it('lets older routes keep ignoring the header', async () => {
    const created = await h.raw('POST', '/v1/customers', { account: 'acct_unknown', form: { name: 'Anyone' } });
    expect(created.status).toBe(200);
    for (const path of ['/v1/customers', '/v1/subscriptions', '/v1/checkout/sessions']) {
      expect((await h.raw('GET', path, { account: 'acct_unknown' })).status).toBe(200);
    }
    const account = await h.raw('GET', '/v1/account', { account: 'acct_unknown' });
    expect(account.status).toBe(404);
  });

  it('never serializes the owning account outside state views', async () => {
    const { paths } = await world(ACCOUNT);
    for (const [, path] of paths) {
      const response = await h.raw('GET', path, { account: ACCOUNT });
      expect(response.body).not.toHaveProperty('account');
      expect(response.body).not.toHaveProperty('owningAccount');
    }
  });
});
