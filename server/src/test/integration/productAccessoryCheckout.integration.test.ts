/**
 * Plan 2026-11-09-asset-checkout-parity — S16 Accessory Product Checkout & Concurrency Guard
 * (F052, F053, F055, F058, T026).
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
  serviceId: string;
  clientStockLocationId: string;
  clientSiblingStockLocationId: string;
  mspStockLocationId: string;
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

  const serviceTypeId = randomUUID();
  const serviceId = randomUUID();
  await table(tenantId, 'service_types').insert({
    tenant: tenantId,
    id: serviceTypeId,
    name: `Accessories ${tenantId.slice(0, 6)}`,
    is_active: true,
    order_number: 1,
  });

  await table(tenantId, 'service_catalog').insert({
    tenant: tenantId,
    service_id: serviceId,
    service_name: 'USB-C Dock Accessory',
    custom_service_type_id: serviceTypeId,
    billing_method: 'fixed',
    item_kind: 'product',
    default_rate: 8900,
  });

  const mspStockLocationId = randomUUID();
  const clientStockLocationId = randomUUID();
  const clientSiblingStockLocationId = randomUUID();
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
  ]);

  await table(tenantId, 'product_inventory_settings').insert({
    tenant: tenantId,
    service_id: serviceId,
    track_stock: true,
    is_serialized: false,
    asset_role: 'accessory',
    requestable: false,
    default_location_id: mspStockLocationId,
  });

  await db.transaction(async (trx) => {
    if ((initialStock.clientPool ?? 0) > 0) {
      await recordStockMovement(trx, tenantId, {
        movement_type: 'receipt',
        service_id: serviceId,
        quantity: initialStock.clientPool!,
        to_location_id: clientStockLocationId,
        source_doc_type: 'manual',
        performed_by: actorUserId,
        reason: 'Seed client accessory pool',
      });
    }
    if ((initialStock.mspPool ?? 0) > 0) {
      await recordStockMovement(trx, tenantId, {
        movement_type: 'receipt',
        service_id: serviceId,
        quantity: initialStock.mspPool!,
        to_location_id: mspStockLocationId,
        source_doc_type: 'manual',
        performed_by: actorUserId,
        reason: 'Seed MSP accessory pool',
      });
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
    serviceId,
    clientStockLocationId,
    clientSiblingStockLocationId,
    mspStockLocationId,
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

describe('accessory product checkout engine (F052, F053, F055, F058, T026)', () => {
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
});
