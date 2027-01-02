import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { resolveClientVisibility } from '@alga-psa/authorization/ticketRecordAuthorization';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';

const dbRef = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
/** The signed-in principal of the request being made. */
const storedObjects = vi.hoisted(() => new Set<string>());
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ({
    delete: async (path: string) => { storedObjects.delete(path); },
  }) },
}));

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

vi.mock('@alga-psa/auth/withAuth', async (original) => ({
  ...await original<typeof import('@alga-psa/auth/withAuth')>(),
  withAuth: (action: any) => (...args: any[]) => action(session.user, { tenant: dbRef.tenant }, ...args),
}));

vi.mock('../../../../packages/integrations/src/lib/telephonyAvailability', () => ({
  getTelephonyAvailability: async () => ({ enabled: true }),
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

import { withTransaction } from '@alga-psa/db';
import { authorizeTicketRecordMutation } from '@alga-psa/authorization/ticketRecordAuthorization';
import { hasPermission } from '@alga-psa/auth/rbac';
import { publishTicketUpdate } from '@alga-psa/tickets/lib/liveUpdates';
import { createTicketReadScope, readableTicketIds } from '@alga-psa/authorization/ticketReadAuthorization';
import { canReadTicket, canWriteTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { createCloseRulesFixture, insertTicket, type CloseRulesFixture } from './helpers/closeRulesFixture';
import { TicketService } from '../../lib/api/services/TicketService';
import { updateTicketWithCache } from '@alga-psa/tickets/actions/optimizedTicketActions';
import {
  addTicket, createTicketFromAsset, duplicateTicketBatch, bulkAssignTickets, bulkUpdateTicketDueDate, bulkUpdateTicketPriority,
  bulkUpdateTicketStatus, deleteTicket, deleteTickets, moveTicketsToBoard, updateTicket,
} from '@alga-psa/tickets/actions/ticketActions';
import { assignTeamToTicket, removeTeamFromTicket } from '@alga-psa/tickets/actions/teamAssignmentActions';
import { getTicketImportReferenceData } from '@alga-psa/tickets/actions/ticketImportActions';
import { createTicketRowImporter } from '../../../../packages/tickets/src/lib/recordsImport/ticketRowImporter';
import { parseTicketImportOptions } from '../../../../packages/tickets/src/lib/recordsImport/fields';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { silentTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { runWithTenant } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { StorageService } from '@alga-psa/storage/StorageService';
import * as documentPreviews from '@alga-psa/documents/lib/documentPreviewJob';

import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
import { listTelephonyLinkableTickets, linkTelephonyCallToTicket } from '../../../../packages/integrations/src/actions/integrations/telephonyActions';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { ApiTicketController } from '../../lib/api/controllers/ApiTicketController';
import { createTestApiKey } from '../e2e/utils/apiTestHelpers';
import { ApiDocumentController } from '../../lib/api/controllers/ApiDocumentController';
import { NextRequest } from 'next/server';
import * as documentSource from '../../lib/api/services/documents/resolveSource';

let db: Knex;
let migrationsDir: string | undefined;
let visible: CloseRulesFixture;
let hidden: CloseRulesFixture;
let admin: any;
let portal: any;
let teamId: string;
let roleId: string;
let assignmentId: string;
let bundleId: string;
let revisionId: string;
const service = new TicketService();

const table = (name: string, conn = db) => conn(name).where({ tenant: dbRef.tenant });
const ticketRow = (ticketId: string) => table('tickets').where({ ticket_id: ticketId }).first();
const serviceContext = (user = admin, viaPrincipalUserId?: string) =>
  ({ tenant: dbRef.tenant, userId: user.user_id, user, viaPrincipalUserId, db });
const as = <T>(user: any, fn: () => Promise<T>) => {
  session.user = user;
  return runWithTenant(dbRef.tenant, fn);
};

async function addPrincipal(user_type: 'internal' | 'client' | 'service', contact_id: string | null = null) {
  const user_id = randomUUID();
  const [user] = await db('users').insert({
    tenant: dbRef.tenant, user_id, user_type, contact_id,
    username: user_id, email: `${user_id}@example.com`, first_name: 'Test', last_name: 'Principal',
    hashed_password: '', is_inactive: false,
  }).returning('*');
  return { ...user, roles: [] };
}

async function createScope(actorId: string, { read = visible.clientId, update = visible.clientId } = {}) {
  const tenant = dbRef.tenant;
  const actorUserId = admin.user_id;
  const created = await createAuthorizationBundle(db, { tenant, name: randomUUID(), actorUserId });
  for (const [action, clientId] of Object.entries({ read, update, create: visible.clientId })) {
    await upsertBundleRule(db, {
      tenant, bundleId: created.bundleId, revisionId: created.revisionId, resourceType: 'ticket', action,
      templateKey: 'selected_clients', config: { selectedClientIds: [clientId] }, actorUserId,
    });
  }
  await publishBundleRevision(db, { tenant, ...created, actorUserId });
  await createBundleAssignment(db, {
    tenant, bundleId: created.bundleId, targetType: 'user', targetId: actorId, actorUserId,
  });
  const assignment = await table('authorization_bundle_assignments')
    .where({ bundle_id: created.bundleId, target_type: 'user', target_id: actorId }).first('assignment_id');
  return { ...created, assignmentId: assignment.assignment_id };
}

const updateScope = (conn: Knex, action: string, clientId: string) => table('authorization_bundle_rules', conn)
  .where({ revision_id: revisionId, action }).update({ config: { selectedClientIds: [clientId] } });

beforeAll(async () => {
  if (process.env.TEST_MIGRATIONS_DIR) {
    db = await createTestDbConnection({ recreate: false });
  } else {
    migrationsDir = buildMergedEeMigrationsDir();
    db = await createTestDbConnection({ databaseName: 'ticket_mutation_authorization_ee_test', migrationsDir });
  }
  dbRef.knex = db;
  admin = await db('users as u').join('user_roles as ur', function () {
    this.on('ur.tenant', 'u.tenant').andOn('ur.user_id', 'u.user_id');
  }).join('roles as r', function () {
    this.on('r.tenant', 'ur.tenant').andOn('r.role_id', 'ur.role_id');
  }).where({ 'u.user_type': 'internal', 'r.role_name': 'Admin', 'r.msp': true })
    .first('u.*', 'r.role_id');
  dbRef.tenant = admin.tenant;
  roleId = admin.role_id;
  visible = await createCloseRulesFixture(db, dbRef.tenant, admin.user_id);
  hidden = await createCloseRulesFixture(db, dbRef.tenant, admin.user_id);
  teamId = randomUUID();
  await db('teams').insert({ tenant: dbRef.tenant, team_id: teamId, team_name: 'Authorization test', manager_id: admin.user_id });
  await db('team_members').insert({ tenant: dbRef.tenant, team_id: teamId, user_id: admin.user_id });
  portal = await addPrincipal('client', visible.contactId);
  const clientRoleId = randomUUID();
  await db('roles').insert({
    tenant: dbRef.tenant, role_id: clientRoleId, role_name: clientRoleId, client: true, msp: false,
  });
  for (const action of ['update', 'delete']) {
    const permission = await table('permissions').where({ resource: 'ticket', action, client: true }).first();
    const permissionId = permission?.permission_id ?? randomUUID();
    if (!permission) {
      await db('permissions').insert({
        tenant: dbRef.tenant, permission_id: permissionId, resource: 'ticket', action, client: true, msp: false,
      });
    }
    await db('role_permissions').insert({
      tenant: dbRef.tenant, role_id: clientRoleId, permission_id: permissionId,
    });
  }
  await db('user_roles').insert({ tenant: dbRef.tenant, user_id: portal.user_id, role_id: clientRoleId });
  ({ bundleId, revisionId, assignmentId } = await createScope(admin.user_id));
}, 240_000);

afterAll(async () => {
  await db?.destroy();
  if (migrationsDir) await rm(migrationsDir, { recursive: true, force: true });
});
beforeEach(() => { vi.clearAllMocks(); });

function locked(ticketId: string, trx: Knex.Transaction, options: Partial<Parameters<typeof authorizeTicketRecordMutation>[0]> = {}) {
  return authorizeTicketRecordMutation({
    trx, tenant: dbRef.tenant, ticketId, principal: { user: admin }, action: 'update', ...options,
  });
}

/** Start the real writer while a second transaction holds its ticket or authorization row. */
async function race(change: (blocker: Knex.Transaction) => Promise<unknown>, mutate: () => Promise<unknown>) {
  const blocker = await db.transaction();
  const { rows: [{ pid }] } = await blocker.raw('select pg_backend_pid() as pid');
  let pending: Promise<unknown> | undefined;
  try {
    await change(blocker);
    pending = mutate().then(value => value, (error: unknown) => error);
    await expect.poll(async () => {
      const { rows: [{ waiting }] } = await db.raw(`
        select exists(select 1 from pg_stat_activity where ? = any(pg_blocking_pids(pid))) as waiting
      `, [pid]);
      return waiting;
    }, { timeout: 5_000 }).toBe(true);
    await blocker.commit();
    return await pending;
  } finally {
    await blocker.rollback();
    await pending;
  }
}

it('T001/T024 returns a locked in-scope row and conceals read denials', async () => {
  const inScope = await insertTicket(db, visible);
  const outOfScope = await insertTicket(db, hidden);
  await db.transaction(async trx => {
    expect((await locked(inScope, trx)).ticket_id).toBe(inScope);
    await expect(locked(outOfScope, trx)).rejects.toThrow(/Permission denied/);
    await expect(locked(outOfScope, trx, { action: 'delete', conceal: 'all' })).rejects.toThrow('Ticket not found');
    await expect(locked(outOfScope, trx, { principal: { user: portal } })).rejects.toThrow('Ticket not found');
  });
  expect(await ticketRow(outOfScope)).toBeDefined();
});

it('T002 retains the ticket, role, team, assignment, bundle and rule rows', async () => {
  const id = await insertTicket(db, visible);
  const targets = [
    ['tickets', { ticket_id: id }],
    ['user_roles', { user_id: admin.user_id, role_id: roleId }],
    ['team_members', { user_id: admin.user_id, team_id: teamId }],
    ['authorization_bundle_assignments', { assignment_id: assignmentId }],
    ['authorization_bundles', { bundle_id: bundleId }],
    ['authorization_bundle_rules', { revision_id: revisionId, action: 'read' }],
  ] as const;
  await db.transaction(async trx => {
    await locked(id, trx, { action: 'delete' });
    for (const [name, filters] of targets) {
      await expect(db.transaction(other => table(name, other).where(filters).forUpdate().noWait().first()))
        .rejects.toMatchObject({ code: '55P03' });
    }
  });
});

const mutations = {
  legacy: (id: string) => as(admin, () => updateTicket(id, { title: 'changed' })),
  cached: (id: string) => as(admin, () => updateTicketWithCache(id, { title: 'changed' })),
  status: (id: string) => as(admin, () => bulkUpdateTicketStatus([id], visible.waitingStatusId)),
  'native delete': (id: string) => as(admin, () => deleteTicket(id)),
  'REST delete': (id: string) => service.delete(id, serviceContext()),
  'REST update': (id: string) => service.update(id, { title: 'changed' }, serviceContext()),
  'native assign': (id: string) => as(admin, () => assignTeamToTicket(id, teamId)),
  'native remove': (id: string) => as(admin, () => removeTeamFromTicket(id, { mode: 'keep_all' })),
  'REST assign': (id: string) => service.assignTeam(id, { team_id: teamId }, serviceContext()),
  'REST remove': (id: string) => service.removeTeam(id, { mode: 'keep_all' }, serviceContext()),
};

it.each(Object.entries(mutations))('T002/T003/T019/T021/T023 %s waits for a concurrent ticket move', async (name, mutate) => {
  const initialTeam = name.includes('remove') ? teamId : null;
  const id = await insertTicket(db, visible, { assigned_team_id: initialTeam, assigned_to: admin.user_id });
  const before = await ticketRow(id);
  vi.mocked(publishEvent).mockClear();
  const result = await race(
    trx => table('tickets', trx).where({ ticket_id: id }).update({ client_id: hidden.clientId, contact_name_id: null }),
    () => mutate(id),
  );
  if (name.startsWith('REST')) expect(result).toMatchObject({ statusCode: 404 });
  else if (name === 'native delete') expect(result).toMatchObject({ success: false });
  else if (name === 'status') expect(result).toMatchObject({ failed: [expect.objectContaining({ ticketId: id })] });
  else expect(result).toMatchObject({ permissionError: expect.any(String) });
  expect(await ticketRow(id)).toMatchObject({
    client_id: hidden.clientId, title: before.title, status_id: before.status_id, assigned_team_id: initialTeam,
  });
  expect(await table('ticket_resources').where({ ticket_id: id })).toEqual([]);
  expect(publishEvent).not.toHaveBeenCalled();
});

it.each(['cached', 'native delete', 'REST delete'] as const)('T002/T019 %s waits for a concurrent bundle-rule change', async name => {
  const id = await insertTicket(db, visible);
  const before = await ticketRow(id);
  try {
    await race(trx => updateScope(trx, 'read', hidden.clientId), () => mutations[name](id));
    expect(await ticketRow(id)).toMatchObject({ title: before.title, updated_at: before.updated_at });
  } finally {
    await updateScope(db, 'read', visible.clientId);
  }
});

const bulkWriters = {
  move: (ids: string[]) => as(admin, () => moveTicketsToBoard(ids, visible.boardId, visible.waitingStatusId)),
  assign: (ids: string[]) => as(admin, () => bulkAssignTickets(ids, { kind: 'user', userId: admin.user_id })),
  dueDate: (ids: string[]) => as(admin, () => bulkUpdateTicketDueDate(ids, '2027-01-01T00:00:00Z')),
  status: (ids: string[]) => as(admin, () => bulkUpdateTicketStatus(ids, visible.waitingStatusId)),
  priority: (ids: string[]) => as(admin, () => bulkUpdateTicketPriority(ids, hidden.priorityId)),
};

it.each(Object.entries(bulkWriters))('T008/T020 %s denies update without read and reports mixed batch results', async (_name, write) => {
  const watchList = [{ email: 'fixture@example.com' }];
  const inScope = await insertTicket(db, visible, { attributes: { watch_list: watchList } });
  const [watcher] = await db('ticket_watchers').insert({
    tenant: dbRef.tenant, ticket_id: inScope, email: watchList[0].email,
  }).returning('*');
  const outOfScope = await insertTicket(db, hidden, { board_id: visible.boardId, status_id: visible.openStatusId });
  const before = await ticketRow(outOfScope);
  await updateScope(db, 'update', hidden.clientId);
  try {
    const result = await write([outOfScope]);
    expect(result.failed.map(({ ticketId }) => ticketId)).toEqual([outOfScope]);
    expect(await ticketRow(outOfScope)).toEqual(before);
  } finally {
    await updateScope(db, 'update', visible.clientId);
  }
  const result = await write([outOfScope, inScope]);
  expect(result.failed.map(({ ticketId }) => ticketId)).toEqual([outOfScope]);
  expect('movedIds' in result ? result.movedIds : result.updatedIds).toEqual([inScope]);
  expect(await ticketRow(outOfScope)).toEqual(before);
  expect((await ticketRow(inScope)).attributes.watch_list).toEqual(watchList);
  expect(await table('ticket_watchers').where({ ticket_id: inScope })).toEqual([watcher]);
});

it('T015/T020 refuses cached updates and comment attachments with update but no read', async () => {
  const id = await insertTicket(db, visible);
  const before = await ticketRow(id);
  await updateScope(db, 'read', hidden.clientId);
  try {
    expect(await mutations.cached(id)).toMatchObject({ permissionError: expect.any(String) });
    expect(await canReadTicket(db, dbRef.tenant, admin.user_id, id)).toBe(false);
    expect(await canWriteTicket(db, dbRef.tenant, admin.user_id, id)).toBe(false);
    await expect(service.uploadTicketDocument(
      id, new File(['example'], 'draft.txt', { type: 'text/plain' }), serviceContext(), { commentAttachmentDraft: true },
    )).rejects.toMatchObject({ statusCode: 404 });
    expect(await table('ticket_comment_attachments').where({ ticket_id: id })).toEqual([]);
    expect(await ticketRow(id)).toEqual(before);
  } finally {
    await updateScope(db, 'read', visible.clientId);
  }
  expect(await canReadTicket(db, dbRef.tenant, admin.user_id, id)).toBe(true);
  expect(await canWriteTicket(db, dbRef.tenant, admin.user_id, id)).toBe(true);
});

const createBody = (fixture: CloseRulesFixture) => ({
  title: 'Authorization test ticket', client_id: fixture.clientId, contact_name_id: fixture.contactId,
  board_id: fixture.boardId, status_id: fixture.openStatusId, priority_id: fixture.priorityId,
});

it('T004 refuses out-of-scope candidates for the effective principal', async () => {
  const count = async () => (await table('tickets').count('* as n').first())?.n;
  const before = await count();
  await expect(service.create(createBody(hidden), serviceContext())).rejects.toMatchObject({ statusCode: 403 });
  expect(await count()).toBe(before);
  const created = await service.create({
    ...createBody(visible), attributes: { watch_list: [{ email: 'fixture@example.com' }] },
  }, serviceContext());
  const row = await ticketRow(created.ticket_id!);
  expect(row.client_id).toBe(visible.clientId);
  expect(row.attributes ?? {}).not.toHaveProperty('watch_list');
});

it('T004 intersects the acting service principal scope', async () => {
  const acting = await addPrincipal('service');
  await db('user_roles').insert({ tenant: dbRef.tenant, user_id: acting.user_id, role_id: roleId });
  await createScope(acting.user_id);
  const count = async () => (await table('tickets').count('* as n').first())?.n;
  const before = await count();
  await table('authorization_bundle_assignments').where({ assignment_id: assignmentId }).update({ status: 'disabled' });
  try {
    await expect(service.create(createBody(hidden), serviceContext(admin, acting.user_id))).rejects.toMatchObject({ statusCode: 403 });
    expect(await count()).toBe(before);
    const created = await service.create(createBody(visible), serviceContext(admin, acting.user_id));
    expect(await ticketRow(created.ticket_id!)).toMatchObject({ client_id: visible.clientId, entered_via_principal_id: acting.user_id });
  } finally {
    await table('authorization_bundle_assignments').where({ assignment_id: assignmentId }).update({ status: 'active' });
  }
});

it('T005 rejects inapplicable and invalid close attribution and accepts a genuine backfill', async () => {
  const enteredAt = '2025-01-01T00:00:00.000Z';
  const id = await insertTicket(db, visible, { entered_at: enteredAt });
  const before = await ticketRow(id);
  const closeAt = '2025-02-01T00:00:00.000Z';
  for (const data of [
    { status_id: visible.openStatusId, closed_at: closeAt },
    { status_id: visible.waitingStatusId, closed_by: admin.user_id },
    { status_id: visible.closedStatusId, closed_by: randomUUID() },
    { status_id: visible.closedStatusId, closed_at: '2024-01-01T00:00:00Z' },
    { status_id: visible.closedStatusId, closed_at: '2099-01-01T00:00:00Z' },
  ]) {
    await expect(service.updateStatus(id, data, serviceContext())).rejects.toMatchObject({ statusCode: 400 });
    expect(await ticketRow(id)).toEqual(before);
  }
  await expect(service.updateStatus(id, {
    status_id: visible.closedStatusId, closed_at: closeAt, closed_by: admin.user_id,
  }, serviceContext(portal))).rejects.toMatchObject({ statusCode: 400 });
  expect(await ticketRow(id)).toEqual(before);
  await service.updateStatus(id, { status_id: visible.closedStatusId, closed_at: closeAt, closed_by: admin.user_id }, serviceContext());
  const closed = await ticketRow(id);
  expect(closed.closed_at.toISOString()).toBe(closeAt);
  expect(closed.closed_by).toBe(admin.user_id);
  await expect(service.updateStatus(id, { status_id: visible.closedStatusId, closed_by: admin.user_id }, serviceContext()))
    .rejects.toMatchObject({ statusCode: 400 });
  expect(await ticketRow(id)).toEqual(closed);
  const anotherClosed = randomUUID();
  await db('statuses').insert({
    tenant: dbRef.tenant, status_id: anotherClosed, board_id: visible.boardId,
    name: 'Another closed status', status_type: 'ticket', is_closed: true, order_number: 11,
  });
  await expect(service.updateStatus(id, { status_id: anotherClosed, closed_by: admin.user_id }, serviceContext()))
    .rejects.toMatchObject({ statusCode: 400 });
  expect(await ticketRow(id)).toEqual(closed);
});

it('T006/T007/T022 generic updates reject owned columns and preserve the watch list', async () => {
  const watchList = [{ contact_id: visible.contactId, email: 'fixture@example.com' }];
  const id = await insertTicket(db, visible, { attributes: { watch_list: watchList } });
  const [watcher] = await db('ticket_watchers').insert({
    tenant: dbRef.tenant, ticket_id: id, email: watchList[0].email, entity_type: 'contact', entity_id: visible.contactId,
  }).returning('*');
  const sources = [
    (data: any) => as(admin, () => updateTicket(id, data)),
    (data: any) => as(admin, () => updateTicketWithCache(id, data)),
    (data: any) => service.update(id, data, serviceContext()),
  ];
  const before = await ticketRow(id);
  const forged = {
    master_ticket_id: await insertTicket(db, visible), closed_at: '2025-03-01T00:00:00Z', closed_by: admin.user_id,
    source: 'api_import', ticket_origin: 'API', email_metadata: { sender: 'fixture@example.com' },
    assigned_team_id: teamId, escalated: true, escalated_by: admin.user_id, escalated_at: '2025-03-01T00:00:00Z',
    escalation_level: 2,
  };
  for (const write of sources) {
    const denial = await write(forged).catch(error => error);
    expect(denial).toMatchObject(expect.any(Object));
    expect(denial).not.toHaveProperty('ticket_id');
    expect(await ticketRow(id)).toEqual(before);
    await write({ attributes: { watch_list: [], description: 'changed' } });
    expect((await ticketRow(id)).attributes).toMatchObject({ watch_list: watchList, description: 'changed' });
    expect(await table('ticket_watchers').where({ ticket_id: id })).toEqual([watcher]);
    await table('tickets').where({ ticket_id: id }).update({
      attributes: before.attributes, updated_by: before.updated_by, updated_at: before.updated_at,
    });
  }
});

it('T009/T010 blocks portal import and add actions before processing data', async () => {
  const count = async () => (await table('tickets').count('* as n').first())?.n;
  const before = await count();
  const getter = vi.fn(() => { throw new Error('Unexpected input read'); });
  expect(await as(portal, () => addTicket({ get: getter } as unknown as FormData))).toMatchObject({ permissionError: expect.any(String) });
  expect(getter).not.toHaveBeenCalled();
  await expect(as(portal, () => getTicketImportReferenceData())).rejects.toThrow(/Permission denied/);
  const form = new FormData();
  Object.entries(createBody(hidden)).forEach(([key, value]) => form.set(key, value));
  expect(await as(admin, () => addTicket(form))).toMatchObject({ permissionError: expect.any(String) });
  expect(await count()).toBe(before);
});

it('T013 model insertion waits on a moving contact and refuses its previous client', async () => {
  const ticketCount = async () => (await table('tickets').count('* as n').first())?.n;
  const before = await ticketCount();
  try {
    const result = await race(
      trx => table('contacts', trx).where({ contact_name_id: visible.contactId }).update({ client_id: hidden.clientId }),
      () => db.transaction(trx => TicketModel.createTicket(
        { ...createBody(visible), contact_id: visible.contactId, entered_by: admin.user_id },
        dbRef.tenant, trx, {}, silentTicketCreation('test contact race'),
      )),
    );
    expect(result).toBeInstanceOf(Error);
    expect(String(result)).toMatch(/Contact does not belong/);
    expect(await ticketCount()).toBe(before);
  } finally {
    await table('contacts').where({ contact_name_id: visible.contactId }).update({ client_id: visible.clientId });
  }
});

it('T017 overlapping status batches complete in both orders', async () => {
  const ids = [await insertTicket(db, visible), await insertTicket(db, visible)];
  const results = await Promise.all([bulkWriters.status(ids), bulkWriters.status([...ids].reverse())]);
  for (const result of results) expect(result.failed).toEqual([]);
  for (const id of ids) expect((await ticketRow(id)).status_id).toBe(visible.waitingStatusId);
});

it('T024 delete independently requires RBAC and keeps mixed batch successes', async () => {
  const id = await insertTicket(db, visible);
  const actor = await addPrincipal('internal');
  await grantUserPermissions(db, dbRef.tenant, actor.user_id, [
    { resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'update' },
  ]);
  await db.transaction(async trx => {
    await expect(locked(id, trx, { action: 'delete', principal: { user: actor } })).rejects.toThrow(/Cannot delete ticket/);
    await expect(locked(id, trx, { action: 'delete', principal: { user: actor }, conceal: 'all' })).rejects.toThrow('Ticket not found');
  });
  vi.mocked(publishEvent).mockClear();
  await expect(service.delete(id, serviceContext(actor))).rejects.toMatchObject({ statusCode: 403 });
  expect(await as(actor, () => deleteTicket(id))).toMatchObject({ success: false });
  expect(await as(actor, () => deleteTickets([id]))).toMatchObject({
    deletedIds: [], failed: [expect.objectContaining({ ticketId: id })],
  });
  expect(publishEvent).not.toHaveBeenCalled();
  expect(await ticketRow(id)).toBeDefined();
  const hiddenId = await insertTicket(db, hidden);
  const missingId = randomUUID();
  for (const command of [deleteTicket, updateTicket, updateTicketWithCache]) {
    const attempt = (ticketId: string) => as(portal, () => (command as any)(ticketId, { title: 'not applied' }));
    expect(await attempt(hiddenId)).toEqual(await attempt(missingId));
  }
  const result = await as(admin, () => deleteTickets([hiddenId, id]));
  expect(result.deletedIds).toEqual([id]);
  expect(result.failed.map(({ ticketId }) => ticketId)).toEqual([hiddenId]);
  expect(await ticketRow(id)).toBeUndefined();
  expect(await ticketRow(hiddenId)).toBeDefined();
});

it('T010 the background importer admits in-scope rows silently and rejects other clients and contacts', async () => {
  const importer = createTicketRowImporter(parseTicketImportOptions({ boardId: visible.boardId }));
  const importRow = (user: any, row: Record<string, unknown>) => db.transaction(trx =>
    importer.importRow({ trx, tenant: dbRef.tenant, user } as Parameters<typeof importer.importRow>[0], {
      title: 'Imported authorization check', priority_id: visible.priorityId,
      entered_at: '2025-01-01T00:00:00Z', ...row,
    }),
  );
  const count = async () => (await table('tickets').count('* as n').first())?.n;
  const before = await count();
  await expect(importRow(portal, { client_id: visible.clientId })).rejects.toThrow(/Permission denied/);
  await expect(importRow(admin, { client_id: hidden.clientId })).rejects.toThrow(/Permission denied/);
  expect(await count()).toBe(before);
  const imported = await importRow(admin, { client_id: visible.clientId, contact_id: visible.contactId });
  expect(imported.outcome).toBe('created');
  expect(await ticketRow(imported.recordId!)).toMatchObject({ source: 'csv_import', contact_name_id: visible.contactId });
  expect(publishEvent).not.toHaveBeenCalled();
  const tenant = dbRef.tenant;
  const actorUserId = admin.user_id;
  const contactBundle = await createAuthorizationBundle(db, { tenant, name: randomUUID(), actorUserId });
  await upsertBundleRule(db, {
    tenant, ...contactBundle, actorUserId, resourceType: 'contact', action: 'read', templateKey: 'selected_clients',
    config: { selectedClientIds: [hidden.clientId] },
  });
  await publishBundleRevision(db, { tenant, ...contactBundle, actorUserId });
  await createBundleAssignment(db, {
    tenant, bundleId: contactBundle.bundleId, targetType: 'user', targetId: actorUserId, actorUserId,
  });
  try {
    await expect(importRow(admin, { client_id: visible.clientId, contact_id: visible.contactId }))
      .rejects.toThrow(/permission/i);
    expect(Number(await count())).toBe(Number(before) + 1);
  } finally {
    await table('authorization_bundle_assignments').where({ bundle_id: contactBundle.bundleId }).delete();
  }
});

it('T013 batch duplication refuses the moved contact after advisory preflight', async () => {
  const source = await insertTicket(db, visible);
  const movedTitle = `Moved contact copy ${randomUUID()}`;
  const result = await race(
    trx => table('contacts', trx).where({ contact_name_id: visible.contactId }).update({ client_id: hidden.clientId }),
    () => as(admin, () => duplicateTicketBatch(source, [
      { key: 'no-contact', contactId: null, title: 'In-scope copy' },
      { key: 'moved-contact', contactId: visible.contactId, title: movedTitle },
    ], { copyChecklist: false })),
  ).finally(() => table('contacts').where({ contact_name_id: visible.contactId }).update({ client_id: visible.clientId }));
  expect(result).toMatchObject({
    created: [expect.objectContaining({ key: 'no-contact' })],
    failed: [expect.objectContaining({ key: 'moved-contact' })],
  });
  expect(await table('tickets').where({ title: movedTitle })).toEqual([]);
  const creationEvents = vi.mocked(publishWorkflowEvent).mock.calls
    .map(([event]) => event).filter(event => event.eventType === 'TICKET_CREATED');
  expect(creationEvents).toHaveLength(1);
  expect(creationEvents[0]?.payload).toMatchObject({
    ticketId: (result as { created: Array<{ ticketId: string }> }).created[0].ticketId,
  });
});

it('T002 retains portal contact and group state while a ticket is authorized', async () => {
  const id = await insertTicket(db, visible);
  const groupId = randomUUID();
  await db('client_portal_visibility_groups').insert({
    tenant: dbRef.tenant, group_id: groupId, client_id: visible.clientId, name: 'Authorization test', ticket_scope: 'contact',
  });
  await db('client_portal_visibility_group_boards').insert({
    tenant: dbRef.tenant, group_id: groupId, board_id: visible.boardId,
  });
  await table('client_portal_visibility_group_contacts').insert({
    tenant: dbRef.tenant, contact_name_id: visible.contactId, group_id: groupId,
  });
  try {
    const otherContactTicket = await insertTicket(db, visible, { contact_name_id: null });
    const portalScope = await createTicketReadScope(db, dbRef.tenant, portal);
    expect(await readableTicketIds(db, portalScope, [id, otherContactTicket])).toEqual(new Set([id]));
    await db.transaction(async trx => {
      expect((await locked(id, trx, { principal: { user: portal }, action: 'delete' })).ticket_id).toBe(id);
      for (const [name, filters] of [
        ['contacts', { contact_name_id: visible.contactId }],
        ['boards', { board_id: visible.boardId }],
        ['client_portal_visibility_groups', { group_id: groupId }],
        ['client_portal_visibility_group_boards', { group_id: groupId }],
        ['client_portal_visibility_group_contacts', { group_id: groupId }],
      ] as const) {
        await expect(db.transaction(other => table(name, other).where(filters).forUpdate().noWait().first()))
          .rejects.toMatchObject({ code: '55P03' });
      }
    });
    const cache = new RequestLocalAuthorizationCache();
    const cached = await resolveClientVisibility(db, dbRef.tenant, portal, cache);
    expect(cached?.visibleBoardIds).toContain(visible.boardId);
    const denied = await race(
      trx => table('client_portal_visibility_group_boards', trx).where({ group_id: groupId }).delete(),
      () => canWriteTicket(db, dbRef.tenant, portal.user_id, id),
    );
    expect(denied).toBe(false);
    expect(await resolveClientVisibility(db, dbRef.tenant, portal, cache)).toBe(cached);
    for (const mutate of [
      () => as(portal, () => deleteTicket(id)),
      () => runWithTenant(dbRef.tenant, () => service.delete(id, serviceContext(portal))),
    ]) {
      await db('client_portal_visibility_group_boards').insert({
        tenant: dbRef.tenant, group_id: groupId, board_id: visible.boardId,
      });
      const refused = await race(
        trx => table('client_portal_visibility_group_boards', trx).where({ group_id: groupId }).delete(),
        mutate,
      );
      expect(refused).toMatchObject(refused instanceof Error ? { statusCode: 404 } : { success: false });
      expect(await ticketRow(id)).toBeDefined();
    }
  } finally {
    await table('client_portal_visibility_group_contacts').where({ group_id: groupId }).delete();
  }
});

it('T011/T012 picker and link require call access, ticket scope and interaction mutation permission', async () => {
  const tenant = dbRef.tenant;
  const reader = await addPrincipal('internal');
  const noCallAccess = await addPrincipal('internal');
  const basePermissions = [
    { resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'update' },
    { resource: 'client', action: 'read' }, { resource: 'contact', action: 'read' },
  ];
  await grantUserPermissions(db, tenant, reader.user_id, [...basePermissions, { resource: 'interaction', action: 'read' }]);
  await grantUserPermissions(db, tenant, noCallAccess.user_id, [...basePermissions, { resource: 'interaction', action: 'create' }]);
  const interactionId = randomUUID();
  const callRecordId = randomUUID();
  const interactionType = await db('system_interaction_types').first('type_id');
  await db('interactions').insert({
    tenant, interaction_id: interactionId, user_id: admin.user_id, type_id: interactionType.type_id,
    client_id: visible.clientId, contact_name_id: visible.contactId,
  });
  await db('telephony_call_records').insert({
    tenant, call_record_id: callRecordId, provider: 'teams', provider_call_id: callRecordId,
    direction: 'inbound', interaction_id: interactionId, matched_client_id: visible.clientId,
    matched_contact_id: visible.contactId, auto_ticket_state: 'deferred',
  });

  const id = await insertTicket(db, visible, { title: 'Visible link target' });
  const deniedId = await insertTicket(db, visible, { board_id: hidden.boardId, status_id: hidden.openStatusId, title: 'Hidden link target' });
  const narrowed = await createScope(reader.user_id);
  const restrictBoard = () => table('authorization_bundle_rules').where({ revision_id: narrowed.revisionId, action: 'read' })
    .update({ template_key: 'selected_boards', config: { selectedBoardIds: [visible.boardId] } });
  await restrictBoard();
  const list = (user: any) => as(user, () => listTelephonyLinkableTickets({ callRecordId }));
  const link = (user: any, ticketId: string) => as(user, () => linkTelephonyCallToTicket({ callRecordId, ticketId }));

  const found = await list(reader);
  expect(found.success).toBe(true);
  expect(found.tickets.map(row => row.ticketId)).toContain(id);
  expect(found.tickets.map(row => row.ticketId)).not.toContain(deniedId);
  await table('tickets').where({ ticket_id: id }).update({ assigned_team_id: teamId, assigned_to: admin.user_id });
  await db('team_members').insert({ tenant, team_id: teamId, user_id: reader.user_id });
  await table('authorization_bundle_rules').where({ revision_id: narrowed.revisionId, action: 'read' })
    .update({ template_key: 'same_team', config: {} });
  const teamMatches = (await list(reader)).tickets.map(row => row.ticketId);
  expect(teamMatches).toContain(id);
  expect(teamMatches).not.toContain(deniedId);
  await restrictBoard();
  expect(await list(noCallAccess)).toMatchObject({ success: false, tickets: [] });
  expect(await list(portal)).toMatchObject({ success: false, tickets: [] });
  expect(await link(reader, id)).toMatchObject({ success: false });
  expect(await link(noCallAccess, id)).toMatchObject({ success: false });
  expect(await link(portal, id)).toMatchObject({ success: false });
  await grantUserPermissions(db, tenant, reader.user_id, [{ resource: 'interaction', action: 'create' }]);
  expect(await link(reader, deniedId)).toMatchObject({ success: false });

  const records = () => table('telephony_call_records').where({ call_record_id: callRecordId }).first();
  const interactions = () => table('interactions').where({ interaction_id: interactionId }).first();
  expect(await records()).toMatchObject({ ticket_id: null, auto_ticket_state: 'deferred' });
  expect(await interactions()).toMatchObject({ ticket_id: null });
  // Force only the second write to fail in PostgreSQL. The interaction write must roll back.
  await db.raw("alter table telephony_call_records add constraint test_link_rollback check (auto_ticket_state <> 'skipped') not valid");
  try {
    await expect(link(reader, id)).rejects.toMatchObject({ code: '23514' });
    expect(await interactions()).toMatchObject({ ticket_id: null });
    expect(await records()).toMatchObject({ ticket_id: null, auto_ticket_state: 'deferred' });
  } finally {
    await db.raw('alter table telephony_call_records drop constraint test_link_rollback');
  }
  expect(await link(reader, id)).toMatchObject({ success: true });
  expect(await records()).toMatchObject({ ticket_id: id, auto_ticket_state: 'skipped' });
  expect(await interactions()).toMatchObject({ ticket_id: id });
});

it('T014 document attach adapters deny update scope before resolving the URL', async () => {
  const tenant = dbRef.tenant;
  const ticketId = await insertTicket(db, visible);
  const phaseId = randomUUID();
  const projectId = randomUUID();
  const wbsCode = projectId.slice(0, 8);
  const taskId = randomUUID();
  const [asset] = await insertTestAssets(db, {
    tenant, asset_tag: randomUUID(), asset_type: 'workstation', client_id: visible.clientId,
    name: 'Document target', status: 'active',
  });
  const projectStatus = await table('statuses').where({ status_type: 'project' }).first('status_id');
  await db('projects').insert({
    tenant, project_id: projectId, project_name: 'Document target', client_id: visible.clientId,
    status: projectStatus.status_id, project_number: wbsCode, wbs_code: wbsCode,
  });
  await db('project_phases').insert({
    tenant, project_id: projectId, phase_id: phaseId, phase_name: 'Document phase', status: 'open', order_number: 1, wbs_code: `${wbsCode}.1`,
  });
  await db('project_tasks').insert({
    tenant, phase_id: phaseId, task_id: taskId, task_name: 'Document task', wbs_code: `${wbsCode}.1.1`,
  });
  const targets = [['ticket', ticketId], ['project_task', taskId], ['asset', asset.asset_id]] as const;
  const controller = new ApiDocumentController();
  const jwt = serviceContext();
  vi.spyOn(controller as any, 'authenticate').mockImplementation(async (req: any) => Object.assign(req, { context: jwt }));
  const resolve = vi.spyOn(documentSource, 'resolveSource').mockRejectedValue(new Error('unexpected URL resolution'));
  const deniedStore = vi.spyOn(StorageService, 'uploadFile').mockRejectedValue(new Error('unexpected storage write'));
  const extraBundle = await createAuthorizationBundle(db, { tenant, name: randomUUID(), actorUserId: admin.user_id });
  for (const resourceType of ['asset', 'project']) {
    await upsertBundleRule(db, {
      tenant, ...extraBundle, resourceType, action: 'update', templateKey: 'selected_clients',
      config: { selectedClientIds: [hidden.clientId] }, actorUserId: admin.user_id,
    });
  }
  await publishBundleRevision(db, { tenant, ...extraBundle, actorUserId: admin.user_id });
  await createBundleAssignment(db, { tenant, bundleId: extraBundle.bundleId, targetType: 'user', targetId: admin.user_id, actorUserId: admin.user_id });
  const documentsBefore = await table('documents').count('* as n').first();
  await updateScope(db, 'update', hidden.clientId);
  try {
    for (const [type, id] of targets) {
      const response = await controller.attach()(new NextRequest('http://example.test/api/v1/documents', {
        method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '300' },
        body: JSON.stringify({
          entity_type: type, entity_id: id, source: { type: 'url', url: 'https://example.test/private.pdf' },
        }),
      }));
      const payload = await response.json();
      expect(response.status).toBe(403);
      expect(payload.error.message).toMatch(/Permission denied/);
      expect(await table('document_associations').where({ entity_id: id })).toEqual([]);
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(deniedStore).not.toHaveBeenCalled();
    expect(await table('documents').count('* as n').first()).toEqual(documentsBefore);
  } finally {
    resolve.mockRestore();
    deniedStore.mockRestore();
    await updateScope(db, 'update', visible.clientId);
    await table('authorization_bundle_assignments').where({ bundle_id: extraBundle.bundleId }).delete();
  }
  const previews = vi.spyOn(documentPreviews, 'scheduleDocumentPreviews').mockResolvedValue(undefined);
  const store = vi.spyOn(StorageService, 'uploadFile').mockImplementation(async () => {
    const fileId = randomUUID();
    const [file] = await db('external_files').insert({
      tenant, file_id: fileId, file_name: 'fixture.txt', original_name: 'fixture.txt',
      mime_type: 'text/plain', file_size: 1, storage_path: `fixture/${fileId}`, uploaded_by_id: admin.user_id,
    }).returning('*');
    return file;
  });
  try {
    for (const [type, id] of targets) {
      const response = await controller.attach()(new NextRequest('http://example.test/api/v1/documents', {
        method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '300' },
        body: JSON.stringify({
          entity_type: type, entity_id: id, source: { type: 'base64', content: 'eA==' },
          file_name: 'fixture.txt', mime_type: 'text/plain',
        }),
      }));
      expect(response.status, JSON.stringify(await response.json())).toBe(201);
      expect(await table('document_associations').where({ entity_type: type, entity_id: id })).toHaveLength(1);
    }
  } finally {
    previews.mockRestore();
    store.mockRestore();
  }
});

it('T002 a delete waiting on a revoked role membership preserves the ticket', async () => {
  const id = await insertTicket(db, visible);
  const user = await addPrincipal('internal');
  const tenant = dbRef.tenant;
  const memberRole = await grantUserPermissions(db, tenant, user.user_id, [
    { resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'delete' },
  ]);
  const denial = await race(
    trx => table('user_roles', trx).where({ user_id: user.user_id, role_id: memberRole }).delete(),
    () => service.delete(id, serviceContext(user)),
  );
  expect(denial).toMatchObject({ statusCode: 403 });
  expect(await ticketRow(id)).toBeDefined();
});

it('T002 a delete waiting on a revoked team membership reevaluates same-team scope', async () => {
  const id = await insertTicket(db, visible, { assigned_team_id: teamId, assigned_to: admin.user_id });
  const member = { team_id: teamId, user_id: admin.user_id };
  await table('authorization_bundle_rules').where({ revision_id: revisionId, action: 'read' })
    .update({ template_key: 'same_team', config: {} });
  try {
    const deny = await race(
      trx => table('team_members', trx).where(member).delete(),
      () => as(admin, () => deleteTicket(id)),
    );
    expect(deny).toMatchObject({ success: false });
    expect(await ticketRow(id)).toBeDefined();
  } finally {
    await db('team_members').insert({ tenant: dbRef.tenant, ...member }).onConflict().ignore();
    await table('authorization_bundle_rules').where({ revision_id: revisionId, action: 'read' })
      .update({ template_key: 'selected_clients', config: { selectedClientIds: [visible.clientId] } });
  }
});

it('T002 a delete waiting on retargeted bundle policy uses the new scope', async () => {
  const id = await insertTicket(db, visible);
  const alternative = await createAuthorizationBundle(db, {
    tenant: dbRef.tenant, name: randomUUID(), actorUserId: admin.user_id,
  });
  const common = { tenant: dbRef.tenant, ...alternative, actorUserId: admin.user_id };
  await upsertBundleRule(db, {
    ...common, resourceType: 'ticket', action: 'read', templateKey: 'selected_clients',
    config: { selectedClientIds: [hidden.clientId] },
  });
  await publishBundleRevision(db, common);
  try {
    const deny = await race(
      trx => table('authorization_bundle_assignments', trx).where({ assignment_id: assignmentId })
        .update({ bundle_id: alternative.bundleId }),
      () => runWithTenant(dbRef.tenant, () => service.delete(id, serviceContext())),
    );
    expect(deny).toMatchObject({ statusCode: 404 });
    expect(await ticketRow(id)).toBeDefined();
  } finally {
    await table('authorization_bundle_assignments').where({ assignment_id: assignmentId }).update({ bundle_id: bundleId });
  }
});

it('T009/T010 candidate board scope applies to FormData and CSV before resolving other references', async () => {
  await table('authorization_bundle_rules').where({ revision_id: revisionId, action: 'read' })
    .update({ template_key: 'selected_boards', config: { selectedBoardIds: [visible.boardId] } });
  try {
    const body = { ...createBody(hidden), client_id: visible.clientId, contact_name_id: visible.contactId };
    const form = new FormData();
    Object.entries(body).forEach(([key, value]) => form.set(key, value));
    expect(await as(admin, () => addTicket(form))).toMatchObject({ permissionError: expect.any(String) });
    const importer = createTicketRowImporter(parseTicketImportOptions({ boardId: hidden.boardId }));
    await expect(db.transaction(trx => importer.importRow({
      trx, tenant: dbRef.tenant, user: admin,
    } as Parameters<typeof importer.importRow>[0], body))).rejects.toThrow(/Permission denied/);
  } finally {
    await table('authorization_bundle_rules').where({ revision_id: revisionId, action: 'read' })
      .update({ template_key: 'selected_clients', config: { selectedClientIds: [visible.clientId] } });
  }
});

it('T019 a bulk close rejects a concurrently hidden ticket before inserting its resolution', async () => {
  const moved = await insertTicket(db, visible);
  const stays = await insertTicket(db, visible);
  const statements: string[] = [];
  const collect = ({ sql }: { sql: string }) => statements.push(sql);
  db.on('query', collect);
  const result = await race(
    trx => table('tickets', trx).where({ ticket_id: moved }).update({ client_id: hidden.clientId, contact_name_id: null }),
    () => as(admin, () => bulkUpdateTicketStatus([moved, stays], visible.closedStatusId, {
      resolutionComment: { text: 'Verified resolution' },
    })),
  ).finally(() => db.removeListener('query', collect));
  expect(statements.filter(statement => /select \* from "tickets".*for update/i.test(statement))).toHaveLength(2);
  expect(result).toMatchObject({ updatedIds: [stays], failed: [expect.objectContaining({ ticketId: moved })] });
  expect((await ticketRow(moved)).status_id).toBe(visible.openStatusId);
  expect(await table('comments').where({ ticket_id: moved })).toEqual([]);
  expect(await ticketRow(stays)).toMatchObject({ status_id: visible.closedStatusId, response_state: null });
  expect(await table('comments').where({ ticket_id: stays, is_resolution: true })).toHaveLength(1);
});

it('T022 bulk wrappers reject server-owned data passed through their options', async () => {
  const id = await insertTicket(db, visible, { attributes: { watch_list: [{ email: 'fixture@example.com' }] } });
  const before = await ticketRow(id);
  const forged = {
    master_ticket_id: randomUUID(), closed_at: '2025-03-01T00:00:00Z', closed_by: admin.user_id,
    source: 'api_import', ticket_origin: 'API', email_metadata: { sender: 'fixture@example.com' },
    assigned_team_id: teamId, escalated: true, escalated_by: admin.user_id, escalation_level: 2,
    attributes: { watch_list: [] },
  };
  const commands = [
    () => moveTicketsToBoard([id], visible.boardId, visible.waitingStatusId, forged as any),
    () => bulkAssignTickets([id], { kind: 'user', userId: admin.user_id }, forged as any),
    () => bulkUpdateTicketDueDate([id], null, forged as any),
    () => bulkUpdateTicketStatus([id], visible.waitingStatusId, forged as any),
    () => bulkUpdateTicketPriority([id], visible.priorityId, forged as any),
  ];
  for (const command of commands) {
    await expect(as(admin, command)).rejects.toThrow(/Unsupported ticket update option/);
    expect(await ticketRow(id)).toEqual(before);
    expect(await table('ticket_watchers').where({ ticket_id: id })).toEqual([]);
  }
});

function ticketRequest(path: string, method: string, apiKey: string, body?: Record<string, unknown>) {
  return new NextRequest(`http://example.test/api/v1/tickets${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'x-tenant-id': dbRef.tenant },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

it('T004 REST POST applies API-key portfolio scope to the candidate', async () => {
  const tenant = dbRef.tenant;
  const user = await addPrincipal('internal');
  await db('user_roles').insert({ tenant, user_id: user.user_id, role_id: roleId });
  await db('user_client_portfolios').insert({ tenant, user_id: user.user_id, client_id: visible.clientId });
  const key = await createTestApiKey(db, user.user_id, tenant);
  const bundle = await createAuthorizationBundle(db, { tenant, name: randomUUID(), actorUserId: admin.user_id });
  await upsertBundleRule(db, {
    tenant, ...bundle, resourceType: 'ticket', action: 'read', templateKey: 'client_portfolio',
    config: {}, actorUserId: admin.user_id,
  });
  await publishBundleRevision(db, { tenant, ...bundle, actorUserId: admin.user_id });
  await createBundleAssignment(db, {
    tenant, bundleId: bundle.bundleId, targetType: 'api_key', targetId: key.api_key_id, actorUserId: admin.user_id,
  });
  const controller = new ApiTicketController();
  const before = await table('tickets').count('* as n').first();
  const rejected = await controller.create()(ticketRequest('', 'POST', key.api_key, createBody(hidden)));
  expect(rejected.status).toBe(403);
  expect(await table('tickets').count('* as n').first()).toEqual(before);
  const accepted = await controller.create()(ticketRequest('', 'POST', key.api_key, createBody(visible)));
  expect(accepted.status).toBe(201);
});

it('T005/T016 REST update, status, assignment and delete enforce the record gate', async () => {
  const id = await insertTicket(db, visible, { entered_at: '2025-01-01T00:00:00Z' });
  const before = await ticketRow(id);
  const controller = new ApiTicketController();
  const key = await createTestApiKey(db, admin.user_id, dbRef.tenant);
  await updateScope(db, 'update', hidden.clientId);
  try {
    const denials = await Promise.all([
      controller.update()(ticketRequest(`/${id}`, 'PUT', key.api_key, { title: 'Hidden update' })),
      controller.updateStatus()(ticketRequest(`/${id}/status`, 'PUT', key.api_key, { status_id: visible.waitingStatusId })),
      controller.updateAssignment()(ticketRequest(`/${id}/assignment`, 'PUT', key.api_key, { assigned_to: admin.user_id })),
      controller.delete()(ticketRequest(`/${id}`, 'DELETE', key.api_key)),
    ]);
    for (const response of denials) expect(response.status).toBe(403);
    expect(await ticketRow(id)).toEqual(before);
  } finally {
    await updateScope(db, 'update', visible.clientId);
  }
  const close = await controller.updateStatus()(ticketRequest(`/${id}/status`, 'PUT', key.api_key, {
    status_id: visible.openStatusId, closed_at: '2025-02-01T00:00:00Z', closed_by: admin.user_id,
  }));
  expect(close.status).toBe(400);
  expect(await ticketRow(id)).toEqual(before);
  const updated = await controller.update()(ticketRequest(`/${id}`, 'PUT', key.api_key, { title: 'Authorized edit' }));
  expect(updated.status).toBe(200);
  expect((await ticketRow(id)).title).toBe('Authorized edit');

  const status = await controller.updateStatus()(ticketRequest(`/${id}/status`, 'PUT', key.api_key, {
    status_id: visible.waitingStatusId, reason: 'Waiting for a response',
  }));
  expect(status.status).toBe(200);
  const assignment = await controller.updateAssignment()(ticketRequest(`/${id}/assignment`, 'PUT', key.api_key, {
    assigned_to: admin.user_id, notes: 'Assigned from the queue',
  }));
  expect(assignment.status).toBe(200);
  expect(await ticketRow(id)).toMatchObject({ status_id: visible.waitingStatusId, assigned_to: admin.user_id });
  expect((await status.json()).data).not.toHaveProperty('reason');
  expect((await assignment.json()).data).not.toHaveProperty('notes');
});

it.each([
  ['entered_at', '2025-02-01T00:00:00Z', 'historical ticket'],
  ['assigned_team_id', null, '/team'],
])('generic REST update rejects %s and preserves the stored ticket', async (field, value, guidance) => {
  const id = await insertTicket(db, visible);
  const before = await ticketRow(id);
  const key = await createTestApiKey(db, admin.user_id, dbRef.tenant);
  const response = await new ApiTicketController().update()(ticketRequest(`/${id}`, 'PUT', key.api_key, {
    title: 'Do not update', [field as string]: value,
  }));
  expect(response.status).toBe(400);
  const body = await response.text();
  expect(body).toContain(field);
  expect(body).toContain(guidance);
  expect(await ticketRow(id)).toEqual(before);
});

it.each(['native', 'REST'])('%s deletion removes stored files only after commit', async surface => {
  const tenant = dbRef.tenant;
  const id = await insertTicket(db, visible);
  const fileId = randomUUID();
  const storagePath = `tickets/${tenant}/${fileId}`;
  await table('conversation_files').insert({
    tenant, file_id: fileId, owner_type: 'ticket_message_share', owner_id: id,
    actor_user_id: admin.user_id, file_name: 'fixture.txt', mime_type: 'text/plain',
    file_size: 1, content_hash: 'c'.repeat(64), request_hash: 'd'.repeat(64),
    storage_path: storagePath, status: 'ready', ready_at: new Date(),
  });
  storedObjects.add(storagePath);
  const remove = () => surface === 'native'
    ? as(admin, () => deleteTicket(id))
    : runWithTenant(tenant, () => service.delete(id, serviceContext()));

  await updateScope(db, 'read', hidden.clientId);
  try {
    if (surface === 'native') expect(await remove()).toMatchObject({ success: false });
    else await expect(remove()).rejects.toMatchObject({ statusCode: 404 });
    expect(storedObjects.has(storagePath)).toBe(true);
    expect(await ticketRow(id)).toBeDefined();
  } finally {
    await updateScope(db, 'read', visible.clientId);
  }

  await expect(withTransaction(db, async trx => {
    dbRef.knex = trx;
    try {
      await remove();
      expect(await table('tickets', trx).where({ ticket_id: id }).first()).toBeUndefined();
      expect(storedObjects.has(storagePath)).toBe(true);
      throw new Error('request rolled back');
    } finally {
      dbRef.knex = db;
    }
  })).rejects.toThrow('request rolled back');
  expect(await table('conversation_files').where({ file_id: fileId }).first()).toBeDefined();
  expect(storedObjects.has(storagePath)).toBe(true);

  await remove();
  expect(await ticketRow(id)).toBeUndefined();
  expect(await table('conversation_files').where({ file_id: fileId }).first()).toBeUndefined();
  expect(storedObjects.has(storagePath)).toBe(false);
});

it('T003/T023 assign and remove teams through the locked row on both surfaces', async () => {
  const nativeId = await insertTicket(db, visible);
  const restId = await insertTicket(db, visible);
  for (const [surface, ticketId, assign, remove] of [
    ['native', nativeId, mutations['native assign'], mutations['native remove']],
    ['rest', restId, mutations['REST assign'], mutations['REST remove']],
  ] as const) {
    const sql: string[] = [];
    const record = (query: { sql: string }) => sql.push(query.sql);
    db.on('query', record);
    try {
      await runWithTenant(dbRef.tenant, () => assign(ticketId));
      const assigned = await ticketRow(ticketId);
      expect(assigned, surface).toMatchObject({ assigned_team_id: teamId, assigned_to: admin.user_id });
      const activity = () => table('ticket_audit_logs').where({ ticket_id: ticketId });
      const [assignment] = await activity();
      expect(assignment.changes.assigned_team_id).toMatchObject({ old: null, new: teamId });
      expect(new Date(assignment.occurred_at).getTime()).toBe(new Date(assigned.updated_at).getTime());
      await runWithTenant(dbRef.tenant, () => remove(ticketId));
      const removed = await ticketRow(ticketId);
      expect(removed, surface).toMatchObject({ assigned_team_id: null, assigned_to: admin.user_id });
      const entries = await activity();
      expect(entries).toHaveLength(2);
      const removal = entries.find((entry) => entry.changes.assigned_team_id?.new === null);
      expect(removal?.changes.assigned_team_id).toMatchObject({ old: teamId, new: null });
      expect(new Date(removal.occurred_at).getTime()).toBe(new Date(removed.updated_at).getTime());
    } finally {
      db.removeListener('query', record);
    }
    expect(sql.filter(statement => /select \* from "tickets".*for update/i.test(statement))).toHaveLength(2);
  }
});


it('stamps and audits native team removal even when the request supplies stamp false', async () => {
  const oldStamp = new Date('2026-01-01T00:00:00Z');
  const ticketId = await insertTicket(db, visible, {
    assigned_team_id: teamId, assigned_to: admin.user_id, updated_at: oldStamp, updated_by: null,
  });
  const request = { mode: 'keep_all', stamp: false } as const;

  await expect(as(admin, () => removeTeamFromTicket(ticketId, request))).resolves.toBeUndefined();

  const ticket = await ticketRow(ticketId);
  expect(ticket).toMatchObject({ assigned_team_id: null, assigned_to: admin.user_id, updated_by: admin.user_id });
  expect(new Date(ticket.updated_at).getTime()).toBeGreaterThan(oldStamp.getTime());
  const entries = await table('ticket_audit_logs').where({ ticket_id: ticketId });
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    actor_user_id: admin.user_id,
    changes: { assigned_team_id: { old: teamId, new: null } },
  });
  expect(new Date(entries[0].occurred_at).getTime()).toBe(new Date(ticket.updated_at).getTime());
});

it('records one stamped entry for bulk user assignment that also clears a team', async () => {
  const previousAssignee = await addPrincipal('internal');
  const ticketId = await insertTicket(db, visible, {
    assigned_team_id: teamId, assigned_to: previousAssignee.user_id,
  });

  await expect(as(admin, () => bulkAssignTickets([ticketId], { kind: 'user', userId: admin.user_id })))
    .resolves.toEqual({ updatedIds: [ticketId], failed: [] });

  const ticket = await ticketRow(ticketId);
  expect(ticket).toMatchObject({ assigned_team_id: null, assigned_to: admin.user_id, updated_by: admin.user_id });
  const entries = await table('ticket_audit_logs').where({ ticket_id: ticketId });
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    actor_user_id: admin.user_id,
    changes: {
      assigned_team_id: { old: teamId, new: null },
      assigned_to: { old: previousAssignee.user_id, new: admin.user_id },
    },
  });
  expect(new Date(entries[0].occurred_at).getTime()).toBe(new Date(ticket.updated_at).getTime());
});

async function setTicketRule(ruleId: string, action: 'update' | 'create', templateKey: 'same_team' | 'selected_clients' | 'assigned', clientId = visible.clientId) {
  await table('authorization_bundle_rules').where({ revision_id: ruleId, resource_type: 'ticket', action })
    .update({ template_key: templateKey, config: templateKey === 'selected_clients' ? { selectedClientIds: [clientId] } : {} });
}

it.each(['native', 'REST'] as const)('T003/T023 %s checks the resulting team and permits update-only assignment', async surface => {
  const tenant = dbRef.tenant;
  const user = await addPrincipal('internal');
  await grantUserPermissions(db, tenant, user.user_id, [
    { resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'update' },
  ]);
  const scope = await createScope(user.user_id);
  await setTicketRule(scope.revisionId, 'update', 'same_team');
  await setTicketRule(scope.revisionId, 'create', 'selected_clients', hidden.clientId);

  const otherTeam = randomUUID();
  await db('teams').insert({ tenant, team_id: otherTeam, team_name: otherTeam, manager_id: admin.user_id });
  await db('team_members').insert({ tenant, team_id: teamId, user_id: user.user_id });
  const assign = (id: string, target: string) => surface === 'native'
    ? as(user, () => assignTeamToTicket(id, target))
    : as(user, () => service.assignTeam(id, { team_id: target }, serviceContext(user)));
  const remove = (id: string) => surface === 'native'
    ? as(user, () => removeTeamFromTicket(id, { mode: 'remove_all' }))
    : as(user, () => service.removeTeam(id, { mode: 'remove_all' }, serviceContext(user)));
  const expectDenied = async (result: Promise<unknown>) => {
    if (surface === 'native') await expect(result).resolves.toMatchObject({ permissionError: expect.any(String) });
    else await expect(result).rejects.toMatchObject({ statusCode: 403 });
  };

  for (const assignee of [admin.user_id, null]) {
    const id = await insertTicket(db, visible, { assigned_team_id: teamId, assigned_to: assignee });
    const before = await ticketRow(id);
    vi.clearAllMocks();
    await expectDenied(assign(id, otherTeam));
    await expectDenied(remove(id));
    expect(await ticketRow(id)).toEqual(before);
    expect(await table('ticket_resources').where({ ticket_id: id })).toEqual([]);
    expect(await table('ticket_audit_logs').where({ ticket_id: id })).toEqual([]);
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();

    await assign(id, teamId);
    expect(await ticketRow(id)).toMatchObject({ assigned_team_id: teamId, assigned_to: admin.user_id });
    expect(await table('ticket_resources').where({ ticket_id: id, additional_user_id: user.user_id }).first())
      .toMatchObject({ role: 'team_member' });
  }
});

async function assetCreateInput(fixture: CloseRulesFixture) {
  const tenant = dbRef.tenant;
  let profile = await table('client_billing_profiles').where({ client_id: fixture.clientId, is_default: true }).first();
  if (!profile) {
    const id = randomUUID();
    [profile] = await db('client_billing_profiles').insert({
      tenant, billing_profile_id: id, client_id: fixture.clientId, name: id, is_active: true, is_default: true,
    }).returning('billing_profile_id');
  }
  const billingProfileId: string = profile.billing_profile_id;
  const [asset] = await insertTestAssets(db, {
    tenant, asset_tag: randomUUID(), asset_type: 'workstation', client_id: fixture.clientId,
    name: 'Asset create authorization', status: 'active',
    contact_name_id: fixture.contactId, billing_profile_id: billingProfileId,
  });
  return {
    body: {
      ...createBody(fixture), title: randomUUID(), description: '', asset_id: asset.asset_id, contact_name_id: undefined,
    },
    billingProfileId,
  };
}

it.each(['native', 'REST'] as const)('T004/T009 %s asset creation authorizes server-resolved routing before side effects', async surface => {
  const { body, billingProfileId } = await assetCreateInput(visible);
  const tenant = dbRef.tenant;
  const otherTeam = randomUUID();
  await db('teams').insert({ tenant, team_id: otherTeam, team_name: otherTeam, manager_id: admin.user_id });
  const board = table('boards').where({ board_id: visible.boardId });
  const create = () => surface === 'native'
    ? as(admin, () => createTicketFromAsset(body))
    : as(admin, () => service.createFromAsset(body, serviceContext()));
  await setTicketRule(revisionId, 'create', 'same_team');
  try {
    await board.clone().update({ default_assigned_team_id: otherTeam });
    const sql: string[] = [];
    const record = (query: { sql: string }) => sql.push(query.sql);
    db.on('query', record);
    try {
      if (surface === 'native') {
        await expect(create()).resolves.toMatchObject({ permissionError: expect.any(String) });
      } else {
        await expect(create()).rejects.toMatchObject({ statusCode: 403 });
      }
    } finally {
      db.removeListener('query', record);
    }
    expect(sql.filter(statement => /^(insert into|update) "(tickets|asset_associations|ticket_resources)"/i.test(statement))).toEqual([]);
    expect(await table('tickets').where({ title: body.title })).toEqual([]);
    expect(await table('asset_associations').where({ asset_id: body.asset_id })).toEqual([]);
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();

    await board.clone().update({ default_assigned_team_id: teamId });
    await create();
    const row = await table('tickets').where({ title: body.title }).first();
    expect(row).toMatchObject({
      contact_name_id: visible.contactId, billing_profile_id: billingProfileId,
      assigned_team_id: teamId, assigned_to: admin.user_id,
    });
    expect(await table('asset_associations').where({ asset_id: body.asset_id }).first())
      .toMatchObject({ entity_id: row.ticket_id });
  } finally {
    await board.update({ default_assigned_team_id: null });
    await setTicketRule(revisionId, 'create', 'selected_clients');
  }
});

it('T004 asset creation retains independent acting service principal scope', async () => {
  const acting = await addPrincipal('service');
  await db('user_roles').insert({ tenant: dbRef.tenant, user_id: acting.user_id, role_id: roleId });
  await createScope(acting.user_id);
  const blocked = await assetCreateInput(hidden);
  const allowed = await assetCreateInput(visible);
  const assignment = table('authorization_bundle_assignments').where({ assignment_id: assignmentId });
  await assignment.clone().update({ status: 'disabled' });
  try {
    const context = serviceContext(admin, acting.user_id);
    await expect(service.createFromAsset(blocked.body, context)).rejects.toMatchObject({ statusCode: 403 });
    expect(await table('tickets').where({ title: blocked.body.title })).toEqual([]);
    expect(await table('asset_associations').where({ asset_id: blocked.body.asset_id })).toEqual([]);
    expect(publishEvent).not.toHaveBeenCalled();
    const created = await service.createFromAsset(allowed.body, context);
    expect(await ticketRow(created.ticket_id!)).toMatchObject({
      entered_by: admin.user_id, entered_via_principal_id: acting.user_id,
      contact_name_id: visible.contactId, billing_profile_id: allowed.billingProfileId,
    });
  } finally {
    await assignment.update({ status: 'active' });
  }
});


it('T004 asset creation waits for a concurrent team-manager change before evaluating the assignee', async () => {
  const { body } = await assetCreateInput(visible);
  const otherManager = await addPrincipal('internal');
  const board = table('boards').where({ board_id: visible.boardId });
  await setTicketRule(revisionId, 'create', 'assigned');
  try {
    await board.clone().update({ default_assigned_team_id: teamId });
    const result = await race(
      trx => table('teams', trx).where({ team_id: teamId }).update({ manager_id: otherManager.user_id }),
      () => service.createFromAsset(body, serviceContext()),
    );
    expect(result).toMatchObject({ statusCode: 403 });
    expect(await table('tickets').where({ title: body.title })).toEqual([]);
    expect(await table('asset_associations').where({ asset_id: body.asset_id })).toEqual([]);
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  } finally {
    await table('teams').where({ team_id: teamId }).update({ manager_id: admin.user_id });
    await board.update({ default_assigned_team_id: null });
    await setTicketRule(revisionId, 'create', 'selected_clients');
  }
});

it('rejects a portal session with ticket:update before either bulk assignment branch loads a ticket', async () => {
  const id = await insertTicket(db, visible, { assigned_team_id: teamId, assigned_to: admin.user_id });
  expect(await hasPermission(portal, 'ticket', 'update', db)).toBe(true);
  const before = await ticketRow(id);
  const queries: string[] = [];
  const record = ({ sql }: { sql: string }) => queries.push(sql);
  db.on('query', record);
  try {
    for (const selection of [
      { kind: 'user', userId: admin.user_id },
      { kind: 'team', teamId },
    ] as const) {
      expect(await as(portal, () => bulkAssignTickets([id], selection))).toEqual({
        updatedIds: [],
        failed: [{ ticketId: id, message: 'Permission denied: operation not available in client portal' }],
      });
    }
  } finally {
    db.removeListener('query', record);
  }
  expect(queries).toEqual([]);
  expect(await ticketRow(id)).toEqual(before);
  expect(publishEvent).not.toHaveBeenCalled();
  expect(publishWorkflowEvent).not.toHaveBeenCalled();
  expect(publishTicketUpdate).not.toHaveBeenCalled();
});

it.each(['bulk user', 'native', 'cached', 'REST'] as const)(
  '%s authorizes the resulting team removal before changing the assignee',
  async surface => {
    const tenant = dbRef.tenant;
    const user = await addPrincipal('internal');
    await grantUserPermissions(db, tenant, user.user_id, [
      { resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'update' },
    ]);
    const scope = await createScope(user.user_id);
    await setTicketRule(scope.revisionId, 'update', 'same_team');
    await db('team_members').insert({ tenant, team_id: teamId, user_id: user.user_id });

    const id = await insertTicket(db, visible, { assigned_team_id: teamId, assigned_to: admin.user_id });
    const [resource] = await db('ticket_resources').insert({
      tenant, ticket_id: id, assigned_to: admin.user_id, additional_user_id: user.user_id,
      role: 'team_member', assigned_at: new Date(),
    }).returning('*');
    const before = await ticketRow(id);
    const assignedTo = surface === 'bulk user' ? user.user_id : null;
    const patch = { assigned_to: assignedTo };
    const mutate = () => as<unknown>(user, () => {
      switch (surface) {
        case 'bulk user': return bulkAssignTickets([id], { kind: 'user', userId: user.user_id });
        case 'native': return updateTicket(id, patch);
        case 'cached': return updateTicketWithCache(id, patch);
        case 'REST': return service.update(id, patch, serviceContext(user));
      }
    });

    if (surface === 'REST') {
      await expect(mutate()).rejects.toMatchObject({ statusCode: 403 });
    } else if (surface === 'bulk user') {
      await expect(mutate()).resolves.toMatchObject({ updatedIds: [], failed: [{ ticketId: id, message: expect.any(String) }] });
    } else {
      await expect(mutate()).resolves.toMatchObject({ permissionError: expect.any(String) });
    }

    expect(await ticketRow(id)).toEqual(before);
    expect(await table('ticket_resources').where({ ticket_id: id })).toEqual([resource]);
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(publishTicketUpdate).not.toHaveBeenCalled();

    await setTicketRule(scope.revisionId, 'update', 'selected_clients');
    await mutate();
    expect(await ticketRow(id)).toMatchObject({ assigned_to: assignedTo, assigned_team_id: null });
    expect(await table('ticket_resources').where({ ticket_id: id })).toEqual([]);
  },
);
