/**
 * Plan 2026-11-09-asset-checkout-parity — S15 Licenses Managed Over REST with Protected Product Keys
 * (F045, F046, F051, T022).
 *
 * Real-DB + real FileSystemSecretProvider integration coverage for:
 * - Permission catalog reconciliation migration (`add_license_permissions`) on a seeded PSA tenant,
 *   verifying default role grants for `license:create|read|update|delete` and absence from non-granted roles.
 * - Storing license product keys exclusively via the tenant secret provider (never in PostgreSQL),
 *   returning `has_product_key` + `product_key_masked` with NO plaintext key anywhere in create/list/detail/update JSON.
 * - Gating `GET /api/v1/licenses/{id}/product-key` on `license:update` (403 for `license:read`-only callers)
 *   and returning `Cache-Control: no-store` + plaintext key for `license:update` callers.
 * - Product key update lifecycle: omitted preserves secret, new string rotates secret, null/"" deletes secret;
 *   delete removes secret (and refuses with 409 when open seats exist).
 * - RBAC enforcement (403) across CRUD and seat checkout/check-in, plus AlgaDesk product gate (403).
 * - Seat checkout, seat listing, seat exhaustion (409), seat check-in, non-reassignable check-in refusal (409),
 *   and cross-license checkout ID rejection (404) over REST.
 * - Cross-tenant isolation (tenant B receives 404 on tenant A's license, reveal, and seats).
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import { FileSystemSecretProvider } from '@alga-psa/core/secrets';
import { licenseProductKeySecretName } from '@alga-psa/assets/lib/licenses/productKey';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const require = createRequire(import.meta.url);
const addLicensePermissionsMigration = require(
  path.resolve(__dirname, '../../../migrations/20261211174809_add_license_permissions.cjs'),
);
const { DEFAULT_ROLES } = require(
  path.resolve(__dirname, '../../../migrations/utils/permissions/roleGrants.cjs'),
);

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
const cleanupTenants = new Set<string>();

let db: Knex;
let secretRootDir: string;
let originalSecretBasePath: string | undefined;
let secretProvider: FileSystemSecretProvider;

let licensesRoute: typeof import('../../app/api/v1/licenses/route');
let licenseDetailRoute: typeof import('../../app/api/v1/licenses/[id]/route');
let productKeyRoute: typeof import('../../app/api/v1/licenses/[id]/product-key/route');
let seatsRoute: typeof import('../../app/api/v1/licenses/[id]/seats/route');
let seatCheckoutRoute: typeof import('../../app/api/v1/licenses/[id]/seats/checkout/route');
let seatCheckInRoute: typeof import('../../app/api/v1/licenses/[id]/seats/[checkoutId]/checkin/route');

function hasColumn(name: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__licenses_rest_integration_fixture__').unscoped(
    name,
    'licenses REST integration test fixture',
  );
}

type TenantFixture = {
  tenantId: string;
  adminApiKey: string;
  readerApiKey: string;
  updaterApiKey: string;
  noPermApiKey: string;
  adminUserId: string;
  holderUserId: string;
  mspClientId: string;
  clientId: string;
  otherClientId: string;
  softwareId: string;
  vendorId: string;
  contactId: string;
  contact2Id: string;
  clientAssetId: string;
};

async function insertUserAndKey(
  tenantId: string,
  slug: string,
  firstName: string,
  lastName: string,
): Promise<{ userId: string; apiKey: string }> {
  const userId = randomUUID();
  await table(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `lic-${slug}-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    first_name: firstName,
    last_name: lastName,
    ...(hasColumn('users', 'email') ? { email: `lic-${slug}-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const apiKey = `lic-key-${slug}-${randomUUID()}`;
  await table(tenantId, 'api_keys').insert({
    tenant: tenantId,
    api_key_id: randomUUID(),
    user_id: userId,
    api_key: createHash('sha256').update(apiKey).digest('hex'),
    description: `License REST integration key (${slug})`,
    active: true,
    ...(hasColumn('api_keys', 'usage_count') ? { usage_count: 0 } : {}),
    ...(hasColumn('api_keys', 'usage_limit') ? { usage_limit: null } : {}),
    ...(hasColumn('api_keys', 'last_used_at') ? { last_used_at: null } : {}),
    ...(hasColumn('api_keys', 'expires_at') ? { expires_at: null } : {}),
    ...(hasColumn('api_keys', 'purpose') ? { purpose: 'integration_test' } : {}),
    ...(hasColumn('api_keys', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('api_keys', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  return { userId, apiKey };
}

async function grantCustomRole(
  tenantId: string,
  userId: string,
  roleName: string,
  licenseActions: Array<'create' | 'read' | 'update' | 'delete'>,
): Promise<void> {
  const roleId = randomUUID();
  await table(tenantId, 'roles').insert({
    tenant: tenantId,
    role_id: roleId,
    role_name: roleName,
    description: `Custom license role ${roleName}`,
    ...(hasColumn('roles', 'msp') ? { msp: true } : {}),
    ...(hasColumn('roles', 'client') ? { client: false } : {}),
    ...(hasColumn('roles', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('roles', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  await table(tenantId, 'user_roles').insert({
    tenant: tenantId,
    user_id: userId,
    role_id: roleId,
    ...(hasColumn('user_roles', 'created_at') ? { created_at: db.fn.now() } : {}),
  });

  if (licenseActions.length === 0) return;

  const permRows = await table(tenantId, 'permissions')
    .where({ resource: 'license', msp: true, client: false })
    .whereIn('action', licenseActions)
    .select('permission_id');

  expect(permRows).toHaveLength(licenseActions.length);

  await table(tenantId, 'role_permissions').insert(
    permRows.map((perm: any) => ({
      tenant: tenantId,
      role_id: roleId,
      permission_id: perm.permission_id,
      ...(hasColumn('role_permissions', 'created_at') ? { created_at: db.fn.now() } : {}),
    })),
  );
}

async function seedPsaTenant(label: string): Promise<TenantFixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name')
      ? { company_name: `License REST ${label}` }
      : { client_name: `License REST ${label}` }),
    email: `lic-rest-${label.toLowerCase()}-${tenantId.slice(0, 8)}@example.com`,
    ...(hasColumn('tenants', 'product_code') ? { product_code: 'psa' } : {}),
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  // Seed default PSA roles (including legacy Manager to verify all default grants)
  const roleByKey = new Map<string, string>();
  for (const roleDef of DEFAULT_ROLES.psa) {
    const roleId = randomUUID();
    roleByKey.set(roleDef.key, roleId);
    await table(tenantId, 'roles').insert({
      tenant: tenantId,
      role_id: roleId,
      role_name: roleDef.roleName,
      description: `Default PSA role ${roleDef.roleName}`,
      ...(hasColumn('roles', 'msp') ? { msp: roleDef.msp } : {}),
      ...(hasColumn('roles', 'client') ? { client: roleDef.client } : {}),
      ...(hasColumn('roles', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('roles', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  // Run the forward reconciliation migration to provision license:* permissions and grants
  await addLicensePermissionsMigration.up(db);

  const admin = await insertUserAndKey(tenantId, 'admin', 'Admin', 'User');
  const reader = await insertUserAndKey(tenantId, 'reader', 'Read', 'Only');
  const updater = await insertUserAndKey(tenantId, 'updater', 'Seat', 'Updater');
  const noPerm = await insertUserAndKey(tenantId, 'noperm', 'No', 'Access');
  const holderUser = await insertUserAndKey(tenantId, 'holder', 'Morgan', 'Tech');

  await table(tenantId, 'user_roles').insert({
    tenant: tenantId,
    user_id: admin.userId,
    role_id: roleByKey.get('msp:Admin')!,
    ...(hasColumn('user_roles', 'created_at') ? { created_at: db.fn.now() } : {}),
  });

  await grantCustomRole(tenantId, reader.userId, 'License Reader Only', ['read']);
  await grantCustomRole(tenantId, updater.userId, 'License Read+Update Only', ['read', 'update']);
  await grantCustomRole(tenantId, noPerm.userId, 'No License Perms', []);

  const mspClientId = randomUUID();
  const clientId = randomUUID();
  const otherClientId = randomUUID();
  for (const [id, name] of [
    [mspClientId, 'MSP Own Co'],
    [clientId, `Acme ${label}`],
    [otherClientId, `Globex ${label}`],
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

  const softwareId = randomUUID();
  await table(tenantId, 'software_catalog').insert({
    tenant: tenantId,
    software_id: softwareId,
    name: 'Microsoft 365 Business Premium',
    publisher: 'Microsoft',
    normalized_name: `microsoft 365 business premium ${softwareId.slice(0, 6)}`,
  });

  const vendorId = randomUUID();
  await table(tenantId, 'vendors').insert({
    tenant: tenantId,
    vendor_id: vendorId,
    vendor_name: `Pax8 ${vendorId.slice(0, 6)}`,
    is_active: true,
  });

  const contactId = randomUUID();
  const contact2Id = randomUUID();
  for (const [id, fullName, slug] of [
    [contactId, 'Jane Doe', 'jane'],
    [contact2Id, 'John Smith', 'john'],
  ] as const) {
    await table(tenantId, 'contacts').insert({
      tenant: tenantId,
      contact_name_id: id,
      client_id: clientId,
      full_name: fullName,
      email: `${slug}.${tenantId.slice(0, 6)}@example.com`,
      ...(hasColumn('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
      ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
      ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
    });
  }

  const clientAssetId = randomUUID();
  await table(tenantId, 'assets').insert({
    tenant: tenantId,
    asset_id: clientAssetId,
    asset_type: 'unknown',
    client_id: clientId,
    ownership: 'client',
    asset_tag: `LIC-TAG-${clientAssetId.slice(0, 8)}`,
    name: 'Acme Design Laptop',
    status: 'active',
  });

  return {
    tenantId,
    adminApiKey: admin.apiKey,
    readerApiKey: reader.apiKey,
    updaterApiKey: updater.apiKey,
    noPermApiKey: noPerm.apiKey,
    adminUserId: admin.userId,
    holderUserId: holderUser.userId,
    mspClientId,
    clientId,
    otherClientId,
    softwareId,
    vendorId,
    contactId,
    contact2Id,
    clientAssetId,
  };
}

async function cleanupTenant(tenant: string): Promise<void> {
  for (const name of [
    'checkouts',
    'software_licenses',
    'asset_history',
    'assets',
    'contacts',
    'software_catalog',
    'vendors',
    'tenant_companies',
    'clients',
    'api_keys',
    'user_roles',
    'role_permissions',
    'permissions',
    'roles',
    'users',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

function makeRequest(
  tenantId: string,
  apiKey: string,
  urlPath: string,
  init: { method?: string; body?: unknown } = {},
): NextRequest {
  return new NextRequest(`http://localhost${urlPath}`, {
    method: init.method ?? 'GET',
    headers: {
      'x-api-key': apiKey,
      'x-tenant-id': tenantId,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

describe('software licenses REST API, RBAC, and protected product keys (F045, F046, F051, T022)', () => {
  let fxA: TenantFixture;
  let fxB: TenantFixture;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';

    originalSecretBasePath = process.env.SECRET_FS_BASE_PATH;
    secretRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alga-license-secrets-'));
    fs.chmodSync(secretRootDir, 0o700);
    process.env.SECRET_FS_BASE_PATH = secretRootDir;
    secretProvider = new FileSystemSecretProvider();

    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients', 'contacts', 'roles', 'user_roles', 'permissions', 'role_permissions', 'api_keys']) {
      columns[name] = await tenantDb(db, '__licenses_rest_schema__')
        .unscoped(name, 'schema introspection')
        .columnInfo();
    }

    licensesRoute = await import('../../app/api/v1/licenses/route');
    licenseDetailRoute = await import('../../app/api/v1/licenses/[id]/route');
    productKeyRoute = await import('../../app/api/v1/licenses/[id]/product-key/route');
    seatsRoute = await import('../../app/api/v1/licenses/[id]/seats/route');
    seatCheckoutRoute = await import('../../app/api/v1/licenses/[id]/seats/checkout/route');
    seatCheckInRoute = await import('../../app/api/v1/licenses/[id]/seats/[checkoutId]/checkin/route');

    fxA = await seedPsaTenant('Alpha');
    fxB = await seedPsaTenant('Beta');
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) {
      await cleanupTenant(tenant);
    }
    await db?.destroy().catch(() => undefined);
    if (originalSecretBasePath === undefined) {
      delete process.env.SECRET_FS_BASE_PATH;
    } else {
      process.env.SECRET_FS_BASE_PATH = originalSecretBasePath;
    }
    if (secretRootDir) {
      fs.rmSync(secretRootDir, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT);

  it('T022 / F046: provisions license:create|read|update|delete with expected default PSA role grants', async () => {
    const permRows = await table(fxA.tenantId, 'permissions')
      .where({ resource: 'license' })
      .select('permission_id', 'action', 'msp', 'client');

    expect(permRows.map((row: any) => row.action).sort()).toEqual(['create', 'delete', 'read', 'update']);
    for (const row of permRows) {
      expect(row.msp).toBe(true);
      expect(row.client).toBe(false);
    }

    const permIdToAction = new Map<string, string>(
      permRows.map((row: any) => [row.permission_id, row.action]),
    );
    const roles = await table(fxA.tenantId, 'roles').select('role_id', 'role_name', 'msp', 'client');
    const grants = await table(fxA.tenantId, 'role_permissions')
      .whereIn('permission_id', Array.from(permIdToAction.keys()))
      .select('role_id', 'permission_id');

    const actionsForRole = (roleName: string, msp: boolean): string[] => {
      const role = roles.find((r: any) => r.role_name === roleName && r.msp === msp);
      expect(role, `missing role ${msp ? 'msp' : 'client'}:${roleName}`).toBeDefined();
      return grants
        .filter((g: any) => g.role_id === role.role_id)
        .map((g: any) => permIdToAction.get(g.permission_id)!)
        .sort();
    };

    expect(actionsForRole('Admin', true)).toEqual(['create', 'delete', 'read', 'update']);
    expect(actionsForRole('Manager', true)).toEqual(['create', 'read', 'update']);
    expect(actionsForRole('Technician', true)).toEqual(['create', 'read', 'update']);
    expect(actionsForRole('Dispatcher', true)).toEqual(['read']);
    expect(actionsForRole('Finance', true)).toEqual(['read']);
    expect(actionsForRole('Project Manager', true)).toEqual(['read']);

    // Client roles must never receive MSP license permissions
    expect(actionsForRole('Admin', false)).toEqual([]);
    expect(actionsForRole('Finance', false)).toEqual([]);
    expect(actionsForRole('User', false)).toEqual([]);
  });

  it('T022 / F045: stores product key in tenant secret provider, masks in create/list/detail/update, gates reveal on license:update, and cleans up on clear/delete', async () => {
    const initialKey = 'M365-PROD-KEY-9942';
    const rotatedKey = 'ROTATED-KEY-7711';

    // 1. Create license with product key
    const createRes = await licensesRoute.POST(
      makeRequest(fxA.tenantId, fxA.adminApiKey, '/api/v1/licenses', {
        method: 'POST',
        body: {
          name: 'Microsoft 365 E3',
          client_id: fxA.clientId,
          software_id: fxA.softwareId,
          vendor_id: fxA.vendorId,
          manufacturer: 'Microsoft',
          seats: 5,
          product_key: initialKey,
          licensed_to_name: 'Acme IT',
          licensed_to_email: 'it@acme.example.com',
          purchase_cost: 120000,
          purchase_cost_currency: 'eur',
          order_number: 'PO-2026-001',
          reassignable: true,
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(createRes.status).toBe(201);
    const createRawText = await createRes.text();
    expect(createRawText).not.toContain(initialKey);

    const createdBody = JSON.parse(createRawText);
    const licenseId: string = createdBody.data.license_id;
    expect(createdBody.data).toMatchObject({
      license_id: licenseId,
      name: 'Microsoft 365 E3',
      client_id: fxA.clientId,
      client_name: 'Acme Alpha',
      software_id: fxA.softwareId,
      software_name: 'Microsoft 365 Business Premium',
      vendor_id: fxA.vendorId,
      seats: 5,
      seats_used: 0,
      seats_available: 5,
      purchase_cost: 120000,
      purchase_cost_currency: 'EUR',
      has_product_key: true,
      product_key_masked: '••••••••••••••9942',
    });
    expect('product_key' in createdBody.data).toBe(false);

    // Verify stored in secret provider and NOT in Postgres
    const secretName = licenseProductKeySecretName(licenseId);
    expect(await secretProvider.getTenantSecret(fxA.tenantId, secretName)).toBe(initialKey);
    const dbRow = await table(fxA.tenantId, 'software_licenses').where({ license_id: licenseId }).first();
    expect(dbRow).toBeDefined();
    expect(JSON.stringify(dbRow)).not.toContain(initialKey);

    // 2. List endpoint never exposes plaintext key
    const listRes = await licensesRoute.GET(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses?client_id=${fxA.clientId}`),
      { params: Promise.resolve({}) },
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(initialKey);
    const listBody = JSON.parse(listText);
    expect(listBody.data.some((item: any) => item.license_id === licenseId)).toBe(true);
    const listed = listBody.data.find((item: any) => item.license_id === licenseId);
    expect(listed.has_product_key).toBe(true);
    expect(listed.product_key_masked).toBe('••••••••••••••9942');
    expect('product_key' in listed).toBe(false);

    // 3. Detail endpoint never exposes plaintext key
    const detailRes = await licenseDetailRoute.GET(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${licenseId}`),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(detailRes.status).toBe(200);
    const detailText = await detailRes.text();
    expect(detailText).not.toContain(initialKey);
    expect(JSON.parse(detailText).data.product_key_masked).toBe('••••••••••••••9942');

    // 4. Reveal endpoint: 403 for license:read-only caller; 200 + Cache-Control: no-store for license:update
    const revealDenied = await productKeyRoute.GET(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${licenseId}/product-key`),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(revealDenied.status).toBe(403);
    expect(await revealDenied.text()).not.toContain(initialKey);

    const revealAllowed = await productKeyRoute.GET(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${licenseId}/product-key`),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(revealAllowed.status).toBe(200);
    expect(revealAllowed.headers.get('cache-control')).toBe('no-store');
    expect(await revealAllowed.json()).toMatchObject({
      success: true,
      data: {
        license_id: licenseId,
        product_key: initialKey,
      },
    });

    // 5. Update omitting product_key preserves existing secret
    const patchPreserving = await licenseDetailRoute.PATCH(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${licenseId}`, {
        method: 'PATCH',
        body: { notes: 'Renewed annually' },
      }),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(patchPreserving.status).toBe(200);
    const patchPreservingText = await patchPreserving.text();
    expect(patchPreservingText).not.toContain(initialKey);
    expect(JSON.parse(patchPreservingText).data).toMatchObject({
      notes: 'Renewed annually',
      has_product_key: true,
      product_key_masked: '••••••••••••••9942',
    });
    expect(await secretProvider.getTenantSecret(fxA.tenantId, secretName)).toBe(initialKey);

    // 6. Update with new product_key rotates secret (still masked in response)
    const patchRotate = await licenseDetailRoute.PUT(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${licenseId}`, {
        method: 'PUT',
        body: { product_key: rotatedKey },
      }),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(patchRotate.status).toBe(200);
    const patchRotateText = await patchRotate.text();
    expect(patchRotateText).not.toContain(rotatedKey);
    expect(JSON.parse(patchRotateText).data).toMatchObject({
      has_product_key: true,
      product_key_masked: '••••••••••••7711',
    });
    expect(await secretProvider.getTenantSecret(fxA.tenantId, secretName)).toBe(rotatedKey);

    // 7. Update with null clears secret
    const patchClear = await licenseDetailRoute.PATCH(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${licenseId}`, {
        method: 'PATCH',
        body: { product_key: null },
      }),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(patchClear.status).toBe(200);
    expect(await patchClear.json()).toMatchObject({
      data: {
        has_product_key: false,
        product_key_masked: null,
      },
    });
    expect(await secretProvider.getTenantSecret(fxA.tenantId, secretName)).toBeUndefined();

    // Re-set a key, then delete the license and verify secret is removed
    await licenseDetailRoute.PATCH(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${licenseId}`, {
        method: 'PATCH',
        body: { product_key: 'DELETE-ME-1234' },
      }),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(await secretProvider.getTenantSecret(fxA.tenantId, secretName)).toBe('DELETE-ME-1234');

    const delRes = await licenseDetailRoute.DELETE(
      makeRequest(fxA.tenantId, fxA.adminApiKey, `/api/v1/licenses/${licenseId}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: licenseId }) },
    );
    expect(delRes.status).toBe(200);
    expect(await secretProvider.getTenantSecret(fxA.tenantId, secretName)).toBeUndefined();
  });

  it('T022 / F051: enforces RBAC across CRUD and seat endpoints, manages seat checkout/check-in, and guards open seats / non-reassignable / cross-license checkouts', async () => {
    // 1. RBAC denials
    expect((await licensesRoute.GET(
      makeRequest(fxA.tenantId, fxA.noPermApiKey, '/api/v1/licenses'),
      { params: Promise.resolve({}) },
    )).status).toBe(403);

    expect((await licensesRoute.POST(
      makeRequest(fxA.tenantId, fxA.readerApiKey, '/api/v1/licenses', {
        method: 'POST',
        body: { name: 'Unauthorized License', seats: 1 },
      }),
      { params: Promise.resolve({}) },
    )).status).toBe(403);

    // Create two licenses (one reassignable with 2 seats, one non-reassignable with 1 seat)
    const lic1Res = await licensesRoute.POST(
      makeRequest(fxA.tenantId, fxA.adminApiKey, '/api/v1/licenses', {
        method: 'POST',
        body: {
          name: 'JetBrains All Products',
          client_id: fxA.clientId,
          seats: 2,
          reassignable: true,
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(lic1Res.status).toBe(201);
    const lic1Id: string = (await lic1Res.json()).data.license_id;

    const lic2Res = await licensesRoute.POST(
      makeRequest(fxA.tenantId, fxA.adminApiKey, '/api/v1/licenses', {
        method: 'POST',
        body: {
          name: 'OEM Single Device License',
          client_id: fxA.clientId,
          seats: 1,
          reassignable: false,
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(lic2Res.status).toBe(201);
    const lic2Id: string = (await lic2Res.json()).data.license_id;

    // Reader cannot update, delete, checkout, or checkin
    expect((await licenseDetailRoute.PATCH(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${lic1Id}`, {
        method: 'PATCH',
        body: { seats: 3 },
      }),
      { params: Promise.resolve({ id: lic1Id }) },
    )).status).toBe(403);

    expect((await licenseDetailRoute.DELETE(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: lic1Id }) },
    )).status).toBe(403);

    expect((await seatCheckoutRoute.POST(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${lic1Id}/seats/checkout`, {
        method: 'POST',
        body: { holder: { kind: 'contact', id: fxA.contactId } },
      }),
      { params: Promise.resolve({ id: lic1Id }) },
    )).status).toBe(403);

    // 2. Check out 2 seats (contact + asset) on lic1
    const seat1Res = await seatCheckoutRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}/seats/checkout`, {
        method: 'POST',
        body: {
          holder: { kind: 'contact', id: fxA.contactId },
          checkout_note: 'Primary developer seat',
          expected_checkin_at: '2027-06-01T12:00:00.000Z',
        },
      }),
      { params: Promise.resolve({ id: lic1Id }) },
    );
    expect(seat1Res.status).toBe(201);
    const seat1 = (await seat1Res.json()).data;
    expect(seat1).toMatchObject({
      item_kind: 'license',
      item_id: lic1Id,
      holder_kind: 'contact',
      holder_id: fxA.contactId,
      holder_name: 'Jane Doe',
      source: 'api',
      state: 'open',
      checkout_note: 'Primary developer seat',
    });

    const seat2Res = await seatCheckoutRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}/seats/checkout`, {
        method: 'POST',
        body: {
          holder: { kind: 'asset', id: fxA.clientAssetId },
        },
      }),
      { params: Promise.resolve({ id: lic1Id }) },
    );
    expect(seat2Res.status).toBe(201);
    const seat2 = (await seat2Res.json()).data;
    expect(seat2.holder_name).toBe('Acme Design Laptop');

    // 3rd seat is exhausted -> 409 CONFLICT
    const exhaustedRes = await seatCheckoutRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}/seats/checkout`, {
        method: 'POST',
        body: { holder: { kind: 'user', id: fxA.holderUserId } },
      }),
      { params: Promise.resolve({ id: lic1Id }) },
    );
    expect(exhaustedRes.status).toBe(409);

    // Cannot reduce seats below seats_used (2) -> 409 CONFLICT
    const shrinkRes = await licenseDetailRoute.PATCH(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}`, {
        method: 'PATCH',
        body: { seats: 1 },
      }),
      { params: Promise.resolve({ id: lic1Id }) },
    );
    expect(shrinkRes.status).toBe(409);

    // Cannot change client_id while seats are checked out -> 409 CONFLICT
    const clientChangeRes = await licenseDetailRoute.PATCH(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}`, {
        method: 'PATCH',
        body: { client_id: fxA.otherClientId },
      }),
      { params: Promise.resolve({ id: lic1Id }) },
    );
    expect(clientChangeRes.status).toBe(409);

    // Cannot delete license while seats are open -> 409 CONFLICT
    const deleteBlockedRes = await licenseDetailRoute.DELETE(
      makeRequest(fxA.tenantId, fxA.adminApiKey, `/api/v1/licenses/${lic1Id}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: lic1Id }) },
    );
    expect(deleteBlockedRes.status).toBe(409);

    // List seats (open)
    const openSeatsRes = await seatsRoute.GET(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${lic1Id}/seats`),
      { params: Promise.resolve({ id: lic1Id }) },
    );
    expect(openSeatsRes.status).toBe(200);
    expect((await openSeatsRes.json()).data).toHaveLength(2);

    // Cross-license checkout ID rejection: trying to check in lic1's seat through lic2's URL -> 404
    const crossLicenseCheckIn = await seatCheckInRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic2Id}/seats/${seat1.checkout_id}/checkin`, {
        method: 'POST',
        body: { checkin_note: 'Wrong license path' },
      }),
      { params: Promise.resolve({ id: lic2Id, checkoutId: seat1.checkout_id }) },
    );
    expect(crossLicenseCheckIn.status).toBe(404);

    // Reader cannot check in a seat -> 403
    expect((await seatCheckInRoute.POST(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${lic1Id}/seats/${seat1.checkout_id}/checkin`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: lic1Id, checkoutId: seat1.checkout_id }) },
    )).status).toBe(403);

    // Check in seat1 -> 200, frees seat
    const checkInRes = await seatCheckInRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}/seats/${seat1.checkout_id}/checkin`, {
        method: 'POST',
        body: { checkin_note: 'Returned by Jane' },
      }),
      { params: Promise.resolve({ id: lic1Id, checkoutId: seat1.checkout_id }) },
    );
    expect(checkInRes.status).toBe(200);
    expect((await checkInRes.json()).data).toMatchObject({
      checkout_id: seat1.checkout_id,
      state: 'closed',
      checkin_note: 'Returned by Jane',
    });

    // Double check-in -> 409 CONFLICT
    const doubleCheckIn = await seatCheckInRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic1Id}/seats/${seat1.checkout_id}/checkin`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: lic1Id, checkoutId: seat1.checkout_id }) },
    );
    expect(doubleCheckIn.status).toBe(409);

    // Seat listing filters open vs closed vs all
    expect((await (await seatsRoute.GET(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${lic1Id}/seats?status=open`),
      { params: Promise.resolve({ id: lic1Id }) },
    )).json()).data).toHaveLength(1);
    expect((await (await seatsRoute.GET(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${lic1Id}/seats?status=closed`),
      { params: Promise.resolve({ id: lic1Id }) },
    )).json()).data).toHaveLength(1);
    expect((await (await seatsRoute.GET(
      makeRequest(fxA.tenantId, fxA.readerApiKey, `/api/v1/licenses/${lic1Id}/seats?status=all`),
      { params: Promise.resolve({ id: lic1Id }) },
    )).json()).data).toHaveLength(2);

    // Non-reassignable license check-in refusal -> 409 CONFLICT
    const oemSeatRes = await seatCheckoutRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic2Id}/seats/checkout`, {
        method: 'POST',
        body: { holder: { kind: 'contact', id: fxA.contact2Id } },
      }),
      { params: Promise.resolve({ id: lic2Id }) },
    );
    expect(oemSeatRes.status).toBe(201);
    const oemCheckoutId = (await oemSeatRes.json()).data.checkout_id;

    const oemCheckInRes = await seatCheckInRoute.POST(
      makeRequest(fxA.tenantId, fxA.updaterApiKey, `/api/v1/licenses/${lic2Id}/seats/${oemCheckoutId}/checkin`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: lic2Id, checkoutId: oemCheckoutId }) },
    );
    expect(oemCheckInRes.status).toBe(409);
  });

  it('T022: isolates licenses and product key reveal strictly across tenants', async () => {
    const createRes = await licensesRoute.POST(
      makeRequest(fxA.tenantId, fxA.adminApiKey, '/api/v1/licenses', {
        method: 'POST',
        body: {
          name: 'Tenant A Confidential License',
          client_id: fxA.clientId,
          seats: 3,
          product_key: 'TENANT-A-ONLY-4321',
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(createRes.status).toBe(201);
    const licenseAId: string = (await createRes.json()).data.license_id;

    // Tenant B admin cannot read, update, delete, reveal key, list seats, or check out on Tenant A's license
    expect((await licenseDetailRoute.GET(
      makeRequest(fxB.tenantId, fxB.adminApiKey, `/api/v1/licenses/${licenseAId}`),
      { params: Promise.resolve({ id: licenseAId }) },
    )).status).toBe(404);

    const revealCrossTenant = await productKeyRoute.GET(
      makeRequest(fxB.tenantId, fxB.adminApiKey, `/api/v1/licenses/${licenseAId}/product-key`),
      { params: Promise.resolve({ id: licenseAId }) },
    );
    expect(revealCrossTenant.status).toBe(404);
    expect(await revealCrossTenant.text()).not.toContain('TENANT-A-ONLY-4321');

    expect((await licenseDetailRoute.PATCH(
      makeRequest(fxB.tenantId, fxB.adminApiKey, `/api/v1/licenses/${licenseAId}`, {
        method: 'PATCH',
        body: { name: 'Hijacked' },
      }),
      { params: Promise.resolve({ id: licenseAId }) },
    )).status).toBe(404);

    expect((await licenseDetailRoute.DELETE(
      makeRequest(fxB.tenantId, fxB.adminApiKey, `/api/v1/licenses/${licenseAId}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: licenseAId }) },
    )).status).toBe(404);

    expect((await seatsRoute.GET(
      makeRequest(fxB.tenantId, fxB.adminApiKey, `/api/v1/licenses/${licenseAId}/seats`),
      { params: Promise.resolve({ id: licenseAId }) },
    )).status).toBe(404);

    expect((await seatCheckoutRoute.POST(
      makeRequest(fxB.tenantId, fxB.adminApiKey, `/api/v1/licenses/${licenseAId}/seats/checkout`, {
        method: 'POST',
        body: { holder: { kind: 'contact', id: fxB.contactId } },
      }),
      { params: Promise.resolve({ id: licenseAId }) },
    )).status).toBe(404);
  });
});
