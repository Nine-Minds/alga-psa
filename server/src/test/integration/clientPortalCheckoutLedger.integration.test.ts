/**
 * Plan 2026-11-09-asset-checkout-parity — S40 read-only checkout ledger for client-scope portal users (F067, T031).
 *
 * Real DB. The portal action runs with a mocked session (`withAuth`) and a mocked `asset-checkout` flag so both flag
 * states are exercised. Covers:
 *  - a client-scope user sees this client's asset, license seat and product checkouts plus an MSP-owned loaner held
 *    by one of the client's contacts, and no other client's checkouts;
 *  - the exact key set of a returned row: no commercial or internal field is present, even though the fixtures
 *    populate notes, MSP user ids and costs;
 *  - a contact-scope user, a non-client user, a user without `asset_checkout:read` and a flag-off (or unavailable)
 *    evaluation are all denied;
 *  - status / item-kind filters and paging.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const h = vi.hoisted(() => ({
  user: null as any,
  db: null as any,
  flag: { status: 'evaluated', enabled: true } as { status: string; enabled: boolean },
  flagCalls: [] as Array<{ key: string; context: unknown }>,
  canReadCheckouts: true,
  permissionCalls: [] as Array<{ resource: string; action: string }>,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(h.user, { tenant: h.user.tenant }, ...args),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => {
    h.permissionCalls.push({ resource, action });
    return h.canReadCheckouts;
  }),
}));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return { ...actual, createTenantKnex: async () => ({ knex: h.db }) };
});
vi.mock('@alga-psa/core/features', () => ({
  evaluateFeatureFlag: vi.fn(async (key: string, context: unknown) => {
    h.flagCalls.push({ key, context });
    if (h.flag.status === 'throw') throw new Error('flag backend down');
    return h.flag;
  }),
}));

const HOOK_TIMEOUT = 180_000;
const cleanupTenants = new Set<string>();

let db: Knex;
let ledger: typeof import('../../../../packages/client-portal/src/actions/client-portal-actions/client-checkout-ledger');

const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__client_portal_ledger_fixture__').unscoped(name, 'client portal ledger integration fixture');

const ALLOWED_KEYS = [
  'acceptance_state', 'checked_in_at', 'checked_out_at', 'checkout_id', 'expected_checkin_at', 'holder_kind',
  'holder_name', 'is_overdue', 'item_identifier', 'item_kind', 'item_name', 'quantity', 'source', 'state',
].sort();

const EXCLUDED_KEYS = [
  'tenant', 'client_id', 'item_id', 'holder_id', 'checked_out_by', 'checked_in_by', 'requested_by', 'approved_by',
  'approved_at', 'checkout_note', 'checkin_note', 'rejection_note', 'legacy_assignment_id', 'origin_stock_location_id',
  'checkin_requested_by', 'checkin_requested_at', 'acceptance_request_id', 'purchase_cost', 'purchase_cost_currency',
  'cost', 'default_rate', 'unit_price', 'license_key', 'product_key', 'supplier', 'order_number',
];

type Fixture = {
  tenantId: string;
  clientId: string;
  otherClientId: string;
  mspClientId: string;
  clientContactId: string;
  contactScopeContactId: string;
  otherContactId: string;
  ids: Record<string, string>;
};

async function seed(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);
  const tenantColumns = await unscoped('tenants').columnInfo();
  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(tenantColumns.company_name ? { company_name: 'Portal ledger' } : { client_name: 'Portal ledger' }),
    email: `portal-ledger-${tenantId.slice(0, 8)}@example.com`,
    ...(tenantColumns.product_code ? { product_code: 'psa' } : {}),
  });

  const [mspClientId, clientId, otherClientId] = [randomUUID(), randomUUID(), randomUUID()];
  for (const [id, name] of [[mspClientId, 'MSP Own'], [clientId, 'Acme'], [otherClientId, 'Globex']] as const) {
    await table(tenantId, 'clients').insert({ tenant: tenantId, client_id: id, client_name: name });
  }
  await table(tenantId, 'tenant_companies').insert({ tenant: tenantId, client_id: mspClientId, is_default: true });

  const contactColumns = await unscoped('contacts').columnInfo();
  const [clientContactId, contactScopeContactId, otherContactId] = [randomUUID(), randomUUID(), randomUUID()];
  const groupId = randomUUID();
  await table(tenantId, 'client_portal_visibility_groups').insert({
    tenant: tenantId, group_id: groupId, client_id: clientId, name: 'Own devices only',
    ticket_scope: 'client', asset_scope: 'contact',
  });
  for (const [id, client, name, group] of [
    [clientContactId, clientId, 'Jane Doe', null],
    [contactScopeContactId, clientId, 'Sam Narrow', groupId],
    [otherContactId, otherClientId, 'Gina Globex', null],
  ] as const) {
    await table(tenantId, 'contacts').insert({
      tenant: tenantId, contact_name_id: id, client_id: client, full_name: name,
      email: `${id.slice(0, 8)}@example.com`,
      ...(contactColumns.contact_kind ? { contact_kind: 'person' } : {}),
    });
    if (group) await setContactGroups(db, tenantId, id, group);
  }

  const ids: Record<string, string> = {};
  const mkAsset = async (key: string, client: string, name: string, ownership: 'client' | 'msp') => {
    ids[key] = randomUUID();
    await table(tenantId, 'assets').insert({
      tenant: tenantId, asset_id: ids[key], asset_type: 'unknown', client_id: client, ownership,
      asset_tag: `TAG-${key}`, name, status: 'active', purchase_cost: 123456, purchase_cost_currency: 'USD',
    });
  };
  await mkAsset('laptop', clientId, 'Acme Laptop', 'client');
  await mkAsset('printer', clientId, 'Acme Printer', 'client');
  await mkAsset('desk', clientId, 'Acme Desk Phone', 'client');
  await mkAsset('globexLaptop', otherClientId, 'Globex Laptop', 'client');
  await mkAsset('loaner', mspClientId, 'MSP Loaner', 'msp');
  await mkAsset('globexLoaner', mspClientId, 'MSP Loaner for Globex', 'msp');

  ids.location = randomUUID();
  await table(tenantId, 'client_locations').insert({
    tenant: tenantId, location_id: ids.location, client_id: clientId, location_name: 'Acme HQ', address_line1: '1 Main St',
    city: 'Springfield', country_code: 'US', country_name: 'United States',
  });

  ids.license = randomUUID();
  await table(tenantId, 'software_licenses').insert({ tenant: tenantId, license_id: ids.license, name: 'Office Suite', seats: 5, client_id: clientId });

  const serviceTypeId = randomUUID();
  ids.product = randomUUID();
  await table(tenantId, 'service_types').insert({ tenant: tenantId, id: serviceTypeId, name: `Dock ${serviceTypeId.slice(0, 6)}`, is_active: true, order_number: 1 });
  await table(tenantId, 'service_catalog').insert({
    tenant: tenantId, service_id: ids.product, service_name: 'USB-C Dock', custom_service_type_id: serviceTypeId,
    billing_method: 'fixed', item_kind: 'product', default_rate: 8900, sku: 'DOCK-1',
  });

  const mspUser = randomUUID();
  ids.mspUser = mspUser;
  const base = (over: Record<string, unknown>) => ({
    tenant: tenantId, checkout_id: randomUUID(), quantity: 1, state: 'open', source: 'manual', acceptance_state: 'not_required',
    checked_out_at: new Date('2026-01-10T10:00:00Z'), checked_out_by: mspUser, checked_in_by: null, requested_by: mspUser,
    approved_by: mspUser, checkout_note: 'INTERNAL checkout note', checkin_note: 'INTERNAL checkin note',
    rejection_note: 'INTERNAL rejection note', origin_stock_location_id: randomUUID(), ...over,
  });
  const rows = [
    base({ key: 'asset', item_kind: 'asset', item_id: ids.laptop, holder_kind: 'contact', holder_id: clientContactId, client_id: clientId, expected_checkin_at: new Date('2099-01-01T00:00:00Z') }),
    base({ key: 'license', item_kind: 'license', item_id: ids.license, holder_kind: 'contact', holder_id: clientContactId, client_id: clientId }),
    base({ key: 'product', item_kind: 'product', item_id: ids.product, quantity: 2, holder_kind: 'location', holder_id: ids.location, client_id: clientId, source: 'api' }),
    base({ key: 'loaner', item_kind: 'asset', item_id: ids.loaner, holder_kind: 'contact', holder_id: clientContactId, client_id: mspClientId, expected_checkin_at: new Date('2020-01-02T00:00:00Z'), acceptance_state: 'pending' }),
    base({
      key: 'closed', item_kind: 'asset', item_id: ids.desk, holder_kind: 'client', holder_id: clientId, client_id: clientId,
      state: 'closed', checked_in_at: new Date('2026-01-12T10:00:00Z'), checked_in_by: mspUser,
    }),
    base({ key: 'byStaff', item_kind: 'asset', item_id: ids.printer, holder_kind: 'user', holder_id: mspUser, client_id: clientId }),
    // Other client's data: its own asset, and an MSP loaner lent to its contact. Neither may appear.
    base({ key: 'globex', item_kind: 'asset', item_id: ids.globexLaptop, holder_kind: 'contact', holder_id: otherContactId, client_id: otherClientId }),
    base({ key: 'globexLoaner', item_kind: 'asset', item_id: ids.globexLoaner, holder_kind: 'contact', holder_id: otherContactId, client_id: mspClientId }),
  ];
  for (const { key, ...row } of rows) {
    ids[`co_${key}`] = row.checkout_id as string;
    await table(tenantId, 'checkouts').insert(row);
  }
  return { tenantId, clientId, otherClientId, mspClientId, clientContactId, contactScopeContactId, otherContactId, ids };
}

async function cleanupTenant(tenant: string) {
  for (const name of [
    'checkouts', 'software_licenses', 'assets', 'client_locations', 'service_catalog', 'service_types', 'contacts',
    'client_portal_visibility_groups', 'tenant_companies', 'clients',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

describe('client portal checkout ledger (F067, T031)', () => {
  let fx: Fixture;

  const asUser = (contactId: string | null, userType = 'client') => {
    h.user = { user_id: randomUUID(), user_type: userType, contact_id: contactId, tenant: fx.tenantId, roles: [] };
  };
  const asClientScope = () => asUser(fx.clientContactId);
  const list = (params: Record<string, unknown> = {}) => ledger.listClientCheckoutLedger(params as any) as Promise<any>;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    h.db = db;
    ledger = await import('../../../../packages/client-portal/src/actions/client-portal-actions/client-checkout-ledger');
    fx = await seed();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    h.flag = { status: 'evaluated', enabled: true };
    h.flagCalls.length = 0;
    h.canReadCheckouts = true;
    h.permissionCalls.length = 0;
    asClientScope();
  });

  it('shows the client its asset, license seat, product and MSP-loaner checkouts, and nothing of another client', async () => {
    const result = await list({ limit: 100 });
    const byId = new Map<string, any>(result.checkouts.map((row: any) => [row.checkout_id, row]));

    expect([...byId.keys()].sort()).toEqual(
      [fx.ids.co_asset, fx.ids.co_license, fx.ids.co_product, fx.ids.co_loaner, fx.ids.co_closed, fx.ids.co_byStaff].sort(),
    );
    expect(result.total).toBe(6);
    expect(byId.has(fx.ids.co_globex)).toBe(false);
    expect(byId.has(fx.ids.co_globexLoaner)).toBe(false);

    expect(byId.get(fx.ids.co_asset)).toMatchObject({
      item_kind: 'asset', item_name: 'Acme Laptop', item_identifier: `TAG-laptop`, holder_kind: 'contact', holder_name: 'Jane Doe',
      state: 'open', is_overdue: false, quantity: 1, acceptance_state: 'not_required',
    });
    expect(byId.get(fx.ids.co_license)).toMatchObject({ item_kind: 'license', item_name: 'Office Suite', item_identifier: null, holder_name: 'Jane Doe' });
    expect(byId.get(fx.ids.co_product)).toMatchObject({
      item_kind: 'product', item_name: 'USB-C Dock', item_identifier: 'DOCK-1', quantity: 2, holder_kind: 'location', holder_name: 'Acme HQ', source: 'api',
    });
    // MSP-owned loaner (checkouts.client_id is the MSP's) lent to the client's contact.
    expect(byId.get(fx.ids.co_loaner)).toMatchObject({
      item_name: 'MSP Loaner', holder_name: 'Jane Doe', is_overdue: true, acceptance_state: 'pending',
    });
    expect(byId.get(fx.ids.co_closed)).toMatchObject({ state: 'closed', is_overdue: false, holder_kind: 'client', holder_name: 'Acme' });
    // A provider technician holding the client's item is shown by kind only.
    expect(byId.get(fx.ids.co_byStaff)).toMatchObject({ holder_kind: 'user', holder_name: null });
  }, HOOK_TIMEOUT);

  it('returns exactly the allowlisted keys: no commercial or internal field, whatever the row holds', async () => {
    const result = await list({ limit: 100 });
    expect(result.checkouts.length).toBeGreaterThan(0);
    for (const row of result.checkouts) {
      expect(Object.keys(row).sort()).toEqual(ALLOWED_KEYS);
      for (const key of EXCLUDED_KEYS) expect(row).not.toHaveProperty(key);
    }
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('INTERNAL');
    expect(serialized).not.toContain('123456');
    expect(serialized).not.toContain('8900');
    expect(serialized).not.toContain(fx.ids.mspUser);
    expect(serialized).not.toContain(fx.otherContactId);
  }, HOOK_TIMEOUT);

  it('filters by status and item kind and pages on the server', async () => {
    const ids = (r: any) => r.checkouts.map((row: any) => row.checkout_id);
    expect(ids(await list({ status: 'overdue' }))).toEqual([fx.ids.co_loaner]);
    expect(ids(await list({ status: 'closed' }))).toEqual([fx.ids.co_closed]);
    const open = await list({ status: 'open', limit: 100 });
    expect(ids(open)).toContain(fx.ids.co_asset);
    expect(ids(open)).toContain(fx.ids.co_loaner);
    expect(ids(open)).not.toContain(fx.ids.co_closed);
    expect(ids(await list({ item_kind: 'license' }))).toEqual([fx.ids.co_license]);
    expect(ids(await list({ item_kind: 'product' }))).toEqual([fx.ids.co_product]);

    const first = await list({ page: 1, limit: 4 });
    const second = await list({ page: 2, limit: 4 });
    expect(first.checkouts).toHaveLength(4);
    expect(second.checkouts).toHaveLength(2);
    expect(first.total).toBe(6);
    expect(new Set([...ids(first), ...ids(second)]).size).toBe(6);

    expect(await list({ status: 'everything' })).toHaveProperty('actionError');
  }, HOOK_TIMEOUT);

  it('denies a contact-scope user, a user without a contact and a non-client user', async () => {
    asUser(fx.contactScopeContactId);
    expect(await list()).toHaveProperty('permissionError');
    asUser(null);
    expect(await list()).toHaveProperty('permissionError');
    asUser(fx.clientContactId, 'internal');
    expect(await list()).toHaveProperty('permissionError');
    expect(await ledger.getClientCheckoutLedgerAccess()).toEqual({ allowed: false });
  }, HOOK_TIMEOUT);

  it('denies a client-scope user without asset_checkout:read, the same way as a contact-scope user', async () => {
    h.canReadCheckouts = false;
    const denied = await list();
    expect(denied).toHaveProperty('permissionError');
    expect(denied).not.toHaveProperty('checkouts');
    expect(await ledger.getClientCheckoutLedgerAccess()).toEqual({ allowed: false });
    expect(h.permissionCalls).toContainEqual({ resource: 'asset_checkout', action: 'read' });

    asUser(fx.contactScopeContactId);
    h.canReadCheckouts = true;
    const contactScope = await list();
    asClientScope();
    h.canReadCheckouts = false;
    expect(await list()).toEqual(contactScope);

    h.canReadCheckouts = true;
    expect(await ledger.getClientCheckoutLedgerAccess()).toEqual({ allowed: true });
  }, HOOK_TIMEOUT);

  it('returns nothing with the asset-checkout flag off or unavailable, and says the same as for a contact-scope user', async () => {
    h.flag = { status: 'evaluated', enabled: false };
    const off = await list();
    expect(off).toHaveProperty('permissionError');
    expect(off).not.toHaveProperty('checkouts');
    expect(await ledger.getClientCheckoutLedgerAccess()).toEqual({ allowed: false });

    h.flag = { status: 'unavailable', enabled: false };
    expect(await list()).toHaveProperty('permissionError');
    h.flag = { status: 'unavailable', enabled: true };
    expect(await list()).toHaveProperty('permissionError');
    h.flag = { status: 'throw', enabled: true };
    expect(await list()).toHaveProperty('permissionError');

    asUser(fx.contactScopeContactId);
    h.flag = { status: 'evaluated', enabled: true };
    const contactScope = await list();
    h.flag = { status: 'evaluated', enabled: false };
    asClientScope();
    expect(await list()).toEqual(contactScope);

    h.flag = { status: 'evaluated', enabled: true };
    expect(await ledger.getClientCheckoutLedgerAccess()).toEqual({ allowed: true });
    expect(h.flagCalls.every((call) => call.key === 'asset-checkout')).toBe(true);
    expect(h.flagCalls.some((call) => (call.context as any)?.tenantId === fx.tenantId)).toBe(true);
  }, HOOK_TIMEOUT);

  it('treats a client admin in a contact-scoped group as client scope', async () => {
    await table(fx.tenantId, 'contacts').where({ contact_name_id: fx.contactScopeContactId }).update({ is_client_admin: true });
    asUser(fx.contactScopeContactId);
    const result = await list({ limit: 100 });
    expect(result.total).toBe(6);
    await table(fx.tenantId, 'contacts').where({ contact_name_id: fx.contactScopeContactId }).update({ is_client_admin: false });
  }, HOOK_TIMEOUT);
});
