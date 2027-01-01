import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getAppSecret, stripeConstructor } = vi.hoisted(() => ({ getAppSecret: vi.fn(), stripeConstructor: vi.fn() }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getAppSecret }) }));
vi.mock('stripe', () => ({ default: stripeConstructor }));

import { createOperatorStripeClient, getOperatorStripeConfig } from '../../../lib/payments/operatorStripeConfig';

const originalStripeSecretKey = process.env.STRIPE_SECRET_KEY;

describe('operator Stripe configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = originalStripeSecretKey;
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', undefined);
    delete process.env.STRIPE_SECRET_KEY;
    getAppSecret.mockImplementation(async (key: string) => ({
      stripe_secret_key: 'sk_test_platform', stripe_webhook_secret: 'whsec_saas',
      stripe_payment_webhook_secret: 'whsec_client_payments', stripe_publishable_key: 'pk_platform',
    }[key] ?? null));
    stripeConstructor.mockImplementation(function (key: string) { return { key }; });
  });

  it('preserves operator access to app credentials and platform environment fallback', async () => {
    await expect(getOperatorStripeConfig()).resolves.toMatchObject({ secretKey: 'sk_test_platform', webhookSecret: 'whsec_saas', publishableKey: 'pk_platform' });
    getAppSecret.mockResolvedValue(null);
    process.env.STRIPE_SECRET_KEY = 'sk_test_environment';
    await expect(createOperatorStripeClient()).resolves.toMatchObject({ key: 'sk_test_environment' });
    expect(stripeConstructor).toHaveBeenCalledWith('sk_test_environment', expect.any(Object));
  });
  it('fails closed when only the client payment signing secret is configured', async () => {
    getAppSecret.mockImplementation(async (name: string) => ({
      stripe_secret_key: 'sk_test_platform', stripe_payment_webhook_secret: 'whsec_client', stripe_publishable_key: 'pk_platform',
    }[name] ?? null));
    await expect(getOperatorStripeConfig()).resolves.toBeNull();
    expect(getAppSecret).not.toHaveBeenCalledWith('stripe_payment_webhook_secret');
  });

  it('validates only the dedicated signature for SaaS events', async () => {
    const { default: Stripe } = await vi.importActual<typeof import('stripe')>('stripe');
    const config = await getOperatorStripeConfig();
    const payload = JSON.stringify({ id: 'evt_saas', type: 'customer.subscription.updated' });
    const signature = (secret: string) => Stripe.webhooks.generateTestHeaderString({ payload, secret });
    expect(Stripe.webhooks.constructEvent(payload, signature('whsec_saas'), config!.webhookSecret).type)
      .toBe('customer.subscription.updated');
    expect(() => Stripe.webhooks.constructEvent(payload, signature('whsec_client_payments'), config!.webhookSecret)).toThrow();
  });

});
