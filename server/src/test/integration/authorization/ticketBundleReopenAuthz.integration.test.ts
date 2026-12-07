/**
 * DB-backed integration tests for derived bundle master reopen on child reply
 * (F003 / T005) under the strict shared policy (PRD OQ1: ticket:update on the
 * master for every non-system principal, no client-principal carve-out).
 *
 * Covers:
 * (a) Client-portal reply on a child whose master belongs to another client never reopens the master.
 * (b) Client-portal reply where the master is readable under portal visibility but the contact lacks
 *     ticket:update on the master does NOT reopen it.
 * (c) MSP (commentActions + optimizedTicketActions) and REST (TicketService.addComment) actors with
 *     ticket:update on the master reopen it; restricted actors (read-only or hidden) do NOT.
 * (d) In every denied case the reply/comment still saves with no error and master status/history stay unchanged.
 * (e) System actor path still reopens when reopen_on_child_reply is enabled.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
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
  user: null as any,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));

vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => {
    if (user?.__denyTicketUpdate === true && resource === 'ticket' && action === 'update') {
      return false;
    }
    return true;
  }),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (user: any, resource: string, action: string) => {
    if (user?.__denyTicketUpdate === true && resource === 'ticket' && action === 'update') {
      return false;
    }
    return true;
  }),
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

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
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

vi.mock('@alga-psa/tickets/lib/liveUpdates', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishTicketUpdate: vi.fn(),
}));

import { withTransaction } from '@alga-psa/db';
import { addClientTicketComment } from '../../../../../packages/client-portal/src/actions/client-portal-actions/client-tickets';
import { createComment } from '../../../../../packages/tickets/src/actions/comment-actions/commentActions';
import { addTicketCommentInTransaction } from '../../../../../packages/tickets/src/actions/optimizedTicketActions';
import { maybeReopenBundleMasterFromChildReply } from '../../../../../packages/tickets/src/actions/ticketBundleUtils';
import { TicketService } from '../../../lib/api/services/TicketService';

const blockNote = (text: string) =>
  JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

describe('T005 (F003): derived bundle master reopen strict shared policy', () => {
  let db: Knex;
  let tenant: string;
  let previousKernel: unknown;
  const mark = uuidv4().slice(0, 8);

  const ids = {
    clientA: uuidv4(),
    clientB: uuidv4(),
    board: uuidv4(),
    statusOpen: uuidv4(),
    statusClosed: uuidv4(),
    priority: uuidv4(),
    contactA: uuidv4(),
    adminUserId: '',
    restrictedMspUserId: '',
    readOnlyMasterMspUserId: '',
    clientUserId: '',
    restrictedClientUserId: '',
    restRestrictedKeyId: uuidv4(),
    restAllowedKeyId: uuidv4(),
  };

  let seq = 1;
  async function seedClosedMasterAndChild(opts: {
    masterClientId: string;
    childClientId: string;
    masterContactId?: string | null;
    childContactId?: string | null;
    masterEnteredBy?: string;
    childEnteredBy?: string;
  }) {
    const masterId = uuidv4();
    const childId = uuidv4();
    const now = new Date().toISOString();
    await db('tickets').insert([
      {
        tenant,
        ticket_id: masterId,
        ticket_number: `REOP-${mark}-M${seq}`,
        title: `Closed Master ${seq}`,
        client_id: opts.masterClientId,
        board_id: ids.board,
        status_id: ids.statusClosed,
        priority_id: ids.priority,
        is_closed: true,
        closed_at: now,
        contact_name_id: opts.masterContactId ?? null,
        entered_by: opts.masterEnteredBy ?? ids.adminUserId,
        entered_at: now,
      },
      {
        tenant,
        ticket_id: childId,
        ticket_number: `REOP-${mark}-C${seq}`,
        title: `Open Child ${seq}`,
        client_id: opts.childClientId,
        board_id: ids.board,
        status_id: ids.statusOpen,
        priority_id: ids.priority,
        is_closed: false,
        master_ticket_id: masterId,
        contact_name_id: opts.childContactId ?? null,
        entered_by: opts.childEnteredBy ?? ids.adminUserId,
        entered_at: now,
      },
    ]);
    seq += 1;
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterId,
      mode: 'sync_updates',
      reopen_on_child_reply: true,
    });
    return { masterId, childId };
  }

  async function assignRule(opts: {
    targetType: 'user' | 'api_key';
    targetId: string;
    rules: Array<{ action: 'read' | 'update'; templateKey: string; config: Record<string, unknown> }>;
  }) {
    const created = await createAuthorizationBundle(db, {
      tenant,
      name: `ReopenRule-${uuidv4().slice(0, 8)}`,
      actorUserId: ids.adminUserId,
    });
    for (const rule of opts.rules) {
      await upsertBundleRule(db, {
        tenant,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        resourceType: 'ticket',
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
      targetType: opts.targetType,
      targetId: opts.targetId,
      actorUserId: ids.adminUserId,
    });
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
    ref.knex = db;
    tenant = await createTenant(db, `Bundle Reopen ${mark}`);
    ref.tenant = tenant;

    previousKernel = (globalThis as any).__algaAuthorizationKernelSingleton;
    const { createEnterpriseAuthorizationKernel } = await import('../../../../../ee/server/src/lib/authorization/kernel');
    (globalThis as any).__algaAuthorizationKernelSingleton = await createEnterpriseAuthorizationKernel();

    ids.adminUserId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Admin', last_name: 'MSP' });
    const roleId = uuidv4();
    await db('roles').insert({ tenant, role_id: roleId, role_name: `reopen-bundle-${mark}`, msp: true, client: false });
    for (const action of ['read', 'create', 'update']) {
      let perm = await db('permissions').where({ tenant, resource: 'ticket', action }).first('permission_id');
      if (!perm) {
        const permissionId = uuidv4();
        await db('permissions').insert({ tenant, permission_id: permissionId, resource: 'ticket', action, msp: true, client: false });
        perm = { permission_id: permissionId };
      }
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: perm.permission_id });
    }
    await db('user_roles').insert({ tenant, user_id: ids.adminUserId, role_id: roleId });
    ids.restrictedMspUserId = await createUser(db, tenant, { user_type: 'internal', first_name: 'ClientA', last_name: 'MSP' });
    ids.readOnlyMasterMspUserId = await createUser(db, tenant, { user_type: 'internal', first_name: 'ReadOnlyMaster', last_name: 'MSP' });

    await db('clients').insert([
      { tenant, client_id: ids.clientA, client_name: `Client A ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: ids.clientB, client_name: `Client B ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
    ]);
    await db('contacts').insert({
      tenant,
      contact_name_id: ids.contactA,
      client_id: ids.clientA,
      full_name: 'Alice Contact',
      email: `alice-${mark}@clienta.test`,
      is_client_admin: true,
    });
    ids.clientUserId = await createUser(db, tenant, {
      user_type: 'client',
      first_name: 'Alice',
      last_name: 'Portal',
      contact_id: ids.contactA,
    });
    ids.restrictedClientUserId = await createUser(db, tenant, {
      user_type: 'client',
      first_name: 'Alice',
      last_name: 'NoMasterUpdate',
      contact_id: ids.contactA,
    });

    await db('boards').insert({
      tenant,
      board_id: ids.board,
      board_name: 'Portal Board',
      is_default: true,
      is_inactive: false,
      client_portal_visible: true,
    });
    await db('priorities').insert({
      tenant,
      priority_id: ids.priority,
      priority_name: 'Normal',
      item_type: 'ticket',
      color: '#3B82F6',
      order_number: 1,
      created_by: ids.adminUserId,
    });
    await db('statuses').insert([
      { tenant, status_id: ids.statusOpen, board_id: ids.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 1, created_by: ids.adminUserId },
      { tenant, status_id: ids.statusClosed, board_id: ids.board, name: 'Closed', status_type: 'ticket', is_closed: true, is_default: false, order_number: 2, created_by: ids.adminUserId },
    ]);

    // MSP user restricted to Client A only
    await assignRule({
      targetType: 'user',
      targetId: ids.restrictedMspUserId,
      rules: [
        { action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] } },
        { action: 'update', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] } },
      ],
    });

    // MSP user who can READ both Client A and Client B, but can UPDATE only Client A (read-only on Client B master)
    await assignRule({
      targetType: 'user',
      targetId: ids.readOnlyMasterMspUserId,
      rules: [
        { action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA, ids.clientB] } },
        { action: 'update', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] } },
      ],
    });

    // Client user who can read Client A master under portal visibility, but whose ticket:update is restricted to `own`
    // (so they can reply on their own child ticket, but lack ticket:update on an MSP-entered master!)
    await assignRule({
      targetType: 'user',
      targetId: ids.restrictedClientUserId,
      rules: [
        { action: 'update', templateKey: 'own', config: {} },
      ],
    });

    // API key restricted to Client A for ticket:update (cannot update Client B master)
    await db('api_keys').insert([
      {
        tenant,
        api_key_id: ids.restRestrictedKeyId,
        api_key: `alga_rr_${ids.restRestrictedKeyId}`,
        user_id: ids.adminUserId,
        description: `Restricted Reopen Key ${mark}`,
        active: true,
      },
      {
        tenant,
        api_key_id: ids.restAllowedKeyId,
        api_key: `alga_ra_${ids.restAllowedKeyId}`,
        user_id: ids.adminUserId,
        description: `Allowed Reopen Key ${mark}`,
        active: true,
      },
    ]);
    await assignRule({
      targetType: 'api_key',
      targetId: ids.restRestrictedKeyId,
      rules: [
        { action: 'update', templateKey: 'selected_clients', config: { selectedClientIds: [ids.clientA] } },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    (globalThis as any).__algaAuthorizationKernelSingleton = previousKernel;
    await db?.destroy().catch(() => undefined);
  });

  it('(a) client-portal reply on a child whose master belongs to another client saves reply without reopening master', async () => {
    const { masterId, childId } = await seedClosedMasterAndChild({
      masterClientId: ids.clientB,
      childClientId: ids.clientA,
      childContactId: ids.contactA,
      childEnteredBy: ids.clientUserId,
    });

    ref.user = {
      user_id: ids.clientUserId,
      user_type: 'client',
      contact_id: ids.contactA,
      email: `alice-${mark}@clienta.test`,
      tenant,
      roles: [],
    };

    const result = await addClientTicketComment(childId, blockNote('Client A reply on cross-client bundle'));
    expect(result).toBe(true);

    // Reply saved; cross-client master stays closed with zero reopen activity
    expect(Number((await db('comments').where({ tenant, ticket_id: childId }).count('* as c'))[0].c)).toBe(1);
    const masterRow = await db('tickets').where({ tenant, ticket_id: masterId }).first();
    expect(masterRow.status_id).toBe(ids.statusClosed);
    expect(masterRow.is_closed).toBe(true);
    expect(Number((await db('ticket_audit_logs').where({ tenant, ticket_id: masterId }).count('* as c'))[0].c)).toBe(0);
  });

  it('(b) client-portal reply where master is readable under portal visibility but contact lacks ticket:update does NOT reopen master', async () => {
    // Master is Client A (visible to contactA under portal visibility), entered by MSP admin (not owned by client user).
    // Child is owned by restrictedClientUserId (whose ticket:update is narrowed to `own`).
    const { masterId, childId } = await seedClosedMasterAndChild({
      masterClientId: ids.clientA,
      childClientId: ids.clientA,
      masterContactId: ids.contactA,
      childContactId: ids.contactA,
      masterEnteredBy: ids.adminUserId,
      childEnteredBy: ids.restrictedClientUserId,
    });

    ref.user = {
      user_id: ids.restrictedClientUserId,
      user_type: 'client',
      contact_id: ids.contactA,
      email: `alice-${mark}@clienta.test`,
      tenant,
      roles: [],
    };

    const result = await addClientTicketComment(childId, blockNote('Portal reply without master update authority'));
    expect(result).toBe(true);

    // Reply saved; master stays closed and history unchanged!
    expect(Number((await db('comments').where({ tenant, ticket_id: childId }).count('* as c'))[0].c)).toBe(1);
    const masterRow = await db('tickets').where({ tenant, ticket_id: masterId }).first();
    expect(masterRow.status_id).toBe(ids.statusClosed);
    expect(masterRow.is_closed).toBe(true);
    expect(Number((await db('ticket_audit_logs').where({ tenant, ticket_id: masterId }).count('* as c'))[0].c)).toBe(0);
  });

  it('(c) & (d) MSP (commentActions + optimizedTicketActions) and REST reopen master only when actor holds ticket:update on master; denied reopen never fails reply', async () => {
    // 1) commentActions.createComment — restricted MSP (hidden master) & read-only master MSP do NOT reopen; admin DOES reopen
    const c1 = await seedClosedMasterAndChild({ masterClientId: ids.clientB, childClientId: ids.clientA });
    ref.user = { user_id: ids.restrictedMspUserId, user_type: 'internal', tenant, roles: [] };
    const res1 = await createComment({
      ticket_id: c1.childId,
      note: blockNote('Hidden master MSP comment'),
      is_internal: false,
      is_resolution: false,
      user_id: ids.restrictedMspUserId,
    } as any);
    expect(typeof res1, `createComment returned: ${JSON.stringify(res1)}`).toBe('string');
    expect((await db('tickets').where({ tenant, ticket_id: c1.masterId }).first()).is_closed).toBe(true);
    expect(Number((await db('comments').where({ tenant, ticket_id: c1.childId }).count('* as c'))[0].c)).toBe(1);

    ref.user = { user_id: ids.readOnlyMasterMspUserId, user_type: 'internal', tenant, roles: [] };
    const res2 = await createComment({
      ticket_id: c1.childId,
      note: blockNote('Read-only master MSP comment'),
      is_internal: false,
      is_resolution: false,
      user_id: ids.readOnlyMasterMspUserId,
    } as any);
    expect(typeof res2, `createComment returned: ${JSON.stringify(res2)}`).toBe('string');
    expect((await db('tickets').where({ tenant, ticket_id: c1.masterId }).first()).is_closed).toBe(true);
    expect(Number((await db('comments').where({ tenant, ticket_id: c1.childId }).count('* as c'))[0].c)).toBe(2);

    // 2) optimizedTicketActions.addTicketCommentInTransaction — restricted does NOT reopen; admin DOES reopen
    const restrictedUserObj = { user_id: ids.restrictedMspUserId, user_type: 'internal', first_name: 'ClientA', last_name: 'MSP', tenant, roles: [] } as any;
    await withTransaction(db, (trx) =>
      addTicketCommentInTransaction(trx, restrictedUserObj, tenant, {
        ticketId: c1.childId,
        content: blockNote('Optimized restricted reply'),
        isInternal: false,
        isResolution: false,
      }),
    );
    expect((await db('tickets').where({ tenant, ticket_id: c1.masterId }).first()).is_closed).toBe(true);

    const adminUserObj = { user_id: ids.adminUserId, user_type: 'internal', first_name: 'Admin', last_name: 'MSP', tenant, roles: [] } as any;
    await withTransaction(db, (trx) =>
      addTicketCommentInTransaction(trx, adminUserObj, tenant, {
        ticketId: c1.childId,
        content: blockNote('Optimized admin reply'),
        isInternal: false,
        isResolution: false,
      }),
    );
    expect((await db('tickets').where({ tenant, ticket_id: c1.masterId }).first()).is_closed).toBe(false);
    expect((await db('tickets').where({ tenant, ticket_id: c1.masterId }).first()).status_id).toBe(ids.statusOpen);

    // 3) REST TicketService.addComment — restricted API key does NOT reopen; unrestricted API key DOES reopen
    const c2 = await seedClosedMasterAndChild({ masterClientId: ids.clientB, childClientId: ids.clientA });
    const service = new TicketService();
    await service.addComment(
      c2.childId,
      { comment_text: 'REST restricted key reply', is_internal: false } as any,
      { tenant, userId: ids.adminUserId, user: adminUserObj, apiKeyId: ids.restRestrictedKeyId } as any,
    );
    expect(Number((await db('comments').where({ tenant, ticket_id: c2.childId }).count('* as c'))[0].c)).toBe(1);
    expect((await db('tickets').where({ tenant, ticket_id: c2.masterId }).first()).is_closed).toBe(true);

    await service.addComment(
      c2.childId,
      { comment_text: 'REST allowed key reply', is_internal: false } as any,
      { tenant, userId: ids.adminUserId, user: adminUserObj, apiKeyId: ids.restAllowedKeyId } as any,
    );
    expect((await db('tickets').where({ tenant, ticket_id: c2.masterId }).first()).is_closed).toBe(false);
    expect((await db('tickets').where({ tenant, ticket_id: c2.masterId }).first()).status_id).toBe(ids.statusOpen);
  });

  it('(e) explicit system actor path still reopens closed master when reopen_on_child_reply is enabled', async () => {
    const { masterId, childId } = await seedClosedMasterAndChild({
      masterClientId: ids.clientB,
      childClientId: ids.clientA,
    });

    const res = await withTransaction(db, (trx) =>
      maybeReopenBundleMasterFromChildReply(trx, tenant, childId, { kind: 'system', userId: null }),
    );
    expect(res).toEqual({ reopened: true, masterTicketId: masterId });
    const masterRow = await db('tickets').where({ tenant, ticket_id: masterId }).first();
    expect(masterRow.is_closed).toBe(false);
    expect(masterRow.status_id).toBe(ids.statusOpen);
  });
});
