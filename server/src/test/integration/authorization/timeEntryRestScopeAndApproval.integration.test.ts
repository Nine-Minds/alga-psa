// @vitest-environment node
/**
 * DB integration tests for REST time-entry read scope, approval, request-changes,
 * time-sheet approval, and update/delete owner/managed enforcement:
 *  - T001 (F005, F013, F016, F019): REST list, count, getById, getWithDetails under managed bundle,
 *    closed bundle, and API-key-targeted assignment.
 *  - T002 (F003, F004, F007, F013, F016): search, stats, and export (CSV + JSON) under managed bundle,
 *    hide_sensitive_fields redaction, and API-key-targeted assignment through ApiTimeEntryController.
 *  - T003 (F001, F008, F014): approveTimeEntries under Time Manager bundle (managed + not_self_approver),
 *    mixed batch per-entry results, all-denied throw, unbundled self-approval preserved.
 *  - T004 (F017, F018, F014): TimeEntryService.requestChanges + TimeSheetService.approveTimeSheet /
 *    requestChanges / bulkApprove enforce managed + not_self_approver and report per-entry denials.
 *  - T013 (F020, F014, F019): REST update/delete (single + bulk) deny restricted manager on unmanaged
 *    user's entry while owner, managed manager, and unrestricted admin succeed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { NextRequest } from 'next/server';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { openExport } from '../../../../test-utils/recordsExportHarness';
import { timeEntryApiExport } from '@alga-psa/scheduling/lib/recordsExport/timeEntryApiExport';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

const ref = vi.hoisted(() => ({
  knex: null as Knex | null,
  tenant: '',
  grantsByUser: new Map<string, Set<string>>(),
  controllerKeyRecord: null as any,
  controllerAuthContext: null as any,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@/lib/db', () => ({
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
}));
vi.mock('@/lib/db/db', () => ({
  getConnection: vi.fn(async () => ref.knex),
}));

const checkPerm = (user: any, resource: string, action: string) => {
  const userId = user?.user_id ?? user?.userId;
  const set = ref.grantsByUser.get(userId);
  return set ? set.has('*') || set.has(`${resource}:${action}`) : false;
};

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => checkPerm(user, resource, action)),
  getApiKeyUserOverride: () => null,
  getSession: async () => null,
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => checkPerm(user, resource, action)),
}));
vi.mock('server/src/lib/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => checkPerm(user, resource, action)),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => checkPerm(user, resource, action)),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyForTenant: vi.fn(async () => ref.controllerKeyRecord),
    validateApiKeyAnyTenant: vi.fn(async () => ref.controllerKeyRecord),
  },
}));
vi.mock('@/lib/api/middleware/apiMiddleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/middleware/apiMiddleware')>();
  return {
    ...actual,
    buildAuthenticatedApiContext: vi.fn(async () => ref.controllerAuthContext),
  };
});

import { TimeEntryService } from '@/lib/api/services/TimeEntryService';
import { TimeSheetService } from '@/lib/api/services/TimeSheetService';
import { ApiTimeEntryController } from '@/lib/api/controllers/ApiTimeEntryController';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/api/middleware/apiMiddleware';

const HOOK_TIMEOUT = 120_000;

describe('REST time-entry full scope, approval, request-changes, and update/delete authority (real Postgres)', () => {
  let db: Knex;
  let tenant: string;
  let unbundledTenant: string;
  const mark = uuidv4().slice(0, 8);

  const ids = {
    admin: '',
    manager: '',
    managed: '',
    unmanaged: '',
    closedUser: '',
    keyOwner: '',
    redactedManager: '',
    restrictedApiKeyId: uuidv4(),
    clientA: uuidv4(),
    clientB: uuidv4(),
    board: uuidv4(),
    status: uuidv4(),
    priority: uuidv4(),
    ticketA: uuidv4(),
    ticketB: uuidv4(),
    serviceType: uuidv4(),
    service: uuidv4(),
    period: uuidv4(),
    sheetManaged: uuidv4(),
    sheetUnmanaged: uuidv4(),
    sheetManager: uuidv4(),
    entryManaged: uuidv4(),
    entryUnmanaged: uuidv4(),
    entryManagerSelf: uuidv4(),
    entryClientB: uuidv4(),
  };

  let unbundledUserId = '';
  let unbundledEntryId = '';
  let unbundledSheetId = '';

  const ctxFor = (userId: string, opts: { tenant?: string; apiKeyId?: string } = {}) => ({
    tenant: opts.tenant ?? tenant,
    userId,
    ...(opts.apiKeyId ? { apiKeyId: opts.apiKeyId } : {}),
    user: {
      user_id: userId,
      tenant: opts.tenant ?? tenant,
      user_type: 'internal',
      first_name: 'Test',
      last_name: 'User',
    },
  });

  const makeEntryService = (t: string = tenant) => {
    const svc = new TimeEntryService();
    vi.spyOn(svc as any, 'getKnex').mockResolvedValue({ knex: db, tenant: t });
    return svc;
  };

  const makeSheetService = (t: string = tenant) => {
    const svc = new TimeSheetService();
    vi.spyOn(svc as any, 'getKnex').mockResolvedValue({ knex: db, tenant: t });
    return svc;
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;

    tenant = await createTenant(db, `TE Scope Approval ${mark}`);
    ref.tenant = tenant;

    ids.admin = await createUser(db, tenant, { user_type: 'internal', first_name: 'Ada', last_name: 'Admin' });
    ids.manager = await createUser(db, tenant, { user_type: 'internal', first_name: 'Mina', last_name: 'Manager' });
    ids.managed = await createUser(db, tenant, { user_type: 'internal', first_name: 'Milo', last_name: 'Managed' });
    ids.unmanaged = await createUser(db, tenant, { user_type: 'internal', first_name: 'Uma', last_name: 'Unmanaged' });
    ids.closedUser = await createUser(db, tenant, { user_type: 'internal', first_name: 'Cora', last_name: 'Closed' });
    ids.keyOwner = await createUser(db, tenant, { user_type: 'internal', first_name: 'Kira', last_name: 'KeyOwner' });
    ids.redactedManager = await createUser(db, tenant, { user_type: 'internal', first_name: 'Rory', last_name: 'Redacted' });

    // Set reporting hierarchy: managed reports_to manager (and redactedManager has no reports? let's make managed report to manager)
    await tenantDb(db, tenant).table('users').where({ user_id: ids.managed }).update({ reports_to: ids.manager });
    await tenantDb(db, tenant).table('users').where({ user_id: ids.keyOwner }).update({ reports_to: ids.redactedManager });

    // Permissions
    ref.grantsByUser.set(ids.admin, new Set(['*']));
    ref.grantsByUser.set(
      ids.manager,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:update', 'time_entry:delete', 'time_entry:approve', 'time_sheet:read', 'time_sheet:approve', 'time_sheet:read_all', 'ticket:read', 'ticket:update']),
    );
    ref.grantsByUser.set(
      ids.managed,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:update', 'time_entry:delete', 'ticket:read', 'ticket:update']),
    );
    ref.grantsByUser.set(
      ids.unmanaged,
      new Set(['time_entry:read', 'time_entry:create', 'time_entry:update', 'time_entry:delete', 'ticket:read', 'ticket:update']),
    );
    ref.grantsByUser.set(ids.closedUser, new Set(['time_entry:read', 'time_entry:approve']));
    ref.grantsByUser.set(ids.keyOwner, new Set(['time_entry:read', 'time_entry:approve', 'time_sheet:approve', 'time_sheet:read_all']));
    ref.grantsByUser.set(ids.redactedManager, new Set(['time_entry:read']));

    // Seed clients, board, tickets, service, period, sheets
    await db('clients').insert([
      { tenant, client_id: ids.clientA, client_name: `Client A ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: ids.clientB, client_name: `Client B ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
    ]);
    await db('boards').insert({ tenant, board_id: ids.board, board_name: `Support ${mark}`, is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant, priority_id: ids.priority, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 1, created_by: ids.admin });
    await db('statuses').insert({ tenant, status_id: ids.status, board_id: ids.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 1, created_by: ids.admin });
    await db('tickets').insert([
      { tenant, ticket_id: ids.ticketA, ticket_number: `TA-${mark}`, title: `Ticket A ${mark}`, client_id: ids.clientA, board_id: ids.board, status_id: ids.status, priority_id: ids.priority, entered_by: ids.admin },
      { tenant, ticket_id: ids.ticketB, ticket_number: `TB-${mark}`, title: `Ticket B ${mark}`, client_id: ids.clientB, board_id: ids.board, status_id: ids.status, priority_id: ids.priority, entered_by: ids.admin },
    ]);
    await db('service_types').insert({ id: ids.serviceType, tenant, name: `Hourly ${mark}`, is_active: true, order_number: 1 });
    await db('service_catalog').insert({
      service_id: ids.service,
      tenant,
      service_name: `Support Service ${mark}`,
      custom_service_type_id: ids.serviceType,
      billing_method: 'hourly',
      default_rate: 10000,
      unit_of_measure: 'hour',
    });

    await db('time_periods').insert({ tenant, period_id: ids.period, start_date: '2026-01-05', end_date: '2026-01-12' });
    await db('time_sheets').insert([
      { tenant, id: ids.sheetManaged, user_id: ids.managed, period_id: ids.period, approval_status: 'DRAFT' },
      { tenant, id: ids.sheetUnmanaged, user_id: ids.unmanaged, period_id: ids.period, approval_status: 'DRAFT' },
      { tenant, id: ids.sheetManager, user_id: ids.manager, period_id: ids.period, approval_status: 'DRAFT' },
    ]);

    const seedEntry = async (entryId: string, userId: string, sheetId: string, ticketId: string, hour: number, notes: string, approvalStatus = 'DRAFT') => {
      await db('time_entries').insert({
        tenant,
        entry_id: entryId,
        user_id: userId,
        time_sheet_id: sheetId,
        work_item_type: 'ticket',
        work_item_id: ticketId,
        service_id: ids.service,
        start_time: new Date(Date.UTC(2026, 0, 6, hour, 0, 0)),
        end_time: new Date(Date.UTC(2026, 0, 6, hour + 1, 0, 0)),
        work_date: '2026-01-06',
        work_timezone: 'UTC',
        billable_duration: 60,
        notes,
        approval_status: approvalStatus,
        created_at: new Date(),
        updated_at: new Date(),
      });
    };

    await seedEntry(ids.entryManaged, ids.managed, ids.sheetManaged, ids.ticketA, 9, `managed-note-${mark}`);
    await seedEntry(ids.entryUnmanaged, ids.unmanaged, ids.sheetUnmanaged, ids.ticketA, 10, `unmanaged-secret-${mark}`);
    await seedEntry(ids.entryManagerSelf, ids.manager, ids.sheetManager, ids.ticketA, 11, `manager-self-${mark}`);
    await seedEntry(ids.entryClientB, ids.managed, ids.sheetManaged, ids.ticketB, 12, `managed-clientB-${mark}`);

    // Create API key owned by unrestricted keyOwner
    await db('api_keys').insert({
      api_key_id: ids.restrictedApiKeyId,
      api_key: `ak_${mark}_${uuidv4()}`,
      user_id: ids.keyOwner,
      tenant,
      description: 'Restricted Client A Key',
      active: true,
    });

    // 1) Time Manager bundle: time_entry:read = managed, time_entry:approve = managed + not_self_approver
    const tmBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Time Manager ${mark}`,
      bundleKey: `time-manager-${mark}`,
      actorUserId: ids.admin,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: tmBundle.bundleId,
      revisionId: tmBundle.revisionId,
      resourceType: 'time_entry',
      action: 'read',
      templateKey: 'managed',
      actorUserId: ids.admin,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: tmBundle.bundleId,
      revisionId: tmBundle.revisionId,
      resourceType: 'time_entry',
      action: 'approve',
      templateKey: 'managed',
      constraintKey: 'not_self_approver',
      actorUserId: ids.admin,
    });
    await publishBundleRevision(db, {
      tenant,
      bundleId: tmBundle.bundleId,
      revisionId: tmBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: tmBundle.bundleId,
      targetType: 'user',
      targetId: ids.manager,
      actorUserId: ids.admin,
    });

    // 2) Closed bundle that does NOT name time_entry (only ticket:read)
    const closedBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Closed No Time ${mark}`,
      bundleKey: `closed-no-time-${mark}`,
      actorUserId: ids.admin,
    });
    await db('authorization_bundle_revisions')
      .where({ tenant, revision_id: closedBundle.revisionId })
      .update({ baseline: 'closed' });
    await upsertBundleRule(db, {
      tenant,
      bundleId: closedBundle.bundleId,
      revisionId: closedBundle.revisionId,
      resourceType: 'ticket',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [ids.clientA] },
      actorUserId: ids.admin,
    });
    await publishBundleRevision(db, {
      tenant,
      bundleId: closedBundle.bundleId,
      revisionId: closedBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: closedBundle.bundleId,
      targetType: 'user',
      targetId: ids.closedUser,
      actorUserId: ids.admin,
    });

    // 3) API-key-targeted bundle: narrows keyOwner's key to selected_clients = [clientA] & time_entry:approve = managed + not_self_approver
    const apiKeyBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Key Client A ${mark}`,
      bundleKey: `key-client-a-${mark}`,
      actorUserId: ids.admin,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: apiKeyBundle.bundleId,
      revisionId: apiKeyBundle.revisionId,
      resourceType: 'time_entry',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [ids.clientA] },
      actorUserId: ids.admin,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: apiKeyBundle.bundleId,
      revisionId: apiKeyBundle.revisionId,
      resourceType: 'time_entry',
      action: 'approve',
      templateKey: 'managed',
      constraintKey: 'not_self_approver',
      actorUserId: ids.admin,
    });
    await publishBundleRevision(db, {
      tenant,
      bundleId: apiKeyBundle.bundleId,
      revisionId: apiKeyBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: apiKeyBundle.bundleId,
      targetType: 'api_key',
      targetId: ids.restrictedApiKeyId,
      actorUserId: ids.admin,
    });

    // 4) Redacting bundle on redactedManager: time_entry:read with hide_sensitive_fields: ['notes']
    const redactBundle = await createAuthorizationBundle(db, {
      tenant,
      name: `Redact Notes ${mark}`,
      bundleKey: `redact-notes-${mark}`,
      actorUserId: ids.admin,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: redactBundle.bundleId,
      revisionId: redactBundle.revisionId,
      resourceType: 'time_entry',
      action: 'read',
      templateKey: 'selected_clients',
      constraintKey: 'hide_sensitive_fields',
      config: { selectedClientIds: [ids.clientA], redactedFields: ['notes'] },
      actorUserId: ids.admin,
    });
    await publishBundleRevision(db, {
      tenant,
      bundleId: redactBundle.bundleId,
      revisionId: redactBundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: redactBundle.bundleId,
      targetType: 'user',
      targetId: ids.redactedManager,
      actorUserId: ids.admin,
    });

    // 5) Unbundled tenant for self-approval preservation check
    unbundledTenant = await createTenant(db, `TE Unbundled ${mark}`);
    unbundledUserId = await createUser(db, unbundledTenant, { user_type: 'internal', first_name: 'Solo', last_name: 'Owner' });
    ref.grantsByUser.set(unbundledUserId, new Set(['*']));
    const uPeriod = uuidv4();
    unbundledSheetId = uuidv4();
    unbundledEntryId = uuidv4();
    await db('time_periods').insert({ tenant: unbundledTenant, period_id: uPeriod, start_date: '2026-01-05', end_date: '2026-01-12' });
    await db('time_sheets').insert({ tenant: unbundledTenant, id: unbundledSheetId, user_id: unbundledUserId, period_id: uPeriod, approval_status: 'SUBMITTED' });
    await db('time_entries').insert({
      tenant: unbundledTenant,
      entry_id: unbundledEntryId,
      user_id: unbundledUserId,
      time_sheet_id: unbundledSheetId,
      work_item_type: 'ad_hoc',
      work_item_id: uuidv4(),
      start_time: new Date(Date.UTC(2026, 0, 6, 9, 0, 0)),
      end_time: new Date(Date.UTC(2026, 0, 6, 10, 0, 0)),
      work_date: '2026-01-06',
      work_timezone: 'UTC',
      billable_duration: 60,
      notes: 'unbundled self entry',
      approval_status: 'SUBMITTED',
      created_at: new Date(),
      updated_at: new Date(),
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('T001: REST list, count, getById, and getWithDetails honor managed bundle, closed bundle, and API-key-targeted assignment', async () => {
    const svc = makeEntryService();

    // Manager with Time Manager bundle sees ONLY managed user's entries (entryManaged + entryClientB)
    const managerList = await svc.list({ page: 1, limit: 50 }, ctxFor(ids.manager));
    expect(managerList.total).toBe(2);
    expect(managerList.data.map((r: any) => r.entry_id).sort()).toEqual([ids.entryManaged, ids.entryClientB].sort());

    expect(await svc.getById(ids.entryManaged, ctxFor(ids.manager))).toBeTruthy();
    expect(await svc.getWithDetails(ids.entryManaged, ctxFor(ids.manager))).toBeTruthy();
    expect(await svc.getById(ids.entryUnmanaged, ctxFor(ids.manager))).toBeNull();
    expect(await svc.getWithDetails(ids.entryUnmanaged, ctxFor(ids.manager))).toBeNull();
    expect(await svc.getById(ids.entryManagerSelf, ctxFor(ids.manager))).toBeNull();

    // Closed bundle not naming time_entry denies everything
    const closedList = await svc.list({ page: 1, limit: 50 }, ctxFor(ids.closedUser));
    expect(closedList.total).toBe(0);
    expect(closedList.data).toEqual([]);
    expect(await svc.getById(ids.entryManaged, ctxFor(ids.closedUser))).toBeNull();

    // Unrestricted keyOwner sees all 4 entries without the restricted API key
    const ownerList = await svc.list({ page: 1, limit: 50 }, ctxFor(ids.keyOwner));
    expect(ownerList.total).toBe(4);

    // Same owner using the restricted API key sees ONLY Client A entries (3 entries, excluding entryClientB)
    const keyList = await svc.list({ page: 1, limit: 50 }, ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId }));
    expect(keyList.total).toBe(3);
    expect(keyList.data.map((r: any) => r.entry_id)).not.toContain(ids.entryClientB);
    expect(await svc.getById(ids.entryClientB, ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId }))).toBeNull();
    expect(await svc.getById(ids.entryManaged, ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId }))).toBeTruthy();
  });

  it('T002: search, stats, and export (CSV + JSON) honor managed bundle, hide_sensitive_fields, and API-key controller propagation', async () => {
    const svc = makeEntryService();

    // Managed bundle narrows search, stats, and export (CSV + JSON)
    const searchRes = await svc.searchTimeEntries({ query: mark, limit: 50 }, ctxFor(ids.manager));
    expect(searchRes.total).toBe(2);
    expect(searchRes.data.map((r: any) => r.entry_id).sort()).toEqual([ids.entryManaged, ids.entryClientB].sort());

    const statsRes = await svc.getTimeEntryStatistics(undefined, ctxFor(ids.manager));
    expect(statsRes.total_entries).toBe(2);

    const exportFor = (userId: string, format: 'csv' | 'json', apiKeyId?: string) =>
      openExport(db, timeEntryApiExport, ctxFor(userId).user, {}, { format, apiKeyId });
    const exportJson = await exportFor(ids.manager, 'json');
    const exportCsv = JSON.stringify((await exportFor(ids.manager, 'csv')).rows);
    expect(exportJson.records.map((r) => r.entry_id).sort()).toEqual([ids.entryManaged, ids.entryClientB].sort());
    expect(exportCsv).toContain(`managed-note-${mark}`);
    expect(exportCsv).not.toContain(`unmanaged-secret-${mark}`);
    expect(exportCsv).not.toContain(`manager-self-${mark}`);

    const keyExport = await exportFor(ids.keyOwner, 'json', ids.restrictedApiKeyId);
    expect(keyExport.records).toHaveLength(3);
    expect(keyExport.records.map((r) => r.entry_id)).not.toContain(ids.entryClientB);

    // End-to-end controller propagation for restricted API key (owner sees 4, restricted key sees 3 via controller!)
    const controller = new ApiTimeEntryController();
    vi.spyOn(controller as any, 'assertProductApiAccess').mockResolvedValue(undefined);
    vi.spyOn((controller as any).timeEntryService, 'getKnex').mockResolvedValue({ knex: db, tenant });

    ref.controllerKeyRecord = { user_id: ids.keyOwner, tenant, api_key_id: ids.restrictedApiKeyId };
    ref.controllerAuthContext = { userId: ids.keyOwner, viaPrincipalUserId: null, user: ctxFor(ids.keyOwner).user };

    const ctrlSearchRes = await controller.search()(
      new NextRequest(`http://localhost/api/v1/time-entries/search?query=${mark}`, {
        headers: { 'x-api-key': 'restricted-key', 'x-tenant-id': tenant },
      }),
    );
    expect(ctrlSearchRes.status).toBe(200);
    const ctrlSearchBody = await ctrlSearchRes.json();
    expect(ctrlSearchBody.data).toHaveLength(3);
    expect(ctrlSearchBody.data.map((r: any) => r.entry_id)).not.toContain(ids.entryClientB);

    const ctrlStatsRes = await controller.stats()(
      new NextRequest('http://localhost/api/v1/time-entries/stats', {
        headers: { 'x-api-key': 'restricted-key', 'x-tenant-id': tenant },
      }),
    );
    expect(ctrlStatsRes.status).toBe(200);
    const ctrlStatsBody = await ctrlStatsRes.json();
    expect(ctrlStatsBody.data.total_entries).toBe(3);

    // hide_sensitive_fields redacts notes on JSON export & prevents searching hidden notes
    const redactedJson = await exportFor(ids.redactedManager, 'json');
    expect(redactedJson.records).toHaveLength(3);
    for (const row of redactedJson.records) {
      expect(row).not.toHaveProperty('notes');
    }
    const redactedSearch = await svc.searchTimeEntries({ query: `managed-note-${mark}`, limit: 50 }, ctxFor(ids.redactedManager));
    expect(redactedSearch.total).toBe(0);
    expect(redactedSearch.data).toEqual([]);
  });

  it('T003: approveTimeEntries enforces managed + not_self_approver atomically with mixed-batch results and preserves unbundled self-approval', async () => {
    const svc = makeEntryService();

    // Put entries into SUBMITTED state; the lifecycle only reviews entries on a SUBMITTED sheet.
    await db('time_sheets')
      .where({ tenant })
      .whereIn('id', [ids.sheetManaged, ids.sheetUnmanaged, ids.sheetManager])
      .update({ approval_status: 'SUBMITTED' });
    await db('time_entries')
      .where({ tenant })
      .whereIn('entry_id', [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf])
      .update({ approval_status: 'SUBMITTED' });

    // Mixed batch: managed (allowed), unmanaged (denied), self (denied)
    const mixed = await svc.approveTimeEntries(
      { entry_ids: [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf] },
      ctxFor(ids.manager),
    );
    expect(mixed.approved_count).toBe(1);
    expect(mixed.results).toEqual([
      { success: true, entry_id: ids.entryManaged },
      expect.objectContaining({ success: false, entry_id: ids.entryUnmanaged }),
      expect.objectContaining({ success: false, entry_id: ids.entryManagerSelf }),
    ]);

    const rows = await db('time_entries')
      .where({ tenant })
      .whereIn('entry_id', [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf])
      .select('entry_id', 'approval_status');
    const statusById = Object.fromEntries(rows.map((r: any) => [r.entry_id, r.approval_status]));
    expect(statusById[ids.entryManaged]).toBe('APPROVED');
    expect(statusById[ids.entryUnmanaged]).toBe('SUBMITTED');
    expect(statusById[ids.entryManagerSelf]).toBe('SUBMITTED');

    // All-denied batch throws ValidationError
    await expect(
      svc.approveTimeEntries({ entry_ids: [ids.entryUnmanaged, ids.entryManagerSelf] }, ctxFor(ids.manager)),
    ).rejects.toBeInstanceOf(ValidationError);

    // Self-approval in a tenant with no bundle rules follows the sole-approver rule: denied while another
    // active internal approver exists, allowed once they are inactive (or when nobody else can approve).
    const unbundledSvc = makeEntryService(unbundledTenant);
    const unbundledEntryStatus = async () =>
      (await db('time_entries').where({ tenant: unbundledTenant, entry_id: unbundledEntryId }).first()).approval_status;
    const secondApproverId = await createUser(db, unbundledTenant, { user_type: 'internal', first_name: 'Second', last_name: 'Approver' });
    ref.grantsByUser.set(secondApproverId, new Set(['*']));
    await expect(
      unbundledSvc.approveTimeEntries(
        { entry_ids: [unbundledEntryId] },
        ctxFor(unbundledUserId, { tenant: unbundledTenant }),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await unbundledEntryStatus()).toBe('SUBMITTED');

    await db('users').where({ tenant: unbundledTenant, user_id: secondApproverId }).update({ is_inactive: true });
    expect(await unbundledSvc.approveTimeEntries(
      { entry_ids: [unbundledEntryId] },
      ctxFor(unbundledUserId, { tenant: unbundledTenant }),
    )).toMatchObject({ approved_count: 1 });
    expect(await unbundledEntryStatus()).toBe('APPROVED');

    // Reset sheets and entries back to DRAFT for subsequent tests
    await db('time_sheets')
      .where({ tenant })
      .whereIn('id', [ids.sheetManaged, ids.sheetUnmanaged, ids.sheetManager])
      .update({ approval_status: 'DRAFT', approved_at: null, approved_by: null });
    await db('time_entries')
      .where({ tenant })
      .whereIn('entry_id', [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf])
      .update({ approval_status: 'DRAFT' });
  });

  it('T004: requestChanges and TimeSheetService approve/requestChanges/bulkApprove enforce managed + not_self_approver and report per-entry denials', async () => {
    const entrySvc = makeEntryService();
    const sheetSvc = makeSheetService();

    // 1) TimeEntryService.requestChanges (entries are reviewed on a SUBMITTED sheet)
    await db('time_sheets')
      .where({ tenant })
      .whereIn('id', [ids.sheetManaged, ids.sheetUnmanaged, ids.sheetManager])
      .update({ approval_status: 'SUBMITTED' });
    await db('time_entries')
      .where({ tenant })
      .whereIn('entry_id', [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf])
      .update({ approval_status: 'SUBMITTED' });

    const reqRes = await entrySvc.requestChanges(
      { entry_ids: [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf], change_reason: 'Clarify work' },
      ctxFor(ids.manager),
    );
    expect(reqRes).toEqual([
      { success: true, entry_id: ids.entryManaged },
      expect.objectContaining({ success: false, entry_id: ids.entryUnmanaged }),
      expect.objectContaining({ success: false, entry_id: ids.entryManagerSelf }),
    ]);

    const afterEntries = await db('time_entries')
      .where({ tenant })
      .whereIn('entry_id', [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf])
      .select('entry_id', 'approval_status');
    const byId = Object.fromEntries(afterEntries.map((r: any) => [r.entry_id, r.approval_status]));
    expect(byId[ids.entryManaged]).toBe('CHANGES_REQUESTED');
    expect(byId[ids.entryUnmanaged]).toBe('SUBMITTED');
    expect(byId[ids.entryManagerSelf]).toBe('SUBMITTED');

    // 2) TimeSheetService approveTimeSheet, requestChanges, bulkApprove
    await db('time_sheets')
      .where({ tenant })
      .whereIn('id', [ids.sheetManaged, ids.sheetUnmanaged, ids.sheetManager])
      .update({ approval_status: 'SUBMITTED' });

    // Unmanaged sheet & own sheet denied on approve and requestChanges
    await expect(
      sheetSvc.approveTimeSheet(ids.sheetUnmanaged, { approval_notes: 'nope' } as any, ctxFor(ids.manager)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      sheetSvc.approveTimeSheet(ids.sheetManager, { approval_notes: 'self' } as any, ctxFor(ids.manager)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      sheetSvc.requestChanges(ids.sheetUnmanaged, { change_reason: 'nope' } as any, ctxFor(ids.manager)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      sheetSvc.requestChanges(ids.sheetManager, { change_reason: 'self' } as any, ctxFor(ids.manager)),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Restricted API key targeting managed + not_self_approver ALSO denies unmanaged sheet approval
    await expect(
      sheetSvc.approveTimeSheet(ids.sheetUnmanaged, {} as any, ctxFor(ids.keyOwner, { apiKeyId: ids.restrictedApiKeyId })),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Managed sheet requestChanges succeeds
    const rcSheet = await sheetSvc.requestChanges(ids.sheetManaged, { change_reason: 'Add details' } as any, ctxFor(ids.manager));
    expect(rcSheet.approval_status).toBe('CHANGES_REQUESTED');

    // Move managed sheet back to SUBMITTED and test bulkApprove mixed batch
    await db('time_sheets').where({ tenant, id: ids.sheetManaged }).update({ approval_status: 'SUBMITTED' });
    const bulkRes = await sheetSvc.bulkApprove(
      { time_sheet_ids: [ids.sheetManaged, ids.sheetUnmanaged, ids.sheetManager] },
      ctxFor(ids.manager),
    );
    expect(bulkRes).toEqual([
      expect.objectContaining({ success: true, time_sheet_id: ids.sheetManaged }),
      expect.objectContaining({ success: false, time_sheet_id: ids.sheetUnmanaged }),
      expect.objectContaining({ success: false, time_sheet_id: ids.sheetManager }),
    ]);

    // Reset sheets & entries back to DRAFT
    await db('time_sheets')
      .where({ tenant })
      .whereIn('id', [ids.sheetManaged, ids.sheetUnmanaged, ids.sheetManager])
      .update({ approval_status: 'DRAFT', approved_at: null, approved_by: null });
    await db('time_entries')
      .where({ tenant })
      .whereIn('entry_id', [ids.entryManaged, ids.entryUnmanaged, ids.entryManagerSelf])
      .update({ approval_status: 'DRAFT' });
  });

  it('T013: REST update/delete (single + bulk) enforce managed relationship while owner, managed manager, and unrestricted admin succeed', async () => {
    const svc = makeEntryService();

    // Seed disposable entries on DRAFT sheets
    const mkEntry = async (userId: string, sheetId: string, hour: number) => {
      const id = uuidv4();
      await db('time_entries').insert({
        tenant,
        entry_id: id,
        user_id: userId,
        time_sheet_id: sheetId,
        work_item_type: 'ticket',
        work_item_id: ids.ticketA,
        service_id: ids.service,
        start_time: new Date(Date.UTC(2026, 0, 7, hour, 0, 0)),
        end_time: new Date(Date.UTC(2026, 0, 7, hour + 1, 0, 0)),
        work_date: '2026-01-07',
        work_timezone: 'UTC',
        billable_duration: 60,
        notes: 'initial',
        approval_status: 'DRAFT',
        created_at: new Date(),
        updated_at: new Date(),
      });
      return id;
    };

    const managedForUpdate = await mkEntry(ids.managed, ids.sheetManaged, 9);
    const managedForDelete = await mkEntry(ids.managed, ids.sheetManaged, 10);
    const unmanagedEntry = await mkEntry(ids.unmanaged, ids.sheetUnmanaged, 9);
    const ownerEntry = await mkEntry(ids.unmanaged, ids.sheetUnmanaged, 10);
    const adminTarget = await mkEntry(ids.unmanaged, ids.sheetUnmanaged, 11);
    const disposableIds = [managedForUpdate, managedForDelete, unmanagedEntry, ownerEntry, adminTarget];

    try {
      // 1) Restricted manager CANNOT update or delete unmanaged user's entry (single + bulk)
      expect(await svc.update(unmanagedEntry, { notes: 'hijack' } as any, ctxFor(ids.manager))).toBeNull();
      await expect(svc.delete(unmanagedEntry, ctxFor(ids.manager))).rejects.toBeInstanceOf(NotFoundError);

      const bulkUpd = await svc.bulkUpdateTimeEntries(
        { entries: [{ entry_id: unmanagedEntry, data: { notes: 'bulk-hijack' } as any }, { entry_id: managedForUpdate, data: { notes: 'manager-edited' } as any }] },
        ctxFor(ids.manager),
      );
      expect(bulkUpd).toEqual([
        expect.objectContaining({ success: false, entry_id: unmanagedEntry }),
        expect.objectContaining({ success: true, data: expect.objectContaining({ entry_id: managedForUpdate }) }),
      ]);
      expect((await db('time_entries').where({ tenant, entry_id: unmanagedEntry }).first()).notes).toBe('initial');
      expect((await db('time_entries').where({ tenant, entry_id: managedForUpdate }).first()).notes).toBe('manager-edited');

      const bulkDel = await svc.bulkDeleteTimeEntries(
        { entry_ids: [unmanagedEntry, managedForDelete] },
        ctxFor(ids.manager),
      );
      expect(bulkDel).toEqual([
        expect.objectContaining({ success: false, entry_id: unmanagedEntry }),
        expect.objectContaining({ success: true, entry_id: managedForDelete }),
      ]);
      expect(await db('time_entries').where({ tenant, entry_id: unmanagedEntry }).first()).toBeTruthy();
      expect(await db('time_entries').where({ tenant, entry_id: managedForDelete }).first()).toBeUndefined();

      // 2) Owner CAN update and delete their own entry
      const ownerUpdated = await svc.update(ownerEntry, { notes: 'owner-edited' } as any, ctxFor(ids.unmanaged));
      expect(ownerUpdated?.notes).toBe('owner-edited');
      await svc.delete(ownerEntry, ctxFor(ids.unmanaged));
      expect(await db('time_entries').where({ tenant, entry_id: ownerEntry }).first()).toBeUndefined();

      // 3) Unrestricted admin CAN update and delete another user's entry
      const adminUpdated = await svc.update(adminTarget, { notes: 'admin-edited' } as any, ctxFor(ids.admin));
      expect(adminUpdated?.notes).toBe('admin-edited');
      await svc.delete(adminTarget, ctxFor(ids.admin));
      expect(await db('time_entries').where({ tenant, entry_id: adminTarget }).first()).toBeUndefined();
    } finally {
      await db('time_entries').where({ tenant }).whereIn('entry_id', disposableIds).delete();
    }
  });
});
