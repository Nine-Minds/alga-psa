import { createServer, type Server } from 'node:http';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '../../../../../../packages/emulators/stripe/src/index';

const state = vi.hoisted(() => ({
  row: null as any,
  secrets: new Map<string, string>(),
  holdWebhookWrite: undefined as (() => Promise<void>) | undefined,
}));

const fakeKnex: any = {
  fn: { now: () => new Date() },
  raw: (sql: string) => ({ __raw: sql }),
  transaction: async (fn: any) => fn(fakeKnex),
};

vi.mock('@alga-psa/auth', () => ({
  hasPermission: vi.fn(async () => true),
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-emulator' }, ...args),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn(async () => ({
  getTenantSecret: vi.fn(async (_tenant: string, name: string) => state.secrets.get(name) ?? null),
  setTenantSecret: vi.fn(async (_tenant: string, name: string, value: string) => {
    if (name.startsWith('stripe_payment_webhook_secret_') && state.holdWebhookWrite) {
      const hold = state.holdWebhookWrite;
      state.holdWebhookWrite = undefined;
      await hold();
    }
    state.secrets.set(name, value);
  }),
  deleteTenantSecret: vi.fn(async (_tenant: string, name: string) => { state.secrets.delete(name); }),
})) }));
vi.mock('@/lib/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: fakeKnex, tenant: 'tenant-emulator' })) }));
vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn(() => ({ table: () => ({
  where() { return this; },
    first: async () => state.row && { ...state.row },
    forUpdate: () => ({ first: async () => state.row && { ...state.row } }),
    update: async (patch: any) => {
      if (!state.row) return 0;
      if (patch.configuration?.__raw) {
        const { webhook_endpoint_id: _removed, ...configuration } = state.row.configuration;
        state.row = { ...state.row, ...patch, configuration };
      } else state.row = { ...state.row, ...patch };
      return 1;
    },
  insert: async (row: any) => { state.row = { config_id: 'cfg-emulator', ...row }; return 1; },
}) })) }));

import { connectStripeAction, disconnectStripeAction, retryStripeWebhookConfigurationAction } from '../../../lib/actions/payment-actions';

const CALLBACK_PATH = '/api/webhooks/stripe/payments/tenant-emulator';

describe('Stripe credential save through shared SDK transport and emulator', () => {
  let host: EmulatorHost;
  let controlBase: string;
  let callback: Server;
  let callbackBase: string;
  let stripe: Stripe;
  const received: Array<{ payload: string; signature: string }> = [];
  const credentials = { secretKey: 'sk_test_algasim', publishableKey: 'pk_test_algasim' };

  async function control(path: string, body: unknown) {
    const response = await fetch(`${controlBase}/control/stripe/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return (await response.json()).result;
  }

  async function expectSignedCheckout() {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment', success_url: `${callbackBase}/success`,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', product_data: { name: 'Fixture' }, unit_amount: 100 } }],
    });
    const { eventId } = await control('actions/complete-session', { sessionId: session.id });
    const secret = state.secrets.get(state.row.webhook_secret_vault_path.split('/').pop());
    if (!secret) throw new Error('The winning configuration did not publish its secret');
    const deliveries = () => received.map(({ payload, signature }) => Stripe.webhooks.constructEvent(payload, signature, secret))
      .filter(event => event.id === eventId).map(event => event.type);
    expect(deliveries()).toEqual(['checkout.session.completed']);
    await control('actions/redeliver-event', { eventId });
    expect(deliveries()).toEqual(['checkout.session.completed', 'checkout.session.completed']);
    const response = await fetch(`${controlBase}/control/stripe/state/webhook-deliveries`);
    expect(response.ok).toBe(true);
    const { result } = await response.json();
    expect(result.filter((delivery: { eventId: string }) => delivery.eventId === eventId)).toMatchObject([
      { attempt: 1, status: 200, target: `${callbackBase}${CALLBACK_PATH}` },
      { attempt: 2, status: 200, target: `${callbackBase}${CALLBACK_PATH}` },
    ]);
  }

  beforeAll(async () => {
    callback = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.url !== CALLBACK_PATH) {
        res.writeHead(404).end();
        return;
      }
      received.push({ payload: Buffer.concat(chunks).toString(), signature: String(req.headers['stripe-signature']) });
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve, reject) => {
      callback.once('error', reject);
      callback.listen(0, '127.0.0.1', resolve);
    });
    const address = callback.address();
    if (!address || typeof address === 'string') throw new Error('No webhook fixture address');
    callbackBase = `http://127.0.0.1:${address.port}`;
    vi.stubEnv('STRIPE_WEBHOOK_BASE_URL', callbackBase);
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_algasim_platform');
    host = new EmulatorHost({ emulators: [stripeEmulator], controlPort: 0, ports: { stripe: 0 }, log() {} });
    const addresses = await host.start();
    vi.stubEnv('STRIPE_API_BASE_URL', `http://127.0.0.1:${addresses.ports.stripe}`);
    controlBase = `http://127.0.0.1:${addresses.controlPort}`;
    stripe = new Stripe(credentials.secretKey, { host: '127.0.0.1', port: addresses.ports.stripe, protocol: 'http' });
  });

  beforeEach(async () => {
    state.row = null;
    state.secrets.clear();
    state.holdWebhookWrite = undefined;
    received.length = 0;
    await control('reset', {});
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await host?.stop();
    if (callback) await new Promise<void>((resolve, reject) => callback.close(error => error ? reject(error) : resolve()));
  });

  it('verifies and saves credentials, then preserves the binding through disconnect and reconnect', async () => {
    const first = await connectStripeAction(credentials);
    expect(first.success).toBe(true);
    expect(state.row.configuration).toMatchObject({ stripe_account_id: 'acct_platform_algasim', stripe_credential_fingerprint: expect.any(String) });
    expect(state.secrets.get(state.row.configuration.stripe_secret_key_name)).toBe(credentials.secretKey);
    expect(state.secrets.get(state.row.webhook_secret_vault_path.split('/').pop())).toMatch(/^whsec_/);

    expect((await disconnectStripeAction()).success).toBe(true);
    expect(state.row.configuration.stripe_account_id).toBe('acct_platform_algasim');
    expect((await connectStripeAction(credentials)).success).toBe(true);
    expect(state.row.configuration.stripe_account_id).toBe('acct_platform_algasim');
  });
  it('delivers and verifies signed Checkout events after same-URL webhook replacement', async () => {
    expect((await connectStripeAction(credentials)).success).toBe(true);
    const obsoleteId = state.row.configuration.webhook_endpoint_id;
    expect((await retryStripeWebhookConfigurationAction()).success).toBe(true);
    const replacementId = state.row.configuration.webhook_endpoint_id;
    expect(replacementId).not.toBe(obsoleteId);
    expect((await stripe.webhookEndpoints.list()).data).toEqual([
      expect.objectContaining({ id: replacementId, url: `${callbackBase}${CALLBACK_PATH}` }),
    ]);
    await expectSignedCheckout();
  });

  it('keeps delivering to the winning endpoint after a losing Connect discards its same-URL endpoint', async () => {
    let signalStaged!: () => void;
    let releaseStaged!: () => void;
    const staged = new Promise<void>(resolve => { signalStaged = resolve; });
    const release = new Promise<void>(resolve => { releaseStaged = resolve; });
    state.holdWebhookWrite = async () => { signalStaged(); await release; };
    const losing = connectStripeAction(credentials);
    try {
      await Promise.race([staged, losing.then(() => { throw new Error('Connect did not stage its webhook'); })]);
      expect((await connectStripeAction(credentials)).success).toBe(true);
    } finally {
      releaseStaged();
    }
    expect((await losing).success).toBe(false);
    expect((await stripe.webhookEndpoints.list()).data).toEqual([
      expect.objectContaining({ id: state.row.configuration.webhook_endpoint_id }),
    ]);
    expect(state.secrets.size).toBe(2);
    await expectSignedCheckout();
  });
});
