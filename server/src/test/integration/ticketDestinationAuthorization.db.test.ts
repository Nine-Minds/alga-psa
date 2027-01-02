/**
 * Destination authorization when a ticket changes client, on real Postgres with real authorization bundles.
 *
 * Nothing about permissions is mocked: the restricted user is a real internal user with `ticket:read` and
 * `ticket:update`, kept to clients A and C by a published bundle. Only the session is injected, so each write is the
 * function the screen or the REST route calls: `updateTicketWithCache`, `updateTicket` and `TicketService.update`.
 *
 * A refused write must leave the ticket row, the audit log and the published events untouched.
 *
 * The last block covers unlinking a ticket's asset, which is how staff clear the linked-asset refusal.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const dbRef = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
const session = vi.hoisted(() => ({ user: null as any }));
/** Every event a write publishes, whichever publisher it uses. */
const events = vi.hoisted(() => ({ published: [] as unknown[] }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
  getConnection: vi.fn(async () => dbRef.knex),
}));

vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  getSession: async () => null,
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
}));

vi.mock('@alga-psa/users/actions', async (original) => ({
  ...await original<typeof import('@alga-psa/users/actions')>(),
  findUserByIdForApi: (await import('../../../../packages/users/src/actions/user-actions/findUserByIdForApi')).findUserByIdForApi,
}));
vi.mock('@alga-psa/user-composition/lib/avatarUtils', () => ({ getUserAvatarUrl: async () => null }));
vi.mock('../../lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));

vi.mock('@alga-psa/event-bus/publishers', () => {
  const record = async (event: unknown) => { events.published.push(event); };
  return {
    publishEvent: vi.fn(record),
    publishWorkflowEvent: vi.fn(record),
    publishNonCatalogWorkflowEvent: vi.fn(record),
    publishStoredWorkflowEvent: vi.fn(record),
    publishBuiltWorkflowPayload: vi.fn(record),
    publishNonCatalogEventByName: vi.fn(record),
    publishUnregisteredEventType: vi.fn(record),
  };
});

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: vi.fn(() => ({ publish: vi.fn(async (event: unknown) => { events.published.push(event); }) })),
  ServerEventPublisher: class {},
}));

vi.mock('@alga-psa/analytics', () => ({
  captureAnalytics: vi.fn(),
  ServerAnalyticsTracker: class {},
  analytics: { capture: vi.fn() },
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('../../../../packages/tickets/src/lib/liveUpdates', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishTicketUpdate: vi.fn(async (event: unknown) => { events.published.push(event); }),
}));

import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { removeAssetAssociation } from '@alga-psa/assets/actions/assetActions';
import { updateTicketWithCache } from '../../../../packages/tickets/src/actions/optimizedTicketActions';
import { addTicket, createTicketFromAsset, updateTicket } from '../../../../packages/tickets/src/actions/ticketActions';
import { NextRequest } from 'next/server';
import { POST as postTicket } from '../../app/api/v1/tickets/route';
import { POST as postTicketFromAsset } from '../../app/api/v1/tickets/from-asset/route';
import { TicketService } from '../../lib/api/services/TicketService';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { createCloseRulesFixture, insertTicket, type CloseRulesFixture } from './helpers/closeRulesFixture';
import { createTestApiKey } from '../e2e/utils/apiTestHelpers';

const HOOK_TIMEOUT = 240_000;

let db: Knex;
let fixture: CloseRulesFixture;
let mspUser: any;
/** Kept to clients A (the fixture's) and C by a bundle on `client` and `ticket`. */
let restricted: any;
/** Kept to the fixture's board by a bundle; no client rule. */
let boardRestricted: any;
/** A client read rule without any ticket rules. */
let clientRestricted: any;
let outsideBoard: { boardId: string; statusId: string };

type Party = { clientId: string; contactId: string; locationId: string; profileId: string };
let A: Party;
/** In the same tenant, outside the restricted user's bundle. */
let B: Party;
/** Inside the bundle. */
let C: Party;

const tenant = () => fixture.tenantId;
const table = (name: string) => tenantDb(db, tenant()).table(name);
const ticketRow = (ticketId: string) => table('tickets').where({ ticket_id: ticketId }).first();
const auditRows = (ticketId: string) => table('ticket_audit_logs').where({ ticket_id: ticketId }).orderBy('occurred_at');

async function principal(userId: string): Promise<any> {
  return table('users').where({ user_id: userId }).first();
}

async function insertParty(label: string, clientId: string, contactId: string): Promise<Party> {
  const [locationId, profileId] = [randomUUID(), randomUUID()];
  await table('client_locations').insert({ tenant: tenant(), location_id: locationId, client_id: clientId,
    location_name: `${label} office`, address_line1: '1 Test Street', city: 'Testville', country_code: 'US', country_name: 'United States' });
  await table('client_billing_profiles').insert({ tenant: tenant(), billing_profile_id: profileId, client_id: clientId,
    name: `${label} profile`, is_default: true });
  return { clientId, contactId, locationId, profileId };
}

async function insertOtherClient(label: string): Promise<Party> {
  const [clientId, contactId] = [randomUUID(), randomUUID()];
  const client = await table('clients').where({ client_id: fixture.clientId }).first();
  await table('clients').insert({ ...client, client_id: clientId, client_name: `Destination ${label} ${clientId.slice(0, 8)}` });
  const contact = await table('contacts').where({ contact_name_id: fixture.contactId }).first();
  await table('contacts').insert({ ...contact, contact_name_id: contactId, client_id: clientId,
    full_name: `${label} contact`, email: `destination-${contactId.slice(0, 8)}@example.com` });
  return insertParty(label, clientId, contactId);
}

async function insertTicketWriter(): Promise<any> {
  const [roleId, userId] = [randomUUID(), randomUUID()];
  await table('roles').insert({ tenant: tenant(), role_id: roleId, role_name: `Destination writer ${roleId.slice(0, 8)}`, msp: true, client: false });
  for (const action of ['read', 'update', 'create']) {
    const permission = await table('permissions').where({ resource: 'ticket', action, msp: true }).first();
    await table('role_permissions').insert({ tenant: tenant(), role_id: roleId, permission_id: permission.permission_id });
  }
  await table('users').insert({ tenant: tenant(), user_id: userId, username: `dest-${userId.slice(0, 8)}`, first_name: 'Restricted',
    last_name: 'Writer', hashed_password: 'not-used', user_type: 'internal', email: `dest-${userId.slice(0, 8)}@example.com` });
  await table('user_roles').insert({ tenant: tenant(), user_id: userId, role_id: roleId });
  return principal(userId);
}

async function restrict(user: any, rules: Array<{ resourceType: string; action: string; templateKey: string; config: object }>) {
  const { bundleId, revisionId } = await createAuthorizationBundle(db, { tenant: tenant(), name: `Destination ${randomUUID()}`,
    actorUserId: mspUser.user_id });
  for (const rule of rules) {
    await upsertBundleRule(db, { tenant: tenant(), bundleId, revisionId, ...rule, actorUserId: mspUser.user_id } as any);
  }
  await publishBundleRevision(db as any, { tenant: tenant(), bundleId, revisionId, actorUserId: mspUser.user_id });
  await createBundleAssignment(db, { tenant: tenant(), bundleId, targetType: 'user', targetId: user.user_id, actorUserId: mspUser.user_id });
}

/** A ticket of client A with A's contact, location and billing profile. */
const ticketOfA = (overrides: Record<string, unknown> = {}) =>
  insertTicket(db, fixture, { location_id: A.locationId, billing_profile_id: A.profileId, ...overrides });

async function insertGroup(party: Party, name: string): Promise<{ id: string; name: string }> {
  const [id, unique] = [randomUUID(), `${name} ${randomUUID().slice(0, 8)}`];
  await table('client_portal_visibility_groups').insert({ tenant: tenant(), group_id: id, client_id: party.clientId,
    name: unique, limits_portal_visibility: false });
  return { id, name: unique };
}

async function linkAsset(ticketId: string, clientId: string, ownership: 'client' | 'msp') {
  const assetId = randomUUID();
  const now = new Date().toISOString();
  await insertTestAssets(db, [{ tenant: tenant(), asset_id: assetId, asset_type: 'workstation', client_id: clientId,
    asset_tag: `DST-${assetId.slice(0, 8)}`, name: 'Destination PC', status: 'active', ownership, created_at: now, updated_at: now }]);
  await table('asset_associations').insert({ tenant: tenant(), asset_id: assetId, entity_id: ticketId, entity_type: 'ticket',
    relationship_type: 'affected', created_by: mspUser.user_id });
  return assetId;
}

type Outcome = { ok: boolean; message: string; status?: number };
type Writer = (user: any, ticketId: string, patch: Record<string, unknown>) => Promise<Outcome>;

async function run(user: any, request: () => Promise<any>): Promise<Outcome> {
  session.user = user;
  try {
    const result = await request();
    return result === 'success' ? { ok: true, message: '' } : { ok: false, message: JSON.stringify(result) };
  } catch (error: any) {
    return { ok: false, status: error?.statusCode, message: `${error?.message} ${JSON.stringify(error?.details ?? '')}` };
  } finally {
    session.user = null;
  }
}

const writers: Record<string, Writer> = {
  updateTicketWithCache: (user, ticketId, patch) => run(user, () => updateTicketWithCache(ticketId, patch as any)),
  updateTicket: (user, ticketId, patch) => run(user, () => updateTicket(ticketId, patch as any)),
  'TicketService.update': (user, ticketId, patch) => run(user, async () => {
    await new TicketService().update(ticketId, patch as any, { tenant: tenant(), userId: user.user_id, user } as any);
    return 'success';
  }),
};

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName: 'ticket_destination_authz_test' });
  dbRef.knex = db;
  const admin = await tenantDb(db, '__test_discovery__')
    .unscoped('users as u', 'test discovery of the seeded MSP administrator for ticket destination authorization')
    .join('user_roles as ur', function () { this.on('ur.tenant', 'u.tenant').andOn('ur.user_id', 'u.user_id'); })
    .join('roles as r', function () { this.on('r.tenant', 'ur.tenant').andOn('r.role_id', 'ur.role_id'); })
    .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
    .select('u.tenant', 'u.user_id')
    .first();
  dbRef.tenant = admin.tenant;
  fixture = await createCloseRulesFixture(db, admin.tenant, admin.user_id);
  mspUser = await principal(admin.user_id);

  A = await insertParty('A', fixture.clientId, fixture.contactId);
  B = await insertOtherClient('B');
  C = await insertOtherClient('C');

  outsideBoard = { boardId: randomUUID(), statusId: randomUUID() };
  await table('boards').insert({ tenant: tenant(), board_id: outsideBoard.boardId, board_name: `Outside ${outsideBoard.boardId.slice(0, 8)}`,
    is_default: false, is_inactive: false, display_order: 999 });
  await table('statuses').insert({ tenant: tenant(), status_id: outsideBoard.statusId, board_id: outsideBoard.boardId, name: 'Open',
    status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: mspUser.user_id });

  restricted = await insertTicketWriter();
  await restrict(restricted, [['client', 'read'], ['ticket', 'read'], ['ticket', 'update']].map(([resourceType, action]) => ({
    resourceType, action, templateKey: 'selected_clients', config: { selectedClientIds: [A.clientId, C.clientId] },
  })));
  boardRestricted = await insertTicketWriter();
  await restrict(boardRestricted, ['read', 'update'].map((action) => ({
    resourceType: 'ticket', action, templateKey: 'selected_boards', config: { selectedBoardIds: [fixture.boardId] },
  })));
  clientRestricted = await insertTicketWriter();
  await restrict(clientRestricted, [{
    resourceType: 'client', action: 'read', templateKey: 'selected_clients',
    config: { selectedClientIds: [A.clientId] },
  }]);
}, HOOK_TIMEOUT);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

describe.each(Object.entries(writers))('ticket destination authorization through %s', (via, write) => {
  async function expectRefused(user: any, ticketId: string, patch: Record<string, unknown>, message: RegExp, status: number) {
    const before = { ticket: await ticketRow(ticketId), audit: await auditRows(ticketId) };
    events.published.length = 0;
    const outcome = await write(user, ticketId, patch);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(false);
    expect(outcome.message).toMatch(message);
    if (via === 'TicketService.update') expect(outcome.status).toBe(status);
    expect(await ticketRow(ticketId)).toEqual(before.ticket);
    expect(await auditRows(ticketId)).toEqual(before.audit);
    expect(events.published).toEqual([]);
    return outcome;
  }

  async function expectSaved(user: any, ticketId: string, patch: Record<string, unknown>) {
    const outcome = await write(user, ticketId, patch);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
  }

  it('REGRESSION: refuses a restricted user moving a ticket to a client outside their bundle', async () => {
    const ticketId = await ticketOfA();
    const outcome = await expectRefused(restricted, ticketId, { client_id: B.clientId }, /Permission denied/, 403);
    expect(outcome.message).not.toContain(B.clientId);
  }, HOOK_TIMEOUT);

  it('saves nothing else from a refused move', async () => {
    const ticketId = await ticketOfA();
    await expectRefused(restricted, ticketId, { client_id: B.clientId, title: 'Moved away' }, /Permission denied/, 403);
  }, HOOK_TIMEOUT);

  it('refuses a consistent destination that is out of scope', async () => {
    const ticketId = await ticketOfA();
    await expectRefused(restricted, ticketId, { client_id: B.clientId, contact_name_id: B.contactId }, /Permission denied/, 403);
  }, HOOK_TIMEOUT);

  it('refuses the out-of-scope move before saying anything about linked assets', async () => {
    const ticketId = await ticketOfA();
    await linkAsset(ticketId, A.clientId, 'client');
    const outcome = await expectRefused(restricted, ticketId, { client_id: B.clientId }, /Permission denied/, 403);
    expect(outcome.message).not.toMatch(/asset/i);
  }, HOOK_TIMEOUT);

  it.each([
    ['contact_name_id', () => B.contactId, /Invalid contact/],
    ['location_id', () => B.locationId, /Invalid location/],
    ['billing_profile_id', () => B.profileId, /Invalid billing profile/],
  ] as const)('refuses another client\'s %s with the client unchanged', async (field, value, message) => {
    const ticketId = await ticketOfA();
    for (const user of [restricted, mspUser]) {
      await expectRefused(user, ticketId, { [field]: value() }, message, 400);
    }
  }, HOOK_TIMEOUT);

  it('refuses a client change while a client-owned asset of the old client is linked', async () => {
    const ticketId = await ticketOfA();
    await linkAsset(ticketId, A.clientId, 'client');
    await expectRefused(mspUser, ticketId, { client_id: B.clientId }, /Invalid asset: 1 linked asset belongs to another client/, 400);
  }, HOOK_TIMEOUT);

  it('lets the restricted user move a ticket to a client in their bundle', async () => {
    const ticketId = await ticketOfA();
    await expectSaved(restricted, ticketId, { client_id: C.clientId });
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: C.clientId, contact_name_id: null, location_id: null, billing_profile_id: null });
  }, HOOK_TIMEOUT);

  it('lets the restricted user edit the title and re-send the unchanged client', async () => {
    const ticketId = await ticketOfA();
    await expectSaved(restricted, ticketId, { title: 'Renamed', client_id: A.clientId });
    expect(await ticketRow(ticketId)).toMatchObject({ title: 'Renamed', client_id: A.clientId, contact_name_id: A.contactId,
      location_id: A.locationId, billing_profile_id: A.profileId });
  }, HOOK_TIMEOUT);

  it('clears the old contact, location and billing profile on a move, and audits each', async () => {
    const ticketId = await ticketOfA();
    events.published.length = 0;
    await expectSaved(mspUser, ticketId, { client_id: B.clientId });
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: B.clientId, contact_name_id: null, location_id: null, billing_profile_id: null });
    const [activity] = (await auditRows(ticketId)).filter((row: any) => row.changes?.client_id);
    expect(activity.changes).toMatchObject({
      client_id: { old: A.clientId, new: B.clientId },
      contact_name_id: { old: A.contactId, new: null },
      location_id: { old: A.locationId, new: null, oldLabel: 'A office' },
      billing_profile_id: { old: A.profileId, new: null, oldLabel: 'A profile' },
    });
    expect(events.published.length).toBeGreaterThan(0);
  }, HOOK_TIMEOUT);

  it('keeps billing profile out of the timeline on an edit that keeps the client; location is a curated field itself', async () => {
    const ticketId = await ticketOfA();
    await expectSaved(mspUser, ticketId, { location_id: null, title: 'Location dropped' });
    // The placement a client MOVE clears is recorded by that move only. A location edit on its own is a curated field
    // (ticket timeline Last Updated coverage), so it may appear; the billing profile never does without a client change.
    for (const row of await auditRows(ticketId)) expect(row.changes).not.toHaveProperty('billing_profile_id');
  }, HOOK_TIMEOUT);

  it('keeps a supplied contact and location that belong to the destination', async () => {
    const ticketId = await ticketOfA();
    await expectSaved(mspUser, ticketId, { client_id: B.clientId, contact_name_id: B.contactId, location_id: B.locationId });
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: B.clientId, contact_name_id: B.contactId, location_id: B.locationId,
      billing_profile_id: null });
  }, HOOK_TIMEOUT);

  it('allows a move when the only linked asset is MSP-owned', async () => {
    const ticketId = await ticketOfA();
    await linkAsset(ticketId, A.clientId, 'msp');
    await expectSaved(mspUser, ticketId, { client_id: B.clientId });
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: B.clientId });
  }, HOOK_TIMEOUT);

  it('accepts a title edit on a ticket that already has a mismatched contact', async () => {
    const ticketId = await ticketOfA({ contact_name_id: B.contactId });
    await expectSaved(restricted, ticketId, { title: 'Still editable' });
    expect(await ticketRow(ticketId)).toMatchObject({ title: 'Still editable', contact_name_id: B.contactId });
  }, HOOK_TIMEOUT);

  it('refuses a board move outside the actor’s scope', async () => {
    const ticketId = await ticketOfA();
    await expectRefused(boardRestricted, ticketId,
      { board_id: outsideBoard.boardId, status_id: outsideBoard.statusId }, /Permission denied/, 403);
  }, HOOK_TIMEOUT);

  it('updates a contact group in the current client', async () => {
    const group = await insertGroup(A, 'A approvers');
    const ticketId = await ticketOfA();
    await expectSaved(restricted, ticketId, { contact_group_id: group.id });
    expect(await ticketRow(ticketId)).toMatchObject({ contact_group_id: group.id });
  }, HOOK_TIMEOUT);

  it('enforces independent client read scope on a group-only update', async () => {
    const [before, after] = [await insertGroup(B, 'B current'), await insertGroup(B, 'B replacement')];
    const ticketId = await ticketOfA({ client_id: B.clientId, contact_name_id: B.contactId,
      location_id: B.locationId, billing_profile_id: B.profileId, contact_group_id: before.id });
    await expectSaved(clientRestricted, ticketId, { title: 'Ticket remains editable' });
    await expectRefused(clientRestricted, ticketId, { contact_group_id: after.id }, /Permission denied/, 403);
    expect(await ticketRow(ticketId)).toMatchObject({ contact_group_id: before.id });
    const visibleGroup = await insertGroup(A, 'Visible group');
    const visibleTicket = await ticketOfA();
    for (const groupId of [after.id, randomUUID()]) {
      await expectRefused(clientRestricted, visibleTicket, { contact_group_id: groupId }, /Permission denied/, 403);
    }
    await expectSaved(clientRestricted, visibleTicket, { contact_group_id: visibleGroup.id });
    expect(await ticketRow(visibleTicket)).toMatchObject({ contact_group_id: visibleGroup.id });
  }, HOOK_TIMEOUT);

  it('reports the contact_group_id field for a group owned by another client', async () => {
    const group = await insertGroup(B, 'B approvers');
    const ticketId = await ticketOfA();
    const outcome = await expectRefused(mspUser, ticketId, { contact_group_id: group.id }, /contact group/i, 400);
    if (via === 'TicketService.update') expect(outcome.message).toContain('contact_group_id');
  }, HOOK_TIMEOUT);

  /** The audit rows that mention the contact group: a change must be recorded once, on one row. */
  const groupEntries = async (ticketId: string) =>
    (await auditRows(ticketId)).filter((row: any) => row.changes?.contact_group_id);

  it('drops the old client\'s contact group on a move, and records it once with its label', async () => {
    const group = await insertGroup(A, 'A approvers');
    const ticketId = await ticketOfA({ contact_group_id: group.id });
    await expectSaved(mspUser, ticketId, { client_id: B.clientId });
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: B.clientId, contact_group_id: null });
    const entries = await groupEntries(ticketId);
    expect(entries).toHaveLength(1);
    expect(entries[0].changes.contact_group_id).toMatchObject({ old: group.id, new: null, oldLabel: group.name });
    expect(entries[0].changes).toHaveProperty('client_id');
  }, HOOK_TIMEOUT);

  it('writes a supplied contact group of the destination, recorded once with both labels', async () => {
    const [before, after] = [await insertGroup(A, 'A approvers'), await insertGroup(C, 'C approvers')];
    const ticketId = await ticketOfA({ contact_group_id: before.id });
    await expectSaved(restricted, ticketId, { client_id: C.clientId, contact_group_id: after.id });
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: C.clientId, contact_group_id: after.id });
    const entries = await groupEntries(ticketId);
    expect(entries).toHaveLength(1);
    expect(entries[0].changes.contact_group_id).toMatchObject({ old: before.id, new: after.id, oldLabel: before.name, newLabel: after.name });
  }, HOOK_TIMEOUT);

  it('refuses an out-of-scope move of a ticket with a contact group before saying anything about the group', async () => {
    const group = await insertGroup(A, 'A approvers');
    const ticketId = await ticketOfA({ contact_group_id: group.id });
    const other = await insertGroup(A, 'A others');
    // The second patch also names a group that is not the destination's.
    for (const patch of [{ client_id: B.clientId }, { client_id: B.clientId, contact_group_id: other.id }]) {
      const outcome = await expectRefused(restricted, ticketId, patch, /Permission denied/, 403);
      expect(outcome.message).not.toMatch(/contact group/i);
    }
  }, HOOK_TIMEOUT);

  it('judges the row it will write when the ticket moves out of scope while it waits for the lock', async () => {
    const ticketId = await ticketOfA({ contact_name_id: null });
    const mover = await db.transaction();
    let pending: Promise<Outcome>;
    try {
      await mover('tickets').where({ tenant: tenant(), ticket_id: ticketId }).forUpdate().first();
      events.published.length = 0;
      pending = write(restricted, ticketId, { contact_name_id: A.contactId });
      await vi.waitFor(async () => {
        const { rows } = await db.raw(
          "select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        );
        expect(rows[0].waiting).toBeGreaterThan(0);
      }, { timeout: 30_000, interval: 50 });
      await mover('tickets').where({ tenant: tenant(), ticket_id: ticketId })
        .update({ client_id: B.clientId, location_id: null, billing_profile_id: null });
      await mover.commit();
    } finally {
      if (!mover.isCompleted()) await mover.rollback();
    }
    const outcome = await pending;
    expect(outcome.ok, JSON.stringify(outcome)).toBe(false);
    if (via === 'TicketService.update') expect(outcome.status).toBe(404);
    else expect(outcome.message).toMatch(/Permission denied/);
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: B.clientId, contact_name_id: null });
    expect(await auditRows(ticketId)).toEqual([]);
    expect(events.published).toEqual([]);
  }, HOOK_TIMEOUT);
});

describe('contact groups on creation with independent client scope', () => {
  let defaultOfA: string;
  let defaultOfB: string;
  let apiKey: string;
  const base = (party: Party, title: string) => ({
    title, client_id: party.clientId, board_id: fixture.boardId,
    status_id: fixture.openStatusId, priority_id: fixture.priorityId,
  });

  beforeAll(async () => {
    defaultOfA = (await insertGroup(A, 'Default for A')).id;
    defaultOfB = (await insertGroup(B, 'Default for B')).id;
    await table('client_portal_visibility_groups').whereIn('group_id', [defaultOfA, defaultOfB])
      .update({ is_client_default: true });
    apiKey = (await createTestApiKey(db, clientRestricted.user_id, tenant())).api_key;
  });

  async function restCreate(data: Record<string, unknown>, fromAsset = false): Promise<Outcome> {
    const route = fromAsset ? '/from-asset' : '';
    const response = await (fromAsset ? postTicketFromAsset : postTicket)(
      new NextRequest(`http://example.test/api/v1/tickets${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-tenant-id': tenant() },
        body: JSON.stringify(data),
      }),
    );
    return { ok: response.status === 201, status: response.status, message: await response.text() };
  }

  describe.each(['native', 'REST'] as const)('%s create', surface => {
    function create(party: Party, title: string, groupId?: string | null) {
      const data = { ...base(party, title), ...(groupId === undefined ? {} : { contact_group_id: groupId }) };
      if (surface === 'REST') return restCreate(data);
      return run(clientRestricted, async () => {
        const form = new FormData();
        for (const [key, value] of Object.entries(data)) form.set(key, value ?? 'none');
        const result = await addTicket(form);
        return result && 'ticket_id' in result ? 'success' : result;
      });
    }

    it.each(['omitted', 'explicit null'] as const)('%s group follows the requested default behavior', async selection => {
      const title = `Default create ${randomUUID()}`;
      const omitted = selection === 'omitted';
      const outcome = await create(B, title, omitted ? undefined : null);
      expect(outcome.ok, outcome.message).toBe(true);
      expect(await table('tickets').where({ title }).first()).toMatchObject({
        client_id: B.clientId,
        contact_group_id: omitted ? defaultOfB : null,
      });
    });

    it('rejects explicit selection of the default outside client scope and an unknown group', async () => {
      const title = `Scoped create ${randomUUID()}`;
      for (const groupId of [defaultOfB, randomUUID()]) {
        const denied = await create(B, title, groupId);
        expect(denied).toMatchObject({ ok: false, message: expect.stringMatching(/Permission denied/) });
        if (surface === 'REST') expect(denied.status).toBe(403);
      }
      expect(await table('tickets').where({ title }).first()).toBeUndefined();
    });

    it('uses the explicitly selected in-scope group instead of the default', async () => {
      const group = await insertGroup(A, 'Visible group');
      const title = `Selected group ${randomUUID()}`;
      const outcome = await create(A, title, group.id);
      expect(outcome.ok, outcome.message).toBe(true);
      expect(await table('tickets').where({ title }).first()).toMatchObject({ contact_group_id: group.id });
    });

    it('reports an ownership mismatch when the selected group is in scope', async () => {
      const title = `Wrong ownership ${randomUUID()}`;
      const denied = await create(B, title, defaultOfA);
      expect(denied).toMatchObject({ ok: false, message: expect.stringMatching(/contact group/i) });
      if (surface === 'REST') {
        expect(denied.status).toBe(400);
        expect(denied.message).toContain('contact_group_id');
      }
      expect(await table('tickets').where({ title }).first()).toBeUndefined();
    });

    it('inherits the default and links the asset when creating from an asset', async () => {
      const [asset] = await insertTestAssets(db, {
        tenant: tenant(), asset_tag: randomUUID(), asset_type: 'workstation', client_id: B.clientId,
        name: 'Contact group default device', status: 'active',
      });
      const title = `Asset group default ${randomUUID()}`;
      const data = { ...base(B, title), description: '', asset_id: asset.asset_id };
      const outcome = surface === 'REST' ? await restCreate(data, true) : await run(clientRestricted, async () => {
        const result = await createTicketFromAsset(data);
        return 'ticket_id' in result ? 'success' : result;
      });
      expect(outcome.ok, outcome.message).toBe(true);
      const ticket = await table('tickets').where({ title }).first();
      expect(ticket).toMatchObject({ contact_group_id: defaultOfB });
      expect(await table('asset_associations').where({ asset_id: asset.asset_id }).first())
        .toMatchObject({ entity_id: ticket.ticket_id, entity_type: 'ticket' });
    });
  });
});

/** Who may clear the linked-asset refusal: `removeAssetAssociation` for ticket staff without `asset:delete`. */
describe('unlinking a ticket\'s asset', () => {
  /** An internal user holding exactly these permissions. */
  async function insertUser(permissions: string[], userType: 'internal' | 'client' = 'internal'): Promise<any> {
    const [roleId, userId] = [randomUUID(), randomUUID()];
    const side = userType === 'client' ? 'client' : 'msp';
    await table('roles').insert({ tenant: tenant(), role_id: roleId, role_name: `Unlink ${roleId.slice(0, 8)}`,
      msp: side === 'msp', client: side === 'client' });
    for (const key of permissions) {
      const [resource, action] = key.split(':');
      let permission = await table('permissions').where({ resource, action, [side]: true }).first();
      if (!permission) {
        [permission] = await table('permissions').insert({ tenant: tenant(), permission_id: randomUUID(), resource, action,
          msp: false, client: true }).returning('*');
      }
      await table('role_permissions').insert({ tenant: tenant(), role_id: roleId, permission_id: permission.permission_id });
    }
    await table('users').insert({ tenant: tenant(), user_id: userId, username: `unlink-${userId.slice(0, 8)}`, first_name: 'Unlink',
      last_name: 'User', hashed_password: 'not-used', user_type: userType, email: `unlink-${userId.slice(0, 8)}@example.com`,
      ...(userType === 'client' ? { contact_id: A.contactId } : {}) });
    await table('user_roles').insert({ tenant: tenant(), user_id: userId, role_id: roleId });
    return principal(userId);
  }

  /** A user in one of the seeded MSP roles. */
  async function insertSeededRoleUser(roleName: string): Promise<any> {
    const user = await insertUser([]);
    const role = await table('roles').where({ role_name: roleName, msp: true }).first();
    await table('user_roles').where({ user_id: user.user_id }).update({ role_id: role.role_id });
    return user;
  }

  const links = async (assetId: string, entityId: string) =>
    (await table('asset_associations').where({ asset_id: assetId, entity_id: entityId })).length;
  const unlink = (user: any, assetId: string, entityId: string, entityType: 'ticket' | 'project' = 'ticket') =>
    run(user, async () => (await removeAssetAssociation(assetId, entityId, entityType)) ?? 'success');

  async function expectUnlinkRefused(user: any, message: RegExp) {
    const ticketId = await ticketOfA();
    const assetId = await linkAsset(ticketId, A.clientId, 'client');
    events.published.length = 0;
    const outcome = await unlink(user, assetId, ticketId);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(false);
    expect(outcome.message).toMatch(message);
    expect(await links(assetId, ticketId)).toBe(1);
    expect(events.published).toEqual([]);
  }

  it.each(['Technician', 'Dispatcher'])('lets a %s without asset:delete unlink the asset and then move the ticket', async (roleName) => {
    const user = await insertSeededRoleUser(roleName);
    expect(await hasPermission({ ...user, tenant: tenant() }, 'asset', 'delete', db)).toBe(false);
    const ticketId = await ticketOfA();
    const assetId = await linkAsset(ticketId, A.clientId, 'client');

    const refused = await writers.updateTicket(user, ticketId, { client_id: B.clientId });
    expect(refused.message).toMatch(/Invalid asset: 1 linked asset/);
    events.published.length = 0;
    const unlinked = await unlink(user, assetId, ticketId);
    expect(unlinked.ok, JSON.stringify(unlinked)).toBe(true);
    expect(await links(assetId, ticketId)).toBe(0);
    expect(events.published).toHaveLength(1);
    const moved = await writers.updateTicket(user, ticketId, { client_id: B.clientId });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    expect(await ticketRow(ticketId)).toMatchObject({ client_id: B.clientId });
  }, HOOK_TIMEOUT);

  it('announces nothing when there was no link to remove', async () => {
    const user = await insertUser(['ticket:read', 'ticket:update', 'asset:read']);
    const ticketId = await ticketOfA();
    const assetId = await linkAsset(await ticketOfA(), A.clientId, 'client');
    events.published.length = 0;
    expect((await unlink(user, assetId, ticketId)).ok).toBe(true);
    expect(events.published).toEqual([]);
  }, HOOK_TIMEOUT);

  it('refuses a user without ticket:update', async () => {
    await expectUnlinkRefused(await insertUser(['ticket:read', 'asset:read']), /Cannot remove asset associations/);
  }, HOOK_TIMEOUT);

  it('refuses a user whose access rules do not let them update the ticket, without confirming it exists', async () => {
    const user = await insertUser(['ticket:read', 'ticket:update', 'asset:read']);
    await restrict(user, ['read', 'update'].map((action) => ({
      resourceType: 'ticket', action, templateKey: 'selected_clients', config: { selectedClientIds: [C.clientId] },
    })));
    await expectUnlinkRefused(user, /Ticket not found/);
  }, HOOK_TIMEOUT);

  it('refuses a user without asset:read', async () => {
    await expectUnlinkRefused(await insertUser(['ticket:read', 'ticket:update']), /Cannot remove asset associations/);
  }, HOOK_TIMEOUT);

  it('refuses a user whose access rules do not let them read the asset', async () => {
    const user = await insertUser(['ticket:read', 'ticket:update', 'asset:read']);
    await restrict(user, [{ resourceType: 'asset', action: 'read', templateKey: 'selected_clients',
      config: { selectedClientIds: [C.clientId] } }]);
    await expectUnlinkRefused(user, /Asset not found|Cannot read assets/);
  }, HOOK_TIMEOUT);

  it('refuses a client portal user, even one holding the permissions', async () => {
    // No seeded client permission grants `asset:read`; the test adds one so that only the user type refuses.
    const user = await insertUser(['ticket:read', 'ticket:update', 'asset:read'], 'client');
    for (const [resource, action] of [['ticket', 'update'], ['asset', 'read']]) {
      expect(await hasPermission({ ...user, tenant: tenant() }, resource, action, db)).toBe(true);
    }
    await expectUnlinkRefused(user, /Cannot remove asset associations/);
  }, HOOK_TIMEOUT);

  it('leaves the asset:delete path and project associations as they were', async () => {
    const ticketId = await ticketOfA();
    const assetId = await linkAsset(ticketId, A.clientId, 'client');
    const projectId = randomUUID();
    // The project side is authorized too, so the link has to point at a real project.
    const status = await table('statuses').where({ board_id: outsideBoard.boardId }).first('status_id');
    await table('projects').insert({ tenant: tenant(), project_id: projectId, client_id: A.clientId, status: status.status_id,
      project_name: 'Unlink project', wbs_code: projectId.slice(0, 8), project_number: projectId.slice(0, 8) });
    await table('asset_associations').insert({ tenant: tenant(), asset_id: assetId, entity_id: projectId, entity_type: 'project',
      relationship_type: 'affected', created_by: mspUser.user_id });

    const staff = await insertUser(['ticket:read', 'ticket:update', 'asset:read']);
    const refused = await unlink(staff, assetId, projectId, 'project');
    expect(refused.message).toMatch(/Cannot remove asset associations/);
    expect(await links(assetId, projectId)).toBe(1);

    for (const [entityId, entityType] of [[ticketId, 'ticket'], [projectId, 'project']] as const) {
      const removed = await unlink(mspUser, assetId, entityId, entityType);
      expect(removed.ok, JSON.stringify(removed)).toBe(true);
      expect(await links(assetId, entityId)).toBe(0);
    }
  }, HOOK_TIMEOUT);
});
