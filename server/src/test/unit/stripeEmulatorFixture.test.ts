import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetStripeEmulator, storeStripeEmulatorCredentials } from '../e2e/helpers/stripeEmulatorFixture';

describe('local Stripe Playwright fixture credentials', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses disposable credentials for tenant writes, emulator requests, and the opt-in web server', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_live_operator_fixture');
    vi.stubEnv('stripe_secret_key', 'rk_live_operator_fixture');
    vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'pk_live_operator_fixture');
    vi.stubEnv('stripe_publishable_key', 'pk_live_operator_lowercase_fixture');
    vi.stubEnv('STRIPE_PAYMENT_WEBHOOK_SECRET', 'whsec_operator_fixture');
    vi.stubEnv('stripe_payment_webhook_secret', 'whsec_operator_lowercase_fixture');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_saas_fixture');
    vi.stubEnv('PLAYWRIGHT_PAYMENT_LINKS', '1');
    vi.stubEnv('PLAYWRIGHT_SKIP_WEB_SERVER', 'false');
    vi.stubEnv('CI', '');

    const setTenantSecret = vi.fn(async () => undefined);
    const control = vi.fn(async () => undefined);
    const tenant = 'tenant-fixture';
    const webhookTarget = 'http://callback.test/api/webhooks/stripe/payments';

    await storeStripeEmulatorCredentials({ setTenantSecret }, tenant);
    await resetStripeEmulator(control, webhookTarget);

    expect(setTenantSecret.mock.calls).toEqual([
      [tenant, 'stripe_payment_secret_key', 'sk_test_algasim'],
      [tenant, 'stripe_payment_webhook_secret', 'whsec_algasim'],
    ]);
    expect(control.mock.calls).toEqual([
      ['reset', {}],
      ['seed/config', { secretKey: 'sk_test_algasim', publishableKey: 'pk_test_algasim', webhookSecret: 'whsec_algasim', webhookTarget }],
    ]);

    const expectedWebServerEnv = {
      STRIPE_SECRET_KEY: 'sk_test_algasim',
      stripe_secret_key: 'sk_test_algasim',
      NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_algasim',
      stripe_publishable_key: 'pk_test_algasim',
      STRIPE_PAYMENT_WEBHOOK_SECRET: 'whsec_algasim',
      stripe_payment_webhook_secret: 'whsec_algasim',
      STRIPE_WEBHOOK_SECRET: 'whsec_saas_fixture',
    };

    // Use Nx's loader in a fresh Node process so Vite cannot resolve the config's imports.
    const configPath = fileURLToPath(new URL('../../../playwright.config.ts', import.meta.url));
    execFileSync(process.execPath, [
      '--input-type=module',
      '--eval',
      `
        import assert from 'node:assert/strict';
        import { loadConfigFile } from '@nx/devkit/internal.js';

        const config = await loadConfigFile(process.argv[1]);
        const expected = JSON.parse(process.argv[2]);
        const actual = Object.fromEntries(
          Object.keys(expected).map(key => [key, config.webServer?.env?.[key]]),
        );
        assert.deepEqual(actual, expected);
      `,
      configPath,
      JSON.stringify(expectedWebServerEnv),
    ], { cwd: fileURLToPath(new URL('../../../', import.meta.url)) });
  });
});
