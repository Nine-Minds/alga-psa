import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, OTHER_ACCOUNT, startPaymentsHarness, type PaymentsHarness } from './helpers/payments';

let h: PaymentsHarness;
beforeAll(async () => { h = await startPaymentsHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const createCustomer = (key: string, form: Record<string, string> = { name: 'Payer' }, account = ACCOUNT) =>
  h.raw('POST', '/v1/customers', { account, key, form });

async function setupForm(method: string, account = ACCOUNT): Promise<Record<string, string>> {
  const customer = await h.raw('POST', '/v1/customers', { account, form: { name: 'Payer' } });
  return {
    customer: customer.body.id,
    confirm: 'true',
    'payment_method_types[0]': 'card',
    payment_method: method,
  };
}

const setup = (key: string, form: Record<string, string>, account = ACCOUNT) =>
  h.raw('POST', '/v1/setup_intents', { account, key, form });

describe('Idempotency-Key', () => {
  it('replays a successful customer and SetupIntent without creating another', async () => {
    const first = await createCustomer('cus-1');
    const replay = await createCustomer('cus-1');
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect(await h.state('customers')).toHaveLength(1);

    const form = await setupForm('pm_card_visa');
    const created = await setup('seti-1', form);
    const again = await setup('seti-1', form);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(created.body);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await h.state('setup-intents')).toHaveLength(1);
    expect(await h.state('payment-methods')).toHaveLength(1);
  });

  it('replays a confirmation token result although the token is spent', async () => {
    const form = await setupForm('');
    await h.seed('confirmation-token', { id: 'ctoken_replay', account: ACCOUNT, type: 'card' });
    delete form.payment_method;
    form.confirmation_token = 'ctoken_replay';
    const created = await setup('seti-token', form);
    const again = await setup('seti-token', form);
    expect(again.body).toEqual(created.body);
  });

  it('replays a 402', async () => {
    const form = await setupForm('pm_card_visa_chargeDeclined');
    const declined = await setup('declined', form);
    const again = await setup('declined', form);
    expect(again.status).toBe(402);
    expect(again.body).toEqual(declined.body);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await h.state('setup-intents')).toHaveLength(1);
  });

  it('ignores the order of parameters', async () => {
    const first = await createCustomer('ordered', { name: 'A', phone: '1' });
    const second = await createCustomer('ordered', { phone: '1', name: 'A' });
    expect(second.body.id).toBe(first.body.id);
  });

  it('rejects the same key with different parameters', async () => {
    await createCustomer('changed', { name: 'A' });
    const response = await createCustomer('changed', { name: 'B' });
    expect(response.status).toBe(400);
    expect(response.body.error.type).toBe('idempotency_error');
    expect(await h.state('customers')).toHaveLength(1);
  });

  it('keeps keys apart by account and by path', async () => {
    const mine = await createCustomer('shared');
    const theirs = await createCustomer('shared', { name: 'Payer' }, OTHER_ACCOUNT);
    expect(theirs.body.id).not.toBe(mine.body.id);
    expect(theirs.headers.get('idempotent-replayed')).toBeNull();

    const setupResponse = await setup('shared', await setupForm('pm_card_visa'));
    expect(setupResponse.status).toBe(200);
    expect(setupResponse.body.object).toBe('setup_intent');
  });

  it('does not save a validation failure', async () => {
    const form = await setupForm('pm_card_visa');
    const invalid = await setup('retry', { ...form, confirm: 'false' });
    expect(invalid.status).toBe(400);
    const fixed = await setup('retry', form);
    expect(fixed.status).toBe(200);
    expect(fixed.headers.get('idempotent-replayed')).toBeNull();
  });

  it.each([
    ['customers.create', 500, 'api_error'],
    ['setup_intents.create', 402, 'card_error'],
  ])('does not save an injected %s fault', async (operation, status, code) => {
    const form = await setupForm('pm_card_visa');
    await h.ok('/control/stripe/faults/operation-fault/arm', { operation, status, code });
    const send = () => operation === 'customers.create' ? createCustomer('faulted') : setup('faulted', form);
    expect((await send()).status).toBe(status);
    const retried = await send();
    expect(retried.status).toBe(200);
    expect(retried.headers.get('idempotent-replayed')).toBeNull();
  });

  it('forgets keys on reset', async () => {
    await createCustomer('reset-me', { name: 'A' });
    await h.reset();
    const response = await createCustomer('reset-me', { name: 'B' });
    expect(response.status).toBe(200);
    expect(response.body.name).toBe('B');
  });

  it('still ignores the key on Checkout', async () => {
    const form = {
      mode: 'payment',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': '100',
      success_url: 'http://127.0.0.1/ok',
    };
    const first = await h.raw('POST', '/v1/checkout/sessions', { key: 'checkout', form });
    const second = await h.raw('POST', '/v1/checkout/sessions', { key: 'checkout', form });
    expect(second.body.id).not.toBe(first.body.id);
  });
});
