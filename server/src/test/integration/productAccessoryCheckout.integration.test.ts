/**
 * Plan 2026-11-09-asset-checkout-parity — S16 & S17 Product Checkout Engine
 * (Accessories, Consumables, Components & Concurrency Guard:
 * F052, F053, F055, F056, F057, F058, T025, T026).
 *
 * Real-DB integration coverage against live Postgres:
 * - F055: Accessory checkout of quantity N from client_site (client-owned) and MSP stock
 *   locations to contact, user, location, and client holders; verifies checkouts ledger,
 *   issue_out stock_movements, and stock_levels.quantity_on_hand.
 * - Ownership rules: client-owned pool rejects other-client holders; MSP pool allows any
 *   client's holder and records the tenant's default company as checkouts.client_id.
 * - Full check-in and multi-step partial check-in split (out 5 -> in 2 -> in 3), verifying
 *   open/closed ledger rows, issue_in movements, stock_levels, and exact agreement with
 *   reconcileStockLevels / computeOnHandFromTruth.
 * - F056: Consumable issue of quantity N from client and MSP stock pools; decrements on-hand
 *   with issue_out, records an immediately closed checkout (checked_out_at === checked_in_at,
 *   state = 'closed', expected_checkin_at = null), rejects checkIn, enforces concurrency and
 *   rollback atomicity, and agrees with computeOnHandFromTruth / reconcileStockLevels.
 * - F057: Component install of quantity N into a client or MSP asset holder; decrements on-hand
 *   with issue_out, opens a checkout to the asset without mutating holder asset columns or
 *   asset_history, supports partial and full removal via checkIn to origin or a compatible
 *   stock location (rejecting incompatible ownership), enforces concurrency and rollback
 *   atomicity, and agrees with computeOnHandFromTruth / reconcileStockLevels.
 * - Reserved/held stock guard against real Postgres stock_levels rows.
 * - T026 concurrency guard: concurrent product checkouts against committed stock cannot drive
 *   stock_levels.quantity_on_hand negative; rejected calls throw insufficient_stock; ledger,
 *   movements, stock_levels, and computeOnHandFromTruth stay in exact agreement.
 * - Concurrent check-in guard: competing partial/full check-ins on one open checkout cannot
 *   over-return units.
 * - Transactional rollback leaves zero partial checkouts, stock_movements, or stock_levels.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import { computeOnHandFromTruth, reconcileStockLevels } from '@alga-psa/inventory/lib/reconcile';
import { recordStockMovement } from '@alga-psa/shared/lib/inventory/stockMovements';
import {
  checkIn,
  checkOut,
  isAssetCheckoutError,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;
const cleanupTenants = new Set<string>();
let db: Knex;

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__product_accessory_checkout_fixture__').unscoped(
    name,
    'product accessory checkout integration fixture',
  );
}

type Fixture = {
  tenantId: string;
  actorUserId: string;
  holderUserId: string;
  mspClientId: string;
  clientAId: string;
  clientBId: string;
  contactAId: string;
  contactBId: string;
  locationAId: string;
  locationBId: string;
  assetClientAId: string;
  assetClientBId: string;
  assetMspId: string;
  serviceId: string;
  consumableServiceId: string;
  componentServiceId: string;
  clientStockLocationId: string;
  clientSiblingStockLocationId: string;
  clientBStockLocationId: string;
  mspStockLocationId: string;
  mspSiblingStockLocationId: string;
};

async function seedFixture(initialStock: {
  clientPool?: number;
  mspPool?: number;
} = { clientPool: 10, mspPool: 10 }): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    client_name: `Accessory Test ${tenantId.slice(0, 8)}`,
    email: `accessory-${tenantId.slice(0, 8)}@example.com`,
  });

  const actorUserId = randomUUID();
  const holderUserId = randomUUID();
  for (const [id, first, last, suffix] of [
    [actorUserId, 'Alex', 'Admin', 'actor'],
    [holderUserId, 'Morgan', 'Tech', 'holder'],
  ] as const) {
    await table(tenantId, 'users').insert({
      tenant: tenantId,
      user_id: id,
      username: `acc-${suffix}-${tenantId.slice(0, 8)}`,
      hashed_password: 'not-used',
      first_name: first,
      last_name: last,
      email: `acc-${suffix}-${tenantId.slice(0, 8)}@example.com`,
      user_type: 'internal',
      is_inactive: false,
    });
  }

  const mspClientId = randomUUID();
  const clientAId = randomUUID();
  const clientBId = randomUUID();
  for (const [id, name] of [
    [mspClientId, 'MSP Internal Co'],
    [clientAId, 'Acme Corp'],
    [clientBId, 'Beta LLC'],
  ] as const) {
    await table(tenantId, 'clients').insert({
      tenant: tenantId,
      client_id: id,
      client_name: name,
    });
  }

  await table(tenantId, 'tenant_companies').insert({
    tenant: tenantId,
    client_id: mspClientId,
    is_default: true,
    deleted_at: null,
  });

  const contactAId = randomUUID();
  const contactBId = randomUUID();
  await table(tenantId, 'contacts').insert([
    {
      tenant: tenantId,
      contact_name_id: contactAId,
      client_id: clientAId,
      full_name: 'Jane Acme',
      email: `jane.${tenantId.slice(0, 6)}@acme.example`,
    },
    {
      tenant: tenantId,
      contact_name_id: contactBId,
      client_id: clientBId,
      full_name: 'Bob Beta',
      email: `bob.${tenantId.slice(0, 6)}@beta.example`,
    },
  ]);

  const locationAId = randomUUID();
  const locationBId = randomUUID();
  await table(tenantId, 'client_locations').insert([
    {
      tenant: tenantId,
      location_id: locationAId,
      client_id: clientAId,
      location_name: 'Acme HQ',
      address_line1: '100 Main St',
      city: 'Austin',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    },
    {
      tenant: tenantId,
      location_id: locationBId,
      client_id: clientBId,
      location_name: 'Beta HQ',
      address_line1: '200 Elm St',
      city: 'Austin',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    },
  ]);

  const assetClientAId = randomUUID();
  const assetClientBId = randomUUID();
  const assetMspId = randomUUID();
  await table(tenantId, 'assets').insert([
    {
      tenant: tenantId,
      asset_id: assetClientAId,
      asset_type: 'unknown',
      client_id: clientAId,
      ownership: 'client',
      asset_tag: `ACME-${assetClientAId.slice(0, 8)}`,
      name: 'Acme Core Server',
      status: 'active',
      location_id: locationAId,
    },
    {
      tenant: tenantId,
      asset_id: assetClientBId,
      asset_type: 'unknown',
      client_id: clientBId,
      ownership: 'client',
      asset_tag: `BETA-${assetClientBId.slice(0, 8)}`,
      name: 'Beta Core Server',
      status: 'active',
      location_id: locationBId,
    },
    {
      tenant: tenantId,
      asset_id: assetMspId,
      asset_type: 'unknown',
      client_id: mspClientId,
      ownership: 'msp',
      asset_tag: `MSP-${assetMspId.slice(0, 8)}`,
      name: 'MSP Internal Host',
      status: 'active',
      location_id: null,
    },
  ]);

  const serviceTypeId = randomUUID();
  const serviceId = randomUUID();
  const consumableServiceId = randomUUID();
  const componentServiceId = randomUUID();
  await table(tenantId, 'service_types').insert({
    tenant: tenantId,
    id: serviceTypeId,
    name: `Accessories ${tenantId.slice(0, 6)}`,
    is_active: true,
    order_number: 1,
  });

  await table(tenantId, 'service_catalog').insert([
    {
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'USB-C Dock Accessory',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      item_kind: 'product',
      default_rate: 8900,
    },
    {
      tenant: tenantId,
      service_id: consumableServiceId,
      service_name: 'Laser Toner Cartridge',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      item_kind: 'product',
      default_rate: 6500,
    },
    {
      tenant: tenantId,
      service_id: componentServiceId,
      service_name: '16GB DDR5 ECC RAM',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      item_kind: 'product',
      default_rate: 12000,
    },
  ]);

  const mspStockLocationId = randomUUID();
  const mspSiblingStockLocationId = randomUUID();
  const clientStockLocationId = randomUUID();
  const clientSiblingStockLocationId = randomUUID();
  const clientBStockLocationId = randomUUID();
  await table(tenantId, 'stock_locations').insert([
    {
      tenant: tenantId,
      location_id: mspStockLocationId,
      name: 'Main Warehouse',
      location_type: 'warehouse',
      client_id: null,
      is_default: true,
      is_active: true,
    },
    {
      tenant: tenantId,
      location_id: mspSiblingStockLocationId,
      name: 'MSP Field Van',
      location_type: 'van',
      client_id: null,
      is_default: false,
      is_active: true,
    },
    {
      tenant: tenantId,
      location_id: clientStockLocationId,
      name: 'Acme Spare Closet',
      location_type: 'client_site',
      client_id: clientAId,
      is_default: false,
      is_active: true,
    },
    {
      tenant: tenantId,
      location_id: clientSiblingStockLocationId,
      name: 'Acme West Closet',
      location_type: 'client_site',
      client_id: clientAId,
      is_default: false,
      is_active: true,
    },
    {
      tenant: tenantId,
      location_id: clientBStockLocationId,
      name: 'Beta Spare Closet',
      location_type: 'client_site',
      client_id: clientBId,
      is_default: false,
      is_active: true,
    },
  ]);

  await table(tenantId, 'product_inventory_settings').insert([
    {
      tenant: tenantId,
      service_id: serviceId,
      track_stock: true,
      is_serialized: false,
      asset_role: 'accessory',
      requestable: false,
      default_location_id: mspStockLocationId,
    },
    {
      tenant: tenantId,
      service_id: consumableServiceId,
      track_stock: true,
      is_serialized: false,
      asset_role: 'consumable',
      requestable: false,
      default_location_id: mspStockLocationId,
    },
    {
      tenant: tenantId,
      service_id: componentServiceId,
      track_stock: true,
      is_serialized: false,
      asset_role: 'component',
      requestable: false,
      default_location_id: mspStockLocationId,
    },
  ]);

  await db.transaction(async (trx) => {
    for (const [prodId, label] of [
      [serviceId, 'accessory'],
      [consumableServiceId, 'consumable'],
      [componentServiceId, 'component'],
    ] as const) {
      if ((initialStock.clientPool ?? 0) > 0) {
        await recordStockMovement(trx, tenantId, {
          movement_type: 'receipt',
          service_id: prodId,
          quantity: initialStock.clientPool!,
          to_location_id: clientStockLocationId,
          source_doc_type: 'manual',
          performed_by: actorUserId,
          reason: `Seed client ${label} pool`,
        });
      }
      if ((initialStock.mspPool ?? 0) > 0) {
        await recordStockMovement(trx, tenantId, {
          movement_type: 'receipt',
          service_id: prodId,
          quantity: initialStock.mspPool!,
          to_location_id: mspStockLocationId,
          source_doc_type: 'manual',
          performed_by: actorUserId,
          reason: `Seed MSP ${label} pool`,
        });
      }
    }
  });

  return {
    tenantId,
    actorUserId,
    holderUserId,
    mspClientId,
    clientAId,
    clientBId,
    contactAId,
    contactBId,
    locationAId,
    locationBId,
    assetClientAId,
    assetClientBId,
    assetMspId,
    serviceId,
    consumableServiceId,
    componentServiceId,
    clientStockLocationId,
    clientSiblingStockLocationId,
    clientBStockLocationId,
    mspStockLocationId,
    mspSiblingStockLocationId,
  };
}

async function getOnHand(tenant: string, serviceId: string, locationId: string): Promise<number> {
  const row = await table(tenant, 'stock_levels')
    .where({ service_id: serviceId, location_id: locationId })
    .first<{ quantity_on_hand: number | string }>();
  return row ? Number(row.quantity_on_hand) : 0;
}

async function cleanupTenant(tenant: string): Promise<void> {
  // Disable the append-only trigger locally in a single cleanup transaction so test
  // stock_movements rows and their FK-referenced catalog/location/tenant rows delete cleanly.
  await db
    .transaction(async (trx) => {
      await trx.raw("SET LOCAL session_replication_role = 'replica'");
      await tenantDb(trx, tenant).table('stock_movements').del();
    })
    .catch(() => undefined);

  for (const name of [
    'checkouts',
    'asset_history',
    'assets',
    'stock_levels',
    'product_inventory_settings',
    'stock_locations',
    'service_catalog',
    'service_types',
    'client_locations',
    'contacts',
    'tenant_companies',
    'clients',
    'users',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

describe('product checkout engine: accessories, consumables, and components (F052, F053, F055, F056, F057, F058, T025, T026)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) {
      await cleanupTenant(tenant);
    }
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('F055: checks out accessories from client_site and MSP stock locations to contact, user, location, and client holders and enforces ownership', async () => {
    const fx = await seedFixture({ clientPool: 10, mspPool: 8 });

    // Client-owned stock location accepts same-client contact, MSP user, same-client location, same-client client.
    const clientHolders = [
      { kind: 'contact' as const, id: fx.contactAId, qty: 2 },
      { kind: 'user' as const, id: fx.holderUserId, qty: 1 },
      { kind: 'location' as const, id: fx.locationAId, qty: 2 },
      { kind: 'client' as const, id: fx.clientAId, qty: 1 },
    ];

    let expectedClientOnHand = 10;
    for (const h of clientHolders) {
      const res = await checkOut(
        db,
        fx.tenantId,
        { kind: 'product', id: fx.serviceId },
        { kind: h.kind, id: h.id },
        {
          quantity: h.qty,
          stockLocationId: fx.clientStockLocationId,
          actorUserId: fx.actorUserId,
          note: `Issued ${h.qty} to ${h.kind}`,
        },
      );
      expectedClientOnHand -= h.qty;

      expect(res.previousCheckout).toBeNull();
      expect(res.checkout).toMatchObject({
        item_kind: 'product',
        item_id: fx.serviceId,
        quantity: h.qty,
        holder_kind: h.kind,
        holder_id: h.id,
        client_id: fx.clientAId,
        origin_stock_location_id: fx.clientStockLocationId,
        state: 'open',
      });

      const movement = await table(fx.tenantId, 'stock_movements')
        .where({ source_doc_type: 'checkout', source_doc_id: res.checkout.checkout_id })
        .first();
      expect(movement).toMatchObject({
        movement_type: 'issue_out',
        service_id: fx.serviceId,
        from_location_id: fx.clientStockLocationId,
        to_location_id: null,
        quantity: h.qty,
        performed_by: fx.actorUserId,
      });

      expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(
        expectedClientOnHand,
      );
    }

    // Client-owned stock rejects other-client contact, location, and client holders.
    for (const wrongHolder of [
      { kind: 'contact' as const, id: fx.contactBId },
      { kind: 'location' as const, id: fx.locationBId },
      { kind: 'client' as const, id: fx.clientBId },
    ]) {
      const err = await checkOut(
        db,
        fx.tenantId,
        { kind: 'product', id: fx.serviceId },
        wrongHolder,
        { quantity: 1, stockLocationId: fx.clientStockLocationId },
      ).catch((e: unknown) => e);
      expect(isAssetCheckoutError(err)).toBe(true);
      expect((err as any).code).toBe('holder_client_mismatch');
    }

    // MSP-owned stock allows any client's contact/location/client and records MSP default company as client_id.
    const mspOut = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.serviceId },
      { kind: 'contact', id: fx.contactBId },
      {
        quantity: 3,
        stockLocationId: fx.mspStockLocationId,
        actorUserId: fx.actorUserId,
      },
    );
    expect(mspOut.checkout.client_id).toBe(fx.mspClientId);
    expect(mspOut.checkout.origin_stock_location_id).toBe(fx.mspStockLocationId);
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.mspStockLocationId)).toBe(5);
  });

  it('F055: supports multi-step partial check-in splits and full check-in, staying in exact sync with reconcileStockLevels', async () => {
    const fx = await seedFixture({ clientPool: 10, mspPool: 0 });

    const out = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.serviceId },
      { kind: 'contact', id: fx.contactAId },
      {
        quantity: 5,
        stockLocationId: fx.clientStockLocationId,
        actorUserId: fx.actorUserId,
        note: 'Team rollout',
      },
    );
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(5);

    // Partial check-in #1: return 2 to origin location
    const part1 = await checkIn(db, fx.tenantId, out.checkout.checkout_id, {
      quantity: 2,
      actorUserId: fx.actorUserId,
      note: 'Returned 2',
    });
    expect(part1.checkout.state).toBe('closed');
    expect(part1.checkout.quantity).toBe(2);
    expect(part1.checkout.checkout_id).not.toBe(out.checkout.checkout_id);
    expect(part1.remainingCheckout).toMatchObject({
      checkout_id: out.checkout.checkout_id,
      quantity: 3,
      state: 'open',
      checked_in_at: null,
    });
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(7);

    // Partial check-in #2 (final): return remaining 3 to sibling client stock location
    const part2 = await checkIn(db, fx.tenantId, out.checkout.checkout_id, {
      quantity: 3,
      stockLocationId: fx.clientSiblingStockLocationId,
      actorUserId: fx.actorUserId,
      note: 'Returned last 3 to West closet',
    });
    expect(part2.checkout).toMatchObject({
      checkout_id: out.checkout.checkout_id,
      quantity: 3,
      state: 'closed',
      checkin_note: 'Returned last 3 to West closet',
    });
    expect(part2.remainingCheckout).toBeNull();
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(7);
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientSiblingStockLocationId)).toBe(3);

    // Ledger shows 0 open, 2 closed rows totaling 5 returned units
    const allCheckouts = await table(fx.tenantId, 'checkouts').where({
      item_kind: 'product',
      item_id: fx.serviceId,
    });
    expect(allCheckouts).toHaveLength(2);
    expect(allCheckouts.every((r: any) => r.state === 'closed')).toBe(true);
    expect(allCheckouts.reduce((sum: number, r: any) => sum + Number(r.quantity), 0)).toBe(5);

    // Reconcile and computeOnHandFromTruth match stock_levels cache to the unit
    await db.transaction(async (trx) => {
      const truth = await computeOnHandFromTruth(trx, fx.tenantId, fx.serviceId, false);
      expect(truth.find((t) => t.location_id === fx.clientStockLocationId)?.quantity_on_hand).toBe(7);
      expect(
        truth.find((t) => t.location_id === fx.clientSiblingStockLocationId)?.quantity_on_hand,
      ).toBe(3);

      const reconciled = await reconcileStockLevels(trx, fx.tenantId, fx.serviceId, false);
      expect(
        reconciled.find((r) => r.location_id === fx.clientStockLocationId)?.quantity_on_hand,
      ).toBe(7);
      expect(
        reconciled.find((r) => r.location_id === fx.clientSiblingStockLocationId)?.quantity_on_hand,
      ).toBe(3);
    });
  });

  it('F058: refuses checkout that would dip into reserved_quantity or held_quantity', async () => {
    const fx = await seedFixture({ clientPool: 5, mspPool: 0 });

    await table(fx.tenantId, 'stock_levels')
      .where({ service_id: fx.serviceId, location_id: fx.clientStockLocationId })
      .update({ reserved_quantity: 2, held_quantity: 1 });

    // Free stock is 5 - 2 - 1 = 2; requesting 3 must fail with insufficient_stock
    const err = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.serviceId },
      { kind: 'contact', id: fx.contactAId },
      { quantity: 3, stockLocationId: fx.clientStockLocationId },
    ).catch((e: unknown) => e);
    expect(isAssetCheckoutError(err)).toBe(true);
    expect((err as any).code).toBe('insufficient_stock');
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(5);

    // Requesting 2 (exact free stock) succeeds
    const ok = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.serviceId },
      { kind: 'contact', id: fx.contactAId },
      { quantity: 2, stockLocationId: fx.clientStockLocationId },
    );
    expect(ok.checkout.quantity).toBe(2);
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(3);
  });

  // T026: Real-DB concurrency guard — concurrent product checkouts never drive on-hand negative
  it('T026: concurrent product checkouts cannot drive stock_levels.quantity_on_hand negative', async () => {
    // Case A: Two competing qty-3 checkouts against quantity_on_hand = 5
    const fxPair = await seedFixture({ clientPool: 5, mspPool: 0 });
    const pairResults = await Promise.allSettled([
      checkOut(
        db,
        fxPair.tenantId,
        { kind: 'product', id: fxPair.serviceId },
        { kind: 'contact', id: fxPair.contactAId },
        { quantity: 3, stockLocationId: fxPair.clientStockLocationId, actorUserId: fxPair.actorUserId },
      ),
      checkOut(
        db,
        fxPair.tenantId,
        { kind: 'product', id: fxPair.serviceId },
        { kind: 'user', id: fxPair.holderUserId },
        { quantity: 3, stockLocationId: fxPair.clientStockLocationId, actorUserId: fxPair.actorUserId },
      ),
    ]);

    const pairFulfilled = pairResults.filter((r) => r.status === 'fulfilled');
    const pairRejected = pairResults.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(pairFulfilled).toHaveLength(1);
    expect(pairRejected).toHaveLength(1);
    expect(isAssetCheckoutError(pairRejected[0].reason)).toBe(true);
    expect((pairRejected[0].reason as any).code).toBe('insufficient_stock');
    expect(await getOnHand(fxPair.tenantId, fxPair.serviceId, fxPair.clientStockLocationId)).toBe(2);

    // Case B: Burst of 8 concurrent checkouts (mix of qty 1 and qty 2 totaling 11) against quantity_on_hand = 5
    const fxBurst = await seedFixture({ clientPool: 5, mspPool: 0 });
    const requestedQuantities = [2, 1, 2, 1, 2, 1, 1, 1];
    const burstResults = await Promise.allSettled(
      requestedQuantities.map((qty, idx) =>
        checkOut(
          db,
          fxBurst.tenantId,
          { kind: 'product', id: fxBurst.serviceId },
          idx % 2 === 0
            ? { kind: 'contact', id: fxBurst.contactAId }
            : { kind: 'user', id: fxBurst.holderUserId },
          {
            quantity: qty,
            stockLocationId: fxBurst.clientStockLocationId,
            actorUserId: fxBurst.actorUserId,
          },
        ),
      ),
    );

    const succeeded = burstResults.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof checkOut>>> =>
        r.status === 'fulfilled',
    );
    const failed = burstResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    const totalCheckedOut = succeeded.reduce((sum, r) => sum + r.value.checkout.quantity, 0);
    expect(totalCheckedOut).toBeGreaterThan(0);
    expect(totalCheckedOut).toBeLessThanOrEqual(5);
    expect(failed.length).toBeGreaterThan(0);

    for (const rejection of failed) {
      expect(isAssetCheckoutError(rejection.reason)).toBe(true);
      expect((rejection.reason as any).code).toBe('insufficient_stock');
    }

    const finalOnHand = await getOnHand(
      fxBurst.tenantId,
      fxBurst.serviceId,
      fxBurst.clientStockLocationId,
    );
    expect(finalOnHand).toBeGreaterThanOrEqual(0);
    expect(finalOnHand).toBe(5 - totalCheckedOut);

    const openCheckouts = await table(fxBurst.tenantId, 'checkouts').where({
      item_kind: 'product',
      item_id: fxBurst.serviceId,
      state: 'open',
    });
    const sumOpenQty = openCheckouts.reduce((sum: number, r: any) => sum + Number(r.quantity), 0);
    expect(sumOpenQty).toBe(totalCheckedOut);

    const issueOutMoves = await table(fxBurst.tenantId, 'stock_movements').where({
      service_id: fxBurst.serviceId,
      movement_type: 'issue_out',
    });
    const sumIssueOut = issueOutMoves.reduce((sum: number, r: any) => sum + Number(r.quantity), 0);
    expect(sumIssueOut).toBe(totalCheckedOut);

    await db.transaction(async (trx) => {
      const truth = await computeOnHandFromTruth(trx, fxBurst.tenantId, fxBurst.serviceId, false);
      expect(
        truth.find((t) => t.location_id === fxBurst.clientStockLocationId)?.quantity_on_hand,
      ).toBe(finalOnHand);
    });
  });

  it('T026 / F058: concurrent check-ins on the same open checkout cannot over-return units', async () => {
    const fx = await seedFixture({ clientPool: 5, mspPool: 0 });
    const out = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.serviceId },
      { kind: 'contact', id: fx.contactAId },
      { quantity: 5, stockLocationId: fx.clientStockLocationId, actorUserId: fx.actorUserId },
    );
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(0);

    // Two concurrent partial check-ins of 3 units each against 5 open -> only 1 can succeed.
    const partialRace = await Promise.allSettled([
      checkIn(db, fx.tenantId, out.checkout.checkout_id, { quantity: 3, actorUserId: fx.actorUserId }),
      checkIn(db, fx.tenantId, out.checkout.checkout_id, { quantity: 3, actorUserId: fx.actorUserId }),
    ]);

    const partialOk = partialRace.filter((r) => r.status === 'fulfilled');
    const partialErr = partialRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(partialOk).toHaveLength(1);
    expect(partialErr).toHaveLength(1);
    expect(isAssetCheckoutError(partialErr[0].reason)).toBe(true);
    expect((partialErr[0].reason as any).code).toBe('invalid_quantity');
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(3);

    // Two concurrent full check-ins on the remaining 2 units -> only 1 can succeed.
    const fullRace = await Promise.allSettled([
      checkIn(db, fx.tenantId, out.checkout.checkout_id, { actorUserId: fx.actorUserId }),
      checkIn(db, fx.tenantId, out.checkout.checkout_id, { actorUserId: fx.actorUserId }),
    ]);

    const fullOk = fullRace.filter((r) => r.status === 'fulfilled');
    const fullErr = fullRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fullOk).toHaveLength(1);
    expect(fullErr).toHaveLength(1);
    expect(isAssetCheckoutError(fullErr[0].reason)).toBe(true);
    expect((fullErr[0].reason as any).code).toBe('checkout_not_open');
    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(5);

    const issueInMoves = await table(fx.tenantId, 'stock_movements').where({
      service_id: fx.serviceId,
      movement_type: 'issue_in',
    });
    expect(issueInMoves.reduce((sum: number, r: any) => sum + Number(r.quantity), 0)).toBe(5);
  });

  it('rolls back checkOut and checkIn completely when a caller-owned transaction aborts', async () => {
    const fx = await seedFixture({ clientPool: 6, mspPool: 0 });

    await expect(
      db.transaction(async (trx) => {
        await checkOut(
          trx,
          fx.tenantId,
          { kind: 'product', id: fx.serviceId },
          { kind: 'contact', id: fx.contactAId },
          { quantity: 4, stockLocationId: fx.clientStockLocationId, actorUserId: fx.actorUserId },
        );
        throw new Error('simulated rollback after checkout');
      }),
    ).rejects.toThrow('simulated rollback after checkout');

    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(6);
    expect(
      await table(fx.tenantId, 'checkouts').where({ item_kind: 'product', item_id: fx.serviceId }),
    ).toHaveLength(0);
    expect(
      await table(fx.tenantId, 'stock_movements').where({
        service_id: fx.serviceId,
        movement_type: 'issue_out',
      }),
    ).toHaveLength(0);

    // Commit a checkout, then abort a checkIn transaction
    const committed = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.serviceId },
      { kind: 'contact', id: fx.contactAId },
      { quantity: 4, stockLocationId: fx.clientStockLocationId, actorUserId: fx.actorUserId },
    );

    await expect(
      db.transaction(async (trx) => {
        await checkIn(trx, fx.tenantId, committed.checkout.checkout_id, {
          quantity: 2,
          actorUserId: fx.actorUserId,
        });
        throw new Error('simulated rollback after checkin');
      }),
    ).rejects.toThrow('simulated rollback after checkin');

    expect(await getOnHand(fx.tenantId, fx.serviceId, fx.clientStockLocationId)).toBe(2);
    const openRow = await table(fx.tenantId, 'checkouts')
      .where({ checkout_id: committed.checkout.checkout_id })
      .first();
    expect(openRow.state).toBe('open');
    expect(Number(openRow.quantity)).toBe(4);
    expect(
      await table(fx.tenantId, 'stock_movements').where({
        service_id: fx.serviceId,
        movement_type: 'issue_in',
      }),
    ).toHaveLength(0);
  });

  // T025 / F056: Consumable issue end-to-end against live Postgres
  it('T025 / F056: issues consumables from client and MSP pools as closed checkouts, rejects checkIn, and stays in sync with reconcileStockLevels', async () => {
    const fx = await seedFixture({ clientPool: 10, mspPool: 8 });

    // Reject asset holder and cross-client holders on client pool
    const assetHolderErr = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.consumableServiceId },
      { kind: 'asset', id: fx.assetClientAId },
      { quantity: 1, stockLocationId: fx.clientStockLocationId },
    ).catch((e: unknown) => e);
    expect(isAssetCheckoutError(assetHolderErr)).toBe(true);
    expect((assetHolderErr as any).code).toBe('invalid_holder_kind');

    const crossClientErr = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.consumableServiceId },
      { kind: 'contact', id: fx.contactBId },
      { quantity: 1, stockLocationId: fx.clientStockLocationId },
    ).catch((e: unknown) => e);
    expect(isAssetCheckoutError(crossClientErr)).toBe(true);
    expect((crossClientErr as any).code).toBe('holder_client_mismatch');

    const clientHolders = [
      { kind: 'contact' as const, id: fx.contactAId, qty: 2 },
      { kind: 'user' as const, id: fx.holderUserId, qty: 1 },
      { kind: 'location' as const, id: fx.locationAId, qty: 2 },
      { kind: 'client' as const, id: fx.clientAId, qty: 1 },
    ];

    let expectedClientOnHand = 10;
    let firstConsumableCheckoutId = '';
    for (const h of clientHolders) {
      const issuedAt = '2026-12-11T10:15:00.000Z';
      const res = await checkOut(
        db,
        fx.tenantId,
        { kind: 'product', id: fx.consumableServiceId },
        { kind: h.kind, id: h.id },
        {
          quantity: h.qty,
          stockLocationId: fx.clientStockLocationId,
          actorUserId: fx.actorUserId,
          note: `Issued ${h.qty} toner to ${h.kind}`,
          checkedOutAt: issuedAt,
          expectedCheckinAt: '2027-01-01T00:00:00.000Z',
        },
      );
      expectedClientOnHand -= h.qty;
      if (!firstConsumableCheckoutId) firstConsumableCheckoutId = res.checkout.checkout_id;

      expect(res.previousCheckout).toBeNull();
      expect(res.checkout).toMatchObject({
        item_kind: 'product',
        item_id: fx.consumableServiceId,
        quantity: h.qty,
        holder_kind: h.kind,
        holder_id: h.id,
        client_id: fx.clientAId,
        origin_stock_location_id: fx.clientStockLocationId,
        checked_out_at: issuedAt,
        checked_in_at: issuedAt,
        checked_out_by: fx.actorUserId,
        checked_in_by: fx.actorUserId,
        expected_checkin_at: null,
        checkout_note: `Issued ${h.qty} toner to ${h.kind}`,
        checkin_note: null,
        state: 'closed',
        acceptance_state: 'not_required',
      });
      expect(res.checkout.checked_out_at).toBe(res.checkout.checked_in_at);

      const dbRow = await table(fx.tenantId, 'checkouts')
        .where({ checkout_id: res.checkout.checkout_id })
        .first();
      expect(dbRow.state).toBe('closed');
      expect(new Date(dbRow.checked_out_at).toISOString()).toBe(
        new Date(dbRow.checked_in_at).toISOString(),
      );
      expect(dbRow.expected_checkin_at).toBeNull();

      const movement = await table(fx.tenantId, 'stock_movements')
        .where({ source_doc_type: 'checkout', source_doc_id: res.checkout.checkout_id })
        .first();
      expect(movement).toMatchObject({
        movement_type: 'issue_out',
        service_id: fx.consumableServiceId,
        from_location_id: fx.clientStockLocationId,
        to_location_id: null,
        quantity: h.qty,
        performed_by: fx.actorUserId,
      });

      expect(await getOnHand(fx.tenantId, fx.consumableServiceId, fx.clientStockLocationId)).toBe(
        expectedClientOnHand,
      );
    }

    // Issue from MSP pool to another client's contact uses MSP default company as client_id
    const mspIssue = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.consumableServiceId },
      { kind: 'contact', id: fx.contactBId },
      {
        quantity: 3,
        stockLocationId: fx.mspStockLocationId,
        actorUserId: fx.actorUserId,
        note: 'MSP supply drop',
      },
    );
    expect(mspIssue.checkout).toMatchObject({
      client_id: fx.mspClientId,
      origin_stock_location_id: fx.mspStockLocationId,
      state: 'closed',
    });
    expect(mspIssue.checkout.checked_out_at).toBe(mspIssue.checkout.checked_in_at);
    expect(await getOnHand(fx.tenantId, fx.consumableServiceId, fx.mspStockLocationId)).toBe(5);

    // Calling checkIn on a closed consumable rejects with checkout_not_open and does NOT create a stock_levels row
    const checkInClosedErr = await checkIn(db, fx.tenantId, firstConsumableCheckoutId, {
      stockLocationId: fx.clientSiblingStockLocationId,
    }).catch((e: unknown) => e);
    expect(isAssetCheckoutError(checkInClosedErr)).toBe(true);
    expect((checkInClosedErr as any).code).toBe('checkout_not_open');

    const spuriousLevel = await table(fx.tenantId, 'stock_levels')
      .where({
        service_id: fx.consumableServiceId,
        location_id: fx.clientSiblingStockLocationId,
      })
      .first();
    expect(spuriousLevel).toBeUndefined();

    // Manually seeded open consumable row is refused with unsupported_product_role
    const [malformedRow] = await table(fx.tenantId, 'checkouts')
      .insert({
        tenant: fx.tenantId,
        item_kind: 'product',
        item_id: fx.consumableServiceId,
        quantity: 1,
        holder_kind: 'contact',
        holder_id: fx.contactAId,
        client_id: fx.clientAId,
        origin_stock_location_id: fx.clientStockLocationId,
        checked_out_by: fx.actorUserId,
        source: 'manual',
        state: 'open',
        acceptance_state: 'not_required',
      })
      .returning('*');

    const checkInMalformedErr = await checkIn(db, fx.tenantId, malformedRow.checkout_id).catch(
      (e: unknown) => e,
    );
    expect(isAssetCheckoutError(checkInMalformedErr)).toBe(true);
    expect((checkInMalformedErr as any).code).toBe('unsupported_product_role');
    expect(await getOnHand(fx.tenantId, fx.consumableServiceId, fx.clientStockLocationId)).toBe(4);

    // computeOnHandFromTruth and reconcileStockLevels match stock_levels cache to the unit
    await db.transaction(async (trx) => {
      const truth = await computeOnHandFromTruth(trx, fx.tenantId, fx.consumableServiceId, false);
      expect(truth.find((t) => t.location_id === fx.clientStockLocationId)?.quantity_on_hand).toBe(4);
      expect(truth.find((t) => t.location_id === fx.mspStockLocationId)?.quantity_on_hand).toBe(5);

      const reconciled = await reconcileStockLevels(
        trx,
        fx.tenantId,
        fx.consumableServiceId,
        false,
      );
      expect(
        reconciled.find((r) => r.location_id === fx.clientStockLocationId)?.quantity_on_hand,
      ).toBe(4);
      expect(
        reconciled.find((r) => r.location_id === fx.mspStockLocationId)?.quantity_on_hand,
      ).toBe(5);
    });
  });

  it('T025 / F056 / F058: concurrent consumable issues cannot drive stock negative and rollback restores cleanly', async () => {
    const fx = await seedFixture({ clientPool: 5, mspPool: 0 });

    // Rollback check first
    await expect(
      db.transaction(async (trx) => {
        await checkOut(
          trx,
          fx.tenantId,
          { kind: 'product', id: fx.consumableServiceId },
          { kind: 'contact', id: fx.contactAId },
          { quantity: 3, stockLocationId: fx.clientStockLocationId, actorUserId: fx.actorUserId },
        );
        throw new Error('simulated consumable rollback');
      }),
    ).rejects.toThrow('simulated consumable rollback');

    expect(await getOnHand(fx.tenantId, fx.consumableServiceId, fx.clientStockLocationId)).toBe(5);
    expect(
      await table(fx.tenantId, 'checkouts').where({
        item_kind: 'product',
        item_id: fx.consumableServiceId,
      }),
    ).toHaveLength(0);

    // Burst of 6 concurrent consumable issues (totaling 9) against quantity_on_hand = 5
    const requestedQuantities = [2, 2, 1, 2, 1, 1];
    const results = await Promise.allSettled(
      requestedQuantities.map((qty, idx) =>
        checkOut(
          db,
          fx.tenantId,
          { kind: 'product', id: fx.consumableServiceId },
          idx % 2 === 0
            ? { kind: 'contact', id: fx.contactAId }
            : { kind: 'user', id: fx.holderUserId },
          {
            quantity: qty,
            stockLocationId: fx.clientStockLocationId,
            actorUserId: fx.actorUserId,
          },
        ),
      ),
    );

    const succeeded = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof checkOut>>> =>
        r.status === 'fulfilled',
    );
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    const totalIssued = succeeded.reduce((sum, r) => sum + r.value.checkout.quantity, 0);
    expect(totalIssued).toBeGreaterThan(0);
    expect(totalIssued).toBeLessThanOrEqual(5);
    expect(failed.length).toBeGreaterThan(0);
    for (const rejection of failed) {
      expect(isAssetCheckoutError(rejection.reason)).toBe(true);
      expect((rejection.reason as any).code).toBe('insufficient_stock');
    }

    const finalOnHand = await getOnHand(
      fx.tenantId,
      fx.consumableServiceId,
      fx.clientStockLocationId,
    );
    expect(finalOnHand).toBeGreaterThanOrEqual(0);
    expect(finalOnHand).toBe(5 - totalIssued);

    const closedRows = await table(fx.tenantId, 'checkouts').where({
      item_kind: 'product',
      item_id: fx.consumableServiceId,
      state: 'closed',
    });
    expect(closedRows.reduce((sum: number, r: any) => sum + Number(r.quantity), 0)).toBe(
      totalIssued,
    );

    const issueOutMoves = await table(fx.tenantId, 'stock_movements').where({
      service_id: fx.consumableServiceId,
      movement_type: 'issue_out',
    });
    expect(issueOutMoves.reduce((sum: number, r: any) => sum + Number(r.quantity), 0)).toBe(
      totalIssued,
    );

    await db.transaction(async (trx) => {
      const truth = await computeOnHandFromTruth(trx, fx.tenantId, fx.consumableServiceId, false);
      expect(truth.find((t) => t.location_id === fx.clientStockLocationId)?.quantity_on_hand).toBe(
        finalOnHand,
      );
    });
  });

  // T025 / F057: Component install & removal end-to-end against live Postgres
  it('T025 / F057: installs components into client and MSP assets without mutating holder asset, removes via partial/full checkIn, and stays in sync with reconcileStockLevels', async () => {
    const fx = await seedFixture({ clientPool: 10, mspPool: 6 });

    // Non-asset holders rejected
    for (const badHolder of [
      { kind: 'contact' as const, id: fx.contactAId },
      { kind: 'user' as const, id: fx.holderUserId },
      { kind: 'location' as const, id: fx.locationAId },
      { kind: 'client' as const, id: fx.clientAId },
    ]) {
      const err = await checkOut(
        db,
        fx.tenantId,
        { kind: 'product', id: fx.componentServiceId },
        badHolder,
        { quantity: 1, stockLocationId: fx.clientStockLocationId },
      ).catch((e: unknown) => e);
      expect(isAssetCheckoutError(err)).toBe(true);
      expect((err as any).code).toBe('invalid_holder_kind');
    }

    // Cross-client & cross-ownership asset holders rejected
    for (const [poolId, assetId] of [
      [fx.clientStockLocationId, fx.assetClientBId],
      [fx.clientStockLocationId, fx.assetMspId],
      [fx.mspStockLocationId, fx.assetClientAId],
    ] as const) {
      const err = await checkOut(
        db,
        fx.tenantId,
        { kind: 'product', id: fx.componentServiceId },
        { kind: 'asset', id: assetId },
        { quantity: 1, stockLocationId: poolId },
      ).catch((e: unknown) => e);
      expect(isAssetCheckoutError(err)).toBe(true);
      expect((err as any).code).toBe('holder_client_mismatch');
    }

    const assetABefore = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.assetClientAId })
      .first();

    // Install 4 units from client pool into client asset
    const clientInstall = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.componentServiceId },
      { kind: 'asset', id: fx.assetClientAId },
      {
        quantity: 4,
        stockLocationId: fx.clientStockLocationId,
        actorUserId: fx.actorUserId,
        note: 'Installed 4x 16GB DIMMs',
      },
    );
    expect(clientInstall.previousCheckout).toBeNull();
    expect(clientInstall.checkout).toMatchObject({
      item_kind: 'product',
      item_id: fx.componentServiceId,
      quantity: 4,
      holder_kind: 'asset',
      holder_id: fx.assetClientAId,
      client_id: fx.clientAId,
      origin_stock_location_id: fx.clientStockLocationId,
      state: 'open',
      checked_in_at: null,
    });
    expect(await getOnHand(fx.tenantId, fx.componentServiceId, fx.clientStockLocationId)).toBe(6);

    const installMove = await table(fx.tenantId, 'stock_movements')
      .where({ source_doc_type: 'checkout', source_doc_id: clientInstall.checkout.checkout_id })
      .first();
    expect(installMove).toMatchObject({
      movement_type: 'issue_out',
      service_id: fx.componentServiceId,
      from_location_id: fx.clientStockLocationId,
      to_location_id: null,
      quantity: 4,
      performed_by: fx.actorUserId,
    });

    // Holder asset columns and asset_history must be completely untouched
    const assetAAfterInstall = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.assetClientAId })
      .first();
    expect(assetAAfterInstall).toMatchObject({
      holder_kind: assetABefore.holder_kind,
      holder_id: assetABefore.holder_id,
      contact_name_id: assetABefore.contact_name_id,
      location_id: assetABefore.location_id,
      status: assetABefore.status,
    });
    expect(
      await table(fx.tenantId, 'asset_history').where({ asset_id: fx.assetClientAId }),
    ).toHaveLength(0);

    // Reject incompatible return stock locations (MSP warehouse and client B pool)
    for (const badReturnLoc of [fx.mspStockLocationId, fx.clientBStockLocationId]) {
      const err = await checkIn(db, fx.tenantId, clientInstall.checkout.checkout_id, {
        quantity: 1,
        stockLocationId: badReturnLoc,
      }).catch((e: unknown) => e);
      expect(isAssetCheckoutError(err)).toBe(true);
      expect((err as any).code).toBe('invalid_stock_location');
    }

    // Partial removal of 1 unit back to origin location
    const part1 = await checkIn(db, fx.tenantId, clientInstall.checkout.checkout_id, {
      quantity: 1,
      actorUserId: fx.actorUserId,
      note: 'Removed 1 DIMM to origin',
    });
    expect(part1.checkout).toMatchObject({
      item_kind: 'product',
      item_id: fx.componentServiceId,
      quantity: 1,
      holder_kind: 'asset',
      holder_id: fx.assetClientAId,
      state: 'closed',
    });
    expect(part1.remainingCheckout).toMatchObject({
      checkout_id: clientInstall.checkout.checkout_id,
      quantity: 3,
      state: 'open',
      checked_in_at: null,
    });
    expect(await getOnHand(fx.tenantId, fx.componentServiceId, fx.clientStockLocationId)).toBe(7);

    // Full removal of remaining 3 units to sibling client stock location
    const part2 = await checkIn(db, fx.tenantId, clientInstall.checkout.checkout_id, {
      stockLocationId: fx.clientSiblingStockLocationId,
      actorUserId: fx.actorUserId,
      note: 'Removed remaining 3 DIMMs to West closet',
    });
    expect(part2.checkout).toMatchObject({
      checkout_id: clientInstall.checkout.checkout_id,
      quantity: 3,
      state: 'closed',
    });
    expect(part2.remainingCheckout).toBeNull();
    expect(part2.locationId).toBe(fx.clientSiblingStockLocationId);
    expect(await getOnHand(fx.tenantId, fx.componentServiceId, fx.clientStockLocationId)).toBe(7);
    expect(
      await getOnHand(fx.tenantId, fx.componentServiceId, fx.clientSiblingStockLocationId),
    ).toBe(3);

    // Holder asset still untouched after full removal
    const assetAAfterRemoval = await table(fx.tenantId, 'assets')
      .where({ asset_id: fx.assetClientAId })
      .first();
    expect(assetAAfterRemoval).toMatchObject({
      holder_kind: assetABefore.holder_kind,
      holder_id: assetABefore.holder_id,
      contact_name_id: assetABefore.contact_name_id,
      location_id: assetABefore.location_id,
      status: assetABefore.status,
    });

    // Install 2 units from MSP pool into MSP asset, reject client return pool, return to MSP sibling van
    const mspInstall = await checkOut(
      db,
      fx.tenantId,
      { kind: 'product', id: fx.componentServiceId },
      { kind: 'asset', id: fx.assetMspId },
      {
        quantity: 2,
        stockLocationId: fx.mspStockLocationId,
        actorUserId: fx.actorUserId,
        note: 'Installed in MSP internal host',
      },
    );
    expect(mspInstall.checkout).toMatchObject({
      client_id: fx.mspClientId,
      holder_kind: 'asset',
      holder_id: fx.assetMspId,
      origin_stock_location_id: fx.mspStockLocationId,
      state: 'open',
      quantity: 2,
    });
    expect(await getOnHand(fx.tenantId, fx.componentServiceId, fx.mspStockLocationId)).toBe(4);

    const wrongMspReturnErr = await checkIn(db, fx.tenantId, mspInstall.checkout.checkout_id, {
      stockLocationId: fx.clientStockLocationId,
    }).catch((e: unknown) => e);
    expect(isAssetCheckoutError(wrongMspReturnErr)).toBe(true);
    expect((wrongMspReturnErr as any).code).toBe('invalid_stock_location');

    const mspReturn = await checkIn(db, fx.tenantId, mspInstall.checkout.checkout_id, {
      stockLocationId: fx.mspSiblingStockLocationId,
      actorUserId: fx.actorUserId,
      note: 'Returned to MSP field van',
    });
    expect(mspReturn.checkout.state).toBe('closed');
    expect(mspReturn.locationId).toBe(fx.mspSiblingStockLocationId);
    expect(await getOnHand(fx.tenantId, fx.componentServiceId, fx.mspStockLocationId)).toBe(4);
    expect(
      await getOnHand(fx.tenantId, fx.componentServiceId, fx.mspSiblingStockLocationId),
    ).toBe(2);

    // computeOnHandFromTruth and reconcileStockLevels match across every touched location
    await db.transaction(async (trx) => {
      const truth = await computeOnHandFromTruth(trx, fx.tenantId, fx.componentServiceId, false);
      expect(truth.find((t) => t.location_id === fx.clientStockLocationId)?.quantity_on_hand).toBe(7);
      expect(
        truth.find((t) => t.location_id === fx.clientSiblingStockLocationId)?.quantity_on_hand,
      ).toBe(3);
      expect(truth.find((t) => t.location_id === fx.mspStockLocationId)?.quantity_on_hand).toBe(4);
      expect(
        truth.find((t) => t.location_id === fx.mspSiblingStockLocationId)?.quantity_on_hand,
      ).toBe(2);

      const reconciled = await reconcileStockLevels(
        trx,
        fx.tenantId,
        fx.componentServiceId,
        false,
      );
      expect(
        reconciled.find((r) => r.location_id === fx.clientStockLocationId)?.quantity_on_hand,
      ).toBe(7);
      expect(
        reconciled.find((r) => r.location_id === fx.clientSiblingStockLocationId)?.quantity_on_hand,
      ).toBe(3);
      expect(
        reconciled.find((r) => r.location_id === fx.mspStockLocationId)?.quantity_on_hand,
      ).toBe(4);
      expect(
        reconciled.find((r) => r.location_id === fx.mspSiblingStockLocationId)?.quantity_on_hand,
      ).toBe(2);
    });
  });

  it('T025 / F057 / F058: concurrent component installs cannot drive stock negative and rollback restores install and removal cleanly', async () => {
    const fx = await seedFixture({ clientPool: 5, mspPool: 0 });

    // Rollback on install
    await expect(
      db.transaction(async (trx) => {
        await checkOut(
          trx,
          fx.tenantId,
          { kind: 'product', id: fx.componentServiceId },
          { kind: 'asset', id: fx.assetClientAId },
          { quantity: 3, stockLocationId: fx.clientStockLocationId, actorUserId: fx.actorUserId },
        );
        throw new Error('simulated component install rollback');
      }),
    ).rejects.toThrow('simulated component install rollback');

    expect(await getOnHand(fx.tenantId, fx.componentServiceId, fx.clientStockLocationId)).toBe(5);
    expect(
      await table(fx.tenantId, 'checkouts').where({
        item_kind: 'product',
        item_id: fx.componentServiceId,
      }),
    ).toHaveLength(0);

    // Burst of 6 concurrent component installs (totaling 9) against quantity_on_hand = 5
    const requestedQuantities = [2, 2, 1, 2, 1, 1];
    const results = await Promise.allSettled(
      requestedQuantities.map((qty) =>
        checkOut(
          db,
          fx.tenantId,
          { kind: 'product', id: fx.componentServiceId },
          { kind: 'asset', id: fx.assetClientAId },
          {
            quantity: qty,
            stockLocationId: fx.clientStockLocationId,
            actorUserId: fx.actorUserId,
          },
        ),
      ),
    );

    const succeeded = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof checkOut>>> =>
        r.status === 'fulfilled',
    );
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    const totalInstalled = succeeded.reduce((sum, r) => sum + r.value.checkout.quantity, 0);
    expect(totalInstalled).toBeGreaterThan(0);
    expect(totalInstalled).toBeLessThanOrEqual(5);
    expect(failed.length).toBeGreaterThan(0);
    for (const rejection of failed) {
      expect(isAssetCheckoutError(rejection.reason)).toBe(true);
      expect((rejection.reason as any).code).toBe('insufficient_stock');
    }

    const finalOnHand = await getOnHand(
      fx.tenantId,
      fx.componentServiceId,
      fx.clientStockLocationId,
    );
    expect(finalOnHand).toBeGreaterThanOrEqual(0);
    expect(finalOnHand).toBe(5 - totalInstalled);

    const openCheckouts = await table(fx.tenantId, 'checkouts').where({
      item_kind: 'product',
      item_id: fx.componentServiceId,
      state: 'open',
    });
    expect(openCheckouts.reduce((sum: number, r: any) => sum + Number(r.quantity), 0)).toBe(
      totalInstalled,
    );

    await db.transaction(async (trx) => {
      const truth = await computeOnHandFromTruth(trx, fx.tenantId, fx.componentServiceId, false);
      expect(truth.find((t) => t.location_id === fx.clientStockLocationId)?.quantity_on_hand).toBe(
        finalOnHand,
      );
    });

    // Rollback on component removal leaves open checkout and stock_levels intact
    const openTarget = succeeded[0].value.checkout;
    await expect(
      db.transaction(async (trx) => {
        await checkIn(trx, fx.tenantId, openTarget.checkout_id, {
          stockLocationId: fx.clientSiblingStockLocationId,
          actorUserId: fx.actorUserId,
        });
        throw new Error('simulated component removal rollback');
      }),
    ).rejects.toThrow('simulated component removal rollback');

    const stillOpen = await table(fx.tenantId, 'checkouts')
      .where({ checkout_id: openTarget.checkout_id })
      .first();
    expect(stillOpen.state).toBe('open');
    expect(
      await getOnHand(fx.tenantId, fx.componentServiceId, fx.clientSiblingStockLocationId),
    ).toBe(0);
    expect(
      await table(fx.tenantId, 'stock_movements').where({
        service_id: fx.componentServiceId,
        movement_type: 'issue_in',
      }),
    ).toHaveLength(0);
  });
});
