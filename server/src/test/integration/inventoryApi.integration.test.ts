import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';

import { getUserWithRoles, tenantDb, withTransaction } from '@alga-psa/db';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { openVendorBillsAging, setVendorBillStatus } from '@alga-psa/inventory/actions/vendorBillActions';
import { setVendorBillStatusCore } from '@alga-psa/inventory/lib/vendorBills';
import {
  clearVendorBillAutoExporterForTest,
  registerVendorBillAutoExporter,
} from '@alga-psa/inventory/lib/vendorBillAutoExport';
import { registerInventoryActions } from '@alga-psa/shared/workflow/runtime/actions/businessOperations/inventory';
import { getActionRegistryV2 } from '@alga-psa/shared/workflow/runtime/registries/actionRegistry';
import { publishBuiltWorkflowPayload } from '@alga-psa/event-bus/publishers';
import type { PurchaseOrderApiRow } from '../../lib/api/services/InventoryService';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};

type Fixture = {
  tenantId: string;
  userId: string;
  vendorId: string;
  algadeskTenantId: string;
  apiKey: string;
  deniedApiKey: string;
  algadeskApiKey: string;
  serializedServiceId: string;
  stockedServiceId: string;
  warehouseId: string;
  scopedVanId: string;
  transferDestinationId: string;
  poId: string;
  poLineId: string;
  transferId: string;
};

let db: Knex;
let ApiInventoryController: typeof import('../../lib/api/controllers/ApiInventoryController').ApiInventoryController;
const cleanupTenants = new Set<string>();

function hasColumn(table: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[table] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function tenantRows() {
  return tenantDb(db, '__inventory_api_test_fixture__')
    .unscoped('tenants', 'inventory API integration fixture creates and removes tenants');
}

function schemaTable(name: string) {
  return tenantDb(db, '__inventory_api_test_schema__')
    .unscoped(name, 'inventory API integration reads schema metadata');
}

function tenantInsert(tenant: string, name: string, productCode: 'psa' | 'algadesk') {
  return {
    tenant,
    ...(hasColumn('tenants', 'company_name') ? { company_name: name } : { client_name: name }),
    email: `${tenant}@example.com`,
    ...(hasColumn('tenants', 'product_code') ? { product_code: productCode } : {}),
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  };
}

function userInsert(tenant: string, userId: string, username: string) {
  return {
    tenant,
    user_id: userId,
    username,
    hashed_password: 'not-used',
    first_name: 'Inventory',
    last_name: 'Tester',
    ...(hasColumn('users', 'role') ? { role: 'admin' } : {}),
    ...(hasColumn('users', 'email') ? { email: `${username}@example.com` } : {}),
    ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  };
}

function apiKeyInsert(tenant: string, userId: string, plainText: string) {
  return {
    tenant,
    api_key_id: randomUUID(),
    user_id: userId,
    api_key: createHash('sha256').update(plainText).digest('hex'),
    description: 'Inventory API integration key',
    active: true,
    ...(hasColumn('api_keys', 'usage_count') ? { usage_count: 0 } : {}),
    ...(hasColumn('api_keys', 'usage_limit') ? { usage_limit: null } : {}),
    ...(hasColumn('api_keys', 'last_used_at') ? { last_used_at: null } : {}),
    ...(hasColumn('api_keys', 'expires_at') ? { expires_at: null } : {}),
    ...(hasColumn('api_keys', 'purpose') ? { purpose: 'integration_test' } : {}),
    ...(hasColumn('api_keys', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('api_keys', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  };
}

async function grantPermissions(
  tenant: string,
  userId: string,
  definitions: Array<[string, string]>,
): Promise<void> {
  const roleId = randomUUID();
  await table(tenant, 'roles').insert({
    tenant,
    role_id: roleId,
    role_name: `Inventory API ${roleId.slice(0, 8)}`,
    description: 'Inventory API integration role',
    ...(hasColumn('roles', 'msp') ? { msp: true } : {}),
    ...(hasColumn('roles', 'client') ? { client: false } : {}),
    ...(hasColumn('roles', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('roles', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });
  await table(tenant, 'user_roles').insert({
    tenant,
    user_id: userId,
    role_id: roleId,
    ...(hasColumn('user_roles', 'created_at') ? { created_at: db.fn.now() } : {}),
  });
  const permissions = definitions.map(([resource, action]) => ({
    tenant,
    permission_id: randomUUID(),
    resource,
    action,
    ...(hasColumn('permissions', 'msp') ? { msp: true } : {}),
    ...(hasColumn('permissions', 'client') ? { client: false } : {}),
    ...(hasColumn('permissions', 'description') ? { description: `${action} ${resource}` } : {}),
    ...(hasColumn('permissions', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('permissions', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  }));
  await table(tenant, 'permissions').insert(permissions);
  await table(tenant, 'role_permissions').insert(permissions.map((permission) => ({
    tenant,
    role_id: roleId,
    permission_id: permission.permission_id,
    ...(hasColumn('role_permissions', 'created_at') ? { created_at: db.fn.now() } : {}),
  })));
}

async function seedFixture(): Promise<Fixture> {
  const tenantId = randomUUID();
  const algadeskTenantId = randomUUID();
  cleanupTenants.add(tenantId);
  cleanupTenants.add(algadeskTenantId);
  await tenantRows().insert([
    tenantInsert(tenantId, 'Inventory API PSA', 'psa'),
    tenantInsert(algadeskTenantId, 'Inventory API AlgaDesk', 'algadesk'),
  ]);

  const userId = randomUUID();
  const deniedUserId = randomUUID();
  const vanOwnerId = randomUUID();
  const algadeskUserId = randomUUID();
  await table(tenantId, 'users').insert([
    userInsert(tenantId, userId, `inventory-${tenantId.slice(0, 8)}`),
    userInsert(tenantId, deniedUserId, `inventory-denied-${tenantId.slice(0, 8)}`),
    userInsert(tenantId, vanOwnerId, `inventory-van-${tenantId.slice(0, 8)}`),
  ]);
  await table(algadeskTenantId, 'users').insert(
    userInsert(algadeskTenantId, algadeskUserId, `inventory-algadesk-${algadeskTenantId.slice(0, 8)}`),
  );

  await grantPermissions(tenantId, userId, [
    ['inventory', 'read'],
    ['inventory', 'create'],
    ['inventory', 'update'],
    ['cycle_count', 'read'],
    ['cycle_count', 'create'],
    ['cycle_count', 'update'],
    ['purchase_order', 'read'],
    ['purchase_order', 'create'],
    ['purchase_order', 'delete'],
    ['purchase_order', 'update'],
    ['vendor_bill', 'read'],
    ['vendor_bill', 'create'],
    ['vendor_bill', 'update'],
    ['stock_transfer', 'read'],
    ['stock_transfer', 'update'],
  ]);
  await grantPermissions(algadeskTenantId, algadeskUserId, [['inventory', 'read']]);

  const apiKey = `inventory-${randomUUID()}`;
  const deniedApiKey = `inventory-denied-${randomUUID()}`;
  const algadeskApiKey = `inventory-algadesk-${randomUUID()}`;
  await table(tenantId, 'api_keys').insert([
    apiKeyInsert(tenantId, userId, apiKey),
    apiKeyInsert(tenantId, deniedUserId, deniedApiKey),
  ]);
  await table(algadeskTenantId, 'api_keys').insert(
    apiKeyInsert(algadeskTenantId, algadeskUserId, algadeskApiKey),
  );

  const serviceTypeId = randomUUID();
  await table(tenantId, 'service_types').insert({
    tenant: tenantId,
    id: serviceTypeId,
    name: `Inventory ${serviceTypeId.slice(0, 8)}`,
    order_number: 1,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  const serializedServiceId = randomUUID();
  const stockedServiceId = randomUUID();
  await table(tenantId, 'service_catalog').insert([
    {
      tenant: tenantId,
      service_id: serializedServiceId,
      service_name: 'Serialized Router',
      description: 'Serialized inventory fixture',
      custom_service_type_id: serviceTypeId,
      billing_method: 'usage',
      default_rate: 25000,
      unit_of_measure: 'each',
      category_id: null,
      tax_rate_id: null,
      item_kind: 'product',
      is_active: true,
      sku: `SER-${serializedServiceId.slice(0, 8)}`,
      barcode: '0036000291452',
      cost: 15000,
      cost_currency: 'USD',
    },
    {
      tenant: tenantId,
      service_id: stockedServiceId,
      service_name: 'Patch Cable',
      description: 'Non-serialized inventory fixture',
      custom_service_type_id: serviceTypeId,
      billing_method: 'usage',
      default_rate: 500,
      unit_of_measure: 'each',
      category_id: null,
      tax_rate_id: null,
      item_kind: 'product',
      is_active: true,
      sku: `STK-${stockedServiceId.slice(0, 8)}`,
      barcode: null,
      cost: 200,
      cost_currency: 'USD',
    },
  ]);

  const warehouseId = randomUUID();
  const scopedVanId = randomUUID();
  const transferDestinationId = randomUUID();
  await table(tenantId, 'stock_locations').insert([
    { tenant: tenantId, location_id: warehouseId, name: 'Main Warehouse', location_type: 'warehouse', is_default: true, is_active: true },
    { tenant: tenantId, location_id: scopedVanId, name: 'Scoped Van', location_type: 'van', assigned_user_id: vanOwnerId, is_default: false, is_active: true },
    { tenant: tenantId, location_id: transferDestinationId, name: 'Branch Warehouse', location_type: 'warehouse', is_default: false, is_active: true },
  ]);
  await table(tenantId, 'product_inventory_settings').insert([
    {
      tenant: tenantId,
      service_id: serializedServiceId,
      track_stock: true,
      is_serialized: true,
      is_kit: false,
      creates_asset_on_delivery: false,
      average_cost: 15000,
      cost_currency: 'USD',
      default_location_id: warehouseId,
    },
    {
      tenant: tenantId,
      service_id: stockedServiceId,
      track_stock: true,
      is_serialized: false,
      is_kit: false,
      creates_asset_on_delivery: false,
      average_cost: 200,
      cost_currency: 'USD',
      reorder_point: 2,
      default_location_id: warehouseId,
    },
  ]);
  await table(tenantId, 'stock_levels').insert([
    { tenant: tenantId, service_id: serializedServiceId, location_id: warehouseId, quantity_on_hand: 0, reserved_quantity: 0, held_quantity: 0 },
    { tenant: tenantId, service_id: stockedServiceId, location_id: warehouseId, quantity_on_hand: 5, reserved_quantity: 0, held_quantity: 0 },
    { tenant: tenantId, service_id: stockedServiceId, location_id: scopedVanId, quantity_on_hand: 0, reserved_quantity: 0, held_quantity: 0 },
    { tenant: tenantId, service_id: stockedServiceId, location_id: transferDestinationId, quantity_on_hand: 0, reserved_quantity: 0, held_quantity: 0 },
  ]);

  const vendorId = randomUUID();
  await table(tenantId, 'vendors').insert({
    tenant: tenantId,
    vendor_id: vendorId,
    vendor_name: 'Inventory Test Vendor',
    is_active: true,
  });
  await table(tenantId, 'default_billing_settings').insert({ tenant: tenantId, default_currency_code: 'CAD' });
  await table(tenantId, 'vendor_products').insert([
    { tenant: tenantId, vendor_id: vendorId, service_id: stockedServiceId, unit_cost: 125, cost_currency: 'USD', vendor_sku: 'V-CABLE' },
    { tenant: tenantId, vendor_id: vendorId, service_id: serializedServiceId, unit_cost: 9999, cost_currency: 'USD', vendor_sku: 'V-SWITCH' },
  ]);
  const poId = randomUUID();
  const poLineId = randomUUID();
  await table(tenantId, 'purchase_orders').insert({
    tenant: tenantId,
    po_id: poId,
    po_number: `PO-${poId.slice(0, 8)}`,
    vendor_id: vendorId,
    status: 'open',
    ship_to_location_id: warehouseId,
    currency_code: 'USD',
    is_drop_ship: false,
    created_by: userId,
  });
  await table(tenantId, 'purchase_order_lines').insert({
    tenant: tenantId,
    po_line_id: poLineId,
    po_id: poId,
    service_id: stockedServiceId,
    quantity_ordered: 2,
    quantity_received: 0,
    unit_cost: 180,
    cost_currency: 'USD',
  });

  const transferId = randomUUID();
  await table(tenantId, 'stock_transfers').insert({
    tenant: tenantId,
    transfer_id: transferId,
    from_location_id: warehouseId,
    to_location_id: transferDestinationId,
    status: 'dispatched',
    dispatched_by: userId,
    dispatched_at: db.fn.now(),
  });
  await table(tenantId, 'stock_transfer_lines').insert({
    tenant: tenantId,
    transfer_id: transferId,
    service_id: stockedServiceId,
    quantity: 1,
  });

  return {
    tenantId,
    userId,
    vendorId,
    algadeskTenantId,
    apiKey,
    deniedApiKey,
    algadeskApiKey,
    serializedServiceId,
    stockedServiceId,
    warehouseId,
    scopedVanId,
    transferDestinationId,
    poId,
    poLineId,
    transferId,
  };
}

function request(
  fixture: Pick<Fixture, 'tenantId' | 'apiKey'>,
  path: string,
  init: { method?: string; body?: Record<string, unknown> } = {},
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'x-api-key': fixture.apiKey,
      'x-tenant-id': fixture.tenantId,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
}

function withParams(req: NextRequest, params: Record<string, string>): NextRequest {
  (req as any).params = Promise.resolve(params);
  return req;
}

const poCollection = '/api/v1/inventory/purchase-orders';

async function poRequest(
  fixture: Fixture,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  poId?: string,
  operation?: 'lines' | 'submit' | 'cancel',
  body?: Record<string, unknown>,
  lineId?: string,
): Promise<Response> {
  const path = [poCollection, poId, operation, lineId].filter(Boolean).join('/');
  const req = request(fixture, path, { method, body });
  if (!poId) {
    const { POST } = await import('../../app/api/v1/inventory/purchase-orders/route');
    return POST(req);
  }
  const context = { params: Promise.resolve({ poId }) };
  if (lineId) {
    const route = await import('../../app/api/v1/inventory/purchase-orders/[poId]/lines/[lineId]/route');
    const handler = method === 'PUT' ? route.PUT : route.DELETE;
    return handler(req, { params: Promise.resolve({ poId, lineId }) });
  }
  switch (operation) {
    case 'lines': {
      const { POST } = await import('../../app/api/v1/inventory/purchase-orders/[poId]/lines/route');
      return POST(req, context);
    }
    case 'submit': {
      const { POST } = await import('../../app/api/v1/inventory/purchase-orders/[poId]/submit/route');
      return POST(req, context);
    }
    case 'cancel': {
      const { POST } = await import('../../app/api/v1/inventory/purchase-orders/[poId]/cancel/route');
      return POST(req, context);
    }
    default: {
      const { GET, DELETE } = await import('../../app/api/v1/inventory/purchase-orders/[poId]/route');
      return method === 'GET' ? GET(req, context) : DELETE(req, context);
    }
  }
}

async function orderResponse(response: Response, status: number): Promise<PurchaseOrderApiRow> {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body.data;
}

async function createDraft(fixture: Fixture, input: Record<string, unknown>) {
  return orderResponse(await poRequest(fixture, 'POST', undefined, undefined, {
    vendor_id: fixture.vendorId, ...input,
  }), 201);
}

async function expectPoDetails(fixture: Fixture, order: PurchaseOrderApiRow) {
  expect(await orderResponse(await poRequest(fixture, 'GET', order.po_id), 200)).toEqual(order);
}

async function expectLineTotal(fixture: Fixture, poId: string, count: number, total: number) {
  const lines = await table(fixture.tenantId, 'purchase_order_lines').where({ po_id: poId });
  expect(lines).toHaveLength(count);
  expect(lines.reduce((sum, line) => sum + Number(line.unit_cost) * Number(line.quantity_ordered), 0)).toBe(total);
}

// Best-effort: stock_movements is an append-only ledger (trg_stock_movements_immutable)
// that app_user can't delete from or disable, and its rows FK-pin tenants/users/
// stock_locations. DB is recreated per run with fresh UUIDs, so the residue is inert.
async function cleanupTenant(tenant: string): Promise<void> {
  const safeDelete = async (name: string) => table(tenant, name).del().catch(() => undefined);
  for (const name of [
    'authorization_bundle_assignments',
    'authorization_bundle_rules',
    'authorization_bundle_revisions',
    'authorization_bundles',
    'asset_associations',
    'assets',
    'clients',
    'stock_movements',
    'stock_units',
    'count_lines',
    'count_sessions',
    'stock_transfer_lines',
    'stock_transfers',
    'vendor_bill_lines',
    'vendor_bills',
    'purchase_order_lines',
    'purchase_orders',
    'stock_levels',
    'product_inventory_settings',
    'vendor_products',
    'vendors',
    'default_billing_settings',
    'next_number',
    'stock_locations',
    'service_prices',
    'service_catalog',
    'service_types',
    'api_keys',
    'role_permissions',
    'user_roles',
    'permissions',
    'roles',
    'audit_logs',
    'workflow_runs',
    'workflow_definitions',
    'users',
  ]) {
    await safeDelete(name);
  }
  await tenantRows().where({ tenant }).del().catch(() => undefined);
}

type AssetLookupFixture = {
  fixture: Fixture;
  /** Has inventory:read and asset:read, narrowed by a bundle to clientA only. */
  narrowedApiKey: string;
  /** Has inventory:read and asset:read with no narrowing. */
  fullApiKey: string;
  clientAAssetId: string;
  clientBAssetId: string;
  clientASerial: string;
  clientBSerial: string;
  clientBTag: string;
  /** Serial of an asset that also equals a catalog product SKU. */
  productCollisionCode: string;
  productCollisionAssetId: string;
};

async function seedAssetLookupFixture(): Promise<AssetLookupFixture> {
  const fixture = await seedFixture();
  const tenant = fixture.tenantId;
  const suffix = tenant.slice(0, 8);

  const narrowedUserId = randomUUID();
  const fullUserId = randomUUID();
  await table(tenant, 'users').insert([
    userInsert(tenant, narrowedUserId, `inventory-narrowed-${suffix}`),
    userInsert(tenant, fullUserId, `inventory-full-${suffix}`),
  ]);
  for (const userId of [narrowedUserId, fullUserId]) {
    await grantPermissions(tenant, userId, [['inventory', 'read'], ['asset', 'read']]);
  }
  const narrowedApiKey = `inventory-narrowed-${randomUUID()}`;
  const fullApiKey = `inventory-full-${randomUUID()}`;
  await table(tenant, 'api_keys').insert([
    apiKeyInsert(tenant, narrowedUserId, narrowedApiKey),
    apiKeyInsert(tenant, fullUserId, fullApiKey),
  ]);

  const clientAId = randomUUID();
  const clientBId = randomUUID();
  await table(tenant, 'clients').insert([clientAId, clientBId].map((clientId, index) => ({
    tenant,
    client_id: clientId,
    client_name: `Lookup Client ${index === 0 ? 'A' : 'B'}`,
  })));

  const clientAAssetId = randomUUID();
  const clientBAssetId = randomUUID();
  const productCollisionAssetId = randomUUID();
  const clientASerial = `LOOKUP-A-${suffix}`;
  const clientBSerial = `LOOKUP-B-${suffix}`;
  const clientBTag = `TAG-B-${suffix}`;
  const serializedSku = (await table(tenant, 'service_catalog')
    .where({ service_id: fixture.serializedServiceId })
    .first()).sku as string;
  const baseAsset = (assetId: string, clientId: string, name: string, serial: string, tag: string) => ({
    tenant,
    asset_id: assetId,
    asset_tag: tag,
    serial_number: serial,
    name,
    status: 'active',
    asset_type: 'workstation',
    client_id: clientId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await insertTestAssets(db, [
    baseAsset(clientAAssetId, clientAId, 'Client A laptop', clientASerial, `TAG-A-${suffix}`),
    baseAsset(clientBAssetId, clientBId, 'Client B laptop', clientBSerial, clientBTag),
    baseAsset(productCollisionAssetId, clientAId, 'Asset sharing a product SKU', serializedSku, `TAG-C-${suffix}`),
  ]);

  const bundle = await createAuthorizationBundle(db, {
    tenant,
    name: `Lookup narrowing ${suffix}`,
    actorUserId: narrowedUserId,
  });
  await upsertBundleRule(db, {
    tenant,
    bundleId: bundle.bundleId,
    revisionId: bundle.revisionId,
    resourceType: 'asset',
    action: 'read',
    templateKey: 'selected_clients',
    config: { selectedClientIds: [clientAId] },
    actorUserId: narrowedUserId,
  });
  await publishBundleRevision(db as any, {
    tenant,
    bundleId: bundle.bundleId,
    revisionId: bundle.revisionId,
    actorUserId: narrowedUserId,
  });
  await createBundleAssignment(db, {
    tenant,
    bundleId: bundle.bundleId,
    targetType: 'user',
    targetId: narrowedUserId,
    actorUserId: narrowedUserId,
  });

  return {
    fixture,
    narrowedApiKey,
    fullApiKey,
    clientAAssetId,
    clientBAssetId,
    clientASerial,
    clientBSerial,
    clientBTag,
    productCollisionCode: serializedSku,
    productCollisionAssetId,
  };
}

describe('inventory REST API (integration)', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.DB_NAME_SERVER = process.env.DB_NAME_SERVER || 'test_database';
    process.env.DB_HOST = process.env.DB_HOST || 'localhost';
    process.env.DB_PORT = process.env.DB_PORT || '5432';
    process.env.DB_USER_SERVER = process.env.DB_USER_SERVER || 'app_user';
    process.env.DB_PASSWORD_SERVER = process.env.DB_PASSWORD_SERVER || 'postpass123';

    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'roles', 'user_roles', 'permissions', 'role_permissions', 'api_keys']) {
      columns[name] = await schemaTable(name).columnInfo();
    }
    ({ ApiInventoryController } = await import('../../lib/api/controllers/ApiInventoryController'));
    registerInventoryActions();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('T001: creates two priced draft lines, submits, and receives through REST', async () => {
    const fixture = await seedFixture();
    const draft = await createDraft(fixture, {
      ship_to_location_id: fixture.warehouseId,
      order_date: '2026-11-11',
      expected_date: '2026-12-01T00:00:00Z',
      notes: 'Restock warehouse',
      lines: [
        { service_id: fixture.stockedServiceId, quantity_ordered: 2 },
        { service_id: fixture.serializedServiceId, quantity_ordered: 3 },
      ],
    });
    expect(draft).toMatchObject({
      status: 'draft', currency_code: 'USD', vendor_name: 'Inventory Test Vendor',
      created_by: fixture.userId, notes: 'Restock warehouse',
      expected_date: '2026-12-01T00:00:00.000Z',
    });
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ service_id: fixture.stockedServiceId, unit_cost: 125, cost_currency: 'USD', vendor_sku: 'V-CABLE', service_name: 'Patch Cable', is_serialized: false }),
      expect.objectContaining({ service_id: fixture.serializedServiceId, unit_cost: 9999, cost_currency: 'USD', vendor_sku: 'V-SWITCH', is_serialized: true }),
    ]));
    const poPath = `${poCollection}/${draft.po_id}`;
    await expectPoDetails(fixture, draft);

    const opened = await orderResponse(await poRequest(fixture, 'POST', draft.po_id, 'submit'), 200);
    expect(opened).toMatchObject({ status: 'open' });
    await expectPoDetails(fixture, opened);
    const line = draft.lines.find((row) => row.service_id === fixture.stockedServiceId)!;
    const { POST: receive } = await import('../../app/api/v1/inventory/purchase-orders/[poId]/lines/[lineId]/receive/route');
    const received = await receive(request(fixture, `${poPath}/lines/${line.po_line_id}/receive`, {
      method: 'POST', body: { quantity: 1 },
    }), { params: Promise.resolve({ poId: draft.po_id, lineId: line.po_line_id }) });
    expect(received.status).toBe(200);
    expect((await received.json()).data.quantity_received).toBe(1);
    expect(await orderResponse(await poRequest(fixture, 'GET', draft.po_id), 200)).toMatchObject({
      status: 'partially_received',
      lines: expect.arrayContaining([expect.objectContaining({ po_line_id: line.po_line_id, quantity_received: 1 })]),
    });
    expect(await table(fixture.tenantId, 'purchase_orders').where({ po_id: draft.po_id }).first())
      .toMatchObject({ status: 'partially_received' });
  }, HOOK_TIMEOUT);

  it('uses the vendor price and currency for an uppercase service UUID', async () => {
    const fixture = await seedFixture();
    const draft = await createDraft(fixture, {
      lines: [{ service_id: fixture.stockedServiceId.toUpperCase(), quantity_ordered: 2 }],
    });

    expect(draft.currency_code).toBe('USD');
    expect(draft.lines).toMatchObject([{
      service_id: fixture.stockedServiceId,
      cost_currency: 'USD',
      unit_cost: 125,
      vendor_sku: 'V-CABLE',
    }]);
    await expectPoDetails(fixture, draft);
  }, HOOK_TIMEOUT);

  it('honors explicit REST currency and requires a resolvable currency when omitted', async () => {
    const fixture = await seedFixture();
    const { tenantId, stockedServiceId, vendorId } = fixture;
    const lines = [{ service_id: stockedServiceId, quantity_ordered: 2, unit_cost: 4321 }];
    const explicitDraft = await createDraft(fixture, { currency_code: 'EUR', lines });
    expect(explicitDraft.currency_code).toBe('EUR');
    expect(explicitDraft.lines).toMatchObject([{ cost_currency: 'EUR', unit_cost: 4321 }]);

    await table(tenantId, 'vendor_products').where({ vendor_id: vendorId }).del();
    const tenantDraft = await createDraft(fixture, { lines });
    expect(tenantDraft.currency_code).toBe('CAD');
    expect(tenantDraft.lines).toMatchObject([{ cost_currency: 'CAD', unit_cost: 4321 }]);

    await table(tenantId, 'default_billing_settings').del();
    const before = await table(tenantId, 'purchase_orders').select('po_id').orderBy('po_id');
    const response = await poRequest(fixture, 'POST', undefined, undefined, { vendor_id: vendorId, lines });
    expect(response.status).toBe(400);
    expect((await response.json()).error.details).toMatchObject([{ path: ['currency_code'] }]);
    expect(await table(tenantId, 'purchase_orders').select('po_id').orderBy('po_id')).toEqual(before);
  }, HOOK_TIMEOUT);

  it.each([
    { scenario: 'CAD tenant and USD priced offer', configured: true, currency: 'CAD' },
    { scenario: 'no configured currency or vendor offer', configured: false, currency: 'USD' },
  ])('saves the historical v1 workflow currency with $scenario', async ({ configured, currency }) => {
    const { tenantId, userId, vendorId, stockedServiceId } = await seedFixture();
    if (!configured) {
      await table(tenantId, 'vendor_products').where({ vendor_id: vendorId }).del();
      await table(tenantId, 'default_billing_settings').del();
    }

    const workflowId = randomUUID();
    const runId = randomUUID();
    await table(tenantId, 'workflow_definitions').insert({
      tenant: tenantId,
      workflow_id: workflowId,
      name: 'Purchase order workflow currency regression',
      payload_schema_ref: 'schema://test',
      draft_definition: { id: workflowId },
      draft_version: 1,
      status: 'draft',
      created_by: userId,
      updated_by: userId,
    });
    await table(tenantId, 'workflow_runs').insert({
      tenant: tenantId,
      workflow_id: workflowId,
      workflow_version: 1,
      run_id: runId,
      status: 'running',
    });

    const action = getActionRegistryV2().get('inventory.create_purchase_order_draft', 1)!;
    const unitCost = 4321;
    const output = await action.handler(action.inputSchema.parse({
      vendor_id: vendorId,
      lines: [{ service_id: stockedServiceId, quantity: 2, unit_cost: unitCost }],
    }), {
      knex: db,
      tenantId,
      runId,
      stepPath: 'steps.createPo',
      idempotencyKey: runId,
      attempt: 1,
      nowIso: () => new Date().toISOString(),
      env: {},
    });
    const { po_id, po_number } = action.outputSchema.parse(output);
    expect(await table(tenantId, 'purchase_orders').where({ po_id }).first()).toMatchObject({
      status: 'draft', po_number, vendor_id: vendorId, created_by: userId, currency_code: currency,
    });
    const lines = await table(tenantId, 'purchase_order_lines').where({ po_id });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ service_id: stockedServiceId, cost_currency: currency });
    expect(Number(lines[0].unit_cost)).toBe(unitCost);
  }, HOOK_TIMEOUT);

  it('T002: adds, edits, removes, and deletes a draft with persisted totals and hydrated responses', async () => {
    const fixture = await seedFixture();
    // Empty drafts fall back to tenant currency. Creation accepts a van assigned to another user.
    const emptyDraft = await createDraft(fixture, { ship_to_location_id: fixture.scopedVanId });
    expect(emptyDraft).toMatchObject({ currency_code: 'CAD', ship_to_location_id: fixture.scopedVanId, lines: [] });
    const draft = await createDraft(fixture, { currency_code: 'USD' });

    const added = await orderResponse(await poRequest(fixture, 'POST', draft.po_id, 'lines', {
      service_id: fixture.stockedServiceId, quantity_ordered: 3,
    }), 201);
    const [line] = added.lines;
    expect(line).toMatchObject({ quantity_ordered: 3, unit_cost: 125, vendor_sku: 'V-CABLE' });
    await expectPoDetails(fixture, added);
    await expectLineTotal(fixture, draft.po_id, 1, 375);

    const edited = await orderResponse(await poRequest(fixture, 'PUT', draft.po_id, 'lines', {
      quantity_ordered: 4, unit_cost: 172, cost_currency: 'USD',
    }, line.po_line_id), 200);
    expect(edited.lines).toMatchObject([{ po_line_id: line.po_line_id, quantity_ordered: 4, unit_cost: 172 }]);
    await expectPoDetails(fixture, edited);
    await expectLineTotal(fixture, draft.po_id, 1, 688);

    const removed = await orderResponse(await poRequest(fixture, 'DELETE', draft.po_id, 'lines', undefined, line.po_line_id), 200);
    expect(removed.lines).toEqual([]);
    await expectPoDetails(fixture, removed);
    await expectLineTotal(fixture, draft.po_id, 0, 0);

    // Draft deletion also cascades existing lines.
    await poRequest(fixture, 'POST', draft.po_id, 'lines', { service_id: fixture.stockedServiceId, quantity_ordered: 1 });
    const deleted = await poRequest(fixture, 'DELETE', draft.po_id);
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe('');
    expect(await table(fixture.tenantId, 'purchase_orders').where({ po_id: draft.po_id }).first()).toBeUndefined();
    await expectLineTotal(fixture, draft.po_id, 0, 0);
    expect((await poRequest(fixture, 'DELETE', draft.po_id)).status).toBe(404);
  }, HOOK_TIMEOUT);

  it('T003: rejects invalid writes and lifecycle conflicts without changing saved orders', async () => {
    const fixture = await seedFixture();
    const draft = await createDraft(fixture, { currency_code: 'USD' });
    const lineInput = { service_id: fixture.stockedServiceId, quantity_ordered: 2 };
    const failedCreate = await poRequest(fixture, 'POST', undefined, undefined, {
      vendor_id: fixture.vendorId, currency_code: 'USD',
      lines: [lineInput, { ...lineInput, cost_currency: 'EUR' }],
    });
    expect(failedCreate.status).toBe(400);
    expect((await failedCreate.json()).error.details).toMatchObject([{ path: ['lines', 1, 'cost_currency'] }]);
    expect(await table(fixture.tenantId, 'purchase_orders').select('po_id')).toHaveLength(2);
    await expectLineTotal(fixture, draft.po_id, 0, 0);

    const badCurrency = await poRequest(fixture, 'POST', draft.po_id, 'lines', { ...lineInput, cost_currency: 'EUR' });
    expect(badCurrency.status).toBe(400);
    expect((await badCurrency.json()).error.details).toMatchObject([{ path: ['cost_currency'] }]);
    const badQuantity = await poRequest(fixture, 'POST', draft.po_id, 'lines', { ...lineInput, quantity_ordered: 0 });
    expect(badQuantity.status).toBe(400);
    expect((await badQuantity.json()).error.details).toMatchObject([{ path: ['quantity_ordered'] }]);
    expect((await poRequest(fixture, 'POST', draft.po_id, 'submit')).status).toBe(409);
    await expectPoDetails(fixture, draft);

    // Imports or legacy rows may predate the currency guard on line writes.
    const mixedLineId = randomUUID();
    await table(fixture.tenantId, 'purchase_order_lines').insert({
      tenant: fixture.tenantId, po_id: draft.po_id, po_line_id: mixedLineId,
      ...lineInput, unit_cost: 125, cost_currency: 'EUR',
    });
    const mismatched = await orderResponse(await poRequest(fixture, 'GET', draft.po_id), 200);
    expect((await poRequest(fixture, 'POST', draft.po_id, 'submit')).status).toBe(409);
    await expectPoDetails(fixture, mismatched);
    expect((await poRequest(fixture, 'DELETE', draft.po_id, 'lines', undefined, mixedLineId)).status).toBe(200);

    const open = await orderResponse(await poRequest(fixture, 'GET', fixture.poId), 200);
    expect((await poRequest(fixture, 'POST', fixture.poId, 'submit')).status).toBe(409);
    expect((await poRequest(fixture, 'DELETE', fixture.poId)).status).toBe(409);
    const invalidEdit = await poRequest(fixture, 'PUT', fixture.poId, 'lines', { cost_currency: 'EUR' }, fixture.poLineId);
    expect(invalidEdit.status).toBe(400);
    await expectPoDetails(fixture, open);

    const { POST: receive } = await import('../../app/api/v1/inventory/purchase-orders/[poId]/lines/[lineId]/receive/route');
    const receiveLine = (quantity: number) => receive(
      request(fixture, `${poCollection}/${fixture.poId}/lines/${fixture.poLineId}/receive`, { method: 'POST', body: { quantity } }),
      { params: Promise.resolve({ poId: fixture.poId, lineId: fixture.poLineId }) },
    );
    expect((await receiveLine(1)).status).toBe(200);
    const partiallyReceived = await orderResponse(await poRequest(fixture, 'GET', fixture.poId), 200);
    expect(partiallyReceived.status).toBe('partially_received');
    expect((await poRequest(fixture, 'DELETE', fixture.poId, 'lines', undefined, fixture.poLineId)).status).toBe(409);
    expect((await poRequest(fixture, 'POST', fixture.poId, 'cancel')).status).toBe(409);
    await expectPoDetails(fixture, partiallyReceived);

    expect((await receiveLine(1)).status).toBe(200);
    const fullyReceived = await orderResponse(await poRequest(fixture, 'GET', fixture.poId), 200);
    expect(fullyReceived.status).toBe('received');
    expect((await poRequest(fixture, 'POST', fixture.poId, 'lines', lineInput)).status).toBe(409);
    expect((await poRequest(fixture, 'PUT', fixture.poId, 'lines', { unit_cost: 42 }, fixture.poLineId)).status).toBe(409);
    expect((await poRequest(fixture, 'POST', fixture.poId, 'cancel')).status).toBe(409);
    await expectPoDetails(fixture, fullyReceived);

    const cancelled = await orderResponse(await poRequest(fixture, 'POST', draft.po_id, 'cancel'), 200);
    expect((await poRequest(fixture, 'POST', draft.po_id, 'lines', lineInput)).status).toBe(409);
    await expectPoDetails(fixture, cancelled);
  }, HOOK_TIMEOUT);

  it('returns 409 for a duplicate order number and rolls back numbering', async () => {
    const fixture = await seedFixture();
    const draft = await createDraft(fixture, {});
    const numbering = () => table(fixture.tenantId, 'next_number').where({ entity_type: 'PURCHASE_ORDER' });
    await numbering().decrement('last_number', 1);
    const before = await numbering().first();
    vi.mocked(publishBuiltWorkflowPayload).mockClear();

    const response = await poRequest(fixture, 'POST', undefined, undefined, { vendor_id: fixture.vendorId });
    expect(response.status).toBe(409);
    expect(await numbering().first()).toEqual(before);
    expect(await table(fixture.tenantId, 'purchase_orders').where({ po_number: draft.po_number })).toHaveLength(1);
    expect(publishBuiltWorkflowPayload).not.toHaveBeenCalled();
    await expectPoDetails(fixture, draft);
  }, HOOK_TIMEOUT);

  it('T004/T006: publishes one event per committed transition, including concurrent cancellation', async () => {
    const fixture = await seedFixture();
    const publish = vi.mocked(publishBuiltWorkflowPayload);
    publish.mockClear();
    const committed: Array<{ type: string; status: string; userId: unknown; changedFields: unknown }> = [];
    publish.mockImplementation(async ({ eventType, payload }) => {
      const data = payload as Record<string, unknown>;
      const order = await table(fixture.tenantId, 'purchase_orders').where({ po_id: data.po_id }).first();
      committed.push({ type: eventType, status: order?.status, userId: data.user_id, changedFields: data.changed_fields });
    });

    try {
      const draft = await createDraft(fixture, {
        lines: [{ service_id: fixture.stockedServiceId, quantity_ordered: 1 }],
      });
      expect((await poRequest(fixture, 'POST', draft.po_id, 'submit')).status).toBe(200);
      expect((await poRequest(fixture, 'POST', draft.po_id, 'submit')).status).toBe(409);
      const responses = await Promise.all([
        poRequest(fixture, 'POST', draft.po_id, 'cancel'),
        poRequest(fixture, 'POST', draft.po_id, 'cancel'),
      ]);
      const [first, second] = await Promise.all(responses.map((response) => orderResponse(response, 200)));
      expect(first.status).toBe('cancelled');
      expect(first).toEqual(second);
      await expectPoDetails(fixture, first);

      const lineId = first.lines[0].po_line_id;
      expect((await poRequest(fixture, 'PUT', first.po_id, 'lines', { unit_cost: 42 }, lineId)).status).toBe(409);
      expect((await poRequest(fixture, 'DELETE', first.po_id, 'lines', undefined, lineId)).status).toBe(409);
      await expectPoDetails(fixture, first);

      const rejectedDraft = await poRequest(fixture, 'POST', undefined, undefined, {
        vendor_id: fixture.vendorId,
        currency_code: 'EUR',
        lines: [{ service_id: fixture.stockedServiceId, quantity_ordered: 1, cost_currency: 'USD' }],
      });
      expect(rejectedDraft.status).toBe(400);
      expect(publish).toHaveBeenCalledTimes(3);
      expect(committed).toEqual([
        { type: 'INVENTORY_PURCHASE_ORDER_CREATED', status: 'draft', userId: fixture.userId, changedFields: undefined },
        { type: 'INVENTORY_PURCHASE_ORDER_UPDATED', status: 'open', userId: fixture.userId, changedFields: ['status'] },
        { type: 'INVENTORY_PURCHASE_ORDER_UPDATED', status: 'cancelled', userId: fixture.userId, changedFields: ['status'] },
      ]);
    } finally {
      publish.mockReset().mockResolvedValue(undefined);
    }
  }, HOOK_TIMEOUT);

  it('T005: authorizes all seven writes through the API key owner permissions', async () => {
    const fixture = await seedFixture();
    const denied = { ...fixture, apiKey: fixture.deniedApiKey };
    const responses = [
      await poRequest(denied, 'POST', undefined, undefined, { vendor_id: fixture.vendorId }),
      await poRequest(denied, 'POST', fixture.poId, 'lines', { service_id: fixture.stockedServiceId, quantity_ordered: 1 }),
      await poRequest(denied, 'PUT', fixture.poId, 'lines', { unit_cost: 1 }, fixture.poLineId),
      await poRequest(denied, 'DELETE', fixture.poId, 'lines', undefined, fixture.poLineId),
      await poRequest(denied, 'POST', fixture.poId, 'submit'),
      await poRequest(denied, 'POST', fixture.poId, 'cancel'),
      await poRequest(denied, 'DELETE', fixture.poId),
    ];
    for (const [index, response] of responses.entries()) {
      expect(response.status).toBe(403);
      const action = index === 0 ? 'create' : index === 6 ? 'delete' : 'update';
      expect((await response.json()).error.message).toContain(`Cannot ${action} purchase_order`);
    }
  }, HOOK_TIMEOUT);

  it('checks order, line, vendor, service, and location ownership within a tenant', async () => {
    const fixture = await seedFixture();
    const other = await seedFixture();
    const draft = await createDraft(fixture, {});
    const before = await orderResponse(await poRequest(fixture, 'GET', fixture.poId), 200);

    const requests = [
      await poRequest(other, 'POST', fixture.poId, 'cancel'),
      await poRequest(other, 'DELETE', draft.po_id),
      await poRequest(fixture, 'PUT', draft.po_id, 'lines', { unit_cost: 1 }, fixture.poLineId),
      await poRequest(fixture, 'DELETE', draft.po_id, 'lines', undefined, fixture.poLineId),
      await poRequest(fixture, 'PUT', draft.po_id, 'lines', { unit_cost: 1 }, randomUUID()),
      await poRequest(fixture, 'POST', draft.po_id, 'lines', { service_id: other.stockedServiceId, quantity_ordered: 1 }),
      await poRequest(fixture, 'POST', undefined, undefined, { vendor_id: other.vendorId }),
      await poRequest(fixture, 'POST', undefined, undefined, { vendor_id: fixture.vendorId, ship_to_location_id: other.warehouseId }),
      await poRequest(fixture, 'POST', randomUUID(), 'submit'),
    ];
    for (const response of requests) expect(response.status).toBe(404);
    const badRoute = await poRequest(fixture, 'DELETE', 'invalid');
    expect(badRoute.status).toBe(400);
    expect((await badRoute.json()).error.details).toMatchObject([{ path: ['poId'] }]);
    await expectPoDetails(fixture, draft);
    await expectPoDetails(fixture, before);
  }, HOOK_TIMEOUT);

  it('T025/T026: receives serialized stock, reports duplicate serial, validates adjustment reason, and enforces location scope', async () => {
    const fixture = await seedFixture();
    const controller = new ApiInventoryController('inventory');
    const receipt = await controller.receiveStock()(request(fixture, '/api/v1/inventory/receipts', {
      method: 'POST',
      body: {
        service_id: fixture.serializedServiceId,
        location_id: fixture.warehouseId,
        quantity: 2,
        serials: [{ serial_number: 'SERIAL-1' }, { serial_number: 'SERIAL-2', mac_address: 'AA:BB:CC:DD:EE:FF' }],
      },
    }));
    expect(receipt.status).toBe(201);
    expect(await table(fixture.tenantId, 'stock_units').where({ service_id: fixture.serializedServiceId })).toHaveLength(2);
    expect(await table(fixture.tenantId, 'stock_movements').where({ service_id: fixture.serializedServiceId, movement_type: 'receipt' })).toHaveLength(2);
    expect((await table(fixture.tenantId, 'stock_levels').where({ service_id: fixture.serializedServiceId, location_id: fixture.warehouseId }).first()).quantity_on_hand).toBe(2);

    const duplicate = await controller.receiveStock()(request(fixture, '/api/v1/inventory/receipts', {
      method: 'POST',
      body: {
        service_id: fixture.serializedServiceId,
        location_id: fixture.warehouseId,
        quantity: 1,
        serials: [{ serial_number: 'SERIAL-1' }],
      },
    }));
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error.code).toBe('DUPLICATE_SERIAL');

    const missingReason = await controller.adjustStock()(request(fixture, '/api/v1/inventory/adjustments', {
      method: 'POST',
      body: { service_id: fixture.stockedServiceId, location_id: fixture.warehouseId, quantity_delta: 1 },
    }));
    expect(missingReason.status).toBe(400);

    const scoped = await controller.adjustStock()(request(fixture, '/api/v1/inventory/adjustments', {
      method: 'POST',
      body: { service_id: fixture.stockedServiceId, location_id: fixture.scopedVanId, quantity_delta: 1, reason: 'Found' },
    }));
    expect(scoped.status).toBe(403);
  }, HOOK_TIMEOUT);

  it('T027/T028/T029: completes count, PO receiving, and transfer receiving lifecycles', async () => {
    const fixture = await seedFixture();
    const countController = new ApiInventoryController('cycle_count');
    const started = await countController.startCount()(request(fixture, '/api/v1/inventory/counts', {
      method: 'POST',
      body: { location_id: fixture.warehouseId },
    }));
    expect(started.status).toBe(201);
    const sessionId = (await started.json()).data.session_id;
    const recorded = await countController.recordCount()(withParams(request(fixture, `/api/v1/inventory/counts/${sessionId}/records`, {
      method: 'POST',
      body: { service_id: fixture.stockedServiceId, counted_quantity: 5 },
    }), { sessionId }));
    expect(recorded.status).toBe(200);
    const listed = await countController.listCounts()(request(fixture, '/api/v1/inventory/counts'));
    expect(listed.status).toBe(200);
    const listedSession = (await listed.json()).data.find((row: any) => row.session_id === sessionId);
    expect(listedSession.line_count).toBeGreaterThanOrEqual(1);
    const submitted = await countController.submitCount()(withParams(
      request(fixture, `/api/v1/inventory/counts/${sessionId}/submit`, { method: 'POST' }),
      { sessionId },
    ));
    expect(submitted.status).toBe(200);
    expect((await submitted.json()).data.status).toBe('review');
    const doubleSubmit = await countController.submitCount()(withParams(
      request(fixture, `/api/v1/inventory/counts/${sessionId}/submit`, { method: 'POST' }),
      { sessionId },
    ));
    expect(doubleSubmit.status).toBe(409);

    const poController = new ApiInventoryController('purchase_order');
    const poReceive = await poController.receivePurchaseOrderLine()(withParams(request(
      fixture,
      `/api/v1/inventory/purchase-orders/${fixture.poId}/lines/${fixture.poLineId}/receive`,
      { method: 'POST', body: { quantity: 1 } },
    ), { poId: fixture.poId, lineId: fixture.poLineId }));
    expect(poReceive.status).toBe(200);
    expect((await table(fixture.tenantId, 'purchase_order_lines').where({ po_line_id: fixture.poLineId }).first()).quantity_received).toBe(1);
    expect((await table(fixture.tenantId, 'purchase_orders').where({ po_id: fixture.poId }).first()).status).toBe('partially_received');

    const transferController = new ApiInventoryController('stock_transfer');
    const transferReceive = await transferController.receiveTransfer()(withParams(
      request(fixture, `/api/v1/inventory/transfers/${fixture.transferId}/receive`, { method: 'POST' }),
      { transferId: fixture.transferId },
    ));
    expect(transferReceive.status).toBe(200);
    expect((await table(fixture.tenantId, 'stock_transfers').where({ transfer_id: fixture.transferId }).first()).status).toBe('received');
    expect((await table(fixture.tenantId, 'stock_levels').where({ service_id: fixture.stockedServiceId, location_id: fixture.transferDestinationId }).first()).quantity_on_hand).toBe(1);
  }, HOOK_TIMEOUT);

  it('T030/T031: returns 403 for missing inventory:read and for the AlgaDesk product boundary', async () => {
    const fixture = await seedFixture();
    const controller = new ApiInventoryController('inventory');
    const denied = await controller.listStock()(request({
      tenantId: fixture.tenantId,
      apiKey: fixture.deniedApiKey,
    }, '/api/v1/inventory/stock'));
    expect(denied.status).toBe(403);

    const productDenied = await controller.lookup()(request({
      tenantId: fixture.algadeskTenantId,
      apiKey: fixture.algadeskApiKey,
    }, '/api/v1/inventory/lookup?code=anything'));
    expect(productDenied.status).toBe(403);
    expect((await productDenied.json()).error.code).toBe('PRODUCT_ACCESS_DENIED');
  }, HOOK_TIMEOUT);
  describe('GET /api/v1/inventory/lookup asset authorization (alga-2026-0002683 B2)', () => {
    async function lookup(tenantId: string, apiKey: string, code: string) {
      const controller = new ApiInventoryController('inventory');
      const response = await controller.lookup()(request(
        { tenantId, apiKey },
        `/api/v1/inventory/lookup?code=${encodeURIComponent(code)}`,
      ));
      expect(response.status).toBe(200);
      return (await response.json()).data;
    }

    it('(a) returns none, with no asset in the payload, for a caller without asset:read', async () => {
      const fx = await seedAssetLookupFixture();
      for (const code of [fx.clientASerial, fx.clientBTag]) {
        const result = await lookup(fx.fixture.tenantId, fx.fixture.apiKey, code);
        expect(result.type).toBe('none');
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(fx.clientAAssetId);
        expect(serialized).not.toContain(fx.clientBAssetId);
        expect(serialized).not.toContain('"asset"');
      }
    }, HOOK_TIMEOUT);

    it('(b) returns a plain product result when the code matches a product and an unreadable asset', async () => {
      const fx = await seedAssetLookupFixture();
      const result = await lookup(fx.fixture.tenantId, fx.fixture.apiKey, fx.productCollisionCode);
      expect(result.type).toBe('product');
      expect(JSON.stringify(result)).not.toContain(fx.productCollisionAssetId);
    }, HOOK_TIMEOUT);

    it('(c) drops an asset without record-level access but keeps the ones the caller can read', async () => {
      // Record-level narrowing for assets comes from authorization bundles, which
      // only the enterprise kernel evaluates; the CE kernel is allow-all for
      // internal users. Install the enterprise kernel for this case.
      const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
      const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
      globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
      try {
        await assertNarrowedLookup();
      } finally {
        globalThis.__algaAuthorizationKernelSingleton = previousKernel;
      }
    }, HOOK_TIMEOUT);

    async function assertNarrowedLookup() {
      const fx = await seedAssetLookupFixture();
      const denied = await lookup(fx.fixture.tenantId, fx.narrowedApiKey, fx.clientBSerial);
      expect(denied.type).toBe('none');
      expect(JSON.stringify(denied)).not.toContain(fx.clientBAssetId);

      const allowed = await lookup(fx.fixture.tenantId, fx.narrowedApiKey, fx.clientASerial);
      expect(allowed.type).toBe('asset');
      expect(allowed.asset.asset_id).toBe(fx.clientAAssetId);

      // Product + readable asset stays a multi; the unreadable asset never appears.
      const multi = await lookup(fx.fixture.tenantId, fx.narrowedApiKey, fx.productCollisionCode);
      expect(multi.type).toBe('multi');
      expect(multi.matches.map((match: any) => match.kind)).toEqual(['product', 'asset']);
    }

    it('(d) keeps today\'s asset and multi results for a caller with asset:read and record access', async () => {
      const fx = await seedAssetLookupFixture();
      const asset = await lookup(fx.fixture.tenantId, fx.fullApiKey, fx.clientBSerial);
      expect(asset.type).toBe('asset');
      expect(asset.asset.asset_id).toBe(fx.clientBAssetId);

      const byTag = await lookup(fx.fixture.tenantId, fx.fullApiKey, fx.clientBTag);
      expect(byTag.type).toBe('asset');

      const multi = await lookup(fx.fixture.tenantId, fx.fullApiKey, fx.productCollisionCode);
      expect(multi.type).toBe('multi');
      expect(multi.matches.map((match: any) => match.kind)).toEqual(['product', 'asset']);
      expect(multi.matches[1].asset.asset_id).toBe(fx.productCollisionAssetId);
    }, HOOK_TIMEOUT);
  });

  describe('vendor bills', () => {
    const base = '/api/v1/inventory/vendor-bills';
    let routes: {
      list: typeof import('../../app/api/v1/inventory/vendor-bills/route');
      detail: typeof import('../../app/api/v1/inventory/vendor-bills/[billId]/route');
      status: typeof import('../../app/api/v1/inventory/vendor-bills/[billId]/status/route');
      aging: typeof import('../../app/api/v1/inventory/vendor-bills/aging/route');
      fromPo: typeof import('../../app/api/v1/inventory/purchase-orders/[poId]/vendor-bills/route');
    };

    beforeAll(async () => {
      routes = {
        list: await import('../../app/api/v1/inventory/vendor-bills/route'),
        detail: await import('../../app/api/v1/inventory/vendor-bills/[billId]/route'),
        status: await import('../../app/api/v1/inventory/vendor-bills/[billId]/status/route'),
        aging: await import('../../app/api/v1/inventory/vendor-bills/aging/route'),
        fromPo: await import('../../app/api/v1/inventory/purchase-orders/[poId]/vendor-bills/route'),
      };
    });

    afterEach(clearVendorBillAutoExporterForTest);

    async function create(fixture: Fixture, overrides: Record<string, unknown> = {}) {
      return routes.list.POST(request(fixture, base, {
        method: 'POST',
        body: { vendor_id: fixture.vendorId, bill_number: 'Invoice-1', currency_code: 'EUR', ...overrides },
      }));
    }

    async function detail(fixture: Fixture, billId: string) {
      return routes.detail.GET(request(fixture, `${base}/${billId}`), { params: Promise.resolve({ billId }) });
    }

    async function status(fixture: Fixture, billId: string, next: string) {
      return routes.status.POST(request(fixture, `${base}/${billId}/status`, {
        method: 'POST', body: { status: next },
      }), { params: Promise.resolve({ billId }) });
    }

    async function fromPo(fixture: Fixture, billNumber: string, poId = fixture.poId, currencyCode?: string) {
      return routes.fromPo.POST(request(fixture, `/api/v1/inventory/purchase-orders/${poId}/vendor-bills`, {
        method: 'POST', body: { bill_number: billNumber, currency_code: currencyCode },
      }), { params: Promise.resolve({ poId }) });
    }

    async function asVendorBillUser<T>(fixture: Fixture, action: () => Promise<T>) {
      const user = await getUserWithRoles(fixture.userId, fixture.tenantId);
      if (!user) throw new Error('Vendor bill test user not found');
      return runWithApiKeyUser(user, action);
    }

    it('T001 creates and retrieves two lines in minor units and resolves currency in order', async () => {
      const fixture = await seedFixture();
      const created = await create(fixture, {
        vendor_id: fixture.vendorId.toUpperCase(),
        po_id: fixture.poId,
        bill_date: '2026-11-11',
        notes: 'Invoice received',
        lines: [
          { service_id: fixture.stockedServiceId, quantity: 3, unit_cost: 200 },
          { description: 'Freight', quantity: 1, unit_cost: 25 },
        ],
      });
      expect(created.status).toBe(201);
      const { data: bill } = await created.json();
      expect(bill).toMatchObject({ status: 'draft', total_amount: 625, currency_code: 'EUR' });
      const billRow = await table(fixture.tenantId, 'vendor_bills').where({ bill_id: bill.bill_id }).first();
      expect(billRow).toMatchObject({
        vendor_id: fixture.vendorId, po_id: fixture.poId, currency_code: 'EUR',
      });
      expect(Number(billRow.total_amount)).toBe(625);
      const lines = await table(fixture.tenantId, 'vendor_bill_lines')
        .where({ bill_id: bill.bill_id }).orderBy('unit_cost');
      expect(lines.map((line) => ({
        service_id: line.service_id,
        quantity: Number(line.quantity),
        unit_cost: Number(line.unit_cost),
      }))).toEqual([
        { service_id: null, quantity: 1, unit_cost: 25 },
        { service_id: fixture.stockedServiceId, quantity: 3, unit_cost: 200 },
      ]);

      const stored = await detail(fixture, bill.bill_id);
      expect(stored.status).toBe(200);
      expect((await stored.json()).data).toMatchObject({
        total_amount: 625,
        currency_code: 'EUR',
        po_id: fixture.poId,
        po_number: `PO-${fixture.poId.slice(0, 8)}`,
        notes: 'Invoice received',
        vendor_name: 'Inventory Test Vendor',
        variance_vs_received_cents: null,
        lines: expect.arrayContaining([
          expect.objectContaining({
            service_id: fixture.stockedServiceId, quantity: 3, unit_cost: 200, amount: 600,
            po_unit_cost: 180, line_variance_cents: null,
          }),
          expect.objectContaining({
            quantity: 1, unit_cost: 25, amount: 25, description: 'Freight', line_variance_cents: null,
          }),
        ]),
      });
      expect((await detail(fixture, randomUUID())).status).toBe(404);
      const other = await seedFixture();
      expect((await detail(other, bill.bill_id)).status).toBe(404);

      const poCurrency = await create(fixture, { bill_number: 'PO-currency', po_id: fixture.poId, currency_code: undefined });
      expect(poCurrency.status).toBe(201);
      expect((await poCurrency.json()).data.currency_code).toBe('USD');
      const tenantCurrency = await create(fixture, { bill_number: 'Tenant-currency', currency_code: undefined });
      expect(tenantCurrency.status).toBe(201);
      expect((await tenantCurrency.json()).data.currency_code).toBe('CAD');
    });

    it('T002 refuses unreceived orders and currency mismatches and bills received quantities in PO currency', async () => {
      const fixture = await seedFixture();
      const enqueue = vi.fn(async () => {});
      registerVendorBillAutoExporter(enqueue);
      const refused = await fromPo(fixture, 'PO-invoice');
      expect(refused.status).toBe(409);
      expect(await table(fixture.tenantId, 'vendor_bills')).toEqual([]);
      expect((await fromPo(fixture, 'Unknown-PO', randomUUID())).status).toBe(404);

      const receive = new ApiInventoryController('purchase_order').receivePurchaseOrderLine();
      const receipt = await receive(withParams(request(fixture,
        `/api/v1/inventory/purchase-orders/${fixture.poId}/lines/${fixture.poLineId}/receive`,
        { method: 'POST', body: { quantity: 1 } },
      ), { poId: fixture.poId, lineId: fixture.poLineId }));
      expect(receipt.status).toBe(200);

      const mismatch = await fromPo(fixture, 'PO-invoice', fixture.poId, 'EUR');
      expect(mismatch.status).toBe(400);
      expect((await mismatch.json()).error.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ['currency_code'] })]),
      );
      expect(await table(fixture.tenantId, 'vendor_bills')).toEqual([]);
      expect(await table(fixture.tenantId, 'vendor_bill_lines')).toEqual([]);
      expect(enqueue).not.toHaveBeenCalled();

      for (const [billNumber, currencyCode] of [['PO-invoice', undefined], ['PO-invoice-USD', 'USD']] as const) {
        const created = await fromPo(fixture, billNumber, fixture.poId, currencyCode);
        expect(created.status).toBe(201);
        const { data: bill } = await created.json();
        expect(bill).toMatchObject({
          vendor_id: fixture.vendorId, po_id: fixture.poId, total_amount: 180, currency_code: 'USD',
        });
        const stored = await detail(fixture, bill.bill_id);
        expect(stored.status).toBe(200);
        expect((await stored.json()).data).toMatchObject({
          variance_vs_received_cents: 0,
          lines: [{
            service_id: fixture.stockedServiceId, quantity: 1, unit_cost: 180, amount: 180, line_variance_cents: 0,
          }],
        });
      }

      const created = await create(fixture, {
        po_id: fixture.poId,
        currency_code: 'USD',
        lines: [{ service_id: fixture.stockedServiceId, quantity: 2, unit_cost: 200 }],
      });
      expect(created.status).toBe(201);
      const { data: bill } = await created.json();
      const stored = await detail(fixture, bill.bill_id);
      expect(stored.status).toBe(200);
      expect((await stored.json()).data).toMatchObject({
        total_amount: 400,
        variance_vs_received_cents: 220,
        lines: [{ po_unit_cost: 180, line_variance_cents: 40 }],
      });
    });

    it('T003 preserves the transition table and leaves rejected rows unchanged', async () => {
      registerVendorBillAutoExporter(async () => {});
      const fixture = await seedFixture();
      const { data: bill } = await (await create(fixture)).json();
      const open = await status(fixture, bill.bill_id, 'open');
      expect(open.status).toBe(200);
      expect((await open.json()).data.status).toBe('open');
      const paid = await status(fixture, bill.bill_id, 'paid');
      expect(paid.status).toBe(200);
      expect((await paid.json()).data).toMatchObject({ status: 'paid', paid_at: expect.any(String) });
      expect((await status(fixture, randomUUID(), 'open')).status).toBe(404);

      const { data: toVoid } = await (await create(fixture, { bill_number: 'Void' })).json();
      expect((await status(fixture, toVoid.bill_id, 'void')).status).toBe(200);
      for (const [billId, rejected] of [[bill.bill_id, 'draft'], [toVoid.bill_id, 'open']]) {
        const row = () => table(fixture.tenantId, 'vendor_bills').where({ bill_id: billId }).first();
        const before = await row();
        expect((await status(fixture, billId, rejected)).status).toBe(409);
        expect(await row()).toEqual(before);
      }
    });

    it('T004 queues REST and UI draft-to-open exactly once after commit', async () => {
      const fixture = await seedFixture();
      const makeDraft = async (billNumber: string) => {
        const response = await create(fixture, { bill_number: billNumber });
        expect(response.status).toBe(201);
        return (await response.json()).data.bill_id as string;
      };
      const restId = await makeDraft('REST');
      const uiId = await makeDraft('UI');
      const rolledBack = await makeDraft('Rollback');
      const observed: Array<{ billId: string; status: string }> = [];
      const enqueue = vi.fn(async (knex: Knex, tenant: string, billId: string) => {
        const bill = await tenantDb(knex, tenant).table('vendor_bills').where({ bill_id: billId }).first();
        observed.push({ billId, status: bill.status });
      });
      registerVendorBillAutoExporter(enqueue);

      await expect(withTransaction(db, async (trx) => {
        await setVendorBillStatusCore(trx, fixture.tenantId, rolledBack, 'open');
        expect(enqueue).not.toHaveBeenCalled();
        throw new Error('rollback fixture');
      })).rejects.toThrow('rollback fixture');
      expect(enqueue).not.toHaveBeenCalled();

      const outcomes = await Promise.all([status(fixture, restId, 'open'), status(fixture, restId, 'open')]);
      expect(outcomes.map((response) => response.status).sort()).toEqual([200, 409]);
      const ui = await asVendorBillUser(fixture, () => setVendorBillStatus(uiId, 'open'));
      expect(ui).toMatchObject({ status: 'open' });
      await vi.waitFor(() => {
        expect(observed).toHaveLength(2);
        expect(observed).toEqual(expect.arrayContaining([
          { billId: restId, status: 'open' },
          { billId: uiId, status: 'open' },
        ]));
      });
      expect((await status(fixture, restId, 'paid')).status).toBe(200);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect((await table(fixture.tenantId, 'vendor_bills').where({ bill_id: rolledBack }).first()).status).toBe('draft');
    });

    it.each([
      { label: 'omitted currency', currency_code: undefined },
      { label: 'explicit PO currency', currency_code: 'USD' },
    ])('rejects a direct bill linked to another vendor’s purchase order with $label', async ({ currency_code }) => {
      const fixture = await seedFixture();
      const otherVendorId = randomUUID();
      await table(fixture.tenantId, 'vendors').insert({
        tenant: fixture.tenantId,
        vendor_id: otherVendorId,
        vendor_name: 'Other Inventory Test Vendor',
        is_active: true,
      });

      const response = await create(fixture, {
        vendor_id: otherVendorId,
        po_id: fixture.poId,
        currency_code,
        lines: [{ service_id: fixture.stockedServiceId, quantity: 1, unit_cost: 200 }],
      });

      expect(response.status).toBe(400);
      expect((await response.json()).error.details).toEqual([
        expect.objectContaining({ path: ['po_id'] }),
      ]);
      expect(await table(fixture.tenantId, 'vendor_bills')).toEqual([]);
      expect(await table(fixture.tenantId, 'vendor_bill_lines')).toEqual([]);
    });

    it('T005 maps guard failures and rolls back both bill and lines', async () => {
      const fixture = await seedFixture();
      expect((await create(fixture)).status).toBe(201);
      await table(fixture.tenantId, 'default_billing_settings').del();
      const cases = [
        {
          input: { vendor_id: randomUUID(), po_id: fixture.poId, lines: [{ quantity: 1, unit_cost: 1 }] },
          status: 404,
        },
        {
          input: { po_id: randomUUID(), lines: [{ quantity: 1, unit_cost: 1 }] },
          status: 404,
        },
        { input: { bill_number: '  ' }, status: 400, path: ['bill_number'] },
        { input: { vendor_id: undefined }, status: 400, path: ['vendor_id'] },
        { input: { currency_code: undefined, bill_number: 'No currency' }, status: 400, path: ['currency_code'] },
        { input: { lines: [{ quantity: 0, unit_cost: 1 }] }, status: 400, path: ['lines', 0, 'quantity'] },
        { input: { lines: [{ quantity: 1.5, unit_cost: 1 }] }, status: 400, path: ['lines', 0, 'quantity'] },
        { input: { lines: [{ quantity: 1, unit_cost: -1 }] }, status: 400, path: ['lines', 0, 'unit_cost'] },
        { input: { lines: [{ quantity: 1, unit_cost: 1.5 }] }, status: 400, path: ['lines', 0, 'unit_cost'] },
        { input: { lines: [{ quantity: 2, unit_cost: Number.MAX_SAFE_INTEGER }] }, status: 400, path: ['lines', 0, 'unit_cost'] },
        {
          input: { lines: [{ service_id: 'invalid', quantity: 1, unit_cost: 1 }] },
          status: 400, path: ['lines', 0, 'service_id'],
        },
        {
          input: { lines: [{ quantity: 1, unit_cost: 1 }, { service_id: randomUUID(), quantity: 1, unit_cost: 1 }] },
          status: 404,
        },
      ];
      for (const { input, status: expectedStatus, path } of cases) {
        const response = await create(fixture, { bill_number: 'Reject-this', ...input });
        expect(response.status).toBe(expectedStatus);
        if (path) expect((await response.json()).error.details).toEqual(
          expect.arrayContaining([expect.objectContaining({ path })]),
        );
      }
      expect((await create(fixture)).status).toBe(409);
      expect(await table(fixture.tenantId, 'vendor_bills').pluck('bill_number')).toEqual(['Invoice-1']);
      expect(await table(fixture.tenantId, 'vendor_bill_lines')).toEqual([]);
    });

    it('T006 paginates and filters vendor bills and matches UI aging', async () => {
      registerVendorBillAutoExporter(async () => {});
      const fixture = await seedFixture();
      const linkedResponse = await create(fixture, { po_id: fixture.poId, due_date: '2026-11-12' });
      expect(linkedResponse.status).toBe(201);
      const { data: linked } = await linkedResponse.json();
      const otherVendor = randomUUID();
      await table(fixture.tenantId, 'vendors').insert({ tenant: fixture.tenantId, vendor_id: otherVendor, vendor_name: 'Second supplier' });
      const unlinked = await create(fixture, { vendor_id: otherVendor, bill_number: 'Other-vendor', due_date: '2026-11-13' });
      expect(unlinked.status).toBe(201);
      const { data: otherBill } = await unlinked.json();
      expect((await status(fixture, otherBill.bill_id, 'open')).status).toBe(200);
      const voidResponse = await create(fixture, { bill_number: 'Void-me' });
      const { data: voidBill } = await voidResponse.json();
      expect((await status(fixture, voidBill.bill_id, 'void')).status).toBe(200);

      const list = async (query: string) => {
        const response = await routes.list.GET(request(fixture, `${base}?${query}`));
        expect(response.status).toBe(200);
        return response.json();
      };
      const filtered = await list(`status=draft&vendor_id=${fixture.vendorId}&po_id=${fixture.poId}`);
      expect(filtered.data).toMatchObject([{ bill_id: linked.bill_id }]);
      expect((await list(`po_id=${fixture.poId}`)).data).toMatchObject([{ bill_id: linked.bill_id }]);
      expect((await list(`vendor_id=${otherVendor}`)).data).toMatchObject([{ bill_number: 'Other-vendor' }]);
      expect((await list('status=void')).data).toMatchObject([{ bill_id: voidBill.bill_id }]);
      const first = await list('limit=1');
      const second = await list('limit=1&page=2');
      expect(first.pagination).toMatchObject({ total: 3, page: 1, limit: 1 });
      expect(first.data).toHaveLength(1);
      expect(second.data).toHaveLength(1);
      expect(first.data[0].bill_id).not.toBe(second.data[0].bill_id);
      expect((await list('limit=1&page=9')).pagination.total).toBe(3);

      const aging = await routes.aging.GET(request(fixture, `${base}/aging`));
      expect(aging.status).toBe(200);
      const ui = await asVendorBillUser(fixture, openVendorBillsAging);
      const { data } = await aging.json();
      expect(data).toHaveLength(2);
      expect(data).toEqual(JSON.parse(JSON.stringify(ui)));
    });

    it('T007 requires vendor_bill grants on all six routes', async () => {
      const fixture = await seedFixture();
      const billId = randomUUID();
      const denied = { ...fixture, apiKey: fixture.deniedApiKey };
      const responses = await Promise.all([
        routes.list.GET(request(denied, base)),
        detail(denied, billId),
        routes.aging.GET(request(denied, `${base}/aging`)),
        create(denied),
        fromPo(denied, 'Denied'),
        status(denied, billId, 'open'),
      ]);
      expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403, 403, 403]);
      expect(await table(fixture.tenantId, 'vendor_bills')).toEqual([]);
    });
  });
});
