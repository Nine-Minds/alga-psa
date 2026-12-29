/** @vitest-environment node */
import { expect, it, vi } from 'vitest';
import { listLegacyStripeWebhookTenants } from '../../../../../ee/server/src/lib/payments/stripeWebhookEvents';

const mocks = vi.hoisted(() => ({ retrieve: vi.fn(), update: vi.fn() }));
vi.mock('stripe', () => ({
  default: class Stripe {
    webhookEndpoints = { retrieve: mocks.retrieve, update: mocks.update };
  },
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('@alga-psa/db', () => ({
  getConnection: async () => ({}),
  tenantDb: (_db: unknown, tenant: string) => ({
    unscoped: () => ({ where: () => ({ distinct: async () => [{ tenant: 'first' }, { tenant: 'second' }] }) }),
    table: () => ({ where: () => ({ first: async () => ({ configuration: { webhook_endpoint_id: tenant } }) }) }),
  }),
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getTenantSecret: async () => 'stripe-api-fixture' }),
}));

it('T032 reports only enabled tenants whose endpoint has yet to move and does not modify Stripe', async () => {
  vi.stubEnv('STRIPE_WEBHOOK_BASE_URL', 'https://example.test');
  const root = 'https://example.test/api/webhooks/stripe/payments';
  let firstMoved = false;
  let firstEnabled = false;
  mocks.retrieve.mockImplementation(async (endpoint: string) => ({
    url: endpoint === 'first' && !firstMoved ? root : `${root}/${endpoint}`,
    enabled_events: [], status: endpoint === 'first' && firstMoved && !firstEnabled ? 'disabled' : 'enabled',
  }));
  try {
    expect(await listLegacyStripeWebhookTenants()).toEqual(['first']);
    firstMoved = true;
    expect(await listLegacyStripeWebhookTenants()).toEqual(['first']);
    firstEnabled = true;
    expect(await listLegacyStripeWebhookTenants()).toEqual([]);
    expect(mocks.update).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
