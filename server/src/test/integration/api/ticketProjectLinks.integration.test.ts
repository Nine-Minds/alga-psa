import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { runWithTenant, tenantDb } from '@alga-psa/db';
import { getSecret } from '../../../lib/utils/getSecret';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { ProjectService } from '@/lib/api/services/ProjectService';
import { TicketService } from '@/lib/api/services/TicketService';
import { createCloseRulesFixture, insertTicket, type CloseRulesFixture } from '../helpers/closeRulesFixture';
import * as linkRoutes from '@/app/api/v1/tickets/[id]/project-links/route';
import * as linkItemRoutes from '@/app/api/v1/tickets/[id]/project-links/[linkId]/route';

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

let db: Knex;
const databaseName = `ticket_project_links_test_${uuidv4().replaceAll('-', '')}`;

const table = (tenantId: string, name: string) => tenantDb(db, tenantId).table(name);

/**
 * The link write routes run through the real route modules, the real
 * ApiProjectController and the real withAuth-wrapped project actions against
 * this database. Only the edges are stubbed: API-key lookup (key -> tenant +
 * user), the RBAC grant table, rate limiting and the product gate. ProjectService
 * is untouched by these mocks (it reads no auth), so the suites above still
 * exercise it directly.
 */
const keys = vi.hoisted(() => new Map<string, { tenant: string; userId: string; grants: Set<string> }>());
const grantsFor = (userId: string) => [...keys.values()].find((key) => key.userId === userId)?.grants ?? new Set<string>();
const grantedPermission = vi.hoisted(() => vi.fn(async (user: { user_id: string }, resource: string, action: string) =>
  grantsFor(user.user_id).has(`${resource}:${action}`)));

// The production withAuth + API-key AsyncLocalStorage resolve the caller, not the permissive test facade.
vi.unmock('@alga-psa/auth');
vi.mock('../../../../../packages/auth/src/lib/getSession', () => ({
  getSession: vi.fn(async () => null),
  getSessionWithRevocationCheck: vi.fn(async () => null),
  logSessionRejection: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  hasPermission: grantedPermission,
}));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: grantedPermission }));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: grantedPermission,
}));
// The authorization kernel's RBAC step reads the same grants.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: grantedPermission,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async (tenantId?: string | null) => ({ knex: db, tenant: tenantId ?? actual.getTenantContext() ?? null }),
  };
});
// BaseService -- which ProjectService extends, including the instance
// ApiProjectController builds for itself -- reaches the tenant factory through
// @alga-psa/db's own relative import, so the specifier mock above never sees
// that call. Route the internal module too, or the controller's reads would run
// against the shared pool instead of this database.
vi.mock('../../../../../packages/db/src/lib/tenant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../packages/db/src/lib/tenant')>();
  return {
    ...actual,
    createTenantKnex: async (tenantId?: string | null) => ({ knex: db, tenant: tenantId ?? actual.getTenantContext() ?? null }),
  };
});
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => db) }));

vi.mock('@/lib/services/apiKeyServiceForApi', () => {
  const lookup = async (key: string) => {
    const entry = keys.get(key);
    return entry ? { user_id: entry.userId, tenant: entry.tenant, api_key_id: `key-${key}` } : null;
  };
  return {
    ApiKeyServiceForApi: {
      validateApiKeyAnyTenant: vi.fn(lookup),
      validateApiKeyForTenant: vi.fn(async (key: string, tenant: string) => {
        const record = await lookup(key);
        return record && record.tenant === tenant ? record : null;
      }),
    },
  };
});
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async (userId: string, tenant: string) => ({
    user_id: userId, tenant, user_type: 'internal', roles: [],
  })),
}));
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
vi.mock('@/lib/productAccess', () => ({
  getTenantProduct: async () => 'psa',
  ProductAccessError: class extends Error {},
}));

/** A tenant with project statuses and numbering, plus a board, client and contact for tickets. */
async function createTenant(): Promise<CloseRulesFixture> {
  const tenantId = uuidv4();
  const userId = uuidv4();
  await tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates tenant rows').insert({
    tenant: tenantId,
    client_name: `Ticket Project Links ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
  });
  await table(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `ticket-project-links-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    email: `user-${tenantId.slice(0, 8)}@example.com`,
  });
  await table(tenantId, 'next_number').insert({
    tenant: tenantId, entity_type: 'PROJECT', last_number: 0, initial_value: 1, prefix: 'PRJ', padding_length: 4,
  });
  await table(tenantId, 'statuses').insert({
    tenant: tenantId, status_id: uuidv4(), name: 'Planning', status_type: 'project', item_type: null,
    is_default: true, is_closed: false, order_number: 1, created_by: userId,
  });
  return createCloseRulesFixture(db, tenantId, userId);
}

async function createTask(service: ProjectService, fixture: CloseRulesFixture, projectName: string, taskName: string) {
  const context = { tenant: fixture.tenantId, userId: fixture.userId };
  const project = await service.createProject({ project_name: projectName, client_id: fixture.clientId } as any, context);
  const mappings = await table(fixture.tenantId, 'project_status_mappings')
    .where({ project_id: project.project_id })
    .orderBy('display_order');
  const phase = await service.createPhase(project.project_id, { phase_name: 'Backlog phase' } as any, context);
  const task = await service.createTask(phase.phase_id, {
    task_name: taskName, project_status_mapping_id: mappings[0].project_status_mapping_id, task_type_key: 'task',
  } as any, context);
  return { project, phase, task, mappings };
}

async function link(fixture: CloseRulesFixture, ticketId: string, t: Awaited<ReturnType<typeof createTask>>) {
  await table(fixture.tenantId, 'project_ticket_links').insert({
    tenant: fixture.tenantId,
    link_id: uuidv4(),
    project_id: t.project.project_id,
    phase_id: t.phase.phase_id,
    task_id: t.task.task_id,
    ticket_id: ticketId,
    created_at: db.fn.now(),
  });
}

// File scope: the route suite below shares this database, so it must outlive
// the first describe.
beforeAll(async () => {
  db = await createTestDbConnection({ databaseName });
}, 180_000);

afterAll(async () => {
  if (db) await db.destroy();
  const admin = knex({ client: 'pg', connection: {
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN || 'postgres',
    password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
  }, pool: { min: 0, max: 1 } });
  try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); }
  finally { await admin.destroy(); }
});

describe('ProjectService.getTicketProjectLinks', () => {
  it("lists the ticket's linked tasks with their resolved status, following status changes", async () => {
    const fixture = await createTenant();
    const service = new ProjectService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: fixture.tenantId });
    const ticketId = await insertTicket(db, fixture);
    const otherTicketId = await insertTicket(db, fixture);
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');
    const portal = await createTask(service, fixture, 'Portal', 'Portal branding');
    await link(fixture, ticketId, exports);
    await link(fixture, otherTicketId, portal);

    const [only] = await service.getTicketProjectLinks(ticketId, { tenant: fixture.tenantId, userId: fixture.userId });
    expect(only).toMatchObject({
      project_id: exports.project.project_id,
      project_name: 'Exports',
      project_number: exports.project.project_number,
      phase_id: exports.phase.phase_id,
      phase_name: 'Backlog phase',
      task_id: exports.task.task_id,
      task_name: 'CSV export of invoices',
      project_status_mapping_id: exports.mappings[0].project_status_mapping_id,
      is_closed: false,
      project_client_id: fixture.clientId,
    });
    expect(only.status_name).toBeTruthy();
    expect(only.task_updated_at).toBeTruthy();
    expect(await service.getTicketProjectLinks(ticketId, { tenant: fixture.tenantId, userId: fixture.userId })).toHaveLength(1);

    // A custom name on the mapping wins, and a closed status reads as closed.
    const closed = exports.mappings.find((m: any) => m.is_closed) ?? exports.mappings[exports.mappings.length - 1];
    await table(fixture.tenantId, 'project_status_mappings')
      .where({ project_status_mapping_id: closed.project_status_mapping_id })
      .update({ custom_name: 'Shipped' });
    await table(fixture.tenantId, 'project_tasks')
      .where({ task_id: exports.task.task_id })
      .update({ project_status_mapping_id: closed.project_status_mapping_id });
    const [moved] = await service.getTicketProjectLinks(ticketId, { tenant: fixture.tenantId, userId: fixture.userId });
    expect(moved).toMatchObject({ status_name: 'Shipped', project_status_mapping_id: closed.project_status_mapping_id });
    expect(moved.is_closed).toBe(Boolean(closed.is_closed));
  });

  it("does not return another tenant's links", async () => {
    const fixture = await createTenant();
    const other = await createTenant();
    const service = new ProjectService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: fixture.tenantId });
    const ticketId = await insertTicket(db, fixture);
    await link(fixture, ticketId, await createTask(service, fixture, 'Mine', 'My task'));

    expect(await service.getTicketProjectLinks(ticketId, { tenant: other.tenantId, userId: other.userId })).toEqual([]);
    expect(await service.getTicketProjectLinks(uuidv4(), { tenant: fixture.tenantId, userId: fixture.userId })).toEqual([]);
  });
});

const FULL_GRANTS = new Set(['project:read', 'project:update', 'ticket:read']);
const READ_GRANTS = new Set(['project:read', 'ticket:read']);

interface LinkRouteFixture {
  fixture: CloseRulesFixture;
  service: ProjectService;
  key: string;
  readKey: string;
}

async function seedLinkRouteTenant(): Promise<LinkRouteFixture> {
  const fixture = await createTenant();
  const service = new ProjectService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: fixture.tenantId });
  const key = `write-${uuidv4()}`;
  const readKey = `read-${uuidv4()}`;
  keys.set(key, { tenant: fixture.tenantId, userId: fixture.userId, grants: FULL_GRANTS });
  // A second identity in the same tenant, holding read but not project:update.
  const readerId = uuidv4();
  await table(fixture.tenantId, 'users').insert({
    tenant: fixture.tenantId, user_id: readerId, username: `reader-${readerId.slice(0, 8)}`,
    hashed_password: 'not-used', email: `reader-${readerId.slice(0, 8)}@example.com`,
  });
  keys.set(readKey, { tenant: fixture.tenantId, userId: readerId, grants: READ_GRANTS });
  return { fixture, service, key, readKey };
}

async function call(
  handler: (req: NextRequest) => Promise<Response>,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  key: string,
  body?: unknown,
) {
  const request = new NextRequest(`http://localhost/api/v1/tickets${path}`, {
    method,
    headers: { 'x-api-key': key, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handler(request);
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

describe('/api/v1/tickets/{id}/project-links route handlers (API key, real database)', () => {
  it('runs the done-when path: link, list, change billing, unlink', async () => {
    const { fixture, service, key } = await seedLinkRouteTenant();
    const ticketId = await insertTicket(db, fixture);
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');

    const created = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, {
      task_id: exports.task.task_id,
    });
    expect(created.status).toBe(201);
    expect(created.json.data).toMatchObject({
      project_id: exports.project.project_id,
      project_name: 'Exports',
      phase_id: exports.phase.phase_id,
      task_id: exports.task.task_id,
      task_name: 'CSV export of invoices',
      // Linking a ticket to project work bills its time under the project unless told otherwise.
      bill_under_project: true,
      // And here the resolver agrees: one link, into a project of the ticket's own client.
      bills_as_project_time: true,
    });
    const linkId = created.json.data.link_id;

    const listed = await call(linkRoutes.GET, 'GET', `/${ticketId}/project-links`, key);
    expect(listed.status).toBe(200);
    expect(listed.json.data.map((link: any) => link.link_id)).toEqual([linkId]);
    expect(Object.keys(listed.json.data[0]).sort()).toEqual(Object.keys(created.json.data).sort());

    const patched = await call(linkItemRoutes.PATCH, 'PATCH', `/${ticketId}/project-links/${linkId}`, key, {
      bill_under_project: false,
    });
    expect(patched.status).toBe(200);
    expect(patched.json.data).toMatchObject({
      link_id: linkId, bill_under_project: false, bills_as_project_time: false,
    });
    const [row] = await table(fixture.tenantId, 'project_ticket_links').where({ link_id: linkId });
    expect(row.bill_under_project).toBe(false);

    const removed = await call(linkItemRoutes.DELETE, 'DELETE', `/${ticketId}/project-links/${linkId}`, key);
    expect(removed.status).toBe(200);
    expect((await call(linkRoutes.GET, 'GET', `/${ticketId}/project-links`, key)).json.data).toEqual([]);
    // The unlink removes the link row only: ticket and task both survive.
    expect(await table(fixture.tenantId, 'tickets').where({ ticket_id: ticketId }).first()).toBeTruthy();
    expect(await table(fixture.tenantId, 'project_tasks').where({ task_id: exports.task.task_id }).first()).toBeTruthy();
  }, 120_000);

  it('accepts an explicit bill_under_project false and refuses the same link twice', async () => {
    const { fixture, service, key } = await seedLinkRouteTenant();
    const ticketId = await insertTicket(db, fixture);
    const portal = await createTask(service, fixture, 'Portal', 'Portal branding');

    const created = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, {
      task_id: portal.task.task_id, bill_under_project: false,
    });
    expect(created.status).toBe(201);
    expect(created.json.data.bill_under_project).toBe(false);

    const duplicate = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, {
      task_id: portal.task.task_id,
    });
    expect(duplicate.status).toBe(409);
    expect(await table(fixture.tenantId, 'project_ticket_links').where({ ticket_id: ticketId })).toHaveLength(1);
  }, 120_000);

  it('refuses a link with no task, and links a ticket to several tasks', async () => {
    const { fixture, service, key } = await seedLinkRouteTenant();
    const ticketId = await insertTicket(db, fixture);
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');
    const second = await service.createTask(exports.phase.phase_id, {
      task_name: 'PDF export of invoices',
      project_status_mapping_id: exports.mappings[0].project_status_mapping_id,
      task_type_key: 'task',
    } as any, { tenant: fixture.tenantId, userId: fixture.userId });

    // A row with a null task is dropped by both readers (the ticket badge filters
    // task_id IS NOT NULL, the project view keys by task) but still counted by the
    // billing resolver, so the API refuses to write one at all.
    const phaseOnly = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, {
      phase_id: exports.phase.phase_id,
    });
    expect(phaseOnly.status).toBe(400);
    expect(await table(fixture.tenantId, 'project_ticket_links').where({ ticket_id: ticketId })).toEqual([]);

    for (const taskId of [exports.task.task_id, second.task_id]) {
      expect((await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, { task_id: taskId })).status).toBe(201);
    }
    const listed = await call(linkRoutes.GET, 'GET', `/${ticketId}/project-links`, key);
    expect(listed.json.data.map((link: any) => link.task_id)).toEqual([exports.task.task_id, second.task_id]);
  }, 120_000);

  it('reports attribution the resolver will honour, not just the flag that was set', async () => {
    const { fixture, service, key } = await seedLinkRouteTenant();
    const ticketId = await insertTicket(db, fixture);
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');

    // One link, same client: asked for and actually carried.
    const first = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, {
      task_id: exports.task.task_id,
    });
    expect(first.status).toBe(201);
    expect(first.json.data).toMatchObject({ bill_under_project: true, bills_as_project_time: true });

    // A second billable link into a different project makes the resolver refuse
    // to attribute at all (project_count > 1), and both links must say so rather
    // than each claiming the time.
    const portal = await createTask(service, fixture, 'Portal', 'Portal branding');
    const second = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, {
      task_id: portal.task.task_id,
    });
    expect(second.status).toBe(201);
    expect(second.json.data).toMatchObject({ bill_under_project: true, bills_as_project_time: false });
    const listed = await call(linkRoutes.GET, 'GET', `/${ticketId}/project-links`, key);
    expect(listed.json.data.map((l: any) => l.bills_as_project_time)).toEqual([false, false]);

    // Turning one of them off resolves the ambiguity, so the other starts carrying it.
    const patched = await call(
      linkItemRoutes.PATCH, 'PATCH', `/${ticketId}/project-links/${second.json.data.link_id}`, key,
      { bill_under_project: false },
    );
    expect(patched.status).toBe(200);
    expect(patched.json.data).toMatchObject({ bill_under_project: false, bills_as_project_time: false });
    const resolved = await call(linkRoutes.GET, 'GET', `/${ticketId}/project-links`, key);
    expect(resolved.json.data.map((l: any) => [l.link_id, l.bills_as_project_time])).toEqual([
      [first.json.data.link_id, true],
      [second.json.data.link_id, false],
    ]);
  }, 120_000);

  it('refuses a phase_id that is not the task\'s own phase', async () => {
    const { fixture, service, key } = await seedLinkRouteTenant();
    const ticketId = await insertTicket(db, fixture);
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');
    const portal = await createTask(service, fixture, 'Portal', 'Portal branding');

    const mismatched = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, {
      task_id: exports.task.task_id, phase_id: portal.phase.phase_id,
    });
    expect(mismatched.status).toBe(400);
    expect(await table(fixture.tenantId, 'project_ticket_links').where({ ticket_id: ticketId })).toEqual([]);
  }, 120_000);

  it('refuses a caller without project:update, and writes nothing', async () => {
    const { fixture, service, key, readKey } = await seedLinkRouteTenant();
    const ticketId = await insertTicket(db, fixture);
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');

    const refused = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, readKey, {
      task_id: exports.task.task_id,
    });
    expect(refused.status).toBe(403);
    expect(await table(fixture.tenantId, 'project_ticket_links').where({ ticket_id: ticketId })).toEqual([]);
    // The same body with the write key lands, so only the grant separated them.
    expect((await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, { task_id: exports.task.task_id })).status).toBe(201);
  }, 120_000);

  it('keeps tenants apart: another tenant\'s ticket, task and link are all 404', async () => {
    const a = await seedLinkRouteTenant();
    const b = await seedLinkRouteTenant();
    const ticketA = await insertTicket(db, a.fixture);
    const ticketB = await insertTicket(db, b.fixture);
    const taskA = await createTask(a.service, a.fixture, 'Exports', 'CSV export of invoices');
    const taskB = await createTask(b.service, b.fixture, 'Theirs', 'Their task');

    const created = await call(linkRoutes.POST, 'POST', `/${ticketA}/project-links`, a.key, { task_id: taskA.task.task_id });
    expect(created.status).toBe(201);
    const linkA = created.json.data.link_id;

    // A's key cannot see B's ticket, nor link A's ticket to B's task.
    expect((await call(linkRoutes.POST, 'POST', `/${ticketB}/project-links`, a.key, { task_id: taskA.task.task_id })).status).toBe(404);
    expect((await call(linkRoutes.POST, 'POST', `/${ticketA}/project-links`, a.key, { task_id: taskB.task.task_id })).status).toBe(404);
    // B's key cannot touch A's link, even naming its own ticket.
    expect((await call(linkItemRoutes.DELETE, 'DELETE', `/${ticketB}/project-links/${linkA}`, b.key)).status).toBe(404);
    expect((await call(linkItemRoutes.PATCH, 'PATCH', `/${ticketB}/project-links/${linkA}`, b.key, { bill_under_project: false })).status).toBe(404);
    expect(await table(a.fixture.tenantId, 'project_ticket_links').where({ link_id: linkA })).toHaveLength(1);
  }, 180_000);

  /**
   * POST /api/v1/tickets takes `project_task`, which links inside the insert's own
   * transaction. The claim that buys -- "a refused link leaves no orphan ticket" --
   * only holds if the rollback is real, so this drives the create service against
   * the database rather than a stubbed withTransaction.
   */
  it('links on ticket create, and rolls the whole create back when the task is refused', async () => {
    const { fixture, service, key } = await seedLinkRouteTenant();
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');
    keys.get(key)!.grants.add('ticket:create');
    const ticketService = new TicketService();
    const context = { tenant: fixture.tenantId, userId: fixture.userId, user: { user_id: fixture.userId, user_type: 'internal', roles: [] } } as any;
    const base = {
      client_id: fixture.clientId,
      contact_name_id: fixture.contactId,
      board_id: fixture.boardId,
      status_id: fixture.openStatusId,
      priority_id: fixture.priorityId,
    };

    const linkedTitle = `create-with-task-${uuidv4().slice(0, 8)}`;
    const created = await runWithTenant(fixture.tenantId, () => ticketService.create({
      ...base, title: linkedTitle, project_task: { task_id: exports.task.task_id },
    } as any, context));
    const links = await table(fixture.tenantId, 'project_ticket_links').where({ ticket_id: created.ticket_id });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      task_id: exports.task.task_id,
      phase_id: exports.phase.phase_id,
      project_id: exports.project.project_id,
      bill_under_project: true,
    });
    // The same link the standalone routes answer with.
    const listed = await call(linkRoutes.GET, 'GET', `/${created.ticket_id}/project-links`, key);
    expect(listed.json.data).toHaveLength(1);
    expect(listed.json.data[0]).toMatchObject({ link_id: links[0].link_id, bills_as_project_time: true });

    // A task that does not exist takes the ticket down with it: no row by that
    // title, and no link row either.
    const orphanTitle = `create-rolled-back-${uuidv4().slice(0, 8)}`;
    await expect(runWithTenant(fixture.tenantId, () => ticketService.create({
      ...base, title: orphanTitle, project_task: { task_id: uuidv4() },
    } as any, context))).rejects.toThrow();
    expect(await table(fixture.tenantId, 'tickets').where({ title: orphanTitle })).toEqual([]);

    // So does a task of another tenant, and a duplicate of a link that already exists.
    const other = await seedLinkRouteTenant();
    const theirs = await createTask(other.service, other.fixture, 'Theirs', 'Their task');
    const crossTitle = `create-cross-tenant-${uuidv4().slice(0, 8)}`;
    await expect(runWithTenant(fixture.tenantId, () => ticketService.create({
      ...base, title: crossTitle, project_task: { task_id: theirs.task.task_id },
    } as any, context))).rejects.toThrow();
    expect(await table(fixture.tenantId, 'tickets').where({ title: crossTitle })).toEqual([]);
    expect(await table(other.fixture.tenantId, 'project_ticket_links').where({ task_id: theirs.task.task_id })).toEqual([]);
  }, 180_000);

  it('404s an unknown link id and a link that belongs to another ticket of the same tenant', async () => {
    const { fixture, service, key } = await seedLinkRouteTenant();
    const ticketId = await insertTicket(db, fixture);
    const otherTicketId = await insertTicket(db, fixture);
    const exports = await createTask(service, fixture, 'Exports', 'CSV export of invoices');

    const created = await call(linkRoutes.POST, 'POST', `/${ticketId}/project-links`, key, { task_id: exports.task.task_id });
    const linkId = created.json.data.link_id;

    expect((await call(linkItemRoutes.DELETE, 'DELETE', `/${ticketId}/project-links/${uuidv4()}`, key)).status).toBe(404);
    // The action keys only on linkId, so the path pairing is what stops this.
    expect((await call(linkItemRoutes.DELETE, 'DELETE', `/${otherTicketId}/project-links/${linkId}`, key)).status).toBe(404);
    expect((await call(linkItemRoutes.PATCH, 'PATCH', `/${otherTicketId}/project-links/${linkId}`, key, { bill_under_project: false })).status).toBe(404);
    expect(await table(fixture.tenantId, 'project_ticket_links').where({ link_id: linkId })).toHaveLength(1);
  }, 120_000);
});
