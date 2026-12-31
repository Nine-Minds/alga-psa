/**
 * Plan 2026-11-09-asset-checkout-parity — S6 (F108, F109, F110 / T051).
 *
 * Real-Postgres + webhook-sink integration coverage (no app server):
 * - Migration up/down + backfill of `webhooks.legacy_inert_event_types` for pre-existing `asset.*` rows.
 * - Signed `asset.created`, `asset.updated`, `asset.deleted`, `asset.checked_out`, and `asset.checked_in`
 *   deliveries triggered from UI (`assignAssetContact`, `createAsset`, `updateAsset`, `deleteAsset`),
 *   bulk (`bulkUpdateAssets`), and REST (`AssetService.create`, `AssetService.update`, `AssetService.delete`).
 * - `event_filter.entity_ids` matching on both `asset_id` and `client_id` (wrong client excluded).
 * - Default payload allowlist includes asset identity, client, holder kind/id/name, item kind, quantity,
 *   dates, source, acceptance state and excludes commercial fields (`purchase_cost`, `purchase_cost_currency`,
 *   `purchase_date`, `order_number`, `vendor_id`) and any license keys; explicit `payload_fields.asset`
 *   delivers chosen commercial fields; narrowed allowlist retains `asset_id` and strips unselected fields.
 * - Legacy row safety: pre-existing DB row holding `asset.created` + unregistered `asset.retired` with
 *   `legacy_inert_event_types` stays non-delivering (including across non-`eventTypes` updates) until an
 *   admin explicitly re-saves `event_types` via `upsertWebhook` or `WebhookService.updateWebhook`, after
 *   which `asset.created` delivers while `asset.retired` remains inert.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';

import { EmulatorHost } from '../../../../packages/emulators/host/src';
import webhookSink from '../../../../packages/emulators/webhook-sink/src/index';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;

// ---- in-memory event bus ----------------------------------------------------
const bus = vi.hoisted(() => {
  const handlers = new Map<string, Set<(e: unknown) => Promise<void>>>();
  return {
    handlers,
    instance: {
      subscribe: async (type: string, handler: any) => {
        if (!handlers.has(type)) handlers.set(type, new Set());
        handlers.get(type)!.add(handler);
      },
      unsubscribe: async (type: string, handler: any) => {
        handlers.get(type)?.delete(handler);
      },
      publish: async (
        event: { eventType: string; payload: Record<string, unknown> },
        opts?: { eventId?: string; channel?: string },
      ) => {
        if (opts?.channel) return;
        const wrapped = {
          id: opts?.eventId ?? globalThis.crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          eventType: event.eventType,
          payload: event.payload,
        };
        for (const h of handlers.get(event.eventType) ?? []) {
          await h(wrapped);
        }
      },
    },
  };
});

vi.mock('@alga-psa/event-bus', async (orig) => ({ ...(await orig<any>()), getEventBus: () => bus.instance }));
vi.mock('@/lib/eventBus', () => ({ getEventBus: () => bus.instance }));
vi.mock('@/lib/webhooks/deliveryReceipt', () => ({
  withWebhookDeliveryReceipt: async (_db: unknown, _job: unknown, deliver: () => Promise<unknown>) => deliver(),
}));
vi.mock('@/lib/webhooks/autoDisable', () => ({ maybeAutoDisable: vi.fn(async () => undefined) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

// ---- in-memory tenant secrets for real webhookModel -------------------------
const secretStore = vi.hoisted(() => new Map<string, string>());
vi.mock('@alga-psa/core/secrets', async (orig) => ({
  ...(await orig<any>()),
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    setTenantSecret: async (tenant: string, name: string, value: string) => {
      secretStore.set(`${tenant}/${name}`, value);
    },
    getTenantSecret: async (tenant: string, name: string) => secretStore.get(`${tenant}/${name}`) ?? null,
    deleteTenantSecret: async (tenant: string, name: string) => {
      secretStore.delete(`${tenant}/${name}`);
    },
  }),
}));

// ---- shared DB & auth seams -------------------------------------------------
const testState = vi.hoisted(() => ({ knex: null as any, tenant: '', userId: '' }));

vi.mock('@/lib/db/db', () => ({
  getConnection: async () => testState.knex,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: testState.knex, tenant: testState.tenant }),
    withTransaction: async (knex: Knex | Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      actual.withTransaction(knex as Knex, callback),
  };
});

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    hasPermission: vi.fn().mockResolvedValue(true),
    withAuth: (action: any) => async (...args: unknown[]) =>
      action(
        { user_id: testState.userId, tenant: testState.tenant, user_type: 'internal' },
        { tenant: testState.tenant },
        ...args,
      ),
  };
});

vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth/withAuth')>();
  return {
    ...actual,
    withAuth: (action: any) => async (...args: unknown[]) =>
      action(
        { user_id: testState.userId, tenant: testState.tenant, user_type: 'internal' },
        { tenant: testState.tenant },
        ...args,
      ),
  };
});

vi.mock('@alga-psa/auth/actions', () => ({
  getUserRoles: async () => [{ role_name: 'Admin' }],
}));

import { WebhookDeliveryQueue } from '@/lib/webhooks/WebhookDeliveryQueue';
import { processWebhookDeliveryJob } from '@/lib/webhooks/processWebhookDeliveryJob';
import { verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from '@/lib/webhooks/sign';
import { webhookModel } from '@/lib/webhooks/webhookModel';
import { assetWebhookSubscriber } from '@/lib/eventBus/subscribers/entityWebhookSubscribers';
import { setWebhookActiveState, upsertWebhook } from '@/lib/actions/webhookActions';
import { WebhookService } from '@/lib/api/services/WebhookService';

function createMockRedis() {
  const kv = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const z = (k: string) => {
    let m = zsets.get(k);
    if (!m) zsets.set(k, (m = new Map()));
    return m;
  };
  return {
    async get(k: string) { return kv.get(k) ?? null; },
    async set(k: string, v: string) { kv.set(k, v); return 'OK'; },
    async del(k: string | string[]) {
      let n = 0;
      for (const x of Array.isArray(k) ? k : [k]) if (kv.delete(x)) n++;
      return n;
    },
    async zAdd(k: string, i: { value: string; score: number }) {
      const m = z(k);
      const isNew = !m.has(i.value);
      m.set(i.value, i.score);
      return isNew ? 1 : 0;
    },
    async zRem(k: string, member: string) { return z(k).delete(member) ? 1 : 0; },
    async zRangeByScore(k: string, min: number, max: number, o?: any) {
      const all = [...z(k).entries()]
        .filter(([, s]) => s >= min && s <= max)
        .sort(([, a], [, b]) => a - b)
        .map(([m]) => m);
      const off = o?.LIMIT?.offset ?? 0;
      return all.slice(off, off + (o?.LIMIT?.count ?? all.length));
    },
    async zCard(k: string) { return z(k).size; },
  } as any;
}

const columns: Record<string, Record<string, unknown>> = {};
function hasColumn(name: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
}

type Fixture = {
  tenantId: string;
  userId: string;
  mspClientId: string;
  clientA: string;
  clientB: string;
  contactA1: string;
  contactA2: string;
  vendorId: string;
};

describe('T051 / F108 / F109 / F110 — asset & checkout outbound webhooks (real Postgres + webhook-sink)', () => {
  let db: Knex;
  let host: EmulatorHost;
  let sinkBaseUrl: string;
  let controlUrl: string;
  let fx: Fixture;

  let createAsset: typeof import('@alga-psa/assets/actions/assetActions').createAsset;
  let updateAsset: typeof import('@alga-psa/assets/actions/assetActions').updateAsset;
  let deleteAsset: typeof import('@alga-psa/assets/actions/assetActions').deleteAsset;
  let bulkUpdateAssets: typeof import('@alga-psa/assets/actions/assetActions').bulkUpdateAssets;
  let assignAssetContact: typeof import('@alga-psa/assets/actions/assetAssignmentActions').assignAssetContact;
  let assetActionErrorFrom: typeof import('@alga-psa/assets/actions/assetActionErrors').assetActionErrorFrom;
  let AssetService: typeof import('../../lib/api/services/AssetService').AssetService;

  const cleanupTenants = new Set<string>();
  const originalAllowPrivate = process.env.WEBHOOK_SSRF_ALLOW_PRIVATE;

  const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
  const unscoped = (name: string) =>
    tenantDb(db, '__s6_asset_webhooks_fixture__').unscoped(name, 'S6 asset webhooks integration fixture');

  const sinkRequests = async (): Promise<any[]> =>
    ((await (await fetch(`${controlUrl}/control/webhook-sink/state/requests`)).json()) as any).result;

  async function clearSink(): Promise<void> {
    await fetch(`${controlUrl}/control/webhook-sink/actions/clear`, { method: 'POST' });
  }

  async function drain(expectedMin = 1): Promise<any[]> {
    const queue = WebhookDeliveryQueue.getInstance();
    await queue.process();
    for (let i = 0; i < 40; i += 1) {
      const reqs = await sinkRequests();
      if (reqs.length >= expectedMin) {
        await new Promise((r) => setTimeout(r, 40));
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    const reqs = await sinkRequests();
    await clearSink();
    return reqs;
  }

  function expectSignedWith(req: any, secret: string) {
    const sig = req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()];
    expect(typeof sig).toBe('string');
    expect(verifyWebhookSignature(sig, JSON.stringify(req.body), secret)).toBe(true);
  }

  async function seedTenant(): Promise<Fixture> {
    const tenantId = randomUUID();
    cleanupTenants.add(tenantId);

    await unscoped('tenants').insert({
      tenant: tenantId,
      ...(hasColumn('tenants', 'company_name') ? { company_name: 'S6 Webhooks PSA' } : { client_name: 'S6 Webhooks PSA' }),
      email: `s6-${tenantId}@example.com`,
      ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    const userId = randomUUID();
    await table(tenantId, 'users').insert({
      tenant: tenantId,
      user_id: userId,
      username: `s6-${tenantId.slice(0, 8)}`,
      hashed_password: 'not-used',
      first_name: 'Taylor',
      last_name: 'Admin',
      ...(hasColumn('users', 'email') ? { email: `s6-${tenantId.slice(0, 8)}@example.com` } : {}),
      ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
      ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
      ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    const mspClientId = randomUUID();
    const clientA = randomUUID();
    const clientB = randomUUID();
    for (const [id, name] of [
      [mspClientId, 'Internal MSP Co'],
      [clientA, 'Acme Corp'],
      [clientB, 'Beta LLC'],
    ] as const) {
      await table(tenantId, 'clients').insert({
        tenant: tenantId,
        client_id: id,
        client_name: name,
        ...(hasColumn('clients', 'created_at') ? { created_at: db.fn.now() } : {}),
        ...(hasColumn('clients', 'updated_at') ? { updated_at: db.fn.now() } : {}),
      });
    }

    await table(tenantId, 'tenant_companies').insert({
      tenant: tenantId,
      client_id: mspClientId,
      is_default: true,
    });

    const vendorId = randomUUID();
    await table(tenantId, 'vendors').insert({
      tenant: tenantId,
      vendor_id: vendorId,
      vendor_name: `Vendor ${vendorId.slice(0, 6)}`,
      is_active: true,
    });

    const makeContact = async (fullName: string, email: string) => {
      const id = randomUUID();
      await table(tenantId, 'contacts').insert({
        tenant: tenantId,
        contact_name_id: id,
        client_id: clientA,
        full_name: fullName,
        email,
        contact_kind: 'person',
        ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
        ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
      });
      return id;
    };

    const contactA1 = await makeContact('Jane Doe', 'jane@acme.example');
    const contactA2 = await makeContact('Sam Patel', 'sam@acme.example');

    await table(tenantId, 'asset_statuses').insert([
      { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true },
      { tenant: tenantId, slug: 'in_stock', label: 'In stock', kind: 'deployable', display_order: 1, is_builtin: true, is_active: true },
    ]);

    testState.tenant = tenantId;
    testState.userId = userId;

    return { tenantId, userId, mspClientId, clientA, clientB, contactA1, contactA2, vendorId };
  }

  async function cleanupTenant(tenant: string): Promise<void> {
    const tables = [
      'webhook_deliveries',
      'webhooks',
      'checkouts',
      'asset_assignments',
      'asset_history',
      'workstation_assets',
      'server_assets',
      'assets',
      'asset_tag_claims',
      'asset_number_reservations',
      'asset_statuses',
      'contacts',
      'vendors',
      'tenant_companies',
      'clients',
      'next_number',
      'users',
    ];
    for (const name of tables) {
      await table(tenant, name).del().catch(() => undefined);
    }
    await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
  }

  const baseAsset = (clientId: string, overrides: Record<string, unknown> = {}) => ({
    asset_type: 'unknown',
    client_id: clientId,
    asset_tag: `S6-${randomUUID().slice(0, 8)}`,
    name: 'Webhook Laptop',
    serial_number: `SN-${randomUUID().slice(0, 8)}`,
    status: 'active',
    location_id: null,
    ...overrides,
  });

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.WEBHOOK_SSRF_ALLOW_PRIVATE = 'true';

    db = await createTestDbConnection({ runSeeds: false });
    testState.knex = db;

    for (const name of ['tenants', 'users', 'clients', 'contacts']) {
      columns[name] = await tenantDb(db, '__s6_schema__').unscoped(name, 'schema introspection').columnInfo();
    }

    host = new EmulatorHost({ emulators: [webhookSink], controlPort: 0, ports: { 'webhook-sink': 0 } });
    const { controlPort, ports } = await host.start();
    sinkBaseUrl = `http://127.0.0.1:${ports['webhook-sink']}`;
    controlUrl = `http://127.0.0.1:${controlPort}`;

    ({ createAsset, updateAsset, deleteAsset, bulkUpdateAssets } = await import('@alga-psa/assets/actions/assetActions'));
    ({ assignAssetContact } = await import('@alga-psa/assets/actions/assetAssignmentActions'));
    ({ assetActionErrorFrom } = await import('@alga-psa/assets/actions/assetActionErrors'));
    ({ AssetService } = await import('../../lib/api/services/AssetService'));

    fx = await seedTenant();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await host?.stop();
    await db?.destroy().catch(() => undefined);
    if (originalAllowPrivate === undefined) delete process.env.WEBHOOK_SSRF_ALLOW_PRIVATE;
    else process.env.WEBHOOK_SSRF_ALLOW_PRIVATE = originalAllowPrivate;
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    bus.handlers.clear();
    secretStore.clear();
    await table(fx.tenantId, 'webhook_deliveries').del();
    await table(fx.tenantId, 'webhooks').del();

    TokenBucketRateLimiter.resetInstance();
    WebhookDeliveryQueue.resetInstance();
    const redis = createMockRedis();
    await TokenBucketRateLimiter.getInstance().initialize(async () => redis, {
      'webhook-out': async () => ({ maxTokens: 1000, refillRate: 1000 / 60 }),
    });
    await WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 }).initialize(
      async () => redis,
      processWebhookDeliveryJob,
    );

    await assetWebhookSubscriber.register();
    await clearSink();
  });

  afterEach(async () => {
    await assetWebhookSubscriber.unregister();
    await WebhookDeliveryQueue.getInstance().shutdown();
    WebhookDeliveryQueue.resetInstance();
    TokenBucketRateLimiter.resetInstance();
  });

  it('migration backfills pre-existing asset.* rows into legacy_inert_event_types and is idempotent across down/up', async () => {
    const requireCjs = createRequire(import.meta.url);
    const migration = requireCjs(
      path.resolve(process.cwd(), 'migrations/20261211062415_add_webhooks_legacy_inert_event_types.cjs'),
    );

    await migration.down(db);
    expect(await db.schema.hasColumn('webhooks', 'legacy_inert_event_types')).toBe(false);

    const legacyWebhookId = randomUUID();
    const nonAssetWebhookId = randomUUID();
    await table(fx.tenantId, 'webhooks').insert([
      {
        tenant: fx.tenantId,
        webhook_id: legacyWebhookId,
        name: 'Pre-existing asset hook',
        url: `${sinkBaseUrl}/hooks/legacy-mig`,
        method: 'POST',
        event_types: ['asset.created', 'asset.retired', 'ticket.created'],
        signing_secret_vault_path: `tenant/${fx.tenantId}/webhook_signing_secret_${legacyWebhookId}`,
        security_type: 'hmac_signature',
        verify_ssl: false,
        rate_limit_per_min: 100,
        is_active: true,
        created_by_user_id: fx.userId,
      },
      {
        tenant: fx.tenantId,
        webhook_id: nonAssetWebhookId,
        name: 'Ticket only hook',
        url: `${sinkBaseUrl}/hooks/ticket-only`,
        method: 'POST',
        event_types: ['ticket.created'],
        signing_secret_vault_path: `tenant/${fx.tenantId}/webhook_signing_secret_${nonAssetWebhookId}`,
        security_type: 'hmac_signature',
        verify_ssl: false,
        rate_limit_per_min: 100,
        is_active: true,
        created_by_user_id: fx.userId,
      },
    ]);

    await migration.up(db);
    expect(await db.schema.hasColumn('webhooks', 'legacy_inert_event_types')).toBe(true);

    const [legacyRow, ticketRow] = await Promise.all([
      table(fx.tenantId, 'webhooks').where({ webhook_id: legacyWebhookId }).first(),
      table(fx.tenantId, 'webhooks').where({ webhook_id: nonAssetWebhookId }).first(),
    ]);
    expect(legacyRow.legacy_inert_event_types).toEqual(['asset.created', 'asset.retired']);
    expect(ticketRow.legacy_inert_event_types).toEqual([]);

    // webhookModel.listForEventType excludes the backfilled asset.created row while keeping ticket.created active.
    expect(await webhookModel.listForEventType(fx.tenantId, 'asset.created')).toEqual([]);
    const ticketSubs = await webhookModel.listForEventType(fx.tenantId, 'ticket.created');
    expect(ticketSubs.map((s) => s.webhookId).sort()).toEqual([legacyWebhookId, nonAssetWebhookId].sort());

    // After explicit re-save, re-running migration.up is idempotent and does not re-inert the saved row.
    await webhookModel.update(legacyWebhookId, fx.tenantId, {
      eventTypes: ['asset.created', 'asset.retired', 'ticket.created'],
    });
    await migration.up(db);
    const afterReRun = await table(fx.tenantId, 'webhooks').where({ webhook_id: legacyWebhookId }).first();
    expect(afterReRun.legacy_inert_event_types).toEqual([]);
  });

  it('delivers signed asset.* webhooks across UI, bulk, and REST paths', async () => {
    const secret = 's6-all-paths-secret';
    await webhookModel.insert({
      tenant: fx.tenantId,
      name: 'All Asset Events',
      url: `${sinkBaseUrl}/hooks/all`,
      eventTypes: ['asset.created', 'asset.updated', 'asset.deleted', 'asset.checked_out', 'asset.checked_in'],
      signingSecret: secret,
      verifySsl: false,
      createdByUserId: fx.userId,
    });

    // 1. UI createAsset -> asset.created
    const created: any = await createAsset(baseAsset(fx.clientA, { name: 'UI Created Laptop' }) as any);
    expect(assetActionErrorFrom(created)).toBeNull();
    let reqs = await drain(1);
    expect(reqs.map((r) => r.body.event_type)).toEqual(['asset.created']);
    expect(reqs[0].body.data).toMatchObject({
      asset_id: created.asset_id,
      client_id: fx.clientA,
      name: 'UI Created Laptop',
    });
    expectSignedWith(reqs[0], secret);

    // 2. UI updateAsset -> asset.updated
    const updated: any = await updateAsset(created.asset_id, { name: 'UI Renamed Laptop' } as any);
    expect(assetActionErrorFrom(updated)).toBeNull();
    reqs = await drain(1);
    expect(reqs.map((r) => r.body.event_type)).toEqual(['asset.updated']);
    expect(reqs[0].body.data).toMatchObject({
      asset_id: created.asset_id,
      client_id: fx.clientA,
      name: 'UI Renamed Laptop',
      changed_fields: ['name'],
    });
    expectSignedWith(reqs[0], secret);

    // 3. UI Identity tile assignAssetContact -> asset.checked_out (+ asset.updated), then clear -> asset.checked_in (+ asset.updated)
    const assigned = await assignAssetContact(created.asset_id, fx.contactA1, { source: 'manual', note: 'Desk pickup' });
    expect(assetActionErrorFrom(assigned)).toBeNull();
    reqs = await drain(2);
    const uiOut = reqs.find((r) => r.body.event_type === 'asset.checked_out');
    expect(uiOut).toBeDefined();
    expect(uiOut.body.data).toMatchObject({
      asset_id: created.asset_id,
      client_id: fx.clientA,
      item_kind: 'asset',
      item_id: created.asset_id,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      holder_name: 'Jane Doe',
      source: 'manual',
      acceptance_state: 'not_required',
      note: 'Desk pickup',
    });
    reqs.forEach((r) => expectSignedWith(r, secret));

    const cleared = await assignAssetContact(created.asset_id, null, { note: 'Returned to IT' });
    expect(assetActionErrorFrom(cleared)).toBeNull();
    reqs = await drain(2);
    const uiIn = reqs.find((r) => r.body.event_type === 'asset.checked_in');
    expect(uiIn).toBeDefined();
    expect(uiIn.body.data).toMatchObject({
      asset_id: created.asset_id,
      client_id: fx.clientA,
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      holder_name: 'Jane Doe',
      note: 'Returned to IT',
    });
    reqs.forEach((r) => expectSignedWith(r, secret));

    // 4. Bulk bulkUpdateAssets -> asset.checked_out
    const bulkRes: any = await bulkUpdateAssets([created.asset_id], { contact_name_id: fx.contactA2 });
    expect(assetActionErrorFrom(bulkRes)).toBeNull();
    reqs = await drain(1);
    const bulkOut = reqs.find((r) => r.body.event_type === 'asset.checked_out');
    expect(bulkOut).toBeDefined();
    expect(bulkOut.body.data).toMatchObject({
      asset_id: created.asset_id,
      client_id: fx.clientA,
      holder_kind: 'contact',
      holder_id: fx.contactA2,
      holder_name: 'Sam Patel',
    });
    reqs.forEach((r) => expectSignedWith(r, secret));

    // 5. REST AssetService.update (check-in and check-out) + AssetService.delete -> asset.deleted
    const service = new AssetService();
    const ctx = { tenant: fx.tenantId, userId: fx.userId, db } as any;

    await service.update(created.asset_id, { contact_name_id: null } as any, ctx);
    reqs = await drain(1);
    const restIn = reqs.find((r) => r.body.event_type === 'asset.checked_in');
    expect(restIn).toBeDefined();
    expect(restIn.body.data).toMatchObject({
      asset_id: created.asset_id,
      client_id: fx.clientA,
      holder_id: fx.contactA2,
    });
    expectSignedWith(restIn, secret);

    await service.update(created.asset_id, { contact_name_id: fx.contactA1 } as any, ctx);
    reqs = await drain(1);
    const restOut = reqs.find((r) => r.body.event_type === 'asset.checked_out');
    expect(restOut).toBeDefined();
    expect(restOut.body.data).toMatchObject({
      asset_id: created.asset_id,
      client_id: fx.clientA,
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      holder_name: 'Jane Doe',
      source: 'api',
    });
    expectSignedWith(restOut, secret);

    // REST AssetService.create -> asset.created, then REST AssetService.delete -> asset.deleted
    const restAsset: any = await service.create(baseAsset(fx.clientA, { name: 'Delete Me REST' }) as any, ctx);
    reqs = await drain(1);
    expect(reqs.map((r) => r.body.event_type)).toEqual(['asset.created']);
    expect(reqs[0].body.data).toMatchObject({
      asset_id: restAsset.asset_id,
      client_id: fx.clientA,
      name: 'Delete Me REST',
    });
    expectSignedWith(reqs[0], secret);

    await service.delete(restAsset.asset_id, ctx);
    reqs = await drain(1);
    expect(reqs.map((r) => r.body.event_type)).toEqual(['asset.deleted']);
    expect(reqs[0].body.data).toMatchObject({
      asset_id: restAsset.asset_id,
      client_id: fx.clientA,
    });
    expect(typeof reqs[0].body.data.deleted_at).toBe('string');
    expectSignedWith(reqs[0], secret);

    const uiDelAsset: any = await createAsset(baseAsset(fx.clientA, { name: 'Delete Me UI' }) as any);
    await drain(1);
    const delRes: any = await deleteAsset(uiDelAsset.asset_id);
    expect(delRes.success).toBe(true);
    reqs = await drain(1);
    expect(reqs.map((r) => r.body.event_type)).toEqual(['asset.deleted']);
    expect(reqs[0].body.data).toMatchObject({
      asset_id: uiDelAsset.asset_id,
      client_id: fx.clientA,
    });
    expectSignedWith(reqs[0], secret);
  });

  it('enforces entity_ids filtering (asset_id & client_id), default commercial/secret exclusion, opt-in commercial fields, and narrowed allowlists', async () => {
    const asset: any = await createAsset(
      baseAsset(fx.clientA, {
        name: 'MacBook Pro 16',
        serial_number: 'SN-MBP-16',
        purchase_cost: 349900,
        purchase_cost_currency: 'USD',
        purchase_date: '2026-06-15T00:00:00.000Z',
        order_number: 'PO-2026-99',
        vendor_id: fx.vendorId,
      }) as any,
    );
    expect(assetActionErrorFrom(asset)).toBeNull();

    const defaultSecret = 'sec-default';
    const commercialSecret = 'sec-commercial';
    const narrowSecret = 'sec-narrow';
    const wrongClientSecret = 'sec-wrong';

    // 1. Default payload_fields (null), filtered by client_id
    await webhookModel.insert({
      tenant: fx.tenantId,
      name: 'Client Default',
      url: `${sinkBaseUrl}/hooks/default`,
      eventTypes: ['asset.checked_out'],
      eventFilter: { entity_ids: [fx.clientA] },
      payloadFields: null,
      signingSecret: defaultSecret,
      verifySsl: false,
      createdByUserId: fx.userId,
    });

    // 2. Explicit opt-in commercial fields, filtered by asset_id
    await webhookModel.insert({
      tenant: fx.tenantId,
      name: 'Asset Commercial Opt-In',
      url: `${sinkBaseUrl}/hooks/commercial`,
      eventTypes: ['asset.checked_out'],
      eventFilter: { entity_ids: [asset.asset_id] },
      payloadFields: {
        asset: ['name', 'purchase_cost', 'purchase_cost_currency', 'purchase_date', 'order_number', 'vendor_id'],
      },
      signingSecret: commercialSecret,
      verifySsl: false,
      createdByUserId: fx.userId,
    });

    // 3. Narrowed allowlist
    await webhookModel.insert({
      tenant: fx.tenantId,
      name: 'Narrowed Allowlist',
      url: `${sinkBaseUrl}/hooks/narrow`,
      eventTypes: ['asset.checked_out'],
      payloadFields: { asset: ['holder_name'] },
      signingSecret: narrowSecret,
      verifySsl: false,
      createdByUserId: fx.userId,
    });

    // 4. Wrong client filter -> must receive zero deliveries
    await webhookModel.insert({
      tenant: fx.tenantId,
      name: 'Wrong Client',
      url: `${sinkBaseUrl}/hooks/wrong-client`,
      eventTypes: ['asset.checked_out'],
      eventFilter: { entity_ids: [fx.clientB] },
      signingSecret: wrongClientSecret,
      verifySsl: false,
      createdByUserId: fx.userId,
    });

    const assigned = await assignAssetContact(asset.asset_id, fx.contactA1, { source: 'manual', note: 'Provisioned' });
    expect(assetActionErrorFrom(assigned)).toBeNull();

    const reqs = await drain(3);
    expect(reqs).toHaveLength(3);

    const byPath = Object.fromEntries(reqs.map((r) => [r.path, r]));
    expect(Object.keys(byPath).sort()).toEqual(['/hooks/commercial', '/hooks/default', '/hooks/narrow']);
    expect(byPath['/hooks/wrong-client']).toBeUndefined();

    // Default payload: rich identity + checkout details, ZERO commercial fields, ZERO license keys
    const defReq = byPath['/hooks/default'];
    expectSignedWith(defReq, defaultSecret);
    expect(defReq.body.data).toMatchObject({
      asset_id: asset.asset_id,
      client_id: fx.clientA,
      name: 'MacBook Pro 16',
      asset_tag: asset.asset_tag,
      serial_number: 'SN-MBP-16',
      asset_type: 'unknown',
      status: 'active',
      item_kind: 'asset',
      item_id: asset.asset_id,
      quantity: 1,
      holder_kind: 'contact',
      holder_id: fx.contactA1,
      holder_name: 'Jane Doe',
      source: 'manual',
      acceptance_state: 'not_required',
      note: 'Provisioned',
    });
    expect(typeof defReq.body.data.checkout_id).toBe('string');
    expect(typeof defReq.body.data.checked_out_at).toBe('string');
    for (const forbidden of [
      'purchase_cost',
      'purchase_cost_currency',
      'purchase_date',
      'order_number',
      'vendor_id',
      'product_key',
      'license_key',
    ]) {
      expect(defReq.body.data).not.toHaveProperty(forbidden);
    }

    // Opt-in commercial payload: includes asset_id + chosen commercial fields, strips unselected fields
    const commReq = byPath['/hooks/commercial'];
    expectSignedWith(commReq, commercialSecret);
    expect(commReq.body.data).toEqual({
      asset_id: asset.asset_id,
      name: 'MacBook Pro 16',
      purchase_cost: 349900,
      purchase_cost_currency: 'USD',
      purchase_date: '2026-06-15T00:00:00.000Z',
      order_number: 'PO-2026-99',
      vendor_id: fx.vendorId,
    });

    // Narrowed allowlist: retains asset_id + selected field only
    const narrowReq = byPath['/hooks/narrow'];
    expectSignedWith(narrowReq, narrowSecret);
    expect(narrowReq.body.data).toEqual({
      asset_id: asset.asset_id,
      holder_name: 'Jane Doe',
    });
  });

  it('sends only ids to an ids_only row while a full row on the same event is unchanged', async () => {
    const secret = 'ids-only-secret';
    for (const [name, payloadMode] of [['ids', 'ids_only'], ['full', 'full']] as const) {
      await webhookModel.insert({
        tenant: fx.tenantId,
        name,
        url: `${sinkBaseUrl}/hooks/${name}`,
        eventTypes: ['asset.created'],
        signingSecret: secret,
        verifySsl: false,
        payloadMode,
        createdByUserId: fx.userId,
      });
    }

    const created: any = await createAsset(baseAsset(fx.clientA, { name: 'Ids Only Laptop' }) as any);
    expect(assetActionErrorFrom(created)).toBeNull();
    const reqs = await drain(2);

    expect(reqs).toHaveLength(2);
    reqs.forEach((req) => expectSignedWith(req, secret));
    const ids = reqs.find((r) => r.body.data.name === undefined);
    const full = reqs.find((r) => r.body.data.name !== undefined);
    expect(ids.body.data).toEqual({ asset_id: created.asset_id, client_id: fx.clientA });
    expect(full.body.data).toMatchObject({ asset_id: created.asset_id, name: 'Ids Only Laptop' });
  });

  it('keeps legacy asset.* rows non-delivering until an admin re-saves event_types, while unregistered asset.* stays inert (F110)', async () => {
    const secret = 'sec-legacy-safety';
    const created = await webhookModel.insert({
      tenant: fx.tenantId,
      name: 'Legacy Asset Subscriber',
      url: `${sinkBaseUrl}/hooks/legacy`,
      eventTypes: ['asset.created', 'asset.retired'],
      signingSecret: secret,
      verifySsl: false,
      createdByUserId: fx.userId,
    });

    // Simulate the state produced by the migration for a pre-existing row storing asset.* names.
    await table(fx.tenantId, 'webhooks')
      .where({ webhook_id: created.webhookId })
      .update({ legacy_inert_event_types: ['asset.created', 'asset.retired'] });

    // 1. Pre-existing row does NOT deliver on asset.created.
    await createAsset(baseAsset(fx.clientA, { name: 'Before Resave 1' }) as any);
    let reqs = await drain(0);
    expect(reqs).toEqual([]);

    // 2. Non-eventTypes updates (toggle active state, REST rename without event_types) do NOT clear legacy_inert_event_types.
    await setWebhookActiveState(created.webhookId, false);
    await setWebhookActiveState(created.webhookId, true);
    const webhookService = new WebhookService();
    vi.spyOn(webhookService as any, 'validateWebhookUrl').mockResolvedValue(undefined);
    await webhookService.updateWebhook(created.webhookId, { name: 'Legacy Renamed' } as any, fx.tenantId);

    const stillInertRow = await table(fx.tenantId, 'webhooks').where({ webhook_id: created.webhookId }).first();
    expect(stillInertRow.legacy_inert_event_types).toEqual(['asset.created', 'asset.retired']);

    await createAsset(baseAsset(fx.clientA, { name: 'Before Resave 2' }) as any);
    reqs = await drain(0);
    expect(reqs).toEqual([]);

    // 3. Admin re-saves event_types via upsertWebhook -> asset.created begins delivering; asset.retired round-trips but stays inert.
    const saved: any = await upsertWebhook({
      webhookId: created.webhookId,
      name: 'Legacy Renamed',
      url: `${sinkBaseUrl}/hooks/legacy`,
      eventTypes: ['asset.created', 'asset.retired'],
      verifySsl: false,
      isActive: true,
    });
    expect(saved.webhook?.webhookId).toBe(created.webhookId);

    const activatedRow = await table(fx.tenantId, 'webhooks').where({ webhook_id: created.webhookId }).first();
    expect(activatedRow.legacy_inert_event_types).toEqual([]);

    const afterAsset: any = await createAsset(baseAsset(fx.clientA, { name: 'After Resave' }) as any);
    reqs = await drain(1);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].body.event_type).toBe('asset.created');
    expect(reqs[0].body.data).toMatchObject({
      asset_id: afterAsset.asset_id,
      client_id: fx.clientA,
      name: 'After Resave',
    });
    expectSignedWith(reqs[0], secret);

    // 4. REST updateWebhook with event_types also clears legacy_inert_event_types, while rejecting newly added asset.retired on another webhook.
    const restLegacy = await webhookModel.insert({
      tenant: fx.tenantId,
      name: 'REST Legacy Row',
      url: `${sinkBaseUrl}/hooks/rest-legacy`,
      eventTypes: ['asset.created'],
      signingSecret: secret,
      verifySsl: false,
      createdByUserId: fx.userId,
    });
    await table(fx.tenantId, 'webhooks')
      .where({ webhook_id: restLegacy.webhookId })
      .update({ legacy_inert_event_types: ['asset.created'] });

    await expect(
      webhookService.updateWebhook(
        restLegacy.webhookId,
        { event_types: ['asset.created', 'asset.retired'] } as any,
        fx.tenantId,
      ),
    ).rejects.toThrow(/Unsupported event type: asset\.retired/);

    await webhookService.updateWebhook(
      restLegacy.webhookId,
      { event_types: ['asset.created'] } as any,
      fx.tenantId,
    );
    const restRow = await table(fx.tenantId, 'webhooks').where({ webhook_id: restLegacy.webhookId }).first();
    expect(restRow.legacy_inert_event_types).toEqual([]);
  });
});
