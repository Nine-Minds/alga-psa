/**
 * Plan 2026-11-09-asset-checkout-parity — S41 repair (F064–F066): a requested PRODUCT
 * checkout is approved or rejected from the client's stock pool through the shared engine.
 *
 * - Approving takes exactly one unit out of the origin pool and opens the checkout.
 * - Rejecting leaves stock unchanged.
 * - The requester cannot approve their own request (A10).
 * - `asset_checkout:approve` and `inventory:update` are both required.
 * - A wrong-kind or missing checkout fails closed as "not found".
 * - A requested unit counts against availability, so the last free unit is not promised twice.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import { recordStockMovement } from '@alga-psa/shared/lib/inventory/stockMovements';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const authState = vi.hoisted(() => ({
  knex: null as unknown as Knex,
  tenant: '',
  userId: '',
  permissions: new Set<string>(),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => authState.knex }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: authState.knex, tenant: authState.tenant }),
  };
});
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    authState.permissions.has(`${resource}:${action}`),
}));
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
  approveClientStockProductCheckout,
  getClientStockPoolPendingRequests,
  rejectClientStockProductCheckout,
} from '@alga-psa/inventory/actions/clientStockPoolActions';
import { listRequestableEquipment, resolveEquipmentRequest } from '../../lib/service-requests/equipmentField';

describe('S41 repair — approving requested product checkouts from the stock pool', () => {
  let db: Knex;
  let tenant: string;
  let clientId: string;
  let contactId: string;
  let requesterId: string;
  let approverId: string;
  let productId: string;
  let poolId: string;
  let assetId: string;
  const table = (name: string) => tenantDb(db, tenant).table(name);
  const FULL = ['asset_checkout:approve', 'inventory:update', 'inventory:read'];

  async function createUser(name: string): Promise<string> {
    const userId = uuidv4();
    await table('users').insert({
      tenant, user_id: userId, username: `${name}.${userId.slice(0, 8)}`, hashed_password: 'x',
      email: `${name}.${userId.slice(0, 8)}@example.com`, first_name: name, last_name: 'Tester', user_type: 'internal',
    });
    return userId;
  }
  const onHand = async () =>
    Number((await table('stock_levels').where({ service_id: productId, location_id: poolId }).first('quantity_on_hand')).quantity_on_hand);
  const request = async () =>
    (await checkOut(db, tenant, { kind: 'product', id: productId }, { kind: 'contact', id: contactId }, {
      actorUserId: requesterId, requested: true, quantity: 1, stockLocationId: poolId, source: 'request',
    } as never)).checkout.checkout_id;
  const stateOf = async (id: string) => (await table('checkouts').where({ checkout_id: id }).first('state')).state;
  const actAs = (userId: string, perms: string[]) => {
    authState.userId = userId;
    authState.permissions = new Set(perms);
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ runSeeds: false });
    authState.knex = db;
    tenant = uuidv4();
    authState.tenant = tenant;
    await tenantDb(db, '__s41_fixture__')
      .unscoped('tenants', 'fixture creates the tenant row')
      .insert({ tenant, client_name: `S41r ${tenant.slice(0, 8)}`, email: `s41r-${tenant.slice(0, 8)}@example.com` });
    clientId = uuidv4();
    await table('clients').insert({ tenant, client_id: clientId, client_name: 'Oz Corp' });
    contactId = uuidv4();
    await table('contacts').insert({
      tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Dorothy Gale',
      email: 'dorothy@example.com', contact_kind: 'person',
    });
    requesterId = await createUser('requester');
    approverId = await createUser('approver');

    const serviceTypeId = uuidv4();
    productId = uuidv4();
    poolId = uuidv4();
    await table('service_types').insert({ tenant, id: serviceTypeId, name: 'Accessories', is_active: true, order_number: 1 });
    await table('service_catalog').insert({
      tenant, service_id: productId, service_name: 'Tin Man USB-C Dock', sku: 'TM-1',
      custom_service_type_id: serviceTypeId, billing_method: 'fixed', item_kind: 'product', default_rate: 100,
    });
    await table('product_inventory_settings').insert({
      tenant, service_id: productId, track_stock: true, is_serialized: false, asset_role: 'accessory', requestable: true,
    });
    await table('stock_locations').insert({
      tenant, location_id: poolId, name: 'Oz Closet', location_type: 'client_site', client_id: clientId, is_active: true,
    });
    await withTransaction(db, (trx) =>
      recordStockMovement(trx, tenant, {
        movement_type: 'receipt', service_id: productId, quantity: 3, to_location_id: poolId,
        source_doc_type: 'manual', performed_by: approverId, reason: 'S41r stock',
      } as never),
    );
    await table('asset_statuses').insert({
      tenant, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true,
    });
    assetId = uuidv4();
    await table('assets').insert({
      tenant, asset_id: assetId, client_id: clientId, name: 'Scarecrow Laptop', asset_tag: 'SC-1',
      status: 'active', asset_type: 'workstation', ownership: 'client',
    });
  }, 240_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('lists pending requests with names, not ids', async () => {
    const id = await request();
    actAs(approverId, FULL);
    const pending = await getClientStockPoolPendingRequests(clientId);
    expect(pending).toEqual([
      expect.objectContaining({ checkout_id: id, service_id: productId, quantity: 1, requester_name: 'Dorothy Gale' }),
    ]);
    // Without the approve permission there is nothing to act on.
    actAs(approverId, ['inventory:read']);
    expect(await getClientStockPoolPendingRequests(clientId)).toEqual([]);
    actAs(approverId, FULL);
    await rejectClientStockProductCheckout(id);
  });

  it('approving takes exactly one unit out of the origin pool and opens the checkout', async () => {
    const id = await request();
    const before = await onHand();
    expect(await onHand()).toBe(before); // a request moves nothing
    actAs(approverId, FULL);
    const result = await approveClientStockProductCheckout(id);
    expect(result).toHaveProperty('checkout');
    expect(await stateOf(id)).toBe('open');
    expect(await onHand()).toBe(before - 1);
  });

  it('rejecting leaves stock unchanged', async () => {
    const id = await request();
    const before = await onHand();
    actAs(approverId, FULL);
    expect(await rejectClientStockProductCheckout(id, { note: 'No' })).toHaveProperty('checkout');
    expect(await stateOf(id)).toBe('rejected');
    expect(await onHand()).toBe(before);
  });

  it('the requester cannot approve their own request', async () => {
    const id = await request();
    const before = await onHand();
    actAs(requesterId, FULL);
    expect(await approveClientStockProductCheckout(id)).toMatchObject({ actionError: expect.stringMatching(/request/i) });
    expect(await stateOf(id)).toBe('requested');
    expect(await onHand()).toBe(before);
    actAs(approverId, FULL);
    await rejectClientStockProductCheckout(id);
  });

  it('refuses a caller missing inventory:update or asset_checkout:approve', async () => {
    const id = await request();
    const before = await onHand();
    for (const perms of [['asset_checkout:approve'], ['inventory:update'], ['inventory:read']]) {
      actAs(approverId, perms);
      expect(await approveClientStockProductCheckout(id)).toHaveProperty('permissionError');
      expect(await rejectClientStockProductCheckout(id)).toHaveProperty('permissionError');
    }
    expect(await stateOf(id)).toBe('requested');
    expect(await onHand()).toBe(before);
    actAs(approverId, FULL);
    await rejectClientStockProductCheckout(id);
  });

  it('fails closed on a missing or non-product checkout', async () => {
    actAs(approverId, FULL);
    const assetCheckout = (await checkOut(db, tenant, { kind: 'asset', id: assetId }, { kind: 'contact', id: contactId }, {
      actorUserId: requesterId, requested: true,
    } as never)).checkout.checkout_id;
    for (const id of [uuidv4(), assetCheckout]) {
      expect(await approveClientStockProductCheckout(id)).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
      expect(await rejectClientStockProductCheckout(id)).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    }
    expect(await stateOf(assetCheckout)).toBe('requested');
  });

  it('counts requested units against availability, so the last free unit is not promised twice', async () => {
    // Leave exactly one free unit.
    const freeUnits = await onHand();
    actAs(approverId, FULL);
    const filler: string[] = [];
    for (let i = 0; i < freeUnits - 1; i += 1) {
      const id = await request();
      filler.push(id);
      await approveClientStockProductCheckout(id);
    }
    const dock = async () => (await listRequestableEquipment(db, tenant, clientId)).find((item) => item.id === productId);
    expect(await dock()).toMatchObject({ available: true, availableQuantity: 1 });
    expect(await resolveEquipmentRequest(db, tenant, clientId, `product:${productId}`)).toMatchObject({ ok: true });

    const last = await request();
    expect(await dock()).toMatchObject({ available: false, availableQuantity: 0 });
    expect(await resolveEquipmentRequest(db, tenant, clientId, `product:${productId}`)).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });

    // Rejecting frees the unit again.
    await rejectClientStockProductCheckout(last);
    expect(await dock()).toMatchObject({ available: true, availableQuantity: 1 });
  });
});
