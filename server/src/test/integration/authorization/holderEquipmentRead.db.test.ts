/**
 * Plan 2026-11-09-asset-checkout-parity — S18 (`getHolderEquipment` / F060, F061).
 *
 * Real-Postgres + real authorization kernel DB test for `getHolderEquipment`:
 * - Contact, MSP user, and client location holders return directly held assets,
 *   transitively held child assets (e.g. dock -> laptop -> contact), direct and
 *   asset-held license seats, accessories with quantity, and components installed
 *   into held assets (`item_kind='product'`, `holder_kind='asset'`, `asset_role='component'`).
 * - Closed, requested, and rejected checkouts are excluded across all item kinds.
 * - All display fields resolve to human-readable names (zero raw UUID leaks).
 * - Tenant isolation holds (other-tenant holders fail closed as `AssetActionError`).
 * - RBAC (`asset:read`, `contact:read`, `client:read`, `user:read` for non-self)
 *   and self-user read on `/msp/profile` without `user:read` work as specified.
 * - Record-level asset read authorization filters unauthorized assets and anything
 *   attached to them (child assets, asset-held license seats, installed components).
 * - Client-portal principals are rejected with `permissionError`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { checkIn, checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import type { HolderEquipmentResult } from '@alga-psa/types';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const state = vi.hoisted(() => ({
  knex: undefined as unknown as Knex,
  tenant: '',
  otherTenant: '',
  userId: '',
  otherUserId: '',
  userType: 'internal' as 'internal' | 'client',
  permissions: {
    'asset:read': true,
    'contact:read': true,
    'client:read': true,
    'user:read': true,
  } as Record<string, boolean>,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
      fn(
        { user_id: state.userId, tenant: state.tenant, user_type: state.userType },
        { tenant: state.tenant },
        ...args,
      ),
    hasPermission: async (_user: unknown, resource: string, action: string) =>
      state.permissions[`${resource}:${action}`] ?? true,
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: state.knex, tenant: state.tenant }),
    withTransaction: (db: Knex | Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      actual.withTransaction(db as Knex, callback),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { getHolderEquipment } from '../../../../../packages/assets/src/actions/holderEquipmentActions';

const dbFor = (tenant = state.tenant) => tenantDb(state.knex, tenant);

describe('getHolderEquipment — ledger read model, transitive holdings & authorization (S18)', () => {
  let authorizedClientId: string;
  let excludedClientId: string;
  let contactId: string;
  let locationId: string;
  let otherTenantContactId: string;
  let otherTenantUserId: string;
  let otherTenantLocationId: string;
  let stockLocationId: string;
  let accessoryServiceId: string;
  let backfilledProductServiceId: string;
  let componentServiceId: string;
  let licenseDirectId: string;
  let licenseOnAssetId: string;
  let licenseExcludedId: string;

  async function seedAsset(
    tenant: string,
    clientId: string,
    name: string,
    options?: { ownership?: 'client' | 'msp'; assetTag?: string },
  ): Promise<string> {
    const assetId = randomUUID();
    await insertTestAssets(state.knex, {
      tenant,
      asset_id: assetId,
      asset_type: 'workstation',
      client_id: clientId,
      asset_tag: options?.assetTag ?? `S18-${assetId.slice(0, 8)}`,
      name,
      serial_number: `SN-${assetId.slice(0, 8)}`,
      status: 'active',
      ownership: options?.ownership ?? 'client',
      location: '',
      location_id: null,
      contact_name_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    return assetId;
  }

  async function seedProduct(
    tenant: string,
    serviceName: string,
    assetRole: 'accessory' | 'component' | 'none' | null,
  ): Promise<string> {
    const serviceId = randomUUID();
    const existingType = await dbFor(tenant).table('service_types').first<{ id: string }>('id');
    const serviceTypeId = existingType?.id ?? randomUUID();
    if (!existingType) {
      await dbFor(tenant).table('service_types').insert({
        id: serviceTypeId,
        tenant,
        name: `S18 Product Type ${serviceId.slice(0, 6)}`,
        is_active: true,
        order_number: 900,
      });
    }
    await dbFor(tenant).table('service_catalog').insert({
      service_id: serviceId,
      tenant,
      service_name: serviceName,
      description: 'S18 test product',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      default_rate: 1000,
      unit_of_measure: 'each',
    });
    if (assetRole !== null) {
      await dbFor(tenant).table('product_inventory_settings').insert({
        tenant,
        service_id: serviceId,
        track_stock: true,
        is_serialized: false,
        asset_role: assetRole,
      });
    }
    return serviceId;
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    state.knex = knexLib({
      client: 'pg',
      connection: getInventoryTestDatabaseConnection(),
      pool: { min: 1, max: 4 },
    });

    state.tenant = await createInventoryTestTenant(state.knex);
    state.otherTenant = await createInventoryTestTenant(state.knex);

    state.userId = randomUUID();
    state.otherUserId = randomUUID();
    await dbFor().table('users').insert([
      {
        tenant: state.tenant,
        user_id: state.userId,
        username: `s18-reader-${state.userId.slice(0, 8)}`,
        email: `s18-reader-${state.userId.slice(0, 8)}@example.invalid`,
        hashed_password: 'not-a-login-credential',
        user_type: 'internal',
        is_inactive: false,
        first_name: 'Elena',
        last_name: 'Reader',
      },
      {
        tenant: state.tenant,
        user_id: state.otherUserId,
        username: `s18-peer-${state.otherUserId.slice(0, 8)}`,
        email: `s18-peer-${state.otherUserId.slice(0, 8)}@example.invalid`,
        hashed_password: 'not-a-login-credential',
        user_type: 'internal',
        is_inactive: false,
        first_name: 'Marcus',
        last_name: 'Technician',
      },
    ]);

    const firstClient = await dbFor().table('clients').first<{ client_id: string }>('client_id');
    authorizedClientId = firstClient!.client_id;

    excludedClientId = randomUUID();
    await dbFor().table('clients').insert({
      tenant: state.tenant,
      client_id: excludedClientId,
      client_name: 'Restricted Vault Corp',
    });

    contactId = randomUUID();
    await dbFor().table('contacts').insert({
      tenant: state.tenant,
      contact_name_id: contactId,
      client_id: authorizedClientId,
      full_name: 'Hannah Holder',
      contact_kind: 'person',
      email: 'hannah.holder@example.invalid',
    });

    locationId = randomUUID();
    await dbFor().table('client_locations').insert({
      tenant: state.tenant,
      location_id: locationId,
      client_id: authorizedClientId,
      location_name: 'Boardroom West',
      address_line1: '500 Pine St',
      city: 'Seattle',
      state_province: 'WA',
      postal_code: '98101',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });

    // Other-tenant fixtures for cross-tenant fail-closed checks
    const otherClient = await dbFor(state.otherTenant).table('clients').first<{ client_id: string }>('client_id');
    otherTenantContactId = randomUUID();
    await dbFor(state.otherTenant).table('contacts').insert({
      tenant: state.otherTenant,
      contact_name_id: otherTenantContactId,
      client_id: otherClient!.client_id,
      full_name: 'Other Tenant Contact',
      contact_kind: 'person',
      email: 'other-contact@example.invalid',
    });
    otherTenantUserId = randomUUID();
    await dbFor(state.otherTenant).table('users').insert({
      tenant: state.otherTenant,
      user_id: otherTenantUserId,
      username: `s18-other-${otherTenantUserId.slice(0, 8)}`,
      email: `s18-other-${otherTenantUserId.slice(0, 8)}@example.invalid`,
      hashed_password: 'not-a-login-credential',
      user_type: 'internal',
      is_inactive: false,
      first_name: 'Other',
      last_name: 'Staff',
    });
    otherTenantLocationId = randomUUID();
    await dbFor(state.otherTenant).table('client_locations').insert({
      tenant: state.otherTenant,
      location_id: otherTenantLocationId,
      client_id: otherClient!.client_id,
      location_name: 'Other Tenant Office',
      address_line1: '999 Remote Ave',
      city: 'Portland',
      country_code: 'US',
      country_name: 'United States',
      is_active: true,
    });

    // Stock location + products (accessory, backfilled null-role product, component)
    stockLocationId = randomUUID();
    await dbFor().table('stock_locations').insert({
      tenant: state.tenant,
      location_id: stockLocationId,
      name: 'HQ Spare Cage',
      location_type: 'warehouse',
      is_default: false,
      is_active: true,
    });

    accessoryServiceId = await seedProduct(state.tenant, 'USB-C Mechanical Keyboard', 'accessory');
    backfilledProductServiceId = await seedProduct(state.tenant, 'Legacy Loaner Mouse', null);
    componentServiceId = await seedProduct(state.tenant, '32GB DDR5 RAM Module', 'component');

    // Software licenses
    licenseDirectId = randomUUID();
    licenseOnAssetId = randomUUID();
    licenseExcludedId = randomUUID();
    await dbFor().table('software_licenses').insert([
      {
        tenant: state.tenant,
        license_id: licenseDirectId,
        name: 'Microsoft 365 Business Premium',
        client_id: authorizedClientId,
        manufacturer: 'Microsoft',
        seats: 25,
        expiration_date: '2027-06-30T00:00:00.000Z',
      },
      {
        tenant: state.tenant,
        license_id: licenseOnAssetId,
        name: 'Adobe Acrobat Pro',
        client_id: authorizedClientId,
        manufacturer: 'Adobe',
        seats: 10,
        expiration_date: '2027-09-15T00:00:00.000Z',
      },
      {
        tenant: state.tenant,
        license_id: licenseExcludedId,
        name: 'Secret Vault Suite',
        client_id: excludedClientId,
        manufacturer: 'VaultCo',
        seats: 5,
      },
    ]);

    // Narrow asset read scope to authorizedClientId only (leave contact/client open to prove
    // asset-level record authorization filters unauthorized assets and everything attached to them)
    const bundleId = randomUUID();
    const revisionId = randomUUID();
    await dbFor().table('authorization_bundles').insert({
      tenant: state.tenant,
      bundle_id: bundleId,
      bundle_key: `holder-equipment-s18-${bundleId.slice(0, 8)}`,
      name: 'S18 Scoped Asset Reader',
      is_system: false,
      status: 'active',
    });
    await dbFor().table('authorization_bundle_revisions').insert({
      tenant: state.tenant,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
    });
    await dbFor().table('authorization_bundles')
      .where({ bundle_id: bundleId })
      .update({ published_revision_id: revisionId });
    await dbFor().table('authorization_bundle_rules').insert({
      tenant: state.tenant,
      bundle_id: bundleId,
      revision_id: revisionId,
      resource_type: 'asset',
      action: 'read',
      template_key: 'selected_clients',
      effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: [authorizedClientId] }),
      position: 0,
    });
    await dbFor().table('authorization_bundle_assignments').insert({
      tenant: state.tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: state.userId,
      status: 'active',
    });
  }, 180_000);

  beforeEach(() => {
    state.userType = 'internal';
    state.permissions = {
      'asset:read': true,
      'contact:read': true,
      'client:read': true,
      'user:read': true,
    };
  });

  afterAll(async () => {
    await state.knex?.destroy();
  }, 180_000);

  it('returns direct & transitive assets, direct & asset-held license seats, accessories, and components for a contact while excluding non-open rows and unauthorized assets', async () => {
    const laptopId = await seedAsset(state.tenant, authorizedClientId, 'ThinkPad X1 Carbon', { assetTag: 'LAP-101' });
    const dockId = await seedAsset(state.tenant, authorizedClientId, 'Thunderbolt 4 Dock', { assetTag: 'DCK-202' });
    const closedAssetId = await seedAsset(state.tenant, authorizedClientId, 'Returned Monitor', { assetTag: 'MON-303' });
    const requestedAssetId = await seedAsset(state.tenant, authorizedClientId, 'Pending Request Laptop', { assetTag: 'REQ-404' });

    // Unauthorized asset (excluded client, MSP-owned so a checkout to this contact is valid)
    const unauthorizedParentId = await seedAsset(state.tenant, excludedClientId, 'Restricted Server', {
      ownership: 'msp',
      assetTag: 'SEC-901',
    });
    const unauthorizedChildId = await seedAsset(state.tenant, excludedClientId, 'Restricted Attached Drive', {
      ownership: 'msp',
      assetTag: 'SEC-902',
    });

    // 1. Direct open checkout: laptop -> contact (overdue)
    await checkOut(
      state.knex,
      state.tenant,
      { kind: 'asset', id: laptopId },
      { kind: 'contact', id: contactId },
      {
        actorUserId: state.userId,
        checkedOutAt: '2026-01-10T10:00:00.000Z',
        expectedCheckinAt: '2026-02-01T00:00:00.000Z',
        note: 'Primary work laptop',
      },
    );

    // 2. Transitive open checkout: dock -> laptop
    await checkOut(
      state.knex,
      state.tenant,
      { kind: 'asset', id: dockId },
      { kind: 'asset', id: laptopId },
      {
        actorUserId: state.userId,
        checkedOutAt: '2026-01-11T10:00:00.000Z',
      },
    );

    // 3. Closed checkout (must be excluded)
    const closedCo = await checkOut(
      state.knex,
      state.tenant,
      { kind: 'asset', id: closedAssetId },
      { kind: 'contact', id: contactId },
      { actorUserId: state.userId },
    );
    await checkIn(state.knex, state.tenant, closedCo.checkout.checkout_id, { actorUserId: state.userId });

    // 4. Requested and rejected checkouts (must be excluded)
    await dbFor().table('checkouts').insert([
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'asset',
        item_id: requestedAssetId,
        quantity: 1,
        holder_kind: 'contact',
        holder_id: contactId,
        client_id: authorizedClientId,
        source: 'request',
        state: 'requested',
      },
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'license',
        item_id: licenseDirectId,
        quantity: 1,
        holder_kind: 'contact',
        holder_id: contactId,
        client_id: authorizedClientId,
        source: 'request',
        state: 'rejected',
      },
    ]);

    // 5. Unauthorized parent asset -> contact, plus child asset, license seat, and component attached to it
    await checkOut(
      state.knex,
      state.tenant,
      { kind: 'asset', id: unauthorizedParentId },
      { kind: 'contact', id: contactId },
      { actorUserId: state.userId },
    );
    await checkOut(
      state.knex,
      state.tenant,
      { kind: 'asset', id: unauthorizedChildId },
      { kind: 'asset', id: unauthorizedParentId },
      { actorUserId: state.userId },
    );
    await dbFor().table('checkouts').insert([
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'license',
        item_id: licenseExcludedId,
        quantity: 1,
        holder_kind: 'asset',
        holder_id: unauthorizedParentId,
        client_id: excludedClientId,
        source: 'manual',
        state: 'open',
      },
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'product',
        item_id: componentServiceId,
        quantity: 4,
        holder_kind: 'asset',
        holder_id: unauthorizedParentId,
        client_id: excludedClientId,
        origin_stock_location_id: stockLocationId,
        source: 'manual',
        state: 'open',
      },
    ]);

    // 6. Direct license seat -> contact, plus license seat -> laptop (held via asset)
    await dbFor().table('checkouts').insert([
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'license',
        item_id: licenseDirectId,
        quantity: 1,
        holder_kind: 'contact',
        holder_id: contactId,
        client_id: authorizedClientId,
        source: 'manual',
        state: 'open',
      },
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'license',
        item_id: licenseOnAssetId,
        quantity: 1,
        holder_kind: 'asset',
        holder_id: laptopId,
        client_id: authorizedClientId,
        source: 'manual',
        state: 'open',
      },
    ]);

    // 7. Open accessory product checkout (qty 2) + backfilled null-role product checkout (qty 1)
    await dbFor().table('checkouts').insert([
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'product',
        item_id: accessoryServiceId,
        quantity: 2,
        holder_kind: 'contact',
        holder_id: contactId,
        client_id: authorizedClientId,
        origin_stock_location_id: stockLocationId,
        source: 'manual',
        state: 'open',
      },
      {
        tenant: state.tenant,
        checkout_id: randomUUID(),
        item_kind: 'product',
        item_id: backfilledProductServiceId,
        quantity: 1,
        holder_kind: 'contact',
        holder_id: contactId,
        client_id: authorizedClientId,
        source: 'system',
        state: 'open',
      },
    ]);

    // 8. Component installed into the authorized held laptop (qty 2)
    await dbFor().table('checkouts').insert({
      tenant: state.tenant,
      checkout_id: randomUUID(),
      item_kind: 'product',
      item_id: componentServiceId,
      quantity: 2,
      holder_kind: 'asset',
      holder_id: laptopId,
      client_id: authorizedClientId,
      origin_stock_location_id: stockLocationId,
      source: 'manual',
      state: 'open',
    });

    const result = await getHolderEquipment('contact', contactId);
    expect(result).not.toHaveProperty('actionError');
    expect(result).not.toHaveProperty('permissionError');

    const data = result as HolderEquipmentResult;
    expect(data.holder).toMatchObject({
      holder_kind: 'contact',
      holder_id: contactId,
      holder_name: 'Hannah Holder',
      email: 'hannah.holder@example.invalid',
      client_id: authorizedClientId,
    });
    expect(data.holder.client_name).toBeTruthy();

    // Assets: only the 2 authorized open assets (direct laptop + transitive dock)
    expect(data.assets).toHaveLength(2);
    expect(data.assets.map((a) => a.asset_name)).toEqual([
      'ThinkPad X1 Carbon',
      'Thunderbolt 4 Dock',
    ]);
    expect(data.assets[0]).toMatchObject({
      asset_id: laptopId,
      asset_tag: 'LAP-101',
      is_overdue: true,
      checkout_note: 'Primary work laptop',
      held_via_asset_id: null,
      held_via_asset_name: null,
    });
    expect(data.assets[1]).toMatchObject({
      asset_id: dockId,
      asset_tag: 'DCK-202',
      held_via_asset_id: laptopId,
      held_via_asset_name: 'ThinkPad X1 Carbon',
    });

    // License seats: direct + via authorized laptop (excluded asset's license is filtered out!)
    expect(data.license_seats).toHaveLength(2);
    expect(data.license_seats).toEqual(expect.arrayContaining([
      expect.objectContaining({
        license_name: 'Microsoft 365 Business Premium',
        manufacturer: 'Microsoft',
        held_via_asset_id: null,
        held_via_asset_name: null,
      }),
      expect.objectContaining({
        license_name: 'Adobe Acrobat Pro',
        manufacturer: 'Adobe',
        held_via_asset_id: laptopId,
        held_via_asset_name: 'ThinkPad X1 Carbon',
      }),
    ]));

    // Accessories: USB-C Mechanical Keyboard (qty 2) + Legacy Loaner Mouse (qty 1)
    expect(data.accessories).toHaveLength(2);
    expect(data.accessories).toEqual(expect.arrayContaining([
      expect.objectContaining({
        product_name: 'USB-C Mechanical Keyboard',
        quantity: 2,
        origin_stock_location_name: 'HQ Spare Cage',
      }),
      expect.objectContaining({
        product_name: 'Legacy Loaner Mouse',
        quantity: 1,
        origin_stock_location_name: null,
      }),
    ]));

    // Components: ONLY the 2x 32GB DDR5 RAM Module on the authorized laptop (not the 4x on unauthorizedParentId!)
    expect(data.components).toHaveLength(1);
    expect(data.components[0]).toMatchObject({
      product_name: '32GB DDR5 RAM Module',
      quantity: 2,
      parent_asset_id: laptopId,
      parent_asset_name: 'ThinkPad X1 Carbon',
      parent_asset_tag: 'LAP-101',
    });

    expect(data.summary).toEqual({
      asset_count: 2,
      license_seat_count: 2,
      accessory_line_count: 2,
      accessory_quantity_total: 3,
      component_line_count: 1,
      component_quantity_total: 2,
    });

    // Zero raw UUID leaks in display fields
    const displayStrings = [
      data.holder.holder_name,
      data.holder.client_name ?? '',
      ...data.assets.flatMap((a) => [a.asset_name, a.held_via_asset_name ?? '', a.client_name ?? '']),
      ...data.license_seats.flatMap((l) => [l.license_name, l.held_via_asset_name ?? '']),
      ...data.accessories.flatMap((a) => [a.product_name, a.origin_stock_location_name ?? '']),
      ...data.components.flatMap((c) => [c.product_name, c.parent_asset_name, c.origin_stock_location_name ?? '']),
    ];
    for (const value of displayStrings) {
      expect(value).not.toMatch(UUID_REGEX);
    }
  });

  it('returns equipment for an MSP user (self allowed without user:read; other user requires user:read)', async () => {
    const userLoanerId = await seedAsset(state.tenant, authorizedClientId, 'MSP Loaner MacBook', {
      assetTag: 'USR-501',
    });

    await checkOut(
      state.knex,
      state.tenant,
      { kind: 'asset', id: userLoanerId },
      { kind: 'user', id: state.userId },
      { actorUserId: state.userId },
    );
    await dbFor().table('checkouts').insert({
      tenant: state.tenant,
      checkout_id: randomUUID(),
      item_kind: 'product',
      item_id: accessoryServiceId,
      quantity: 1,
      holder_kind: 'user',
      holder_id: state.userId,
      client_id: authorizedClientId,
      origin_stock_location_id: stockLocationId,
      source: 'manual',
      state: 'open',
    });

    // Self-read on /msp/profile succeeds WITHOUT user:read
    state.permissions['user:read'] = false;
    const selfResult = await getHolderEquipment('user', state.userId);
    expect(selfResult).not.toHaveProperty('permissionError');
    expect(selfResult).not.toHaveProperty('actionError');

    const selfData = selfResult as HolderEquipmentResult;
    expect(selfData.holder).toMatchObject({
      holder_kind: 'user',
      holder_id: state.userId,
      holder_name: 'Elena Reader',
    });
    expect(selfData.assets.map((a) => a.asset_name)).toContain('MSP Loaner MacBook');
    expect(selfData.accessories.map((a) => a.product_name)).toContain('USB-C Mechanical Keyboard');

    // Reading ANOTHER MSP user without user:read is denied
    const peerDenied = await getHolderEquipment('user', state.otherUserId);
    expect(peerDenied).toHaveProperty('permissionError');

    // With user:read granted, reading another MSP user succeeds
    state.permissions['user:read'] = true;
    const peerAllowed = await getHolderEquipment('user', state.otherUserId);
    expect(peerAllowed).not.toHaveProperty('permissionError');
    expect((peerAllowed as HolderEquipmentResult).holder.holder_name).toBe('Marcus Technician');
  });

  it('returns equipment for a client location and resolves formatted address', async () => {
    const displayId = await seedAsset(state.tenant, authorizedClientId, '75-inch Conference Display', {
      assetTag: 'LOC-601',
    });

    await checkOut(
      state.knex,
      state.tenant,
      { kind: 'asset', id: displayId },
      { kind: 'location', id: locationId },
      { actorUserId: state.userId },
    );
    await dbFor().table('checkouts').insert({
      tenant: state.tenant,
      checkout_id: randomUUID(),
      item_kind: 'product',
      item_id: componentServiceId,
      quantity: 1,
      holder_kind: 'asset',
      holder_id: displayId,
      client_id: authorizedClientId,
      source: 'manual',
      state: 'open',
    });

    const result = await getHolderEquipment('location', locationId);
    expect(result).not.toHaveProperty('actionError');
    expect(result).not.toHaveProperty('permissionError');

    const data = result as HolderEquipmentResult;
    expect(data.holder).toMatchObject({
      holder_kind: 'location',
      holder_id: locationId,
      holder_name: 'Boardroom West',
      client_id: authorizedClientId,
    });
    expect(data.holder.location_address).toContain('500 Pine St');
    expect(data.holder.location_address).toContain('Seattle');
    expect(data.assets.map((a) => a.asset_name)).toEqual(['75-inch Conference Display']);
    expect(data.components).toHaveLength(1);
    expect(data.components[0].parent_asset_name).toBe('75-inch Conference Display');

    // Without client:read, location equipment is refused
    state.permissions['client:read'] = false;
    const denied = await getHolderEquipment('location', locationId);
    expect(denied).toHaveProperty('permissionError');
  });

  it('enforces RBAC asset:read, rejects client-portal principals, and isolates tenants', async () => {
    // Missing asset:read
    state.permissions['asset:read'] = false;
    expect(await getHolderEquipment('contact', contactId)).toHaveProperty('permissionError');

    // Client-portal principal rejected even with permissions
    state.permissions['asset:read'] = true;
    state.userType = 'client';
    expect(await getHolderEquipment('contact', contactId)).toHaveProperty('permissionError');
    expect(await getHolderEquipment('user', state.userId)).toHaveProperty('permissionError');
    expect(await getHolderEquipment('location', locationId)).toHaveProperty('permissionError');

    // Tenant isolation: other tenant holders fail closed as not found
    state.userType = 'internal';
    expect(await getHolderEquipment('contact', otherTenantContactId)).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
    expect(await getHolderEquipment('user', otherTenantUserId)).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
    expect(await getHolderEquipment('location', otherTenantLocationId)).toMatchObject({
      actionError: expect.stringMatching(/not found/i),
    });
  });
});
