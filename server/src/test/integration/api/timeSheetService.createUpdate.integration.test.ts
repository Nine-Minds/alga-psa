import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { knex as knexFactory, type Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { runWithTenant, tenantDb } from '@alga-psa/db';
import * as bundleService from '@alga-psa/authorization/bundles/service';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { TimeSheetService } from '@/lib/api/services/TimeSheetService';
import { ConflictError, ForbiddenError } from '@/lib/api/middleware/apiMiddleware';
import { publishUnregisteredEventType } from 'server/src/lib/eventBus/publishers';
import { updateTimeSheetSchema } from '@/lib/api/schemas/timeSheet';
import { ApiKeyServiceForApi } from '@/lib/services/apiKeyServiceForApi';
import * as usersActions from '@alga-psa/users/actions';
import { runWithApiKeyUser } from '@alga-psa/auth';
import * as algaDb from '@alga-psa/db';
import * as apiDb from '@/lib/db/db';
import { ApiBaseController } from '@/lib/api/controllers/ApiBaseController';
import { POST as reverseApprovalRoute } from '@/app/api/v1/time-sheets/[id]/reverse-approval/route';
import { POST as bulkApprovalRoute } from '@/app/api/v1/time-sheets/bulk/route';
import { POST as rejectTimeSheetRoute } from '@/app/api/v1/time-sheets/[id]/reject/route';
import { GET as exportTimeSheetsRoute } from '@/app/api/v1/time-sheets/export/route';
import { reverseTimeSheetApproval } from '@alga-psa/scheduling/actions/timeSheetActions';
import { approveTimeSheet as approveTimeSheetAction, bulkApproveTimeSheets } from '@alga-psa/scheduling/actions/timeSheetActions';
import { SOLE_APPROVER_SELF_APPROVAL_COMMENT } from '@alga-psa/scheduling/lib/soleTimeApprover';
import { registerTimeSource, resetTimeSourcesForTests } from '@alga-psa/scheduling/lib/timeSource';

/**
 * REST `POST /api/v1/time-sheets` and `PUT /api/v1/time-sheets/:id` are thin wrappers over
 * TimeSheetService.create/update, so this drives the service against real Postgres (the same
 * pattern as timeSheetService.search). time_sheets has no created_at / updated_at columns, so
 * writing them used to fail every create and update.
 */

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/core/capability', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  serves: vi.fn(async () => ({ served: true })),
}));

// RBAC itself is not under test; the permissions each actor holds are set per test.
const grants = vi.hoisted(() => ({
  byUser: new Map<string, Set<string>>(),
  has: async (user: { user_id: string }, resource: string, action: string) =>
    grants.byUser.get(user.user_id)?.has(`${resource}:${action}`) ?? false,
}));
const uiActionActor = vi.hoisted(() => ({ user: null as any }));
const approvalBundleRules = vi.hoisted(() => ({ rules: [] as Array<Record<string, unknown>> }));
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
  ...actual,
  withAuth: (handler: (...args: any[]) => Promise<any>) => (...args: any[]) => {
    const user = uiActionActor.user;
    if (!user) return actual.withAuth(handler)(...args);
    return runWithTenant(user.tenant, () => handler(user, { tenant: user.tenant }, ...args));
  },
  hasPermission: vi.fn(async (user: { user_id: string }, resource: string, action: string) =>
    grants.has(user, resource, action)),
  };
});
vi.mock('@/lib/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(async (user: { user_id: string }, resource: string, action: string) =>
    grants.has(user, resource, action)),
}));
// The shared self-approval policy resolves RBAC through @alga-psa/authorization's own
// copy, so point it at the same fixture.
// The delegation core reads RBAC through the native-safe '@alga-psa/auth/rbac' entry.
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(async (user: { user_id: string }, resource: string, action: string) =>
    grants.has(user, resource, action)),
}));
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(async (user: { user_id: string }, resource: string, action: string) =>
    grants.has(user, resource, action)),
}));
let db: Knex;
const tenantsToCleanup = new Set<string>();
let routeTenantId = '';

const tenantTable = (tenantId: string, table: string) => tenantDb(db, tenantId).table(table);
const tenantRows = () =>
  tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates and removes tenant rows');

async function cleanupTenant(tenantId: string) {
  await tenantTable(tenantId, 'invoice_time_entries').del();
  await tenantTable(tenantId, 'invoices').del();
  await tenantTable(tenantId, 'clients').del();
  await tenantTable(tenantId, 'time_entry_change_requests').del();
  await tenantTable(tenantId, 'time_entries').del();
  await tenantTable(tenantId, 'time_sheet_comments').del();
  await tenantTable(tenantId, 'time_sheets').del();
  await tenantTable(tenantId, 'time_periods').del();
  await tenantTable(tenantId, 'team_members').del();
  await tenantTable(tenantId, 'teams').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

async function seedUser(tenantId: string, first: string): Promise<string> {
  const userId = uuidv4();
  await tenantTable(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `ts-${userId.slice(0, 8)}`,
    hashed_password: 'not-used',
    user_type: 'internal',
    email: `${userId.slice(0, 8)}@example.com`,
    first_name: first,
    last_name: 'Tester',
  });
  return userId;
}

async function seed() {
  const tenantId = uuidv4();
  tenantsToCleanup.add(tenantId);
  await tenantRows().insert({
    tenant: tenantId,
    client_name: `TS Create Tenant ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
  });
  const actor = await seedUser(tenantId, 'Actor');
  const subject = await seedUser(tenantId, 'Subject');
  // A second active internal user. Holds no grants until a test gives them approver rights (see grantRival),
  // which is what turns the actor from the sole approver into one of several.
  const rival = await seedUser(tenantId, 'Rival');
  const periodId = uuidv4();
  await tenantTable(tenantId, 'time_periods').insert({
    period_id: periodId,
    tenant: tenantId,
    start_date: '2026-01-05',
    end_date: '2026-01-12',
  });
  return { tenantId, actor, subject, rival, periodId };
}

const RIVAL_APPROVER_GRANTS = ['time_sheet:approve', 'time_sheet:read_all', 'time_entry:approve'];
/** Makes `rival` a second active approver who can approve anyone's time, so nobody else is the sole approver. */
function grantRival(f: { rival: string }) {
  grants.byUser.set(f.rival, new Set(RIVAL_APPROVER_GRANTS));
}

function serviceFor(tenantId: string): TimeSheetService {
  const service = new TimeSheetService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

const contextFor = (tenantId: string, userId: string) =>
  ({ tenant: tenantId, userId, user: { user_id: userId, tenant: tenantId, user_type: 'internal' } }) as any;

async function seedUiApprovalSheet(f: Awaited<ReturnType<typeof seed>>, status: 'DRAFT' | 'CHANGES_REQUESTED' | 'SUBMITTED', subjectId = f.subject) {
  const periodId = uuidv4();
  await tenantTable(f.tenantId, 'time_periods').insert({
    period_id: periodId, tenant: f.tenantId, start_date: '2026-03-02', end_date: '2026-03-09',
  });
  const sheetId = uuidv4();
  await tenantTable(f.tenantId, 'time_sheets').insert({
    id: sheetId, tenant: f.tenantId, user_id: subjectId, period_id: periodId,
    approval_status: status, submitted_at: status === 'SUBMITTED' ? db.fn.now() : null,
  });
  const entryId = uuidv4();
  await tenantTable(f.tenantId, 'time_entries').insert({
    tenant: f.tenantId, entry_id: entryId, user_id: subjectId, time_sheet_id: sheetId,
    start_time: new Date('2026-03-03T10:00:00Z'), end_time: new Date('2026-03-03T11:00:00Z'),
    work_date: '2026-03-03', work_timezone: 'UTC', approval_status: status,
    billable_duration: 60, created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await tenantTable(f.tenantId, 'time_sheet_comments').insert({
    tenant: f.tenantId, comment_id: uuidv4(), time_sheet_id: sheetId, user_id: subjectId,
    comment: 'seed comment', is_approver: false, created_at: db.fn.now(),
  });
  return { sheetId, entryId };
}

function actAsUiApprover(f: Awaited<ReturnType<typeof seed>>, actorId = f.actor) {
  uiActionActor.user = { user_id: actorId, tenant: f.tenantId, user_type: 'internal' };
  vi.spyOn(algaDb, 'createTenantKnex').mockResolvedValue({ knex: db, tenant: f.tenantId } as any);
}

async function queueTwoUiApprovalsBehindSheetLock(
  tenantId: string,
  sheetId: string,
  startWinner: () => Promise<unknown>,
  startCompetitor: () => Promise<unknown>
): Promise<unknown[]> {
  let release!: () => void;
  let locked!: () => void;
  const releaseLock = new Promise<void>((resolve) => { release = resolve; });
  const lockAcquired = new Promise<void>((resolve) => { locked = resolve; });
  const lockHolder = db.transaction(async (trx) => {
    await tenantDb(trx, tenantId).table('time_sheets').where({ id: sheetId }).forUpdate().first();
    locked();
    await releaseLock;
  });
  await lockAcquired;
  const pending: Promise<unknown>[] = [];
  const waitForBlockedQueries = async (minimum: number) => {
    const deadline = Date.now() + 5000;
    let blockedQueries = 0;
    while (Date.now() < deadline && blockedQueries < minimum) {
      const query = await db.raw(`
        SELECT count(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND query ILIKE '%time_sheets%'
      `);
      blockedQueries = Number(query.rows[0]?.count ?? 0);
      if (blockedQueries < minimum) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(blockedQueries).toBeGreaterThanOrEqual(minimum);
  };
  try {
    pending.push(startWinner());
    await waitForBlockedQueries(1);
    pending.push(startCompetitor());
    await waitForBlockedQueries(2);
    release();
    await lockHolder;
    return await Promise.all(pending);
  } finally {
    release();
    await lockHolder;
    await Promise.allSettled(pending);
  }
}

const sheetsFor = (tenantId: string, userId: string) =>
  tenantTable(tenantId, 'time_sheets').where({ user_id: userId }).select('*');

function configureRouteBoundary(tenantId: string, actorId: string) {
  routeTenantId = tenantId;
  vi.spyOn(ApiKeyServiceForApi, 'validateApiKeyForTenant').mockResolvedValue({
    api_key_id: 'route-test-key', user_id: actorId, tenant: tenantId,
  } as any);
  vi.spyOn(usersActions, 'findUserByIdForApi').mockResolvedValue({
    user_id: actorId, tenant: tenantId, user_type: 'internal',
  } as any);
  vi.spyOn(apiDb, 'getConnection').mockResolvedValue(db as any);
  vi.spyOn(TimeSheetService.prototype as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  vi.spyOn(ApiBaseController.prototype as any, 'assertProductApiAccess').mockResolvedValue(undefined);
}

async function postRoute(route: (request: Request, ...args: any[]) => Promise<Response>, path: string, body: unknown) {
  return route(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'route-test-api-key', 'x-tenant-id': routeTenantId },
    body: JSON.stringify(body),
  }), ...(path.includes('/reverse-approval') || path.includes('/reject') ? [{ params: Promise.resolve({ id: path.split('/').at(-2)! }) }] : []));
}

async function postRawRoute(route: (request: Request, ...args: any[]) => Promise<Response>, path: string, body: string) {
  return route(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'route-test-api-key', 'x-tenant-id': routeTenantId },
    body,
  }), [{ params: Promise.resolve({ id: path.split('/').at(-2)! }) }]);
}

describe('TimeSheetService.create / update (real Postgres)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
  });

  beforeEach(() => {
    // Keep the actual delegation helper and authorization kernel, while making the
    // policy fixture deterministic instead of depending on seeded bundle assignments.
    vi.spyOn(bundleService, 'resolveBundleNarrowingRulesForEvaluation')
      .mockImplementation(async () => approvalBundleRules.rules as any);
  });

  afterEach(async () => {
    resetTimeSourcesForTests();
    uiActionActor.user = null;
    vi.mocked(publishUnregisteredEventType).mockClear();
    grants.byUser.clear();
    approvalBundleRules.rules = [];
    vi.restoreAllMocks();
    for (const tenantId of tenantsToCleanup) await cleanupTenant(tenantId);
    tenantsToCleanup.clear();
  });

  afterAll(async () => {
    if (db) await db.destroy();
  });

  it('POST creates and persists a sheet for the caller; no timestamp columns are written', async () => {
    const f = await seed();
    const created = await serviceFor(f.tenantId).create({ period_id: f.periodId }, contextFor(f.tenantId, f.actor));

    expect(created).toMatchObject({ user_id: f.actor, period_id: f.periodId, approval_status: 'DRAFT' });
    expect(created).not.toHaveProperty('created_at');
    expect(created).not.toHaveProperty('updated_at');
    const rows = await sheetsFor(f.tenantId, f.actor);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(created.id);
  });

  it('update writes only lifecycle fields even when called with unvalidated properties', async () => {
    const f = await seed();
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.actor);
    const created = await service.create({ period_id: f.periodId }, ctx);

    grants.byUser.set(f.actor, new Set(['time_sheet:submit']));
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: uuidv4(), user_id: f.actor, time_sheet_id: created.id,
      work_item_id: uuidv4(), work_item_type: 'ad_hoc', approval_status: 'DRAFT',
      start_time: '2026-01-06T09:00:00Z', end_time: '2026-01-06T10:00:00Z',
      work_date: '2026-01-06', work_timezone: 'UTC', billable_duration: 60,
    });

    const update = {
      approval_status: 'SUBMITTED' as const,
      notes: 'unsupported notes',
      user_id: f.subject,
      updated_at: new Date(),
    };
    const updated = await service.update(created.id, update, ctx);

    expect(updated).toMatchObject({ id: created.id, user_id: f.actor, approval_status: 'SUBMITTED' });
    expect(updated).not.toHaveProperty('notes');
    const [row] = await sheetsFor(f.tenantId, f.actor);
    expect(row).toMatchObject({ id: created.id, period_id: f.periodId, approval_status: 'SUBMITTED' });
    expect(row.notes ?? null).toBeNull();
  });

  it('a status request by a caller without approve rights is refused and changes nothing', async () => {
    const f = await seed();
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.actor);
    const created = await service.create({ period_id: f.periodId }, ctx);

    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.actor, time_sheet_id: created.id,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'DRAFT', created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await tenantTable(f.tenantId, 'time_sheet_comments').insert({
      tenant: f.tenantId, comment_id: uuidv4(), time_sheet_id: created.id, user_id: f.actor,
      comment: 'existing', is_approver: false, created_at: db.fn.now(),
    });
    const beforeSheet = await tenantTable(f.tenantId, 'time_sheets').where({ id: created.id }).first();
    const beforeEntries = await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: created.id }).select('*');
    const beforeComments = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: created.id }).select('*');

    await expect(service.update(created.id, { approval_status: 'APPROVED' } as any, ctx))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: created.id }).first()).toEqual(beforeSheet);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: created.id }).select('*')).toEqual(beforeEntries);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: created.id }).select('*')).toEqual(beforeComments);
  });

  it('scopes reads before list retrieval and by-id lookup; read_all widens only within the tenant', async () => {
    const f = await seed();
    const otherTenant = await seed();
    const service = serviceFor(f.tenantId);
    const own = await service.create({ period_id: f.periodId }, contextFor(f.tenantId, f.actor));
    const other = await service.create({ period_id: f.periodId, user_id: f.subject }, contextFor(f.tenantId, f.subject));
    const ctx = contextFor(f.tenantId, f.actor);
    const foreignSheet = await serviceFor(otherTenant.tenantId).create(
      { period_id: otherTenant.periodId }, contextFor(otherTenant.tenantId, otherTenant.actor)
    );
    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.subject, time_sheet_id: other.id,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'DRAFT', created_at: db.fn.now(), updated_at: db.fn.now(),
    });

    expect(await service.getById(other.id, ctx)).toBeNull();
    expect(await service.getById(foreignSheet.id, ctx)).toBeNull();
    expect((await service.list({ page: 1, limit: 25 } as any, ctx)).data.map((sheet: any) => sheet.id)).toEqual([own.id]);
    expect((await service.list({ page: 1, limit: 25, filters: { user_id: f.subject } } as any, ctx)).data).toEqual([]);
    expect(await service.search({ query: 'Subject', user_ids: [f.subject] } as any, ctx)).toEqual([]);
    expect(await service.getWithDetails(other.id, ctx)).toBeNull();
    expect(await service.getTimeSheetEntries(other.id, ctx)).toEqual([]);
    expect(await service.getTimeSheetSummary(other.id, ctx)).toBeNull();
    expect(await service.getTimeSheetComments(other.id, ctx)).toEqual([]);

    await tenantTable(f.tenantId, 'users').where({ user_id: f.subject }).update({ reports_to: f.actor });
    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    expect((await service.list({ page: 1, limit: 25 } as any, ctx)).data.map((sheet: any) => sheet.id).sort()).toEqual([own.id, other.id].sort());

    grants.byUser.set(f.actor, new Set(['time_sheet:read_all']));
    expect((await service.list({ page: 1, limit: 25 } as any, ctx)).data.map((sheet: any) => sheet.id).sort()).toEqual([own.id, other.id].sort());
    expect(await service.getById(other.id, ctx)).toMatchObject({ id: other.id, user_id: f.subject });
    expect(await service.getById(foreignSheet.id, ctx)).toBeNull();
  });

  it('excludes native entry children whose subject differs from the authorized sheet owner', async () => {
    const f = await seed();
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.actor);
    const sheet = await service.create({ period_id: f.periodId }, ctx);
    const start = new Date('2026-01-06T10:00:00.000Z');
    const end = new Date('2026-01-06T11:00:00.000Z');
    for (const userId of [f.actor, f.subject]) {
      await tenantTable(f.tenantId, 'time_entries').insert({
        tenant: f.tenantId,
        entry_id: uuidv4(),
        user_id: userId,
        time_sheet_id: sheet.id,
        start_time: start,
        end_time: end,
        billable_duration: 60,
        work_date: '2026-01-06',
        work_timezone: 'UTC',
        approval_status: 'DRAFT',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
    }

    const hasEntries = await service.list({ page: 1, limit: 25, filters: { has_entries: true } } as any, ctx);
    expect(hasEntries.data).toHaveLength(1);
    expect(hasEntries.data[0].id).toBe(sheet.id);
    expect(Number(hasEntries.data[0].total_hours)).toBe(1);
    expect(Number(hasEntries.data[0].entry_count)).toBe(1);

    const entries = await service.getTimeSheetEntries(sheet.id, ctx);
    expect(entries).toHaveLength(1);
    expect(entries[0].user_id).toBe(f.actor);
    expect(await service.getTimeSheetSummary(sheet.id, ctx)).toMatchObject({
      total_hours: 1,
      billable_hours: 1,
      non_billable_hours: 0,
    });

    await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: sheet.id, user_id: f.actor }).del();
    expect((await service.list({ page: 1, limit: 25, filters: { has_entries: true } } as any, ctx)).data).toEqual([]);
    expect((await service.list({ page: 1, limit: 25, filters: { has_entries: false } } as any, ctx)).data.map((row: any) => row.id)).toEqual([sheet.id]);
  });

  it.each([
    ['list', (service: TimeSheetService, ctx: any) => service.list({ page: 1, limit: 25 }, ctx)],
    ['getById', (service: TimeSheetService, ctx: any) => service.getById('provider-own', ctx)],
    ['getWithDetails', (service: TimeSheetService, ctx: any) => service.getWithDetails('provider-own', ctx)],
    ['search', (service: TimeSheetService, ctx: any) => service.search({ query: 'x' } as any, ctx)],
    ['getStatistics', (service: TimeSheetService, ctx: any) => service.getStatistics(ctx)],
    ['getTimeSheetEntries', (service: TimeSheetService, ctx: any) => service.getTimeSheetEntries('provider-own', ctx)],
    ['getTimeSheetSummary', (service: TimeSheetService, ctx: any) => service.getTimeSheetSummary('provider-own', ctx)],
    ['getTimeSheetComments', (service: TimeSheetService, ctx: any) => service.getTimeSheetComments('provider-own', ctx)],
  ] as const)('resolves %s authorization before selecting or invoking a registered provider', async (_method, read) => {
    const f = await seed();
    const collectRows = vi.fn(async () => []);
    const factory = vi.fn(() => ({ kind: 'authorization-order-source', rest: { collectTimeSheetReadRows: collectRows } }));
    registerTimeSource('authorization-order-source', factory as any, { servesCapability: 'co-managed' });
    const service = serviceFor(f.tenantId);
    const unavailableAuthorization = new Error('Authorization database unavailable');
    vi.mocked((service as any).getKnex).mockRejectedValue(unavailableAuthorization);

    await expect(read(service, contextFor(f.tenantId, f.actor))).rejects.toBe(unavailableAuthorization);
    expect(factory).not.toHaveBeenCalled();
    expect(collectRows).not.toHaveBeenCalled();
  });

  it('enforces the shared scope over an unfiltered registered provider collection before every read surface', async () => {
    const f = await seed();
    const managed = await seedUser(f.tenantId, 'Managed');
    const unrelated = await seedUser(f.tenantId, 'Unrelated');
    const otherTenant = await seed();
    await tenantTable(f.tenantId, 'users').where({ user_id: managed }).update({ reports_to: f.actor });

    const rows = [
      { id: 'provider-own', tenant: f.tenantId, user_id: f.actor, user_name: 'x', hours: 101, total_hours: 101, approval_status: 'DRAFT',
        submitted_at: new Date('2025-03-10T08:00:00Z'), approved_at: new Date('2025-03-11T18:00:00Z'), period_start: '2025-03-10', period_end: '2025-03-16',
        time_entries: [
          { time_sheet_id: 'provider-own', tenant: f.tenantId, user_id: f.actor, duration: 60 },
          { time_sheet_id: 'provider-own', tenant: otherTenant.tenantId, user_id: f.actor, duration: 900 },
          { time_sheet_id: 'provider-own', tenant: f.tenantId, user_id: unrelated, duration: 36000 },
        ],
        comments: [
          { time_sheet_id: 'provider-own', tenant: f.tenantId, comment: 'own private comment' },
          { time_sheet_id: 'provider-own', tenant: otherTenant.tenantId, comment: 'foreign nested secret' },
        ], summary: { total_hours: 101 } },
      { id: 'provider-managed', tenant: f.tenantId, user_id: managed, user_name: 'x', hours: 102, total_hours: 102, approval_status: 'SUBMITTED',
        submitted_at: '2025-03-10T16:00:00Z', approved_at: null, period_start: '2025-03-11', period_end: '2025-03-17',
        time_entries: [{ time_sheet_id: 'provider-managed', tenant: f.tenantId, user_id: managed, duration: 120 }],
        comments: [{ time_sheet_id: 'provider-managed', tenant: f.tenantId, comment: 'managed comment' }], summary: { total_hours: 102 } },
      { id: 'provider-unrelated', tenant: f.tenantId, user_id: unrelated, user_name: 'x', hours: 104, total_hours: 104, approval_status: 'APPROVED',
        submitted_at: null, approved_at: '2025-03-11T10:00:00Z', period_start: '2025-03-12', period_end: '2025-03-18',
        time_entries: [{ time_sheet_id: 'provider-unrelated', tenant: f.tenantId, user_id: unrelated, duration: 240 }],
        comments: [{ time_sheet_id: 'provider-unrelated', tenant: f.tenantId, comment: 'unrelated private comment' }], summary: { total_hours: 104 } },
      { id: 'provider-other-tenant', tenant: otherTenant.tenantId, user_id: otherTenant.actor, user_name: 'x', hours: 108, total_hours: 108, approval_status: 'APPROVED',
        time_entries: [{ time_sheet_id: 'provider-other-tenant', tenant: otherTenant.tenantId, user_id: otherTenant.actor, duration: 480 }],
        comments: [{ time_sheet_id: 'provider-other-tenant', tenant: otherTenant.tenantId, comment: 'foreign private comment' }], summary: { total_hours: 108 } },
    ];
    const provider = {
      kind: 'test-time-source',
      rest: {
        // Deliberately returns every owner's and every tenant's row. The shared
        // adapter, not this provider, must apply the security boundary.
        collectTimeSheetReadRows: async () => rows,
      },
    };
    registerTimeSource('test-time-source', () => provider as any, { servesCapability: 'co-managed' });
    const service = serviceFor(f.tenantId);
    const actor = contextFor(f.tenantId, f.actor);

    // Owners see their own provider row; ordinary readers cannot widen by omitting,
    // explicitly supplying, or conflicting user filters.
    grants.byUser.set(f.actor, new Set());
    const ownerPage = await service.list({ page: 1, limit: 1 } as any, actor);
    expect(ownerPage.data.map((row: any) => row.id)).toEqual(['provider-own']);
    expect(ownerPage.data[0].total_hours).toBe(1);
    expect(ownerPage.data[0]).not.toHaveProperty('comments');
    expect((await service.list({ page: 1, limit: 1 } as any, actor)).total).toBe(1);
    expect(await service.list({ page: 2, limit: 1 } as any, actor)).toMatchObject({ data: [], total: 1 });
    expect(await service.getById('provider-own', actor)).toMatchObject({ id: 'provider-own' });
    const ownerDetails = await service.getWithDetails('provider-own', actor);
    expect(ownerDetails).toMatchObject({ id: 'provider-own', comments: [{ comment: 'own private comment' }] });
    expect(JSON.stringify(ownerDetails)).not.toContain('foreign nested secret');
    expect(await service.getTimeSheetEntries('provider-own', actor)).toHaveLength(1);
    expect(await service.getTimeSheetSummary('provider-own', actor)).toMatchObject({ total_hours: 1, billable_hours: 0, non_billable_hours: 1 });
    expect(await service.getTimeSheetComments('provider-own', actor)).toEqual([{ time_sheet_id: 'provider-own', tenant: f.tenantId, comment: 'own private comment' }]);
    expect((await service.list({ page: 1, limit: 25, filters: { user_id: unrelated } } as any, actor)).data).toEqual([]);
    expect((await service.list({ page: 1, limit: 25 } as any, actor, { user_id: unrelated } as any)).data).toEqual([]);
    expect(await service.search({ query: 'x', user_ids: [unrelated] } as any, actor)).toEqual([]);
    expect(await service.getById('provider-managed', actor)).toBeNull();
    expect(await service.getWithDetails('provider-managed', actor)).toBeNull();
    expect(await service.getTimeSheetEntries('provider-managed', actor)).toEqual([]);
    expect(await service.getTimeSheetSummary('provider-managed', actor)).toBeNull();
    expect(await service.getTimeSheetComments('provider-managed', actor)).toEqual([]);

    // Existing delegation policy permits a manager with approve to read managed subjects.
    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    const delegated = await service.list({ page: 1, limit: 1, sort: 'period_start', order: 'asc' } as any, actor);
    expect(delegated.data.map((row: any) => row.id)).toEqual(['provider-own']);
    expect(delegated.total).toBe(2); // count was resolved over the scope before pagination
    expect((await service.list({ page: 2, limit: 1, sort: 'period_start', order: 'asc' } as any, actor)).data.map((row: any) => row.id)).toEqual(['provider-managed']);
    expect((await service.list({ page: 1, limit: 25, filters: { user_id: unrelated } } as any, actor)).data).toEqual([]);
    expect(await service.search({ query: 'x' } as any, actor)).toHaveLength(2);
    expect(await service.getWithDetails('provider-managed', actor)).toMatchObject({ id: 'provider-managed' });
    expect(await service.getTimeSheetEntries('provider-managed', actor)).toHaveLength(1);
    expect(await service.getTimeSheetComments('provider-managed', actor)).toHaveLength(1);
    expect(await service.getTimeSheetSummary('provider-unrelated', actor)).toBeNull();
    expect(await service.getTimeSheetComments('provider-unrelated', actor)).toEqual([]);

    // read_all widens only within the actor's tenant and keeps aggregate values scoped.
    grants.byUser.set(f.actor, new Set(['time_sheet:read_all']));
    expect((await service.list({ page: 1, limit: 25 } as any, actor)).total).toBe(3);
    expect((await service.search({ query: 'x' } as any, actor)).map((row: any) => row.id)).toHaveLength(3);
    expect(await service.getStatistics(actor)).toMatchObject({ total_time_sheets: 3, total_hours: 7, pending_approval: 1, approved_this_period: 1 });
    expect(await service.getById('provider-other-tenant', actor)).toBeNull();
    expect(await service.getWithDetails('provider-other-tenant', actor)).toBeNull();
    expect(await service.getTimeSheetEntries('provider-other-tenant', actor)).toEqual([]);
    expect(await service.getTimeSheetSummary('provider-other-tenant', actor)).toBeNull();
    expect(await service.getTimeSheetComments('provider-other-tenant', actor)).toEqual([]);

    // Delegated ordering uses the resolved API field, keeps nullable values last
    // in either direction, and orders before page slicing while totals use filters.
    const periodAsc = await service.list({ page: 2, limit: 1, sort: 'period_start', order: 'asc' } as any, actor);
    expect(periodAsc.data.map((row: any) => row.id)).toEqual(['provider-managed']);
    expect(periodAsc.total).toBe(3);
    expect((await service.list({ page: 1, limit: 1, sort: 'period_end', order: 'desc' } as any, actor)).data.map((row: any) => row.id)).toEqual(['provider-unrelated']);
    expect((await service.list({ page: 1, limit: 3, sort: 'submitted_at', order: 'asc' } as any, actor)).data.map((row: any) => row.id)).toEqual([
      'provider-own', 'provider-managed', 'provider-unrelated',
    ]);
    expect((await service.list({ page: 1, limit: 3, sort: 'submitted_at', order: 'desc' } as any, actor)).data.map((row: any) => row.id)).toEqual([
      'provider-managed', 'provider-own', 'provider-unrelated',
    ]);
    expect((await service.list({ page: 1, limit: 3, sort: 'approved_at', order: 'asc' } as any, actor)).data.map((row: any) => row.id)).toEqual([
      'provider-unrelated', 'provider-own', 'provider-managed',
    ]);
    expect((await service.list({ page: 1, limit: 3, sort: 'approved_at', order: 'desc' } as any, actor)).data.map((row: any) => row.id)).toEqual([
      'provider-own', 'provider-unrelated', 'provider-managed',
    ]);

    const noonUtc = '2025-03-10T12:00:00Z';
    expect(await service.list({ page: 1, limit: 25 } as any, actor, { submitted_from: noonUtc } as any)).toMatchObject({
      data: [{ id: 'provider-managed' }], total: 1,
    });
    expect(await service.list({ page: 1, limit: 25 } as any, actor, { submitted_to: noonUtc } as any)).toMatchObject({
      data: [{ id: 'provider-own' }], total: 1,
    });
    expect(await service.list({ page: 1, limit: 25 } as any, actor, { submitted_from: '2025-03-10T08:00:00-04:00' } as any)).toMatchObject({
      data: [{ id: 'provider-managed' }], total: 1,
    });
    expect(await service.list({ page: 1, limit: 25 } as any, actor, { approved_from: '2025-03-11T12:00:00Z' } as any)).toMatchObject({
      data: [{ id: 'provider-own' }], total: 1,
    });
    expect(await service.list({ page: 1, limit: 25 } as any, actor, { approved_to: '2025-03-11T12:00:00Z' } as any)).toMatchObject({
      data: [{ id: 'provider-unrelated' }], total: 1,
    });
    expect(await service.list({ page: 1, limit: 1, sort: 'period_start', order: 'asc' } as any, actor, { period_start_to: '2025-03-11' } as any)).toMatchObject({
      data: [{ id: 'provider-own' }], total: 2,
    });

    // Unsupported ranges are rejected before filtering, even with no rows.
    rows.splice(0, rows.length);
    await expect(service.list({ page: 1, limit: 25 } as any, actor, { created_from: '2025-03-10T12:00:00Z' } as any))
      .rejects.toThrow(/Created and updated date filters are not supported/);
  });

  it.each(['date_from', 'date_to'] as const)('filters delegated search %s using normalized calendar dates', async (bound) => {
    const f = await seed();
    const rows = [
      { id: 'search-date-string', tenant: f.tenantId, user_id: f.actor, user_name: 'Date Search', period_start: '2026-01-05', period_end: '2026-01-12', time_entries: [], comments: [] },
      { id: 'search-date-value', tenant: f.tenantId, user_id: f.actor, user_name: 'Date Search', period_start: new Date(2026, 0, 5), period_end: new Date(2026, 0, 12), time_entries: [], comments: [] },
      { id: 'search-outside-value', tenant: f.tenantId, user_id: f.actor, user_name: 'Date Search', period_start: new Date(2026, 0, 1), period_end: new Date(2026, 0, 15), time_entries: [], comments: [] },
      { id: 'search-missing-date', tenant: f.tenantId, user_id: f.actor, user_name: 'Date Search', period_start: null, period_end: null, time_entries: [], comments: [] },
    ];
    registerTimeSource('delegated-search-date-test-source', () => ({
      kind: 'delegated-search-date-test-source',
      rest: { collectTimeSheetReadRows: async () => rows },
    } as any), { servesCapability: 'co-managed' });

    const result = await serviceFor(f.tenantId).search({
      query: 'Date Search',
      [bound]: bound === 'date_from' ? '2026-01-05' : '2026-01-12',
    } as any, contextFor(f.tenantId, f.actor));
    expect(result.map((row: any) => row.id).sort()).toEqual(['search-date-string', 'search-date-value']);
  });

  it('exports only rows inside the shared registered-source subject and tenant scope', async () => {
    const f = await seed();
    const managed = await seedUser(f.tenantId, 'ExportManaged');
    const unrelated = await seedUser(f.tenantId, 'ExportUnrelated');
    const otherTenant = await seed();
    await tenantTable(f.tenantId, 'users').where({ user_id: managed }).update({ reports_to: f.actor });
    const rows = [
      { id: 'export-own', tenant: f.tenantId, user_id: f.actor, time_entries: [], comments: [] },
      { id: 'export-managed', tenant: f.tenantId, user_id: managed, time_entries: [], comments: [] },
      { id: 'export-unrelated', tenant: f.tenantId, user_id: unrelated, time_entries: [], comments: [] },
      { id: 'export-foreign', tenant: otherTenant.tenantId, user_id: otherTenant.actor, time_entries: [], comments: [] },
    ];
    registerTimeSource('export-test-time-source', () => ({
      kind: 'export-test-time-source',
      rest: { collectTimeSheetReadRows: async () => rows },
    } as any), { servesCapability: 'co-managed' });
    configureRouteBoundary(f.tenantId, f.actor);
    grants.byUser.set(f.actor, new Set(['time_sheet:read']));

    const exportRows = async () => {
      const response = await exportTimeSheetsRoute(new Request(
        `http://localhost/api/v1/time-sheets/export?format=json`,
        { headers: { 'x-api-key': 'route-test-api-key', 'x-tenant-id': f.tenantId } },
      ));
      expect(response.status).toBe(200);
      const body = await response.json() as any;
      return body.data;
    };

    expect((await exportRows()).map((row: any) => row.id)).toEqual(['export-own']);
    grants.byUser.set(f.actor, new Set(['time_sheet:read', 'time_sheet:approve']));
    expect((await exportRows()).map((row: any) => row.id).sort()).toEqual(['export-managed', 'export-own'].sort());
    grants.byUser.set(f.actor, new Set(['time_sheet:read', 'time_sheet:read_all']));
    expect((await exportRows()).map((row: any) => row.id).sort()).toEqual([
      'export-managed', 'export-own', 'export-unrelated',
    ].sort());
  });

  it.each(['period_start', 'period_end'] as const)('sorts delegated %s calendar dates before pagination for Date and string values', async (sort) => {
    const f = await seed();
    const capability = await import('@alga-psa/core/capability');
    vi.mocked(capability.serves).mockResolvedValue({ served: true } as any);
    const rows = [
      { id: 'z-earlier', user_id: f.actor, period_start: new Date(2026, 10, 5), period_end: new Date(2026, 10, 12) },
      { id: 'a-later', user_id: f.actor, period_start: new Date(2026, 10, 6), period_end: new Date(2026, 10, 13) },
      { id: 'm-equal-earlier', user_id: f.actor, period_start: '2026-11-05', period_end: '2026-11-12' },
      { id: 'hidden', user_id: f.subject, period_start: new Date(2020, 0, 1), period_end: new Date(2020, 0, 8) },
    ].map((row) => ({ ...row, tenant: f.tenantId, time_entries: [], comments: [] }));
    registerTimeSource('calendar-date-test-source', () => ({
      kind: 'calendar-date-test-source',
      rest: { collectTimeSheetReadRows: async () => rows },
    } as any), { servesCapability: 'co-managed' });
    const service = serviceFor(f.tenantId);
    const actor = contextFor(f.tenantId, f.actor);

    for (const order of ['asc', 'desc'] as const) {
      const expected = order === 'asc'
        ? ['m-equal-earlier', 'z-earlier', 'a-later']
        : ['a-later', 'z-earlier', 'm-equal-earlier'];
      for (let page = 1; page <= expected.length; page++) {
        const result = await service.list({ page, limit: 1, sort, order }, actor);
        expect(result.total).toBe(3);
        expect(result.data.map((row: any) => row.id)).toEqual([expected[page - 1]]);
      }
    }

    const filtered = await service.list({ page: 1, limit: 1, sort, order: 'asc' }, actor, {
      period_start_to: '2026-11-05',
    } as any);
    expect(filtered.total).toBe(2);
    expect(filtered.data.map((row: any) => row.id)).toEqual(['m-equal-earlier']);
  });

  it('fails closed when a registered reader cannot provide the raw collection for shared scoping', async () => {
    const f = await seed();
    let unsafeHandlerCalled = false;
    registerTimeSource('unscoped-test-time-source', () => ({
      kind: 'unscoped-test-time-source',
      rest: { sheets: { list: async () => {
        unsafeHandlerCalled = true;
        return { handled: true, value: { data: [], total: 0 } };
      } } },
    } as any), { servesCapability: 'co-managed' });

    await expect(serviceFor(f.tenantId).list({ page: 1, limit: 25 } as any, contextFor(f.tenantId, f.actor)))
      .rejects.toThrow(/unpaged time-sheet read collection is required/);
    expect(unsafeHandlerCalled).toBe(false);
  });

  it('lifecycle transitions require their own permission and atomically synchronize entries', async () => {
    const f = await seed();
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.actor);
    const sheet = await service.create({ period_id: f.periodId }, ctx);
    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.actor, time_sheet_id: sheet.id,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'DRAFT', created_at: db.fn.now(), updated_at: db.fn.now(),
    });

    grants.byUser.set(f.actor, new Set(['time_sheet:update']));
    await expect(runWithTenant(f.tenantId, () => service.approveTimeSheet(sheet.id, {}, ctx))).rejects.toBeInstanceOf(ForbiddenError);
    expect((await tenantTable(f.tenantId, 'time_sheets').where({ id: sheet.id }).first()).approval_status).toBe('DRAFT');
    expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).approval_status).toBe('DRAFT');

    grants.byUser.set(f.actor, new Set(['time_sheet:submit']));
    await service.submitTimeSheet(sheet.id, {}, ctx);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheet.id }).first()).toMatchObject({ approval_status: 'SUBMITTED' });
    expect((await tenantTable(f.tenantId, 'time_sheets').where({ id: sheet.id }).first()).submitted_at).not.toBeNull();
    expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).approval_status).toBe('SUBMITTED');

    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    grantRival(f); // a second approver exists, so the owner may not approve their own sheet
    const submittedSheetBeforeApproval = await tenantTable(f.tenantId, 'time_sheets').where({ id: sheet.id }).first();
    const submittedEntryBeforeApproval = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first();
    const submittedCommentsBeforeApproval = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheet.id }).select('*');
    await expect(runWithTenant(f.tenantId, () => service.approveTimeSheet(sheet.id, { approval_notes: 'cannot self approve' }, ctx)))
      .rejects.toBeInstanceOf(ForbiddenError);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheet.id }).first()).toEqual(submittedSheetBeforeApproval);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).toEqual(submittedEntryBeforeApproval);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheet.id }).select('*')).toEqual(submittedCommentsBeforeApproval);
  });

  it.each(['DRAFT', 'CHANGES_REQUESTED'] as const)(
    'UI approval rejects %s and leaves sheet, entries, and comments unchanged', async (status) => {
      const f = await seed();
      const { sheetId } = await seedUiApprovalSheet(f, status);
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
      const beforeSheet = await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first();
      const beforeEntries = await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: sheetId }).orderBy('entry_id').select('*');
      const beforeComments = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).orderBy('comment_id').select('*');

      const result = await approveTimeSheetAction(sheetId, f.actor);

      expect(result).toMatchObject({ actionError: expect.any(String) });
      expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).toEqual(beforeSheet);
      expect(await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: sheetId }).orderBy('entry_id').select('*')).toEqual(beforeEntries);
      expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).orderBy('comment_id').select('*')).toEqual(beforeComments);
    }
  );

  it('UI approval persists the authorized approval for another subject', async () => {
    const f = await seed();
    const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
    actAsUiApprover(f);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));

    const result = await approveTimeSheetAction(sheetId, f.actor);

    expect(result).toBeUndefined();
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first())
      .toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor });
    expect((await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).approved_at).not.toBeNull();
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first())
      .toMatchObject({ approval_status: 'APPROVED' });
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).orderBy('created_at'))
      .toMatchObject([{ comment: 'seed comment', is_approver: false }, { comment: 'Time sheet approved', user_id: f.actor, is_approver: true }]);
  });

  it('UI approval serializes concurrent requests that both wait on the submitted row', async () => {
    const f = await seed();
    const { sheetId } = await seedUiApprovalSheet(f, 'SUBMITTED');
    actAsUiApprover(f);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));

    let release!: () => void;
    let locked!: () => void;
    const releaseLock = new Promise<void>((resolve) => { release = resolve; });
    const lockAcquired = new Promise<void>((resolve) => { locked = resolve; });
    const lockHolder = db.transaction(async (trx) => {
      await tenantDb(trx, f.tenantId).table('time_sheets').where({ id: sheetId }).forUpdate().first();
      locked();
      await releaseLock;
    });
    await lockAcquired;
    try {
      const first = approveTimeSheetAction(sheetId, f.actor);
      const second = approveTimeSheetAction(sheetId, f.actor);
      const deadline = Date.now() + 5000;
      let blockedQueries = 0;
      while (Date.now() < deadline && blockedQueries < 2) {
        const query = await db.raw(`
          SELECT count(*)::int AS count
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND query ILIKE '%time_sheets%'
        `);
        blockedQueries = Number(query.rows[0]?.count ?? 0);
        if (blockedQueries < 2) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(blockedQueries).toBeGreaterThanOrEqual(2);
      release();
      await lockHolder;
      const results = await Promise.all([first, second]);
      expect(results.filter((result) => result === undefined)).toHaveLength(1);
      expect(results.filter((result) => result !== undefined)).toHaveLength(1);
    } finally {
      release();
      await lockHolder;
    }

    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first())
      .toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor });
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId, is_approver: true })).toHaveLength(1);
  });

  it('UI bulk approval cannot overwrite a single approval that wins the row lock', async () => {
    const f = await seed();
    const otherApprover = await seedUser(f.tenantId, 'OtherApprover');
    const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
    grants.byUser.set(otherApprover, new Set(['time_sheet:approve', 'time_sheet:read_all']));

    const [singleResult, bulkResult] = await queueTwoUiApprovalsBehindSheetLock(
      f.tenantId,
      sheetId,
      () => {
        actAsUiApprover(f, f.actor);
        return approveTimeSheetAction(sheetId, f.actor);
      },
      () => {
        actAsUiApprover(f, otherApprover);
        return bulkApproveTimeSheets([sheetId], otherApprover);
      }
    );

    expect(singleResult).toBeUndefined();
    expect(bulkResult).toMatchObject({ actionError: expect.any(String) });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first())
      .toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor });
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first())
      .toMatchObject({ approval_status: 'APPROVED' });
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId, is_approver: true }))
      .toMatchObject([{ user_id: f.actor, comment: 'Time sheet approved' }]);
  });

  it('UI bulk approvals serialize competing batches without overwriting the first approver', async () => {
    const f = await seed();
    const otherApprover = await seedUser(f.tenantId, 'OtherApprover');
    const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
    grants.byUser.set(otherApprover, new Set(['time_sheet:approve', 'time_sheet:read_all']));

    const [firstResult, staleResult] = await queueTwoUiApprovalsBehindSheetLock(
      f.tenantId,
      sheetId,
      () => {
        actAsUiApprover(f, f.actor);
        return bulkApproveTimeSheets([sheetId], f.actor);
      },
      () => {
        actAsUiApprover(f, otherApprover);
        return bulkApproveTimeSheets([sheetId], otherApprover);
      }
    );

    expect(firstResult).toEqual({ success: true });
    expect(staleResult).toMatchObject({ actionError: expect.any(String) });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first())
      .toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor });
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first())
      .toMatchObject({ approval_status: 'APPROVED' });
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId, is_approver: true })).toHaveLength(0);
  });

  it('UI bulk approval rolls back earlier sheet transitions when a later sheet is stale', async () => {
    const f = await seed();
    const submitted = await seedUiApprovalSheet(f, 'SUBMITTED');
    const draft = await seedUiApprovalSheet(f, 'DRAFT');
    actAsUiApprover(f);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
    const ids = [submitted.sheetId, draft.sheetId];
    const beforeSheets = await tenantTable(f.tenantId, 'time_sheets').whereIn('id', ids).orderBy('id').select('*');
    const beforeEntries = await tenantTable(f.tenantId, 'time_entries').whereIn('time_sheet_id', ids).orderBy('entry_id').select('*');
    const beforeComments = await tenantTable(f.tenantId, 'time_sheet_comments').whereIn('time_sheet_id', ids).orderBy('comment_id').select('*');

    const result = await bulkApproveTimeSheets(ids, f.actor);

    expect(result).toMatchObject({ actionError: expect.any(String) });
    expect(await tenantTable(f.tenantId, 'time_sheets').whereIn('id', ids).orderBy('id').select('*')).toEqual(beforeSheets);
    expect(await tenantTable(f.tenantId, 'time_entries').whereIn('time_sheet_id', ids).orderBy('entry_id').select('*')).toEqual(beforeEntries);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').whereIn('time_sheet_id', ids).orderBy('comment_id').select('*')).toEqual(beforeComments);
  });

  it('UI approval keeps self-approval and subject authorization restrictions', async () => {
    const f = await seed();
    const self = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
    const unrelated = await seedUiApprovalSheet(f, 'SUBMITTED');
    actAsUiApprover(f);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    grantRival(f);

    const selfBefore = await tenantTable(f.tenantId, 'time_sheets').where({ id: self.sheetId }).first();
    const selfResult = await approveTimeSheetAction(self.sheetId, f.actor);
    expect(selfResult).toMatchObject({ permissionError: expect.any(String) });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: self.sheetId }).first()).toEqual(selfBefore);

    const unrelatedBefore = await tenantTable(f.tenantId, 'time_sheets').where({ id: unrelated.sheetId }).first();
    const unrelatedResult = await approveTimeSheetAction(unrelated.sheetId, f.actor);
    expect(unrelatedResult).toMatchObject({ permissionError: expect.any(String) });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: unrelated.sheetId }).first()).toEqual(unrelatedBefore);
  });

  it('self-approval refusals return a user-facing permission error and leave sheet, entries and comments untouched (single, request-changes and bulk)', async () => {
    const f = await seed();
    const self = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
    const other = await seedUiApprovalSheet(f, 'SUBMITTED');
    actAsUiApprover(f);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
    grantRival(f);
    const ids = [self.sheetId, other.sheetId];
    const snapshot = async () => ({
      sheets: await tenantTable(f.tenantId, 'time_sheets').whereIn('id', ids).orderBy('id').select('*'),
      entries: await tenantTable(f.tenantId, 'time_entries').whereIn('time_sheet_id', ids).orderBy('entry_id').select('*'),
      comments: await tenantTable(f.tenantId, 'time_sheet_comments').whereIn('time_sheet_id', ids).orderBy('comment_id').select('*'),
      notes: await tenantTable(f.tenantId, 'time_sheet_notes').whereIn('time_sheet_id', ids).orderBy('created_at').select('*'),
    });
    const before = await snapshot();
    const refusal = {
      permissionError: 'Approvers cannot approve their own time submissions.',
      messageKey: 'msp/time-entry:errors.timeSheet.selfApprovalDenied',
    };

    expect(await approveTimeSheetAction(self.sheetId, f.actor)).toEqual(refusal);
    expect(await snapshot()).toEqual(before);

    const { requestChangesForTimeSheet } = await import('@alga-psa/scheduling/actions/timeSheetActions');
    expect(await requestChangesForTimeSheet(self.sheetId, f.actor)).toEqual(refusal);
    expect(await snapshot()).toEqual(before);

    // A mixed bulk approval skips the approver's own sheet (in either order) and approves the rest;
    // see 'UI bulk approval skips the approver's own sheet' below. Only-own selections stay refused.
    expect(await bulkApproveTimeSheets([self.sheetId], f.actor)).toEqual(refusal);
    expect(await snapshot()).toEqual(before);
  });

  it("a policy refusal of someone else's sheet is not reported as self-approval (single and bulk, UI and REST)", async () => {
    const f = await seed();
    const other = await seedUiApprovalSheet(f, 'SUBMITTED');
    const mine = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
    actAsUiApprover(f);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
    // The approver may act for the employee (read_all) but the approval policy only lets them approve their own records.
    approvalBundleRules.rules = [{ resource: 'time_entry', action: 'approve', templateKey: 'own' }];
    const ids = [other.sheetId, mine.sheetId];
    const snapshot = async () => ({
      sheets: await tenantTable(f.tenantId, 'time_sheets').whereIn('id', ids).orderBy('id').select('*'),
      entries: await tenantTable(f.tenantId, 'time_entries').whereIn('time_sheet_id', ids).orderBy('entry_id').select('*'),
      comments: await tenantTable(f.tenantId, 'time_sheet_comments').whereIn('time_sheet_id', ids).orderBy('comment_id').select('*'),
    });
    const before = await snapshot();
    const refusal = {
      permissionError: "Permission denied: You are not authorized to approve this user's time",
      messageKey: 'msp/time-entry:errors.timeSheet.approveSubjectDenied',
    };

    expect(await approveTimeSheetAction(other.sheetId, f.actor)).toEqual(refusal);
    // A non-self refusal rolls back the whole batch, even with the approver's own sheet in it.
    expect(await bulkApproveTimeSheets([mine.sheetId, other.sheetId], f.actor)).toEqual(refusal);
    expect(await snapshot()).toEqual(before);

    // REST: a 403 that never claims self-approval.
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.actor);
    const rest = runWithTenant(f.tenantId, () => service.approveTimeSheet(other.sheetId, { approval_notes: 'no' }, ctx));
    await expect(rest).rejects.toBeInstanceOf(ForbiddenError);
    await expect(rest).rejects.not.toThrow(/own time submissions/);
    expect(await snapshot()).toEqual(before);
  });

  it("UI bulk approval skips the approver's own sheet and approves the other employee's sheet", async () => {
    const f = await seed();
    const self = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
    const other = await seedUiApprovalSheet(f, 'SUBMITTED');
    actAsUiApprover(f);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
    grantRival(f);
    const snapshotSelf = async () => ({
      sheet: await tenantTable(f.tenantId, 'time_sheets').where({ id: self.sheetId }).first(),
      entries: await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: self.sheetId }).orderBy('entry_id').select('*'),
      comments: await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: self.sheetId }).orderBy('comment_id').select('*'),
      notes: await tenantTable(f.tenantId, 'time_sheet_notes').where({ time_sheet_id: self.sheetId }).orderBy('created_at').select('*'),
    });
    const selfBefore = await snapshotSelf();

    // The own sheet comes second: the approvable sheet before it must NOT roll back with it.
    const result = await bulkApproveTimeSheets([other.sheetId, self.sheetId], f.actor);

    expect(result).toEqual({ success: true, skipped: [{ time_sheet_id: self.sheetId, reason: 'self_approval' }] });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: other.sheetId }).first())
      .toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor, approved_at: expect.anything() });
    const otherEntries = await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: other.sheetId }).select('approval_status');
    expect(otherEntries.length).toBeGreaterThan(0);
    expect(otherEntries.every((entry: any) => entry.approval_status === 'APPROVED')).toBe(true);
    expect(await snapshotSelf()).toEqual(selfBefore);
    expect(selfBefore.sheet.approval_status).toBe('SUBMITTED');
  });

  describe('every lifecycle writer goes through the shared row-locked engine', () => {
    const snapshot = async (tenantId: string, sheetId: string) => ({
      sheet: await tenantTable(tenantId, 'time_sheets').where({ id: sheetId }).first(),
      entries: await tenantTable(tenantId, 'time_entries').where({ time_sheet_id: sheetId }).orderBy('entry_id').select('*'),
      comments: await tenantTable(tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).orderBy('comment_id').select('*'),
    });

    async function approveSheet(tenantId: string, sheetId: string, approverId: string, invoiced = false) {
      await tenantTable(tenantId, 'time_sheets').where({ id: sheetId })
        .update({ approval_status: 'APPROVED', approved_by: approverId, approved_at: db.fn.now() });
      await tenantTable(tenantId, 'time_entries').where({ time_sheet_id: sheetId })
        .update({ approval_status: 'APPROVED', invoiced });
    }

    async function addSibling(tenantId: string, entryId: string, overrides: Record<string, unknown>) {
      const source = await tenantTable(tenantId, 'time_entries').where({ entry_id: entryId }).first();
      const siblingId = uuidv4();
      await tenantTable(tenantId, 'time_entries').insert({ ...source, entry_id: siblingId, ...overrides });
      return siblingId;
    }

    const uiSubmit = async (sheetId: string) =>
      (await import('@alga-psa/scheduling/actions/timeSheetOperations')).submitTimeSheet(sheetId);
    const uiRequestChanges = async (sheetId: string, approverId: string) =>
      (await import('@alga-psa/scheduling/actions/timeSheetActions')).requestChangesForTimeSheet(sheetId, approverId);
    const uiEntryReview = async (entryId: string, approvalStatus: 'APPROVED' | 'CHANGES_REQUESTED' | 'SUBMITTED' | 'DRAFT', changeRequestComment?: string) =>
      (await import('@alga-psa/scheduling/actions/timeEntryCrudActions')).updateTimeEntryApprovalStatus({ entryId, approvalStatus, changeRequestComment });

    const OWNER_GRANTS = ['time_sheet:submit', 'time_sheet:read'];
    const APPROVER_GRANTS = ['time_sheet:approve', 'time_sheet:read_all'];

    const reviewGrants = [...APPROVER_GRANTS, 'time_entry:approve'];

    async function reviewEntry(
      f: Awaited<ReturnType<typeof seed>>,
      actorId: string,
      entryId: string,
      channel: 'UI' | 'REST',
      outcome: 'APPROVED' | 'CHANGES_REQUESTED',
      note: string,
    ): Promise<{ ok: boolean; error?: unknown }> {
      if (channel === 'UI') {
        actAsUiApprover(f, actorId);
        const result = await uiEntryReview(entryId, outcome, note);
        return { ok: result === undefined, error: result };
      }
      const { TimeEntryService } = await import('@/lib/api/services/TimeEntryService');
      const service = new TimeEntryService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: f.tenantId });
      const ctx = contextFor(f.tenantId, actorId);
      return runWithTenant(f.tenantId, async () => {
        if (outcome === 'APPROVED') {
          try {
            const result = await service.approveTimeEntries({ entry_ids: [entryId] }, ctx);
            return { ok: result.approved_count === 1 };
          } catch (error) {
            return { ok: false, error };
          }
        }
        const [result] = await service.requestChanges({ entry_ids: [entryId], change_reason: note }, ctx);
        return { ok: result.success, error: result.error };
      });
    }

    const entryHistory = (tenantId: string, entryId: string) =>
      tenantTable(tenantId, 'time_entry_change_requests').where({ time_entry_id: entryId }).orderBy('change_request_id').select('*');

    it.each(['whole sheet', 'selected entry'] as const)(
      'refuses lifecycle approval of a mixed-owner %s without writes', async (scope) => {
        const f = await seed();
        const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
        const otherOwner = await seedUser(f.tenantId, 'Other owner');
        const foreignEntryId = await addSibling(f.tenantId, entryId, { user_id: otherOwner });
        actAsUiApprover(f);
        grants.byUser.set(f.actor, new Set(reviewGrants));
        const before = await snapshot(f.tenantId, sheetId);

        const result = scope === 'whole sheet'
          ? await approveTimeSheetAction(sheetId, f.actor)
          : await uiEntryReview(foreignEntryId, 'APPROVED');
        expect(result).toMatchObject({ actionError: expect.any(String) });
        expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
        expect(await entryHistory(f.tenantId, foreignEntryId)).toEqual([]);
      },
    );

    it.each([
      ['UI', 'APPROVED', 'REST', 'APPROVED'],
      ['REST', 'APPROVED', 'REST', 'APPROVED'],
      ['UI', 'CHANGES_REQUESTED', 'UI', 'CHANGES_REQUESTED'],
      ['REST', 'CHANGES_REQUESTED', 'REST', 'CHANGES_REQUESTED'],
      ['REST', 'APPROVED', 'UI', 'CHANGES_REQUESTED'],
      ['UI', 'CHANGES_REQUESTED', 'REST', 'APPROVED'],
    ] as const)(
      'selected review contention keeps the winning %s %s ahead of %s %s', async (first, win, second, lose) => {
        const f = await seed();
        const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
        const siblingId = await addSibling(f.tenantId, entryId, {});
        const competitor = await seedUser(f.tenantId, 'Second reviewer');
        for (const reviewer of [f.actor, competitor]) {
          grants.byUser.set(reviewer, new Set(reviewGrants));
        }
        const before = await snapshot(f.tenantId, sheetId);
        const [winner, loser] = await queueTwoUiApprovalsBehindSheetLock(
          f.tenantId,
          sheetId,
          () => reviewEntry(f, f.actor, entryId, first, win, 'winning note'),
          () => reviewEntry(f, competitor, entryId, second, lose, 'stale note'),
        );

        expect(winner).toMatchObject({ ok: true });
        expect(loser).toMatchObject({ ok: false, error: expect.anything() });
        const after = await snapshot(f.tenantId, sheetId);
        const reviewedEntry = after.entries.find((entry) => entry.entry_id === entryId);
        expect(reviewedEntry).toMatchObject({ approval_status: win, updated_by: f.actor });
        expect(after.entries.find((entry) => entry.entry_id === siblingId))
          .toEqual(before.entries.find((entry) => entry.entry_id === siblingId));
        expect(after.sheet).toEqual({
          ...before.sheet,
          approval_status: win === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'SUBMITTED',
        });
        expect(after.comments).toEqual(before.comments);
        const history = await entryHistory(f.tenantId, entryId);
        expect(history).toEqual(
          first === 'UI' && win === 'CHANGES_REQUESTED'
            ? [expect.objectContaining({ comment: 'winning note', created_by: f.actor })]
            : [],
        );

        expect(await reviewEntry(f, competitor, siblingId, second, 'APPROVED', 'sibling review'))
          .toMatchObject({ ok: true });
        const withSibling = await snapshot(f.tenantId, sheetId);
        expect(withSibling.entries.find((entry) => entry.entry_id === siblingId))
          .toMatchObject({ approval_status: 'APPROVED', updated_by: competitor });
        expect(withSibling.entries.find((entry) => entry.entry_id === entryId)).toEqual(reviewedEntry);
        expect(await entryHistory(f.tenantId, entryId)).toEqual(history);
      },
    );

    it.each([
      ['UI', 'flag only'], ['REST', 'flag only'],
      ['UI', 'link only'], ['REST', 'link only'],
      ['UI', 'uninvoiced'], ['REST', 'uninvoiced'],
    ] as const)(
      '%s resubmission checks sibling billing state %s', async (channel, billing) => {
        const f = await seed();
        const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
        const siblingId = await addSibling(f.tenantId, entryId, {});
        grants.byUser.set(f.actor, new Set(reviewGrants));
        grants.byUser.set(f.subject, new Set(OWNER_GRANTS));
        expect(await reviewEntry(f, f.actor, entryId, 'UI', 'CHANGES_REQUESTED', 'revise this'))
          .toMatchObject({ ok: true });
        expect(await reviewEntry(f, f.actor, siblingId, 'REST', 'APPROVED', 'approve sibling'))
          .toMatchObject({ ok: true });
        if (billing === 'flag only') {
          await tenantTable(f.tenantId, 'time_entries').where({ entry_id: siblingId }).update({ invoiced: true });
        }
        if (billing === 'link only') {
          const clientId = uuidv4();
          const invoiceId = uuidv4();
          await tenantTable(f.tenantId, 'clients').insert({
            tenant: f.tenantId, client_id: clientId, client_name: 'Resubmission fixture', billing_cycle: 'monthly',
          });
          await tenantTable(f.tenantId, 'invoices').insert({
            tenant: f.tenantId, invoice_id: invoiceId, client_id: clientId,
            invoice_number: 'RESUBMIT-1', invoice_date: new Date(), due_date: new Date(),
            total_amount: 0, status: 'draft',
          });
          await tenantTable(f.tenantId, 'invoice_time_entries').insert({
            tenant: f.tenantId, invoice_time_entry_id: uuidv4(), invoice_id: invoiceId, entry_id: siblingId,
          });
        }
        const state = async () => ({
          ...await snapshot(f.tenantId, sheetId),
          changeRequests: await entryHistory(f.tenantId, entryId),
          invoices: await tenantTable(f.tenantId, 'invoices').select('*'),
          links: await tenantTable(f.tenantId, 'invoice_time_entries').select('*'),
        });
        const before = await state();
        expect(before.entries.find((entry) => entry.entry_id === siblingId))
          .toMatchObject({ approval_status: 'APPROVED', invoiced: billing === 'flag only' });

        actAsUiApprover(f, f.subject);
        const restSubmit = () => runWithTenant(f.tenantId, () =>
          serviceFor(f.tenantId).submitTimeSheet(sheetId, {}, contextFor(f.tenantId, f.subject)));
        if (billing === 'uninvoiced') {
          const result = channel === 'UI' ? await uiSubmit(sheetId) : await restSubmit();
          expect(result).toMatchObject({ approval_status: 'SUBMITTED' });
          const after = await state();
          expect(after.entries.map((entry) => entry.approval_status)).toEqual(['SUBMITTED', 'SUBMITTED']);
          expect(after.changeRequests).toEqual(before.changeRequests);
        } else {
          if (channel === 'UI') {
            expect(await uiSubmit(sheetId)).toMatchObject({ actionError: expect.stringContaining('invoiced') });
          } else {
            await expect(restSubmit()).rejects.toThrow(new ConflictError(
              'This time sheet contains invoiced time and cannot be reopened.',
            ));
          }
          expect(await state()).toEqual(before);
        }
      },
    );

    // Desk-review probes: an owner submission and a UI request-changes must not reopen approved, invoiced time.
    it.each(['submit', 'requestChanges'] as const)(
      '%s cannot reopen approved invoiced time outside reversal', async (operation) => {
        const f = await seed();
        const { sheetId } = await seedUiApprovalSheet(f, 'SUBMITTED');
        await approveSheet(f.tenantId, sheetId, f.actor, true);
        const actorId = operation === 'submit' ? f.subject : f.actor;
        actAsUiApprover(f, actorId);
        grants.byUser.set(actorId, new Set(operation === 'submit' ? OWNER_GRANTS : APPROVER_GRANTS));
        const before = await snapshot(f.tenantId, sheetId);

        const result = operation === 'submit' ? await uiSubmit(sheetId) : await uiRequestChanges(sheetId, actorId);

        expect(result).toMatchObject({ actionError: expect.any(String) });
        expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
      }
    );

    it.each(['APPROVED', 'SUBMITTED'] as const)('owner submission from %s is refused without writes', async (status) => {
      const f = await seed();
      const { sheetId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      if (status === 'APPROVED') await approveSheet(f.tenantId, sheetId, f.actor);
      actAsUiApprover(f, f.subject);
      grants.byUser.set(f.subject, new Set(OWNER_GRANTS));
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiSubmit(sheetId)).toMatchObject({ actionError: expect.stringContaining(`current state: ${status}`) });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it.each(['DRAFT', 'CHANGES_REQUESTED'] as const)('owner submission from %s synchronizes the sheet and every entry', async (status) => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, status);
      const siblingId = await addSibling(f.tenantId, entryId, {});
      actAsUiApprover(f, f.subject);
      grants.byUser.set(f.subject, new Set(OWNER_GRANTS));

      const result = await uiSubmit(sheetId);

      expect(result).toMatchObject({ id: sheetId, approval_status: 'SUBMITTED' });
      const after = await snapshot(f.tenantId, sheetId);
      expect(after.sheet.approval_status).toBe('SUBMITTED');
      expect(after.sheet.submitted_at).not.toBeNull();
      expect(after.entries.map((entry: any) => [entry.entry_id, entry.approval_status]).sort())
        .toEqual([[entryId, 'SUBMITTED'], [siblingId, 'SUBMITTED']].sort());
    });

    it('owner submission of an empty sheet is refused without writes', async () => {
      const f = await seed();
      const { sheetId } = await seedUiApprovalSheet(f, 'DRAFT');
      await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: sheetId }).del();
      actAsUiApprover(f, f.subject);
      grants.byUser.set(f.subject, new Set(OWNER_GRANTS));
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiSubmit(sheetId)).toMatchObject({ actionError: expect.stringContaining('without time entries') });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it('submission for another user still requires act-on-behalf rights', async () => {
      const f = await seed();
      const { sheetId } = await seedUiApprovalSheet(f, 'DRAFT');
      actAsUiApprover(f, f.actor);
      grants.byUser.set(f.actor, new Set(['time_sheet:submit']));
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiSubmit(sheetId)).toMatchObject({ permissionError: expect.any(String) });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it('UI request-changes on a submitted sheet synchronizes entries, clears approval metadata and records history', async () => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      const siblingId = await addSibling(f.tenantId, entryId, {});
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));

      expect(await uiRequestChanges(sheetId, f.actor)).toBeUndefined();

      const after = await snapshot(f.tenantId, sheetId);
      expect(after.sheet).toMatchObject({ approval_status: 'CHANGES_REQUESTED', approved_by: null, approved_at: null });
      expect(after.entries.map((entry: any) => [entry.entry_id, entry.approval_status]).sort())
        .toEqual([[entryId, 'CHANGES_REQUESTED'], [siblingId, 'CHANGES_REQUESTED']].sort());
      expect(after.comments).toEqual(expect.arrayContaining([
        expect.objectContaining({ comment: 'Changes requested for time sheet', user_id: f.actor, is_approver: true }),
      ]));
    });

    it.each(['APPROVED', 'DRAFT', 'CHANGES_REQUESTED'] as const)(
      'UI request-changes from %s is refused without writes (approved sheets reopen only through reversal)', async (status) => {
        const f = await seed();
        const { sheetId } = await seedUiApprovalSheet(f, status === 'APPROVED' ? 'SUBMITTED' : status);
        if (status === 'APPROVED') await approveSheet(f.tenantId, sheetId, f.actor);
        actAsUiApprover(f);
        grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));
        const before = await snapshot(f.tenantId, sheetId);

        expect(await uiRequestChanges(sheetId, f.actor)).toMatchObject({ actionError: expect.stringContaining(`current state: ${status}`) });
        expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
      }
    );

    it('UI request-changes without approve permission is refused without writes', async () => {
      const f = await seed();
      const { sheetId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(['time_sheet:read_all', 'time_sheet:reverse']));
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiRequestChanges(sheetId, f.actor)).toMatchObject({ permissionError: expect.any(String) });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    // Desk-review probe: reviewing one entry must not reopen an approved parent that holds invoiced time.
    it('entry review cannot reopen a sheet containing invoiced siblings', async () => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      await approveSheet(f.tenantId, sheetId, f.actor);
      await addSibling(f.tenantId, entryId, { invoiced: true });
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiEntryReview(entryId, 'CHANGES_REQUESTED', 'fix this')).toMatchObject({ actionError: expect.any(String) });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it.each([
      ['APPROVED', 'CHANGES_REQUESTED'],
      ['APPROVED', 'APPROVED'],
      ['DRAFT', 'CHANGES_REQUESTED'],
      ['DRAFT', 'APPROVED'],
    ] as const)('entry review on a %s parent (to %s) is refused without writes', async (parent, review) => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, parent === 'APPROVED' ? 'SUBMITTED' : parent);
      if (parent === 'APPROVED') await approveSheet(f.tenantId, sheetId, f.actor);
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiEntryReview(entryId, review, 'note')).toMatchObject({ actionError: expect.stringContaining(`current state: ${parent}`) });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it.each(['SUBMITTED', 'DRAFT'] as const)('entry review cannot set the sheet-owned %s status', async (review) => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiEntryReview(entryId, review)).toMatchObject({ actionError: expect.stringContaining(`cannot be reviewed to ${review}`) });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it('entry change request on a submitted sheet returns the sheet to its owner and leaves siblings alone', async () => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      const siblingId = await addSibling(f.tenantId, entryId, {});
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));

      expect(await uiEntryReview(entryId, 'CHANGES_REQUESTED', 'split this entry')).toBeUndefined();

      const after = await snapshot(f.tenantId, sheetId);
      expect(after.sheet).toMatchObject({ approval_status: 'CHANGES_REQUESTED', approved_by: null, approved_at: null });
      const statuses = Object.fromEntries(after.entries.map((entry: any) => [entry.entry_id, entry.approval_status]));
      expect(statuses).toEqual({ [entryId]: 'CHANGES_REQUESTED', [siblingId]: 'SUBMITTED' });
      expect(await tenantTable(f.tenantId, 'time_entry_change_requests').where({ time_entry_id: entryId }).select('comment'))
        .toEqual([{ comment: 'split this entry' }]);

      // A second entry reviewed on the now changes-requested sheet is still allowed and stays in the engine.
      expect(await uiEntryReview(siblingId, 'APPROVED')).toBeUndefined();
      expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: siblingId }).first()).approval_status).toBe('APPROVED');
      expect((await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).approval_status).toBe('CHANGES_REQUESTED');
    });

    it('entry approval keeps the self-approval restriction', async () => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));
      grantRival(f);
      const before = await snapshot(f.tenantId, sheetId);

      expect(await uiEntryReview(entryId, 'APPROVED')).toMatchObject({ permissionError: expect.any(String) });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it('an approver with generic entry permission still cannot inject status and must use authorized review', async () => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      actAsUiApprover(f);
      grants.byUser.set(f.actor, new Set([
        'time_entry:create', 'time_entry:update', 'time_entry:approve', 'time_sheet:approve', 'time_sheet:read_all',
      ]));
      const before = await snapshot(f.tenantId, sheetId);
      const { saveTimeEntry } = await import('@alga-psa/scheduling/actions/timeEntryActions');

      const denied = await saveTimeEntry({
        entry_id: entryId,
        work_item_id: 'review-injection',
        work_item_type: 'ticket',
        start_time: '2026-03-03T10:00:00Z',
        end_time: '2026-03-03T11:00:00Z',
        created_at: '2026-03-03T10:00:00Z',
        updated_at: '2026-03-03T10:00:00Z',
        billable_duration: 60,
        notes: 'forged review',
        user_id: f.subject,
        service_id: uuidv4(),
        time_sheet_id: sheetId,
        approval_status: 'APPROVED',
      } as any);

      expect(denied).toMatchObject({ actionError: expect.stringContaining('approval_status is managed by the time-sheet lifecycle') });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it('REST submission of an approved, invoiced sheet is a conflict without writes', async () => {
      const f = await seed();
      const { sheetId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      await approveSheet(f.tenantId, sheetId, f.actor, true);
      grants.byUser.set(f.subject, new Set(OWNER_GRANTS));
      const before = await snapshot(f.tenantId, sheetId);

      await expect(runWithTenant(f.tenantId, () => serviceFor(f.tenantId).submitTimeSheet(sheetId, {}, contextFor(f.tenantId, f.subject))))
        .rejects.toThrow(new ConflictError('Cannot transition time sheet from APPROVED to SUBMITTED'));
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);
    });

    it('REST entry review goes through the engine: approved parents, other subjects and self-approval are refused', async () => {
      const { TimeEntryService } = await import('@/lib/api/services/TimeEntryService');
      const f = await seed();
      const entries = new TimeEntryService();
      vi.spyOn(entries as any, 'getKnex').mockResolvedValue({ knex: db, tenant: f.tenantId });
      const ctx = contextFor(f.tenantId, f.actor);

      // Approved parent: an entry change request must not reopen it.
      const approved = await seedUiApprovalSheet(f, 'SUBMITTED');
      await approveSheet(f.tenantId, approved.sheetId, f.actor);
      grants.byUser.set(f.actor, new Set(['time_entry:approve', 'time_sheet:approve', 'time_sheet:read_all']));
      const beforeApproved = await snapshot(f.tenantId, approved.sheetId);
      const rcResults = await runWithTenant(f.tenantId, () => entries.requestChanges({ entry_ids: [approved.entryId], change_reason: 'x' } as any, ctx));
      expect(rcResults).toEqual([expect.objectContaining({ success: false, entry_id: approved.entryId })]);
      expect(await snapshot(f.tenantId, approved.sheetId)).toEqual(beforeApproved);

      // Another subject without delegation rights.
      const submitted = await seedUiApprovalSheet(f, 'SUBMITTED');
      grants.byUser.set(f.actor, new Set(['time_entry:approve']));
      const beforeSubmitted = await snapshot(f.tenantId, submitted.sheetId);
      await expect(runWithTenant(f.tenantId, () => entries.approveTimeEntries({ entry_ids: [submitted.entryId] } as any, ctx)))
        .rejects.toThrow('No time entries could be approved');
      expect(await snapshot(f.tenantId, submitted.sheetId)).toEqual(beforeSubmitted);

      // Self-approval.
      const own = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
      grants.byUser.set(f.actor, new Set(['time_entry:approve', 'time_sheet:approve', 'time_sheet:read_all']));
      grantRival(f);
      const beforeOwn = await snapshot(f.tenantId, own.sheetId);
      await expect(runWithTenant(f.tenantId, () => entries.approveTimeEntries({ entry_ids: [own.entryId] } as any, ctx)))
        .rejects.toThrow('No time entries could be approved');
      expect(await snapshot(f.tenantId, own.sheetId)).toEqual(beforeOwn);

      // Authorized review of another subject's submitted entry succeeds.
      grants.byUser.set(f.actor, new Set(['time_entry:approve', 'time_sheet:approve', 'time_sheet:read_all']));
      const result = await runWithTenant(f.tenantId, () => entries.approveTimeEntries({ entry_ids: [submitted.entryId] } as any, contextFor(f.tenantId, f.actor)));
      expect(result).toMatchObject({ approved_count: 1 });
      expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: submitted.entryId }).first()).approval_status).toBe('APPROVED');
      expect((await tenantTable(f.tenantId, 'time_sheets').where({ id: submitted.sheetId }).first()).approval_status).toBe('SUBMITTED');
    });

    it.each([
      ['owner submission', 'submit'],
      ['UI request-changes', 'requestChanges'],
      ['entry change request', 'entryReview'],
    ] as const)('%s queued behind a winning approval fails without overwriting it', async (_label, competitor) => {
      const f = await seed();
      const { sheetId, entryId } = await seedUiApprovalSheet(f, competitor === 'submit' ? 'CHANGES_REQUESTED' : 'SUBMITTED');
      if (competitor === 'submit') {
        // The owner's submission wins first; the approver then queues behind the lock holder alongside a
        // second (stale) owner submission.
        actAsUiApprover(f, f.subject);
        grants.byUser.set(f.subject, new Set(OWNER_GRANTS));
        expect(await uiSubmit(sheetId)).toMatchObject({ approval_status: 'SUBMITTED' });
      }
      grants.byUser.set(f.actor, new Set(APPROVER_GRANTS));
      grants.byUser.set(f.subject, new Set(OWNER_GRANTS));
      actAsUiApprover(f, f.actor);

      const asUser = <T,>(userId: string, run: () => Promise<T>) => async () => {
        uiActionActor.user = { user_id: userId, tenant: f.tenantId, user_type: 'internal' };
        return run();
      };
      const results = await queueTwoUiApprovalsBehindSheetLock(
        f.tenantId,
        sheetId,
        asUser(f.actor, () => approveTimeSheetAction(sheetId, f.actor)),
        competitor === 'submit'
          ? asUser(f.subject, () => uiSubmit(sheetId))
          : competitor === 'requestChanges'
            ? asUser(f.actor, () => uiRequestChanges(sheetId, f.actor))
            : asUser(f.actor, () => uiEntryReview(entryId, 'CHANGES_REQUESTED', 'late')),
      );

      expect(results[0]).toBeUndefined();
      expect(results[1]).toMatchObject({ actionError: expect.stringContaining('current state: APPROVED') });
      const after = await snapshot(f.tenantId, sheetId);
      expect(after.sheet).toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor });
      expect(after.entries.every((entry: any) => entry.approval_status === 'APPROVED')).toBe(true);
    });

    it('reversal queued ahead of an owner submission is the only path that reopens approved time', async () => {
      const f = await seed();
      const { sheetId } = await seedUiApprovalSheet(f, 'SUBMITTED');
      await approveSheet(f.tenantId, sheetId, f.actor);
      grants.byUser.set(f.actor, new Set(['time_sheet:reverse', 'time_sheet:approve', 'time_sheet:read_all']));
      grants.byUser.set(f.subject, new Set(OWNER_GRANTS));
      actAsUiApprover(f, f.subject);
      const before = await snapshot(f.tenantId, sheetId);
      expect(await uiSubmit(sheetId)).toMatchObject({ actionError: expect.stringContaining('current state: APPROVED') });
      expect(await snapshot(f.tenantId, sheetId)).toEqual(before);

      const asUser = <T,>(userId: string, run: () => Promise<T>) => async () => {
        uiActionActor.user = { user_id: userId, tenant: f.tenantId, user_type: 'internal' };
        return run();
      };
      const results = await queueTwoUiApprovalsBehindSheetLock(
        f.tenantId,
        sheetId,
        asUser(f.actor, () => reverseTimeSheetApproval(sheetId, f.actor, 'wrong project')),
        asUser(f.subject, () => uiSubmit(sheetId)),
      );

      expect(results[0]).toBeUndefined();
      expect(results[1]).toMatchObject({ approval_status: 'SUBMITTED' });
      const after = await snapshot(f.tenantId, sheetId);
      expect(after.sheet).toMatchObject({ approval_status: 'SUBMITTED', reversed_by: f.actor, reversal_reason: 'wrong project' });
      expect(after.entries.every((entry: any) => entry.approval_status === 'SUBMITTED')).toBe(true);
    });
  });

  it('enforces approval bundle rules through REST single and bulk approval without partial writes', async () => {
    const f = await seed();
    const coApprover = await seedUser(f.tenantId, 'SecondApprover');
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.actor);
    const makeSubmittedSheet = async () => {
      const periodId = uuidv4();
      await tenantTable(f.tenantId, 'time_periods').insert({
        period_id: periodId, tenant: f.tenantId, start_date: '2026-02-02', end_date: '2026-02-09',
      });
      const sheet = await service.create({ period_id: periodId }, ctx);
      const entryId = uuidv4();
      await tenantTable(f.tenantId, 'time_entries').insert({
        tenant: f.tenantId, entry_id: entryId, user_id: f.actor, time_sheet_id: sheet.id,
        start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
        work_timezone: 'UTC', approval_status: 'DRAFT', created_at: db.fn.now(), updated_at: db.fn.now(),
      });
      grants.byUser.set(f.actor, new Set(['time_sheet:submit']));
      await service.submitTimeSheet(sheet.id, { submission_notes: 'Submitted for review' } as any, ctx);
      return { sheetId: sheet.id, entryId };
    };

    const single = await makeSubmittedSheet();
    const bulk = await makeSubmittedSheet();
    const permittedSingle = await makeSubmittedSheet();
    const permittedBulk = await makeSubmittedSheet();
    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    // A second active approver who can approve the actor's time: the actor is not the sole approver.
    grants.byUser.set(coApprover, new Set(['time_sheet:approve', 'time_sheet:read_all']));
    const selfApprovalIds = [single.sheetId, bulk.sheetId, permittedSingle.sheetId, permittedBulk.sheetId];
    const commentsBefore = await tenantTable(f.tenantId, 'time_sheet_comments')
      .whereIn('time_sheet_id', selfApprovalIds).orderBy('comment_id').select('*');
    const metadataBefore = await tenantTable(f.tenantId, 'time_sheets')
      .whereIn('id', selfApprovalIds).orderBy('id').select('*');
    const entriesBefore = await tenantTable(f.tenantId, 'time_entries')
      .whereIn('time_sheet_id', selfApprovalIds).orderBy('entry_id').select('*');

    const permittedCommentsBefore = await tenantTable(f.tenantId, 'time_sheet_comments')
      .whereIn('time_sheet_id', [permittedSingle.sheetId, permittedBulk.sheetId]).orderBy('comment_id').select('*');
    const permittedMetadataBefore = await tenantTable(f.tenantId, 'time_sheets')
      .whereIn('id', [permittedSingle.sheetId, permittedBulk.sheetId]).orderBy('id').select('*');
    const permittedEntriesBefore = await tenantTable(f.tenantId, 'time_entries')
      .whereIn('time_sheet_id', [permittedSingle.sheetId, permittedBulk.sheetId]).orderBy('entry_id').select('*');

    approvalBundleRules.rules = [{
      resource: 'time_entry', action: 'approve', constraintKey: 'not_self_approver',
    }];
    await expect(runWithTenant(f.tenantId, () => service.approveTimeSheet(single.sheetId, { approval_notes: 'should not persist' }, ctx)))
      .rejects.toBeInstanceOf(ForbiddenError);
    const bulkResult = await runWithTenant(f.tenantId, () => service.bulkApprove({ time_sheet_ids: [bulk.sheetId], approval_notes: 'should not persist' } as any, ctx));
    expect(bulkResult).toHaveLength(1);
    expect(bulkResult[0]).toMatchObject({ success: false, time_sheet_id: bulk.sheetId });

    expect(await tenantTable(f.tenantId, 'time_sheets').whereIn('id', selfApprovalIds).orderBy('id').select('*'))
      .toEqual(metadataBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').whereIn('time_sheet_id', selfApprovalIds).orderBy('entry_id').select('*'))
      .toEqual(entriesBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').whereIn('time_sheet_id', selfApprovalIds).orderBy('comment_id').select('*'))
      .toEqual(commentsBefore);

    // With no bundle rule in force a second active approver still blocks self-approval.
    approvalBundleRules.rules = [];
    await expect(runWithTenant(f.tenantId, () => service.approveTimeSheet(permittedSingle.sheetId, { approval_notes: 'should not persist' }, ctx)))
      .rejects.toBeInstanceOf(ForbiddenError);
    const deniedBulkResult = await runWithTenant(f.tenantId, () => service.bulkApprove(
      { time_sheet_ids: [permittedBulk.sheetId], approval_notes: 'should not persist' } as any, ctx
    ));
    expect(deniedBulkResult).toHaveLength(1);
    expect(deniedBulkResult[0]).toMatchObject({
      success: false,
      time_sheet_id: permittedBulk.sheetId,
      error: 'Permission denied: Cannot act on this time sheet',
    });

    expect(await tenantTable(f.tenantId, 'time_sheets').whereIn('id', [permittedSingle.sheetId, permittedBulk.sheetId]).orderBy('id').select('*'))
      .toEqual(permittedMetadataBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').whereIn('time_sheet_id', [permittedSingle.sheetId, permittedBulk.sheetId]).orderBy('entry_id').select('*'))
      .toEqual(permittedEntriesBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').whereIn('time_sheet_id', [permittedSingle.sheetId, permittedBulk.sheetId]).orderBy('comment_id').select('*'))
      .toEqual(permittedCommentsBefore);
    expect(await tenantTable(f.tenantId, 'time_sheets').whereIn('id', selfApprovalIds).orderBy('id').select('*')).toEqual(metadataBefore);

    // The co-approver loses approve rights: the actor is now the sole approver, so even the
    // not_self_approver rule no longer blocks approving their own sheets, and each is audited.
    grants.byUser.delete(coApprover);
    approvalBundleRules.rules = [{ resource: 'time_entry', action: 'approve', constraintKey: 'not_self_approver' }];
    await runWithTenant(f.tenantId, () => service.approveTimeSheet(permittedSingle.sheetId, { approval_notes: 'approved' }, ctx));
    const permittedBulkResult = await runWithTenant(f.tenantId, () => service.bulkApprove(
      { time_sheet_ids: [permittedBulk.sheetId], approval_notes: 'bulk approved' } as any, ctx
    ));
    expect(permittedBulkResult[0]).toMatchObject({ success: true, time_sheet_id: permittedBulk.sheetId });
    for (const { sheetId } of [permittedSingle, permittedBulk]) {
      expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor });
      expect(await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: sheetId }).first()).toMatchObject({ approval_status: 'APPROVED' });
      expect((await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('comment')).map((row: any) => row.comment))
        .toContain(SOLE_APPROVER_SELF_APPROVAL_COMMENT);
    }
    // The sheets that were never approved stay untouched.
    const untouched = [single.sheetId, bulk.sheetId];
    expect(await tenantTable(f.tenantId, 'time_sheets').whereIn('id', untouched).orderBy('id').select('*'))
      .toEqual(metadataBefore.filter((row: any) => untouched.includes(row.id)));
  });

  describe('sole-approver self-approval: one shared predicate, every approval path', () => {
    const SELF_APPROVER_GRANTS = ['time_sheet:approve', 'time_sheet:read_all', 'time_entry:approve'];

    type Fixture = Awaited<ReturnType<typeof seed>>;
    type Outcome = { approved: boolean };
    const refused = (result: unknown) => !!result && typeof result === 'object' && 'permissionError' in (result as object);

    // Each path approves the actor's own SUBMITTED sheet (or, for the entry paths, its entry).
    const PATHS: Array<{
      name: string;
      level: 'sheet' | 'entry';
      run: (f: Fixture, target: { sheetId: string; entryId: string }) => Promise<Outcome>;
    }> = [
      {
        name: 'UI single', level: 'sheet',
        run: async (f, t) => { actAsUiApprover(f); return { approved: !refused(await approveTimeSheetAction(t.sheetId, f.actor)) }; },
      },
      {
        name: 'UI bulk', level: 'sheet',
        run: async (f, t) => {
          actAsUiApprover(f);
          const result = await bulkApproveTimeSheets([t.sheetId], f.actor);
          // An approved own sheet is neither skipped nor refused.
          return { approved: !refused(result) && !(result as any).skipped };
        },
      },
      {
        name: 'UI entry', level: 'entry',
        run: async (f, t) => {
          actAsUiApprover(f);
          const { updateTimeEntryApprovalStatus } = await import('@alga-psa/scheduling/actions/timeEntryCrudActions');
          return { approved: !refused(await updateTimeEntryApprovalStatus({ entryId: t.entryId, approvalStatus: 'APPROVED' })) };
        },
      },
      {
        name: 'REST sheet', level: 'sheet',
        run: async (f, t) => {
          try {
            await runWithTenant(f.tenantId, () => serviceFor(f.tenantId).approveTimeSheet(t.sheetId, {}, contextFor(f.tenantId, f.actor)));
            return { approved: true };
          } catch (error) {
            if (error instanceof ForbiddenError) return { approved: false };
            throw error;
          }
        },
      },
      {
        // PUT only requests the transition; the engine applies the same checks as the dedicated route.
        name: 'REST PUT status request', level: 'sheet',
        run: async (f, t) => {
          try {
            await runWithTenant(f.tenantId, () => serviceFor(f.tenantId).update(t.sheetId, { approval_status: 'APPROVED' }, contextFor(f.tenantId, f.actor)));
            return { approved: true };
          } catch (error) {
            if (error instanceof ForbiddenError) return { approved: false };
            throw error;
          }
        },
      },
      {
        name: 'REST bulk', level: 'sheet',
        run: async (f, t) => {
          const [result] = await runWithTenant(f.tenantId, () => serviceFor(f.tenantId).bulkApprove(
            { time_sheet_ids: [t.sheetId] } as any, contextFor(f.tenantId, f.actor)));
          return { approved: result.success === true };
        },
      },
      {
        name: 'REST entry', level: 'entry',
        run: async (f, t) => {
          const { TimeEntryService } = await import('@/lib/api/services/TimeEntryService');
          const entries = new TimeEntryService();
          vi.spyOn(entries as any, 'getKnex').mockResolvedValue({ knex: db, tenant: f.tenantId });
          try {
            const result = await runWithTenant(f.tenantId, () => entries.approveTimeEntries({ entry_ids: [t.entryId] } as any, contextFor(f.tenantId, f.actor)));
            return { approved: result.approved_count === 1 };
          } catch (error) {
            if (error instanceof Error && /No time entries could be approved/.test(error.message)) return { approved: false };
            throw error;
          }
        },
      },
    ];

    const snapshotOf = async (f: Fixture, sheetId: string) => ({
      sheet: await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first(),
      entries: await tenantTable(f.tenantId, 'time_entries').where({ time_sheet_id: sheetId }).orderBy('entry_id').select('*'),
      comments: await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).orderBy('comment_id').select('*'),
    });

    describe.each(PATHS)('$name approval', ({ level, run }) => {
      it('sole approver: allowed, and audited as self-approved', async () => {
        const f = await seed();
        const target = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
        grants.byUser.set(f.actor, new Set(SELF_APPROVER_GRANTS));
        // Nobody else can approve: the rival holds no approver rights.

        expect(await run(f, target)).toEqual({ approved: true });

        expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: target.entryId }).first()).approval_status).toBe('APPROVED');
        const sheet = await tenantTable(f.tenantId, 'time_sheets').where({ id: target.sheetId }).first();
        expect(sheet.approval_status).toBe(level === 'sheet' ? 'APPROVED' : 'SUBMITTED');
        if (level === 'sheet') expect(sheet.approved_by).toBe(f.actor);
        const comments = (await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: target.sheetId }).select('comment', 'user_id', 'is_approver'));
        expect(comments).toContainEqual({ comment: SOLE_APPROVER_SELF_APPROVAL_COMMENT, user_id: f.actor, is_approver: true });
      });

      it('a second active approver exists: denied and every row unchanged', async () => {
        const f = await seed();
        const target = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
        grants.byUser.set(f.actor, new Set(SELF_APPROVER_GRANTS));
        grantRival(f);
        const before = await snapshotOf(f, target.sheetId);

        expect(await run(f, target)).toEqual({ approved: false });

        expect(await snapshotOf(f, target.sheetId)).toEqual(before);
      });

      it('the second approver is inactive: allowed again', async () => {
        const f = await seed();
        const target = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
        grants.byUser.set(f.actor, new Set(SELF_APPROVER_GRANTS));
        grantRival(f);
        await tenantTable(f.tenantId, 'users').where({ user_id: f.rival }).update({ is_inactive: true });

        expect(await run(f, target)).toEqual({ approved: true });

        expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: target.entryId }).first()).approval_status).toBe('APPROVED');
      });
    });

    it('a second approver who cannot approve this subject (no read_all, not their manager) does not block the sole approver', async () => {
      const f = await seed();
      const target = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
      grants.byUser.set(f.actor, new Set(SELF_APPROVER_GRANTS));
      grants.byUser.set(f.rival, new Set(['time_sheet:approve']));

      expect(await PATHS[0].run(f, target)).toEqual({ approved: true });
    });

    it('a client-portal user holding approve rights is not an approver and does not block the sole approver', async () => {
      const f = await seed();
      const target = await seedUiApprovalSheet(f, 'SUBMITTED', f.actor);
      grants.byUser.set(f.actor, new Set(SELF_APPROVER_GRANTS));
      grantRival(f);
      await tenantTable(f.tenantId, 'users').where({ user_id: f.rival }).update({ user_type: 'client' });

      expect(await PATHS[0].run(f, target)).toEqual({ approved: true });
    });

    it('an entry that belongs to no sheet is approvable through the same checks (REST and UI), with the entry locked', async () => {
      const { TimeEntryService } = await import('@/lib/api/services/TimeEntryService');
      const f = await seed();
      const entries = new TimeEntryService();
      vi.spyOn(entries as any, 'getKnex').mockResolvedValue({ knex: db, tenant: f.tenantId });
      const sheetless = async (owner: string) => {
        const entryId = uuidv4();
        await tenantTable(f.tenantId, 'time_entries').insert({
          tenant: f.tenantId, entry_id: entryId, user_id: owner, time_sheet_id: null,
          start_time: new Date('2026-03-03T10:00:00Z'), end_time: new Date('2026-03-03T11:00:00Z'),
          work_date: '2026-03-03', work_timezone: 'UTC', approval_status: 'SUBMITTED',
          billable_duration: 60, created_at: db.fn.now(), updated_at: db.fn.now(),
        });
        return entryId;
      };
      const status = async (entryId: string) => (await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).approval_status;
      const approve = (entryId: string) => runWithTenant(f.tenantId, () => entries.approveTimeEntries({ entry_ids: [entryId] } as any, contextFor(f.tenantId, f.actor)));

      // Another user's entry: permission and delegation are still checked.
      const theirs = await sheetless(f.subject);
      grants.byUser.set(f.actor, new Set(['time_entry:approve']));
      await expect(approve(theirs)).rejects.toThrow('No time entries could be approved');
      expect(await status(theirs)).toBe('SUBMITTED');
      grants.byUser.set(f.actor, new Set(SELF_APPROVER_GRANTS));
      expect(await approve(theirs)).toMatchObject({ approved_count: 1 });
      expect(await status(theirs)).toBe('APPROVED');

      // Own entry: self-approval follows the sole-approver rule.
      const own = await sheetless(f.actor);
      grantRival(f);
      await expect(approve(own)).rejects.toThrow('No time entries could be approved');
      expect(await status(own)).toBe('SUBMITTED');
      grants.byUser.delete(f.rival);
      const audits = async (entryId: string) => tenantTable(f.tenantId, 'audit_logs')
        .where({ table_name: 'time_entries', record_id: entryId, operation: 'time_self_approval' });
      expect(await audits(own)).toHaveLength(0);
      expect(await approve(own)).toMatchObject({ approved_count: 1 });
      expect(await status(own)).toBe('APPROVED');
      // Sole-approver self-approval of a sheetless entry leaves a durable audit row.
      const ownAudit = await audits(own);
      expect(ownAudit).toHaveLength(1);
      expect(ownAudit[0].user_id).toBe(f.actor);
      expect(ownAudit[0].details).toMatchObject({ self_approved: true, reason: 'sole approver' });
      // Approving someone else's entry is not a self-approval and is not audited as one.
      expect(await audits(theirs)).toHaveLength(0);
    });
  });

  it('creating a sheet for yourself by explicit user_id needs no delegation rights', async () => {
    const f = await seed();
    const created = await serviceFor(f.tenantId).create(
      { period_id: f.periodId, user_id: f.actor },
      contextFor(f.tenantId, f.actor)
    );
    expect(created.user_id).toBe(f.actor);
  });

  it('rejects creating a sheet for another user without act-on-behalf rights', async () => {
    const f = await seed();
    // Holds read_all but not approve: not enough to act on someone else's time.
    grants.byUser.set(f.actor, new Set(['time_sheet:read_all']));

    await expect(
      serviceFor(f.tenantId).create({ period_id: f.periodId, user_id: f.subject }, contextFor(f.tenantId, f.actor))
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(await sheetsFor(f.tenantId, f.subject)).toHaveLength(0);
  });

  it('creates a sheet for another user when the caller can act on their behalf', async () => {
    const f = await seed();
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));

    const created = await serviceFor(f.tenantId).create(
      { period_id: f.periodId, user_id: f.subject },
      contextFor(f.tenantId, f.actor)
    );

    expect(created.user_id).toBe(f.subject);
    expect(await sheetsFor(f.tenantId, f.subject)).toHaveLength(1);
  });

  describe('duplicate prevention per (tenant, user, period)', () => {
    const DUPLICATE_MESSAGE = 'A time sheet already exists for this user and period';
    const createdEvents = () =>
      vi.mocked(publishUnregisteredEventType).mock.calls.filter(([arg]) => (arg as any).eventType === 'TIME_SHEET_CREATED');

    it('a second create for the same user and period is a ConflictError that changes nothing', async () => {
      const f = await seed();
      const service = serviceFor(f.tenantId);
      const ctx = contextFor(f.tenantId, f.actor);
      const first = await service.create({ period_id: f.periodId }, ctx);
      vi.mocked(publishUnregisteredEventType).mockClear();

      await expect(service.create({ period_id: f.periodId, user_id: f.actor }, ctx)).rejects.toThrow(DUPLICATE_MESSAGE);
      await expect(service.create({ period_id: f.periodId }, ctx)).rejects.toBeInstanceOf(ConflictError);

      const rows = await sheetsFor(f.tenantId, f.actor);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: first.id, approval_status: 'DRAFT' });
      expect(createdEvents()).toHaveLength(0);
    });

    it.each(['SUBMITTED', 'APPROVED', 'CHANGES_REQUESTED'])('an existing %s sheet still conflicts and keeps its state', async (status) => {
      const f = await seed();
      const existingId = uuidv4();
      await tenantTable(f.tenantId, 'time_sheets').insert({
        tenant: f.tenantId, id: existingId, user_id: f.actor, period_id: f.periodId, approval_status: status,
      });

      await expect(
        serviceFor(f.tenantId).create({ period_id: f.periodId }, contextFor(f.tenantId, f.actor))
      ).rejects.toBeInstanceOf(ConflictError);

      const rows = await sheetsFor(f.tenantId, f.actor);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: existingId, approval_status: status });
    });

    it('a delegated create conflicts on the target owner\'s sheet, not the caller\'s', async () => {
      const f = await seed();
      grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:read_all']));
      const service = serviceFor(f.tenantId);
      const ctx = contextFor(f.tenantId, f.actor);

      // The caller's own sheet does not block creating the subject's...
      await service.create({ period_id: f.periodId }, ctx);
      const forSubject = await service.create({ period_id: f.periodId, user_id: f.subject }, ctx);
      expect(forSubject.user_id).toBe(f.subject);
      // ...but a second delegated create for the subject does.
      await expect(service.create({ period_id: f.periodId, user_id: f.subject }, ctx)).rejects.toBeInstanceOf(ConflictError);
      expect(await sheetsFor(f.tenantId, f.subject)).toHaveLength(1);
      expect(await sheetsFor(f.tenantId, f.actor)).toHaveLength(1);
    });

    it('a caller without delegation gets 403 before duplicate detection', async () => {
      const f = await seed();
      await tenantTable(f.tenantId, 'time_sheets').insert({
        tenant: f.tenantId, user_id: f.subject, period_id: f.periodId, approval_status: 'DRAFT',
      });
      grants.byUser.set(f.actor, new Set(['time_sheet:read_all']));

      const attempt = serviceFor(f.tenantId).create({ period_id: f.periodId, user_id: f.subject }, contextFor(f.tenantId, f.actor));
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenError);
      await expect(attempt).rejects.not.toBeInstanceOf(ConflictError);
    });

    it('other users, other periods and other tenants are independent', async () => {
      const f = await seed();
      const otherPeriod = uuidv4();
      await tenantTable(f.tenantId, 'time_periods').insert({
        period_id: otherPeriod, tenant: f.tenantId, start_date: '2026-01-12', end_date: '2026-01-19',
      });
      const service = serviceFor(f.tenantId);
      await service.create({ period_id: f.periodId }, contextFor(f.tenantId, f.actor));
      await service.create({ period_id: f.periodId }, contextFor(f.tenantId, f.subject)); // other user, same period
      await service.create({ period_id: otherPeriod }, contextFor(f.tenantId, f.actor)); // same user, other period

      // Identical user and period UUIDs in a different tenant.
      const otherTenant = uuidv4();
      tenantsToCleanup.add(otherTenant);
      await tenantRows().insert({
        tenant: otherTenant, client_name: `TS Other ${otherTenant.slice(0, 8)}`, email: `o-${otherTenant.slice(0, 8)}@example.com`,
      });
      await tenantTable(otherTenant, 'users').insert({
        tenant: otherTenant, user_id: f.actor, username: `ts-o-${f.actor.slice(0, 8)}`, hashed_password: 'x',
        user_type: 'internal', email: `o-${f.actor.slice(0, 8)}@example.com`, first_name: 'Same', last_name: 'Id',
      });
      await tenantTable(otherTenant, 'time_periods').insert({
        period_id: f.periodId, tenant: otherTenant, start_date: '2026-01-05', end_date: '2026-01-12',
      });
      const crossTenant = await serviceFor(otherTenant).create({ period_id: f.periodId }, contextFor(otherTenant, f.actor));
      expect(crossTenant.tenant).toBe(otherTenant);

      expect(await sheetsFor(f.tenantId, f.actor)).toHaveLength(2);
      expect(await sheetsFor(f.tenantId, f.subject)).toHaveLength(1);
    });

    it('the database rejects a direct duplicate insert with 23505', async () => {
      const f = await seed();
      const row = { tenant: f.tenantId, user_id: f.actor, period_id: f.periodId, approval_status: 'DRAFT' };
      await tenantTable(f.tenantId, 'time_sheets').insert(row);
      await expect(tenantTable(f.tenantId, 'time_sheets').insert(row)).rejects.toMatchObject({ code: '23505' });
      expect(await sheetsFor(f.tenantId, f.actor)).toHaveLength(1);
    });

    it('concurrent creates on independent connections leave one row, one event, and a 409 for the loser', async () => {
      const f = await seed();
      const adminDb = adminConnection();
      const triggerName = `ts_gate_${f.tenantId.slice(0, 8)}`;
      const gateKey = f.tenantId;
      // Synchronization point at the insert boundary: a BEFORE INSERT trigger blocks every insert
      // for this tenant on a shared advisory lock until the test releases an exclusive one. Both
      // creators therefore finish their lookup (no row yet), then park at the insert; we release
      // only once pg_locks shows two waiters. The loser then hits the ON CONFLICT path for real.
      await adminDb.raw(`
        CREATE OR REPLACE FUNCTION ts_insert_gate() RETURNS trigger AS $$
        BEGIN
          IF NEW.tenant::text = TG_ARGV[0] THEN PERFORM pg_advisory_xact_lock_shared(hashtext(TG_ARGV[0])); END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await adminDb.raw(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON time_sheets FOR EACH ROW EXECUTE FUNCTION ts_insert_gate('${gateKey}')`);
      const gate = await adminDb.transaction();
      try {
        await gate.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [gateKey]);
        const ctx = contextFor(f.tenantId, f.actor);
        const attempts = [0, 1].map(() => serviceFor(f.tenantId).create({ period_id: f.periodId }, ctx).then(
          (value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error })));

        const deadline = Date.now() + 15_000;
        for (;;) {
          const { rows } = await adminDb.raw(
            "SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
          if (rows[0].waiting === 2) break;
          if (Date.now() > deadline) throw new Error('creators never both reached the insert boundary');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await gate.commit();

        const results = await Promise.all(attempts);
        const winners = results.filter((r) => r.ok);
        const losers = results.filter((r) => !r.ok) as Array<{ ok: false; error: any }>;
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0].error).toBeInstanceOf(ConflictError);
        expect(losers[0].error.message).toBe(DUPLICATE_MESSAGE);
        expect(await sheetsFor(f.tenantId, f.actor)).toHaveLength(1);
        expect(createdEvents()).toHaveLength(1);
      } finally {
        if (!gate.isCompleted()) await gate.rollback();
        await adminDb.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON time_sheets`);
        await adminDb.destroy();
      }
    });
  });

  it('reverse-approval route permits a manager with reverse permission and synchronizes the managed sheet', async () => {
    const f = await seed();
    const teamId = uuidv4();
    const sheetId = uuidv4();
    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'teams').insert({ tenant: f.tenantId, team_id: teamId, team_name: 'Managed team', manager_id: f.actor });
    await tenantTable(f.tenantId, 'team_members').insert({ tenant: f.tenantId, team_id: teamId, user_id: f.subject });
    await tenantTable(f.tenantId, 'time_sheets').insert({
      tenant: f.tenantId, id: sheetId, user_id: f.subject, period_id: f.periodId,
      approval_status: 'APPROVED', approved_by: f.actor, approved_at: new Date(),
    });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.subject, time_sheet_id: sheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'APPROVED', created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    configureRouteBoundary(f.tenantId, f.actor);
    const beforeMissingManage = await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first();
    const entryBeforeMissingManage = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first();
    const commentsBeforeMissingManage = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*');
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:reverse']));
    const noManage = await postRoute(reverseApprovalRoute as any, `/api/v1/time-sheets/${sheetId}/reverse-approval`, { reversal_reason: 'Correction' });
    expect(noManage.status).toBe(403);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).toEqual(beforeMissingManage);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).toEqual(entryBeforeMissingManage);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*')).toEqual(commentsBeforeMissingManage);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve', 'time_sheet:reverse', 'time_sheet:manage']));
    const response = await postRoute(reverseApprovalRoute as any, `/api/v1/time-sheets/${sheetId}/reverse-approval`, { reversal_reason: 'Correction' });
    expect(response.status).toBe(200);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first())
      .toMatchObject({ approval_status: 'CHANGES_REQUESTED', approved_at: null, approved_by: null, reversal_reason: 'Correction', reversed_by: f.actor });
    expect((await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).reversed_at).toBeInstanceOf(Date);
    expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).approval_status).toBe('CHANGES_REQUESTED');
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('comment')).toEqual([{ comment: 'Approval reversed: Correction' }]);
  });

  it('refuses to reverse an invoiced time entry without changing any lifecycle records', async () => {
    const f = await seed();
    const sheetId = uuidv4();
    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'time_sheets').insert({ tenant: f.tenantId, id: sheetId, user_id: f.actor, period_id: f.periodId, approval_status: 'APPROVED', approved_by: f.subject, approved_at: new Date() });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.actor, time_sheet_id: sheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'APPROVED', invoiced: true, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    const sheetBefore = await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first();
    const entryBefore = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first();
    const commentsBefore = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*');
    grants.byUser.set(f.actor, new Set(['time_sheet:reverse', 'time_sheet:manage']));
    await expect(runWithTenant(f.tenantId, () => serviceFor(f.tenantId).reverseApproval(sheetId, { reversal_reason: 'already invoiced' }, contextFor(f.tenantId, f.actor))))
      .rejects.toBeInstanceOf(ConflictError);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).toEqual(sheetBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).toEqual(entryBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*')).toEqual(commentsBefore);
  });

  it('refuses to reverse when an invoice link exists even if the entry flag is false', async () => {
    const f = await seed();
    const sheetId = uuidv4();
    const entryId = uuidv4();
    const clientId = uuidv4();
    const invoiceId = uuidv4();
    await tenantTable(f.tenantId, 'clients').insert({ tenant: f.tenantId, client_id: clientId, client_name: 'Reversal invoice fixture', billing_cycle: 'monthly' });
    await tenantTable(f.tenantId, 'invoices').insert({
      tenant: f.tenantId, invoice_id: invoiceId, client_id: clientId,
      invoice_number: `REV-${invoiceId.slice(0, 8)}`, invoice_date: new Date(), due_date: new Date(),
      total_amount: 0, status: 'draft',
    });
    await tenantTable(f.tenantId, 'time_sheets').insert({ tenant: f.tenantId, id: sheetId, user_id: f.actor, period_id: f.periodId, approval_status: 'APPROVED', approved_by: f.subject, approved_at: new Date() });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.actor, time_sheet_id: sheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'APPROVED', invoiced: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await tenantTable(f.tenantId, 'invoice_time_entries').insert({
      invoice_time_entry_id: uuidv4(), tenant: f.tenantId, invoice_id: invoiceId, entry_id: entryId,
    });
    const sheetBefore = await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first();
    const entryBefore = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first();
    const commentsBefore = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*');
    grants.byUser.set(f.actor, new Set(['time_sheet:reverse', 'time_sheet:manage']));
    await expect(runWithTenant(f.tenantId, () => serviceFor(f.tenantId).reverseApproval(sheetId, { reversal_reason: 'linked invoice' }, contextFor(f.tenantId, f.actor))))
      .rejects.toBeInstanceOf(ConflictError);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).toEqual(sheetBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).toEqual(entryBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*')).toEqual(commentsBefore);
  });

  it('server action denies linked invoiced entries unchanged and replaces stale audit fields on a valid reversal', async () => {
    const f = await seed();
    const invoiceSheetId = uuidv4();
    const invoiceEntryId = uuidv4();
    const clientId = uuidv4();
    const invoiceId = uuidv4();
    await tenantTable(f.tenantId, 'clients').insert({ tenant: f.tenantId, client_id: clientId, client_name: 'UI reversal invoice fixture', billing_cycle: 'monthly' });
    await tenantTable(f.tenantId, 'invoices').insert({
      tenant: f.tenantId, invoice_id: invoiceId, client_id: clientId,
      invoice_number: `UI-REV-${invoiceId.slice(0, 8)}`, invoice_date: new Date(), due_date: new Date(),
      total_amount: 0, status: 'draft',
    });
    await tenantTable(f.tenantId, 'time_sheets').insert({ tenant: f.tenantId, id: invoiceSheetId, user_id: f.actor, period_id: f.periodId, approval_status: 'APPROVED', approved_by: f.subject, approved_at: new Date() });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: invoiceEntryId, user_id: f.actor, time_sheet_id: invoiceSheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'APPROVED', invoiced: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await tenantTable(f.tenantId, 'invoice_time_entries').insert({ invoice_time_entry_id: uuidv4(), tenant: f.tenantId, invoice_id: invoiceId, entry_id: invoiceEntryId });
    await tenantTable(f.tenantId, 'time_sheet_comments').insert({
      tenant: f.tenantId, comment_id: uuidv4(), time_sheet_id: invoiceSheetId, user_id: f.subject,
      comment: 'prior history', is_approver: true, created_at: db.fn.now(),
    });

    const validSheetId = uuidv4();
    const validEntryId = uuidv4();
    const secondPeriodId = uuidv4();
    await tenantTable(f.tenantId, 'time_periods').insert({ period_id: secondPeriodId, tenant: f.tenantId, start_date: '2026-01-12', end_date: '2026-01-19' });
    const staleReversedAt = new Date('2025-01-01T00:00:00Z');
    await tenantTable(f.tenantId, 'time_sheets').insert({
      tenant: f.tenantId, id: validSheetId, user_id: f.actor, period_id: secondPeriodId,
      approval_status: 'APPROVED', approved_by: f.subject, approved_at: new Date(),
      reversal_reason: 'stale reason', reversed_at: staleReversedAt, reversed_by: f.subject,
    });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: validEntryId, user_id: f.actor, time_sheet_id: validSheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'APPROVED', invoiced: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await tenantTable(f.tenantId, 'time_sheet_comments').insert({
      tenant: f.tenantId, comment_id: uuidv4(), time_sheet_id: validSheetId, user_id: f.subject,
      comment: 'retained history', is_approver: true, created_at: db.fn.now(),
    });
    // The server action historically requires reverse permission; REST separately requires manage.
    grants.byUser.set(f.actor, new Set(['time_sheet:reverse']));
    vi.spyOn(algaDb, 'createTenantKnex').mockResolvedValue({ knex: db, tenant: f.tenantId } as any);
    const actionUser = { user_id: f.actor, tenant: f.tenantId, user_type: 'internal' } as any;
    const beforeSheet = await tenantTable(f.tenantId, 'time_sheets').where({ id: invoiceSheetId }).first();
    const beforeEntry = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: invoiceEntryId }).first();
    const beforeComments = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: invoiceSheetId }).select('*');
    const denied = await runWithApiKeyUser(actionUser, () => reverseTimeSheetApproval(invoiceSheetId, f.actor, 'linked invoice'));
    expect(denied).toMatchObject({ actionError: expect.stringContaining('cannot be reopened') });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: invoiceSheetId }).first()).toEqual(beforeSheet);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: invoiceEntryId }).first()).toEqual(beforeEntry);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: invoiceSheetId }).select('*')).toEqual(beforeComments);

    const flaggedSheetId = uuidv4();
    const flaggedEntryId = uuidv4();
    const flaggedPeriodId = uuidv4();
    const flaggedReversedAt = new Date('2025-01-01T00:00:00Z');
    await tenantTable(f.tenantId, 'time_periods').insert({ period_id: flaggedPeriodId, tenant: f.tenantId, start_date: '2026-01-19', end_date: '2026-01-26' });
    await tenantTable(f.tenantId, 'time_sheets').insert({
      tenant: f.tenantId, id: flaggedSheetId, user_id: f.actor, period_id: flaggedPeriodId,
      approval_status: 'APPROVED', reversal_reason: 'preserve me', reversed_by: f.subject,
      reversed_at: flaggedReversedAt,
    });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: flaggedEntryId, user_id: f.actor, time_sheet_id: flaggedSheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-20',
      work_timezone: 'UTC', approval_status: 'APPROVED', invoiced: true, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    const flaggedSheetBefore = await tenantTable(f.tenantId, 'time_sheets').where({ id: flaggedSheetId }).first();
    const flaggedEntryBefore = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: flaggedEntryId }).first();
    const flaggedCommentsBefore = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: flaggedSheetId }).select('*');
    const flaggedDenied = await runWithApiKeyUser(actionUser, () => reverseTimeSheetApproval(flaggedSheetId, f.actor, 'must stay unchanged'));
    expect(flaggedDenied).toMatchObject({ actionError: expect.stringContaining('cannot be reopened') });
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: flaggedSheetId }).first()).toEqual(flaggedSheetBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: flaggedEntryId }).first()).toEqual(flaggedEntryBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: flaggedSheetId }).select('*')).toEqual(flaggedCommentsBefore);

    const reversalStartedAt = Date.now();
    const actionResult = await runWithApiKeyUser(actionUser, () => reverseTimeSheetApproval(validSheetId, f.actor, 'current reason'));
    const reversalFinishedAt = Date.now();
    expect(actionResult).toBeUndefined();
    const reversed = await tenantTable(f.tenantId, 'time_sheets').where({ id: validSheetId }).first();
    expect(reversed).toMatchObject({
      approval_status: 'CHANGES_REQUESTED', approved_at: null, approved_by: null,
      reversal_reason: 'current reason', reversed_by: f.actor,
    });
    expect(reversed.reversed_at).toBeInstanceOf(Date);
    expect(reversed.reversed_at.getTime()).toBeGreaterThanOrEqual(reversalStartedAt);
    expect(reversed.reversed_at.getTime()).toBeLessThanOrEqual(reversalFinishedAt);
    expect(reversed.reversed_at.getTime()).not.toBe(staleReversedAt.getTime());
    expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: validEntryId }).first()).approval_status).toBe('CHANGES_REQUESTED');
    expect((await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: validSheetId }).orderBy('created_at').select('comment')))
      .toEqual([{ comment: 'retained history' }, { comment: 'Approval reversed: current reason' }]);

    // Reapprove the same sheet and reverse it again: structured audit fields describe
    // the latest reversal while the comment stream retains both events.
    const secondStaleAt = new Date('2024-01-01T00:00:00Z');
    await tenantTable(f.tenantId, 'time_sheets').where({ id: validSheetId }).update({
      approval_status: 'APPROVED', approved_at: secondStaleAt, approved_by: f.subject,
      reversal_reason: 'prior reversal', reversed_at: secondStaleAt, reversed_by: f.subject,
    });
    await tenantTable(f.tenantId, 'time_entries').where({ entry_id: validEntryId }).update({ approval_status: 'APPROVED' });
    const secondActionResult = await runWithApiKeyUser(actionUser, () => reverseTimeSheetApproval(validSheetId, f.actor, 'latest reason'));
    expect(secondActionResult).toBeUndefined();
    const reversedAgain = await tenantTable(f.tenantId, 'time_sheets').where({ id: validSheetId }).first();
    expect(reversedAgain).toMatchObject({ reversal_reason: 'latest reason', reversed_by: f.actor, approval_status: 'CHANGES_REQUESTED' });
    expect(reversedAgain.reversed_at).toBeInstanceOf(Date);
    expect(reversedAgain.reversed_at.getTime()).not.toBe(secondStaleAt.getTime());
    expect((await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: validSheetId }).orderBy('created_at').select('comment')))
      .toEqual([
        { comment: 'retained history' },
        { comment: 'Approval reversed: current reason' },
        { comment: 'Approval reversed: latest reason' },
      ]);
  });

  it('server action records the first reversal audit with the entry timestamp and history actor', async () => {
    const f = await seed();
    const sheetId = uuidv4();
    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'users').where({ user_id: f.subject }).update({ reports_to: f.actor });
    await tenantTable(f.tenantId, 'time_sheets').insert({
      tenant: f.tenantId, id: sheetId, user_id: f.subject, period_id: f.periodId,
      approval_status: 'APPROVED', approved_by: f.actor, approved_at: new Date(),
      reversal_reason: null, reversed_at: null, reversed_by: null,
    });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.subject, time_sheet_id: sheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'APPROVED', invoiced: false,
      created_at: db.fn.now(), updated_at: new Date('2025-01-01T00:00:00Z'),
    });
    grants.byUser.set(f.actor, new Set(['time_sheet:reverse', 'time_sheet:approve']));
    vi.spyOn(algaDb, 'createTenantKnex').mockResolvedValue({ knex: db, tenant: f.tenantId } as any);
    const actionUser = { user_id: f.actor, tenant: f.tenantId, user_type: 'internal' } as any;
    const startedAt = Date.now();
    await expect(runWithApiKeyUser(actionUser, () => reverseTimeSheetApproval(sheetId, f.actor, 'Correct the hours')))
      .resolves.toBeUndefined();
    const finishedAt = Date.now();

    const sheet = await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first();
    expect(sheet).toMatchObject({
      approval_status: 'CHANGES_REQUESTED', approved_at: null, approved_by: null,
      reversal_reason: 'Correct the hours', reversed_by: f.actor,
    });
    expect(sheet.reversed_at).toBeInstanceOf(Date);
    expect(sheet.reversed_at.getTime()).toBeGreaterThanOrEqual(startedAt);
    expect(sheet.reversed_at.getTime()).toBeLessThanOrEqual(finishedAt);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first())
      .toMatchObject({ approval_status: 'CHANGES_REQUESTED', updated_at: sheet.reversed_at });
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('user_id', 'comment', 'is_approver'))
      .toEqual([{ user_id: f.actor, comment: 'Approval reversed: Correct the hours', is_approver: true }]);
  });

  it('bulk route performs approvals and persists approval metadata, entry state, and comment', async () => {
    const f = await seed();
    const sheetId = uuidv4();
    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'users').where({ user_id: f.subject }).update({ reports_to: f.actor });
    await tenantTable(f.tenantId, 'time_sheets').insert({ tenant: f.tenantId, id: sheetId, user_id: f.subject, period_id: f.periodId, approval_status: 'SUBMITTED', submitted_at: new Date() });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.subject, time_sheet_id: sheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'SUBMITTED', created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    configureRouteBoundary(f.tenantId, f.actor);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    const response = await postRoute(bulkApprovalRoute as any, '/api/v1/time-sheets/bulk', { time_sheet_ids: [sheetId], approval_notes: 'smoke' });
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload.data.results).toMatchObject([{ success: true, time_sheet_id: sheetId }]);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).toMatchObject({ approval_status: 'APPROVED', approved_by: f.actor });
    expect((await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).approval_status).toBe('APPROVED');
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('comment')).toEqual([{ comment: 'smoke' }]);
  });

  it('bulk route denies not_self_approver without changing sheet, entries, or comments', async () => {
    const f = await seed();
    const sheetId = uuidv4();
    const entryId = uuidv4();
    await tenantTable(f.tenantId, 'time_sheets').insert({ tenant: f.tenantId, id: sheetId, user_id: f.actor, period_id: f.periodId, approval_status: 'SUBMITTED', submitted_at: new Date() });
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId, entry_id: entryId, user_id: f.actor, time_sheet_id: sheetId,
      start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
      work_timezone: 'UTC', approval_status: 'SUBMITTED', created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    configureRouteBoundary(f.tenantId, f.actor);
    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    grantRival(f); // not the sole approver, so the not_self_approver rule applies
    approvalBundleRules.rules = [{ resource: 'time_entry', action: 'approve', constraintKey: 'not_self_approver' }];
    const sheetBefore = await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first();
    const entryBefore = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first();
    const commentsBefore = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*');
    const response = await postRoute(bulkApprovalRoute as any, '/api/v1/time-sheets/bulk', { time_sheet_ids: [sheetId], approval_notes: 'must not persist' });
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload.data.results).toMatchObject([{ success: false, time_sheet_id: sheetId }]);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: sheetId }).first()).toEqual(sheetBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: entryId }).first()).toEqual(entryBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: sheetId }).select('*')).toEqual(commentsBefore);
  });

  it('reject route validates notes and performs an authorized atomic lifecycle transition', async () => {
    const f = await seed();
    await tenantTable(f.tenantId, 'users').where({ user_id: f.subject }).update({ reports_to: f.actor });
    const submittedId = uuidv4();
    const draftId = uuidv4();
    const draftPeriodId = uuidv4();
    await tenantTable(f.tenantId, 'time_periods').insert({ tenant: f.tenantId, period_id: draftPeriodId, start_date: '2026-02-02', end_date: '2026-02-09' });
    const submittedEntryId = uuidv4();
    const draftEntryId = uuidv4();
    for (const [id, status, entryId] of [[submittedId, 'SUBMITTED', submittedEntryId], [draftId, 'DRAFT', draftEntryId]] as const) {
      await tenantTable(f.tenantId, 'time_sheets').insert({ tenant: f.tenantId, id, user_id: f.subject, period_id: status === 'SUBMITTED' ? f.periodId : draftPeriodId, approval_status: status, submitted_at: status === 'SUBMITTED' ? new Date() : null });
      await tenantTable(f.tenantId, 'time_entries').insert({
        tenant: f.tenantId, entry_id: entryId, user_id: f.subject, time_sheet_id: id,
        start_time: new Date().toISOString(), end_time: new Date().toISOString(), work_date: '2026-01-06',
        work_timezone: 'UTC', approval_status: status, created_at: db.fn.now(), updated_at: db.fn.now(),
      });
    }
    configureRouteBoundary(f.tenantId, f.actor);
    const submittedBefore = await tenantTable(f.tenantId, 'time_sheets').where({ id: submittedId }).first();
    const entryBefore = await tenantTable(f.tenantId, 'time_entries').where({ entry_id: submittedEntryId }).first();
    const commentsBefore = await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: submittedId }).select('*');

    vi.mocked(usersActions.findUserByIdForApi).mockResolvedValueOnce(null as any);
    const missingPrincipal = await postRoute(rejectTimeSheetRoute as any, `/api/v1/time-sheets/${submittedId}/reject`, { notes: 'No principal' });
    expect(missingPrincipal.status).toBe(401);
    vi.mocked(usersActions.findUserByIdForApi).mockResolvedValueOnce({
      user_id: f.actor, tenant: f.tenantId, user_type: 'client',
    } as any);
    const invalidPrincipal = await postRoute(rejectTimeSheetRoute as any, `/api/v1/time-sheets/${submittedId}/reject`, { notes: 'Client principal' });
    expect(invalidPrincipal.status).toBe(401);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: submittedId }).first()).toEqual(submittedBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: submittedEntryId }).first()).toEqual(entryBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: submittedId }).select('*')).toEqual(commentsBefore);

    grants.byUser.set(f.actor, new Set());
    const unauthorized = await postRoute(rejectTimeSheetRoute as any, `/api/v1/time-sheets/${submittedId}/reject`, { notes: 'No permission' });
    expect(unauthorized.status).toBe(403);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: submittedId }).first()).toEqual(submittedBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: submittedEntryId }).first()).toEqual(entryBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: submittedId }).select('*')).toEqual(commentsBefore);

    grants.byUser.set(f.actor, new Set(['time_sheet:approve']));
    const invalidPayload = await postRoute(rejectTimeSheetRoute as any, `/api/v1/time-sheets/${submittedId}/reject`, { approval_status: 'CHANGES_REQUESTED' });
    expect(invalidPayload.status).toBe(400);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: submittedId }).first()).toEqual(submittedBefore);
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: submittedEntryId }).first()).toEqual(entryBefore);
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: submittedId }).select('*')).toEqual(commentsBefore);
    for (const malformedBody of ['{', '']) {
      const malformed = await postRawRoute(rejectTimeSheetRoute as any, `/api/v1/time-sheets/${submittedId}/reject`, malformedBody);
      expect(malformed.status).toBe(400);
      expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: submittedId }).first()).toEqual(submittedBefore);
      expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: submittedEntryId }).first()).toEqual(entryBefore);
      expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: submittedId }).select('*')).toEqual(commentsBefore);
    }
    const invalidState = await postRoute(rejectTimeSheetRoute as any, `/api/v1/time-sheets/${draftId}/reject`, { notes: 'No draft rejection' });
    expect(invalidState.status).toBe(409);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: draftId }).first()).toMatchObject({ approval_status: 'DRAFT' });
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: draftEntryId }).first()).toMatchObject({ approval_status: 'DRAFT' });
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: draftId }).select('*')).toEqual([]);
    const success = await postRoute(rejectTimeSheetRoute as any, `/api/v1/time-sheets/${submittedId}/reject`, { notes: 'Please correct the hours' });
    expect(success.status).toBe(200);
    expect(await tenantTable(f.tenantId, 'time_sheets').where({ id: submittedId }).first()).toMatchObject({ approval_status: 'CHANGES_REQUESTED' });
    expect(await tenantTable(f.tenantId, 'time_entries').where({ entry_id: submittedEntryId }).first()).toMatchObject({ approval_status: 'CHANGES_REQUESTED' });
    expect(await tenantTable(f.tenantId, 'time_sheet_comments').where({ time_sheet_id: submittedId }).select('comment')).toEqual([{ comment: 'Rejected: Please correct the hours' }]);
  });
});

function adminPassword(): string {
  try {
    return fs.readFileSync(path.resolve(process.cwd(), '..', 'secrets', 'postgres_password'), 'utf8').trim();
  } catch {
    return process.env.DB_PASSWORD_ADMIN || 'postpass123';
  }
}

function adminConnection(): Knex {
  const client = db.client.config.connection as Record<string, unknown>;
  return knexFactory({
    client: 'pg',
    connection: {
      host: client.host as string, port: client.port as number, database: client.database as string,
      user: process.env.DB_USER_ADMIN || 'postgres', password: adminPassword(),
    },
    pool: { min: 1, max: 3 },
  });
}
