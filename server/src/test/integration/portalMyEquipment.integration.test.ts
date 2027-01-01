/**
 * Plan 2026-11-09-asset-checkout-parity — S39 portal "My equipment" (F062, F063; supports T029).
 *
 * Real Postgres. Drives `loadPortalEquipment` / `decidePortalCheckoutAcceptance` (the code behind the portal
 * actions) and the `withAuth` action wrappers themselves for the MSP-user rejection.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { tenantDb, withTransaction } from '@alga-psa/db';
import { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';
import { checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import { updateAssetCheckoutSettings } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import {
  decidePortalCheckoutAcceptance,
  loadPortalEquipment,
  PortalEquipmentError,
} from '../../../../packages/client-portal/src/lib/portalEquipment';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;

const state = vi.hoisted(() => ({
  db: null as unknown as Knex,
  published: [] as Array<{ eventType: string; payload: Record<string, any> }>,
  user: { user_id: 'u', user_type: 'internal', contact_id: null as string | null, roles: [] as any[], tenant: 't' },
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  evaluateFeatureFlag: vi.fn(async () => ({ status: 'evaluated' as const, enabled: true })),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async (input: any) => {
    state.published.push({ eventType: input.eventType, payload: input.payload });
  }),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => state.db }));
vi.mock('@/lib/eventBus', () => ({ getEventBus: () => ({ subscribe: async () => undefined, unsubscribe: async () => undefined }) }));
vi.mock('@alga-psa/auth', () => {
  const wrap = (fn: any) => async (...args: any[]) => fn(state.user, { tenant: state.user.tenant }, ...args);
  return { withAuth: wrap, withOptionalAuth: wrap, hasPermission: async () => true };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': 'vitest-portal' }),
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: state.db, tenant: state.user.tenant }),
  };
});

const AGREEMENT = 'I will take care of this equipment.';
const cleanupTenants = new Set<string>();
let db: Knex;

const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__s39_fixture__').unscoped(name, 'S39 portal equipment integration fixture');

async function seed() {
  const tenant = randomUUID();
  cleanupTenants.add(tenant);
  const tenantCols = await unscoped('tenants').columnInfo();
  await unscoped('tenants').insert({
    tenant,
    ...('company_name' in tenantCols ? { company_name: 'Portal PSA' } : { client_name: 'Portal PSA' }),
    email: `portal-${tenant}@example.com`,
  });

  const userCols = await table(tenant, 'users').columnInfo();
  const actorUserId = randomUUID();
  await table(tenant, 'users').insert({
    tenant,
    user_id: actorUserId,
    username: `s39-${tenant.slice(0, 8)}`,
    hashed_password: 'x',
    first_name: 'Alex',
    last_name: 'Operator',
    email: `s39-${tenant.slice(0, 8)}@example.com`,
    ...('user_type' in userCols ? { user_type: 'internal' } : {}),
    ...('is_inactive' in userCols ? { is_inactive: false } : {}),
  });

  const mspClientId = randomUUID();
  await table(tenant, 'clients').insert({ tenant, client_id: mspClientId, client_name: 'Own MSP' });
  await table(tenant, 'tenant_companies').insert({ tenant, client_id: mspClientId, is_default: true });
  const clientId = randomUUID();
  await table(tenant, 'clients').insert({ tenant, client_id: clientId, client_name: 'Acme Corp' });
  const otherClientId = randomUUID();
  await table(tenant, 'clients').insert({ tenant, client_id: otherClientId, client_name: 'Globex' });

  const contactGroupId = randomUUID();
  await table(tenant, 'client_portal_visibility_groups').insert({
    tenant, group_id: contactGroupId, client_id: clientId, name: 'Contact scoped', ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'contact',
  });
  const contact = async (name: string, client: string, { groupId, ...extra }: { groupId?: string; manager_contact_id?: string } = {}) => {
    const id = randomUUID();
    await table(tenant, 'contacts').insert({
      tenant, contact_name_id: id, client_id: client, full_name: name, email: `${name.replace(/\W/g, '').toLowerCase()}.${id.slice(0, 6)}@example.com`, ...extra,
    });
    if (groupId) await setContactGroups(db, tenant, id, groupId);
    return id;
  };
  const jane = await contact('Jane Doe', clientId, { groupId: contactGroupId });
  const bob = await contact('Bob Report', clientId, { groupId: contactGroupId, manager_contact_id: jane });
  const pat = await contact('Pat Peer', clientId, { groupId: contactGroupId });
  const cleo = await contact('Cleo Client', clientId); // no group => client scope
  const gary = await contact('Gary Globex', otherClientId);

  const locationId = randomUUID();
  await table(tenant, 'client_locations').insert({
    tenant, location_id: locationId, client_id: clientId, location_name: 'Board Room', address_line1: '1 Main St', city: 'Austin',
    country_code: 'US', country_name: 'United States', is_active: true,
  });

  const asset = async (name: string, client: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await table(tenant, 'assets').insert({
      tenant, asset_id: id, asset_type: 'unknown', client_id: client, asset_tag: `T-${id.slice(0, 6)}`, name, status: 'active',
      purchase_cost: 123450, order_number: 'PO-SECRET-1', ...extra,
    });
    return id;
  };
  await updateAssetCheckoutSettings(db, tenant, { agreement_text: AGREEMENT, default_requires_acceptance: true }, actorUserId);

  const out = (item: any, holder: any, options: Record<string, unknown> = {}) =>
    checkOut(db, tenant, item, holder, { actorUserId, source: 'manual', ...options } as any).then((r) => r.checkout);

  return { tenant, actorUserId, mspClientId, clientId, otherClientId, jane, bob, pat, cleo, gary, locationId, asset, out };
}

const visibilityFor = (tenant: string, contactId: string) =>
  db.transaction((trx) => getClientContactVisibilityContext(trx, tenant, contactId));

const load = async (tenant: string, contactId: string) => {
  const visibility = await visibilityFor(tenant, contactId);
  return db.transaction((trx) => loadPortalEquipment(trx, tenant, visibility));
};
const namesOf = (result: Awaited<ReturnType<typeof load>>) =>
  result.groups.flatMap((g) => [...g.assets, ...g.license_seats, ...g.accessories].map((i) => i.name)).sort();

describe('portal My equipment (S39)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    state.db = db;
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) {
      for (const name of [
        'acceptance_decisions', 'acceptance_links', 'acceptance_requests', 'checkouts', 'asset_history', 'assets', 'software_licenses',
        'asset_checkout_settings', 'client_locations', 'contacts', 'client_portal_visibility_groups', 'tenant_companies', 'clients', 'users',
      ]) {
        await table(tenant, name).del().catch(() => undefined);
      }
      await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
    }
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    state.published.length = 0;
  });

  it('lists effective holdings, MSP loaners and license seats for the contact, with due and overdue derived and no commercial fields', async () => {
    const fx = await seed();
    const laptop = await fx.asset('Jane Laptop', fx.clientId);
    const dock = await fx.asset('Jane Dock', fx.clientId);
    const loaner = await fx.asset('Loaner Tablet', fx.mspClientId, { ownership: 'msp' });
    await fx.out({ kind: 'asset', id: laptop }, { kind: 'contact', id: fx.jane }, { expectedCheckinAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    await fx.out({ kind: 'asset', id: dock }, { kind: 'asset', id: laptop });
    await fx.out({ kind: 'asset', id: loaner }, { kind: 'contact', id: fx.jane });
    const [license] = await table(fx.tenant, 'software_licenses')
      .insert({ tenant: fx.tenant, name: 'Office Seat', manufacturer: 'Microsoft', client_id: fx.clientId, seats: 5, purchase_cost: 9900, order_number: 'LIC-SECRET' })
      .returning('license_id');
    await fx.out({ kind: 'license', id: license.license_id }, { kind: 'contact', id: fx.jane });

    const result = await load(fx.tenant, fx.jane);
    expect(namesOf(result)).toEqual(['Jane Dock', 'Jane Laptop', 'Loaner Tablet', 'Office Seat']);
    const [me] = result.groups;
    expect(me.holder_kind).toBe('me');
    expect(me.assets.find((a) => a.name === 'Jane Dock')).toMatchObject({ held_via_name: 'Jane Laptop', is_loaner: false });
    expect(me.assets.find((a) => a.name === 'Loaner Tablet')).toMatchObject({ is_loaner: true });
    expect(me.assets.find((a) => a.name === 'Jane Laptop')).toMatchObject({ is_overdue: true });
    expect(me.assets.find((a) => a.name === 'Jane Laptop')?.expected_checkin_at).toBeTruthy();
    expect(me.license_seats[0]).toMatchObject({ name: 'Office Seat', detail: 'Microsoft' });

    const json = JSON.stringify(result);
    for (const secret of ['123450', 'PO-SECRET-1', 'LIC-SECRET', 'purchase_cost', 'order_number', 'product_key', 'asset_id']) {
      expect(json).not.toContain(secret);
    }
  });

  it('contact scope sees own and reports-to subtree holdings, never a peer or a location; client scope also sees locations and the client', async () => {
    const fx = await seed();
    const janes = await fx.asset('Jane Laptop', fx.clientId);
    const bobs = await fx.asset('Bob Laptop', fx.clientId);
    const pats = await fx.asset('Pat Laptop', fx.clientId);
    const roomTv = await fx.asset('Board Room TV', fx.clientId);
    const clientPrinter = await fx.asset('Shared Printer', fx.clientId);
    await fx.out({ kind: 'asset', id: janes }, { kind: 'contact', id: fx.jane });
    await fx.out({ kind: 'asset', id: bobs }, { kind: 'contact', id: fx.bob });
    await fx.out({ kind: 'asset', id: pats }, { kind: 'contact', id: fx.pat });
    await fx.out({ kind: 'asset', id: roomTv }, { kind: 'location', id: fx.locationId });
    await fx.out({ kind: 'asset', id: clientPrinter }, { kind: 'client', id: fx.clientId });

    const jane = await load(fx.tenant, fx.jane);
    expect(namesOf(jane)).toEqual(['Bob Laptop', 'Jane Laptop']);
    expect(jane.groups.map((g) => g.holder_kind)).toEqual(['me', 'contact']);

    const pat = await load(fx.tenant, fx.pat);
    expect(namesOf(pat)).toEqual(['Pat Laptop']);

    const cleo = await load(fx.tenant, fx.cleo);
    expect(namesOf(cleo)).toEqual(['Bob Laptop', 'Board Room TV', 'Jane Laptop', 'Pat Laptop', 'Shared Printer'].sort());
    expect(cleo.groups.map((g) => g.holder_kind).sort()).toEqual(['client', 'contact', 'contact', 'contact', 'location']);
  });

  it("never shows another client's assets, and shows a loaner only to the contact it is checked out to", async () => {
    const fx = await seed();
    const globexLaptop = await fx.asset('Globex Laptop', fx.otherClientId);
    await fx.out({ kind: 'asset', id: globexLaptop }, { kind: 'contact', id: fx.gary });
    const loaner = await fx.asset('Loaner Phone', fx.mspClientId, { ownership: 'msp' });
    await fx.out({ kind: 'asset', id: loaner }, { kind: 'contact', id: fx.bob });
    const mine = await fx.asset('Cleo Laptop', fx.clientId);
    await fx.out({ kind: 'asset', id: mine }, { kind: 'contact', id: fx.cleo });

    // Even a client-scope user of Acme sees no Globex asset; the loaner is Bob's, so Jane (his manager) and Cleo see it.
    expect(namesOf(await load(fx.tenant, fx.cleo))).toEqual(['Cleo Laptop', 'Loaner Phone']);
    expect(namesOf(await load(fx.tenant, fx.jane))).toEqual(['Loaner Phone']);
    expect(namesOf(await load(fx.tenant, fx.pat))).toEqual([]);
    // Globex's own user sees their own client's asset and nothing of Acme's.
    expect(namesOf(await load(fx.tenant, fx.gary))).toEqual(['Globex Laptop']);
  });

  it('accept records a portal decision for the signed-in holder and nobody else', async () => {
    const fx = await seed();
    const mine = await fx.asset('Jane Laptop', fx.clientId);
    const bobs = await fx.asset('Bob Laptop', fx.clientId);
    const rooms = await fx.asset('Room TV', fx.clientId);
    const janeCheckout = await fx.out({ kind: 'asset', id: mine }, { kind: 'contact', id: fx.jane }, { requiresAcceptance: true });
    const bobCheckout = await fx.out({ kind: 'asset', id: bobs }, { kind: 'contact', id: fx.bob }, { requiresAcceptance: true });
    const roomCheckout = await fx.out({ kind: 'asset', id: rooms }, { kind: 'location', id: fx.locationId });

    const before = await load(fx.tenant, fx.jane);
    expect(before.pending.map((p) => p.item_name)).toEqual(['Jane Laptop']); // Bob's is his to decide
    expect(before.pending[0].agreement_text).toBe(AGREEMENT);

    const decide = (checkoutId: string, contactId: string, decision: 'accepted' | 'declined', hash = before.pending[0].agreement_hash, extra = {}) =>
      withTransaction(db, (trx) => decidePortalCheckoutAcceptance(trx, fx.tenant, contactId, checkoutId, decision, { agreementHash: hash, ...extra }, { ip: '203.0.113.9', userAgent: 'ua' }));

    // Someone else's, a subtree contact's, a location's and an unknown id all look the same: not found.
    for (const [id, who] of [[janeCheckout.checkout_id, fx.pat], [bobCheckout.checkout_id, fx.jane], [roomCheckout.checkout_id, fx.jane], [randomUUID(), fx.jane], ['nope', fx.jane]] as const) {
      await expect(decide(id, who, 'accepted', undefined, { signerName: 'X' })).rejects.toMatchObject({ code: 'not_found' });
    }
    await expect(decide(janeCheckout.checkout_id, fx.jane, 'accepted', undefined, { signerName: ' ' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(decide(janeCheckout.checkout_id, fx.jane, 'accepted', 'wrong-hash', { signerName: 'Jane Doe' })).rejects.toMatchObject({ code: 'agreement_changed' });
    expect(state.published.filter((e) => e.eventType === 'CHECKOUT_ACCEPTED')).toHaveLength(0);

    await decide(janeCheckout.checkout_id, fx.jane, 'accepted', undefined, { signerName: 'Jane Q. Doe' });
    const row = await table(fx.tenant, 'checkouts').where({ checkout_id: janeCheckout.checkout_id }).first();
    expect(row).toMatchObject({ state: 'open', acceptance_state: 'accepted' });
    const decision = await table(fx.tenant, 'acceptance_decisions').where({ request_id: row.acceptance_request_id }).first();
    expect(decision).toMatchObject({ method: 'portal', decision: 'accepted', contact_id: fx.jane, signer_name: 'Jane Q. Doe', ip: '203.0.113.9', user_agent: 'ua' });
    expect(state.published.filter((e) => e.eventType === 'CHECKOUT_ACCEPTED')).toHaveLength(1);

    // Decided: no longer pending for the contact, and a second attempt is not found.
    expect((await load(fx.tenant, fx.jane)).pending).toHaveLength(0);
    await expect(decide(janeCheckout.checkout_id, fx.jane, 'declined')).rejects.toBeInstanceOf(PortalEquipmentError);
  });

  it('decline records the comment and leaves the checkout open', async () => {
    const fx = await seed();
    const laptop = await fx.asset('Jane Laptop', fx.clientId);
    const checkout = await fx.out({ kind: 'asset', id: laptop }, { kind: 'contact', id: fx.jane }, { requiresAcceptance: true });
    const [{ agreement_hash }] = (await load(fx.tenant, fx.jane)).pending;
    await withTransaction(db, (trx) =>
      decidePortalCheckoutAcceptance(trx, fx.tenant, fx.jane, checkout.checkout_id, 'declined', { agreementHash: agreement_hash, comment: 'Not mine' }),
    );
    const row = await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first();
    expect(row).toMatchObject({ state: 'open', acceptance_state: 'declined' });
    expect(await table(fx.tenant, 'acceptance_decisions').where({ request_id: row.acceptance_request_id }).first()).toMatchObject({ method: 'portal', decision: 'declined', comment: 'Not mine' });
    expect(state.published.filter((e) => e.eventType === 'CHECKOUT_DECLINED')).toHaveLength(1);
  });

  it('the actions reject MSP users and take the contact from the session', async () => {
    const fx = await seed();
    const laptop = await fx.asset('Jane Laptop', fx.clientId);
    const checkout = await fx.out({ kind: 'asset', id: laptop }, { kind: 'contact', id: fx.jane }, { requiresAcceptance: true });
    const { getMyEquipment, decideMyCheckoutAcceptance } = await import(
      '../../../../packages/client-portal/src/actions/client-portal-actions/client-equipment'
    );

    state.user = { user_id: fx.actorUserId, user_type: 'internal', contact_id: null, roles: [], tenant: fx.tenant };
    expect(await getMyEquipment()).toHaveProperty('permissionError');
    expect(await decideMyCheckoutAcceptance(checkout.checkout_id, 'accepted', { signerName: 'x', agreementHash: 'h' })).toHaveProperty('permissionError');

    // A portal user for a different contact cannot decide Jane's checkout; error is the uniform not-found.
    state.user = { user_id: 'portal-pat', user_type: 'client', contact_id: fx.pat, roles: [], tenant: fx.tenant };
    const refused = await decideMyCheckoutAcceptance(checkout.checkout_id, 'accepted', { signerName: 'Pat', agreementHash: 'h' });
    expect(refused).toMatchObject({ actionError: 'This request could not be found.' });

    state.user = { user_id: 'portal-jane', user_type: 'client', contact_id: fx.jane, roles: [], tenant: fx.tenant };
    const mine = (await getMyEquipment()) as Awaited<ReturnType<typeof load>>;
    expect(mine.pending).toHaveLength(1);
    const ok = await decideMyCheckoutAcceptance(checkout.checkout_id, 'accepted', { signerName: 'Jane Doe', agreementHash: mine.pending[0].agreement_hash });
    expect(ok).toEqual({ decision: 'accepted' });
    const decision = await table(fx.tenant, 'acceptance_decisions').first();
    expect(decision).toMatchObject({ method: 'portal', ip: '203.0.113.9', user_agent: 'vitest-portal', contact_id: fx.jane });
  });
});
