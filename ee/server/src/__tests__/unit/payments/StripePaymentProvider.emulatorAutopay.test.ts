import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '../../../../../../packages/emulators/stripe/src/index';
import { StripePaymentProvider, StripeTenantAccountMismatchError } from '../../../lib/payments/StripePaymentProvider';

// Autopay continuity: an off-session charge runs through the tenant's own bound account, using the
// real provider, Stripe SDK and the repository emulator's HTTP surface. The platform key must never
// be a substitute when the tenant has no usable credentials.
const { config, secrets } = vi.hoisted(() => ({
  config: {
    config_id: 'cfg-autopay', tenant: 'tenant_autopay', provider_type: 'stripe', is_enabled: true,
    credentials_vault_path: 'tenant/tenant_autopay/stripe_payment_secret_key',
    configuration: { publishable_key: 'pk_test_algasim', stripe_account_id: 'acct_review_4089' } as Record<string, unknown>,
  },
  secrets: { getTenantSecret: vi.fn(), getAppSecret: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({ transaction: async (fn: any) => fn({ fn: { now: () => new Date() } }) })),
  tenantDb: vi.fn(() => ({ table: () => ({ where: () => ({
    first: async () => (config.is_enabled ? config : undefined),
    forUpdate: () => ({ first: async () => config }),
    update: async (patch: any) => { Object.assign(config, patch); return 1; },
  }) }) })),
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn(async () => secrets) }));

const SECRET_KEY = 'sk_test_algasim';
let host: EmulatorHost;
let stripeBase: string;
let controlBase: string;
let sdk: Stripe;
const originalBaseUrl = process.env.STRIPE_API_BASE_URL;
const originalPlatformKey = process.env.STRIPE_SECRET_KEY;

async function control(path: string, body: unknown = {}) {
  const response = await fetch(`${controlBase}/control/stripe/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json() as any;
  if (!response.ok || !result.ok) throw new Error(`${path}: ${JSON.stringify(result)}`);
  return result.result;
}

async function intentsFor(customer: string) {
  return (await sdk.paymentIntents.list({ customer })).data;
}

function chargeRequest(attempt: string, paymentMethodId = 'pm_autopay_ok') {
  return {
    amount: 12500, currency: 'USD', customerId: 'cus_autopay_legacy', paymentMethodId,
    invoiceId: 'inv_autopay_1', clientId: 'client_autopay', billingProfileId: 'profile_autopay',
    attemptId: attempt, idempotencyKey: `autopay:${attempt}`, description: 'Invoice INV-AUTOPAY-1',
  };
}

describe('autopay through the tenant-bound Stripe account', () => {
  beforeAll(async () => {
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform');
    host = new EmulatorHost({ emulators: [stripeEmulator], controlPort: 0, ports: { stripe: 0 }, log() {} });
    const addresses = await host.start();
    stripeBase = `http://127.0.0.1:${addresses.ports.stripe}`;
    controlBase = `http://127.0.0.1:${addresses.controlPort}`;
    process.env.STRIPE_API_BASE_URL = stripeBase;
    process.env.STRIPE_SECRET_KEY = 'sk_test_platform_must_not_be_used';
    sdk = new Stripe(SECRET_KEY, { host: '127.0.0.1', port: addresses.ports.stripe, protocol: 'http' });
    await control('seed/customer', { id: 'cus_autopay_legacy', email: 'autopay@example.invalid', name: 'Autopay customer',
      metadata: { tenant_id: 'tenant_autopay', client_id: 'client_autopay', billing_profile_id: 'profile_autopay', stripe_account_id: 'acct_review_4089' } });
    await control('seed/payment-method', { id: 'pm_autopay_ok', type: 'card', customer: 'cus_autopay_legacy', card: { last4: '4242' }, isDefault: true });
    await control('seed/payment-method', { id: 'pm_autopay_declined', type: 'card', customer: 'cus_autopay_legacy', card: { last4: '0002' },
      outcome: 'decline', declineCode: 'generic_decline' });
  });

  beforeEach(async () => {
    config.is_enabled = true;
    config.configuration = { publishable_key: 'pk_test_algasim', stripe_account_id: 'acct_review_4089' };
    secrets.getTenantSecret.mockImplementation(async (_tenant: string, name: string) =>
      name === 'stripe_payment_secret_key' ? SECRET_KEY : 'whsec_algasim');
    secrets.getAppSecret.mockReset();
    await control('seed/config', { secretKey: SECRET_KEY, accountId: 'acct_review_4089' });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await host?.stop();
    if (originalBaseUrl === undefined) delete process.env.STRIPE_API_BASE_URL;
    else process.env.STRIPE_API_BASE_URL = originalBaseUrl;
    if (originalPlatformKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = originalPlatformKey;
  });

  it('charges the saved card off-session with tenant metadata and replays retries idempotently', async () => {
    const first = await new StripePaymentProvider('tenant_autopay').chargeSavedPaymentMethod(chargeRequest('attempt-ok'));
    expect(first).toMatchObject({ status: 'succeeded' });
    const retry = await new StripePaymentProvider('tenant_autopay').chargeSavedPaymentMethod(chargeRequest('attempt-ok'));
    expect(retry.paymentIntentId).toBe(first.paymentIntentId);

    const intents = await intentsFor('cus_autopay_legacy');
    expect(intents.filter((intent) => intent.id === first.paymentIntentId)).toHaveLength(1);
    expect(intents.find((intent) => intent.id === first.paymentIntentId)).toMatchObject({
      amount: 12500, currency: 'usd', payment_method: 'pm_autopay_ok', status: 'succeeded',
      metadata: { tenant_id: 'tenant_autopay', invoice_id: 'inv_autopay_1', autopay_attempt_id: 'attempt-ok' },
    });
    expect(secrets.getAppSecret).not.toHaveBeenCalled();
  });

  it('maps a declined off-session card to a failed attempt with the decline code', async () => {
    const result = await new StripePaymentProvider('tenant_autopay').chargeSavedPaymentMethod(chargeRequest('attempt-declined', 'pm_autopay_declined'));
    expect(result).toMatchObject({ status: 'failed', failureCode: 'card_declined', declineCode: 'generic_decline' });
    expect(result.paymentIntentId).toMatch(/^pi_/);
  });

  it('refuses to charge when the credentials now reach a different Stripe account', async () => {
    const before = (await intentsFor('cus_autopay_legacy')).length;
    await control('seed/config', { accountId: 'acct_review_other' });
    await expect(new StripePaymentProvider('tenant_autopay').chargeSavedPaymentMethod(chargeRequest('attempt-mismatch')))
      .rejects.toMatchObject({ cause: expect.any(StripeTenantAccountMismatchError) });
    await control('seed/config', { accountId: 'acct_review_4089' });
    expect(await intentsFor('cus_autopay_legacy')).toHaveLength(before);
  });

  it('never falls back to the platform key when the tenant has no usable Stripe credentials', async () => {
    const before = (await intentsFor('cus_autopay_legacy')).length;
    config.is_enabled = false;
    await expect(new StripePaymentProvider('tenant_autopay').chargeSavedPaymentMethod(chargeRequest('attempt-disconnected')))
      .rejects.toThrow('stripe-import/no-tenant-stripe-account');
    config.is_enabled = true;
    secrets.getTenantSecret.mockResolvedValue(null);
    await expect(new StripePaymentProvider('tenant_autopay').chargeSavedPaymentMethod(chargeRequest('attempt-no-key')))
      .rejects.toThrow('stripe-import/no-tenant-stripe-account');
    expect(secrets.getAppSecret).not.toHaveBeenCalled();
    expect(await intentsFor('cus_autopay_legacy')).toHaveLength(before);
  });
});
