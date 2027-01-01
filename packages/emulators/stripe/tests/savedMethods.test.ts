import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, startPaymentsHarness, type PaymentsHarness } from './helpers/payments';

let h: PaymentsHarness;
beforeAll(async () => { h = await startPaymentsHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const RETURN_URL = 'https://pay.example.test/checkout/return';
const ONLINE_MANDATE = {
  'mandate_data[customer_acceptance][type]': 'online',
  'mandate_data[customer_acceptance][online][ip_address]': '203.0.113.7',
  'mandate_data[customer_acceptance][online][user_agent]': 'AlgaPayCheckout/1.0',
};

/** AlgaPay creates customers with metadata only. */
async function createCustomer(account = ACCOUNT): Promise<string> {
  const response = await h.raw('POST', '/v1/customers', {
    account,
    key: `algapay_cus_${Math.random()}`,
    form: {
      'metadata[alga_pay_origin]': 'payer_authorized_hosted',
      'metadata[alga_pay_merchant_id]': 'merch_1',
    },
  });
  expect(response.status).toBe(200);
  return response.body.id;
}

/** The form `StripeDirectSetupAdapter.confirmMethodSetup` sends. */
function setupForm(customer: string, type: 'card' | 'us_bank_account', extra: Record<string, string>) {
  return {
    customer,
    confirm: 'true',
    usage: 'off_session',
    'payment_method_types[0]': type,
    'expand[0]': 'payment_method',
    'metadata[alga_pay_origin]': 'payer_authorized_hosted',
    'metadata[alga_pay_membership_id]': 'mem_1',
    ...extra,
  };
}

const setup = (form: Record<string, string>, account = ACCOUNT) => h.raw('POST', '/v1/setup_intents', { account, form });

describe('customers', () => {
  it('accepts a customer without an email and returns email null', async () => {
    const id = await createCustomer();
    const customer = await h.stripe.customers.retrieve(id);
    expect(customer).toMatchObject({ id, email: null, metadata: { alga_pay_merchant_id: 'merch_1' } });
  });

  it('keeps a supplied email', async () => {
    const customer = await h.stripe.customers.create({ email: 'payer@example.test' });
    expect(customer.email).toBe('payer@example.test');
    expect((await h.stripe.customers.list({ email: 'payer@example.test' })).data.map((c) => c.id)).toEqual([customer.id]);
  });
});

describe('setup intents', () => {
  it('saves a card from a confirmation token', async () => {
    const customer = await createCustomer();
    await h.seed('confirmation-token', {
      id: 'ctoken_card', account: ACCOUNT, type: 'card', card: { brand: 'mastercard', last4: '4444', expMonth: 3, expYear: 2031 },
    });
    const response = await setup(setupForm(customer, 'card', { confirmation_token: 'ctoken_card', return_url: RETURN_URL }));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      object: 'setup_intent',
      status: 'succeeded',
      customer,
      usage: 'off_session',
      mandate: null,
      next_action: null,
      last_setup_error: null,
      livemode: false,
      payment_method_types: ['card'],
      metadata: { alga_pay_membership_id: 'mem_1' },
    });
    expect(response.body.id).toMatch(/^seti_/);
    expect(response.body.client_secret.startsWith(`${response.body.id}_secret_`)).toBe(true);
    expect(response.body.latest_attempt).toEqual(expect.any(String));
    expect(response.body.payment_method).toMatchObject({
      object: 'payment_method',
      type: 'card',
      customer,
      card: { brand: 'mastercard', last4: '4444', exp_month: 3, exp_year: 2031 },
    });
    expect(response.body.payment_method.id).toMatch(/^pm_/);
  });

  it('saves a bank account from a confirmation token that carries the mandate', async () => {
    const customer = await createCustomer();
    await h.seed('confirmation-token', {
      id: 'ctoken_ach', account: ACCOUNT, type: 'us_bank_account',
      bank: { bankName: 'First Test Bank', accountType: 'savings', last4: '1111' },
      mandateAcceptance: { type: 'online', ipAddress: '203.0.113.7', userAgent: 'test' },
    });
    const response = await setup(setupForm(customer, 'us_bank_account', { confirmation_token: 'ctoken_ach' }));

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('succeeded');
    expect(response.body.mandate).toMatch(/^mandate_/);
    expect(response.body.payment_method.us_bank_account).toMatchObject({
      bank_name: 'First Test Bank', account_type: 'savings', last4: '1111',
    });
  });

  it('saves a seeded card and a seeded bank account by payment_method', async () => {
    const customer = await createCustomer();
    await h.seed('payment-method', { id: 'pm_seeded_card', account: ACCOUNT, type: 'card' });
    await h.seed('payment-method', { id: 'pm_seeded_ach', account: ACCOUNT, type: 'us_bank_account' });

    const card = await setup(setupForm(customer, 'card', { payment_method: 'pm_seeded_card', ...ONLINE_MANDATE }));
    expect(card.body).toMatchObject({ status: 'succeeded', mandate: null, payment_method: { id: 'pm_seeded_card', customer } });

    const bank = await setup(setupForm(customer, 'us_bank_account', { payment_method: 'pm_seeded_ach', ...ONLINE_MANDATE }));
    expect(bank.body).toMatchObject({ status: 'succeeded', payment_method: { id: 'pm_seeded_ach', customer } });
    expect(bank.body.mandate).toMatch(/^mandate_/);
  });

  it('reads a bank mandate back only from the account that owns it', async () => {
    const customer = await createCustomer();
    const bank = await setup(setupForm(customer, 'us_bank_account', { payment_method: 'pm_usBankAccount_success', ...ONLINE_MANDATE }));
    const path = `/v1/mandates/${bank.body.mandate}`;

    const owned = await h.raw('GET', path, { account: ACCOUNT });
    expect(owned.status).toBe(200);
    expect(owned.body).toMatchObject({ id: bank.body.mandate, object: 'mandate', status: 'active', payment_method: bank.body.payment_method.id });
    expect((await h.raw('GET', path)).status).toBe(404);
  });

  it.each([
    ['pm_card_visa', 'card', '4242'],
    ['pm_card_mastercard', 'card', '4444'],
    ['pm_usBankAccount_success', 'us_bank_account', '6789'],
  ] as const)('accepts the test method %s and attaches a new pm_', async (method, type, last4) => {
    const customer = await createCustomer();
    const form = setupForm(customer, type, { payment_method: method, ...ONLINE_MANDATE });
    const first = await setup(form);
    const second = await setup(form);
    expect(first.body.status).toBe('succeeded');
    expect(first.body.payment_method[type].last4).toBe(last4);
    expect(first.body.payment_method.id).not.toBe(method);
    expect(second.body.payment_method.id).not.toBe(first.body.payment_method.id);
  });

  it.each([
    ['pm_card_visa_chargeDeclined', 'card_declined', 'generic_decline'],
    ['pm_card_visa_chargeDeclinedInsufficientFunds', 'card_declined', 'insufficient_funds'],
    ['pm_card_chargeDeclinedExpiredCard', 'expired_card', undefined],
  ])('declines the test method %s with 402', async (method, code, declineCode) => {
    const customer = await createCustomer();
    const response = await setup(setupForm(customer, 'card', { payment_method: method }));

    expect(response.status).toBe(402);
    const { error } = response.body;
    expect(error).toMatchObject({ type: 'card_error', code });
    expect(error.decline_code).toBe(declineCode);
    expect(error.setup_intent).toMatchObject({
      object: 'setup_intent',
      status: 'requires_payment_method',
      payment_method: null,
      last_setup_error: { type: 'card_error', code, payment_method: { object: 'payment_method', customer: null } },
    });
    expect((await h.stripe.setupIntents.retrieve(error.setup_intent.id, {}, { stripeAccount: ACCOUNT })).status)
      .toBe('requires_payment_method');
  });

  it('declines a seeded method with its own codes', async () => {
    const customer = await createCustomer();
    await h.seed('payment-method', {
      id: 'pm_frozen', account: ACCOUNT, type: 'card', outcome: 'decline', declineCode: 'insufficient_funds',
    });
    const response = await setup(setupForm(customer, 'card', { payment_method: 'pm_frozen' }));
    expect(response.body.error).toMatchObject({ code: 'card_declined', decline_code: 'insufficient_funds' });
  });

  it('asks for authentication, with a redirect only when there is a return_url', async () => {
    const customer = await createCustomer();
    const redirect = await setup(setupForm(customer, 'card', {
      payment_method: 'pm_card_authenticationRequired', return_url: RETURN_URL,
    }));
    expect(redirect.body).toMatchObject({
      status: 'requires_action',
      next_action: { type: 'redirect_to_url', redirect_to_url: { return_url: RETURN_URL } },
    });
    expect(redirect.body.next_action.redirect_to_url.url).toBe(`${h.base}/setup_intents/${redirect.body.id}`);
    expect(redirect.body.payment_method.customer).toBeNull();

    const sdk = await setup(setupForm(customer, 'card', { payment_method: 'pm_card_authenticationRequired' }));
    expect(sdk.body.next_action.type).toBe('use_stripe_sdk');
  });

  it('asks for microdeposit verification', async () => {
    const customer = await createCustomer();
    await h.seed('payment-method', { id: 'pm_micro', account: ACCOUNT, type: 'us_bank_account', outcome: 'microdeposits' });
    const response = await setup(setupForm(customer, 'us_bank_account', { payment_method: 'pm_micro', ...ONLINE_MANDATE }));

    expect(response.body).toMatchObject({ status: 'requires_action', mandate: null });
    expect(response.body.next_action).toEqual({
      type: 'verify_with_microdeposits',
      verify_with_microdeposits: {
        arrival_date: expect.any(Number),
        hosted_verification_url: `${h.base}/setup_intents/${response.body.id}`,
        microdeposit_type: 'descriptor_code',
      },
    });
  });

  it('requires a mandate for a bank account and does not spend the token', async () => {
    const customer = await createCustomer();
    await h.seed('confirmation-token', { id: 'ctoken_nomandate', account: ACCOUNT, type: 'us_bank_account' });
    const form = setupForm(customer, 'us_bank_account', { confirmation_token: 'ctoken_nomandate' });

    const missing = await setup(form);
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatchObject({ type: 'invalid_request_error', param: 'mandate_data' });
    expect(await h.state('setup-intents')).toEqual([]);
    expect((await setup({ ...form, ...ONLINE_MANDATE })).body.status).toBe('succeeded');
  });

  it('accepts an offline mandate', async () => {
    const customer = await createCustomer();
    const response = await setup(setupForm(customer, 'us_bank_account', {
      payment_method: 'pm_usBankAccount_success',
      'mandate_data[customer_acceptance][type]': 'offline',
    }));
    expect(response.body.status).toBe('succeeded');
  });

  it('rejects a reused token, a type mismatch and another customer’s method', async () => {
    const customer = await createCustomer();
    const other = await createCustomer();
    await h.seed('confirmation-token', { id: 'ctoken_once', account: ACCOUNT, type: 'card' });
    const first = await setup(setupForm(customer, 'card', { confirmation_token: 'ctoken_once' }));
    expect(first.status).toBe(200);

    const before = await h.snapshot();
    const reused = await setup(setupForm(customer, 'card', { confirmation_token: 'ctoken_once' }));
    expect(reused.body.error).toMatchObject({ param: 'confirmation_token' });

    const mismatch = await setup(setupForm(customer, 'us_bank_account', { payment_method: 'pm_card_visa', ...ONLINE_MANDATE }));
    expect(mismatch.body.error).toMatchObject({ type: 'invalid_request_error', param: 'payment_method' });

    const attached = await setup(setupForm(other, 'card', { payment_method: first.body.payment_method.id }));
    expect(attached.body.error).toMatchObject({ param: 'payment_method' });

    expect([reused.status, mismatch.status, attached.status]).toEqual([400, 400, 400]);
    expect(await h.snapshot()).toEqual(before);
  });

  it.each([
    ['customer', { customer: 'cus_missing' }],
    ['payment_method', { payment_method: 'pm_missing' }],
    ['confirmation_token', { payment_method: '', confirmation_token: 'ctoken_missing' }],
  ])('answers 400 resource_missing for an unknown %s in the body', async (param, override) => {
    const customer = await createCustomer();
    const response = await setup(setupForm(customer, 'card', { payment_method: 'pm_card_visa', ...override }));
    expect(response.status).toBe(400);
    expect(response.body.error).toMatchObject({ code: 'resource_missing', param });
  });

  it.each([
    ['confirm', { confirm: 'false' }],
    ['usage', { usage: 'sometimes' }],
    ['payment_method_types', { 'payment_method_types[1]': 'us_bank_account' }],
    ['payment_method_types', { 'payment_method_types[0]': 'sepa_debit' }],
    ['payment_method', { confirmation_token: 'ctoken_extra' }],
    ['return_url', { return_url: '/relative' }],
    ['mandate_data[customer_acceptance][type]', { 'mandate_data[customer_acceptance][type]': 'verbal' }],
    ['mandate_data[customer_acceptance][online][ip_address]', { 'mandate_data[customer_acceptance][type]': 'online' }],
    ['mandate_data[customer_acceptance][online][user_agent]', {
      'mandate_data[customer_acceptance][type]': 'online',
      'mandate_data[customer_acceptance][online][ip_address]': '203.0.113.7',
    }],
    ['expand', { 'expand[0]': 'latest_attempt' }],
  ])('rejects a bad %s', async (param, override) => {
    const customer = await createCustomer();
    const response = await setup(setupForm(customer, 'card', { payment_method: 'pm_card_visa', ...override } as Record<string, string>));
    expect(response.status).toBe(400);
    expect(response.body.error).toMatchObject({ type: 'invalid_request_error', param });
    expect(await h.state('setup-intents')).toEqual([]);
    expect(await h.state('payment-methods')).toEqual([]);
  });

  it('requires confirm, and says it only supports immediate confirmation', async () => {
    const customer = await createCustomer();
    const response = await h.raw('POST', '/v1/setup_intents', {
      account: ACCOUNT,
      form: { customer, 'payment_method_types[0]': 'card', payment_method: 'pm_card_visa' },
    });
    expect(response.status).toBe(400);
    expect(response.body.error.message).toMatch(/only supports immediate confirmation/);
  });

  it('retrieves with expanded customer, method and mandate, in every query encoding', async () => {
    const customer = await createCustomer();
    const created = await setup(setupForm(customer, 'us_bank_account', {
      payment_method: 'pm_usBankAccount_success', ...ONLINE_MANDATE,
    }));
    const id = created.body.id;

    const plain = await h.stripe.setupIntents.retrieve(id, {}, { stripeAccount: ACCOUNT });
    expect(plain.payment_method).toEqual(created.body.payment_method.id);
    expect(plain.customer).toBe(customer);
    expect(plain.mandate).toBe(created.body.mandate);

    const expanded = await h.stripe.setupIntents.retrieve(
      id, { expand: ['payment_method', 'customer', 'mandate'] }, { stripeAccount: ACCOUNT },
    );
    expect(expanded.customer).toMatchObject({ id: customer, object: 'customer' });
    expect(expanded.payment_method).toMatchObject({ object: 'payment_method' });
    expect(expanded.mandate).toMatchObject({ id: created.body.mandate, object: 'mandate', status: 'active' });

    for (const query of [
      'expand[]=customer&expand[]=mandate',
      'expand[0]=customer&expand[1]=mandate',
      'expand=customer&expand=mandate',
    ]) {
      const response = await h.raw('GET', `/v1/setup_intents/${id}?${query}`, { account: ACCOUNT });
      expect(response.body.customer.id).toBe(customer);
      expect(response.body.mandate.object).toBe('mandate');
      expect(typeof response.body.payment_method).toBe('string');
    }
  });
});

describe('payment methods', () => {
  it('reads a full card and bank account', async () => {
    await h.seed('payment-method', { id: 'pm_card', account: ACCOUNT, type: 'card' });
    await h.seed('payment-method', { id: 'pm_bank', account: ACCOUNT, type: 'us_bank_account' });

    const card = await h.stripe.paymentMethods.retrieve('pm_card', {}, { stripeAccount: ACCOUNT });
    expect(card).toMatchObject({ object: 'payment_method', type: 'card', customer: null, livemode: false });
    expect(Object.keys(card.card!)).toEqual(expect.arrayContaining([
      'brand', 'display_brand', 'last4', 'exp_month', 'exp_year', 'fingerprint', 'funding', 'country',
      'checks', 'networks', 'three_d_secure_usage', 'wallet', 'generated_from', 'regulated_status',
    ]));

    const bank = await h.stripe.paymentMethods.retrieve('pm_bank', {}, { stripeAccount: ACCOUNT });
    expect(Object.keys(bank.us_bank_account!)).toEqual(expect.arrayContaining([
      'bank_name', 'account_type', 'account_holder_type', 'last4', 'routing_number', 'fingerprint',
      'networks', 'financial_connections_account', 'status_details',
    ]));
  });

  it('rejects impossible seeds', async () => {
    for (const params of [
      { type: 'us_bank_account', outcome: 'authenticate' },
      { type: 'card', outcome: 'microdeposits' },
      { type: 'card', declineCode: 'insufficient_funds' },
      { type: 'card', account: 'acct_unknown' },
      { type: 'card', account: ACCOUNT, customer: 'cus_missing' },
    ]) {
      const response = await h.trySeed('payment-method', params);
      expect(response.body.ok, JSON.stringify(params)).toBe(false);
      expect(response.status).toBeLessThan(500);
    }
    expect(await h.state('payment-methods')).toEqual([]);
  });
});

describe('hosted step and complete-setup-intent', () => {
  async function pending(method: string, extra: Record<string, string> = {}) {
    const customer = await createCustomer();
    const type = method === 'pm_micro' ? 'us_bank_account' : 'card';
    if (method === 'pm_micro') {
      await h.seed('payment-method', { id: method, account: ACCOUNT, type, outcome: 'microdeposits' });
    }
    const response = await setup(setupForm(customer, type, { payment_method: method, ...ONLINE_MANDATE, ...extra }));
    expect(response.body.status).toBe('requires_action');
    return { customer, intent: response.body };
  }
  const read = (id: string) =>
    h.stripe.setupIntents.retrieve(id, { expand: ['payment_method'] }, { stripeAccount: ACCOUNT });

  it.each([
    ['succeed', 'succeeded', 'succeeded'],
    ['fail', 'failed', 'requires_payment_method'],
  ])('%s redirects card authentication to return_url', async (button, redirectStatus, status) => {
    const { intent } = await pending('pm_card_authenticationRequired', { return_url: `${RETURN_URL}?session=1` });
    const page = await fetch(intent.next_action.redirect_to_url.url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`/setup_intents/${intent.id}/succeed`);
    expect(html).toContain(`/setup_intents/${intent.id}/fail`);

    const submitted = await fetch(`${h.base}/setup_intents/${intent.id}/${button}`, { method: 'POST', redirect: 'manual' });
    expect(submitted.status).toBe(303);
    const location = new URL(submitted.headers.get('location')!);
    expect(Object.fromEntries(location.searchParams)).toEqual({
      session: '1',
      setup_intent: intent.id,
      setup_intent_client_secret: intent.client_secret,
      redirect_status: redirectStatus,
    });
    expect((await read(intent.id)).status).toBe(status);
  });

  it('verifies microdeposits on the hosted page without redirecting', async () => {
    const { customer, intent } = await pending('pm_micro', { return_url: RETURN_URL });
    const submitted = await fetch(`${h.base}/setup_intents/${intent.id}/succeed`, { method: 'POST', redirect: 'manual' });
    expect(submitted.status).toBe(200);
    expect(await submitted.text()).toContain('succeeded');
    const done = await read(intent.id);
    expect(done.status).toBe('succeeded');
    expect(done.mandate).toMatch(/^mandate_/);
    expect(done.payment_method).toMatchObject({ customer });
  });

  it('completes through the control action, without a webhook', async () => {
    const { customer, intent } = await pending('pm_card_authenticationRequired');
    const result = await h.action('complete-setup-intent', { setupIntentId: intent.id });
    expect(result).toMatchObject({ object: { id: intent.id, status: 'succeeded', next_action: null }, eventIds: [] });
    expect((await read(intent.id)).payment_method).toMatchObject({ customer });
    expect(h.received).toEqual([]);
  });

  it('records a failure through the control action', async () => {
    const { intent } = await pending('pm_micro');
    const result = await h.action('complete-setup-intent', { setupIntentId: intent.id, outcome: 'failure' });
    expect(result.object).toMatchObject({
      status: 'requires_payment_method',
      payment_method: null,
      mandate: null,
      last_setup_error: { code: 'payment_method_microdeposit_failed' },
    });
  });

  it('rejects completing a finished or unknown SetupIntent and changes nothing', async () => {
    const { intent } = await pending('pm_card_authenticationRequired');
    await h.action('complete-setup-intent', { setupIntentId: intent.id });
    const before = await h.snapshot();

    const again = await h.tryAction('complete-setup-intent', { setupIntentId: intent.id, outcome: 'failure' });
    expect(again.status).toBe(400);
    expect((await h.tryAction('complete-setup-intent', { setupIntentId: 'seti_missing' })).status).toBe(404);
    const hosted = await fetch(`${h.base}/setup_intents/${intent.id}/fail`, { method: 'POST', redirect: 'manual' });
    expect(hosted.status).toBe(400);
    expect(await h.snapshot()).toEqual(before);
  });
});

describe('through the official SDK', () => {
  it('confirms a SetupIntent for a customer seeded on the account', async () => {
    await h.seed('customer', { id: 'cus_seeded', email: 'payer@example.test', account: ACCOUNT });
    const intent = await h.stripe.setupIntents.create(
      {
        customer: 'cus_seeded', confirm: true, payment_method_types: ['card'], payment_method: 'pm_card_visa',
        expand: ['payment_method'],
      },
      { stripeAccount: ACCOUNT, idempotencyKey: 'sdk-setup' },
    );
    expect(intent).toMatchObject({ status: 'succeeded', payment_method: { object: 'payment_method' } });

    await expect(h.stripe.setupIntents.create(
      {
        customer: 'cus_seeded', confirm: true, payment_method_types: ['card'],
        payment_method: 'pm_card_visa_chargeDeclinedInsufficientFunds',
      },
      { stripeAccount: ACCOUNT },
    )).rejects.toMatchObject({
      type: 'StripeCardError',
      statusCode: 402,
      code: 'card_declined',
      decline_code: 'insufficient_funds',
      setup_intent: { status: 'requires_payment_method' },
    });
  });
});
