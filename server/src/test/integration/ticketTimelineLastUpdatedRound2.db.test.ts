/**
 * Ticket timeline, Last Updated coverage, repair round 2 (real Postgres).
 *
 * Every write that moves `tickets.updated_at` leaves exactly one readable, internal-only entry at
 * that stamp, and a write that changes nothing leaves neither:
 *  - a seat release that clears the assignee on a client move is part of the move's one entry
 *    (workflow client assign, and the three ticket saves);
 *  - bundle moves (REST service and UI actions) leave one entry per stamped ticket, naming the
 *    master by ticket number, and bundle status propagation leaves one entry per stamped child;
 *  - `applyTicketPatch` with nothing to change writes no stamp and no entry (workflow contact and
 *    client assign);
 *  - an ITIL impact edit and an inbound CC watcher each leave one entry.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { coManagedSeatParticipants } from '@alga-psa/co-managed/seatCapability';
import { registerCapabilityParticipation } from '@alga-psa/core/capability';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const dbRef = vi.hoisted(() => ({
  knex: null as Knex | null,
  tenant: '',
}));

const userRef = vi.hoisted(() => ({
  user: null as any,
}));

const hasPermissionMock = vi.hoisted(() => vi.fn(async () => true));
const publishEventMock = vi.hoisted(() => vi.fn(async () => undefined));
const publishWorkflowEventMock = vi.hoisted(() =>
  vi.fn<typeof import('server/src/lib/eventBus/publishers').publishWorkflowEvent>(async () => undefined)
);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
  getConnection: vi.fn(async () => dbRef.knex),
}));

// BaseService (the service base) imports createTenantKnex from the internal tenant module, not
// the @alga-psa/db barrel, so the barrel mock above never intercepts it.
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) =>
    action(userRef.user, { tenant: dbRef.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) =>
    action(userRef.user, { tenant: dbRef.tenant }, ...args),
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/auth/actions', () => ({
  getTicketAttributes: vi.fn(async () => ({})),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: publishEventMock,
  publishWorkflowEvent: publishWorkflowEventMock,
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: publishWorkflowEventMock,
  publishEvent: vi.fn(async () => undefined),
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

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('../../../../packages/tickets/src/lib/liveUpdates', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishTicketUpdate: vi.fn(),
}));

const wfRef = vi.hoisted(() => ({ tenantId: '', actorUserId: '' }));

// The workflow action runtime opens its own transaction; run it on the test database instead.
vi.mock('../../../../shared/workflow/runtime/actions/businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../shared/workflow/runtime/actions/businessOperations/shared')>();
  return {
    ...actual,
    withTenantTransaction: async (_ctx: any, fn: any) =>
      dbRef.knex!.transaction(async (trx) => {
        await trx.raw(`select set_config('app.current_tenant', ?, true)`, [wfRef.tenantId]);
        return fn({ tenantId: wfRef.tenantId, actorUserId: wfRef.actorUserId, trx });
      }),
    requirePermission: async () => undefined,
  };
});

import {
  createCoManagedSeatArrangement, handCoManagedSeatTicketToClientIt, setCoManagedSeatBoardScope,
} from '@alga-psa/co-managed';
import { tenantDb } from '@alga-psa/db';
import { updateTicketWithCache } from '../../../../packages/tickets/src/actions/optimizedTicketActions';
import {
  addChildrenToBundleAction, bundleTicketsAction, promoteBundleMasterAction, removeChildFromBundleAction, unbundleMasterTicketAction,
} from '../../../../packages/tickets/src/actions/ticketBundleActions';
import { propagateBundleMasterStatus } from '../../../../packages/tickets/src/actions/ticketBundleUtils';
import { updateTicket as updateTicketAction } from '../../../../packages/tickets/src/actions/ticketActions';
import { TicketModel } from '../../../../shared/models/ticketModel';
import { applyTicketPatch } from '../../../../shared/lib/ticketActivity';
import { registerTicketActions } from '../../../../shared/workflow/runtime/actions/businessOperations/tickets';
import { reassignCoManagedSeatTicketPrincipal } from '../../../../packages/co-managed/src/seatTicketHandoff';
import { deactivateUserWithDisposition } from '../../../../packages/users/src/actions/user-actions/userActions';
import { getActionRegistryV2 } from '../../../../shared/workflow/runtime/registries/actionRegistry';
import { registerClientActions } from '../../../../shared/workflow/runtime/actions/businessOperations/clients';
import { registerContactActions } from '../../../../shared/workflow/runtime/actions/businessOperations/contacts';
import { upsertTicketWatchListRecipients } from '../../../../shared/workflow/actions/emailWorkflowActions';
import { TicketService } from '../../lib/api/services/TicketService';
import {
  cleanupItilSecondBoardFixture, createItilSecondBoardFixture, type ItilSecondBoardFixture,
} from './fixtures/itilSecondBoardFixture';
import { createCloseRulesFixture, insertTicket, type CloseRulesFixture } from './helpers/closeRulesFixture';

const HOOK_TIMEOUT = 240_000;
const DAY = 86_400_000;
const TEST_ACTIVITY = { actor: { actorType: 'system' as const }, source: 'system' as const };

let db: Knex;
let fixture: CloseRulesFixture;
let arrangementId: string;
let technician: string;
let notShared: { boardId: string; statusId: string };

const tenant = () => fixture.tenantId;
const serviceContext = () => ({ tenant: tenant(), userId: fixture.userId, user: userRef.user }) as any;

async function insertUser(label: string, first = 'Dorothy'): Promise<string> {
  const userId = randomUUID();
  await db('users').insert({ tenant: tenant(), user_id: userId, username: `r2-${label}-${userId.slice(0, 8)}`,
    first_name: first, last_name: 'Gale', hashed_password: 'not-used', user_type: 'internal',
    email: `r2-${userId.slice(0, 8)}@example.com` });
  return userId;
}

async function insertBoard(): Promise<{ boardId: string; statusId: string }> {
  const [boardId, statusId] = [randomUUID(), randomUUID()];
  await db('boards').insert({ tenant: tenant(), board_id: boardId, board_name: `R2 board ${boardId.slice(0, 8)}`,
    is_default: false, is_inactive: false, display_order: 999 });
  await db('statuses').insert({ tenant: tenant(), status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket',
    is_closed: false, is_default: true, order_number: 10, created_by: fixture.userId });
  return { boardId, statusId };
}

async function insertClient(label: string): Promise<string> {
  const clientId = randomUUID();
  await db('clients').insert({ ...(await db('clients').where({ tenant: tenant(), client_id: fixture.clientId }).first()),
    client_id: clientId, client_name: `${label} ${clientId.slice(0, 8)}` });
  return clientId;
}

const ticketRow = (ticketId: string) => db('tickets').where({ tenant: tenant(), ticket_id: ticketId }).first();
const auditRows = (ticketId: string, where: Record<string, unknown> = {}) =>
  db('ticket_audit_logs').where({ tenant: tenant(), ticket_id: ticketId, ...where }).orderBy('occurred_at', 'asc');
const instant = (value: unknown) => new Date(value as string).getTime();

/** Exactly one entry, at the ticket's Last Updated stamp. */
async function expectOneEntryAtStamp(ticketId: string, expectedEvent?: string) {
  const [ticket, rows] = [await ticketRow(ticketId), await auditRows(ticketId)];
  expect(rows).toHaveLength(1);
  expect(instant(rows[0].occurred_at)).toBe(instant(ticket.updated_at));
  if (expectedEvent) expect(rows[0].event_type).toBe(expectedEvent);
  return rows[0];
}

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName: process.env.TEST_DB_NAME || 'd9461_timeline_round2_test' });
  dbRef.knex = db;
  registerCapabilityParticipation('co-managed-seat', ({ tenantIds }) => coManagedSeatParticipants(tenantIds, db));
  process.env.CAPABILITY_CACHE_TTL_MS = '0';

  const seededUser = await tenantDb(db, '__test_discovery__')
    .unscoped('users', 'test discovery of seeded internal user for timeline round 2')
    .where({ user_type: 'internal' })
    .first();
  expect(seededUser).toBeTruthy();
  dbRef.tenant = seededUser.tenant;
  userRef.user = {
    user_id: seededUser.user_id, tenant: seededUser.tenant, user_type: 'internal',
    first_name: seededUser.first_name ?? 'Test', last_name: seededUser.last_name ?? 'User', username: seededUser.username,
  };
  fixture = await createCloseRulesFixture(db, seededUser.tenant, seededUser.user_id);
  wfRef.tenantId = fixture.tenantId;
  wfRef.actorUserId = fixture.userId;

  technician = await insertUser('tech', 'Tessa');
  notShared = await insertBoard();
  await db('co_managed_entitlements').insert({ tenant: tenant(), source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 20,
    verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY) });
  const arrangement = await createCoManagedSeatArrangement(db, { sponsorTenant: tenant(), clientId: fixture.clientId, operationId: randomUUID(), seats: 2 });
  arrangementId = arrangement.arrangement_id;
  await setCoManagedSeatBoardScope(db, { sponsorTenant: tenant(), arrangementId,
    boards: [{ boardId: fixture.boardId, canCreate: true }] });
  await db.transaction(async (trx) => {
    await retainBuiltinResolverSubject(trx, { tenant: tenant(), userId: technician }, CO_MANAGED_SEAT_RESOLVER_ID);
    await trx('co_managed_seat_assignments').insert({ tenant: tenant(), assignment_id: randomUUID(), arrangement_id: arrangementId,
      user_id: technician, state: 'active' });
  });

  registerClientActions();
  registerContactActions();
  registerTicketActions();
}, HOOK_TIMEOUT);

afterAll(async () => {
  delete process.env.CAPABILITY_CACHE_TTL_MS;
  await db?.destroy().catch(() => undefined);
});

function action(actionId: string) {
  const found = getActionRegistryV2().get(actionId, 1);
  if (!found) throw new Error(`Missing action ${actionId}@1`);
  return found;
}

async function invoke(actionId: string, input: Record<string, unknown>) {
  const registered = action(actionId);
  return registered.handler(registered.inputSchema.parse(input), {
    runId: randomUUID(), stepPath: 'steps.round2', idempotencyKey: randomUUID(), attempt: 1,
    nowIso: () => new Date().toISOString(), env: {}, tenantId: tenant(),
  } as any);
}

describe('a client move that releases a seat technician leaves one entry (finding 1, seat release)', () => {
  /** A ticket for the arranged client, on a shared board, assigned to the seat technician. */
  const seatTicket = async (extra: Record<string, unknown> = {}) => {
    const ticketId = await insertTicket(db, fixture, { assigned_to: technician, ...extra });
    await handCoManagedSeatTicketToClientIt(db, { sponsorTenant: tenant(), ticketId, actorUserId: fixture.userId,
      operationId: randomUUID(), expectedRevision: 0, note: 'Yours from here.', technicianUserId: technician }, async () => {});
    expect((await ticketRow(ticketId)).assigned_to).toBe(technician);
    // The setup writes above are not under test; start the ticket with an empty timeline.
    await db('ticket_audit_logs').where({ tenant: tenant(), ticket_id: ticketId }).del();
    return ticketId;
  };

  const expectClearedAssigneeInTheEntry = (row: any, clientName: string) => {
    expect(row.changes.client_id).toMatchObject({ newLabel: clientName });
    expect(row.changes.assigned_to).toMatchObject({ old: technician, new: null, oldLabel: 'Tessa' });
  };

  it('workflow clients.assign_to_ticket: one entry names the client change and the cleared technician, at updated_at', async () => {
    const ticketId = await seatTicket();
    const elsewhereId = await insertClient('Elsewhere');
    const elsewhere = await db('clients').where({ tenant: tenant(), client_id: elsewhereId }).first();

    await invoke('clients.assign_to_ticket', { ticket_id: ticketId, client_id: elsewhereId, contact_id: null });

    const stored = await ticketRow(ticketId);
    expect(stored).toMatchObject({ client_id: elsewhereId, assigned_to: null, assigned_team_id: null });
    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.actor_type).toBe('workflow');
    expectClearedAssigneeInTheEntry(row, elsewhere.client_name);
  }, HOOK_TIMEOUT);

  it('workflow clients.assign_to_ticket: a team assigned alongside the technician is cleared too, and named in the same one entry', async () => {
    const teamId = randomUUID();
    await db('teams').insert({ tenant: tenant(), team_id: teamId, team_name: 'Round two desk', manager_id: fixture.userId });
    const ticketId = await seatTicket();
    await db('tickets').where({ tenant: tenant(), ticket_id: ticketId }).update({ assigned_team_id: teamId });
    const elsewhereId = await insertClient('Elsewhere team');

    await invoke('clients.assign_to_ticket', { ticket_id: ticketId, client_id: elsewhereId, contact_id: null });

    expect(await ticketRow(ticketId)).toMatchObject({ client_id: elsewhereId, assigned_to: null, assigned_team_id: null });
    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.changes.assigned_to).toMatchObject({ old: technician, new: null, oldLabel: 'Tessa' });
    expect(row.changes.assigned_team_id).toMatchObject({ old: teamId, new: null, oldLabel: 'Round two desk' });
  }, HOOK_TIMEOUT);

  it('a client move with nobody to release still leaves one entry for the client alone', async () => {
    const ticketId = await insertTicket(db, fixture, { assigned_to: null });
    const elsewhereId = await insertClient('Elsewhere two');

    await invoke('clients.assign_to_ticket', { ticket_id: ticketId, client_id: elsewhereId, contact_id: null });

    const row = await expectOneEntryAtStamp(ticketId);
    expect(Object.keys(row.changes)).toEqual(expect.arrayContaining(['client_id']));
    expect(row.changes.assigned_to).toBeUndefined();
  }, HOOK_TIMEOUT);

  it.each([
    ['the MSP ticket screen save', (ticketId: string, patch: Record<string, unknown>) => updateTicketWithCache(ticketId, patch as any)],
    ['the REST API update', (ticketId: string, patch: Record<string, unknown>) => new TicketService().update(ticketId, patch as any, serviceContext())],
    ['the shared ticket model update', (ticketId: string, patch: Record<string, unknown>) =>
      db.transaction((trx) => TicketModel.updateTicket(ticketId, patch as any, tenant(), trx, TEST_ACTIVITY))],
  ])('%s: the move and the cleared technician are one entry at updated_at', async (_name, write) => {
    const ticketId = await seatTicket();
    const elsewhereId = await insertClient('Elsewhere three');
    const elsewhere = await db('clients').where({ tenant: tenant(), client_id: elsewhereId }).first();

    await write(ticketId, { client_id: elsewhereId, contact_name_id: null });

    expect((await ticketRow(ticketId)).assigned_to).toBeNull();
    const row = await expectOneEntryAtStamp(ticketId);
    expectClearedAssigneeInTheEntry(row, elsewhere.client_name);
  }, HOOK_TIMEOUT);
});

describe('a write that changes nothing leaves no stamp and no entry (finding 2)', () => {
  it('contacts.assign_to_ticket with the ticket\'s current contact', async () => {
    const ticketId = await insertTicket(db, fixture, {
      updated_at: new Date('2026-01-02T03:04:05.000Z'), updated_by: fixture.userId,
    });
    const before = await ticketRow(ticketId);

    const result: any = await invoke('contacts.assign_to_ticket', { ticket_id: ticketId, contact_id: fixture.contactId });

    const after = await ticketRow(ticketId);
    expect(result.current_contact_id).toBe(fixture.contactId);
    expect(instant(after.updated_at)).toBe(instant(before.updated_at));
    expect(after.updated_by).toBe(before.updated_by);
    expect(await auditRows(ticketId)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('clients.assign_to_ticket with the ticket\'s current client (and contact)', async () => {
    const ticketId = await insertTicket(db, fixture, {
      updated_at: new Date('2026-01-02T03:04:05.000Z'), updated_by: fixture.userId,
    });
    const before = await ticketRow(ticketId);

    await invoke('clients.assign_to_ticket', { ticket_id: ticketId, client_id: fixture.clientId });

    const after = await ticketRow(ticketId);
    expect(instant(after.updated_at)).toBe(instant(before.updated_at));
    expect(after.updated_by).toBe(before.updated_by);
    expect(await auditRows(ticketId)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('applyTicketPatch with the current status, priority and assignee (the My Activities, Teams, RMM and Huntress patches) writes nothing', async () => {
    const ticketId = await insertTicket(db, fixture, {
      updated_at: new Date('2026-01-02T03:04:05.000Z'), updated_by: fixture.userId, assigned_to: fixture.userId,
    });
    const before = await ticketRow(ticketId);

    for (const patch of [
      { status_id: before.status_id }, { priority_id: before.priority_id }, { assigned_to: before.assigned_to },
      { status_id: before.status_id, priority_id: before.priority_id, assigned_to: before.assigned_to },
    ]) {
      const result = await db.transaction((trx) => applyTicketPatch(trx, {
        tenant: tenant(), ticketId, patch, actor: { actorType: 'system', userId: null }, source: 'system', stampUserId: null,
      }));
      expect(result).toMatchObject({ unchanged: true, auditId: null });
    }

    const after = await ticketRow(ticketId);
    expect(instant(after.updated_at)).toBe(instant(before.updated_at));
    expect(after.updated_by).toBe(before.updated_by);
    expect(await auditRows(ticketId)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('applyTicketPatch with a bookkeeping-only change writes the column but neither stamp nor entry', async () => {
    const ticketId = await insertTicket(db, fixture, {
      updated_at: new Date('2026-01-02T03:04:05.000Z'), updated_by: fixture.userId,
    });
    const before = await ticketRow(ticketId);

    const result = await db.transaction((trx) => applyTicketPatch(trx, {
      tenant: tenant(), ticketId, patch: { email_metadata: { round: 'two' } }, actor: { actorType: 'system', userId: null }, source: 'system',
    }));

    const after = await ticketRow(ticketId);
    expect(result).toMatchObject({ unchanged: false, auditId: null });
    expect(after.email_metadata).toEqual({ round: 'two' });
    expect(instant(after.updated_at)).toBe(instant(before.updated_at));
    expect(after.updated_by).toBe(before.updated_by);
    expect(await auditRows(ticketId)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('applyTicketPatch with a real status change stamps and records exactly one entry', async () => {
    const ticketId = await insertTicket(db, fixture);

    await db.transaction((trx) => applyTicketPatch(trx, {
      tenant: tenant(), ticketId, patch: { status_id: fixture.waitingStatusId },
      actor: { actorType: 'system', userId: null }, source: 'system', stampUserId: null,
    }));

    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.changes.status_id).toMatchObject({ new: fixture.waitingStatusId });
  }, HOOK_TIMEOUT);

  it('TicketModel.updateTicket with a patch equal to the stored values writes no stamp and no entry; a real change writes one of each', async () => {
    const ticketId = await insertTicket(db, fixture, {
      updated_at: new Date('2026-01-02T03:04:05.000Z'), updated_by: fixture.userId,
    });
    const before = await ticketRow(ticketId);
    const patch = { title: before.title, status_id: before.status_id };

    // The inbound webhook update, as inboundActions builds its activity.
    await db.transaction((trx) => TicketModel.updateTicket(ticketId, patch as any, tenant(), trx, {
      actor: { actorType: 'api' as const },
      source: 'api' as const,
      details: { inbound_webhook_slug: 'round-two-hook', inbound_webhook_delivery_id: randomUUID() },
    }, { boardFieldPolicy: 'fallback' }));
    // The workflow tickets.update_fields call with the current values.
    await db.transaction((trx) => TicketModel.updateTicket(ticketId, { ...patch, updated_by: fixture.userId } as any, tenant(), trx,
      { actor: { actorType: 'workflow' as const, userId: fixture.userId }, source: 'workflow' as const }));

    const unchanged = await ticketRow(ticketId);
    expect(instant(unchanged.updated_at)).toBe(instant(before.updated_at));
    expect(unchanged.updated_by).toBe(before.updated_by);
    expect(await auditRows(ticketId)).toHaveLength(0);

    await db.transaction((trx) => TicketModel.updateTicket(ticketId, { title: 'Round two real change' } as any, tenant(), trx,
      { actor: { actorType: 'workflow' as const, userId: fixture.userId }, source: 'workflow' as const }));

    const after = await ticketRow(ticketId);
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
    const rows = await auditRows(ticketId);
    expect(rows).toHaveLength(1);
    expect(rows[0].occurred_at.getTime()).toBe(after.updated_at.getTime());
  }, HOOK_TIMEOUT);

  it('a real contact change still stamps and records one entry', async () => {
    const ticketId = await insertTicket(db, fixture, { contact_name_id: null });

    await invoke('contacts.assign_to_ticket', { ticket_id: ticketId, contact_id: fixture.contactId });

    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.changes.contact_name_id).toMatchObject({ new: fixture.contactId });
  }, HOOK_TIMEOUT);
});

describe('bundle moves leave one entry per stamped ticket (finding 1, bundles)', () => {
  const mk = async (n: number) => Promise.all(Array.from({ length: n }, () => insertTicket(db, fixture)));
  const number = async (ticketId: string) => (await ticketRow(ticketId)).ticket_number as string;
  const clear = async (ids: string[]) => { await db('ticket_audit_logs').where({ tenant: tenant() }).whereIn('ticket_id', ids).del(); };
  const link = async (masterId: string, childIds: string[], mode: 'link_only' | 'sync_updates' = 'link_only') => {
    await db('tickets').where({ tenant: tenant() }).whereIn('ticket_id', childIds).update({ master_ticket_id: masterId });
    await db('ticket_bundle_settings').insert({ tenant: tenant(), master_ticket_id: masterId, mode, reopen_on_child_reply: false });
  };

  const bundleEntry = async (ticketId: string) => {
    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.source).toBeTruthy();
    return row;
  };

  describe.each([
    ['the REST service', {
      attach: (master: string, kids: string[]) => new TicketService().addBundleChildren(serviceContext(), { masterTicketId: master, childTicketIds: kids }),
      promote: (oldM: string, newM: string) => new TicketService().promoteBundleMaster(serviceContext(), { oldMasterTicketId: oldM, newMasterTicketId: newM }),
      removeChild: (child: string) => new TicketService().removeBundleChild(serviceContext(), { childTicketId: child }),
      unbundle: (master: string) => new TicketService().unbundleMaster(serviceContext(), { masterTicketId: master }),
      source: 'api',
    }],
    ['the UI actions', {
      attach: (master: string, kids: string[]) => addChildrenToBundleAction({ masterTicketId: master, childTicketIds: kids } as any),
      promote: (oldM: string, newM: string) => promoteBundleMasterAction({ oldMasterTicketId: oldM, newMasterTicketId: newM }),
      removeChild: (child: string) => removeChildFromBundleAction({ childTicketId: child }),
      unbundle: (master: string) => unbundleMasterTicketAction({ masterTicketId: master }),
      source: 'ui',
    }],
  ])('%s', (_name, path) => {
    it('adding children: each child reads "added to the bundle under" the master\'s ticket number', async () => {
      const [master, a, b] = await mk(3);

      await path.attach(master, [a, b]);

      for (const child of [a, b]) {
        const row = await bundleEntry(child);
        expect(row.source).toBe(path.source);
        expect(row.changes.master_ticket_id).toMatchObject({ old: null, new: master, newLabel: await number(master) });
      }
      expect(await auditRows(master, { event_type: 'TICKET_BUNDLE_CHILD_ADDED' })).toHaveLength(1);
    }, HOOK_TIMEOUT);

    it('promoting a child: siblings change master, the promoted child and the old master each have one entry', async () => {
      const [oldMaster, promoted, sibling] = await mk(3);
      await link(oldMaster, [promoted, sibling]);
      await clear([oldMaster, promoted, sibling]);

      await path.promote(oldMaster, promoted);

      const siblingRow = await bundleEntry(sibling);
      expect(siblingRow.changes.master_ticket_id).toMatchObject({ newLabel: await number(promoted), oldLabel: await number(oldMaster) });
      const promotedRow = await bundleEntry(promoted);
      expect(promotedRow.changes.master_ticket_id).toMatchObject({ old: oldMaster, new: null, oldLabel: await number(oldMaster) });
      expect(promotedRow.details).toMatchObject({ bundle_role: 'promoted' });
      const demotedRow = await bundleEntry(oldMaster);
      expect(demotedRow.changes.master_ticket_id).toMatchObject({ old: null, new: promoted, newLabel: await number(promoted) });
    }, HOOK_TIMEOUT);

    it('removing one child, then unbundling the rest: each stamped ticket has one "removed" entry', async () => {
      const [master, a, b, c] = await mk(4);
      await link(master, [a, b, c]);
      await clear([master, a, b, c]);

      await path.removeChild(a);
      const removed = await bundleEntry(a);
      expect(removed.changes.master_ticket_id).toMatchObject({ old: master, new: null, oldLabel: await number(master) });

      await path.unbundle(master);
      for (const child of [b, c]) {
        const row = await bundleEntry(child);
        expect(row.changes.master_ticket_id).toMatchObject({ old: master, new: null, oldLabel: await number(master) });
      }
      // The master itself is not stamped by either write.
      expect(await auditRows(master)).toHaveLength(0);
    }, HOOK_TIMEOUT);
  });

  it('sync propagation of a master close: each stamped child has one entry at its updated_at; a child already there has none', async () => {
    const [master, a, b, done] = await mk(4);
    await link(master, [a, b, done], 'sync_updates');
    await db('tickets').where({ tenant: tenant(), ticket_id: done })
      .update({ status_id: fixture.closedStatusId, is_closed: true, closed_at: new Date() });
    await clear([master, a, b, done]);
    await db('tickets').where({ tenant: tenant(), ticket_id: master })
      .update({ status_id: fixture.closedStatusId, is_closed: true, closed_at: new Date() });

    await db.transaction((trx) => propagateBundleMasterStatus(trx, {
      tenant: tenant(),
      user: { user_id: fixture.userId, first_name: 'Test', last_name: 'User', username: 'tester' },
      previousMasterStatusId: fixture.openStatusId,
    } as any, master, { status_id: fixture.closedStatusId }, { propagateToChildren: true }));

    for (const child of [a, b]) {
      expect((await ticketRow(child)).status_id).toBe(fixture.closedStatusId);
      const row = await expectOneEntryAtStamp(child, 'TICKET_CLOSED');
      expect(row.details).toMatchObject({ bundle_propagation: true, master_ticket_id: master });
    }
    // The already-closed child is not among the affected children: not stamped, no entry.
    expect(await auditRows(done)).toHaveLength(0);
    expect(await auditRows(master, { event_type: 'TICKET_BUNDLE_STATUS_PROPAGATED' })).toHaveLength(1);
  }, HOOK_TIMEOUT);
});

describe('sync-bundle unassignment drops a child\'s team inside its one propagation entry', () => {
  const user = { user_id: '', first_name: 'Test', last_name: 'User', username: 'tester' };

  async function bundleWithTeamedChild() {
    const teamId = randomUUID();
    await db('teams').insert({ tenant: tenant(), team_id: teamId, team_name: `Bundle desk ${teamId.slice(0, 6)}`, manager_id: fixture.userId });
    const [master, child] = await Promise.all([insertTicket(db, fixture), insertTicket(db, fixture, { assigned_to: technician, assigned_team_id: teamId })]);
    await db('ticket_resources').insert({ tenant: tenant(), assignment_id: randomUUID(), ticket_id: child, assigned_to: fixture.userId,
      additional_user_id: fixture.userId, role: 'support', assigned_by: fixture.userId }).catch(() => undefined);
    await db('tickets').where({ tenant: tenant(), ticket_id: child }).update({ master_ticket_id: master });
    await db('ticket_bundle_settings').insert({ tenant: tenant(), master_ticket_id: master, mode: 'sync_updates', reopen_on_child_reply: false });
    await db('ticket_audit_logs').where({ tenant: tenant() }).whereIn('ticket_id', [master, child]).del();
    return { master, child, teamId };
  }

  const expectUnassignedOnce = async (child: string, teamId: string) => {
    expect(await ticketRow(child)).toMatchObject({ assigned_to: null, assigned_team_id: null });
    const row = await expectOneEntryAtStamp(child);
    expect(row.changes.assigned_to).toMatchObject({ old: technician, new: null });
    expect(row.changes.assigned_team_id).toMatchObject({ old: teamId, new: null });
    expect(row.details).toMatchObject({ bundle_propagation: true });
  };

  it('non-boundary master unassignment: one entry with assigned_to and assigned_team_id at updated_at', async () => {
    const { master, child, teamId } = await bundleWithTeamedChild();

    await db.transaction((trx) => propagateBundleMasterStatus(trx, {
      tenant: tenant(), user: { ...user, user_id: fixture.userId },
    } as any, master, { assigned_to: null }, { propagateToChildren: true }));

    await expectUnassignedOnce(child, teamId);
  }, HOOK_TIMEOUT);

  it('boundary (close) master unassignment: same single entry at updated_at', async () => {
    const { master, child, teamId } = await bundleWithTeamedChild();
    await db('tickets').where({ tenant: tenant(), ticket_id: master })
      .update({ status_id: fixture.closedStatusId, is_closed: true, closed_at: new Date() });

    await db.transaction((trx) => propagateBundleMasterStatus(trx, {
      tenant: tenant(), user: { ...user, user_id: fixture.userId }, previousMasterStatusId: fixture.openStatusId,
    } as any, master, { status_id: fixture.closedStatusId, assigned_to: null }, { propagateToChildren: true }));

    await expectUnassignedOnce(child, teamId);
  }, HOOK_TIMEOUT);
});

describe('ITIL impact edit and inbound CC watcher: one correct entry each (leave room for finding 3)', () => {
  let itil: ItilSecondBoardFixture;

  afterAll(async () => {
    if (!itil) return;
    await tenantDb(db, itil.tenantId).table('ticket_watchers').del();
    await tenantDb(db, itil.tenantId).table('ticket_audit_logs').del();
    await cleanupItilSecondBoardFixture(db, itil.tenantId);
  }, HOOK_TIMEOUT);

  const itilTicket = async (values: Record<string, unknown> = {}) => {
    const ticketId = randomUUID();
    await tenantDb(db, itil.tenantId).table('tickets').insert({
      tenant: itil.tenantId, ticket_id: ticketId, ticket_number: `IT-${ticketId.slice(0, 8)}`, title: 'ITIL probe',
      board_id: itil.boards.itilOne, status_id: itil.statuses.itilOne, priority_id: itil.itilPriorityIds[3],
      itil_impact: 3, itil_urgency: 3, client_id: itil.clientId, entered_by: itil.userId, entered_at: new Date().toISOString(),
      ...values,
    });
    return ticketId;
  };

  it('an impact-only edit on an ITIL board: one entry, readable values, at updated_at', async () => {
    itil = itil ?? await createItilSecondBoardFixture(db);
    const ticketId = await itilTicket();

    await db.transaction((trx) =>
      TicketModel.updateTicket(ticketId, { itil_impact: 1 } as any, itil.tenantId, trx,
        { actor: { actorType: 'user' as const, userId: itil.userId }, source: 'ui' as const },
        {}, undefined, undefined, itil.userId));

    const [ticket, rows] = await Promise.all([
      tenantDb(db, itil.tenantId).table('tickets').where({ ticket_id: ticketId }).first(),
      tenantDb(db, itil.tenantId).table('ticket_audit_logs').where({ ticket_id: ticketId }),
    ]);
    expect(rows).toHaveLength(1);
    expect(instant(rows[0].occurred_at)).toBe(instant(ticket.updated_at));
    expect(rows[0].changes.itil_impact).toMatchObject({ old: 3, new: 1 });
    expect(rows[0].changes.itil_urgency).toBeUndefined();
    // Impact × urgency drives the priority, so the derived priority is in the same entry, by name.
    const priorityChange = rows[0].changes.priority_id;
    if (priorityChange) expect(typeof priorityChange.newLabel).toBe('string');
    expect(JSON.stringify(rows[0].changes)).not.toMatch(/\bundefined\b/);
  }, HOOK_TIMEOUT);

  it('an inbound CC watcher: one watcher entry attributed to the sender\'s contact, at updated_at', async () => {
    itil = itil ?? await createItilSecondBoardFixture(db);
    const ticketId = await itilTicket();

    await db.transaction((trx) => upsertTicketWatchListRecipients({
      ticketId,
      recipients: [{ email: 'cc-person@example.com', active: true, name: 'Casey Copy', source: 'inbound_cc' }],
      // The activity processInboundEmailInApp builds for a reply from a matched contact.
      activity: { actor: { actorType: 'email_sender', contactId: itil.contactId, displayName: 'Sender Person' }, source: 'inbound_email' } as any,
    }, itil.tenantId, trx));

    const [ticket, rows] = await Promise.all([
      tenantDb(db, itil.tenantId).table('tickets').where({ ticket_id: ticketId }).first(),
      tenantDb(db, itil.tenantId).table('ticket_audit_logs').where({ ticket_id: ticketId }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: 'TICKET_WATCHER_ADDED', actor_type: 'email_sender', actor_contact_id: itil.contactId, source: 'inbound_email' });
    expect(rows[0].details).toMatchObject({ watcher_email: 'cc-person@example.com', watcher_name: 'Casey Copy' });
    expect(instant(rows[0].occurred_at)).toBe(instant(ticket.updated_at));
  }, HOOK_TIMEOUT);
});

describe('workflow close, seat handoff and user deactivation leave one entry at the exact stamp (repair round 4)', () => {
  const insertTeam = async (): Promise<string> => {
    const teamId = randomUUID();
    await db('teams').insert({ tenant: tenant(), team_id: teamId, team_name: `Round four desk ${teamId.slice(0, 6)}`, manager_id: fixture.userId });
    return teamId;
  };

  it('workflow tickets.close: one entry whose occurred_at is the DB stamp, not the action clock', async () => {
    const ticketId = await insertTicket(db, fixture, { assigned_to: null });

    // The close action fails closed on co-managed authority; this test is about the stamp, so the
    // capability is forced off for this one call (the cache key includes the forced state).
    const forced = process.env.FORCE_CAPABILITIES;
    process.env.FORCE_CAPABILITIES = 'co-managed:off';
    try {
      await invoke('tickets.close', { ticket_id: ticketId, resolution: { code: 'fixed', text: 'Done' } });
    } finally {
      if (forced === undefined) delete process.env.FORCE_CAPABILITIES; else process.env.FORCE_CAPABILITIES = forced;
    }

    const stored = await ticketRow(ticketId);
    expect(stored.status_id).toBe(fixture.closedStatusId);
    const closeEntries = (await auditRows(ticketId));
    expect(closeEntries).toHaveLength(1);
    expect(instant(closeEntries[0].occurred_at)).toBe(instant(stored.updated_at));
  }, HOOK_TIMEOUT);

  it('co-managed seat handoff that drops the team: one stamp, one entry with assignee and team, equal to updated_at', async () => {
    const teamId = await insertTeam();
    const ticketId = await insertTicket(db, fixture, { assigned_to: technician, assigned_team_id: teamId });
    const before = await ticketRow(ticketId);

    await db.transaction((trx) =>
      reassignCoManagedSeatTicketPrincipal(trx, tenant(), ticketId, fixture.userId, before, null));

    expect(await ticketRow(ticketId)).toMatchObject({ assigned_to: null, assigned_team_id: null });
    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.changes.assigned_to).toMatchObject({ old: technician, new: null });
    expect(row.changes.assigned_team_id).toMatchObject({ old: teamId, new: null });
  }, HOOK_TIMEOUT);

  it('user deactivation, reassign: one entry with assigned_to old/new at updated_at; the team stays', async () => {
    const [leaving, successor, teamId] = [await insertUser('leaving'), await insertUser('successor', 'Sam'), await insertTeam()];
    const ticketId = await insertTicket(db, fixture, { assigned_to: leaving, assigned_team_id: teamId });

    const result: any = await deactivateUserWithDisposition(leaving,
      { tickets: { action: 'reassign', assigneeId: successor }, projectTasks: { action: 'unassign' } } as any);
    expect(result.success).not.toBe(false);

    expect(await ticketRow(ticketId)).toMatchObject({ assigned_to: successor, assigned_team_id: teamId, updated_by: fixture.userId });
    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.changes.assigned_to).toMatchObject({ old: leaving, new: successor });
    expect(row.changes.assigned_team_id).toBeUndefined();
    expect(row.details).toMatchObject({ trigger: 'user_deactivation' });
  }, HOOK_TIMEOUT);

  it('user deactivation, unassign: one entry with both assigned_to and assigned_team_id at updated_at', async () => {
    const [leaving, teamId] = [await insertUser('leaving two'), await insertTeam()];
    const ticketId = await insertTicket(db, fixture, { assigned_to: leaving, assigned_team_id: teamId });

    const result: any = await deactivateUserWithDisposition(leaving,
      { tickets: { action: 'unassign' }, projectTasks: { action: 'unassign' } } as any);
    expect(result.success).not.toBe(false);

    expect(await ticketRow(ticketId)).toMatchObject({ assigned_to: null, assigned_team_id: null });
    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.changes.assigned_to).toMatchObject({ old: leaving, new: null });
    expect(row.changes.assigned_team_id).toMatchObject({ old: teamId, new: null });
  }, HOOK_TIMEOUT);
});


describe('merge of main: promotion through both promoteBundleMaster callers, one contact group entry', () => {
  const newestPerTicket = async (ticketId: string) => {
    const [ticket, rows] = [await ticketRow(ticketId), await auditRows(ticketId, { event_type: 'TICKET_BUNDLE_MEMBERSHIP_CHANGED' })];
    // Entries for this ticket's membership change, at the stamp the write left in Last Updated.
    const atStamp = rows.filter((row: any) => instant(row.occurred_at) === instant(ticket.updated_at));
    return { ticket, rows, atStamp };
  };
  const mk = async (n: number) => Promise.all(Array.from({ length: n }, () => insertTicket(db, fixture)));
  const clear = async (ids: string[]) => { await db('ticket_audit_logs').where({ tenant: tenant() }).whereIn('ticket_id', ids).del(); };

  it('promoteBundleMasterAction (caller 1): promoted, demoted and sibling tickets each get one entry at updated_at', async () => {
    const [oldMaster, promoted, sibling] = await mk(3);
    await db('tickets').where({ tenant: tenant() }).whereIn('ticket_id', [promoted, sibling]).update({ master_ticket_id: oldMaster });
    await db('ticket_bundle_settings').insert({ tenant: tenant(), master_ticket_id: oldMaster, mode: 'link_only', reopen_on_child_reply: false });
    await clear([oldMaster, promoted, sibling]);

    await promoteBundleMasterAction({ oldMasterTicketId: oldMaster, newMasterTicketId: promoted });

    for (const id of [oldMaster, promoted, sibling]) {
      const { atStamp, rows } = await newestPerTicket(id);
      expect(rows).toHaveLength(1);
      expect(atStamp).toHaveLength(1);
      expect(atStamp[0].source).toBe('ui');
    }
    expect((await auditRows(promoted))[0].details).toMatchObject({ bundle_role: 'promoted' });
    expect((await ticketRow(promoted)).master_ticket_id).toBeNull();
  }, HOOK_TIMEOUT);

  it('bundleTicketsAction promoting a child through bundleTicketsUnderRequestedMaster (caller 2): same entries, once each', async () => {
    const [oldMaster, requested, extra] = await mk(3);
    await db('tickets').where({ tenant: tenant(), ticket_id: requested }).update({ master_ticket_id: oldMaster });
    await db('ticket_bundle_settings').insert({ tenant: tenant(), master_ticket_id: oldMaster, mode: 'link_only', reopen_on_child_reply: false });
    await clear([oldMaster, requested, extra]);

    const result: any = await bundleTicketsAction({ masterTicketId: requested, childTicketIds: [oldMaster, extra], mode: 'link_only' } as any);
    expect(result.masterTicketId).toBe(requested);

    expect((await ticketRow(requested)).master_ticket_id).toBeNull();
    expect((await ticketRow(oldMaster)).master_ticket_id).toBe(requested);
    expect((await ticketRow(extra)).master_ticket_id).toBe(requested);
    for (const id of [oldMaster, requested, extra]) {
      const { atStamp, rows } = await newestPerTicket(id);
      // Exactly one membership entry at the final stamp, never a duplicate from the promote step.
      expect(atStamp).toHaveLength(1);
      expect(rows.filter((row: any) => instant(row.occurred_at) === instant(atStamp[0].occurred_at))).toHaveLength(1);
    }
    expect((await newestPerTicket(requested)).atStamp[0].details).toMatchObject({ bundle_role: 'promoted' });
    expect((await newestPerTicket(oldMaster)).atStamp[0].changes.master_ticket_id).toMatchObject({ old: null, new: requested });
  }, HOOK_TIMEOUT);

  describe.each([
    ['the MSP ticket screen save', (ticketId: string, patch: Record<string, unknown>) => updateTicketWithCache(ticketId, patch as any)],
    ['the UI updateTicket action', (ticketId: string, patch: Record<string, unknown>) => updateTicketAction(ticketId, patch as any)],
    ['the REST API update', (ticketId: string, patch: Record<string, unknown>) => new TicketService().update(ticketId, patch as any, serviceContext())],
    ['the shared ticket model update', (ticketId: string, patch: Record<string, unknown>) =>
      db.transaction((trx) => TicketModel.updateTicket(ticketId, patch as any, tenant(), trx, TEST_ACTIVITY))],
  ])('contact group change through %s', (_name, write) => {
    it('leaves exactly one entry, at updated_at, carrying the group', async () => {
      const ticketId = await insertTicket(db, fixture, { contact_group_id: null });
      const groupId = randomUUID();
      await db('client_portal_visibility_groups').insert({ tenant: tenant(), group_id: groupId, client_id: fixture.clientId, name: `R2 group ${groupId.slice(0, 8)}` });
      await db('ticket_audit_logs').where({ tenant: tenant(), ticket_id: ticketId }).del();

      await write(ticketId, { contact_group_id: groupId });

      expect((await ticketRow(ticketId)).contact_group_id).toBe(groupId);
      const row = await expectOneEntryAtStamp(ticketId);
      expect(row.changes.contact_group_id).toMatchObject({ old: null, new: groupId });
    }, HOOK_TIMEOUT);
  });
});

describe('merge of main: a UI save that moves the client records one entry with curated fields and the placement change', () => {
  it('updateTicket with a client move, location and billing profile: one entry at updated_at carrying title and placement', async () => {
    const ticketId = await insertTicket(db, fixture);
    const newClient = await insertClient('Placement client');
    const locationId = randomUUID();
    await db('client_locations').insert({ tenant: tenant(), location_id: locationId, client_id: newClient, location_name: 'Annex',
      address_line1: '3 Pine Rd', city: 'Springfield', country_code: 'US', country_name: 'United States' });
    const profile = randomUUID();
    await db('client_billing_profiles').insert({ tenant: tenant(), billing_profile_id: profile, client_id: newClient, name: 'Annex billing', is_default: true });
    await db('ticket_audit_logs').where({ tenant: tenant(), ticket_id: ticketId }).del();

    await updateTicketAction(ticketId, {
      title: `Placement ${randomUUID().slice(0, 6)}`, client_id: newClient, location_id: locationId, billing_profile_id: profile,
    } as any);

    const row = await expectOneEntryAtStamp(ticketId);
    expect(row.changes.title).toBeDefined();
    expect(row.changes.client_id).toMatchObject({ new: newClient });
    expect(row.changes.location_id).toMatchObject({ new: locationId, newLabel: 'Annex' });
    expect(row.changes.billing_profile_id).toMatchObject({ new: profile, newLabel: 'Annex billing' });
  }, HOOK_TIMEOUT);
});
