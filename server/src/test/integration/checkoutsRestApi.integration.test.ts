/**
 * Plan 2026-11-09-asset-checkout-parity — S35 Checkouts over REST (F070, F071, T033).
 *
 * Real DB, real route handlers and API keys. Covers:
 *  - POST /api/v1/checkouts (asset to contact), PATCH due date into the past, GET ?status=overdue, the
 *    `asset.checkin_due` dedupe keys re-arming with the date, POST /checkin, then the item_kind / holder_kind /
 *    client_id filters;
 *  - requested (strict-custody self-checkout) behaviour on check-in and in the list;
 *  - per-row authorization of the list across item kinds, and 403 / 404 gates;
 *  - GET /api/v1/assets/{id}/assignments: same keys and values as the legacy asset_assignments rows, served from the
 *    ledger, excluding requested/rejected checkouts.
 */
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { setAssetAssignee } from '@alga-psa/shared/models/assetAssignmentModel';
import { recordStockMovement } from '@alga-psa/shared/lib/inventory/stockMovements';
import { createDateTriggerScanHandler } from '../../../../packages/jobs/src/lib/handlers/dateTriggerScanHandler';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const mocks = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: mocks.publish,
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
const cleanupTenants = new Set<string>();

let db: Knex;
let checkoutsRoute: typeof import('../../app/api/v1/checkouts/route');
let checkoutDetailRoute: typeof import('../../app/api/v1/checkouts/[id]/route');
let checkinRoute: typeof import('../../app/api/v1/checkouts/[id]/checkin/route');
let assignmentsRoute: typeof import('../../app/api/v1/assets/[id]/assignments/route');
let assetCheckinDueSource: typeof import('../../../../packages/jobs/src/lib/dateTriggers/sources/assetCheckinDue').assetCheckinDueSource;

const has = (name: string, column: string) => Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__checkouts_rest_fixture__').unscoped(name, 'checkouts REST integration fixture');

type Fixture = {
  tenantId: string;
  adminKey: string;
  adminUserId: string;
  readerKey: string;
  noPermKey: string;
  clientId: string;
  otherClientId: string;
  mspClientId: string;
  contactId: string;
  assetId: string;
  otherAssetId: string;
  mspAssetId: string;
  licenseId: string;
};

async function insertUserAndKey(tenantId: string, slug: string) {
  const userId = randomUUID();
  await table(tenantId, 'users').insert({
    tenant: tenantId, user_id: userId, username: `co-${slug}-${tenantId.slice(0, 8)}`, hashed_password: 'not-used',
    first_name: slug, last_name: 'Tester',
    ...(has('users', 'email') ? { email: `co-${slug}-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(has('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(has('users', 'is_inactive') ? { is_inactive: false } : {}),
  });
  const apiKey = `co-key-${slug}-${randomUUID()}`;
  await table(tenantId, 'api_keys').insert({
    tenant: tenantId, api_key_id: randomUUID(), user_id: userId,
    api_key: createHash('sha256').update(apiKey).digest('hex'), description: `checkouts REST (${slug})`, active: true,
    ...(has('api_keys', 'usage_count') ? { usage_count: 0 } : {}),
  });
  return { userId, apiKey };
}

async function grant(tenantId: string, userId: string, roleName: string, perms: Array<[string, string]>) {
  const roleId = randomUUID();
  await table(tenantId, 'roles').insert({
    tenant: tenantId, role_id: roleId, role_name: roleName, description: roleName,
    ...(has('roles', 'msp') ? { msp: true } : {}), ...(has('roles', 'client') ? { client: false } : {}),
  });
  await table(tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  for (const [resource, action] of perms) {
    let perm = await table(tenantId, 'permissions').where({ resource, action, msp: true, client: false }).first('permission_id');
    if (!perm) {
      perm = { permission_id: randomUUID() };
      await table(tenantId, 'permissions').insert({ tenant: tenantId, permission_id: perm.permission_id, resource, action, msp: true, client: false });
    }
    await table(tenantId, 'role_permissions').insert({ tenant: tenantId, role_id: roleId, permission_id: perm.permission_id });
  }
}

async function seed(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);
  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(has('tenants', 'company_name') ? { company_name: `Checkouts REST ${label}` } : { client_name: `Checkouts REST ${label}` }),
    email: `co-rest-${tenantId.slice(0, 8)}@example.com`,
    ...(has('tenants', 'product_code') ? { product_code: 'psa' } : {}),
  });
  const admin = await insertUserAndKey(tenantId, 'admin');
  const reader = await insertUserAndKey(tenantId, 'reader');
  const noPerm = await insertUserAndKey(tenantId, 'noperm');
  await grant(tenantId, admin.userId, 'Checkout Admin', [
    ['asset', 'read'], ['asset', 'update'], ['ticket', 'read'], ['license', 'read'], ['license', 'update'], ['inventory', 'read'], ['inventory', 'update'],
  ]);
  await grant(tenantId, reader.userId, 'Asset Reader', [['asset', 'read']]);
  await grant(tenantId, noPerm.userId, 'Nothing', []);

  const [mspClientId, clientId, otherClientId] = [randomUUID(), randomUUID(), randomUUID()];
  for (const [id, name] of [[mspClientId, 'MSP Own'], [clientId, 'Acme'], [otherClientId, 'Globex']] as const) {
    await table(tenantId, 'clients').insert({ tenant: tenantId, client_id: id, client_name: name });
  }
  await table(tenantId, 'tenant_companies').insert({ tenant: tenantId, client_id: mspClientId, is_default: true });

  const contactId = randomUUID();
  await table(tenantId, 'contacts').insert({
    tenant: tenantId, contact_name_id: contactId, client_id: clientId, full_name: 'Jane Doe',
    email: `jane.${tenantId.slice(0, 6)}@example.com`, ...(has('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
  });

  const [assetId, otherAssetId, mspAssetId] = [randomUUID(), randomUUID(), randomUUID()];
  for (const [id, client, name, ownership] of [
    [assetId, clientId, 'Acme Laptop', 'client'],
    [otherAssetId, otherClientId, 'Globex Laptop', 'client'],
    [mspAssetId, mspClientId, 'MSP Loaner', 'msp'],
  ] as const) {
    await table(tenantId, 'assets').insert({
      tenant: tenantId, asset_id: id, asset_type: 'unknown', client_id: client, ownership,
      asset_tag: `CO-${id.slice(0, 8)}`, name, status: 'active',
    });
  }
  const licenseId = randomUUID();
  await table(tenantId, 'software_licenses').insert({ tenant: tenantId, license_id: licenseId, name: 'Office', seats: 5, client_id: clientId });
  return { tenantId, adminKey: admin.apiKey, adminUserId: admin.userId, readerKey: reader.apiKey, noPermKey: noPerm.apiKey, clientId, otherClientId, mspClientId, contactId, assetId, otherAssetId, mspAssetId, licenseId };
}

async function cleanupTenant(tenant: string) {
  // stock_movements is append-only: bypass the trigger locally so the catalog/location rows can be removed.
  await db
    .transaction(async (trx) => {
      await trx.raw("SET LOCAL session_replication_role = 'replica'");
      await tenantDb(trx, tenant).table('stock_movements').del();
    })
    .catch(() => undefined);
  for (const name of ['stock_levels', 'product_inventory_settings', 'stock_locations', 'service_catalog', 'service_types']) {
    await table(tenant, name).del().catch(() => undefined);
  }
  for (const name of [
    'date_trigger_emissions', 'checkouts', 'asset_assignments', 'asset_history', 'software_licenses', 'assets', 'contacts',
    'asset_checkout_settings', 'tenant_companies', 'clients', 'api_keys', 'user_roles', 'role_permissions', 'permissions', 'roles', 'users',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

function req(fx: Fixture, key: string, urlPath: string, init: { method?: string; body?: unknown } = {}) {
  return new NextRequest(`http://localhost${urlPath}`, {
    method: init.method ?? 'GET',
    headers: { 'x-api-key': key, 'x-tenant-id': fx.tenantId, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

describe('checkout ledger REST API (F070, F071, T033)', () => {
  let fx: Fixture;
  let other: Fixture;

  const call = async (handler: (r: NextRequest, c: any) => Promise<Response>, r: NextRequest, id?: string) => {
    const res = await handler(r, { params: Promise.resolve(id ? { id } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const list = (query: string, key = fx.adminKey) => call(checkoutsRoute.GET as any, req(fx, key, `/api/v1/checkouts${query}`));
  const emissionKeys = async (checkoutId: string) =>
    (await table(fx.tenantId, 'date_trigger_emissions').where({ entity_id: checkoutId }).select('dedupe_key')).map((r: any) => String(r.dedupe_key)).sort();
  const scan = async (day: string) => {
    const handler = createDateTriggerScanHandler(undefined, () => new Date(`${day}T12:00:00.000Z`), async () => 'UTC', async () => ({ knex: db }));
    await handler({ tenantId: fx.tenantId });
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    for (const name of ['tenants', 'users', 'clients', 'contacts', 'roles', 'user_roles', 'permissions', 'role_permissions', 'api_keys']) {
      columns[name] = await unscoped(name).columnInfo();
    }
    checkoutsRoute = await import('../../app/api/v1/checkouts/route');
    checkoutDetailRoute = await import('../../app/api/v1/checkouts/[id]/route');
    checkinRoute = await import('../../app/api/v1/checkouts/[id]/checkin/route');
    assignmentsRoute = await import('../../app/api/v1/assets/[id]/assignments/route');
    ({ assetCheckinDueSource } = await import('../../../../packages/jobs/src/lib/dateTriggers/sources/assetCheckinDue'));
    mocks.publish.mockResolvedValue(undefined);
    fx = await seed('Alpha');
    other = await seed('Beta');
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('checks out, re-dates into the past (overdue + trigger re-arm), checks in, and filters the ledger', async () => {
    const created = await call(checkoutsRoute.POST as any, req(fx, fx.adminKey, '/api/v1/checkouts', {
      method: 'POST',
      body: { item_kind: 'asset', item_id: fx.assetId, holder_kind: 'contact', holder_id: fx.contactId, expected_checkin_at: '2099-01-01', note: 'first' },
    }));
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ item_kind: 'asset', state: 'open', source: 'api', is_overdue: false, client_id: fx.clientId, checkout_note: 'first' });
    const checkoutId = created.body.data.checkout_id as string;

    expect((await list('?status=overdue')).body.data.map((r: any) => r.checkout_id)).not.toContain(checkoutId);

    // PATCH validation: at least one field; unknown/malformed rejected.
    expect((await call(checkoutDetailRoute.PATCH as any, req(fx, fx.adminKey, `/api/v1/checkouts/${checkoutId}`, { method: 'PATCH', body: {} }), checkoutId)).status).toBe(400);
    expect((await call(checkoutDetailRoute.PATCH as any, req(fx, fx.adminKey, `/api/v1/checkouts/${checkoutId}`, { method: 'PATCH', body: { expected_checkin_at: 'soon' } }), checkoutId)).status).toBe(400);

    const patch = (body: unknown) => call(checkoutDetailRoute.PATCH as any, req(fx, fx.adminKey, `/api/v1/checkouts/${checkoutId}`, { method: 'PATCH', body }), checkoutId);
    const first = await patch({ expected_checkin_at: '2020-01-02', note: 'edited' });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ is_overdue: true, checkout_note: 'edited', expected_checkin_at: '2020-01-02T00:00:00.000Z' });

    const overdue = await list('?status=overdue');
    expect(overdue.body.data.map((r: any) => r.checkout_id)).toContain(checkoutId);
    expect(overdue.body.data.find((r: any) => r.checkout_id === checkoutId).is_overdue).toBe(true);

    await scan('2020-01-02');
    await scan('2020-01-03');
    const firstKeys = await emissionKeys(checkoutId);
    expect(firstKeys.some((k) => k.includes('2020-01-02'))).toBe(true);

    // A note-only edit does not touch the date or the trigger ledger.
    expect((await patch({ note: 'again' })).body.data.expected_checkin_at).toBe('2020-01-02T00:00:00.000Z');

    await patch({ expected_checkin_at: '2020-01-10' });
    await scan('2020-01-10');
    const secondKeys = await emissionKeys(checkoutId);
    expect(secondKeys.some((k) => k.includes('2020-01-10'))).toBe(true);
    expect(secondKeys.length).toBeGreaterThan(firstKeys.length);
    const occurrences = await assetCheckinDueSource.findOccurrences(db, fx.tenantId, '2020-01-01', '2020-01-31');
    expect(occurrences.filter((o) => o.entityId === checkoutId).map((o) => o.cycleKey)).toContain('due:2020-01-10');

    const closed = await call(checkinRoute.POST as any, req(fx, fx.adminKey, `/api/v1/checkouts/${checkoutId}/checkin`, { method: 'POST', body: { note: 'back' } }), checkoutId);
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({ state: 'closed', checkin_note: 'back', is_overdue: false });
    expect((await list('?status=overdue')).body.data.map((r: any) => r.checkout_id)).not.toContain(checkoutId);

    // A closed checkout can be neither checked in again nor edited.
    const again = await call(checkinRoute.POST as any, req(fx, fx.adminKey, `/api/v1/checkouts/${checkoutId}/checkin`, { method: 'POST', body: {} }), checkoutId);
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe('checkout_not_open');
    expect((await patch({ note: 'late' })).status).toBe(409);

    const ids = (r: { body: any }) => r.body.data.map((row: any) => row.checkout_id);
    expect(ids(await list(`?item_kind=asset&holder_kind=contact&client_id=${fx.clientId}`))).toContain(checkoutId);
    expect(ids(await list('?status=closed'))).toContain(checkoutId);
    expect(ids(await list('?status=open'))).not.toContain(checkoutId);
    expect(ids(await list('?holder_kind=user'))).not.toContain(checkoutId);
    expect(ids(await list(`?client_id=${fx.otherClientId}`))).not.toContain(checkoutId);
    expect(ids(await list('?item_kind=license'))).not.toContain(checkoutId);
    expect(ids(await list(`?item_id=${fx.assetId}&holder_id=${fx.contactId}&acceptance=not_required&from=2000-01-01&to=2099-12-31`))).toContain(checkoutId);
    expect(ids(await list('?to=2000-01-01'))).not.toContain(checkoutId);
    const paged = await list('?limit=1&page=1');
    expect(paged.body.data).toHaveLength(1);
    expect((await list('?limit=101')).status).toBe(400);
  }, HOOK_TIMEOUT);

  it('records a strict-custody self-checkout of an MSP item as requested; check-in is 409; list shows it as requested', async () => {
    await table(fx.tenantId, 'asset_checkout_settings').insert({ tenant: fx.tenantId, strict_custody: true })
      .onConflict('tenant').merge({ strict_custody: true });
    const created = await call(checkoutsRoute.POST as any, req(fx, fx.adminKey, '/api/v1/checkouts', {
      method: 'POST', body: { item_kind: 'asset', item_id: fx.mspAssetId, holder_kind: 'user', holder_id: fx.adminUserId },
    }));
    expect(created.status).toBe(201);
    expect(created.body.data.state).toBe('requested');
    const id = created.body.data.checkout_id as string;

    const checkin = await call(checkinRoute.POST as any, req(fx, fx.adminKey, `/api/v1/checkouts/${id}/checkin`, { method: 'POST', body: {} }), id);
    expect(checkin.status).toBe(409);
    expect(checkin.body.error.details.reason).toBe('checkout_not_open');

    expect((await list('?status=requested')).body.data.map((r: any) => r.checkout_id)).toContain(id);
    expect((await list('?status=open')).body.data.map((r: any) => r.checkout_id)).not.toContain(id);
    // A requested checkout was never an assignment.
    const assignments = await call(assignmentsRoute.GET as any, req(fx, fx.adminKey, `/api/v1/assets/${fx.mspAssetId}/assignments`), fx.mspAssetId);
    expect(assignments.body.data).toEqual([]);
  }, HOOK_TIMEOUT);

  it('authorizes by item kind and omits rows the caller cannot read', async () => {
    const lic = await call(checkoutsRoute.POST as any, req(fx, fx.adminKey, '/api/v1/checkouts', {
      method: 'POST', body: { item_kind: 'license', item_id: fx.licenseId, holder_kind: 'contact', holder_id: fx.contactId },
    }));
    expect(lic.status).toBe(201);
    const licenseCheckoutId = lic.body.data.checkout_id as string;

    // asset:read only: sees asset rows, not license rows, and cannot write.
    const reader = await list('', fx.readerKey);
    expect(reader.status).toBe(200);
    expect(reader.body.data.map((r: any) => r.checkout_id)).not.toContain(licenseCheckoutId);
    expect(reader.body.data.every((r: any) => r.item_kind === 'asset')).toBe(true);
    expect(reader.body.pagination.total).toBe(reader.body.data.length);
    expect((await list('', fx.adminKey)).body.data.map((r: any) => r.checkout_id)).toContain(licenseCheckoutId);

    const denied = await call(checkoutsRoute.POST as any, req(fx, fx.readerKey, '/api/v1/checkouts', {
      method: 'POST', body: { item_kind: 'asset', item_id: fx.assetId, holder_kind: 'contact', holder_id: fx.contactId },
    }));
    expect(denied.status).toBe(403);
    // By-id mutations fail closed as 404 for a caller without update permission on that item kind.
    expect((await list('', fx.noPermKey)).status).toBe(403);

    // Cross-tenant: another tenant's admin can neither list nor touch this checkout.
    const crossList = await call(checkoutsRoute.GET as any, req(other, other.adminKey, '/api/v1/checkouts'));
    expect(crossList.body.data.map((r: any) => r.checkout_id)).not.toContain(licenseCheckoutId);
    const crossCheckin = await call(checkinRoute.POST as any, req(other, other.adminKey, `/api/v1/checkouts/${licenseCheckoutId}/checkin`, { method: 'POST', body: {} }), licenseCheckoutId);
    expect(crossCheckin.status).toBe(404);

    const holderNotFound = await call(checkoutsRoute.POST as any, req(fx, fx.adminKey, '/api/v1/checkouts', {
      method: 'POST', body: { item_kind: 'asset', item_id: fx.otherAssetId, holder_kind: 'contact', holder_id: randomUUID() },
    }));
    expect(holderNotFound.status).toBe(404);
    const missing = await call(checkinRoute.POST as any, req(fx, fx.adminKey, `/api/v1/checkouts/${randomUUID()}/checkin`, { method: 'POST', body: {} }), randomUUID());
    expect(missing.status).toBe(404);
  }, HOOK_TIMEOUT);

  it('checks out a stock product over REST, decrements stock, and check-in restores it', async () => {
    // Fixture recipe: service_types -> service_catalog(item_kind 'product') -> client-owned stock_locations row
    // -> product_inventory_settings(track_stock) -> a 'receipt' stock movement to put quantity on hand.
    const serviceTypeId = randomUUID();
    const serviceId = randomUUID();
    const locationId = randomUUID();
    await table(fx.tenantId, 'service_types').insert({ tenant: fx.tenantId, id: serviceTypeId, name: `Dock ${serviceTypeId.slice(0, 6)}`, is_active: true, order_number: 1 });
    await table(fx.tenantId, 'service_catalog').insert({
      tenant: fx.tenantId, service_id: serviceId, service_name: 'USB-C Dock', custom_service_type_id: serviceTypeId,
      billing_method: 'fixed', item_kind: 'product', default_rate: 8900,
    });
    await table(fx.tenantId, 'stock_locations').insert({
      tenant: fx.tenantId, location_id: locationId, name: 'Acme Spare Closet', location_type: 'client_site',
      client_id: fx.clientId, is_default: false, is_active: true,
    });
    await table(fx.tenantId, 'product_inventory_settings').insert({
      tenant: fx.tenantId, service_id: serviceId, track_stock: true, is_serialized: false, asset_role: 'accessory',
      requestable: false, default_location_id: locationId,
    });
    await db.transaction(async (trx) => {
      await recordStockMovement(trx, fx.tenantId, {
        movement_type: 'receipt', service_id: serviceId, quantity: 10, to_location_id: locationId,
        source_doc_type: 'manual', performed_by: fx.adminUserId, reason: 'Seed REST product stock',
      });
    });
    const onHand = async () => Number((await table(fx.tenantId, 'stock_levels').where({ service_id: serviceId, location_id: locationId }).first('quantity_on_hand'))?.quantity_on_hand ?? 0);
    expect(await onHand()).toBe(10);

    const created = await call(checkoutsRoute.POST as any, req(fx, fx.adminKey, '/api/v1/checkouts', {
      method: 'POST',
      body: { item_kind: 'product', item_id: serviceId, holder_kind: 'contact', holder_id: fx.contactId, quantity: 3, stock_location_id: locationId },
    }));
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ item_kind: 'product', item_id: serviceId, quantity: 3, state: 'open', source: 'api', client_id: fx.clientId });
    expect(await onHand()).toBe(7);
    const id = created.body.data.checkout_id as string;
    expect((await list('?item_kind=product')).body.data.map((r: any) => r.checkout_id)).toContain(id);

    const closed = await call(checkinRoute.POST as any, req(fx, fx.adminKey, `/api/v1/checkouts/${id}/checkin`, { method: 'POST', body: {} }), id);
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({ state: 'closed' });
    expect(await onHand()).toBe(10);
  }, HOOK_TIMEOUT);

  it('excludes asset rows the caller has no record-level access to from the list', async () => {
    // Recipe: caller with asset:read, plus an authorization bundle (resource asset/read, template selected_clients)
    // assigned to the caller's API key that lists only the allowed client.
    const scoped = await insertUserAndKey(fx.tenantId, 'scoped');
    await grant(fx.tenantId, scoped.userId, 'Scoped Asset Reader', [['asset', 'read']]);
    const apiKeyId = (await table(fx.tenantId, 'api_keys').where({ user_id: scoped.userId }).first('api_key_id')).api_key_id as string;
    const bundle = await createAuthorizationBundle(db, { tenant: fx.tenantId, name: `Checkout scope ${randomUUID()}`, actorUserId: scoped.userId });
    await upsertBundleRule(db, {
      tenant: fx.tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'asset', action: 'read',
      templateKey: 'selected_clients', config: { selectedClientIds: [fx.clientId], redactedFields: [] }, actorUserId: scoped.userId,
    });
    await publishBundleRevision(db as any, { tenant: fx.tenantId, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: scoped.userId });
    await createBundleAssignment(db, { tenant: fx.tenantId, bundleId: bundle.bundleId, targetType: 'api_key', targetId: apiKeyId, actorUserId: scoped.userId });

    // Fresh assets: earlier cases may leave open checkouts on the shared ones (one open checkout per asset).
    const [allowedId, deniedId] = [randomUUID(), randomUUID()];
    const [allowedAssetId, deniedAssetId] = [randomUUID(), randomUUID()];
    for (const [id, client, name] of [[allowedAssetId, fx.clientId, 'Scoped In'], [deniedAssetId, fx.otherClientId, 'Scoped Out']] as const) {
      await table(fx.tenantId, 'assets').insert({
        tenant: fx.tenantId, asset_id: id, asset_type: 'unknown', client_id: client, ownership: 'client',
        asset_tag: `CO-${id.slice(0, 8)}`, name, status: 'active',
      });
    }
    for (const [checkoutId, assetId, clientId] of [[allowedId, allowedAssetId, fx.clientId], [deniedId, deniedAssetId, fx.otherClientId]] as const) {
      await table(fx.tenantId, 'checkouts').insert({
        tenant: fx.tenantId, checkout_id: checkoutId, item_kind: 'asset', item_id: assetId, quantity: 1, holder_kind: 'contact', holder_id: fx.contactId,
        client_id: clientId, checked_out_at: '2026-05-01T09:00:00.000Z', checked_out_by: fx.adminUserId, source: 'api', state: 'open',
      });
    }

    // Bundle narrowing only exists in the enterprise kernel; install it for this case (as assetApiAuthorization does).
    const previousKernel = globalThis.__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../ee/server/src/lib/authorization/kernel');
    globalThis.__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();
    try {
      const admin = await list('?item_kind=asset&limit=100');
      expect(admin.body.data.map((r: any) => r.checkout_id)).toEqual(expect.arrayContaining([allowedId, deniedId]));
      const restricted = await list('?item_kind=asset&limit=100', scoped.apiKey);
      expect(restricted.status).toBe(200);
      const ids = restricted.body.data.map((r: any) => r.checkout_id);
      expect(ids).toContain(allowedId);
      expect(ids).not.toContain(deniedId);
      expect(restricted.body.data.every((r: any) => r.client_id === fx.clientId)).toBe(true);
      expect(restricted.body.pagination.total).toBe(restricted.body.data.length);
    } finally {
      globalThis.__algaAuthorizationKernelSingleton = previousKernel;
    }
  }, HOOK_TIMEOUT);

  it('GET /assets/{id}/assignments is served from the ledger with the legacy keys and values', async () => {
    const assetId = fx.otherAssetId;
    const contactId = randomUUID();
    await table(fx.tenantId, 'contacts').insert({
      tenant: fx.tenantId, contact_name_id: contactId, client_id: fx.otherClientId, full_name: 'Gus Globex',
      email: `gus.${fx.tenantId.slice(0, 6)}@example.com`, ...(has('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
    });
    const [closedId, openId] = [randomUUID(), randomUUID()];
    const legacy = [
      { assignment_id: closedId, assigned_at: '2026-01-01T09:00:00.000Z', assigned_by_user_id: fx.adminUserId, unassigned_at: '2026-02-01T09:00:00.000Z', unassigned_by_user_id: fx.adminUserId, source: 'manual', note: 'first stint' },
      { assignment_id: openId, assigned_at: '2026-03-01T09:00:00.000Z', assigned_by_user_id: fx.adminUserId, unassigned_at: null, unassigned_by_user_id: null, source: 'rmm', note: null },
    ];
    for (const row of legacy) {
      await table(fx.tenantId, 'asset_assignments').insert({ tenant: fx.tenantId, asset_id: assetId, contact_name_id: contactId, ...row });
      // What the S1 backfill produces: checkout_id = assignment_id.
      await table(fx.tenantId, 'checkouts').insert({
        tenant: fx.tenantId, checkout_id: row.assignment_id, item_kind: 'asset', item_id: assetId, quantity: 1, holder_kind: 'contact', holder_id: contactId,
        client_id: fx.otherClientId, checked_out_at: row.assigned_at, checked_out_by: row.assigned_by_user_id, checked_in_at: row.unassigned_at,
        checked_in_by: row.unassigned_by_user_id, checkout_note: row.note, source: row.source, state: row.unassigned_at ? 'closed' : 'open',
      });
    }
    // A rejected request on the same asset and contact is not an assignment.
    await table(fx.tenantId, 'checkouts').insert({
      tenant: fx.tenantId, checkout_id: randomUUID(), item_kind: 'asset', item_id: assetId, quantity: 1, holder_kind: 'contact', holder_id: contactId,
      client_id: fx.otherClientId, checked_out_at: '2026-04-01T09:00:00.000Z', source: 'request', state: 'rejected', checked_in_at: '2026-04-01T09:00:00.000Z',
    });

    const res = await call(assignmentsRoute.GET as any, req(fx, fx.adminKey, `/api/v1/assets/${assetId}/assignments`), assetId);
    expect(res.status).toBe(200);
    const legacyRows = await table(fx.tenantId, 'asset_assignments as aa').where({ 'aa.asset_id': assetId })
      .leftJoin('contacts', function () { this.on('contacts.contact_name_id', 'aa.contact_name_id').andOn('contacts.tenant', 'aa.tenant'); })
      .select('aa.assignment_id', 'aa.asset_id', 'aa.contact_name_id', 'aa.assigned_at', 'aa.assigned_by_user_id', 'aa.unassigned_at',
        'aa.unassigned_by_user_id', 'aa.source', 'aa.note', 'contacts.full_name as contact_name')
      .orderBy('aa.assigned_at', 'desc');
    const normalize = (row: any) => JSON.parse(JSON.stringify(row));
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.map(normalize)).toEqual(legacyRows.map(normalize));
    expect(Object.keys(res.body.data[0]).sort()).toEqual([
      'asset_id', 'assigned_at', 'assigned_by_user_id', 'assignment_id', 'contact_name', 'contact_name_id', 'note', 'source', 'unassigned_at', 'unassigned_by_user_id',
    ]);
    expect(res.body.data[0].contact_name).toBe('Gus Globex');
  }, HOOK_TIMEOUT);

  it('keeps the legacy assignment_id at every step of assign, check-in, reassign and second check-in (F071, T033)', async () => {
    const assetId = randomUUID();
    const [contactA, contactB] = [randomUUID(), randomUUID()];
    await table(fx.tenantId, 'assets').insert({
      tenant: fx.tenantId, asset_id: assetId, asset_type: 'unknown', client_id: fx.otherClientId, ownership: 'client',
      asset_tag: `CO-${assetId.slice(0, 8)}`, name: 'Dual-write Laptop', status: 'active',
    });
    for (const [id, name] of [[contactA, 'Ann Dual'], [contactB, 'Ben Dual']] as const) {
      await table(fx.tenantId, 'contacts').insert({
        tenant: fx.tenantId, contact_name_id: id, client_id: fx.otherClientId, full_name: name,
        email: `${id.slice(0, 8)}@example.com`, ...(has('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
      });
    }
    // A requested and a rejected checkout on the same asset are never assignments.
    for (const state of ['requested', 'rejected'] as const) {
      await table(fx.tenantId, 'checkouts').insert({
        tenant: fx.tenantId, checkout_id: randomUUID(), item_kind: 'asset', item_id: assetId, quantity: 1, holder_kind: 'contact', holder_id: contactA,
        client_id: fx.otherClientId, checked_out_at: '2026-01-01T09:00:00.000Z', source: 'request', state,
        ...(state === 'rejected' ? { checked_in_at: '2026-01-01T09:00:00.000Z' } : {}),
      });
    }
    const normalize = (row: any) => JSON.parse(JSON.stringify(row));
    // The pre-S35 (b31d66ddf6) AssetService.getAssetAssignments query, verbatim, against asset_assignments.
    const preS35Response = async () => normalize(await tenantDb(db, fx.tenantId).table('asset_assignments as aa')
      .where({ 'aa.asset_id': assetId })
      .leftJoin('contacts', function () { this.on('contacts.contact_name_id', 'aa.contact_name_id').andOn('contacts.tenant', 'aa.tenant'); })
      .select('aa.assignment_id', 'aa.asset_id', 'aa.contact_name_id', 'aa.assigned_at', 'aa.assigned_by_user_id', 'aa.unassigned_at',
        'aa.unassigned_by_user_id', 'aa.source', 'aa.note', 'contacts.full_name as contact_name')
      .orderBy('aa.assigned_at', 'desc'));
    const ledger = () => table(fx.tenantId, 'checkouts').where({ item_kind: 'asset', item_id: assetId, holder_kind: 'contact' })
      .whereIn('state', ['open', 'closed']).select('checkout_id', 'legacy_assignment_id', 'holder_id');
    const assign = (contact: string | null, note: string) =>
      db.transaction((trx) => setAssetAssignee(trx, fx.tenantId, assetId, contact, { actorUserId: fx.adminUserId, source: 'manual', note }));

    const seen = new Map<string, string>(); // assignment_id -> checkout_id observed at first sight
    const evidence: Array<Record<string, unknown>> = [];
    const verifyStep = async (step: string, expectedRows: number) => {
      const res = await call(assignmentsRoute.GET as any, req(fx, fx.adminKey, `/api/v1/assets/${assetId}/assignments`), assetId);
      expect(res.status).toBe(200);
      const legacy = await preS35Response();
      expect(legacy).toHaveLength(expectedRows);
      // Identical to the legacy response: same keys, values, order.
      expect(res.body.data.map(normalize)).toEqual(legacy);
      const ledgerRows = await ledger();
      expect(ledgerRows).toHaveLength(expectedRows);
      for (const row of res.body.data) {
        const l = ledgerRows.find((c: any) => c.legacy_assignment_id === row.assignment_id);
        expect(l).toBeDefined();
        expect(l!.checkout_id).not.toBe(row.assignment_id);
        // assignment_id of an earlier step never changes.
        if (seen.has(row.assignment_id)) expect(seen.get(row.assignment_id)).toBe(l!.checkout_id);
        seen.set(row.assignment_id, l!.checkout_id);
      }
      evidence.push({
        step,
        legacy_assignment_ids: legacy.map((r: any) => r.assignment_id),
        endpoint_assignment_ids: res.body.data.map((r: any) => r.assignment_id),
        checkout_ids: ledgerRows.map((r: any) => r.checkout_id),
        checkouts_legacy_assignment_ids: ledgerRows.map((r: any) => r.legacy_assignment_id),
        checkout_id_differs_from_assignment_id: res.body.data.every((r: any) => !ledgerRows.some((c: any) => c.checkout_id === r.assignment_id)),
      });
    };

    await assign(contactA, 'first');
    await verifyStep('assign contact A', 1);
    await assign(null, 'returned');
    await verifyStep('check-in', 1);
    await assign(contactB, 'second');
    await verifyStep('reassign to contact B', 2);
    // PATCH (the only per-id read shape of the checkout API) returns checkout_id and no legacy key.
    const openCheckout = (await ledger()).find((l: any) => l.holder_id === contactB)!;
    const patched = await call(checkoutDetailRoute.PATCH as any, req(fx, fx.adminKey, `/api/v1/checkouts/${openCheckout.checkout_id}`, { method: 'PATCH', body: { expected_checkin_at: '2099-01-01' } }), openCheckout.checkout_id);
    expect(patched.status).toBe(200);
    expect(patched.body.data.checkout_id).toBe(openCheckout.checkout_id);
    expect(patched.body.data).not.toHaveProperty('legacy_assignment_id');
    await assign(null, 'returned again');
    await verifyStep('second check-in', 2);
    expect(new Set(seen.keys()).size).toBe(2);
    // The closed legacy rows kept their ids (open ids from the first step are still present at the end).
    expect((await ledger()).every((l: any) => l.legacy_assignment_id)).toBe(true);

    // Checkout list keeps returning checkout_id and never exposes legacy_assignment_id.
    const checkoutIds = (await ledger()).map((l: any) => l.checkout_id as string);
    const listed = await list(`?item_kind=asset&limit=100`);
    expect(listed.status).toBe(200);
    const mine = listed.body.data.filter((r: any) => r.item_id === assetId);
    expect(mine.map((r: any) => r.checkout_id)).toEqual(expect.arrayContaining(checkoutIds));
    for (const r of listed.body.data) expect(r).not.toHaveProperty('legacy_assignment_id');
    for (const id of checkoutIds) expect(seen.has(id)).toBe(false); // checkout ids are not legacy ids
    if (process.env.S35_EVIDENCE) {
      writeFileSync(process.env.S35_EVIDENCE, JSON.stringify({ asset_id: assetId, steps: evidence }, null, 2));
    }
  }, HOOK_TIMEOUT);

  it('a ledger-only contact checkout over REST reports assignment_id = checkout_id', async () => {
    const assetId = randomUUID();
    const contactId = randomUUID();
    await table(fx.tenantId, 'assets').insert({
      tenant: fx.tenantId, asset_id: assetId, asset_type: 'unknown', client_id: fx.otherClientId, ownership: 'client',
      asset_tag: `CO-${assetId.slice(0, 8)}`, name: 'Ledger-only Laptop', status: 'active',
    });
    await table(fx.tenantId, 'contacts').insert({
      tenant: fx.tenantId, contact_name_id: contactId, client_id: fx.otherClientId, full_name: 'Lena Ledger',
      email: `${contactId.slice(0, 8)}@example.com`, ...(has('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
    });
    const created = await call(checkoutsRoute.POST as any, req(fx, fx.adminKey, '/api/v1/checkouts', {
      method: 'POST', body: { item_kind: 'asset', item_id: assetId, holder_kind: 'contact', holder_id: contactId },
    }));
    expect(created.status).toBe(201);
    const checkoutId = created.body.data.checkout_id as string;

    const res = await call(assignmentsRoute.GET as any, req(fx, fx.adminKey, `/api/v1/assets/${assetId}/assignments`), assetId);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].assignment_id).toBe(checkoutId);
    // The checkout endpoints keep returning checkout_id unchanged.
    const listed = await list(`?item_kind=asset&holder_kind=contact&limit=100`);
    expect(listed.body.data.map((r: any) => r.checkout_id)).toContain(checkoutId);
    expect((await table(fx.tenantId, 'checkouts').where({ checkout_id: checkoutId }).first('legacy_assignment_id')).legacy_assignment_id).toBeNull();
  }, HOOK_TIMEOUT);
});
