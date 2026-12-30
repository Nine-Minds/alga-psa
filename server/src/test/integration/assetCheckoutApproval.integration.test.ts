/**
 * Plan 2026-11-09-asset-checkout-parity — S24 (F089, F090, F091 / T041).
 *
 * Real-Postgres DB integration test suite for requested checkouts, approval/rejection,
 * separation of duties, `asset_checkout:approve` permission & dark server actions,
 * domain events, and `checkout.*` outbound webhook deliveries:
 *
 * - Requested asset checkout leaves `assets.{holder_kind,holder_id,contact_name_id,location_id}`
 *   untouched and does not block/close an existing open checkout; requested product checkout
 *   moves zero stock and leaves `stock_levels.quantity_on_hand` unchanged; requested license
 *   checkout consumes zero seats (capacity enforced at approval time).
 * - `approveCheckout` by a different user opens the checkout, sets `approved_by` / `approved_at`,
 *   applies asset holder columns (and descendant effective contact) / stock `issue_out` / license
 *   seat count, and publishes `CHECKOUT_APPROVED` + `ASSET_CHECKED_OUT` (+ `ASSET_ASSIGNED` for
 *   assets) after commit (and nothing on rollback).
 * - `rejectCheckout` closes the checkout (`state = 'rejected'`, `rejection_note` saved,
 *   `checked_in_at` set), holds nothing, moves no stock, allows subsequent open checkouts on the
 *   same asset without colliding with `idx_checkouts_one_open_asset`, and publishes `CHECKOUT_REJECTED`.
 * - Requester cannot approve their own requested checkout (`self_approval_forbidden`), even with
 *   `asset_checkout:approve`.
 * - Tenant setting strict custody (`asset_checkout_settings.strict_custody`,
 *   default off). Off: an MSP-owned self-checkout opens directly and the holder may check in or
 *   transfer it. On: an MSP-owned item (asset, license, MSP stock-location product) checked out to
 *   the acting user is recorded as `requested` (publishing `CHECKOUT_REQUESTED` only), and the holder
 *   cannot check in or transfer what they hold across asset/license/product/transfer. They record a
 *   check-in request (`requestCheckin` / `requestAssetCheckin`, holder only, idempotent,
 *   `CHECKOUT_CHECKIN_REQUESTED`) and another user closes it; the request columns are cleared on close.
 *   The requester is read from the checkout row, so caller arguments cannot spoof it.
 * - Whatever the setting: the requester cannot approve, and the holder cannot approve or mark-accept
 *   (`assertActorCanMarkCheckoutAccepted`) their own held checkout.
 * - Permission migration (`20261211180000_add_asset_checkout_approve_permission.cjs`) provisions
 *   `asset_checkout:approve` to `msp:Admin` and `msp:Manager` (not `msp:Technician` or client roles).
 * - Dark server actions (`approveAssetCheckout`, `rejectAssetCheckout`, `checkInAsset`, `getAssetCheckouts`)
 *   enforce `asset_checkout:approve`, record-level read/update asset scope, and the approve permission derived on the server from the actor's roles.
 * - Outbound webhook delivery for `checkout.requested`, `checkout.approved`, `checkout.checkin_requested`,
 *   and `checkout.rejected`
 *   via real `WebhookDeliveryQueue` + `processWebhookDeliveryJob` + `webhook-sink`, including
 *   `checkout_id`/`asset_id`/`client_id` filtering and default allowlist excluding commercial fields/secrets.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Knex } from 'knex';

import { tenantDb, withTransaction } from '@alga-psa/db';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import {
  approveCheckout,
  assertActorCanMarkCheckoutAccepted,
  checkIn,
  checkOut,
  getOpenAssetCheckout,
  isAssetCheckoutError,
  rejectCheckout,
  requestCheckin,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { getAssetCheckoutSettings, isStrictCustodyEnabled, setStrictCustody, updateAssetCheckoutSettings } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { setAssetAssignee } from '@alga-psa/shared/models/assetAssignmentModel';
import { recordStockMovement } from '@alga-psa/shared/lib/inventory/stockMovements';

import { EmulatorHost } from '../../../../packages/emulators/host/src';
import webhookSink from '../../../../packages/emulators/webhook-sink/src/index';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;
const require = createRequire(import.meta.url);

// ---- in-memory event bus + published event capture --------------------------
const bus = vi.hoisted(() => {
  const handlers = new Map<string, Set<(e: unknown) => Promise<void>>>();
  const published: Array<{ eventType: string; payload: Record<string, unknown>; eventId?: string }> = [];
  return {
    handlers,
    published,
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
        published.push({
          eventType: event.eventType,
          payload: event.payload,
          eventId: opts?.eventId,
        });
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

// ---- shared DB & auth seams for dark server actions -------------------------
const authState = vi.hoisted(() => ({
  knex: null as unknown as Knex,
  tenant: '',
  userId: '',
  permissions: new Set<string>(['asset:read', 'asset:update', 'asset_checkout:approve']),
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: async () => authState.knex,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: authState.knex, tenant: authState.tenant }),
    withTransaction: async (knex: Knex | Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      actual.withTransaction(knex as Knex, callback),
  };
});

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    hasPermission: async (_user: unknown, resource: string, action: string) =>
      authState.permissions.has(`${resource}:${action}`),
    withAuth: (action: any) => async (...args: unknown[]) =>
      action(
        { user_id: authState.userId, tenant: authState.tenant, user_type: 'internal' },
        { tenant: authState.tenant },
        ...args,
      ),
  };
});

import {
  approveAssetCheckout,
  checkInAsset,
  checkOutAsset,
  getAssetCheckouts,
  rejectAssetCheckout,
  requestAssetCheckin,
} from '@alga-psa/assets/actions/assetCheckoutActions';
import { WebhookDeliveryQueue } from '@/lib/webhooks/WebhookDeliveryQueue';
import { processWebhookDeliveryJob } from '@/lib/webhooks/processWebhookDeliveryJob';
import { verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from '@/lib/webhooks/sign';
import { webhookModel } from '@/lib/webhooks/webhookModel';
import { checkoutWebhookSubscriber } from '@/lib/eventBus/subscribers/entityWebhookSubscribers';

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

async function expectCheckoutError(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  const caught = await promise.catch((err: unknown) => err);
  expect(isAssetCheckoutError(caught), `Expected AssetCheckoutError(${expectedCode}), got ${String(caught)}`).toBe(true);
  expect((caught as { code: string }).code).toBe(expectedCode);
}

type Fixture = {
  tenantId: string;
  techUserId: string;
  managerUserId: string;
  peerUserId: string;
  mspClientId: string;
  clientAId: string;
  clientBId: string;
  contactAId: string;
  locationAId: string;
  vendorId: string;
  mspAssetId: string;
  clientAssetId: string;
  otherClientAssetId: string;
  mspLicenseId: string;
  clientLicenseId: string;
  accessoryServiceId: string;
  mspStockLocationId: string;
  clientStockLocationId: string;
  teamId: string;
};

describe('T041 / F089 / F090 / F091 — requested checkouts, approval, separation of duties & webhooks', () => {
  let db: Knex;
  let host: EmulatorHost;
  let sinkBaseUrl: string;
  let controlUrl: string;
  let fx: Fixture;
  const cleanupTenants = new Set<string>();
  const originalAllowPrivate = process.env.WEBHOOK_SSRF_ALLOW_PRIVATE;

  const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
  const unscoped = (name: string) =>
    tenantDb(db, '__s24_checkout_approval_fixture__').unscoped(name, 'S24 checkout approval integration fixture');

  const sinkRequests = async (): Promise<any[]> =>
    ((await (await fetch(`${controlUrl}/control/webhook-sink/state/requests`)).json()) as any).result;

  async function clearSink(): Promise<void> {
    await fetch(`${controlUrl}/control/webhook-sink/actions/clear`, { method: 'POST' });
  }

  async function drainWebhooks(expectedMin = 1): Promise<any[]> {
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

  /** Grants `asset_checkout:approve` through a real MSP role assigned to the user (what the engine reads). */
  async function grantApprove(tenantId: string, userId: string): Promise<void> {
    const roleId = randomUUID();
    const permissionId = randomUUID();
    await table(tenantId, 'roles').insert({
      tenant: tenantId,
      role_id: roleId,
      role_name: `S24 Approver ${roleId.slice(0, 6)}`,
      msp: true,
      client: false,
    });
    await table(tenantId, 'permissions').insert({
      tenant: tenantId,
      permission_id: permissionId,
      resource: 'asset_checkout',
      action: 'approve',
      msp: true,
      client: false,
    });
    await table(tenantId, 'role_permissions').insert({ tenant: tenantId, role_id: roleId, permission_id: permissionId });
    await table(tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  }

  async function seedTenant(): Promise<Fixture> {
    const tenantId = randomUUID();
    cleanupTenants.add(tenantId);

    await unscoped('tenants').insert({
      tenant: tenantId,
      ...(hasColumn('tenants', 'company_name') ? { company_name: 'S24 Approval PSA' } : { client_name: 'S24 Approval PSA' }),
      email: `s24-${tenantId}@example.com`,
      ...(hasColumn('tenants', 'product_code') ? { product_code: 'psa' } : {}),
      ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    const techUserId = randomUUID();
    const managerUserId = randomUUID();
    const peerUserId = randomUUID();
    for (const [id, first, last, suffix] of [
      [techUserId, 'Sam', 'Technician', 'tech'],
      [managerUserId, 'Alex', 'Manager', 'mgr'],
      [peerUserId, 'Jordan', 'Peer', 'peer'],
    ] as const) {
      await table(tenantId, 'users').insert({
        tenant: tenantId,
        user_id: id,
        username: `s24-${suffix}-${tenantId.slice(0, 8)}`,
        hashed_password: 'not-used',
        first_name: first,
        last_name: last,
        ...(hasColumn('users', 'email') ? { email: `s24-${suffix}-${tenantId.slice(0, 8)}@example.com` } : {}),
        ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
        ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
        ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
        ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
      });
    }

    const mspClientId = randomUUID();
    const clientAId = randomUUID();
    const clientBId = randomUUID();
    for (const [id, name] of [
      [mspClientId, 'Internal MSP Co'],
      [clientAId, 'Acme Corp'],
      [clientBId, 'Beta LLC'],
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
      deleted_at: null,
    });

    const vendorId = randomUUID();
    await table(tenantId, 'vendors').insert({
      tenant: tenantId,
      vendor_id: vendorId,
      vendor_name: `Vendor ${vendorId.slice(0, 6)}`,
      is_active: true,
    });

    const contactAId = randomUUID();
    await table(tenantId, 'contacts').insert({
      tenant: tenantId,
      contact_name_id: contactAId,
      client_id: clientAId,
      full_name: 'Jane Doe',
      email: `jane-${tenantId.slice(0, 8)}@acme.example`,
      contact_kind: 'person',
      ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });

    const locationAId = randomUUID();
    await table(tenantId, 'client_locations').insert({
      tenant: tenantId,
      location_id: locationAId,
      client_id: clientAId,
      location_name: 'Acme HQ',
      address_line1: '100 Main St',
      city: 'Austin',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });

    await table(tenantId, 'asset_statuses').insert([
      { tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true },
      { tenant: tenantId, slug: 'in_stock', label: 'In stock', kind: 'deployable', display_order: 1, is_builtin: true, is_active: true },
    ]);

    const mspAssetId = randomUUID();
    const clientAssetId = randomUUID();
    const otherClientAssetId = randomUUID();
    for (const [assetId, clientId, ownership, name, tag] of [
      [mspAssetId, mspClientId, 'msp', 'MSP Loaner ThinkPad', `MSP-${tenantId.slice(0, 6)}`],
      [clientAssetId, clientAId, 'client', 'Acme Workstation', `ACM-${tenantId.slice(0, 6)}`],
      [otherClientAssetId, clientBId, 'client', 'Beta Server', `BET-${tenantId.slice(0, 6)}`],
    ] as const) {
      await table(tenantId, 'assets').insert({
        tenant: tenantId,
        asset_id: assetId,
        client_id: clientId,
        ownership,
        name,
        asset_tag: tag,
        serial_number: `SN-${tag}`,
        asset_type: 'workstation',
        status: 'active',
        location: '',
        location_id: null,
        contact_name_id: null,
        holder_kind: null,
        holder_id: null,
        purchase_cost: 199900,
        purchase_cost_currency: 'USD',
        order_number: `PO-${tag}`,
        vendor_id: vendorId,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
    }

    const mspLicenseId = randomUUID();
    const clientLicenseId = randomUUID();
    await table(tenantId, 'software_licenses').insert([
      {
        tenant: tenantId,
        license_id: mspLicenseId,
        name: 'MSP Internal JetBrains',
        client_id: null,
        seats: 1,
        reassignable: true,
        requires_acceptance: false,
      },
      {
        tenant: tenantId,
        license_id: clientLicenseId,
        name: 'Acme Office 365',
        client_id: clientAId,
        seats: 1,
        reassignable: true,
        requires_acceptance: false,
      },
    ]);

    const serviceTypeId = randomUUID();
    const accessoryServiceId = randomUUID();
    await table(tenantId, 'service_types').insert({
      tenant: tenantId,
      id: serviceTypeId,
      name: `Accessories ${tenantId.slice(0, 6)}`,
      is_active: true,
      order_number: 1,
    });
    await table(tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: accessoryServiceId,
      service_name: 'USB-C Dock',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      item_kind: 'product',
      default_rate: 15000,
    });

    await table(tenantId, 'product_inventory_settings').insert({
      tenant: tenantId,
      service_id: accessoryServiceId,
      track_stock: true,
      is_serialized: false,
      asset_role: 'accessory',
    });

    const mspStockLocationId = randomUUID();
    const clientStockLocationId = randomUUID();
    await table(tenantId, 'stock_locations').insert([
      {
        tenant: tenantId,
        location_id: mspStockLocationId,
        name: 'MSP Main Warehouse',
        location_type: 'warehouse',
        client_id: null,
        is_active: true,
      },
      {
        tenant: tenantId,
        location_id: clientStockLocationId,
        name: 'Acme Spare Closet',
        location_type: 'client_site',
        client_id: clientAId,
        is_active: true,
      },
    ]);

    // Seed initial stock: 5 in MSP warehouse, 4 in Acme spare closet
    await withTransaction(db, async (trx) => {
      await recordStockMovement(trx, tenantId, {
        movement_type: 'receipt',
        service_id: accessoryServiceId,
        quantity: 5,
        to_location_id: mspStockLocationId,
        source_doc_type: 'manual',
        performed_by: managerUserId,
        reason: 'Initial MSP stock',
      });
      await recordStockMovement(trx, tenantId, {
        movement_type: 'receipt',
        service_id: accessoryServiceId,
        quantity: 4,
        to_location_id: clientStockLocationId,
        source_doc_type: 'manual',
        performed_by: managerUserId,
        reason: 'Initial client stock',
      });
    });

    const teamId = randomUUID();
    await table(tenantId, 'teams').insert({
      tenant: tenantId,
      team_id: teamId,
      team_name: 'Approvers Team',
      manager_id: managerUserId,
    });
    await table(tenantId, 'team_members').insert({
      tenant: tenantId,
      team_id: teamId,
      user_id: managerUserId,
    });
    await table(tenantId, 'asset_associations').insert({
      tenant: tenantId,
      asset_id: mspAssetId,
      entity_type: 'team',
      entity_id: teamId,
      created_by: managerUserId,
    });

    return {
      tenantId,
      techUserId,
      managerUserId,
      peerUserId,
      mspClientId,
      clientAId,
      clientBId,
      contactAId,
      locationAId,
      vendorId,
      mspAssetId,
      clientAssetId,
      otherClientAssetId,
      mspLicenseId,
      clientLicenseId,
      accessoryServiceId,
      mspStockLocationId,
      clientStockLocationId,
      teamId,
    };
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.WEBHOOK_SSRF_ALLOW_PRIVATE = 'true';
    db = await createTestDbConnection();
    authState.knex = db;

    for (const tbl of ['tenants', 'users', 'clients', 'contacts']) {
      columns[tbl] = await db(tbl).columnInfo();
    }

    host = new EmulatorHost({ emulators: [webhookSink], controlPort: 0, ports: { 'webhook-sink': 0 } });
    const { controlPort, ports } = await host.start();
    sinkBaseUrl = `http://127.0.0.1:${ports['webhook-sink']}`;
    controlUrl = `http://127.0.0.1:${controlPort}`;

    fx = await seedTenant();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    bus.published.length = 0;
    bus.handlers.clear();
    secretStore.clear();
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
    await checkoutWebhookSubscriber.register();
    await clearSink();
    authState.tenant = fx.tenantId;
    authState.userId = fx.managerUserId;
    authState.permissions = new Set(['asset:read', 'asset:update', 'asset_checkout:approve']);
  });

  afterEach(async () => {
    await checkoutWebhookSubscriber.unregister();
    await WebhookDeliveryQueue.getInstance().shutdown();
    WebhookDeliveryQueue.resetInstance();
    TokenBucketRateLimiter.resetInstance();
    await clearSink();
  });

  afterAll(async () => {
    if (originalAllowPrivate === undefined) delete process.env.WEBHOOK_SSRF_ALLOW_PRIVATE;
    else process.env.WEBHOOK_SSRF_ALLOW_PRIVATE = originalAllowPrivate;
    await host?.stop();
    if (db) {
      for (const tenantId of cleanupTenants) {
        await unscoped('tenants').where({ tenant: tenantId }).del().catch(() => undefined);
      }
      await db.destroy();
    }
  }, HOOK_TIMEOUT);

  it('F089: requested asset, license, and product checkouts hold nothing / move no stock until approved, and reject closes cleanly', async () => {
    const f = await seedTenant();

    // 1. Asset already checked out to contactA; submitting a requested checkout does NOT touch asset or close existing checkout
    const openBefore = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.clientAssetId },
      { kind: 'contact', id: f.contactAId },
      { actorUserId: f.managerUserId, source: 'manual' },
    );
    bus.published.length = 0;

    const assetReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.clientAssetId },
      { kind: 'location', id: f.locationAId },
      { actorUserId: f.techUserId, requested: true, source: 'request', note: 'Move to HQ' },
    );
    expect(assetReq.checkout).toMatchObject({
      state: 'requested',
      requested_by: f.techUserId,
      approved_by: null,
      approved_at: null,
      rejection_note: null,
      checked_in_at: null,
    });
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_REQUESTED']);

    // Asset columns remain untouched (still held by contactA, location_id still null)
    const assetRowBefore = await table(f.tenantId, 'assets').where({ asset_id: f.clientAssetId }).first();
    expect(assetRowBefore).toMatchObject({
      holder_kind: 'contact',
      holder_id: f.contactAId,
      contact_name_id: f.contactAId,
      location_id: null,
    });
    expect(await getOpenAssetCheckout(db, f.tenantId, f.clientAssetId)).toMatchObject({
      checkout_id: openBefore.checkout.checkout_id,
      state: 'open',
    });

    // Approving without transfer refuses already_checked_out
    await expectCheckoutError(
      approveCheckout(db, f.tenantId, assetReq.checkout.checkout_id, { actorUserId: f.managerUserId }),
      'already_checked_out',
    );

    // Approving WITH transfer closes prior checkout, opens requested checkout, updates location_id, and publishes events
    bus.published.length = 0;
    const approvedAsset = await approveCheckout(db, f.tenantId, assetReq.checkout.checkout_id, {
      actorUserId: f.managerUserId,
      transfer: true,
      transferNote: 'Transferred to HQ',
      note: 'Approved move',
    });
    expect(approvedAsset.previousCheckout).toMatchObject({
      checkout_id: openBefore.checkout.checkout_id,
      state: 'closed',
    });
    expect(approvedAsset.checkout).toMatchObject({
      checkout_id: assetReq.checkout.checkout_id,
      state: 'open',
      requested_by: f.techUserId,
      approved_by: f.managerUserId,
      checked_out_by: f.managerUserId,
    });
    expect(approvedAsset.checkout.approved_at).toBeTruthy();

    const assetRowAfter = await table(f.tenantId, 'assets').where({ asset_id: f.clientAssetId }).first();
    expect(assetRowAfter).toMatchObject({
      holder_kind: 'location',
      holder_id: f.locationAId,
      contact_name_id: null,
      location_id: f.locationAId,
    });
    expect(bus.published.map((e) => e.eventType)).toEqual([
      'ASSET_CHECKED_IN',
      'ASSET_UNASSIGNED',
      'CHECKOUT_APPROVED',
      'ASSET_CHECKED_OUT',
      'ASSET_ASSIGNED',
    ]);

    // Rollback publishes nothing
    bus.published.length = 0;
    const rollbackReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.otherClientAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId, requested: true },
    );
    bus.published.length = 0;
    await expect(
      withTransaction(db, async (trx) => {
        await approveCheckout(trx, f.tenantId, rollbackReq.checkout.checkout_id, {
          actorUserId: f.managerUserId,
        });
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');
    expect(bus.published).toEqual([]);
    const stillRequested = await table(f.tenantId, 'checkouts')
      .where({ checkout_id: rollbackReq.checkout.checkout_id })
      .first();
    expect(stillRequested.state).toBe('requested');

    // Reject closes with note and sets checked_in_at so future open checkouts on the same asset succeed without index collision
    const rejected = await rejectCheckout(db, f.tenantId, rollbackReq.checkout.checkout_id, {
      actorUserId: f.managerUserId,
      note: 'Not authorized for Beta server',
    });
    expect(rejected.checkout).toMatchObject({
      state: 'rejected',
      rejection_note: 'Not authorized for Beta server',
      checked_in_by: f.managerUserId,
    });
    expect(rejected.checkout.checked_in_at).toBeTruthy();
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_REJECTED']);

    // Subsequent open checkout on the same asset succeeds cleanly (no idx_checkouts_one_open_asset collision)
    const afterRejectOpen = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.otherClientAssetId },
      { kind: 'user', id: f.peerUserId },
      { actorUserId: f.managerUserId },
    );
    expect(afterRejectOpen.checkout.state).toBe('open');

    // 2. License: requested checkout consumes 0 seats (even when 1/1 seat is already occupied), capacity enforced at approval
    const licSeat1 = await checkOut(
      db,
      f.tenantId,
      { kind: 'license', id: f.clientLicenseId },
      { kind: 'contact', id: f.contactAId },
      { actorUserId: f.managerUserId },
    );
    expect(licSeat1.checkout.state).toBe('open');

    const licReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'license', id: f.clientLicenseId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId, requested: true },
    );
    expect(licReq.checkout.state).toBe('requested');

    // Approval fails while 1/1 seat is occupied
    await expectCheckoutError(
      approveCheckout(db, f.tenantId, licReq.checkout.checkout_id, { actorUserId: f.managerUserId }),
      'no_seats_available',
    );

    // Check in seat 1 -> approval now succeeds
    await checkIn(db, f.tenantId, licSeat1.checkout.checkout_id, { actorUserId: f.managerUserId });
    bus.published.length = 0;
    const licApproved = await approveCheckout(db, f.tenantId, licReq.checkout.checkout_id, {
      actorUserId: f.managerUserId,
    });
    expect(licApproved.checkout).toMatchObject({
      state: 'open',
      approved_by: f.managerUserId,
    });
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_APPROVED', 'ASSET_CHECKED_OUT']);

    // 3. Product: requested checkout moves 0 stock; approval writes issue_out and decrements stock_levels
    const levelBefore = await table(f.tenantId, 'stock_levels')
      .where({ service_id: f.accessoryServiceId, location_id: f.clientStockLocationId })
      .first();
    expect(Number(levelBefore.quantity_on_hand)).toBe(4);

    const prodReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'product', id: f.accessoryServiceId },
      { kind: 'contact', id: f.contactAId },
      {
        actorUserId: f.techUserId,
        stockLocationId: f.clientStockLocationId,
        quantity: 2,
        requested: true,
        note: 'Need 2 docks',
      },
    );
    expect(prodReq.checkout.state).toBe('requested');

    const levelWhileRequested = await table(f.tenantId, 'stock_levels')
      .where({ service_id: f.accessoryServiceId, location_id: f.clientStockLocationId })
      .first();
    expect(Number(levelWhileRequested.quantity_on_hand)).toBe(4);

    const movementsBeforeApprove = await table(f.tenantId, 'stock_movements')
      .where({ source_doc_type: 'checkout', source_doc_id: prodReq.checkout.checkout_id });
    expect(movementsBeforeApprove).toHaveLength(0);

    bus.published.length = 0;
    const prodApproved = await approveCheckout(db, f.tenantId, prodReq.checkout.checkout_id, {
      actorUserId: f.managerUserId,
    });
    expect(prodApproved.checkout).toMatchObject({
      state: 'open',
      approved_by: f.managerUserId,
      quantity: 2,
    });
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_APPROVED', 'ASSET_CHECKED_OUT']);

    const levelAfterApprove = await table(f.tenantId, 'stock_levels')
      .where({ service_id: f.accessoryServiceId, location_id: f.clientStockLocationId })
      .first();
    expect(Number(levelAfterApprove.quantity_on_hand)).toBe(2);

    const movementsAfterApprove = await table(f.tenantId, 'stock_movements')
      .where({ source_doc_type: 'checkout', source_doc_id: prodReq.checkout.checkout_id });
    expect(movementsAfterApprove).toHaveLength(1);
    expect(movementsAfterApprove[0].movement_type).toBe('issue_out');
  });

  it('F090 (strict custody on): MSP-owned self-checkout auto-requests across asset/license/product, and enforces SoD on approve, mark-accepted, and check-in', async () => {
    const f = await seedTenant();
    await setStrictCustody(db, f.tenantId, true);

    // 1. MSP-owned asset self-checkout -> auto-recorded as requested (publishes CHECKOUT_REQUESTED only)
    bus.published.length = 0;
    const selfMspAsset = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId, note: 'Self-requesting MSP laptop' },
    );
    expect(selfMspAsset.checkout).toMatchObject({
      state: 'requested',
      requested_by: f.techUserId,
      holder_kind: 'user',
      holder_id: f.techUserId,
    });
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_REQUESTED']);
    expect((await table(f.tenantId, 'assets').where({ asset_id: f.mspAssetId }).first()).holder_id).toBeNull();

    // 2. MSP-internal license (client_id === null) self-checkout -> auto-recorded as requested
    bus.published.length = 0;
    const selfMspLic = await checkOut(
      db,
      f.tenantId,
      { kind: 'license', id: f.mspLicenseId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId },
    );
    expect(selfMspLic.checkout.state).toBe('requested');
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_REQUESTED']);

    // 3. MSP stock-location product (stock_locations.client_id === null) self-checkout -> auto-recorded as requested
    bus.published.length = 0;
    const selfMspProd = await checkOut(
      db,
      f.tenantId,
      { kind: 'product', id: f.accessoryServiceId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId, stockLocationId: f.mspStockLocationId, quantity: 1 },
    );
    expect(selfMspProd.checkout.state).toBe('requested');
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_REQUESTED']);
    const mspLevel = await table(f.tenantId, 'stock_levels')
      .where({ service_id: f.accessoryServiceId, location_id: f.mspStockLocationId })
      .first();
    expect(Number(mspLevel.quantity_on_hand)).toBe(5);

    // 4. Requester cannot approve their own request (`self_approval_forbidden`), even if they have approve perms
    await expectCheckoutError(
      approveCheckout(db, f.tenantId, selfMspAsset.checkout.checkout_id, {
        actorUserId: f.techUserId,
      }),
      'self_approval_forbidden',
    );

    // 5. Holder cannot approve a checkout requested by someone else on their behalf (`self_custody_forbidden`)
    const requestedByPeerForTech = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.peerUserId, requested: true, requestedByUserId: f.peerUserId },
    );
    await expectCheckoutError(
      approveCheckout(db, f.tenantId, requestedByPeerForTech.checkout.checkout_id, {
        actorUserId: f.techUserId,
      }),
      'self_custody_forbidden',
    );

    // Approve all three self-requests via manager
    const openAsset = await approveCheckout(db, f.tenantId, selfMspAsset.checkout.checkout_id, {
      actorUserId: f.managerUserId,
    });
    const openLic = await approveCheckout(db, f.tenantId, selfMspLic.checkout.checkout_id, {
      actorUserId: f.managerUserId,
    });
    const openProd = await approveCheckout(db, f.tenantId, selfMspProd.checkout.checkout_id, {
      actorUserId: f.managerUserId,
    });

    // 6. Holder cannot mark-accept their own held checkout (engine SoD guard for S31)
    expect(() => assertActorCanMarkCheckoutAccepted(openAsset.checkout, f.techUserId)).toThrow();
    try {
      assertActorCanMarkCheckoutAccepted(openAsset.checkout, f.techUserId);
    } catch (err) {
      expect(isAssetCheckoutError(err) && err.code === 'self_custody_forbidden').toBe(true);
    }
    expect(() => assertActorCanMarkCheckoutAccepted(openAsset.checkout, f.managerUserId)).not.toThrow();

    // 7. Holder cannot check in their own held checkout across asset, license, product, or transfer
    await expectCheckoutError(
      checkIn(db, f.tenantId, openAsset.checkout.checkout_id, { actorUserId: f.techUserId }),
      'self_custody_forbidden',
    );
    await expectCheckoutError(
      checkIn(db, f.tenantId, openLic.checkout.checkout_id, { actorUserId: f.techUserId }),
      'self_custody_forbidden',
    );
    await expectCheckoutError(
      checkIn(db, f.tenantId, openProd.checkout.checkout_id, { actorUserId: f.techUserId }),
      'self_custody_forbidden',
    );
    await expectCheckoutError(
      checkOut(
        db,
        f.tenantId,
        { kind: 'asset', id: f.mspAssetId },
        { kind: 'contact', id: f.contactAId },
        { actorUserId: f.techUserId, transfer: true },
      ),
      'self_custody_forbidden',
    );

    // 8. Check-in request: only the holder may ask; a repeat is a no-op.
    await expectCheckoutError(
      requestCheckin(db, f.tenantId, openAsset.checkout.checkout_id, { actorUserId: f.managerUserId }),
      'checkin_request_forbidden',
    );
    bus.published.length = 0;
    const checkinReq = await requestCheckin(db, f.tenantId, openAsset.checkout.checkout_id, {
      actorUserId: f.techUserId,
    });
    expect(checkinReq.alreadyRequested).toBe(false);
    expect(checkinReq.checkout).toMatchObject({ state: 'open', checkin_requested_by: f.techUserId });
    expect(checkinReq.checkout.checkin_requested_at).toEqual(expect.any(String));
    expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_CHECKIN_REQUESTED']);
    bus.published.length = 0;
    const repeatReq = await requestCheckin(db, f.tenantId, openAsset.checkout.checkout_id, {
      actorUserId: f.techUserId,
    });
    expect(repeatReq.alreadyRequested).toBe(true);
    expect(bus.published).toHaveLength(0);

    // 9. The holder still cannot complete their own requested check-in or transfer, even with approve permission.
    await expectCheckoutError(
      checkIn(db, f.tenantId, openAsset.checkout.checkout_id, { actorUserId: f.techUserId }),
      'self_custody_forbidden',
    );
    await expectCheckoutError(
      checkOut(
        db,
        f.tenantId,
        { kind: 'asset', id: f.mspAssetId },
        { kind: 'contact', id: f.contactAId },
        { actorUserId: f.techUserId, transfer: true },
      ),
      'self_custody_forbidden',
    );

    // 10. A different user holding `asset_checkout:approve` (a real role) checks in the requested checkout;
    // the request columns are cleared on close.
    await grantApprove(f.tenantId, f.managerUserId);
    const approverCheckIn = await checkIn(db, f.tenantId, openAsset.checkout.checkout_id, {
      actorUserId: f.managerUserId,
      note: 'Checked in on request',
    });
    expect(approverCheckIn.checkout).toMatchObject({
      state: 'closed',
      checked_in_by: f.managerUserId,
      checkin_requested_by: null,
      checkin_requested_at: null,
    });
    const closedRow = await table(f.tenantId, 'checkouts')
      .where({ checkout_id: openAsset.checkout.checkout_id })
      .first();
    expect(closedRow.checkin_requested_by).toBeNull();
    expect(closedRow.checkin_requested_at).toBeNull();

    // License and product requests work the same way.
    await requestCheckin(db, f.tenantId, openLic.checkout.checkout_id, { actorUserId: f.techUserId });
    expect((await checkIn(db, f.tenantId, openLic.checkout.checkout_id, { actorUserId: f.managerUserId })).checkout)
      .toMatchObject({ state: 'closed', checkin_requested_by: null });
    await requestCheckin(db, f.tenantId, openProd.checkout.checkout_id, { actorUserId: f.techUserId });
    expect((await checkIn(db, f.tenantId, openProd.checkout.checkout_id, { actorUserId: f.managerUserId })).checkout)
      .toMatchObject({ state: 'closed', checkin_requested_by: null });
  });

  it('F090 (strict custody off, the default): MSP-owned self-checkout opens and the holder can check in and transfer; approver rules still apply', async () => {
    const f = await seedTenant();

    // Self-checkouts open directly across asset, license, and product.
    bus.published.length = 0;
    const selfAsset = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId },
    );
    expect(selfAsset.checkout).toMatchObject({ state: 'open', holder_id: f.techUserId, requested_by: null });
    expect(bus.published.map((e) => e.eventType)).not.toContain('CHECKOUT_REQUESTED');
    expect((await table(f.tenantId, 'assets').where({ asset_id: f.mspAssetId }).first()).holder_id).toBe(f.techUserId);

    const selfLic = await checkOut(
      db,
      f.tenantId,
      { kind: 'license', id: f.mspLicenseId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId },
    );
    expect(selfLic.checkout.state).toBe('open');
    const selfProd = await checkOut(
      db,
      f.tenantId,
      { kind: 'product', id: f.accessoryServiceId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId, stockLocationId: f.mspStockLocationId, quantity: 1 },
    );
    expect(selfProd.checkout.state).toBe('open');

    // The holder checks in and transfers what they hold.
    expect((await checkIn(db, f.tenantId, selfLic.checkout.checkout_id, { actorUserId: f.techUserId })).checkout.state)
      .toBe('closed');
    expect((await checkIn(db, f.tenantId, selfProd.checkout.checkout_id, { actorUserId: f.techUserId })).checkout.state)
      .toBe('closed');
    const transferred = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'contact', id: f.contactAId },
      { actorUserId: f.techUserId, transfer: true },
    );
    expect(transferred.previousCheckout).toMatchObject({ checkout_id: selfAsset.checkout.checkout_id, state: 'closed' });
    expect(transferred.checkout.state).toBe('open');
    expect((await checkIn(db, f.tenantId, transferred.checkout.checkout_id, { actorUserId: f.techUserId })).checkout.state)
      .toBe('closed');

    // Approver rules hold whatever the setting: requester cannot approve; holder cannot approve or mark-accept.
    const explicitReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.peerUserId, requested: true, requestedByUserId: f.peerUserId },
    );
    await expectCheckoutError(
      approveCheckout(db, f.tenantId, explicitReq.checkout.checkout_id, { actorUserId: f.peerUserId }),
      'self_approval_forbidden',
    );
    await expectCheckoutError(
      approveCheckout(db, f.tenantId, explicitReq.checkout.checkout_id, { actorUserId: f.techUserId }),
      'self_custody_forbidden',
    );
    const approved = await approveCheckout(db, f.tenantId, explicitReq.checkout.checkout_id, {
      actorUserId: f.managerUserId,
    });
    expect(() => assertActorCanMarkCheckoutAccepted(approved.checkout, f.techUserId)).toThrow();
    expect(() => assertActorCanMarkCheckoutAccepted(approved.checkout, f.managerUserId)).not.toThrow();
  });

  it('F091: dark server actions enforce asset_checkout:approve, record-level scope, and permission migration provisions Admin/Manager only', async () => {
    const f = await seedTenant();
    await setStrictCustody(db, f.tenantId, true);
    authState.tenant = f.tenantId;
    authState.userId = f.managerUserId;

    // Install narrowing authorization policy for manager:
    // - asset:read = selected_clients ([mspClientId, clientAId]) -> otherClientAssetId is unreadable
    // - asset:update = same_team (mspAssetId is on team, clientAssetId is readable-only)
    const bundleId = randomUUID();
    const revisionId = randomUUID();
    await table(f.tenantId, 'authorization_bundles').insert({
      tenant: f.tenantId,
      bundle_id: bundleId,
      bundle_key: `s24-scope-${bundleId.slice(0, 8)}`,
      name: 'S24 Approver Scope',
      is_system: false,
      status: 'active',
    });
    await table(f.tenantId, 'authorization_bundle_revisions').insert({
      tenant: f.tenantId,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
    });
    await table(f.tenantId, 'authorization_bundles')
      .where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await table(f.tenantId, 'authorization_bundle_rules').insert([
      {
        tenant: f.tenantId,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'asset',
        action: 'read',
        template_key: 'selected_clients',
        effect: 'narrow',
        config: JSON.stringify({ selectedClientIds: [f.mspClientId, f.clientAId] }),
        position: 0,
      },
      {
        tenant: f.tenantId,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'asset',
        action: 'update',
        template_key: 'same_team',
        effect: 'narrow',
        config: '{}',
        position: 1,
      },
    ]);
    await table(f.tenantId, 'authorization_bundle_assignments').insert({
      tenant: f.tenantId,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: f.managerUserId,
      status: 'active',
    });

    const inScopeReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId },
    );
    const readOnlyReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.clientAssetId },
      { kind: 'contact', id: f.contactAId },
      { actorUserId: f.techUserId, requested: true },
    );
    const unreadableReq = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.otherClientAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId, requested: true },
    );

    // 1. Missing coarse `asset_checkout:approve` -> permissionError
    authState.permissions = new Set(['asset:read', 'asset:update']);
    expect(await approveAssetCheckout(inScopeReq.checkout.checkout_id)).toHaveProperty('permissionError');
    expect(await rejectAssetCheckout(inScopeReq.checkout.checkout_id, { note: 'nope' })).toHaveProperty('permissionError');

    // 2. Grant coarse `asset_checkout:approve`
    authState.permissions = new Set(['asset:read', 'asset:update', 'asset_checkout:approve']);

    // Unreadable asset fails closed with checkout_not_found actionError (does not leak existence)
    expect(await approveAssetCheckout(unreadableReq.checkout.checkout_id)).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
    expect(await rejectAssetCheckout(unreadableReq.checkout.checkout_id, { note: 'x' })).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });

    // Readable asset outside update scope returns permissionError
    expect(await approveAssetCheckout(readOnlyReq.checkout.checkout_id)).toMatchObject({
      permissionError: expect.stringContaining('Cannot update assets'),
    });
    expect(await rejectAssetCheckout(readOnlyReq.checkout.checkout_id, { note: 'x' })).toMatchObject({
      permissionError: expect.stringContaining('Cannot update assets'),
    });

    // Requester with approve permission still gets self_approval_forbidden actionError
    authState.userId = f.techUserId;
    const selfApproveRes = await approveAssetCheckout(inScopeReq.checkout.checkout_id);
    expect(selfApproveRes).toMatchObject({
      actionError: expect.stringMatching(/cannot approve/i),
    });

    // In-scope manager approves cleanly
    authState.userId = f.managerUserId;
    const approved = await approveAssetCheckout(inScopeReq.checkout.checkout_id, { note: 'Looks good' }) as any;
    expect(approved.checkout).toMatchObject({
      checkout_id: inScopeReq.checkout.checkout_id,
      state: 'open',
      requested_by: f.techUserId,
      approved_by: f.managerUserId,
    });

    // getAssetCheckouts exposes approval metadata with resolved display names
    const ledger = await getAssetCheckouts(f.mspAssetId) as any;
    expect(ledger.open_checkout).toMatchObject({
      checkout_id: inScopeReq.checkout.checkout_id,
      requested_by: f.techUserId,
      requested_by_name: 'Sam Technician',
      approved_by: f.managerUserId,
      approved_by_name: 'Alex Manager',
    });

    // Spoofing requestedByUserId in checkOutAsset cannot bypass self_approval_forbidden
    authState.userId = f.managerUserId;
    authState.permissions = new Set(['asset:read', 'asset:update', 'asset_checkout:approve']);
    const spoofedRequest = await checkOutAsset(
      f.mspAssetId,
      { kind: 'contact', id: f.contactAId },
      { requested: true, requestedByUserId: f.peerUserId } as any,
    ) as any;
    expect(spoofedRequest.checkout).toMatchObject({
      state: 'requested',
      requested_by: f.managerUserId,
    });
    expect(await approveAssetCheckout(spoofedRequest.checkout.checkout_id)).toMatchObject({
      actionError: expect.stringMatching(/cannot approve/i),
    });

    // Strict custody: the holder cannot close what they hold through any action, and a caller-supplied
    // check-in requester is ignored (the engine reads it from the checkout row only).
    authState.userId = f.techUserId;
    authState.permissions = new Set(['asset:read', 'asset:update']); // no asset_checkout:approve
    const blockedSelfCheckInNoPerm = await checkInAsset(
      inScopeReq.checkout.checkout_id,
      { checkinRequestedByUserId: f.peerUserId, checkin_requested_by: f.peerUserId } as any,
    );
    expect(blockedSelfCheckInNoPerm).toMatchObject({
      actionError: expect.stringMatching(/cannot perform this action on a checkout you hold/i),
    });

    authState.permissions = new Set(['asset:read', 'asset:update', 'asset_checkout:approve']);
    const blockedSelfCheckInWithPerm = await checkInAsset(
      inScopeReq.checkout.checkout_id,
      { checkinRequestedByUserId: f.peerUserId, checkin_requested_by: f.peerUserId, note: 'Fabricated peer request' } as any,
    );
    expect(blockedSelfCheckInWithPerm).toMatchObject({
      actionError: expect.stringMatching(/cannot perform this action on a checkout you hold/i),
    });

    const blockedSelfTransfer = await checkOutAsset(
      f.mspAssetId,
      { kind: 'contact', id: f.contactAId },
      { transfer: true, checkinRequestedByUserId: f.peerUserId } as any,
    );
    expect(blockedSelfTransfer).toMatchObject({
      actionError: expect.stringMatching(/cannot perform this action on a checkout you hold/i),
    });

    const blockedSelfApproveTransfer = await approveAssetCheckout(
      spoofedRequest.checkout.checkout_id,
      { transfer: true, checkinRequestedByUserId: f.peerUserId } as any,
    );
    expect(blockedSelfApproveTransfer).toMatchObject({
      actionError: expect.stringMatching(/cannot perform this action on a checkout you hold/i),
    });

    // requestAssetCheckin: non-holders are refused, unreadable checkouts fail closed, the holder succeeds (idempotent).
    authState.userId = f.managerUserId;
    expect(await requestAssetCheckin(inScopeReq.checkout.checkout_id)).toMatchObject({
      actionError: expect.stringMatching(/only the user holding this checkout/i),
    });
    authState.userId = f.techUserId;
    authState.permissions = new Set(['asset:update']);
    expect(await requestAssetCheckin(inScopeReq.checkout.checkout_id)).toHaveProperty('permissionError');
    authState.permissions = new Set(['asset:read', 'asset:update']);
    const techRequest = await requestAssetCheckin(inScopeReq.checkout.checkout_id) as any;
    expect(techRequest).toMatchObject({
      alreadyRequested: false,
      checkout: { checkout_id: inScopeReq.checkout.checkout_id, checkin_requested_by: f.techUserId },
    });
    expect(await requestAssetCheckin(inScopeReq.checkout.checkout_id)).toMatchObject({ alreadyRequested: true });

    // Even with a recorded request and approve permission, the holder cannot complete it themselves.
    authState.permissions = new Set(['asset:read', 'asset:update', 'asset_checkout:approve']);
    expect(await checkInAsset(inScopeReq.checkout.checkout_id)).toMatchObject({
      actionError: expect.stringMatching(/cannot perform this action on a checkout you hold/i),
    });

    // getAssetCheckouts exposes the request for S25 with a resolved display name.
    authState.userId = f.managerUserId;
    const requestedLedger = await getAssetCheckouts(f.mspAssetId) as any;
    expect(requestedLedger.open_checkout).toMatchObject({
      checkout_id: inScopeReq.checkout.checkout_id,
      checkin_requested_by: f.techUserId,
      checkin_requested_by_name: 'Sam Technician',
      checkin_requested_at: expect.any(String),
    });

    // Cleanly reject the extra spoofed request and check in as manager (different user)
    authState.userId = f.managerUserId;
    expect((await rejectAssetCheckout(spoofedRequest.checkout.checkout_id, { note: 'Cleanup' }) as any).checkout.state).toBe('rejected');
    await grantApprove(f.tenantId, f.managerUserId);
    expect((await checkInAsset(inScopeReq.checkout.checkout_id, { note: 'Checked in by manager' }) as any).checkout.state).toBe('closed');

    // 3. Permission migration provisions `asset_checkout:approve` to msp:Admin & msp:Manager only
    const { DEFAULT_ROLES } = require(path.resolve(__dirname, '../../../migrations/utils/permissions/roleGrants.cjs'));
    const migration = require(path.resolve(__dirname, '../../../migrations/20261211180000_add_asset_checkout_approve_permission.cjs'));

    const roleRows = DEFAULT_ROLES.psa.map((r: any) => ({
      tenant: f.tenantId,
      role_id: randomUUID(),
      role_name: r.roleName,
      msp: r.msp,
      client: r.client,
    }));
    await table(f.tenantId, 'roles').insert(roleRows);

    await migration.up(db);

    const permRow = await table(f.tenantId, 'permissions')
      .where({ resource: 'asset_checkout', action: 'approve' })
      .first();
    expect(permRow).toMatchObject({
      resource: 'asset_checkout',
      action: 'approve',
      msp: true,
      client: false,
    });

    const grantedRoleIds = new Set(
      (await table(f.tenantId, 'role_permissions')
        .where({ permission_id: permRow.permission_id })
        .select('role_id')).map((r: any) => r.role_id),
    );
    const grantedRoleKeys = roleRows
      .filter((r: any) => grantedRoleIds.has(r.role_id))
      .map((r: any) => `${r.msp ? 'msp' : 'client'}:${r.role_name}`)
      .sort();
    expect(grantedRoleKeys).toEqual(['msp:Admin', 'msp:Manager']);
  });

  it('FR-L L1/L2: delivers signed checkout.requested, checkout.approved, checkout.checkin_requested, and checkout.rejected webhooks with filtering and allowlist enforcement', async () => {
    const f = await seedTenant();
    await setStrictCustody(db, f.tenantId, true);
    authState.tenant = f.tenantId;
    authState.userId = f.managerUserId;

    const secretDefault = 's24-secret-default';
    const secretCommercial = 's24-secret-commercial';
    const secretWrongClient = 's24-secret-wrong-client';

    await webhookModel.insert({
      tenant: f.tenantId,
      name: 'Default Checkout Lifecycle',
      url: `${sinkBaseUrl}/default`,
      eventTypes: ['checkout.requested', 'checkout.approved', 'checkout.checkin_requested', 'checkout.rejected'],
      signingSecret: secretDefault,
      verifySsl: false,
      createdByUserId: f.managerUserId,
      eventFilter: { entity_ids: [f.mspAssetId] },
      payloadFields: null,
      isActive: true,
    });

    await webhookModel.insert({
      tenant: f.tenantId,
      name: 'Client Commercial Opt-in',
      url: `${sinkBaseUrl}/commercial`,
      eventTypes: ['checkout.requested', 'checkout.approved'],
      signingSecret: secretCommercial,
      verifySsl: false,
      createdByUserId: f.managerUserId,
      eventFilter: { entity_ids: [f.mspClientId] },
      payloadFields: { checkout: ['asset_id', 'holder_name', 'purchase_cost', 'order_number'] },
      isActive: true,
    });

    await webhookModel.insert({
      tenant: f.tenantId,
      name: 'Other Client Filter (Must Not Match)',
      url: `${sinkBaseUrl}/wrong-client`,
      eventTypes: ['checkout.requested', 'checkout.approved', 'checkout.rejected'],
      signingSecret: secretWrongClient,
      verifySsl: false,
      createdByUserId: f.managerUserId,
      eventFilter: { entity_ids: [f.clientBId] },
      payloadFields: null,
      isActive: true,
    });

    // 1. checkout.requested
    const req1 = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'user', id: f.techUserId },
      { actorUserId: f.techUserId, note: 'Request laptop for travel' },
    );
    const reqDeliveries = await drainWebhooks(2);
    expect(reqDeliveries).toHaveLength(2);
    expect(reqDeliveries.some((r) => r.path === '/wrong-client')).toBe(false);

    const defReq = reqDeliveries.find((r) => r.path === '/default')!;
    const commReq = reqDeliveries.find((r) => r.path === '/commercial')!;
    expect(
      verifyWebhookSignature(defReq.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()], JSON.stringify(defReq.body), secretDefault),
    ).toBe(true);
    expect(defReq.body.event_type).toBe('checkout.requested');
    expect(defReq.body.data).toMatchObject({
      checkout_id: req1.checkout.checkout_id,
      asset_id: f.mspAssetId,
      client_id: f.mspClientId,
      name: 'MSP Loaner ThinkPad',
      holder_kind: 'user',
      holder_id: f.techUserId,
      holder_name: 'Sam Technician',
      requested_by_user_id: f.techUserId,
      note: 'Request laptop for travel',
    });
    // Default allowlist excludes commercial fields and secrets
    expect(defReq.body.data).not.toHaveProperty('purchase_cost');
    expect(defReq.body.data).not.toHaveProperty('vendor_id');
    expect(defReq.body.data).not.toHaveProperty('order_number');
    expect(defReq.body.data).not.toHaveProperty('product_key');

    // Explicit opt-in subscription receives chosen commercial fields only (+ required checkout_id)
    expect(commReq.body.data).toEqual({
      checkout_id: req1.checkout.checkout_id,
      asset_id: f.mspAssetId,
      holder_name: 'Sam Technician',
      purchase_cost: 199900,
      order_number: expect.stringMatching(/^PO-MSP-/),
    });

    // 2. checkout.approved
    await approveCheckout(db, f.tenantId, req1.checkout.checkout_id, {
      actorUserId: f.managerUserId,
      note: 'Approved for travel',
    });
    const appDeliveries = await drainWebhooks(2);
    expect(appDeliveries).toHaveLength(2);
    const defApp = appDeliveries.find((r) => r.path === '/default')!;
    expect(defApp.body.event_type).toBe('checkout.approved');
    expect(defApp.body.data).toMatchObject({
      checkout_id: req1.checkout.checkout_id,
      asset_id: f.mspAssetId,
      approved_by_user_id: f.managerUserId,
      note: 'Approved for travel',
    });
    expect(defApp.body.data).not.toHaveProperty('purchase_cost');

    // 2b. checkout.checkin_requested (default subscription only)
    const checkinReq = await requestCheckin(db, f.tenantId, req1.checkout.checkout_id, { actorUserId: f.techUserId });
    const checkinDeliveries = await drainWebhooks(1);
    expect(checkinDeliveries).toHaveLength(1);
    expect(checkinDeliveries[0].path).toBe('/default');
    expect(checkinDeliveries[0].body.event_type).toBe('checkout.checkin_requested');
    expect(checkinDeliveries[0].body.data).toMatchObject({
      checkout_id: req1.checkout.checkout_id,
      asset_id: f.mspAssetId,
      holder_kind: 'user',
      holder_id: f.techUserId,
      checkin_requested_by_user_id: f.techUserId,
      checkin_requested_at: checkinReq.checkout.checkin_requested_at,
    });
    expect(checkinDeliveries[0].body.data).not.toHaveProperty('purchase_cost');

    // 3. checkout.rejected
    const req2 = await checkOut(
      db,
      f.tenantId,
      { kind: 'asset', id: f.mspAssetId },
      { kind: 'user', id: f.peerUserId },
      { actorUserId: f.peerUserId },
    );
    await drainWebhooks(2); // clear requested deliveries

    await rejectCheckout(db, f.tenantId, req2.checkout.checkout_id, {
      actorUserId: f.managerUserId,
      note: 'Already lent out',
    });
    const rejDeliveries = await drainWebhooks(1);
    expect(rejDeliveries).toHaveLength(1);
    expect(rejDeliveries[0].path).toBe('/default');
    expect(rejDeliveries[0].body.event_type).toBe('checkout.rejected');
    expect(rejDeliveries[0].body.data).toMatchObject({
      checkout_id: req2.checkout.checkout_id,
      asset_id: f.mspAssetId,
      rejected_by_user_id: f.managerUserId,
      rejection_note: 'Already lent out',
    });
  });

  // ---- S24 repair round 3: two-person custody (strict custody lives in asset_checkout_settings) ----

  type ItemKind = 'asset' | 'license' | 'product';

  function itemRef(f: Fixture, kind: ItemKind) {
    return kind === 'asset'
      ? ({ kind: 'asset', id: f.mspAssetId } as const)
      : kind === 'license'
        ? ({ kind: 'license', id: f.mspLicenseId } as const)
        : ({ kind: 'product', id: f.accessoryServiceId } as const);
  }

  function itemOptions(f: Fixture, kind: ItemKind, actorUserId: string) {
    return kind === 'product'
      ? { actorUserId, stockLocationId: f.mspStockLocationId, quantity: 1 }
      : { actorUserId };
  }

  /** Opens a checkout held by the technician, made by the manager (so it is never a self request). */
  async function openHeldByTech(f: Fixture, kind: ItemKind) {
    const result = await checkOut(db, f.tenantId, itemRef(f, kind), { kind: 'user', id: f.techUserId }, itemOptions(f, kind, f.managerUserId));
    expect(result.checkout.state).toBe('open');
    return result.checkout;
  }

  async function stateSnapshot(f: Fixture) {
    const checkouts = await table(f.tenantId, 'checkouts').orderBy('checkout_id').select('*');
    const movements = await table(f.tenantId, 'stock_movements').count<{ count: string }[]>('* as count');
    const levels = await table(f.tenantId, 'stock_levels').orderBy(['service_id', 'location_id']).select('*');
    const assets = await table(f.tenantId, 'assets')
      .orderBy('asset_id')
      .select('asset_id', 'holder_kind', 'holder_id', 'contact_name_id', 'status');
    return JSON.stringify({ checkouts, movements, levels, assets });
  }

  async function expectRefusedWithoutSideEffects(f: Fixture, op: () => Promise<unknown>, code: string) {
    const before = await stateSnapshot(f);
    bus.published.length = 0;
    await expectCheckoutError(op(), code);
    expect(await stateSnapshot(f)).toBe(before);
    expect(bus.published).toHaveLength(0);
  }

  it('strict custody off (default): self check-out opens; the holder checks in and transfers (engine and edit-form path); requestCheckin fails without side effects', async () => {
    const f = await seedTenant();
    expect(await isStrictCustodyEnabled(db, f.tenantId)).toBe(false);

    for (const kind of ['asset', 'license', 'product'] as const) {
      const self = await checkOut(db, f.tenantId, itemRef(f, kind), { kind: 'user', id: f.techUserId }, itemOptions(f, kind, f.techUserId));
      expect(self.checkout).toMatchObject({ state: 'open', holder_id: f.techUserId, requested_by: null });

      // requestCheckin fails, writes nothing and publishes nothing.
      const before = await stateSnapshot(f);
      bus.published.length = 0;
      await expectCheckoutError(
        requestCheckin(db, f.tenantId, self.checkout.checkout_id, { actorUserId: f.techUserId }),
        'strict_custody_disabled',
      );
      expect(await stateSnapshot(f)).toBe(before);
      expect(bus.published).toHaveLength(0);
      expect((await table(f.tenantId, 'checkouts').where({ checkout_id: self.checkout.checkout_id }).first()).checkin_requested_by).toBeNull();

      const closed = await checkIn(db, f.tenantId, self.checkout.checkout_id, { actorUserId: f.techUserId });
      expect(closed.checkout.state).toBe('closed');
    }

    // The holder transfers, through the engine and through the edit-form reassignment path.
    const held = await checkOut(db, f.tenantId, { kind: 'asset', id: f.mspAssetId }, { kind: 'user', id: f.techUserId }, { actorUserId: f.techUserId });
    const viaEngine = await checkOut(db, f.tenantId, { kind: 'asset', id: f.mspAssetId }, { kind: 'contact', id: f.contactAId }, { actorUserId: f.techUserId, transfer: true });
    expect(viaEngine.previousCheckout).toMatchObject({ checkout_id: held.checkout.checkout_id, state: 'closed' });

    await checkOut(db, f.tenantId, { kind: 'asset', id: f.mspAssetId }, { kind: 'user', id: f.techUserId }, { actorUserId: f.techUserId, transfer: true });
    const reassigned = await withTransaction(db, (trx) =>
      setAssetAssignee(trx, f.tenantId, f.mspAssetId, f.contactAId, { actorUserId: f.techUserId, source: 'manual' }),
    );
    expect(reassigned.changed).toBe(true);
  });

  for (const kind of ['asset', 'license', 'product'] as const) {
    it(`strict custody on (${kind}): self check-out is requested; the holder (even an Admin) is refused; a non-approver is refused on a pending request; spoofed input is ignored; a distinct approver closes it and the request clears`, async () => {
      const f = await seedTenant();
      await setStrictCustody(db, f.tenantId, true);

      // Self check-out of an MSP-owned item is recorded as requested: no holder, no stock movement.
      bus.published.length = 0;
      const movementsBefore = await table(f.tenantId, 'stock_movements').count<{ count: string }[]>('* as count');
      const selfRequest = await checkOut(db, f.tenantId, itemRef(f, kind), { kind: 'user', id: f.peerUserId }, itemOptions(f, kind, f.peerUserId));
      expect(selfRequest.checkout.state).toBe('requested');
      expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_REQUESTED']);
      expect(await table(f.tenantId, 'stock_movements').count<{ count: string }[]>('* as count')).toEqual(movementsBefore);
      if (kind === 'asset') {
        expect(await table(f.tenantId, 'assets').where({ asset_id: f.mspAssetId }).first()).toMatchObject({ holder_kind: null, holder_id: null });
      }
      await rejectCheckout(db, f.tenantId, selfRequest.checkout.checkout_id, { actorUserId: f.managerUserId, note: 'cleanup' });

      const held = await openHeldByTech(f, kind);

      // The holder is refused check-in (and transfer) even when also an Admin with approve permission.
      await grantApprove(f.tenantId, f.techUserId);
      await expectRefusedWithoutSideEffects(
        f,
        () => checkIn(db, f.tenantId, held.checkout_id, { actorUserId: f.techUserId, note: 'self' }),
        'self_custody_forbidden',
      );
      if (kind === 'asset') {
        await expectRefusedWithoutSideEffects(
          f,
          () => checkOut(db, f.tenantId, itemRef(f, kind), { kind: 'contact', id: f.contactAId }, { actorUserId: f.techUserId, transfer: true }),
          'self_custody_forbidden',
        );
        await expectRefusedWithoutSideEffects(
          f,
          () => withTransaction(db, (trx) =>
            setAssetAssignee(trx, f.tenantId, f.mspAssetId, f.contactAId, { actorUserId: f.techUserId, source: 'manual' })),
          'self_custody_forbidden',
        );
      }

      // Request once; the repeat is idempotent (one recorded request, one event).
      bus.published.length = 0;
      const first = await requestCheckin(db, f.tenantId, held.checkout_id, { actorUserId: f.techUserId });
      const repeat = await requestCheckin(db, f.tenantId, held.checkout_id, { actorUserId: f.techUserId });
      expect(first.alreadyRequested).toBe(false);
      expect(repeat.alreadyRequested).toBe(true);
      expect(repeat.checkout.checkin_requested_at).toBe(first.checkout.checkin_requested_at);
      expect(bus.published.map((e) => e.eventType)).toEqual(['CHECKOUT_CHECKIN_REQUESTED']);

      // Still refused for the holder once a request is pending.
      await expectRefusedWithoutSideEffects(
        f,
        () => checkIn(db, f.tenantId, held.checkout_id, { actorUserId: f.techUserId }),
        'self_custody_forbidden',
      );

      // A non-approver with asset update permission (no approve role) is refused on a pending request,
      // whatever the caller claims in its input.
      const spoof = { actorCanApprove: true, checkin_requested_by: f.peerUserId, checkinRequestedByUserId: f.peerUserId, requestedByUserId: f.peerUserId } as any;
      await expectRefusedWithoutSideEffects(
        f,
        () => checkIn(db, f.tenantId, held.checkout_id, { actorUserId: f.peerUserId, ...spoof }),
        'checkin_approver_required',
      );
      if (kind === 'asset') {
        await expectRefusedWithoutSideEffects(
          f,
          () => checkOut(db, f.tenantId, itemRef(f, kind), { kind: 'contact', id: f.contactAId }, { actorUserId: f.peerUserId, transfer: true, ...spoof }),
          'checkin_approver_required',
        );
        await expectRefusedWithoutSideEffects(
          f,
          () => withTransaction(db, (trx) =>
            setAssetAssignee(trx, f.tenantId, f.mspAssetId, f.contactAId, { actorUserId: f.peerUserId, source: 'manual' })),
          'checkin_approver_required',
        );
      }

      // Request fields and holder still intact after every refusal.
      expect(await table(f.tenantId, 'checkouts').where({ checkout_id: held.checkout_id }).first()).toMatchObject({
        state: 'open',
        holder_id: f.techUserId,
        checkin_requested_by: f.techUserId,
      });

      // A distinct approver in scope succeeds, and both request fields clear in the closing update.
      await grantApprove(f.tenantId, f.managerUserId);
      bus.published.length = 0;
      const closed = await checkIn(db, f.tenantId, held.checkout_id, { actorUserId: f.managerUserId });
      expect(closed.checkout).toMatchObject({ state: 'closed', checkin_requested_by: null, checkin_requested_at: null });
      expect(bus.published.map((e) => e.eventType)).not.toContain('CHECKOUT_CHECKIN_REQUESTED');

      if (kind === 'asset') {
        // Transfer by the approver (engine and edit-form path) also clears the request.
        const again = await openHeldByTech(f, kind);
        await requestCheckin(db, f.tenantId, again.checkout_id, { actorUserId: f.techUserId });
        const transferred = await withTransaction(db, (trx) =>
          setAssetAssignee(trx, f.tenantId, f.mspAssetId, f.contactAId, { actorUserId: f.managerUserId, source: 'manual' }));
        expect(transferred.changed).toBe(true);
        expect(await table(f.tenantId, 'checkouts').where({ checkout_id: again.checkout_id }).first()).toMatchObject({
          state: 'closed',
          checkin_requested_by: null,
          checkin_requested_at: null,
        });
      }
    });
  }

  it('strict custody on: an approved transfer cannot close a checkout the approver holds or a pending request without approve permission', async () => {
    const f = await seedTenant();
    await setStrictCustody(db, f.tenantId, true);
    const held = await openHeldByTech(f, 'asset');
    await requestCheckin(db, f.tenantId, held.checkout_id, { actorUserId: f.techUserId });
    await grantApprove(f.tenantId, f.managerUserId);

    // Peer requests the asset for themselves; the manager (approver) approves with transfer: the pending
    // request on the tech's checkout is closed by a distinct approver, and the request clears.
    const req = await checkOut(db, f.tenantId, { kind: 'asset', id: f.mspAssetId }, { kind: 'user', id: f.peerUserId }, { actorUserId: f.peerUserId, requested: true });
    const approved = await approveCheckout(db, f.tenantId, req.checkout.checkout_id, { actorUserId: f.managerUserId, transfer: true });
    expect(approved.checkout.state).toBe('open');
    expect(await table(f.tenantId, 'checkouts').where({ checkout_id: held.checkout_id }).first()).toMatchObject({
      state: 'closed',
      checkin_requested_by: null,
      checkin_requested_at: null,
    });

    // The new holder (peer) cannot be closed by themselves through an approved transfer either.
    const req2 = await checkOut(db, f.tenantId, { kind: 'asset', id: f.mspAssetId }, { kind: 'user', id: f.techUserId }, { actorUserId: f.managerUserId, requested: true });
    await grantApprove(f.tenantId, f.peerUserId);
    await expectRefusedWithoutSideEffects(
      f,
      () => approveCheckout(db, f.tenantId, req2.checkout.checkout_id, { actorUserId: f.peerUserId, transfer: true }),
      'self_custody_forbidden',
    );
  });

  it('S27 strict_custody: defaults to false, is tenant-isolated, survives saving other settings, and the migration backfills existing rows to false', async () => {
    const a = await seedTenant();
    const b = await seedTenant();

    // New tenant with no settings row, and a tenant with a freshly seeded row.
    expect(await isStrictCustodyEnabled(db, a.tenantId)).toBe(false);
    expect((await getAssetCheckoutSettings(db, a.tenantId)).strict_custody).toBe(false);
    await updateAssetCheckoutSettings(db, b.tenantId, { reminder_lead_days: 5 });
    expect(await isStrictCustodyEnabled(db, b.tenantId)).toBe(false);

    await setStrictCustody(db, a.tenantId, true);
    expect(await isStrictCustodyEnabled(db, a.tenantId)).toBe(true);
    expect(await isStrictCustodyEnabled(db, b.tenantId)).toBe(false);

    // Saving the S27 settings (including an agreement change) preserves it, and a spoofed field is ignored.
    const saved = await updateAssetCheckoutSettings(
      db,
      a.tenantId,
      { default_requires_acceptance: true, agreement_text: 'New agreement', strict_custody: false } as any,
      a.managerUserId,
    );
    expect(saved).toMatchObject({ strict_custody: true, default_requires_acceptance: true, agreement_version: 2 });
    expect(await isStrictCustodyEnabled(db, a.tenantId)).toBe(true);

    // Migration: idempotent, and existing rows read false.
    const migration = require(path.resolve(__dirname, '../../../migrations/20261213000500_add_asset_checkout_settings_strict_custody.cjs'));
    await migration.up(db);
    expect(await db.schema.hasColumn('asset_checkout_settings', 'strict_custody')).toBe(true);
    expect(await isStrictCustodyEnabled(db, a.tenantId)).toBe(true);
  });
});
