/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import Stripe from 'stripe';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';

const mocks = vi.hoisted(() => ({
  connection: vi.fn(),
  retrieve: vi.fn(),
  getTenantSecret: vi.fn(),
  getAppSecret: vi.fn(),
  migrate: vi.fn(),
  paymentService: vi.fn(),
  processEvent: vi.fn(),
}));

vi.mock('stripe', async importOriginal => {
  const { default: RealStripe } = await importOriginal<typeof import('stripe')>();
  return {
    default: class extends RealStripe {
      webhookEndpoints = { retrieve: mocks.retrieve } as unknown as Stripe.WebhookEndpointsResource;
    },
  };
});
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: mocks.connection }));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  getConnection: mocks.connection,
}));
vi.mock('@alga-psa/core/secrets', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/core/secrets')>(),
  getSecretProviderInstance: async () => mocks,
}));
vi.mock('@alga-psa/core/rateLimit', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/core/rateLimit')>(),
  limitPublicIngress: async () => null,
}));
vi.mock('@enterprise/lib/payments', async () => ({
  ...await import('../../../../../ee/server/src/lib/payments/legacyStripeKeyring'),
  migrateStripeWebhookEndpointOnDemand: mocks.migrate,
  PaymentService: { create: mocks.paymentService },
  createStripePaymentProvider: () => ({ parseWebhookEvent: JSON.parse }),
}));

import {
  getLegacyStripeKeyring, invalidateLegacyStripeKeyring, refreshLegacyStripeKeyring,
} from '../../../../../ee/server/src/lib/payments/legacyStripeKeyring';
import { register } from '@/instrumentation';
import { GET, POST } from '../../../../../packages/integrations/src/webhooks/stripe/payments';

const base = 'https://stripe-review.example.test';
const root = `${base}/api/webhooks/stripe/payments`;
const platformKey = randomUUID();
let knex: Knex;
let trx: Knex.Transaction;

beforeAll(async () => {
  knex = await createTestDbConnection({ recreate: false });
}, 600_000);
afterAll(async () => { await knex?.destroy(); });

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
  vi.stubEnv('STRIPE_WEBHOOK_BASE_URL', base);
  vi.stubEnv('STRIPE_LEGACY_PAYMENTS_RETIRED', 'false');
  invalidateLegacyStripeKeyring();
  trx = await knex.transaction();
  // Shadow the config table on this connection so discovery reads only fixture tenants.
  await trx.raw(`CREATE TEMP TABLE payment_provider_configs (
    tenant uuid PRIMARY KEY, provider_type text, is_enabled boolean, configuration jsonb
  ) ON COMMIT DROP`);
  mocks.connection.mockResolvedValue(trx);
  mocks.getAppSecret.mockResolvedValue(platformKey);
  mocks.paymentService.mockResolvedValue({ processWebhookEvent: mocks.processEvent });
  mocks.processEvent.mockResolvedValue({ success: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await trx?.rollback();
});

async function seedPopulation(enabled: number, remainingLegacy: number) {
  const tenants = Array.from({ length: enabled }, () => randomUUID());
  const legacy = new Set(tenants.slice(-remainingLegacy));
  const signingKeys = new Map(tenants.map(tenant => [tenant, randomUUID()]));
  await trx('payment_provider_configs').insert(tenants.map(tenant => ({
    tenant, provider_type: 'stripe', is_enabled: true, configuration: { webhook_endpoint_id: tenant },
  })));
  mocks.retrieve.mockImplementation(async (tenant: string) => ({
    url: legacy.has(tenant) ? root : `${root}/${tenant}`, status: 'enabled',
  }));
  mocks.getTenantSecret.mockImplementation(async (tenant: string, name: string) =>
    name === 'stripe_payment_secret_key' ? randomUUID() : signingKeys.get(tenant));
  return { tenants, legacy, signingKeys };
}

function send(secret: string, tenant?: string) {
  const body = JSON.stringify({
    id: 'evt_fixture',
    type: 'payment_intent.succeeded',
    data: { object: { metadata: tenant ? { tenant_id: tenant } : {} } },
  });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload: body, secret });
  return POST(new NextRequest(root, { method: 'POST', body, headers: { 'stripe-signature': signature } }));
}

function clearDiscoveryCalls() {
  for (const mock of [mocks.connection, mocks.retrieve, mocks.getTenantSecret, mocks.getAppSecret]) mock.mockClear();
}

function expectNoDiscovery() {
  for (const mock of [mocks.connection, mocks.retrieve, mocks.getTenantSecret, mocks.getAppSecret]) {
    expect(mock).not.toHaveBeenCalled();
  }
}

it('T012/T013 verifies and dispatches legacy and platform deliveries with over 128 enabled tenants', async () => {
  const { tenants, legacy, signingKeys } = await seedPopulation(135, 2);
  const [tenant, otherLegacy] = [...legacy];
  await refreshLegacyStripeKeyring();
  expect(mocks.retrieve).toHaveBeenCalledTimes(135);
  expect(mocks.getTenantSecret.mock.calls.filter(([, name]) => name === 'stripe_payment_webhook_secret')
    .map(([id]) => id).sort()).toEqual([tenant, otherLegacy].sort());
  const originalVersion = getLegacyStripeKeyring()!.version;
  clearDiscoveryCalls();

  expect(await (await send(signingKeys.get(tenant)!)).json()).toMatchObject({ processed: true });
  expect(await (await send(platformKey, tenants[0])).json()).toMatchObject({ processed: true });
  expect(mocks.paymentService.mock.calls).toEqual([[tenant], [tenants[0]]]);
  expect(mocks.migrate.mock.calls).toEqual([[tenant]]);
  expect(mocks.processEvent).toHaveBeenCalledTimes(2);

  const verify = vi.spyOn(Stripe.webhooks, 'constructEvent');
  expect((await send(randomUUID())).status).toBe(401);
  expect(verify).toHaveBeenCalledTimes(3);
  expect(mocks.processEvent).toHaveBeenCalledTimes(2);
  expectNoDiscovery();

  legacy.delete(tenant);
  signingKeys.set(otherLegacy, randomUUID());
  const oldKey = getLegacyStripeKeyring()!.keys.find(key => key.tenantId === otherLegacy)!.secret;
  invalidateLegacyStripeKeyring();
  expect(getLegacyStripeKeyring()).toBeUndefined();
  await refreshLegacyStripeKeyring();
  expect(getLegacyStripeKeyring()!.version).toBeGreaterThan(originalVersion);
  clearDiscoveryCalls();
  expect((await send(signingKeys.get(tenant)!)).status).toBe(401);
  expect((await send(oldKey)).status).toBe(401);
  expect(await (await send(signingKeys.get(otherLegacy)!)).json()).toMatchObject({ processed: true });
  expectNoDiscovery();

  vi.stubEnv('STRIPE_LEGACY_PAYMENTS_RETIRED', 'true');
  const verifyCalls = verify.mock.calls.length;
  expect((await send(platformKey, tenant)).status).toBe(410);
  expect((await GET(new NextRequest(root))).status).toBe(410);
  await refreshLegacyStripeKeyring();
  expect(verify).toHaveBeenCalledTimes(verifyCalls);
  expectNoDiscovery();
});

it('blocks application cutover at 129 legacy endpoints and supports all remaining keys after migration', async () => {
  const { tenants, legacy, signingKeys } = await seedPopulation(129, 129);
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('E2E_SKIP_APP_INIT', 'false');

  // The real application boot hook must propagate the rejection before initialization.
  await expect(register()).rejects.toThrow('Stripe cutover blocked: migrate legacy webhooks');
  expect(mocks.retrieve).toHaveBeenCalledTimes(129);
  expect(mocks.getTenantSecret.mock.calls.every(([, name]) => name === 'stripe_payment_secret_key')).toBe(true);
  expect(mocks.processEvent).not.toHaveBeenCalled();

  legacy.delete(tenants[0]);
  await expect(refreshLegacyStripeKeyring()).resolves.toBe('within_capacity');
  clearDiscoveryCalls();
  const verify = vi.spyOn(Stripe.webhooks, 'constructEvent');
  expect((await send(randomUUID())).status).toBe(401);
  expect(verify).toHaveBeenCalledTimes(129);
  const representativeTenants = [tenants[1], tenants[64], tenants[128]];
  for (const tenant of representativeTenants) {
    expect(await (await send(signingKeys.get(tenant)!)).json()).toMatchObject({ processed: true });
  }
  expect(await (await send(platformKey, tenants[0])).json()).toMatchObject({ processed: true });
  expect(mocks.paymentService.mock.calls).toEqual([...representativeTenants, tenants[0]].map(tenant => [tenant]));
  expectNoDiscovery();
});

it('serves the platform when eligibility discovery is unavailable', async () => {
  const tenant = randomUUID();
  mocks.connection.mockRejectedValue(new Error('Offline configuration database'));
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('E2E_SKIP_APP_INIT', 'false');
  await expect(register()).rejects.toThrow('Stripe cutover blocked: could not verify legacy webhook capacity');
  expect(getLegacyStripeKeyring()).toMatchObject({ tenantKeysUnavailable: true, keys: [{ source: 'platform' }] });
  clearDiscoveryCalls();
  expect(await (await send(platformKey, tenant)).json()).toMatchObject({ processed: true });
  expect((await send(randomUUID())).status).toBe(503);
  expect(mocks.paymentService.mock.calls).toEqual([[tenant]]);
  expectNoDiscovery();
});

it('keeps unverified endpoints eligible and rejects shared signing keys', async () => {
  const { tenants, signingKeys } = await seedPopulation(2, 1);
  mocks.retrieve.mockImplementation(async (tenant: string) => {
    if (tenant === tenants[0]) throw new Error('Offline Stripe endpoint');
    return { url: root, status: 'enabled' };
  });
  await refreshLegacyStripeKeyring();
  expect(new Set(getLegacyStripeKeyring()!.keys.map(key => key.tenantId))).toEqual(new Set([null, ...tenants]));

  mocks.retrieve.mockRejectedValue(new Error('Offline Stripe endpoint'));
  signingKeys.set(tenants[1], platformKey);
  await refreshLegacyStripeKeyring();
  expect(getLegacyStripeKeyring()).toBeUndefined();
  expect((await send(platformKey, tenants[0])).status).toBe(503);
  expect(mocks.processEvent).not.toHaveBeenCalled();
});
