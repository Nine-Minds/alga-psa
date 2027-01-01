import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const fixture = vi.hoisted(() => ({
  endpoint: null as null | { id: string; url: string },
  gateOperation: null as null | 'update' | 'delete',
  gate: null as null | { started: () => void; hold: Promise<void> },
  calls: [] as string[],
}));
const vault = new Map<string, string>();

vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: dbRef.current }) }));
const dbRef = { current: null as unknown as Knex };
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true, withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'race-reviewer' }, { tenant: args[0]?.tenant ?? testTenant }, ...args) }));
const testTenant = randomUUID();
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({
  getAppSecret: async () => undefined,
  getTenantSecret: async (tenant: string, name: string) => vault.get(`${tenant}:${name}`) ?? null,
  setTenantSecret: async (tenant: string, name: string, value: string) => { vault.set(`${tenant}:${name}`, value); },
  deleteTenantSecret: async (tenant: string, name: string) => { vault.delete(`${tenant}:${name}`); },
}) }));
const TENANT_URL = () => `https://payments.example.test/api/webhooks/stripe/payments/${testTenant}`;
vi.mock('stripe', () => ({ default: function Stripe() { return {
  accounts: { retrieve: async () => ({ id: 'acct_race' }) },
  webhookEndpoints: {
    list: async () => ({ data: fixture.endpoint ? [fixture.endpoint] : [] }),
    retrieve: async (id: string) => {
      if (fixture.endpoint?.id !== id) throw Object.assign(new Error('No such webhook endpoint'), { code: 'resource_missing' });
      return fixture.endpoint;
    },
    create: async (params: { url: string }) => { fixture.calls.push('create'); fixture.endpoint = { id: 'we_created', url: params.url }; return { ...fixture.endpoint, secret: 'whsec_created' }; },
    update: async (id: string) => {
      fixture.calls.push(`update:${id}`);
      if (fixture.gateOperation === 'update') { fixture.gate?.started(); await fixture.gate?.hold; }
      return {};
    },
    del: async (id: string) => {
      fixture.calls.push(`del:${id}`);
      if (fixture.gateOperation === 'delete') { fixture.gate?.started(); await fixture.gate?.hold; }
      if (fixture.endpoint?.id === id) fixture.endpoint = null;
      return {};
    },
  },
  customers: { list: async () => ({ data: [] }) }, setupIntents: { list: async () => ({ data: [] }) },
  paymentIntents: { list: async () => ({ data: [] }) }, paymentMethods: { list: async () => ({ data: [] }) },
  charges: { list: async () => ({ data: [] }) }, checkout: { sessions: { list: async () => ({ data: [] }) } },
}; } }));

import { connectStripeAction, disconnectStripeAction } from '../../lib/actions/payment-actions';

/**
 * Update API keys against Disconnect on PostgreSQL. Connections no longer serialise on an advisory lock:
 * the configuration row lock and a version check decide the winner, and a loser fails without changing the row.
 */
describe('Stripe Disconnect / Update API keys (PostgreSQL)', () => {
  let db: Knex;
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.STRIPE_PLATFORM_ACCOUNT_ID = 'acct_platform';
    process.env.STRIPE_WEBHOOK_BASE_URL = 'https://payments.example.test';
    db = await createTestDbConnection();
    dbRef.current = db;
    const paymentMigration = createRequire(import.meta.url)(path.resolve(__dirname, '../../../migrations/20251124120000_create_payment_provider_tables.cjs'));
    await paymentMigration.up(db);
  }, 590_000);
  afterAll(async () => { await db?.destroy().catch(() => undefined); });

  const row = () => db('payment_provider_configs').where({ tenant: testTenant, provider_type: 'stripe' }).first();

  async function prepare() {
    await db('tenants').insert({ tenant: testTenant, client_name: 'Stripe race test', email: `stripe-race-${randomUUID()}@example.test` }).onConflict('tenant').ignore();
    await db('payment_provider_configs').where({ tenant: testTenant }).del();
    vault.clear();
    fixture.endpoint = { id: 'we_existing', url: TENANT_URL() };
    fixture.gateOperation = null; fixture.gate = null; fixture.calls = [];
    vault.set(`${testTenant}:stripe_payment_secret_key_1a2b`, 'sk_test_racekey');
    vault.set(`${testTenant}:stripe_payment_webhook_secret_3c4d`, 'whsec_existing');
    await db('payment_provider_configs').insert({ tenant: testTenant, provider_type: 'stripe', is_enabled: true, is_default: true,
      configuration: { publishable_key: 'pk_test_race', stripe_account_id: 'acct_race', stripe_secret_key_name: 'stripe_payment_secret_key_1a2b',
        webhook_endpoint_id: 'we_existing', webhook_events: ['checkout.session.completed'] },
      credentials_vault_path: `tenant/${testTenant}/stripe_payment_secret_key_1a2b`,
      webhook_secret_vault_path: `tenant/${testTenant}/stripe_payment_webhook_secret_3c4d`, settings: { autopayEnabled: true, marker: 'preserve' },
    });
  }
  const replacement = { secretKey: 'sk_test_replacement', publishableKey: 'pk_test_replacement' };

  it('disconnects and finishes cleanup with a single pooled connection', async () => {
    await prepare();
    const single = knex({ ...db.client.config, pool: { min: 0, max: 1 }, acquireConnectionTimeout: 2000 });
    dbRef.current = single;
    try {
      expect((await (disconnectStripeAction as any)()).success).toBe(true);
      const after = await single('payment_provider_configs').where({ tenant: testTenant }).first();
      expect(after.is_enabled).toBe(false);
      expect(after.configuration.webhook_endpoint_id).toBeUndefined();
      expect(after.webhook_secret_vault_path).toBeNull();
      expect(fixture.endpoint).toBeNull();
    } finally {
      dbRef.current = db;
      await single.destroy();
    }
  });

  it('replaces the key in place: same endpoint, same signing secret, settings kept, nothing created or deleted', async () => {
    await prepare();
    const result = await (connectStripeAction as any)(replacement);
    expect(result).toMatchObject({ success: true });
    const after = await row();
    expect(after.is_enabled).toBe(true);
    expect(after.configuration.webhook_endpoint_id).toBe('we_existing');
    expect(after.webhook_secret_vault_path).toBe(`tenant/${testTenant}/stripe_payment_webhook_secret_3c4d`);
    expect(after.credentials_vault_path).not.toBe(`tenant/${testTenant}/stripe_payment_secret_key_1a2b`);
    expect(vault.get(`${testTenant}:${after.configuration.stripe_secret_key_name}`)).toBe('sk_test_replacement');
    expect(after.settings).toMatchObject({ autopayEnabled: true, marker: 'preserve' });
    expect(fixture.calls).toEqual(['update:we_existing']);
    expect(fixture.endpoint?.id).toBe('we_existing');
  });

  it('disconnect winning while the replacement is mid-flight: the replacement fails and changes nothing', async () => {
    await prepare();
    let started!: () => void; let release!: () => void;
    const reached = new Promise<void>((resolve) => { started = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    fixture.gateOperation = 'update';
    fixture.gate = { started, hold };
    const update = (connectStripeAction as any)(replacement);
    await reached;
    fixture.gateOperation = null;
    expect((await (disconnectStripeAction as any)()).success).toBe(true);
    release();
    expect((await update).success).toBe(false);
    const after = await row();
    expect(after.is_enabled).toBe(false);
    expect(after.credentials_vault_path).toBe(`tenant/${testTenant}/stripe_payment_secret_key_1a2b`);
    expect([...vault.keys()].filter((key) => key.includes('stripe_payment_secret_key_') && !key.endsWith('_1a2b'))).toEqual([]);
  });

  it('replacement committing first: disconnect then disables and removes the kept endpoint', async () => {
    await prepare();
    expect((await (connectStripeAction as any)(replacement)).success).toBe(true);
    expect((await (disconnectStripeAction as any)()).success).toBe(true);
    const after = await row();
    expect(after.is_enabled).toBe(false);
    expect(after.configuration.webhook_endpoint_id).toBeUndefined();
    expect(fixture.endpoint).toBeNull();
  });

  it('keeps the connection, endpoint and signing secret when the disablement fails at commit', async () => {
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
      expect((await (disconnectStripeAction as any)()).success).toBe(false);
      const after = await row();
      expect(after.is_enabled).toBe(true);
      expect(after.configuration.webhook_endpoint_id).toBe('we_existing');
      expect(fixture.endpoint?.id).toBe('we_existing');
      expect(vault.get(`${testTenant}:stripe_payment_webhook_secret_3c4d`)).toBe('whsec_existing');
    } finally {
      await db.raw('drop trigger if exists stripe_disconnect_commit_failure on payment_provider_configs');
      await db.raw('drop function if exists reject_stripe_disconnect_commit()');
    }
  });
});
