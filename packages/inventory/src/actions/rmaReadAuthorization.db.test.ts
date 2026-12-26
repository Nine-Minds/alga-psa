import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
/**
 * RMA reads are limited to the clients and assets the caller may see (alga-2026-0003786, real DB). The session and
 * the RBAC grants are stubbed; bundles, rules, assignments, subject resolution, the kernel and the SQL are real.
 *
 * Every test reads the same five stock-track `dead_unit_owed` cases: for clients A and B one case without an asset
 * and one with, plus one case with no client. Tests that add rows remove them again (test order may be shuffled).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const holder: { knex: Knex; tenant: string; userId: string; grants: Set<string> | null } = {
  knex: undefined as never, tenant: '', userId: '', grants: null,
};

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...a: any[]) => unknown) => (...args: unknown[]) =>
    fn({ user_id: holder.userId, tenant: holder.tenant, user_type: 'internal' }, { tenant: holder.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  hasPermission: async (_u: unknown, resource: string, action: string) =>
    holder.grants === null || holder.grants.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/db', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
  withTransaction: (db: Knex, fn: (trx: Knex.Transaction) => Promise<unknown>) => db.transaction(fn),
}));

import { deadUnitsOwedReport, getRmaCase, listRmaCases } from './rmaActions';
import { listRmaCaseEvents } from './rmaWarrantyActions';
import { listClientRmas } from './clientEquipmentActions';
import { loadReadableRmaCases } from '../lib/rmaPrintData';
import { recordRmaEvent } from '../lib/rma/recordRmaEvent';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

type CaseKey = 'aPlain' | 'aAsset' | 'bPlain' | 'bAsset' | 'noClient';
const ALL: CaseKey[] = ['aPlain', 'aAsset', 'bPlain', 'bAsset', 'noClient']; // due-date order
const DAY = 86_400_000;

let knex: Knex;
let CLIENT_A: string;
let CLIENT_B: string;
let SERVICE: string;
const USERS = { unrestricted: '', limitedA: '', assetOperatorA: '', ownAssetsOnly: '', closedBundle: '' };
type UserKey = keyof typeof USERS;
const rma = {} as Record<CaseKey, string>;
const assets = {} as Record<'aAsset' | 'bAsset', string>;

/** What each user may see of the five cases. */
const VISIBLE: Record<UserKey, CaseKey[]> = {
  unrestricted: ALL,
  limitedA: ['aPlain', 'aAsset'],
  assetOperatorA: ['aPlain', 'aAsset'],
  // Restricted to assets they own (the B asset): the A asset row is hidden, rows without an asset are not.
  ownAssetsOnly: ['aPlain', 'bPlain', 'bAsset', 'noClient'],
  closedBundle: [],
};

const ok = (r: any): any => {
  expect(r?.actionError ?? r?.permissionError, JSON.stringify(r)).toBeUndefined();
  return r;
};
const as = (user: UserKey) => { holder.userId = USERS[user]; };
const keysOf = (ids: string[]): CaseKey[] => {
  const found = ids.map((id) => ALL.find((key) => rma[key] === id) ?? (id as CaseKey));
  return found.sort((x, y) => ALL.indexOf(x) - ALL.indexOf(y));
};
const report = async () => ok(await deadUnitsOwedReport()) as any[];
const reportKeys = async () => (await report()).map((r) => keysOf([r.rma_id])[0]);

async function newUser(): Promise<string> {
  const userId = randomUUID();
  await knex('users').insert({
    tenant: holder.tenant, user_id: userId, username: `u-${userId}`, email: `${userId}@example.invalid`,
    hashed_password: 'x', user_type: 'internal', first_name: 'R', last_name: 'T',
  });
  return userId;
}

async function publishBundle(
  userId: string,
  rules: Array<{ resource_type: string; action: string; template_key: string; config?: unknown }>,
  baseline: 'open' | 'closed' = 'open'
) {
  const bundleId = randomUUID();
  const revisionId = randomUUID();
  const tenant = holder.tenant;
  await knex('authorization_bundles').insert({ tenant, bundle_id: bundleId, bundle_key: `rma-${bundleId.slice(0, 8)}`, name: `RMA test ${bundleId.slice(0, 8)}`, is_system: false, status: 'active' });
  await knex('authorization_bundle_revisions').insert({ tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published', baseline });
  await knex('authorization_bundles').where({ tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
  await knex('authorization_bundle_rules').insert(rules.map((rule, position) => ({
    tenant, bundle_id: bundleId, revision_id: revisionId, resource_type: rule.resource_type, action: rule.action,
    template_key: rule.template_key, effect: 'narrow', config: JSON.stringify(rule.config ?? {}), position,
  })));
  await knex('authorization_bundle_assignments').insert({ tenant, bundle_id: bundleId, target_type: 'user', target_id: userId, status: 'active' });
}

async function newAsset(clientId: string, serial: string) {
  const assetId = randomUUID();
  await insertTestAssets(knex, {
    tenant: holder.tenant, asset_id: assetId, asset_type: 'unknown', client_id: clientId, asset_tag: `R-${assetId.slice(0, 8)}`,
    name: `Asset ${serial}`, serial_number: serial, status: 'active', location: '',
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  return assetId;
}

async function newStockCase(input: {
  clientId: string | null; assetId?: string | null; serial: string; mac: string; cost: number; dueInDays: number; withEvent?: boolean;
}): Promise<{ rmaId: string; unitId: string }> {
  const unitId = randomUUID();
  const rmaId = randomUUID();
  await knex('stock_units').insert({
    tenant: holder.tenant, unit_id: unitId, service_id: SERVICE, serial_number: input.serial, mac_address: input.mac,
    unit_cost: input.cost, cost_currency: 'EUR',
  });
  await knex('rma_cases').insert({
    tenant: holder.tenant, rma_id: rmaId, rma_number: `RMA-${rmaId.slice(0, 8)}`, rma_reference: `REF-${input.serial}`,
    returned_unit_id: unitId, service_id: SERVICE, client_id: input.clientId, asset_id: input.assetId ?? null,
    status: 'dead_unit_owed', dead_unit_due_date: new Date(Date.now() + input.dueInDays * DAY).toISOString(),
  });
  // rma_events is append-only, so a case a test must delete again is created without history.
  if (input.withEvent !== false) await knex.transaction((trx) => recordRmaEvent(trx, holder.tenant, {
    rmaId, eventType: 'opened' as any, fromStatus: null, toStatus: 'open', actorUserId: USERS.unrestricted,
  }));
  return { rmaId, unitId };
}

async function removeCase(rmaId: string, unitId?: string) {
  await knex('rma_cases').where({ tenant: holder.tenant, rma_id: rmaId }).del();
  if (unitId) await knex('stock_units').where({ tenant: holder.tenant, unit_id: unitId }).del();
}

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: getInventoryTestDatabaseConnection(), pool: { min: 1, max: 4 } });
  holder.knex = knex;
  holder.tenant = await createInventoryTestTenant(knex);
  USERS.unrestricted = (await knex('users').where({ tenant: holder.tenant }).first()).user_id;
  SERVICE = (await knex('service_catalog').where({ tenant: holder.tenant }).first()).service_id;
  CLIENT_A = (await knex('clients').where({ tenant: holder.tenant }).first()).client_id;
  await knex('clients').where({ tenant: holder.tenant, client_id: CLIENT_A }).update({ client_name: 'Alpha Visible Ltd' });
  CLIENT_B = randomUUID();
  await knex('clients').insert({ tenant: holder.tenant, client_id: CLIENT_B, client_name: 'Bravo Secret GmbH', billing_cycle: 'monthly' });
  await knex('asset_statuses').insert({ tenant: holder.tenant, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true });

  for (const key of ['limitedA', 'assetOperatorA', 'ownAssetsOnly', 'closedBundle'] as const) USERS[key] = await newUser();

  assets.aAsset = await newAsset(CLIENT_A, 'ASSET-SN-A');
  assets.bAsset = await newAsset(CLIENT_B, 'ASSET-SN-B');
  await knex('asset_associations').insert({ tenant: holder.tenant, asset_id: assets.bAsset, entity_id: USERS.ownAssetsOnly, entity_type: 'user', created_by: USERS.unrestricted });

  const fixtures: Array<[CaseKey, Parameters<typeof newStockCase>[0]]> = [
    ['aPlain', { clientId: CLIENT_A, serial: 'SN-ALPHA-PLAIN', mac: 'AA:AA:AA:00:00:01', cost: 11111, dueInDays: 1 }],
    ['aAsset', { clientId: CLIENT_A, assetId: assets.aAsset, serial: 'SN-ALPHA-ASSET', mac: 'AA:AA:AA:00:00:02', cost: 22222, dueInDays: 2 }],
    ['bPlain', { clientId: CLIENT_B, serial: 'SN-BRAVO-PLAIN', mac: 'BB:BB:BB:00:00:03', cost: 73313, dueInDays: 3 }],
    ['bAsset', { clientId: CLIENT_B, assetId: assets.bAsset, serial: 'SN-BRAVO-ASSET', mac: 'BB:BB:BB:00:00:04', cost: 84424, dueInDays: 4 }],
    ['noClient', { clientId: null, serial: 'SN-NOBODY', mac: 'CC:CC:CC:00:00:05', cost: 55555, dueInDays: 5 }],
  ];
  for (const [key, input] of fixtures) rma[key] = (await newStockCase(input)).rmaId;

  const selectedA = { selectedClientIds: [CLIENT_A] };
  await publishBundle(USERS.limitedA, [{ resource_type: 'client', action: 'read', template_key: 'selected_clients', config: selectedA }]);
  // The shipped Restricted Asset Operator rules: names `asset` only.
  await publishBundle(USERS.assetOperatorA, [
    { resource_type: 'asset', action: 'read', template_key: 'selected_clients', config: selectedA },
    { resource_type: 'asset', action: 'update', template_key: 'same_team' },
    { resource_type: 'asset', action: 'delete', template_key: 'same_team' },
  ]);
  await publishBundle(USERS.ownAssetsOnly, [{ resource_type: 'asset', action: 'read', template_key: 'own' }]);
  await publishBundle(USERS.closedBundle, [{ resource_type: 'ticket', action: 'read', template_key: 'own' }], 'closed');
});
beforeEach(() => { holder.grants = null; holder.userId = USERS.unrestricted; });
afterAll(async () => { await knex?.destroy(); });

describe('RMA read authorization', () => {
  it('1. report: a user limited to client A gets A rows only, and nothing of client B anywhere in the response', async () => {
    as('limitedA');
    const rows = await report();
    const body = JSON.stringify(rows);
    for (const secret of ['Bravo Secret GmbH', 'SN-BRAVO', 'ASSET-SN-B', 'BB:BB:BB', '73313', '84424', CLIENT_B]) {
      expect(body, secret).not.toContain(secret);
    }
    expect(keysOf(rows.map((r) => r.rma_id))).toEqual(VISIBLE.limitedA);
    expect(rows[0]).toMatchObject({ client_name: 'Alpha Visible Ltd', returned_serial_number: 'SN-ALPHA-PLAIN', returned_mac_address: 'AA:AA:AA:00:00:01' });
    expect(Number(rows[0].returned_unit_cost)).toBe(11111);
  });

  it('2. report: an unrestricted user gets all five rows in due-date order with days_remaining', async () => {
    const rows = await report();
    expect(rows.map((r) => r.rma_id)).toEqual(ALL.map((key) => rma[key]));
    expect(rows.map((r) => r.days_remaining)).toEqual([1, 2, 3, 4, 5]);
  });

  it('3. report: a row whose asset a bundle rule hides is absent, the readable asset row stays', async () => {
    as('ownAssetsOnly');
    const keys = await reportKeys();
    expect(keys).not.toContain('aAsset');
    expect(keys).toContain('bAsset');
    expect(keys).toEqual(VISIBLE.ownAssetsOnly);
  });

  it('4. report: a Restricted Asset Operator does not see the other client\'s case that has no asset', async () => {
    as('assetOperatorA');
    const keys = await reportKeys();
    expect(keys).not.toContain('bPlain');
    expect(keys).toEqual(VISIBLE.assetOperatorA);
  });

  it('5. report: a client-restricted user does not see the case with no client', async () => {
    as('limitedA');
    expect(await reportKeys()).not.toContain('noClient');
  });

  it.each(Object.keys(VISIBLE) as UserKey[])('6. list, detail, events, print data and client RMAs agree with the report: %s', async (user) => {
    as(user);
    const expected = VISIBLE[user];
    const seen: Record<string, CaseKey[]> = {
      report: await reportKeys(),
      list: keysOf((ok(await listRmaCases()) as any[]).map((r) => r.rma_id)),
      detail: [],
      events: [],
      print: keysOf((await loadReadableRmaCases({ tenant: holder.tenant, user: { user_id: holder.userId, user_type: 'internal' } }, ALL.map((k) => rma[k])))
        .flatMap((r) => (r ? [r.rma_id] : []))),
      client: keysOf([...(await listClientRmas(CLIENT_A)), ...(await listClientRmas(CLIENT_B))].map((r) => r.rma_id)),
    };
    for (const key of ALL) {
      if (ok(await getRmaCase(rma[key]))) seen.detail.push(key);
      if ((ok(await listRmaCaseEvents(rma[key])) as any[]).length > 0) seen.events.push(key);
    }
    expect(seen).toEqual({
      report: expected, list: expected, detail: expected, events: expected, print: expected,
      client: expected.filter((key) => key !== 'noClient'), // no client, so no client tab
    });
  });

  it('6b. client RMAs keep their row shape, newest first, and stay empty without inventory:read', async () => {
    const rows = await listClientRmas(CLIENT_A);
    expect(rows.map((r) => r.rma_id)).toEqual([rma.aAsset, rma.aPlain]);
    expect(rows[1]).toEqual({
      rma_id: rma.aPlain, rma_number: 'REF-SN-ALPHA-PLAIN', status: 'dead_unit_owed',
      created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/), service_name: expect.any(String), serial_number: 'SN-ALPHA-PLAIN',
    });
    holder.grants = new Set(['warranty:read']);
    expect(await listClientRmas(CLIENT_A)).toEqual([]);
  });

  it('7. a user restricted by asset rules is checked against the client that owns the asset now', async () => {
    const assetId = await newAsset(CLIENT_A, 'ASSET-SN-MOVED');
    const moved = await newStockCase({ clientId: CLIENT_A, assetId, serial: 'SN-MOVED', mac: 'AA:AA:AA:00:00:09', cost: 1, dueInDays: 9, withEvent: false });
    try {
      as('assetOperatorA');
      expect(ok(await getRmaCase(moved.rmaId))).toMatchObject({ rma_id: moved.rmaId });
      await knex('assets').where({ tenant: holder.tenant, asset_id: assetId }).update({ client_id: CLIENT_B });

      expect(await getRmaCase(moved.rmaId)).toBeNull();
      expect((await report()).map((r) => r.rma_id)).not.toContain(moved.rmaId);
      expect((ok(await listRmaCases()) as any[]).map((r) => r.rma_id)).not.toContain(moved.rmaId);
      expect((await listClientRmas(CLIENT_A)).map((r) => r.rma_id)).not.toContain(moved.rmaId);
    } finally {
      await removeCase(moved.rmaId, moved.unitId);
    }
  });

  it('8. a warranty-only user lists client-asset claims only and gets a permission error from the report', async () => {
    const assetId = await newAsset(CLIENT_A, 'ASSET-SN-CLAIM');
    const claim = randomUUID();
    await knex('rma_cases').insert({ tenant: holder.tenant, rma_id: claim, rma_number: `RMA-${claim.slice(0, 8)}`, asset_id: assetId, client_id: CLIENT_A, status: 'open' });
    try {
      holder.grants = new Set(['warranty:read']);
      expect((ok(await listRmaCases()) as any[]).map((r) => r.rma_id)).toEqual([claim]);
      expect(await getRmaCase(rma.aPlain)).toBeNull();
      expect(await deadUnitsOwedReport()).toHaveProperty('permissionError');
    } finally {
      await removeCase(claim);
    }
  });

  it('9. a closed bundle that names neither client nor asset yields no rows', async () => {
    as('closedBundle');
    expect(await report()).toEqual([]);
    expect(ok(await listRmaCases())).toEqual([]);
  });
});
