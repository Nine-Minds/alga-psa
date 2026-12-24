import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const fixture = vi.hoisted(() => ({
  endpoint: null as null | { id: string; url: string },
  gateOperation: null as null | 'update' | 'delete' | 'create',
  gate: null as null | { started: () => void; hold: Promise<void> },
  started: null as null | (() => void),
  webhookDeleteFails: false,
}));
const vault = new Map<string, string>();

vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: dbRef.current }) }));
const dbRef = { current: null as unknown as Knex };
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'race-reviewer' }, { tenant: args[0]?.tenant ?? testTenant }, ...args) }));
const testTenant = randomUUID();
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({
  getAppSecret: async () => undefined,
  getTenantSecret: async (tenant: string, name: string) => vault.get(`${tenant}:${name}`) ?? null,
  setTenantSecret: async (tenant: string, name: string, value: string) => { vault.set(`${tenant}:${name}`, value); },
  deleteTenantSecret: async (tenant: string, name: string) => { vault.delete(`${tenant}:${name}`); },
}) }));
vi.mock('../../lib/stripe/stripeApiOverride', () => ({ stripeApiOverride: () => ({}) }));
vi.mock('../../lib/payments/stripeWebhookEvents', () => ({
  STRIPE_WEBHOOK_EVENTS: ['checkout.session.completed'], reconcileStripeWebhookEvents: vi.fn(),
  getStripeBaseUrl: () => 'https://payments.example.test',
  stripeWebhookUrls: (base: string, tenant: string) => ({ tenantUrl: `${base}/api/webhooks/stripe/payments/${tenant}`, legacyUrl: `${base}/api/webhooks/stripe/payments` }),
}));
vi.mock('stripe', () => ({ default: function Stripe() { return {
  accounts: { retrieve: async () => ({ id: 'acct_race' }) },
  webhookEndpoints: {
    list: async () => ({ data: fixture.endpoint ? [fixture.endpoint] : [] }),
    retrieve: async (id: string) => fixture.endpoint?.id === id ? fixture.endpoint : { id, url: 'https://payments.example.test/api/webhooks/stripe/payments/00000000-0000-4000-8000-000000000000' },
    create: async (params: { url: string }) => { if (fixture.gateOperation === 'create') { fixture.started?.(); await fixture.gate?.hold; } fixture.endpoint = { id: 'we_created', url: params.url }; return { ...fixture.endpoint, secret: 'whsec_created' }; },
    update: async () => { if (fixture.gateOperation === 'update') { fixture.gate?.started(); await fixture.gate?.hold; } return {}; },
    del: async () => { if (fixture.gateOperation === 'delete') { fixture.gate?.started(); await fixture.gate?.hold; } if (fixture.webhookDeleteFails) throw new Error('Stripe cleanup interrupted'); fixture.endpoint = null; return {}; },
  },
  customers: { list: async () => ({ data: [] }) }, setupIntents: { list: async () => ({ data: [] }) },
  paymentIntents: { list: async () => ({ data: [] }) }, paymentMethods: { list: async () => ({ data: [] }) },
  charges: { list: async () => ({ data: [] }) }, checkout: { sessions: {
    list: async () => ({ data: [] }),
    expire: async () => { throw { type: 'StripeInvalidRequestError', code: 'resource_missing' }; },
  } },
}; } }));

import { connectStripeAction, disconnectStripeAction, retryStripeWebhookConfigurationAction } from '../../lib/actions/payment-actions';

describe('Stripe Disconnect / Update API keys race (PostgreSQL)', () => {
  let db: Knex;
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();
    dbRef.current = db;
    const paymentMigration = createRequire(import.meta.url)(path.resolve(__dirname, '../../../migrations/20251124120000_create_payment_provider_tables.cjs'));
    await paymentMigration.up(db);
  }, 590_000);
  afterAll(async () => { await db?.destroy().catch(() => undefined); });

  async function prepare() {
    await db('tenants').insert({ tenant: testTenant, client_name: 'Stripe race test', email: `stripe-race-${randomUUID()}@example.test` }).onConflict('tenant').ignore();
    await db('payment_provider_configs').where({ tenant: testTenant }).del();
    fixture.endpoint = { id: 'we_existing', url: `https://payments.example.test/api/webhooks/stripe/payments/${testTenant}` };
    fixture.gateOperation = null; fixture.started = null; fixture.gate = null;
    fixture.webhookDeleteFails = false;
    vault.set(`${testTenant}:stripe_payment_secret_key`, 'sk_test_racekey');
    vault.set(`${testTenant}:stripe_payment_webhook_secret`, 'whsec_existing');
    await db('payment_provider_configs').insert({ tenant: testTenant, provider_type: 'stripe', is_enabled: true, is_default: true,
      configuration: { publishable_key: 'pk_test_race', webhook_endpoint_id: 'we_existing', webhook_events: ['checkout.session.completed'] },
      credentials_vault_path: `tenant/${testTenant}/stripe_payment_secret_key`, webhook_secret_vault_path: `tenant/${testTenant}/stripe_payment_webhook_secret`, settings: { autopayEnabled: true, marker: 'preserve' },
    });
  }

  async function runRace(first: 'update' | 'disconnect' | 'retry', second: 'update' | 'disconnect' | 'retry') {
    await prepare();
    let started!: () => void; let release!: () => void;
    const operationStarted = new Promise<void>((resolve) => { started = resolve; });
    const operationHold = new Promise<void>((resolve) => { release = resolve; });
    fixture.gateOperation = first === 'update' ? 'update' : first === 'disconnect' ? 'delete' : 'create';
    fixture.started = started;
    fixture.gate = { started, hold: operationHold };
    const actions = {
      update: () => (connectStripeAction as any)({ secretKey: 'sk_test_replacement', publishableKey: 'pk_test_replacement' }),
      disconnect: () => (disconnectStripeAction as any)(),
      retry: () => (retryStripeWebhookConfigurationAction as any)(),
    };
    const firstAction = actions[first]();
    const gateResult = await Promise.race([
      operationStarted.then(() => ({ kind: 'gate' as const })),
      firstAction.then((result) => ({ kind: 'early-result' as const, result }), (error) => ({ kind: 'early-error' as const, error })),
      new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 5000)),
    ]);
    if (gateResult.kind === 'early-result') throw new Error(`First action completed before reaching Stripe gate: ${JSON.stringify(gateResult.result)}`);
    if (gateResult.kind === 'early-error') throw gateResult.error;
    if (gateResult.kind === 'timeout') throw new Error('First action did not reach the Stripe gate within 5 seconds');
    const secondAction = actions[second]();
    // Ensure the other action reached PostgreSQL and is waiting on the tenant lock.
    let waiting = false;
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const { rows } = await db.raw(`
          select count(*)::int as count
          from pg_locks
          where locktype = 'advisory' and not granted
            and classid = ((hashtextextended(?, 0) >> 32) & 4294967295)::oid
            and objid = (hashtextextended(?, 0) & 4294967295)::oid
            and objsubid = 1
        `, [`stripe-connect:${testTenant}`, `stripe-connect:${testTenant}`]);
        if (Number(rows[0]?.count ?? 0) > 0) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally {
      release();
    }
    const [firstResult, secondResult] = await Promise.all([firstAction, secondAction]);
    fixture.gateOperation = null;
    return { firstResult, secondResult, row: await db('payment_provider_configs').where({ tenant: testTenant, provider_type: 'stripe' }).first() };
  }

  function expectEndpointSecretVerifiesEventSignature(storedSecret: string) {
    const endpointSecret = fixture.endpoint?.id === 'we_created' ? 'whsec_created' : 'whsec_existing';
    const payload = JSON.stringify({ id: 'evt_race', type: 'checkout.session.completed' });
    const timestamp = Math.floor(Date.now() / 1000);
    const headerSignature = createHmac('sha256', endpointSecret).update(`${timestamp}.${payload}`).digest('hex');
    const receivedSignature = Buffer.from(headerSignature, 'hex');
    const expectedSignature = createHmac('sha256', storedSecret).update(`${timestamp}.${payload}`).digest();
    expect(timingSafeEqual(receivedSignature, expectedSignature)).toBe(true);
    const wrongSecretSignature = createHmac('sha256', 'whsec_stale').update(`${timestamp}.${payload}`).digest();
    expect(timingSafeEqual(receivedSignature, wrongSecretSignature)).toBe(false);
  }

  it('disconnects and finishes cleanup with a single pooled connection', async () => {
    await prepare();
    const single = knex({ ...db.client.config, pool: { min: 0, max: 1 }, acquireConnectionTimeout: 2000 });
    dbRef.current = single;
    try {
      expect((await (disconnectStripeAction as any)()).success).toBe(true);
      const row = await single('payment_provider_configs').where({ tenant: testTenant }).first();
      expect(row.is_enabled).toBe(false);
      expect(row.configuration.webhook_endpoint_id).toBeUndefined();
      expect(vault.has(`${testTenant}:stripe_payment_webhook_secret`)).toBe(false);
    } finally {
      dbRef.current = db;
      await single.destroy();
    }
  });

  it('replacement acquires first, then disconnect leaves disabled config and removes endpoint and signing secret', async () => {
    const result = await runRace('update', 'disconnect');
    expect(result.firstResult.success).toBe(true);
    expect(result.secondResult.success).toBe(true);
    expect(result.row.is_enabled).toBe(false);
    expect(result.row.configuration.webhook_endpoint_id).toBeUndefined();
    expect(fixture.endpoint).toBeNull();
    expect(vault.has(`${testTenant}:stripe_payment_webhook_secret`)).toBe(false);
  });

  it('disconnect acquires first, then replacement matches a sequential update and keeps a verifiable webhook', async () => {
    const result = await runRace('disconnect', 'update');
    expect(result.firstResult.success).toBe(true);
    expect(result.secondResult.success).toBe(true);
    expect(result.row.is_enabled).toBe(true);
    expect(result.row.configuration.webhook_endpoint_id).toBe(fixture.endpoint?.id);
    expect(result.row.settings).toMatchObject({ autopayEnabled: true, marker: 'preserve' });
    expectEndpointSecretVerifiesEventSignature(vault.get(`${testTenant}:stripe_payment_webhook_secret`)!);
    expect(fixture.endpoint).toMatchObject({ id: result.row.configuration.webhook_endpoint_id });

    await prepare();
    expect((await (disconnectStripeAction as any)()).success).toBe(true);
    expect((await (connectStripeAction as any)({ secretKey: 'sk_test_replacement', publishableKey: 'pk_test_replacement' })).success).toBe(true);
    const sequential = await db('payment_provider_configs').where({ tenant: testTenant, provider_type: 'stripe' }).first();
    expect(sequential).toMatchObject({ is_enabled: result.row.is_enabled, configuration: result.row.configuration, settings: result.row.settings });
    expect(fixture.endpoint).toMatchObject({ id: sequential.configuration.webhook_endpoint_id });
    expectEndpointSecretVerifiesEventSignature(vault.get(`${testTenant}:stripe_payment_webhook_secret`)!);
  });

  it('retry acquires first, then update retains the retry endpoint and matching signing secret', async () => {
    const result = await runRace('retry', 'update');
    expect(result.firstResult.success).toBe(true);
    expect(result.secondResult.success).toBe(true);
    expect(result.row.is_enabled).toBe(true);
    expect(result.row.configuration.webhook_endpoint_id).toBe('we_created');
    expect(fixture.endpoint?.id).toBe('we_created');
    expectEndpointSecretVerifiesEventSignature(vault.get(`${testTenant}:stripe_payment_webhook_secret`)!);
  });

  it('update acquires first, then retry observes the updated active key under the lock', async () => {
    const result = await runRace('update', 'retry');
    expect(result.firstResult.success).toBe(true);
    expect(result.secondResult.success).toBe(true);
    expect(result.row.is_enabled).toBe(true);
    expect(result.row.configuration.webhook_endpoint_id).toBe('we_created');
    expect(fixture.endpoint?.id).toBe('we_created');
    expectEndpointSecretVerifiesEventSignature(vault.get(`${testTenant}:stripe_payment_webhook_secret`)!);
  });

  it('retry acquires first, then disconnect removes its endpoint and secret', async () => {
    const result = await runRace('retry', 'disconnect');
    expect(result.firstResult.success).toBe(true);
    expect(result.secondResult.success).toBe(true);
    expect(result.row.is_enabled).toBe(false);
    expect(fixture.endpoint).toBeNull();
    expect(vault.has(`${testTenant}:stripe_payment_webhook_secret`)).toBe(false);
  });

  it('disconnect acquires first, then retry observes the disabled connection and creates no endpoint', async () => {
    const result = await runRace('disconnect', 'retry');
    expect(result.firstResult.success).toBe(true);
    expect(result.secondResult.success).toBe(false);
    expect(result.row.is_enabled).toBe(false);
    expect(fixture.endpoint).toBeNull();
    expect(vault.has(`${testTenant}:stripe_payment_webhook_secret`)).toBe(false);
  });

  it('keeps the original webhook verifiable when the disablement transaction fails at commit', async () => {
    await prepare();
    await db.raw(`
      create or replace function reject_stripe_disconnect_commit() returns trigger language plpgsql as $$
      begin
        if new.is_enabled = false then raise exception 'injected disconnect commit failure'; end if;
        return new;
      end $$;
      create constraint trigger stripe_disconnect_commit_failure
      after update on payment_provider_configs deferrable initially deferred
      for each row execute function reject_stripe_disconnect_commit();
    `);
    try {
      const result = await (disconnectStripeAction as any)();
      expect(result.success).toBe(false);
      const row = await db('payment_provider_configs').where({ tenant: testTenant, provider_type: 'stripe' }).first();
      expect(row.is_enabled).toBe(true);
      expect(row.configuration.webhook_endpoint_id).toBe('we_existing');
      expect(fixture.endpoint?.id).toBe('we_existing');
      expectEndpointSecretVerifiesEventSignature(vault.get(`${testTenant}:stripe_payment_webhook_secret`)!);
    } finally {
      await db.raw('drop trigger if exists stripe_disconnect_commit_failure on payment_provider_configs');
      await db.raw('drop function if exists reject_stripe_disconnect_commit()');
    }
  });

  it('leaves interrupted cleanup retryable and preserves a subsequent replacement endpoint and secret', async () => {
    await prepare();
    fixture.webhookDeleteFails = true;
    const disconnect = await (disconnectStripeAction as any)();
    expect(disconnect.success).toBe(false);
    let row = await db('payment_provider_configs').where({ tenant: testTenant, provider_type: 'stripe' }).first();
    expect(row.is_enabled).toBe(false);
    expect(row.configuration.webhook_endpoint_id).toBe('we_existing');
    expect(vault.get(`${testTenant}:stripe_payment_webhook_secret`)).toBe('whsec_existing');

    fixture.webhookDeleteFails = false;
    const update = await (connectStripeAction as any)({ secretKey: 'sk_test_replacement', publishableKey: 'pk_test_replacement' });
    expect(update.success).toBe(true);
    row = await db('payment_provider_configs').where({ tenant: testTenant, provider_type: 'stripe' }).first();
    expect(row.is_enabled).toBe(true);
    expect(row.configuration.webhook_endpoint_id).toBe('we_existing');
    expect(fixture.endpoint?.id).toBe('we_existing');
    expect(vault.get(`${testTenant}:stripe_payment_webhook_secret`)).toBe('whsec_existing');
    expectEndpointSecretVerifiesEventSignature(vault.get(`${testTenant}:stripe_payment_webhook_secret`)!);
  });
});
