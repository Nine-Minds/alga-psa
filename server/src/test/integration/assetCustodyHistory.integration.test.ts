/**
 * Plan 2026-11-09-asset-checkout-parity — S45 (F095 / T044), integration half (real DB).
 *
 * One asset carries a row from every source of the chain-of-custody timeline: a rejected checkout request, a
 * receiving episode with custody events, project staging, a stock-unit delivery with its deployment checkout,
 * and an approved checkout with acceptance request + decision. The read model and the
 * GET /api/v1/assets/{id}/custody-history handler must return every entry, in the same deterministic order,
 * with names instead of ids. A second tenant proves isolation. A redaction on a custody field must remove it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { setRequestContext } from '@/lib/api/utils/requestContext';

const HOOK_TIMEOUT = 240_000;

vi.mock('@/lib/productAccess', () => ({
  getTenantProduct: vi.fn(async () => 'psa'),
  ProductAccessError: class extends Error {},
}));
vi.mock('@/lib/productSurfaceRegistry', () => ({ resolveProductApiBehavior: () => 'allowed' }));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  hasPermission: vi.fn().mockResolvedValue(true),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission: vi.fn().mockResolvedValue(true) }));
const state = vi.hoisted(() => ({ db: null as unknown as Knex, redactions: [] as string[] }));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => state.db) }));
vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: vi.fn(async () => ({
    authorizeResource: vi.fn(async () => ({ allowed: true, redactedFields: state.redactions })),
  })),
}));
vi.mock('@alga-psa/authorization/subject', async (original) => ({
  ...(await original<typeof import('@alga-psa/authorization/subject')>()),
  resolveAuthorizationSubject: (await import('../../../../test-utils/authorizationSubjectFixture')).resolveFixtureAuthorizationSubject,
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));

let db: Knex;
const tenants: string[] = [];
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__custody_history_fixture__').unscoped(name, 'custody history fixture');

/** Minute offsets from a fixed base keep the expected order explicit. */
const BASE = Date.parse('2026-12-01T09:00:00.000Z');
const at = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();

async function seedTenant(label: string) {
  const tenant = randomUUID();
  tenants.push(tenant);
  const cols = await unscoped('tenants').columnInfo();
  await unscoped('tenants').insert({
    tenant,
    ...('company_name' in cols ? { company_name: `${label} PSA` } : { client_name: `${label} PSA` }),
    email: `${tenant}@example.com`,
    ...('created_at' in cols ? { created_at: db.fn.now() } : {}),
    ...('updated_at' in cols ? { updated_at: db.fn.now() } : {}),
  });
  const userCols = await unscoped('users').columnInfo();
  const mkUser = async (first: string, last: string) => {
    const userId = randomUUID();
    await table(tenant, 'users').insert({
      tenant, user_id: userId, username: `${first}-${userId.slice(0, 8)}`, hashed_password: 'x', first_name: first, last_name: last,
      ...('email' in userCols ? { email: `${first}-${userId.slice(0, 8)}@example.com` } : {}),
      ...('user_type' in userCols ? { user_type: 'internal' } : {}),
      ...('is_inactive' in userCols ? { is_inactive: false } : {}),
    });
    return userId;
  };
  const alex = await mkUser(`${label}Alex`, 'Tech');
  const sam = await mkUser(`${label}Sam`, 'Approver');
  const clientId = randomUUID();
  await table(tenant, 'clients').insert({ tenant, client_id: clientId, client_name: `${label} Client`, billing_cycle: 'monthly' });
  const contactId = randomUUID();
  await table(tenant, 'contacts').insert({ tenant, contact_name_id: contactId, full_name: `${label} Jane Contact`, client_id: clientId, email: `jane-${contactId.slice(0, 6)}@example.com` });
  const mkLocation = async (name: string) => {
    const locationId = randomUUID();
    await table(tenant, 'stock_locations').insert({ tenant, location_id: locationId, name: `${label} ${name}`, location_type: 'office', is_default: false, is_active: true });
    return locationId;
  };
  const mainOffice = await mkLocation('Main Office');
  const annex = await mkLocation('Annex');
  const ticketId = randomUUID();
  const ticketNumber = `T-${label}-${tenant.slice(0, 5)}`;
  await table(tenant, 'tickets').insert({ tenant, ticket_id: ticketId, ticket_number: ticketNumber, client_id: clientId, title: 'Bench repair' });
  const assetId = randomUUID();
  await insertTestAssets(db, {
    tenant, asset_id: assetId, asset_type: 'unknown', client_id: clientId, asset_tag: `TAG-${assetId.slice(0, 6)}`,
    name: `${label} Laptop`, status: 'active', location: '', created_at: at(-60), updated_at: at(-60),
  });
  return { tenant, alex, sam, clientId, contactId, mainOffice, annex, ticketId, ticketNumber, assetId, label };
}
type Fx = Awaited<ReturnType<typeof seedTenant>>;

/** Rows from every source for fx.assetId; returns the ids needed to assert refs. */
async function seedHistory(fx: Fx) {
  const t = fx.tenant;
  const ids = {
    rejected: randomUUID(), delivery: randomUUID(), approved: randomUUID(), episode: randomUUID(),
    evReceived: randomUUID(), evMoved: randomUUID(), evHandedOff: randomUUID(),
    staging: randomUUID(), movement: randomUUID(), unit: randomUUID(), acceptReq: randomUUID(), acceptDec: randomUUID(),
  };
  // 1. a request that is rejected (checkouts + approval source). State 'rejected' stamps checked_in_*.
  await table(t, 'checkouts').insert({
    tenant: t, checkout_id: ids.rejected, item_kind: 'asset', item_id: fx.assetId, holder_kind: 'user', holder_id: fx.alex,
    client_id: fx.clientId, checked_out_at: at(0), requested_by: fx.alex, state: 'requested', source: 'request',
  });
  await table(t, 'checkouts').where({ checkout_id: ids.rejected }).update({
    state: 'rejected', checked_in_at: at(1), checked_in_by: fx.sam, rejection_note: 'Not this week',
  });
  // 2. receiving: an episode opened from a ticket, with received / moved / handed_off events, then closed.
  await table(t, 'asset_custody').insert({
    tenant: t, custody_id: ids.episode, asset_id: fx.assetId, client_id: fx.clientId, ticket_id: fx.ticketId, state: 'in_office',
    purpose: 'repair', holder_user_id: fx.alex, location_id: fx.mainOffice, opened_at: at(2), opened_by: fx.alex,
  });
  await table(t, 'asset_custody_events').insert([
    { tenant: t, event_id: ids.evReceived, custody_id: ids.episode, asset_id: fx.assetId, event_type: 'received', occurred_at: at(2), actor_user_id: fx.alex, to_location_id: fx.mainOffice, to_holder_user_id: fx.alex, note: 'Cracked hinge' },
    { tenant: t, event_id: ids.evMoved, custody_id: ids.episode, asset_id: fx.assetId, event_type: 'moved', occurred_at: at(3), actor_user_id: fx.alex, from_location_id: fx.mainOffice, to_location_id: fx.annex },
    { tenant: t, event_id: ids.evHandedOff, custody_id: ids.episode, asset_id: fx.assetId, event_type: 'handed_off', occurred_at: at(4), actor_user_id: fx.alex, from_holder_user_id: fx.alex, to_holder_user_id: fx.sam },
  ]);
  await table(t, 'asset_custody').where({ custody_id: ids.episode }).update({
    state: 'closed', closed_at: at(5), closed_by: fx.sam, close_reason: 'returned_to_client',
  });
  // 3. staging: a client asset staged for a project.
  const status = await table(t, 'statuses').first('status_id');
  const statusId = status?.status_id ?? randomUUID();
  if (!status) await table(t, 'statuses').insert({ tenant: t, status_id: statusId, name: 'Active', status_type: 'project', order_number: 1, is_closed: false, created_by: fx.alex });
  const projectId = randomUUID();
  await table(t, 'projects').insert({ tenant: t, project_id: projectId, project_name: 'Rollout', client_id: fx.clientId, status: statusId, wbs_code: '1', project_number: `P-${projectId.slice(0, 6)}` });
  await table(t, 'project_staging_lines').insert({
    tenant: t, staging_line_id: ids.staging, project_id: projectId, kind: 'client_asset', status: 'installed', asset_id: fx.assetId, quantity: 1,
    staged_at: at(6), staged_by: fx.alex, installed_at: at(7), installed_by: fx.alex,
  });
  // 4. delivery: the asset's stock unit was consumed, and the deployment checkout opened with source 'delivery'.
  const typeId = randomUUID();
  await table(t, 'service_types').insert({ tenant: t, id: typeId, name: 'Hardware', is_active: true, order_number: 1 });
  const serviceId = randomUUID();
  await table(t, 'service_catalog').insert({ tenant: t, service_id: serviceId, service_name: 'Laptop 14', item_kind: 'product', billing_method: 'per_unit', custom_service_type_id: typeId, default_rate: 100000, is_active: true });
  await table(t, 'stock_units').insert({ tenant: t, unit_id: ids.unit, service_id: serviceId, serial_number: `SN-${ids.unit.slice(0, 8)}`, status: 'delivered', asset_id: fx.assetId });
  await db.raw('ALTER TABLE stock_movements DISABLE TRIGGER USER');
  await table(t, 'stock_movements').insert({
    tenant: t, movement_id: ids.movement, movement_type: 'consume', service_id: serviceId, unit_id: ids.unit, from_location_id: fx.mainOffice,
    quantity: 1, source_doc_type: 'ticket_material', source_doc_id: fx.ticketId, performed_by: fx.alex, created_at: at(8),
  });
  await db.raw('ALTER TABLE stock_movements ENABLE TRIGGER USER');
  await table(t, 'checkouts').insert({
    tenant: t, checkout_id: ids.delivery, item_kind: 'asset', item_id: fx.assetId, holder_kind: 'contact', holder_id: fx.contactId,
    client_id: fx.clientId, checked_out_at: at(9), checked_out_by: fx.alex, checked_in_at: at(11), checked_in_by: fx.alex,
    checkin_note: 'Swapped for a new unit', source: 'delivery', state: 'closed',
  });
  // 5. an approved checkout with acceptance request + decision. Approval stamps checked_out_at = approved_at.
  await table(t, 'acceptance_requests').insert({
    tenant: t, request_id: ids.acceptReq, subject_kind: 'checkout', subject_id: ids.approved, contact_id: fx.contactId,
    recipient_email: 'jane@example.com', agreement_text: 'I accept', agreement_version: 'v1', agreement_hash: 'a'.repeat(64),
    state: 'accepted', expires_at: at(60 * 24), created_by: fx.alex, created_at: at(13),
  });
  await table(t, 'checkouts').insert({
    tenant: t, checkout_id: ids.approved, item_kind: 'asset', item_id: fx.assetId, holder_kind: 'contact', holder_id: fx.contactId,
    client_id: fx.clientId, checked_out_at: at(12), checked_out_by: fx.sam, requested_by: fx.alex, approved_by: fx.sam, approved_at: at(12),
    checked_in_at: at(16), checked_in_by: fx.sam, source: 'manual', state: 'closed', acceptance_state: 'accepted', acceptance_request_id: ids.acceptReq,
  });
  await table(t, 'acceptance_decisions').insert({
    tenant: t, decision_id: ids.acceptDec, request_id: ids.acceptReq, decision: 'accepted', method: 'portal', contact_id: fx.contactId,
    signer_name: `${fx.label} Jane Contact`, agreement_hash: 'a'.repeat(64), agreement_version: 'v1', decided_at: at(14), comment: 'Looks good',
  });
  return ids;
}

const AUTH_USER = (fx: Fx) => ({ user_id: fx.alex, user_type: 'internal' as const, roles: [] });

/** The expected timeline for fx's asset: [occurred_at minute, kind, source] in order. */
const EXPECTED: Array<[number, string, string]> = [
  [0, 'checkout_requested', 'checkout'],
  [1, 'checkout_rejected', 'approval'],
  [2, 'received', 'receiving'],
  [3, 'custody_moved', 'custody'],
  [4, 'custody_handed_off', 'custody'],
  [5, 'custody_closed', 'custody'],
  [6, 'staging_staged', 'staging'],
  [7, 'staging_installed', 'staging'],
  [8, 'delivered', 'delivery'],
  [9, 'deployed', 'delivery'],
  [11, 'checked_in', 'delivery'],
  [12, 'checkout_approved', 'approval'], // same instant as the checkout it opened: approval first
  [12, 'checked_out', 'checkout'],
  [13, 'acceptance_requested', 'acceptance'],
  [14, 'acceptance_accepted', 'acceptance'],
  [16, 'checked_in', 'checkout'],
];

describe('chain-of-custody history (integration)', () => {
  let fx: Fx;
  let other: Fx;
  let ids: Awaited<ReturnType<typeof seedHistory>>;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    state.db = db;
    fx = await seedTenant('Alpha');
    other = await seedTenant('Bravo');
    ids = await seedHistory(fx);
    await seedHistory(other);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db.raw('ALTER TABLE asset_custody_events DISABLE TRIGGER USER').catch(() => undefined);
    await db.raw('ALTER TABLE stock_movements DISABLE TRIGGER USER').catch(() => undefined);
    for (const tenant of tenants) {
      for (const name of [
        'acceptance_decisions', 'acceptance_requests', 'checkouts', 'project_staging_lines', 'projects', 'stock_movements', 'stock_units',
        'service_catalog', 'service_types', 'asset_custody_events', 'asset_custody', 'asset_history', 'assets', 'tickets', 'stock_locations',
        'contacts', 'clients', 'statuses', 'users',
      ]) await table(tenant, name).del().catch(() => undefined);
      await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
    }
    await db.raw('ALTER TABLE asset_custody_events ENABLE TRIGGER USER').catch(() => undefined);
    await db.raw('ALTER TABLE stock_movements ENABLE TRIGGER USER').catch(() => undefined);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('read model returns every source in order, with the right kinds and names, never ids', async () => {
    const { getCustodyHistoryService } = await import('@alga-psa/assets/lib/custody/service');
    const { entries } = await getCustodyHistoryService(db, fx.tenant, AUTH_USER(fx), fx.assetId);

    expect(entries.map((e) => [(Date.parse(e.occurred_at) - BASE) / 60_000, e.kind, e.source])).toEqual(EXPECTED);
    // Stable entry ids and refs back to the source rows.
    expect(entries.every((e) => e.entry_id.includes(e.ref.id))).toBe(true);
    const byKind = (kind: string, source?: string) => entries.find((e) => e.kind === kind && (!source || e.source === source))!;
    expect(byKind('checkout_requested').ref).toEqual({ type: 'checkouts', id: ids.rejected });
    expect(byKind('checkout_rejected')).toMatchObject({ actor: 'AlphaSam Approver', note: 'Not this week' });
    expect(byKind('received')).toMatchObject({ ref: { type: 'asset_custody_events', id: ids.evReceived }, ticket_number: fx.ticketNumber, location: 'Alpha Main Office', note: 'Cracked hinge' });
    expect(byKind('custody_moved')).toMatchObject({ location: 'Alpha Annex' });
    expect(byKind('custody_handed_off')).toMatchObject({ holder: 'AlphaSam Approver', actor: 'AlphaAlex Tech' });
    expect(byKind('custody_closed')).toMatchObject({ note: 'returned to client', ref: { type: 'asset_custody', id: ids.episode } });
    expect(byKind('staging_installed').ref).toEqual({ type: 'project_staging_lines', id: ids.staging });
    expect(byKind('delivered')).toMatchObject({ ref: { type: 'stock_movements', id: ids.movement }, location: 'Alpha Main Office' });
    expect(byKind('deployed')).toMatchObject({ holder: 'Alpha Jane Contact', holder_kind: 'contact', ref: { type: 'checkouts', id: ids.delivery } });
    expect(byKind('checkout_approved')).toMatchObject({ actor: 'AlphaSam Approver', note: 'Requested by AlphaAlex Tech', holder: 'Alpha Jane Contact' });
    // Acceptance links through checkouts.acceptance_request_id and subject_id; the decision names the signer.
    expect(byKind('acceptance_requested')).toMatchObject({ holder: 'Alpha Jane Contact', ref: { type: 'acceptance_requests', id: ids.acceptReq } });
    expect(byKind('acceptance_accepted')).toMatchObject({ actor: 'Alpha Jane Contact', note: 'Looks good', ref: { type: 'acceptance_decisions', id: ids.acceptDec } });
    // No raw ids leak into any display field.
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    for (const e of entries) {
      for (const field of ['actor', 'holder', 'location', 'ticket_number', 'note', 'summary'] as const) {
        expect(e[field] ?? '').not.toMatch(uuid);
      }
    }
    // Deterministic: a second read is identical.
    const again = await getCustodyHistoryService(db, fx.tenant, AUTH_USER(fx), fx.assetId);
    expect(again.entries.map((e) => e.entry_id)).toEqual(entries.map((e) => e.entry_id));
  }, HOOK_TIMEOUT);

  it('is tenant scoped: another tenant never contributes rows and cannot read this asset', async () => {
    const { getCustodyHistoryService } = await import('@alga-psa/assets/lib/custody/service');
    const { getCustodyHistory } = await import('@alga-psa/assets/lib/custodyHistory');
    const mine = await getCustodyHistoryService(db, fx.tenant, AUTH_USER(fx), fx.assetId);
    expect(JSON.stringify(mine)).not.toContain('Bravo');
    // Asking tenant B for tenant A's asset: the asset gate answers not_found and no data.
    await expect(getCustodyHistoryService(db, other.tenant, AUTH_USER(other), fx.assetId)).rejects.toMatchObject({ code: 'not_found' });
    // Even bypassing the gate, the tenant filter returns nothing for a foreign asset id.
    const { createAssetReadContext } = await import('@alga-psa/assets/lib/assetReadAuthorization');
    const ctx = await createAssetReadContext(db, other.tenant, AUTH_USER(other));
    expect((await getCustodyHistory(db, other.tenant, ctx, fx.assetId)).entries).toEqual([]);
    // And B's own timeline is B's rows only.
    const theirs = await getCustodyHistoryService(db, other.tenant, AUTH_USER(other), other.assetId);
    expect(theirs.entries).toHaveLength(EXPECTED.length);
    expect(JSON.stringify(theirs)).not.toContain('Alpha');
  }, HOOK_TIMEOUT);

  function request(f: Fx) {
    const req = new Request(`http://localhost/api/v1/assets/${f.assetId}/custody-history`) as any;
    setRequestContext(req, { tenant: f.tenant, user: { user_id: f.alex, tenant: f.tenant, user_type: 'internal' }, apiKeyId: 'review-key' } as any);
    return req;
  }

  it('GET handler returns the same entries in the same order, in the standard envelope', async () => {
    state.redactions = [];
    const { ApiAssetCustodyController } = await import('@/lib/api/controllers/ApiAssetCustodyController');
    const response = await new ApiAssetCustodyController().getHistory(request(fx), { id: fx.assetId });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.entries.map((e: any) => [(Date.parse(e.occurred_at) - BASE) / 60_000, e.kind, e.source])).toEqual(EXPECTED);
    expect(body.data.entries[0]).toEqual(expect.objectContaining({
      entry_id: expect.any(String), occurred_at: expect.any(String), kind: expect.any(String), source: expect.any(String),
      actor: expect.anything(), summary: expect.any(String), ref: { type: 'checkouts', id: ids.rejected },
    }));
    expect(JSON.stringify(body)).not.toContain('Bravo');
  }, HOOK_TIMEOUT);

  it('GET handler answers 404 for an asset of another tenant', async () => {
    state.redactions = [];
    const { ApiAssetCustodyController } = await import('@/lib/api/controllers/ApiAssetCustodyController');
    const req = request(other);
    const response = await new ApiAssetCustodyController().getHistory(req, { id: fx.assetId });
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('Alpha');
  }, HOOK_TIMEOUT);

  it('GET handler keeps redacted custody fields redacted', async () => {
    const { ApiAssetCustodyController } = await import('@/lib/api/controllers/ApiAssetCustodyController');
    state.redactions = ['asset_custody_events.note', 'checkouts.rejection_note'];
    const noNotes = await (await new ApiAssetCustodyController().getHistory(request(fx), { id: fx.assetId })).json();
    const text = JSON.stringify(noNotes);
    expect(text).not.toContain('Cracked hinge');
    expect(text).not.toContain('Not this week');
    expect(noNotes.data.entries).toHaveLength(EXPECTED.length);
    state.redactions = ['stock_locations.name'];
    const noLocations = JSON.stringify(await (await new ApiAssetCustodyController().getHistory(request(fx), { id: fx.assetId })).json());
    expect(noLocations).not.toContain('Alpha Main Office');
    expect(noLocations).not.toContain('Alpha Annex');
    state.redactions = [];
  }, HOOK_TIMEOUT);
});
