/**
 * Every way of attaching an asset to a ticket applies one rule, on real Postgres: the caller is an internal user, may
 * read the asset at record level (an unreadable asset answers as not found) and the asset's client equals the
 * ticket's client. Covers the REST TicketService (create, createFromAsset, linkAsset), the workflow action
 * `tickets.link_entities` and the MSP action `createAssetAssociation`. Only the session is injected.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const dbRef = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
/** The signed-in principal of the request being made. */
const session = vi.hoisted(() => ({ user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
  getConnection: vi.fn(async () => dbRef.knex),
}));

vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));

// The session only. `hasPermission` stays the real one and reads the principal's role rows.
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: vi.fn(() => ({ publish: vi.fn() })),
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
  publishTicketUpdate: vi.fn(),
}));


const wf = vi.hoisted(() => ({ actions: [] as any[], actorUserId: '' }));
vi.mock('../../../../shared/workflow/runtime/registries/actionRegistry', () => ({
  getActionRegistryV2: () => ({ register: (action: any) => wf.actions.push(action) }),
}));
vi.mock('../../../../shared/workflow/runtime/actions/businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    withTenantTransaction: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      dbRef.knex!.transaction((trx) => fn({ tenantId: dbRef.tenant, actorUserId: wf.actorUserId, workflowId: 'wf', lineage: [], trx })),
    requirePermission: async () => undefined,
    authorizeWorkflowTicket: async () => ({ redactedFields: [] }),
    writeRunAudit: async () => undefined,
  };
});

import '@alga-psa/co-managed/capability';
import { registerCapabilityParticipation } from '@alga-psa/core/capability';
import { coManagedSeatParticipants } from '@alga-psa/co-managed/seatCapability';
import { createCoManagedSeatArrangement, setCoManagedSeatBoardScope } from '@alga-psa/co-managed';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { tenantDb } from '@alga-psa/db';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { TicketService } from '../../lib/api/services/TicketService';
import { createAssetAssociation } from '../../../../packages/assets/src/actions/assetActions';
import { registerTicketActions } from '../../../../shared/workflow/runtime/actions/businessOperations/tickets';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { createCloseRulesFixture, type CloseRulesFixture } from './helpers/closeRulesFixture';

const HOOK_TIMEOUT = 240_000;
const DAY = 86_400_000;

let db: Knex;
let fixture: CloseRulesFixture;
let mspUser: any;
let technician: any;
let linker: any;
let noAssetUser: any;
let narrowedUser: any;
let otherClientId: string;
let ownAsset: string;
let ticketOwn: string;
let ticketOther: string;
let otherAsset: string;

const tenant = () => fixture.tenantId;

async function principal(userId: string): Promise<any> {
  const user = await db('users').where({ tenant: dbRef.tenant, user_id: userId }).first();
  const roles = await db('user_roles as ur').join('roles as r', function () {
    this.on('r.tenant', 'ur.tenant').andOn('r.role_id', 'ur.role_id');
  }).where({ 'ur.tenant': dbRef.tenant, 'ur.user_id': userId }).select('r.*');
  return { ...user, roles };
}

async function createUser(label: string, grants: Array<[string, string]>): Promise<string> {
  const roleId = randomUUID();
  await db('roles').insert({ tenant: tenant(), role_id: roleId, role_name: `AL ${label} ${roleId.slice(0, 8)}`, msp: true, client: false });
  for (const [resource, action] of grants) {
    const permission = await db('permissions').where({ tenant: tenant(), resource, action, msp: true }).first();
    expect(permission, `${resource}:${action}`).toBeTruthy();
    await db('role_permissions').insert({ tenant: tenant(), role_id: roleId, permission_id: permission.permission_id });
  }
  const userId = randomUUID();
  await db('users').insert({ tenant: tenant(), user_id: userId, username: `al-${userId.slice(0, 8)}`, first_name: label, last_name: 'User',
    hashed_password: 'not-used', user_type: 'internal', email: `al-${userId.slice(0, 8)}@example.com` });
  await db('user_roles').insert({ tenant: tenant(), user_id: userId, role_id: roleId });
  return userId;
}

async function as<T>(user: any, request: () => Promise<T>): Promise<T> {
  session.user = user;
  try {
    return await request();
  } finally {
    session.user = null;
  }
}

type Outcome = { ok: true; ticketId: string } | { ok: false; message: string };
const settle = async (run: () => Promise<any>): Promise<Outcome> => {
  try {
    const result = await run();
    if (result?.ticket_id) return { ok: true, ticketId: result.ticket_id };
    return { ok: false, message: JSON.stringify(result) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
};
const restContext = (user: any) => ({ tenant: tenant(), userId: user.user_id, user }) as any;
const ticketCount = async () => Number((await db('tickets').where({ tenant: tenant() }).count('* as n').first())!.n);
const linkCount = async () => Number((await db('asset_associations').where({ tenant: tenant(), entity_type: 'ticket' }).count('* as n').first())!.n);

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName: 'asset_link_paths_test' });
  registerCapabilityParticipation('co-managed-seat', ({ tenantIds }) => coManagedSeatParticipants(tenantIds, db));
  process.env.CAPABILITY_CACHE_TTL_MS = '0';
  dbRef.knex = db;

  const admin = await tenantDb(db, '__test_discovery__')
    .unscoped('users as u', 'test discovery of the seeded MSP administrator for asset link on ticket create integration')
    .join('user_roles as ur', function () { this.on('ur.tenant', 'u.tenant').andOn('ur.user_id', 'u.user_id'); })
    .join('roles as r', function () { this.on('r.tenant', 'ur.tenant').andOn('r.role_id', 'ur.role_id'); })
    .where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
    .select('u.tenant', 'u.user_id')
    .first();
  expect(admin).toBeTruthy();
  dbRef.tenant = admin.tenant;
  mspUser = await principal(admin.user_id);
  fixture = await createCloseRulesFixture(db, admin.tenant, admin.user_id);

  otherClientId = randomUUID();
  const ownClient = await db('clients').where({ tenant: tenant(), client_id: fixture.clientId }).first();
  await db('clients').insert({ ...ownClient, client_id: otherClientId, client_name: `AL other client ${otherClientId.slice(0, 8)}` });

  const now = new Date().toISOString();
  [ownAsset, otherAsset] = [randomUUID(), randomUUID()];
  const asset = (id: string, clientId: string | null, name: string) => ({
    tenant: tenant(), asset_id: id, asset_type: 'workstation', client_id: clientId, asset_tag: `AL-${id.slice(0, 8)}`,
    name, status: 'active', created_at: now, updated_at: now,
  });
  await insertTestAssets(db, [asset(ownAsset, fixture.clientId, 'Own PC'), asset(otherAsset, otherClientId, 'Other PC')]);

  // A seat technician: coarse ticket create and asset update; the seat baseline lets them read their own client's assets only.
  await db('co_managed_entitlements').insert({ tenant: tenant(), source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 20,
    verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY) });
  const arrangement = await createCoManagedSeatArrangement(db, { sponsorTenant: tenant(), clientId: fixture.clientId,
    operationId: randomUUID(), seats: 2 });
  await setCoManagedSeatBoardScope(db, { sponsorTenant: tenant(), arrangementId: arrangement.arrangement_id,
    boards: [{ boardId: fixture.boardId, canCreate: true }] });
  const seatUserId = await createUser('Seat', [['ticket', 'create'], ['ticket', 'read'], ['ticket', 'update'], ['asset', 'read'], ['asset', 'update']]);
  await db.transaction(async (trx) => {
    await retainBuiltinResolverSubject(trx, { tenant: tenant(), userId: seatUserId }, CO_MANAGED_SEAT_RESOLVER_ID);
    await trx('co_managed_seat_assignments').insert({ tenant: tenant(), assignment_id: randomUUID(), arrangement_id: arrangement.arrangement_id,
      user_id: seatUserId, state: 'active' });
  });
  technician = await principal(seatUserId);

  // Plain internal users: one may link assets, one holds no asset:update.
  linker = await principal(await createUser('Linker', [['ticket', 'create'], ['ticket', 'read'], ['ticket', 'update'], ['asset', 'read'], ['asset', 'update']]));
  noAssetUser = await principal(await createUser('NoAsset', [['ticket', 'create'], ['ticket', 'read'], ['asset', 'read']]));

  // A plain user whose asset READ is narrowed by a bundle to a client other than the fixture's: coarse permissions held,
  // but the fixture client's assets are unreadable at record level.
  const narrowedId = await createUser('Narrowed', [['ticket', 'create'], ['ticket', 'read'], ['ticket', 'update'], ['asset', 'read'], ['asset', 'update']]);
  const bundle = await createAuthorizationBundle(db, { tenant: tenant(), name: `AL asset narrowing ${randomUUID()}`, actorUserId: admin.user_id });
  await upsertBundleRule(db, { tenant: tenant(), bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'asset', action: 'read',
    templateKey: 'selected_clients', config: { selectedClientIds: [otherClientId] }, actorUserId: admin.user_id });
  await publishBundleRevision(db as any, { tenant: tenant(), bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: admin.user_id });
  await createBundleAssignment(db, { tenant: tenant(), bundleId: bundle.bundleId, targetType: 'user', targetId: narrowedId, actorUserId: admin.user_id });
  narrowedUser = await principal(narrowedId);

  const base = { board_id: fixture.boardId, status_id: fixture.openStatusId, priority_id: fixture.priorityId };
  ticketOwn = (await new TicketService().create({ title: 'ALP own', client_id: fixture.clientId, contact_name_id: fixture.contactId, ...base } as any, restContext(mspUser))).ticket_id!;
  ticketOther = (await new TicketService().create({ title: 'ALP other', client_id: otherClientId, ...base } as any, restContext(mspUser))).ticket_id!;
}, HOOK_TIMEOUT);

afterAll(async () => {
  delete process.env.CAPABILITY_CACHE_TTL_MS;
  await db?.destroy().catch(() => undefined);
});


const ticketBase = () => ({ client_id: fixture.clientId, contact_name_id: fixture.contactId, board_id: fixture.boardId,
  status_id: fixture.openStatusId, priority_id: fixture.priorityId });
const assetLinks = async (ticketId: string, assetId: string) =>
  Number((await db('asset_associations').where({ tenant: tenant(), entity_id: ticketId, entity_type: 'ticket', asset_id: assetId }).count('* as n').first())!.n);

const restCreate = (user: any, extra: Record<string, unknown>) =>
  settle(() => new TicketService().create({ title: `ALP create ${randomUUID().slice(0, 8)}`, ...ticketBase(), ...extra } as any, restContext(user)));
const restFromAsset = (user: any, extra: Record<string, unknown>) =>
  settle(() => new TicketService().createFromAsset({ title: `ALP from asset ${randomUUID().slice(0, 8)}`, ...ticketBase(), ...extra } as any, restContext(user)));
const restLink = async (user: any, ticketId: string, assetId: string): Promise<{ ok: boolean; message: string }> => {
  try {
    await new TicketService().linkAsset(ticketId, { asset_id: assetId }, restContext(user));
    return { ok: true, message: '' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
};
const NOT_FOUND = /was not found|Asset not found/;
const CROSS_CLIENT = /does not belong to the ticket's client/;

describe('TicketService.create with asset_ids', () => {
  it('links a same-client asset', async () => {
    const outcome = await restCreate(linker, { asset_ids: [ownAsset] });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
    expect(await assetLinks((outcome as { ticketId: string }).ticketId, ownAsset)).toBe(1);
  }, HOOK_TIMEOUT);

  it('refuses a cross-client asset, writing nothing', async () => {
    const [tickets, links] = [await ticketCount(), await linkCount()];
    const outcome = await restCreate(mspUser, { asset_ids: [otherAsset] });
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { message: string }).message).toMatch(/Validation failed|does not belong/);
    expect(JSON.stringify(outcome)).toBeTruthy();
    expect(await ticketCount()).toBe(tickets);
    expect(await linkCount()).toBe(links);
  }, HOOK_TIMEOUT);

  it('answers an unreadable same-client asset as not found, writing nothing', async () => {
    const [tickets, links] = [await ticketCount(), await linkCount()];
    const outcome = await restCreate(narrowedUser, { asset_ids: [ownAsset] });
    expect(outcome).toMatchObject({ ok: false });
    expect(await ticketCount()).toBe(tickets);
    expect(await linkCount()).toBe(links);
    const detail = await new TicketService().create({ title: 'ALP detail', ...ticketBase(), asset_ids: [ownAsset] } as any, restContext(narrowedUser)).catch((e: any) => e);
    expect(JSON.stringify(detail.details ?? detail.message)).toMatch(NOT_FOUND);
    expect(JSON.stringify(detail.details ?? detail.message)).not.toMatch(/does not belong/);
  }, HOOK_TIMEOUT);

  it('lets a co-managed seat technician link an own-client asset', async () => {
    const outcome = await restCreate(technician, { asset_ids: [ownAsset] });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
    expect(await assetLinks((outcome as { ticketId: string }).ticketId, ownAsset)).toBe(1);
  }, HOOK_TIMEOUT);

  it('refuses a co-managed seat technician another client\'s asset as not found', async () => {
    const [tickets, links] = [await ticketCount(), await linkCount()];
    const error = await new TicketService().create({ title: 'ALP seat', ...ticketBase(), asset_ids: [otherAsset] } as any, restContext(technician)).catch((e: any) => e);
    expect(JSON.stringify(error.details ?? error.message)).toMatch(NOT_FOUND);
    expect(JSON.stringify(error.details ?? error.message)).not.toMatch(/does not belong/);
    expect(await ticketCount()).toBe(tickets);
    expect(await linkCount()).toBe(links);
  }, HOOK_TIMEOUT);

  it('refuses a client-portal caller', async () => {
    const outcome = await restCreate({ ...linker, user_type: 'client' }, { asset_ids: [ownAsset] });
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { message: string }).message).toMatch(/not available in client portal/);
  }, HOOK_TIMEOUT);
});

describe('TicketService.createFromAsset', () => {
  it('creates and links a same-client asset', async () => {
    const outcome = await restFromAsset(linker, { asset_id: ownAsset });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
    expect(await assetLinks((outcome as { ticketId: string }).ticketId, ownAsset)).toBe(1);
  }, HOOK_TIMEOUT);

  it('refuses a cross-client asset, writing nothing', async () => {
    const [tickets, links] = [await ticketCount(), await linkCount()];
    const outcome = await restFromAsset(mspUser, { asset_id: otherAsset });
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { message: string }).message).toMatch(/Validation failed|does not belong/);
    expect(await ticketCount()).toBe(tickets);
    expect(await linkCount()).toBe(links);
  }, HOOK_TIMEOUT);

  it('answers an unreadable asset as not found, writing nothing', async () => {
    const [tickets, links] = [await ticketCount(), await linkCount()];
    const outcome = await restFromAsset(narrowedUser, { asset_id: ownAsset });
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { message: string }).message).toMatch(/Asset not found/);
    expect(await ticketCount()).toBe(tickets);
    expect(await linkCount()).toBe(links);
  }, HOOK_TIMEOUT);
});

describe('TicketService.linkAsset', () => {
  it('requires ticket update permission even when the actor can update the asset', async () => {
    const reader = await principal(await createUser('Reader', [['ticket', 'read'], ['asset', 'read'], ['asset', 'update']]));
    const before = await assetLinks(ticketOwn, ownAsset);
    expect(await restLink(reader, ticketOwn, ownAsset)).toMatchObject({
      ok: false, message: 'Permission denied: Cannot update ticket',
    });
    expect(await assetLinks(ticketOwn, ownAsset)).toBe(before);
  }, HOOK_TIMEOUT);

  it('links a same-client asset', async () => {
    expect(await restLink(linker, ticketOwn, ownAsset)).toMatchObject({ ok: true });
    expect(await assetLinks(ticketOwn, ownAsset)).toBe(1);
  }, HOOK_TIMEOUT);

  it('refuses a cross-client asset', async () => {
    const outcome = await restLink(mspUser, ticketOwn, otherAsset);
    expect(outcome.ok).toBe(false);
    expect(await assetLinks(ticketOwn, otherAsset)).toBe(0);
  }, HOOK_TIMEOUT);

  it('answers an unreadable asset as not found', async () => {
    const outcome = await restLink(narrowedUser, ticketOther, randomUUID());
    expect(outcome).toMatchObject({ ok: false, message: 'Asset not found' });
    const before = await assetLinks(ticketOwn, ownAsset);
    const unreadable = await restLink(narrowedUser, ticketOwn, ownAsset);
    expect(unreadable).toMatchObject({ ok: false, message: 'Asset not found' });
    expect(await assetLinks(ticketOwn, ownAsset)).toBe(before);
  }, HOOK_TIMEOUT);
});

describe('workflow action tickets.link_entities for an asset', () => {
  const link = async (actor: any, ticketId: string, assetId: string) => {
    wf.actions.length = 0;
    registerTicketActions();
    const action = wf.actions.find((entry) => entry.id === 'tickets.link_entities');
    wf.actorUserId = actor.user_id;
    const ctx = { tenantId: tenant(), runId: 'r', stepPath: 'root.steps[0]', idempotencyKey: 'k', attempt: 1, nowIso: () => new Date().toISOString(), env: {} } as any;
    try {
      await action.handler(action.inputSchema.parse({ ticket_id: ticketId, entity_type: 'asset', entity_id: assetId, link_type: 'affected' }), ctx);
      return { ok: true, code: '', message: '' };
    } catch (error: any) {
      return { ok: false, code: error?.code as string, message: String(error?.message) };
    }
  };

  it('links a same-client asset', async () => {
    const ticketId = (await new TicketService().create({ title: 'ALP wf ok', ...ticketBase() } as any, restContext(mspUser))).ticket_id!;
    expect(await link(linker, ticketId, ownAsset)).toMatchObject({ ok: true });
    expect(await assetLinks(ticketId, ownAsset)).toBe(1);
  }, HOOK_TIMEOUT);

  it('refuses a cross-client asset', async () => {
    const outcome = await link(linker, ticketOwn, otherAsset);
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await assetLinks(ticketOwn, otherAsset)).toBe(0);
  }, HOOK_TIMEOUT);

  it('answers an asset the actor cannot read as not found', async () => {
    const ticketId = (await new TicketService().create({ title: 'ALP wf hidden', ...ticketBase() } as any, restContext(mspUser))).ticket_id!;
    const outcome = await link(narrowedUser, ticketId, ownAsset);
    expect(outcome).toMatchObject({ ok: false, code: 'NOT_FOUND', message: 'Asset not found' });
    expect(await assetLinks(ticketId, ownAsset)).toBe(0);
  }, HOOK_TIMEOUT);
});

describe('createAssetAssociation for a ticket', () => {
  const associate = (user: any, ticketId: string, assetId: string) =>
    as(user, () => createAssetAssociation({ asset_id: assetId, entity_id: ticketId, entity_type: 'ticket', relationship_type: 'affected' } as any));

  // This action also changes the ticket, so it needs ticket:update on top of the shared link rule.
  let ticketLinker: any;
  beforeAll(async () => {
    ticketLinker = await principal(await createUser('TicketLinker',
      [['ticket', 'read'], ['ticket', 'update'], ['asset', 'read'], ['asset', 'update']]));
  }, HOOK_TIMEOUT);

  it('refuses a caller without ticket:update, writing nothing', async () => {
    const reader = await principal(await createUser('AssetUpdaterTicketReader',
      [['ticket', 'read'], ['asset', 'read'], ['asset', 'update']]));
    const links = await linkCount();
    const result: any = await associate(reader, ticketOwn, ownAsset);
    // The caller reads the ticket, so the refusal names the missing permission.
    expect(result).toMatchObject({ messageKey: 'msp/assets:errors.asset.ticketUpdateDenied' });
    expect(await linkCount()).toBe(links);
  }, HOOK_TIMEOUT);

  it('links a same-client asset', async () => {
    const ticketId = (await new TicketService().create({ title: 'ALP assoc ok', ...ticketBase() } as any, restContext(mspUser))).ticket_id!;
    const result: any = await associate(ticketLinker, ticketId, ownAsset);
    expect(result?.asset_id, JSON.stringify(result)).toBe(ownAsset);
    expect(await assetLinks(ticketId, ownAsset)).toBe(1);
  }, HOOK_TIMEOUT);

  it('refuses a cross-client asset', async () => {
    const result: any = await associate(ticketLinker, ticketOwn, otherAsset);
    expect(JSON.stringify(result)).toMatch(/different client/);
    expect(await assetLinks(ticketOwn, otherAsset)).toBe(0);
  }, HOOK_TIMEOUT);

  it('answers an asset the actor cannot read as not found', async () => {
    const ticketId = (await new TicketService().create({ title: 'ALP assoc hidden', ...ticketBase() } as any, restContext(mspUser))).ticket_id!;
    const result: any = await associate(narrowedUser, ticketId, ownAsset);
    expect(JSON.stringify(result)).toMatch(/not found/i);
    expect(await assetLinks(ticketId, ownAsset)).toBe(0);
  }, HOOK_TIMEOUT);
});
