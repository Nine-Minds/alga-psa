/**
 * DB-backed REST integration tests for ticket bundle reads, bundle mutations,
 * sync_updates master propagation, and create-from-asset authorization,
 * derivation, and atomicity (T004, T009, T010, T011, T014, T015).
 *
 * Exercises real ApiTicketController + real TicketService + real PostgreSQL +
 * real authorization kernel + real API-key bundle narrowing rules.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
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
  apiKeyRecords: new Map<string, { api_key_id: string; tenant: string; user_id: string }>(),
  usersById: new Map<string, any>(),
  deniedPermissions: new Set<string>(),
}));

const publishedEvents = vi.hoisted(() => [] as any[]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));

vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));

vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  runWithTenant: vi.fn(async (_tenant: string, cb: () => Promise<any>) => cb()),
  runWithApiKeyUser: vi.fn(async (_user: unknown, cb: () => Promise<any>) => cb()),
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: vi.fn(async () => ref.knex),
}));

vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyForTenant: vi.fn(async (key: string) => ref.apiKeyRecords.get(key) ?? null),
    validateApiKeyAnyTenant: vi.fn(async (key: string) => ref.apiKeyRecords.get(key) ?? null),
  },
}));

vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async (userId: string) => ref.usersById.get(userId) ?? null),
}));

vi.mock('@/lib/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) => {
    return !ref.deniedPermissions.has(`${resource}:${action}`);
  }),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) => {
    return !ref.deniedPermissions.has(`${resource}:${action}`);
  }),
}));

vi.mock('@/lib/api/rateLimit/enforce', () => ({
  enforceApiRateLimit: vi.fn(async () => null),
  shouldBypassRateLimit: vi.fn(() => false),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (e: any) => { publishedEvents.push(e); }),
  publishWorkflowEvent: vi.fn(async (e: any) => { publishedEvents.push(e); }),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async (e: any) => { publishedEvents.push(e); }),
  publishWorkflowEvent: vi.fn(async (e: any) => { publishedEvents.push(e); }),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/analytics', () => ({
  captureAnalytics: vi.fn(),
  ServerAnalyticsTracker: class {},
  analytics: { capture: vi.fn() },
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('../../../../../packages/tickets/src/lib/liveUpdates', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishTicketUpdate: vi.fn(),
}));

import { ApiTicketController } from '../../../lib/api/controllers/ApiTicketController';
import { TicketService } from '../../../lib/api/services/TicketService';

describe('REST ticket bundle & createFromAsset authorization (T004, T009, T010, T011, T014, T015)', () => {
  let db: Knex;
  let tenant: string;
  let previousKernel: unknown;
  const mark = uuidv4().slice(0, 8);

  const ids = {
    clientA: uuidv4(),
    clientB: uuidv4(),
    boardA: uuidv4(),
    boardB: uuidv4(),
    statusAOpen: uuidv4(),
    statusAInProgress: uuidv4(),
    statusAClosed: uuidv4(),
    statusBOpen: uuidv4(),
    statusBClosed: uuidv4(),
    priorityNormal: uuidv4(),
    priorityHigh: uuidv4(),
    profileA: uuidv4(),
    profileB: uuidv4(),
    contactA: uuidv4(),
    contactB: uuidv4(),
    assetA: uuidv4(),
    assetB: uuidv4(),
    adminUserId: '',
    otherAgentId: '',
    unrestrictedKeyId: uuidv4(),
    boardAUpdateKeyId: uuidv4(),
    clientAReadUpdateKeyId: uuidv4(),
    clientARedactingKeyId: uuidv4(),
    assetClientAKeyId: uuidv4(),
  };

  const keys = {
    unrestricted: `key_unrestricted_${mark}`,
    boardAUpdate: `key_board_a_${mark}`,
    clientAReadUpdate: `key_client_a_${mark}`,
    clientARedacting: `key_client_a_redact_${mark}`,
    assetClientA: `key_asset_a_${mark}`,
  };

  function makeReq(path: string, opts: { method?: string; key?: string; body?: unknown } = {}) {
    const url = `http://localhost:3000${path}`;
    const headers: Record<string, string> = {
      'x-api-key': opts.key ?? keys.unrestricted,
      'x-tenant-id': tenant,
    };
    const init: RequestInit = { method: opts.method ?? 'GET', headers };
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return new NextRequest(url, init as any);
  }

  let ticketSeq = 1;
  async function insertTicket(opts: {
    clientId: string;
    boardId: string;
    statusId?: string;
    isClosed?: boolean;
    masterTicketId?: string | null;
    title?: string;
  }) {
    const ticketId = uuidv4();
    const num = `REST-${mark}-${String(ticketSeq++).padStart(4, '0')}`;
    const statusId = opts.statusId ?? (opts.boardId === ids.boardA ? ids.statusAOpen : ids.statusBOpen);
    const isClosed = opts.isClosed ?? (statusId === ids.statusAClosed || statusId === ids.statusBClosed);
    await db('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: num,
      title: opts.title ?? `Ticket ${num}`,
      client_id: opts.clientId,
      board_id: opts.boardId,
      status_id: statusId,
      priority_id: ids.priorityNormal,
      is_closed: isClosed,
      closed_at: isClosed ? new Date().toISOString() : null,
      master_ticket_id: opts.masterTicketId ?? null,
      entered_by: ids.adminUserId,
      entered_at: new Date().toISOString(),
    });
    return { ticket_id: ticketId, ticket_number: num };
  }

  async function assignApiKeyBundle(
    apiKeyId: string,
    rules: Array<{
      resourceType: 'ticket' | 'asset';
      action: 'read' | 'update';
      templateKey: string;
      config: Record<string, unknown>;
    }>,
  ) {
    const created = await createAuthorizationBundle(db, {
      tenant,
      name: `RestBundle-${uuidv4().slice(0, 8)}`,
      actorUserId: ids.adminUserId,
    });
    for (const rule of rules) {
      await upsertBundleRule(db, {
        tenant,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        resourceType: rule.resourceType,
        action: rule.action,
        templateKey: rule.templateKey as any,
        config: rule.config,
        actorUserId: ids.adminUserId,
      });
    }
    await publishBundleRevision(db as any, {
      tenant,
      bundleId: created.bundleId,
      revisionId: created.revisionId,
      actorUserId: ids.adminUserId,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: created.bundleId,
      targetType: 'api_key',
      targetId: apiKeyId,
      actorUserId: ids.adminUserId,
    });
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
    ref.knex = db;
    tenant = await createTenant(db, `REST Bundle Authz ${mark}`);
    ref.tenant = tenant;

    // Install EE authorization kernel so bundle narrowing rules apply to per-row REST checks.
    previousKernel = (globalThis as any).__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../../ee/server/src/lib/authorization/kernel');
    (globalThis as any).__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();

    ids.adminUserId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Api', last_name: 'Admin' });
    ids.otherAgentId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Target', last_name: 'Agent' });

    const roleId = uuidv4();
    await db('roles').insert({ tenant, role_id: roleId, role_name: `rest-bundle-${mark}`, msp: true, client: false });
    for (const [resource, actions] of [
      ['ticket', ['read', 'create', 'update', 'delete']],
      ['asset', ['read']],
    ] as const) {
      for (const action of actions) {
        let perm = await db('permissions').where({ tenant, resource, action }).first('permission_id');
        if (!perm) {
          const permissionId = uuidv4();
          await db('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: false });
          perm = { permission_id: permissionId };
        }
        await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: perm.permission_id });
      }
    }
    await db('user_roles').insert({ tenant, user_id: ids.adminUserId, role_id: roleId });

    ref.usersById.set(ids.adminUserId, {
      user_id: ids.adminUserId,
      user_type: 'internal',
      first_name: 'Api',
      last_name: 'Admin',
      tenant,
      roles: [{ role_id: roleId }],
    });

    await db('clients').insert([
      { tenant, client_id: ids.clientA, client_name: `REST Client A ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: ids.clientB, client_name: `REST Client B ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
    ]);

    await db('client_billing_profiles').insert([
      { tenant, billing_profile_id: ids.profileA, client_id: ids.clientA, name: 'Profile A', is_default: true },
      { tenant, billing_profile_id: ids.profileB, client_id: ids.clientB, name: 'Profile B', is_default: true },
    ]);

    await db('contacts').insert([
      { tenant, contact_name_id: ids.contactA, client_id: ids.clientA, full_name: 'Contact A', email: `a-${mark}@clienta.test` },
      { tenant, contact_name_id: ids.contactB, client_id: ids.clientB, full_name: 'Contact B', email: `b-${mark}@clientb.test` },
    ]);

    await db('assets').insert([
      {
        tenant,
        asset_id: ids.assetA,
        asset_tag: `AST-A-${mark}`,
        name: 'Asset Alpha',
        status: 'active',
        asset_type: 'laptop',
        client_id: ids.clientA,
        billing_profile_id: ids.profileA,
        contact_name_id: ids.contactA,
      },
      {
        tenant,
        asset_id: ids.assetB,
        asset_tag: `AST-B-${mark}`,
        name: 'Asset Beta',
        status: 'active',
        asset_type: 'laptop',
        client_id: ids.clientB,
        billing_profile_id: ids.profileB,
        contact_name_id: ids.contactB,
      },
    ]);

    await db('boards').insert([
      { tenant, board_id: ids.boardA, board_name: 'Board A', is_default: true, is_inactive: false },
      { tenant, board_id: ids.boardB, board_name: 'Board B', is_default: false, is_inactive: false },
    ]);

    await db('priorities').insert([
      { tenant, priority_id: ids.priorityNormal, priority_name: 'Normal', item_type: 'ticket', color: '#3B82F6', order_number: 1, created_by: ids.adminUserId },
      { tenant, priority_id: ids.priorityHigh, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 2, created_by: ids.adminUserId },
    ]);

    await db('statuses').insert([
      { tenant, status_id: ids.statusAOpen, board_id: ids.boardA, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 1, created_by: ids.adminUserId },
      { tenant, status_id: ids.statusAInProgress, board_id: ids.boardA, name: 'In Progress', status_type: 'ticket', is_closed: false, is_default: false, order_number: 2, created_by: ids.adminUserId },
      { tenant, status_id: ids.statusAClosed, board_id: ids.boardA, name: 'Closed', status_type: 'ticket', is_closed: true, is_default: false, order_number: 3, created_by: ids.adminUserId },
      { tenant, status_id: ids.statusBOpen, board_id: ids.boardB, name: 'Open B', status_type: 'ticket', is_closed: false, is_default: true, order_number: 1, created_by: ids.adminUserId },
      { tenant, status_id: ids.statusBClosed, board_id: ids.boardB, name: 'Closed B', status_type: 'ticket', is_closed: true, is_default: false, order_number: 2, created_by: ids.adminUserId },
    ]);

    const keyRows = [
      { api_key_id: ids.unrestrictedKeyId, api_key: keys.unrestricted, description: 'Unrestricted' },
      { api_key_id: ids.boardAUpdateKeyId, api_key: keys.boardAUpdate, description: 'Board A Update' },
      { api_key_id: ids.clientAReadUpdateKeyId, api_key: keys.clientAReadUpdate, description: 'Client A Read/Update' },
      { api_key_id: ids.clientARedactingKeyId, api_key: keys.clientARedacting, description: 'Client A Redacting' },
      { api_key_id: ids.assetClientAKeyId, api_key: keys.assetClientA, description: 'Asset Client A' },
    ];
    for (const row of keyRows) {
      await db('api_keys').insert({
        tenant,
        api_key_id: row.api_key_id,
        api_key: row.api_key,
        user_id: ids.adminUserId,
        description: row.description,
        active: true,
      });
      ref.apiKeyRecords.set(row.api_key, {
        api_key_id: row.api_key_id,
        tenant,
        user_id: ids.adminUserId,
      });
    }

    // Key for T004: ticket:update restricted to Board A (excludes Board B)
    await assignApiKeyBundle(ids.boardAUpdateKeyId, [
      { resourceType: 'ticket', action: 'update', templateKey: 'selected_boards', config: { selectedBoardIds: [ids.boardA] } },
    ]);

    // Key for T009/T010: ticket:read and ticket:update restricted to Client A
    await assignApiKeyBundle(ids.clientAReadUpdateKeyId, [
      { resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] } },
      { resourceType: 'ticket', action: 'update', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] } },
    ]);

    // Key for T009 redaction path: Client A + redact tickets.title
    await assignApiKeyBundle(ids.clientARedactingKeyId, [
      {
        resourceType: 'ticket',
        action: 'read',
        templateKey: 'selected_clients',
        config: { selectedClientIds: [ids.clientA], redactedFields: ['tickets.title'] },
      },
    ]);

    // Key for T011: asset:read restricted to Client A
    await assignApiKeyBundle(ids.assetClientAKeyId, [
      { resourceType: 'asset', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] } },
    ]);
  }, 120_000);

  beforeEach(() => {
    ref.deniedPermissions.clear();
    publishedEvents.length = 0;
  });

  afterAll(async () => {
    (globalThis as any).__algaAuthorizationKernelSingleton = previousKernel;
    await db?.destroy().catch(() => undefined);
  });

  it('T004: PUT /tickets/{master}/status, /assignment, and generic update deny and write nothing when a child is on an update-excluded board; in-scope succeeds', async () => {
    const controller = new ApiTicketController();
    const masterA = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA });
    const childB = await insertTicket({ clientId: ids.clientA, boardId: ids.boardB, masterTicketId: masterA.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterA.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    // 1) PUT /status -> 403, zero writes
    const statusRes = await controller.updateStatus()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/status`, {
        method: 'PUT',
        key: keys.boardAUpdate,
        body: { status_id: ids.statusAClosed, propagateToChildren: true },
      }),
    );
    expect(statusRes.status).toBe(403);
    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).status_id).toBe(ids.statusAOpen);
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).status_id).toBe(ids.statusBOpen);

    // 2) PUT /assignment -> 403, zero writes
    const assignRes = await controller.updateAssignment()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/assignment`, {
        method: 'PUT',
        key: keys.boardAUpdate,
        body: { assigned_to: ids.otherAgentId },
      }),
    );
    expect(assignRes.status).toBe(403);
    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).assigned_to).toBeNull();
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).assigned_to).toBeNull();

    // 3) PUT generic update (priority_id) -> 403, zero writes
    const updateRes = await controller.update()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}`, {
        method: 'PUT',
        key: keys.boardAUpdate,
        body: { priority_id: ids.priorityHigh },
      }),
    );
    expect(updateRes.status).toBe(403);
    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).priority_id).toBe(ids.priorityNormal);
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).priority_id).toBe(ids.priorityNormal);
    expect(publishedEvents).toHaveLength(0);

    // 4) All children on Board A -> succeeds!
    const masterAllA = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA });
    const childAllA = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA, masterTicketId: masterAllA.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterAllA.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    const okRes = await controller.updateStatus()(
      makeReq(`/api/v1/tickets/${masterAllA.ticket_id}/status`, {
        method: 'PUT',
        key: keys.boardAUpdate,
        body: { status_id: ids.statusAClosed, propagateToChildren: true },
      }),
    );
    expect(okRes.status).toBe(200);
    expect((await db('tickets').where({ tenant, ticket_id: childAllA.ticket_id }).first()).is_closed).toBe(true);

    // 5) Direct TicketService.update caller (without options.authorizeBundleChildren) still enforces
    //    default REST propagation authorization from context and writes nothing when a child is out of scope.
    const service = new TicketService();
    await expect(
      service.update(
        masterA.ticket_id,
        { status_id: ids.statusAClosed, propagateToChildren: true },
        {
          tenant,
          userId: ids.adminUserId,
          user: ref.usersById.get(ids.adminUserId),
          apiKeyId: ids.boardAUpdateKeyId,
        } as any,
      ),
    ).rejects.toThrow('Shared bundle workflow edits require authority for every child ticket');
    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).status_id).toBe(ids.statusAOpen);
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).status_id).toBe(ids.statusBOpen);

    // 6) 409 confirmation error (propagateToChildren omitted) omits hidden already-closed children from
    //    unaffectedChildren and applies read field-redaction projection to affectedChildren.
    const confirmMaster = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA, title: 'Confirm Master A' });
    const openChildA = await insertTicket({
      clientId: ids.clientA,
      boardId: ids.boardA,
      masterTicketId: confirmMaster.ticket_id,
      title: 'Visible Open Child A',
    });
    const hiddenClosedChildB = await insertTicket({
      clientId: ids.clientB,
      boardId: ids.boardA,
      statusId: ids.statusAClosed,
      isClosed: true,
      masterTicketId: confirmMaster.ticket_id,
      title: 'Secret Client B Closed Child',
    });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: confirmMaster.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    const confirmRes = await controller.updateStatus()(
      makeReq(`/api/v1/tickets/${confirmMaster.ticket_id}/status`, {
        method: 'PUT',
        key: keys.clientAReadUpdate,
        body: { status_id: ids.statusAClosed },
      }),
    );
    expect(confirmRes.status).toBe(409);
    const confirmBody = await confirmRes.json();
    expect(confirmBody.error?.details?.affectedChildren).toEqual([
      expect.objectContaining({
        ticket_id: openChildA.ticket_id,
        ticket_number: openChildA.ticket_number,
        title: 'Visible Open Child A',
      }),
    ]);
    expect(confirmBody.error?.details?.unaffectedChildren).toEqual([]);
    expect(JSON.stringify(confirmBody)).not.toContain(hiddenClosedChildB.ticket_id);
    expect(JSON.stringify(confirmBody)).not.toContain(hiddenClosedChildB.ticket_number);
    expect(JSON.stringify(confirmBody)).not.toContain('Secret Client B Closed Child');
    // Master stayed open (nothing written)
    expect((await db('tickets').where({ tenant, ticket_id: confirmMaster.ticket_id }).first()).status_id).toBe(ids.statusAOpen);

    // Same 409 under a read-redacting API key (`tickets.title` redacted): omits hidden child AND strips `title` from affectedChildren!
    const redactedConfirmRes = await controller.updateStatus()(
      makeReq(`/api/v1/tickets/${confirmMaster.ticket_id}/status`, {
        method: 'PUT',
        key: keys.clientARedacting,
        body: { status_id: ids.statusAClosed },
      }),
    );
    expect(redactedConfirmRes.status).toBe(409);
    const redactedConfirmBody = await redactedConfirmRes.json();
    expect(redactedConfirmBody.error?.details?.affectedChildren).toHaveLength(1);
    expect(redactedConfirmBody.error?.details?.affectedChildren[0].ticket_id).toBe(openChildA.ticket_id);
    expect(redactedConfirmBody.error?.details?.affectedChildren[0]).not.toHaveProperty('title');
    expect(redactedConfirmBody.error?.details?.unaffectedChildren).toEqual([]);
    expect(JSON.stringify(redactedConfirmBody)).not.toContain(hiddenClosedChildB.ticket_id);
    expect(JSON.stringify(redactedConfirmBody)).not.toContain('Visible Open Child A');
  });

  it('T009: GET /tickets/{id}/bundle omits hidden master/siblings, conceals hidden seed, agrees between SQL and kernel fallback, redacts fields, and never selects hidden rows in SQL', async () => {
    const controller = new ApiTicketController();
    const service = new TicketService();

    // Bundle 1: hidden master B + readable child A + hidden child B
    const hiddenMasterB = await insertTicket({ clientId: ids.clientB, boardId: ids.boardA, title: 'Secret Master B' });
    const visibleChildA = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA, masterTicketId: hiddenMasterB.ticket_id, title: 'Visible Child A' });
    const hiddenSiblingB = await insertTicket({ clientId: ids.clientB, boardId: ids.boardA, masterTicketId: hiddenMasterB.ticket_id, title: 'Secret Sibling B' });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: hiddenMasterB.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: true,
    });

    // Bundle 2: readable master A whose ONLY child is hidden client B -> role must be 'standalone' and settings null!
    const masterAOnlyHidden = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA, title: 'Master A Only Hidden' });
    const hiddenOnlyChild = await insertTicket({ clientId: ids.clientB, boardId: ids.boardA, masterTicketId: masterAOnlyHidden.ticket_id, title: 'Hidden Only Child' });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterAOnlyHidden.ticket_id,
      mode: 'link_only',
      reopen_on_child_reply: false,
    });

    // 1) Hidden seed returns same 404 as missing ticket
    const missingSeedRes = await controller.getBundle()(
      makeReq(`/api/v1/tickets/${uuidv4()}/bundle`, { key: keys.clientAReadUpdate }),
    );
    const hiddenSeedRes = await controller.getBundle()(
      makeReq(`/api/v1/tickets/${hiddenMasterB.ticket_id}/bundle`, { key: keys.clientAReadUpdate }),
    );
    expect(missingSeedRes.status).toBe(404);
    expect(hiddenSeedRes.status).toBe(404);
    const missingBody = await missingSeedRes.json();
    const hiddenBody = await hiddenSeedRes.json();
    expect(hiddenBody.error?.message).toBe(missingBody.error?.message);

    // 2) Readable child A with hidden master B & hidden sibling B:
    // Spy on Knex query-response events to prove hidden IDs are NEVER selected/returned by SQL!
    const loadedTicketIds = new Set<string>();
    const onQueryResponse = (response: any) => {
      const rows = Array.isArray(response) ? response : response?.rows;
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r && typeof r.ticket_id === 'string') loadedTicketIds.add(r.ticket_id);
        }
      }
    };
    db.on('query-response', onQueryResponse);
    let sqlBundleRes: Response;
    try {
      sqlBundleRes = await controller.getBundle()(
        makeReq(`/api/v1/tickets/${visibleChildA.ticket_id}/bundle`, { key: keys.clientAReadUpdate }),
      );
    } finally {
      db.off('query-response', onQueryResponse);
    }

    expect(sqlBundleRes.status).toBe(200);
    const sqlPayload = (await sqlBundleRes.json()).data;
    expect(sqlPayload).toEqual({
      role: 'child',
      master_ticket_id: null,
      master: null,
      children: [
        expect.objectContaining({
          ticket_id: visibleChildA.ticket_id,
          ticket_number: visibleChildA.ticket_number,
          client_id: ids.clientA,
        }),
      ],
      settings: null,
    });
    expect(JSON.stringify(sqlPayload)).not.toContain(hiddenMasterB.ticket_id);
    expect(JSON.stringify(sqlPayload)).not.toContain(hiddenSiblingB.ticket_id);
    // Crucial: hidden members were NEVER even selected from Postgres on the SQL-narrowed path!
    expect(loadedTicketIds.has(hiddenMasterB.ticket_id)).toBe(false);
    expect(loadedTicketIds.has(hiddenSiblingB.ticket_id)).toBe(false);

    // 3) Agreement assertion: SQL-narrowed path vs explicit kernel-fallback path (`applyAuthorization: null`)
    const restrictedServiceCtx = {
      tenant,
      userId: ids.adminUserId,
      user: ref.usersById.get(ids.adminUserId),
      apiKeyId: ids.clientAReadUpdateKeyId,
    } as any;
    const sqlDirect = await service.getBundle(restrictedServiceCtx, visibleChildA.ticket_id);
    const kernelDirect = await service.getBundle(restrictedServiceCtx, visibleChildA.ticket_id, {
      applyAuthorization: null,
    });
    expect(kernelDirect).toEqual(sqlDirect);

    // 4) Master A whose only child is hidden -> role='standalone', children=[], settings=null (SQL == kernel)
    const masterOnlyHiddenSql = await service.getBundle(restrictedServiceCtx, masterAOnlyHidden.ticket_id);
    const masterOnlyHiddenKernel = await service.getBundle(restrictedServiceCtx, masterAOnlyHidden.ticket_id, {
      applyAuthorization: null,
    });
    expect(masterOnlyHiddenSql).toMatchObject({
      role: 'standalone',
      master_ticket_id: masterAOnlyHidden.ticket_id,
      children: [],
      settings: null,
    });
    expect(JSON.stringify(masterOnlyHiddenSql)).not.toContain(hiddenOnlyChild.ticket_id);
    expect(masterOnlyHiddenKernel).toEqual(masterOnlyHiddenSql);

    // 5) Policy with field redactions takes kernel path and returns redacted members (title omitted)
    const redactedRes = await controller.getBundle()(
      makeReq(`/api/v1/tickets/${visibleChildA.ticket_id}/bundle`, { key: keys.clientARedacting }),
    );
    expect(redactedRes.status).toBe(200);
    const redactedPayload = (await redactedRes.json()).data;
    expect(redactedPayload.master).toBeNull();
    expect(redactedPayload.master_ticket_id).toBeNull();
    expect(redactedPayload.children).toHaveLength(1);
    expect(redactedPayload.children[0].ticket_id).toBe(visibleChildA.ticket_id);
    expect(redactedPayload.children[0]).not.toHaveProperty('title');
  });

  it('T010: all six REST bundle mutation handlers enforce update authz and removeBundleChild binds to path master ID', async () => {
    const controller = new ApiTicketController();

    const masterA = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA });
    const childA1 = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA });
    const childA2 = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA });
    const hiddenB = await insertTicket({ clientId: ids.clientB, boardId: ids.boardA });

    // 1) POST /bundle with hidden child -> 404, zero writes
    const bundleDenied = await controller.bundleTickets()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle`, {
        method: 'POST',
        key: keys.clientAReadUpdate,
        body: { child_ticket_ids: [childA1.ticket_id, hiddenB.ticket_id], mode: 'sync_updates' },
      }),
    );
    expect(bundleDenied.status).toBe(404);
    expect((await db('tickets').where({ tenant, ticket_id: childA1.ticket_id }).first()).master_ticket_id).toBeNull();

    // Authorized create succeeds
    const bundleOk = await controller.bundleTickets()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle`, {
        method: 'POST',
        key: keys.clientAReadUpdate,
        body: { child_ticket_ids: [childA1.ticket_id], mode: 'sync_updates' },
      }),
    );
    expect(bundleOk.status).toBe(201);

    // 2) POST /bundle/children with hidden child -> 404, zero writes
    const addDenied = await controller.addBundleChildren()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle/children`, {
        method: 'POST',
        key: keys.clientAReadUpdate,
        body: { child_ticket_ids: [childA2.ticket_id, hiddenB.ticket_id] },
      }),
    );
    expect(addDenied.status).toBe(404);
    expect((await db('tickets').where({ tenant, ticket_id: childA2.ticket_id }).first()).master_ticket_id).toBeNull();

    // Admin attaches hiddenB to masterA so masterA is now a mixed-scope bundle
    const adminAdd = await controller.addBundleChildren()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle/children`, {
        method: 'POST',
        key: keys.unrestricted,
        body: { child_ticket_ids: [hiddenB.ticket_id] },
      }),
    );
    expect(adminAdd.status).toBe(200);

    // 3) POST /bundle/promote denied because hiddenB is an existing child -> 404, nothing changed
    const promoteDenied = await controller.promoteBundleMaster()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle/promote`, {
        method: 'POST',
        key: keys.clientAReadUpdate,
        body: { new_master_ticket_id: childA1.ticket_id },
      }),
    );
    expect(promoteDenied.status).toBe(404);
    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).master_ticket_id).toBeNull();

    // 4) PUT /bundle/settings denied because hiddenB is an existing child -> 404, settings unchanged
    const settingsDenied = await controller.updateBundleSettings()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle/settings`, {
        method: 'PUT',
        key: keys.clientAReadUpdate,
        body: { mode: 'link_only' },
      }),
    );
    expect(settingsDenied.status).toBe(404);
    expect((await db('ticket_bundle_settings').where({ tenant, master_ticket_id: masterA.ticket_id }).first()).mode).toBe('sync_updates');

    // 5) DELETE /bundle (unbundle) denied because hiddenB is an existing child -> 404, nothing detached
    const unbundleDenied = await controller.unbundleMaster()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle`, {
        method: 'DELETE',
        key: keys.clientAReadUpdate,
      }),
    );
    expect(unbundleDenied.status).toBe(404);
    expect((await db('tickets').where({ tenant, ticket_id: childA1.ticket_id }).first()).master_ticket_id).toBe(masterA.ticket_id);

    // 6) DELETE /bundle/children/{childId}:
    // (a) removing hidden child denied -> 404
    const removeHiddenDenied = await controller.removeBundleChild()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle/children/${hiddenB.ticket_id}`, {
        method: 'DELETE',
        key: keys.clientAReadUpdate,
      }),
    );
    expect(removeHiddenDenied.status).toBe(404);
    expect((await db('tickets').where({ tenant, ticket_id: hiddenB.ticket_id }).first()).master_ticket_id).toBe(masterA.ticket_id);

    // (b) F017: mismatched path master ID rejected with 404 even for unrestricted caller!
    const otherMaster = await insertTicket({ clientId: ids.clientA, boardId: ids.boardA });
    const wrongMasterRemove = await controller.removeBundleChild()(
      makeReq(`/api/v1/tickets/${otherMaster.ticket_id}/bundle/children/${childA1.ticket_id}`, {
        method: 'DELETE',
        key: keys.unrestricted,
      }),
    );
    expect(wrongMasterRemove.status).toBe(404);
    expect((await db('tickets').where({ tenant, ticket_id: childA1.ticket_id }).first()).master_ticket_id).toBe(masterA.ticket_id);

    // (c) correct path master ID removes childA1 cleanly
    const removeOk = await controller.removeBundleChild()(
      makeReq(`/api/v1/tickets/${masterA.ticket_id}/bundle/children/${childA1.ticket_id}`, {
        method: 'DELETE',
        key: keys.clientAReadUpdate,
      }),
    );
    expect(removeOk.status).toBe(200);
    expect((await db('tickets').where({ tenant, ticket_id: childA1.ticket_id }).first()).master_ticket_id).toBeNull();
  });

  it('T011: POST create-from-asset requires asset:read RBAC and record-level asset read (same 404 for missing and unreadable); authorized caller creates ticket + association', async () => {
    const controller = new ApiTicketController();
    const baseBody = {
      title: `From Asset ${mark}`,
      description: 'Asset issue',
      priority_id: ids.priorityNormal,
      status_id: ids.statusAOpen,
      board_id: ids.boardA,
      client_id: ids.clientA,
    };

    const countBefore = Number((await db('tickets').where({ tenant }).count('* as c'))[0].c);

    // 1) Missing asset:read RBAC -> 403, zero rows created
    ref.deniedPermissions.add('asset:read');
    const noRbacRes = await controller.createFromAsset()(
      makeReq('/api/v1/tickets/from-asset', {
        method: 'POST',
        key: keys.unrestricted,
        body: { ...baseBody, asset_id: ids.assetA },
      }),
    );
    expect(noRbacRes.status).toBe(403);
    ref.deniedPermissions.clear();

    // 2) Record-level asset read denied (assetB under assetClientA key) -> identical 404 to nonexistent asset ID
    const missingRes = await controller.createFromAsset()(
      makeReq('/api/v1/tickets/from-asset', {
        method: 'POST',
        key: keys.assetClientA,
        body: { ...baseBody, asset_id: uuidv4() },
      }),
    );
    const deniedAssetRes = await controller.createFromAsset()(
      makeReq('/api/v1/tickets/from-asset', {
        method: 'POST',
        key: keys.assetClientA,
        body: { ...baseBody, asset_id: ids.assetB },
      }),
    );
    expect(missingRes.status).toBe(404);
    expect(deniedAssetRes.status).toBe(404);
    expect((await deniedAssetRes.json()).error?.message).toBe((await missingRes.json()).error?.message);

    // Still zero new tickets and zero associations
    expect(Number((await db('tickets').where({ tenant }).count('* as c'))[0].c)).toBe(countBefore);
    expect(Number((await db('asset_associations').where({ tenant, asset_id: ids.assetB }).count('* as c'))[0].c)).toBe(0);

    // 3) Authorized caller on assetA succeeds and creates ticket + asset_associations row
    const okRes = await controller.createFromAsset()(
      makeReq('/api/v1/tickets/from-asset', {
        method: 'POST',
        key: keys.assetClientA,
        body: { ...baseBody, asset_id: ids.assetA },
      }),
    );
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()).data;
    expect(created.client_id).toBe(ids.clientA);
    const assoc = await db('asset_associations')
      .where({ tenant, asset_id: ids.assetA, entity_id: created.ticket_id, entity_type: 'ticket' })
      .first();
    expect(assoc).toBeDefined();
  });

  it('T014: create-from-asset ignores conflicting caller-supplied client_id, billing_profile_id, and contact_name_id, deriving them from the authorized asset', async () => {
    const controller = new ApiTicketController();
    const res = await controller.createFromAsset()(
      makeReq('/api/v1/tickets/from-asset', {
        method: 'POST',
        key: keys.assetClientA,
        body: {
          title: `Conflicting IDs ${mark}`,
          description: 'Attempt to spoof client B onto asset A',
          priority_id: ids.priorityNormal,
          status_id: ids.statusAOpen,
          board_id: ids.boardA,
          asset_id: ids.assetA,
          // Deliberately conflicting Client B identifiers!
          client_id: ids.clientB,
          billing_profile_id: ids.profileB,
          contact_name_id: ids.contactB,
        },
      }),
    );
    expect(res.status).toBe(201);
    const created = (await res.json()).data;
    const stored = await db('tickets').where({ tenant, ticket_id: created.ticket_id }).first();
    expect(stored.client_id).toBe(ids.clientA);
    expect(stored.client_id).not.toBe(ids.clientB);
    expect(stored.billing_profile_id).toBe(ids.profileA);
    expect(stored.billing_profile_id).not.toBe(ids.profileB);
    expect(stored.contact_name_id).toBe(ids.contactA);
    expect(stored.contact_name_id).not.toBe(ids.contactB);
  });

  it('T015: create-from-asset rolls back ticket creation and publishes nothing when asset_associations insert fails', async () => {
    const service = new TicketService();
    const uniqueTitle = `Atomic Rollback ${uuidv4()}`;

    // Force an error on asset_associations insert for this specific asset using a temporary trigger
    const fnName = `fail_assoc_${mark.replace(/[^a-z0-9]/gi, '_')}`;
    const trigName = `trg_${fnName}`;
    await db.raw(`
      CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$
      BEGIN
        IF NEW.asset_id = '${ids.assetA}' AND NEW.entity_type = 'ticket' THEN
          RAISE EXCEPTION 'forced asset_associations failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.raw(`
      CREATE TRIGGER ${trigName}
      BEFORE INSERT ON asset_associations
      FOR EACH ROW EXECUTE FUNCTION ${fnName}();
    `);

    try {
      await expect(
        service.createFromAsset(
          {
            title: uniqueTitle,
            description: 'Must roll back atomically',
            priority_id: ids.priorityNormal,
            status_id: ids.statusAOpen,
            board_id: ids.boardA,
            asset_id: ids.assetA,
            client_id: ids.clientA,
          } as any,
          {
            tenant,
            userId: ids.adminUserId,
            user: ref.usersById.get(ids.adminUserId),
            apiKeyId: ids.assetClientAKeyId,
          } as any,
        ),
      ).rejects.toThrow('forced asset_associations failure');

      // Zero ticket rows persisted and zero TICKET_CREATED events published!
      const leakedTicket = await db('tickets').where({ tenant, title: uniqueTitle }).first();
      expect(leakedTicket).toBeUndefined();
      expect(publishedEvents).toHaveLength(0);
    } finally {
      await db.raw(`DROP TRIGGER IF EXISTS ${trigName} ON asset_associations;`);
      await db.raw(`DROP FUNCTION IF EXISTS ${fnName}();`);
    }
  });
});
