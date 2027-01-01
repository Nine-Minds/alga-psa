/**
 * Record-level authorization for the `updateTicket` server action (alga-2026-0003759).
 *
 * Real database, real kernel, real published bundles. Only the session (withAuth) and the coarse RBAC
 * check are stubbed: the principal holds every `resource:action` except those a case adds to
 * `deniedPermissions`, so only the bundle narrows.
 *
 * The connection is a committed one, not a test transaction: a refused write is rolled back and
 * after-commit events fire exactly as they do in production. Each case makes its own user and tickets.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';

const dbRef = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
const session = vi.hoisted(() => ({ user: null as any }));
const deniedPermissions = vi.hoisted(() => new Set<string>());
/** Every event any publisher was asked to send. */
const published = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));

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
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => !deniedPermissions.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: published,
  publishWorkflowEvent: published,
  publishNonCatalogWorkflowEvent: published,
  publishStoredWorkflowEvent: published,
  publishBuiltWorkflowPayload: published,
  publishNonCatalogEventByName: published,
  publishUnregisteredEventType: published,
}));
vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: vi.fn(() => ({ publish: published })),
  ServerEventPublisher: class {},
}));
vi.mock('@alga-psa/analytics', () => ({
  captureAnalytics: vi.fn(),
  ServerAnalyticsTracker: class {},
  analytics: { capture: vi.fn() },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../../../../../packages/tickets/src/lib/liveUpdates', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishTicketUpdate: vi.fn(),
}));

import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { tenantDb } from '@alga-psa/db';
import { updateTicketWithCache } from '../../../../../packages/tickets/src/actions/optimizedTicketActions';
import { addTicket, updateTicket } from '../../../../../packages/tickets/src/actions/ticketActions';
import {
  createCloseRulesFixture,
  createSecondaryTenant,
  insertTicket,
  type CloseRulesFixture,
} from '../helpers/closeRulesFixture';

const HOOK_TIMEOUT = 900_000;
const TEST_TIMEOUT = 120_000;
const REFUSED = { permissionError: 'Permission denied: Cannot access ticket' };

let db: Knex;
let fixture: CloseRulesFixture;
let adminUserId: string;
let otherClientId: string;
/** The fixture that owns `otherClientId` and `otherBoardId`. */
let otherFixture: CloseRulesFixture;
/** A second board; bundles narrowed to it exclude every fixture-board ticket. */
let otherBoardId: string;

const table = (name: string, tenant = dbRef.tenant) => tenantDb(db, tenant).table(name);

async function createUser(): Promise<any> {
  const userId = randomUUID();
  await table('users').insert({
    tenant: dbRef.tenant,
    user_id: userId,
    username: `upd-${userId.slice(0, 8)}`,
    hashed_password: 'not-used',
    email: `upd-${userId.slice(0, 8)}@example.com`,
    user_type: 'internal',
  });
  return { user_id: userId, tenant: dbRef.tenant, user_type: 'internal', roles: [] };
}

/** Publishes a bundle holding one rule per action and assigns it to the user. */
async function narrow(
  userId: string,
  rule: { resourceType: 'ticket' | 'client'; templateKey: 'selected_boards' | 'selected_clients'; config: Record<string, string[]> },
  actions: Array<'read' | 'update'>,
): Promise<void> {
  const created = await createAuthorizationBundle(db, { tenant: dbRef.tenant, name: `Bundle-${randomUUID()}`, actorUserId: adminUserId });
  for (const action of actions) {
    await upsertBundleRule(db, {
      tenant: dbRef.tenant, bundleId: created.bundleId, revisionId: created.revisionId, ...rule, action, actorUserId: adminUserId,
    });
  }
  await publishBundleRevision(db as any, { tenant: dbRef.tenant, bundleId: created.bundleId, revisionId: created.revisionId, actorUserId: adminUserId });
  await createBundleAssignment(db, { tenant: dbRef.tenant, bundleId: created.bundleId, targetType: 'user', targetId: userId, actorUserId: adminUserId });
}

/** Limits the user's ticket `actions` to `boardId`. */
async function narrowToBoard(userId: string, boardId: string, actions: Array<'read' | 'update'>): Promise<void> {
  await narrow(userId, { resourceType: 'ticket', templateKey: 'selected_boards', config: { selectedBoardIds: [boardId] } }, actions);
}

async function insertContactGroup(clientId: string): Promise<string> {
  const groupId = randomUUID();
  await table('client_portal_visibility_groups').insert({
    tenant: dbRef.tenant, group_id: groupId, client_id: clientId, name: `Group-${groupId.slice(0, 8)}`,
  });
  return groupId;
}

/** A user whose read and update rules both exclude the fixture board. */
async function excludedUser(): Promise<any> {
  const user = await createUser();
  await narrowToBoard(user.user_id, otherBoardId, ['read', 'update']);
  return user;
}

/** A user whose read and update rules both include the fixture board. */
async function includedUser(): Promise<any> {
  const user = await createUser();
  await narrowToBoard(user.user_id, fixture.boardId, ['read', 'update']);
  return user;
}

async function as<T>(user: any, request: () => Promise<T>): Promise<T> {
  session.user = user;
  try {
    return await request();
  } finally {
    session.user = null;
  }
}

/** Everything a refused save must leave alone. */
async function snapshot(ticketId: string, tenant = dbRef.tenant) {
  return {
    ticket: await table('tickets', tenant).where({ ticket_id: ticketId }).first(),
    resources: await table('ticket_resources', tenant).where({ ticket_id: ticketId }).orderBy('additional_user_id'),
    audit: await table('ticket_audit_logs', tenant).where({ ticket_id: ticketId }).orderBy('occurred_at'),
  };
}

async function expectRefused(user: any, ticketId: string, patch: Record<string, unknown>, result: object = REFUSED) {
  const before = await snapshot(ticketId);
  published.mockClear();
  expect(await as(user, () => updateTicket(ticketId, patch as any))).toEqual(result);
  expect(await snapshot(ticketId)).toEqual(before);
  expect(published).not.toHaveBeenCalled();
}

async function expectSaved(user: any, ticketId: string) {
  published.mockClear();
  expect(await as(user, () => updateTicket(ticketId, { title: 'Saved in scope' }))).toBe('success');
  const after = await snapshot(ticketId);
  expect(after.ticket.title).toBe('Saved in scope');
  expect(after.audit).toHaveLength(1);
  // The negative assertions above are only meaningful if a real save does publish through this spy.
  expect(published).toHaveBeenCalled();
}

beforeAll(async () => {
  db = await createTestDbConnection();
  dbRef.knex = db;
  const admin = await tenantDb(db, '__test_discovery__')
    .unscoped('users as u', 'test discovery of the seeded MSP administrator for updateTicket record authorization')
    .where({ 'u.user_type': 'internal' })
    .select('u.tenant', 'u.user_id')
    .first();
  expect(admin).toBeTruthy();
  dbRef.tenant = admin.tenant;
  adminUserId = admin.user_id;
  fixture = await createCloseRulesFixture(db, admin.tenant, admin.user_id);
  otherFixture = await createCloseRulesFixture(db, admin.tenant, admin.user_id);
  otherClientId = otherFixture.clientId;
  otherBoardId = otherFixture.boardId;
}, HOOK_TIMEOUT);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

beforeEach(() => {
  deniedPermissions.clear();
});

describe('updateTicket record-level authorization', () => {
  it('I1: refuses a title change on a ticket the bundle excludes', async () => {
    const ticketId = await insertTicket(db, fixture);
    await expectRefused(await excludedUser(), ticketId, { title: 'Edited outside scope' });
  }, TEST_TIMEOUT);

  it('I2: refuses the client-change payload, leaving client, contact and location', async () => {
    const ticketId = await insertTicket(db, fixture);
    await expectRefused(await excludedUser(), ticketId, { client_id: otherClientId, contact_name_id: null, location_id: null });
  }, TEST_TIMEOUT);

  it('I3: refuses status, assignee and attribute changes, leaving ticket resources', async () => {
    const [assignee, helper, next] = [await createUser(), await createUser(), await createUser()];
    const ticketId = await insertTicket(db, fixture, { assigned_to: assignee.user_id });
    await table('ticket_resources').insert({
      tenant: dbRef.tenant, assignment_id: randomUUID(), ticket_id: ticketId,
      assigned_to: assignee.user_id, additional_user_id: helper.user_id, role: 'support', assigned_at: db.fn.now(),
    });
    await expectRefused(await excludedUser(), ticketId, {
      status_id: fixture.waitingStatusId,
      assigned_to: next.user_id,
      attributes: { description: 'overwritten' },
    });
  }, TEST_TIMEOUT);

  it('I4: refuses when read is allowed and update is excluded', async () => {
    const user = await createUser();
    await narrowToBoard(user.user_id, otherBoardId, ['update']);
    const ticketId = await insertTicket(db, fixture);
    await expectRefused(user, ticketId, { title: 'Read-only user' });
  }, TEST_TIMEOUT);

  it('I5: saves a ticket the same kind of bundle includes', async () => {
    await expectSaved(await includedUser(), await insertTicket(db, fixture));
  }, TEST_TIMEOUT);

  it('I6: saves for a user with no bundle', async () => {
    await expectSaved(await createUser(), await insertTicket(db, fixture));
  }, TEST_TIMEOUT);

  it('I7: refuses a user without ticket:update on a ticket in scope', async () => {
    const user = await includedUser();
    const ticketId = await insertTicket(db, fixture);
    deniedPermissions.add('ticket:update');
    await expectRefused(user, ticketId, { title: 'No coarse permission' }, { permissionError: 'Permission denied: Cannot update ticket' });
  }, TEST_TIMEOUT);

  it('I8: reports an unknown ID and another tenant\'s ticket as not found', async () => {
    const other = await createSecondaryTenant(db);
    const otherFixture = await createCloseRulesFixture(db, other.tenantId, other.userId);
    const foreignTicketId = await insertTicket(db, otherFixture);
    const before = await snapshot(foreignTicketId, other.tenantId);
    const user = await createUser();
    published.mockClear();

    for (const ticketId of [randomUUID(), foreignTicketId]) {
      expect(await as(user, () => updateTicket(ticketId, { title: 'Cross tenant' }))).toMatchObject({
        messageKey: 'features/tickets:errors.action.ticketNotFound',
      });
    }
    expect(await snapshot(foreignTicketId, other.tenantId)).toEqual(before);
    expect(published).not.toHaveBeenCalled();
  }, TEST_TIMEOUT);

  it('I9: decides the same as updateTicketWithCache for excluded and included tickets', async () => {
    for (const [user, allowed] of [[await excludedUser(), false], [await includedUser(), true]] as const) {
      for (const save of [updateTicket, updateTicketWithCache]) {
        const ticketId = await insertTicket(db, fixture);
        const result = await as(user, () => save(ticketId, { title: 'Parity' }));
        if (allowed) expect(result).toBe('success');
        else expect(result).toHaveProperty('permissionError');
        const row = await table('tickets').where({ ticket_id: ticketId }).first('title');
        expect(row.title === 'Parity').toBe(allowed);
      }
    }
  }, TEST_TIMEOUT);

  // The destination is inside the user's scope, so only the check of the stored ticket can refuse this. The
  // destination client itself is not checked by this action.
  it('refuses moving a ticket of a client outside scope into a client inside it', async () => {
    const user = await createUser();
    await narrow(user.user_id, {
      resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [otherClientId] },
    }, ['read', 'update']);
    const ticketId = await insertTicket(db, fixture);
    await expectRefused(user, ticketId, { client_id: otherClientId, contact_name_id: null, location_id: null });
    await expectSaved(user, await insertTicket(db, otherFixture));
  }, TEST_TIMEOUT);

  // The group belongs to the client the write moves the ticket to, so the group-belongs-to-client validation
  // accepts the pair and only the user's client scope can refuse it. No ticket rule narrows this user.
  it('refuses a contact group of a client outside the user\'s client scope', async () => {
    const user = await createUser();
    await narrow(user.user_id, {
      resourceType: 'client', templateKey: 'selected_clients', config: { selectedClientIds: [fixture.clientId] },
    }, ['read']);
    const ticketId = await insertTicket(db, fixture);
    await expectRefused(
      user,
      ticketId,
      { client_id: otherClientId, contact_name_id: null, location_id: null, contact_group_id: await insertContactGroup(otherClientId) },
      expect.objectContaining({ messageKey: 'features/tickets:errors.action.contactGroupUnavailable' }),
    );

    const ownGroupId = await insertContactGroup(fixture.clientId);
    expect(await as(user, () => updateTicket(ticketId, { contact_group_id: ownGroupId }))).toBe('success');
    expect(await table('tickets').where({ ticket_id: ticketId }).first('contact_group_id')).toEqual({ contact_group_id: ownGroupId });
  }, TEST_TIMEOUT);

  // Nothing moves, so the destination gate has nothing to refuse, and the group matches the ticket's own client.
  // The user can otherwise edit the ticket: only the record check's contact-group rule stops this write.
  it('refuses an out-of-scope contact group on a ticket the user can otherwise edit', async () => {
    const user = await createUser();
    await narrow(user.user_id, {
      resourceType: 'client', templateKey: 'selected_clients', config: { selectedClientIds: [fixture.clientId] },
    }, ['read']);
    const ticketId = await insertTicket(db, otherFixture);
    await expectRefused(
      user,
      ticketId,
      { contact_group_id: await insertContactGroup(otherClientId) },
      expect.objectContaining({ messageKey: 'features/tickets:errors.action.contactGroupUnavailable' }),
    );
    await expectSaved(user, ticketId);
  }, TEST_TIMEOUT);

  // Quick Add follows a create with a description update when images were pasted. No exemption:
  // a user who may create but not update keeps the ticket and is refused the second write.
  it('refuses the follow-up description update after a create the user cannot edit, and keeps the ticket', async () => {
    const user = await createUser();
    await narrowToBoard(user.user_id, otherBoardId, ['update']);
    const form = new FormData();
    for (const [key, value] of Object.entries({
      title: 'Quick Add ticket', description: 'as created', client_id: fixture.clientId, contact_name_id: fixture.contactId,
      board_id: fixture.boardId, status_id: fixture.openStatusId, priority_id: fixture.priorityId,
    })) form.set(key, value);
    const created: any = await as(user, () => addTicket(form));
    expect(created.ticket_id, JSON.stringify(created)).toBeTruthy();

    await expectRefused(user, created.ticket_id, { attributes: { ...created.attributes, description: 'with image URLs' } });
    expect(await table('tickets').where({ ticket_id: created.ticket_id }).first('title')).toMatchObject({ title: 'Quick Add ticket' });
  }, TEST_TIMEOUT);
});
