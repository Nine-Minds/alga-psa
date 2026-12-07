/**
 * DB-backed integration tests for MSP ticket bundle server actions, propagation,
 * read/preview concealment, wildcard-safe lookup/search, client-principal gating,
 * and sync-mode public comment mirroring (T001, T002, T003, T006, T007, T008, T013).
 *
 * Uses real Postgres, real authorization kernel, and real bundle narrowing rules.
 * Only session (withAuth), coarse RBAC (hasPermission), and non-DB side effects
 * (live updates, workflow event bus, next/cache) are stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

const publishedWorkflowEvents = vi.hoisted(() => [] as any[]);
const publishedLiveUpdates = vi.hoisted(() => [] as any[]);

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth/actions', () => ({
  getTicketAttributes: vi.fn(async () => ({})),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => { publishedWorkflowEvents.push(event); }),
  publishWorkflowEvent: vi.fn(async (event: any) => { publishedWorkflowEvents.push(event); }),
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
  publishTicketUpdate: vi.fn((payload: any) => { publishedLiveUpdates.push(payload); }),
}));

import { withTransaction } from '@alga-psa/db';
import {
  addChildrenToBundleAction,
  bundleTicketsAction,
  findTicketByNumberAction,
  getBundleMasterClosedContextAction,
  getBundleMasterStatusAction,
  previewBulkBundleStatusPropagationAction,
  previewBundleStatusPropagationAction,
  promoteBundleMasterAction,
  removeChildFromBundleAction,
  searchEligibleChildTicketsAction,
  unbundleMasterTicketAction,
  updateBundleSettingsAction,
} from '../../../../../packages/tickets/src/actions/ticketBundleActions';
import {
  addTicketCommentInTransaction,
  updateTicketInTransaction,
} from '../../../../../packages/tickets/src/actions/optimizedTicketActions';
import { AUTO_CLOSE_TICKET_AUTHORIZATION } from '../../../../../packages/tickets/src/lib/ticketUpdateAuthorization';

describe('MSP ticket bundle actions & propagation record-level authorization (T001-T003, T006-T008, T013)', () => {
  let db: Knex;
  let tenant: string;
  const mark = uuidv4().slice(0, 8);

  const ids = {
    clientA: uuidv4(),
    clientB: uuidv4(),
    board: uuidv4(),
    statusOpen: uuidv4(),
    statusInProgress: uuidv4(),
    statusClosed: uuidv4(),
    priorityNormal: uuidv4(),
    priorityHigh: uuidv4(),
    adminUserId: '',
    restrictedUserId: '',
    redactingUserId: '',
    clientUserId: '',
    otherAgentId: '',
  };

  let ticketSeq = 1;
  async function createTicket(opts: {
    clientId: string;
    title?: string;
    ticketNumber?: string;
    statusId?: string;
    isClosed?: boolean;
    closedAt?: string | null;
    masterTicketId?: string | null;
    enteredAt?: string;
    assignedTo?: string | null;
    enteredBy?: string;
  }): Promise<{ ticket_id: string; ticket_number: string }> {
    const ticketId = uuidv4();
    const num = opts.ticketNumber ?? `TIC-${mark}-${String(ticketSeq++).padStart(4, '0')}`;
    const isClosed = opts.isClosed ?? opts.statusId === ids.statusClosed;
    await db('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: num,
      title: opts.title ?? `Ticket ${num}`,
      client_id: opts.clientId,
      board_id: ids.board,
      status_id: opts.statusId ?? ids.statusOpen,
      priority_id: ids.priorityNormal,
      is_closed: isClosed,
      closed_at: opts.closedAt ?? (isClosed ? new Date().toISOString() : null),
      master_ticket_id: opts.masterTicketId ?? null,
      assigned_to: opts.assignedTo ?? null,
      entered_by: opts.enteredBy ?? ids.adminUserId,
      entered_at: opts.enteredAt ?? new Date().toISOString(),
    });
    return { ticket_id: ticketId, ticket_number: num };
  }

  async function assignSelectedClientBundle(
    targetUserId: string,
    clientIds: string[],
    options: { actions?: Array<'read' | 'update'>; redactedFields?: string[] } = {},
  ) {
    const actions = options.actions ?? ['read', 'update'];
    const created = await createAuthorizationBundle(db, {
      tenant,
      name: `ClientScope-${uuidv4().slice(0, 8)}`,
      actorUserId: ids.adminUserId,
    });
    for (const action of actions) {
      await upsertBundleRule(db, {
        tenant,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        resourceType: 'ticket',
        action,
        templateKey: 'selected_clients',
        config: {
          selectedClientIds: clientIds,
          ...(action === 'read' && options.redactedFields?.length
            ? { redactedFields: options.redactedFields }
            : {}),
        },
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
      targetType: 'user',
      targetId: targetUserId,
      actorUserId: ids.adminUserId,
    });
  }

  const mspAdminUser = () => ({
    user_id: ids.adminUserId,
    user_type: 'internal',
    first_name: 'Admin',
    last_name: 'MSP',
    username: 'admin-msp',
    tenant,
    roles: [],
  });

  const restrictedUser = () => ({
    user_id: ids.restrictedUserId,
    user_type: 'internal',
    first_name: 'Scoped',
    last_name: 'Tech',
    username: 'scoped-tech',
    tenant,
    roles: [],
  });

  const redactingUser = () => ({
    user_id: ids.redactingUserId,
    user_type: 'internal',
    first_name: 'Redacted',
    last_name: 'Tech',
    username: 'redacted-tech',
    tenant,
    roles: [],
  });

  const clientPortalUser = () => ({
    user_id: ids.clientUserId,
    user_type: 'client',
    first_name: 'Portal',
    last_name: 'User',
    username: 'portal-user',
    tenant,
    roles: [],
  });

  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false });
    ref.knex = db;
    tenant = await createTenant(db, `Bundle Authz ${mark}`);
    ref.tenant = tenant;

    ids.adminUserId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Admin', last_name: 'MSP' });
    ids.restrictedUserId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Scoped', last_name: 'Tech' });
    ids.redactingUserId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Redacted', last_name: 'Tech' });
    ids.otherAgentId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Other', last_name: 'Agent' });
    ids.clientUserId = await createUser(db, tenant, { user_type: 'client', first_name: 'Portal', last_name: 'User' });

    await db('clients').insert([
      { tenant, client_id: ids.clientA, client_name: `Client A ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
      { tenant, client_id: ids.clientB, client_name: `Client B ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false },
    ]);
    await db('boards').insert({
      tenant,
      board_id: ids.board,
      board_name: 'Bundle Board',
      is_default: true,
      is_inactive: false,
    });
    await db('priorities').insert([
      { tenant, priority_id: ids.priorityNormal, priority_name: 'Normal', item_type: 'ticket', color: '#3B82F6', order_number: 1, created_by: ids.adminUserId },
      { tenant, priority_id: ids.priorityHigh, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 2, created_by: ids.adminUserId },
    ]);
    await db('statuses').insert([
      { tenant, status_id: ids.statusOpen, board_id: ids.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 1, created_by: ids.adminUserId },
      { tenant, status_id: ids.statusInProgress, board_id: ids.board, name: 'In Progress', status_type: 'ticket', is_closed: false, is_default: false, order_number: 2, created_by: ids.adminUserId },
      { tenant, status_id: ids.statusClosed, board_id: ids.board, name: 'Closed', status_type: 'ticket', is_closed: true, is_default: false, order_number: 3, created_by: ids.adminUserId },
    ]);

    // Restricted tech: only Client A tickets (read + update).
    await assignSelectedClientBundle(ids.restrictedUserId, [ids.clientA]);
    // Redacting tech: only Client A tickets + field redaction forcing kernel fallback.
    await assignSelectedClientBundle(ids.redactingUserId, [ids.clientA], {
      redactedFields: ['tickets.description'],
    });
  }, 120_000);

  beforeEach(() => {
    publishedWorkflowEvents.length = 0;
    publishedLiveUpdates.length = 0;
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('T001: bundleTicketsAction and addChildrenToBundleAction deny out-of-scope master/child atomically with zero oracle', async () => {
    const masterA = await createTicket({ clientId: ids.clientA });
    const childA = await createTicket({ clientId: ids.clientA });
    const childA2 = await createTicket({ clientId: ids.clientA });
    const hiddenMasterB = await createTicket({ clientId: ids.clientB });
    const hiddenChildB = await createTicket({ clientId: ids.clientB });
    const hiddenAlreadyBundled = await createTicket({ clientId: ids.clientB, masterTicketId: hiddenMasterB.ticket_id });

    ref.user = restrictedUser();

    // Missing child error baseline
    const missingChildErr = await bundleTicketsAction({
      masterTicketId: masterA.ticket_id,
      childTicketIds: [uuidv4()],
      mode: 'sync_updates',
    });
    expect(missingChildErr).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });

    // Out-of-scope master
    const deniedMaster = await bundleTicketsAction({
      masterTicketId: hiddenMasterB.ticket_id,
      childTicketIds: [childA.ticket_id],
      mode: 'sync_updates',
    });
    expect(deniedMaster).toEqual(missingChildErr);

    // Out-of-scope child (plain, already-bundled, AND hidden master-with-children) — all identical to nonexistent child!
    for (const badChildId of [hiddenChildB.ticket_id, hiddenAlreadyBundled.ticket_id, hiddenMasterB.ticket_id]) {
      const denied = await bundleTicketsAction({
        masterTicketId: masterA.ticket_id,
        childTicketIds: [childA.ticket_id, badChildId],
        mode: 'sync_updates',
      });
      expect(denied).toEqual(missingChildErr);
    }

    // Zero writes occurred
    const reloadedChildA = await db('tickets').where({ tenant, ticket_id: childA.ticket_id }).first();
    expect(reloadedChildA.master_ticket_id).toBeNull();
    const settingsRow = await db('ticket_bundle_settings').where({ tenant, master_ticket_id: masterA.ticket_id }).first();
    expect(settingsRow).toBeUndefined();
    const activityCount = Number((await db('ticket_audit_logs').where({ tenant, ticket_id: masterA.ticket_id }).count('* as c'))[0].c);
    expect(activityCount).toBe(0);

    // Fully in-scope attach succeeds
    const created = await bundleTicketsAction({
      masterTicketId: masterA.ticket_id,
      childTicketIds: [childA.ticket_id],
      mode: 'sync_updates',
    });
    expect(created).toMatchObject({ masterTicketId: masterA.ticket_id, childTicketIds: [childA.ticket_id] });

    // addChildrenToBundleAction with mixed in-scope + hidden child fails atomically with identical error
    const addDenied = await addChildrenToBundleAction({
      masterTicketId: masterA.ticket_id,
      childTicketIds: [childA2.ticket_id, hiddenAlreadyBundled.ticket_id],
    });
    expect(addDenied).toEqual(missingChildErr);
    expect((await db('tickets').where({ tenant, ticket_id: childA2.ticket_id }).first()).master_ticket_id).toBeNull();

    // Fully in-scope addChildren succeeds
    const added = await addChildrenToBundleAction({
      masterTicketId: masterA.ticket_id,
      childTicketIds: [childA2.ticket_id],
    });
    expect(added).toMatchObject({ masterTicketId: masterA.ticket_id, childTicketIds: [childA2.ticket_id] });
  });

  it('T002: promote, updateSettings (including closed-master apply_resolution), removeChild and unbundle deny atomically when any member is out of scope', async () => {
    // Mixed bundle created by admin: closed master A (link_only) + open child A + open child B (hidden from restricted tech)
    const masterA = await createTicket({ clientId: ids.clientA, statusId: ids.statusClosed, isClosed: true });
    const childA = await createTicket({ clientId: ids.clientA, masterTicketId: masterA.ticket_id });
    const childB = await createTicket({ clientId: ids.clientB, masterTicketId: masterA.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterA.ticket_id,
      mode: 'link_only',
      reopen_on_child_reply: false,
    });

    // Bundle where child A has hidden master B
    const masterB = await createTicket({ clientId: ids.clientB });
    const childAOfMasterB = await createTicket({ clientId: ids.clientA, masterTicketId: masterB.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterB.ticket_id,
      mode: 'link_only',
      reopen_on_child_reply: false,
    });

    ref.user = restrictedUser();

    // Promote denied because existing childB is out of update scope
    const promoteRes = await promoteBundleMasterAction({
      oldMasterTicketId: masterA.ticket_id,
      newMasterTicketId: childA.ticket_id,
    });
    expect(promoteRes).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });
    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).master_ticket_id).toBeNull();
    expect((await db('tickets').where({ tenant, ticket_id: childA.ticket_id }).first()).master_ticket_id).toBe(masterA.ticket_id);

    // updateBundleSettings (switch closed master to sync_updates + apply_resolution) denied because childB is out of scope
    const settingsRes = await updateBundleSettingsAction({
      masterTicketId: masterA.ticket_id,
      mode: 'sync_updates',
      onClosedMaster: 'apply_resolution',
    });
    expect(settingsRes).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });
    expect((await db('ticket_bundle_settings').where({ tenant, master_ticket_id: masterA.ticket_id }).first()).mode).toBe('link_only');
    expect((await db('tickets').where({ tenant, ticket_id: childA.ticket_id }).first()).is_closed).toBe(false);
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).is_closed).toBe(false);

    // removeChild denied when child is out of scope OR when child's master is out of scope
    const removeHiddenChild = await removeChildFromBundleAction({ childTicketId: childB.ticket_id });
    expect(removeHiddenChild).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).master_ticket_id).toBe(masterA.ticket_id);

    const removeChildOfHiddenMaster = await removeChildFromBundleAction({ childTicketId: childAOfMasterB.ticket_id });
    expect(removeChildOfHiddenMaster).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });
    expect((await db('tickets').where({ tenant, ticket_id: childAOfMasterB.ticket_id }).first()).master_ticket_id).toBe(masterB.ticket_id);

    // unbundle denied because childB is out of scope
    const unbundleRes = await unbundleMasterTicketAction({ masterTicketId: masterA.ticket_id });
    expect(unbundleRes).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });
    expect((await db('tickets').where({ tenant, ticket_id: childA.ticket_id }).first()).master_ticket_id).toBe(masterA.ticket_id);

    // Unrestricted admin can still promote and unbundle
    ref.user = mspAdminUser();
    const okUnbundle = await unbundleMasterTicketAction({ masterTicketId: masterB.ticket_id });
    expect(okUnbundle).toMatchObject({ masterTicketId: masterB.ticket_id, childTicketIds: [childAOfMasterB.ticket_id] });
  });

  it('T003: master propagation (close, reopen, non-boundary) rejects before any write when a child is out of scope; preview == engine; admin & system auto-close succeed', async () => {
    const masterA = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen });
    const childA = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen, masterTicketId: masterA.ticket_id });
    const childB = await createTicket({ clientId: ids.clientB, statusId: ids.statusOpen, masterTicketId: masterA.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterA.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    const restricted = restrictedUser();
    const admin = mspAdminUser();

    // 1) Non-boundary edit (priority + assigned_to) by restricted user -> rejected before any write
    await expect(
      withTransaction(db, (trx) =>
        updateTicketInTransaction(trx, restricted as any, tenant, masterA.ticket_id, {
          priority_id: ids.priorityHigh,
          assigned_to: ids.otherAgentId,
        }),
      ),
    ).rejects.toThrow('Shared bundle workflow edits require authority for every child ticket');

    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).priority_id).toBe(ids.priorityNormal);
    expect((await db('tickets').where({ tenant, ticket_id: childA.ticket_id }).first()).priority_id).toBe(ids.priorityNormal);
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).priority_id).toBe(ids.priorityNormal);
    expect(publishedWorkflowEvents).toHaveLength(0);
    expect(publishedLiveUpdates).toHaveLength(0);

    // 2) Boundary close by restricted user -> rejected before any write, AND preview is denied identically!
    ref.user = restricted;
    const previewDenied = await previewBundleStatusPropagationAction({
      masterTicketId: masterA.ticket_id,
      newStatusId: ids.statusClosed,
    });
    expect(previewDenied).toMatchObject({
      permissionError: 'Shared bundle workflow edits require authority for every child ticket',
    });

    await expect(
      withTransaction(db, (trx) =>
        updateTicketInTransaction(
          trx,
          restricted as any,
          tenant,
          masterA.ticket_id,
          { status_id: ids.statusClosed },
          { propagateToChildren: true },
        ),
      ),
    ).rejects.toThrow('Shared bundle workflow edits require authority for every child ticket');

    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).is_closed).toBe(false);
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).is_closed).toBe(false);
    expect(Number((await db('ticket_bundle_status_propagations').where({ tenant, master_ticket_id: masterA.ticket_id }).count('* as c'))[0].c)).toBe(0);
    expect(publishedWorkflowEvents).toHaveLength(0);

    // 3) Unrestricted admin: preview write set == engine write set, and close propagates to both children
    ref.user = admin;
    const adminPreview = await previewBundleStatusPropagationAction({
      masterTicketId: masterA.ticket_id,
      newStatusId: ids.statusClosed,
    });
    expect('affectedChildren' in adminPreview && adminPreview.affectedChildren.map((c) => c.ticket_id).sort()).toEqual(
      [childA.ticket_id, childB.ticket_id].sort(),
    );

    await withTransaction(db, (trx) =>
      updateTicketInTransaction(
        trx,
        admin as any,
        tenant,
        masterA.ticket_id,
        { status_id: ids.statusClosed },
        { propagateToChildren: true },
      ),
    );
    expect((await db('tickets').where({ tenant, ticket_id: childA.ticket_id }).first()).is_closed).toBe(true);
    expect((await db('tickets').where({ tenant, ticket_id: childB.ticket_id }).first()).is_closed).toBe(true);

    // 4) Boundary reopen by restricted user -> denied on both preview and update
    ref.user = restricted;
    const reopenPreviewDenied = await previewBundleStatusPropagationAction({
      masterTicketId: masterA.ticket_id,
      newStatusId: ids.statusOpen,
    });
    expect(reopenPreviewDenied).toMatchObject({
      permissionError: 'Shared bundle workflow edits require authority for every child ticket',
    });

    await expect(
      withTransaction(db, (trx) =>
        updateTicketInTransaction(
          trx,
          restricted as any,
          tenant,
          masterA.ticket_id,
          { status_id: ids.statusOpen },
          { propagateToChildren: true },
        ),
      ),
    ).rejects.toThrow('Shared bundle workflow edits require authority for every child ticket');
    expect((await db('tickets').where({ tenant, ticket_id: masterA.ticket_id }).first()).is_closed).toBe(true);

    // 5) System auto-close actor stays exempt even if the passed user record has restrictions
    const sysMaster = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen });
    const sysChildB = await createTicket({ clientId: ids.clientB, statusId: ids.statusOpen, masterTicketId: sysMaster.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: sysMaster.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });
    await withTransaction(db, (trx) =>
      updateTicketInTransaction(
        trx,
        restricted as any,
        tenant,
        sysMaster.ticket_id,
        { status_id: ids.statusClosed },
        { propagateToChildren: true, bypassCloseRules: { source: 'auto_close' } },
        undefined,
        AUTO_CLOSE_TICKET_AUTHORIZATION,
      ),
    );
    expect((await db('tickets').where({ tenant, ticket_id: sysMaster.ticket_id }).first()).is_closed).toBe(true);
    expect((await db('tickets').where({ tenant, ticket_id: sysChildB.ticket_id }).first()).is_closed).toBe(true);

    // 6) MSP confirmation error (propagateToChildren omitted) omits hidden already-closed children
    //    and applies projectReadableRecord field redactions on affectedChildren.
    const confirmMaster = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen, title: 'MSP Confirm Master' });
    const confirmOpenChildA = await createTicket({
      clientId: ids.clientA,
      statusId: ids.statusOpen,
      masterTicketId: confirmMaster.ticket_id,
      title: 'Visible MSP Open Child',
    });
    const confirmHiddenClosedChildB = await createTicket({
      clientId: ids.clientB,
      statusId: ids.statusClosed,
      isClosed: true,
      masterTicketId: confirmMaster.ticket_id,
      title: 'Hidden MSP Closed Child',
    });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: confirmMaster.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    const titleRedactingUserId = await createUser(db, tenant, {
      user_type: 'internal',
      first_name: 'TitleRedacted',
      last_name: 'Tech',
    });
    await assignSelectedClientBundle(titleRedactingUserId, [ids.clientA], {
      redactedFields: ['tickets.title'],
    });
    const titleRedactingUser = {
      user_id: titleRedactingUserId,
      user_type: 'internal' as const,
      first_name: 'TitleRedacted',
      last_name: 'Tech',
      username: 'title-redacted-tech',
      tenant,
      roles: [],
    };

    const confirmErr = await withTransaction(db, (trx) =>
      updateTicketInTransaction(
        trx,
        titleRedactingUser as any,
        tenant,
        confirmMaster.ticket_id,
        { status_id: ids.statusClosed },
      ),
    ).catch((e) => e);
    expect(confirmErr?.name).toBe('BundlePropagationConfirmationRequiredError');
    expect(confirmErr?.details?.affectedChildren).toHaveLength(1);
    expect(confirmErr?.details?.affectedChildren[0].ticket_id).toBe(confirmOpenChildA.ticket_id);
    expect(confirmErr?.details?.affectedChildren[0]).not.toHaveProperty('title');
    expect(confirmErr?.details?.unaffectedChildren).toEqual([]);
    expect(JSON.stringify(confirmErr?.details)).not.toContain(confirmHiddenClosedChildB.ticket_id);
    expect(JSON.stringify(confirmErr?.details)).not.toContain('Hidden MSP Closed Child');
  });

  it('T006: bundle read/context/preview actions conceal hidden masters, scope child counts, and filter preview children', async () => {
    const hiddenMasterB = await createTicket({ clientId: ids.clientB, statusId: ids.statusClosed, isClosed: true });
    await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen, masterTicketId: hiddenMasterB.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: hiddenMasterB.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    // Visible master A with 1 readable open child A, 1 hidden closed child B (unaffected on close)
    const masterA = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen });
    const openChildA = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen, masterTicketId: masterA.ticket_id });
    const closedHiddenChildB = await createTicket({
      clientId: ids.clientB,
      statusId: ids.statusClosed,
      isClosed: true,
      masterTicketId: masterA.ticket_id,
    });
    const openHiddenChildB = await createTicket({
      clientId: ids.clientB,
      statusId: ids.statusOpen,
      masterTicketId: masterA.ticket_id,
    });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterA.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    // Also a master with ONLY hidden children for getBundleMasterStatusAction
    const masterAWithOnlyHiddenChild = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen });
    await createTicket({ clientId: ids.clientB, statusId: ids.statusOpen, masterTicketId: masterAWithOnlyHiddenChild.ticket_id });

    ref.user = restrictedUser();
    const missingId = uuidv4();

    // getBundleMasterClosedContextAction: hidden master == missing master
    const missingCtx = await getBundleMasterClosedContextAction({ masterTicketId: missingId });
    const hiddenCtx = await getBundleMasterClosedContextAction({ masterTicketId: hiddenMasterB.ticket_id });
    expect(hiddenCtx).toEqual(missingCtx);
    expect(hiddenCtx).toMatchObject({ messageKey: 'features/tickets:errors.bundle.masterNotFound' });

    // Readable masterA: openChildrenCount counts ONLY readable open child A (1, not 2!)
    const scopedCtx = await getBundleMasterClosedContextAction({ masterTicketId: masterA.ticket_id });
    expect(scopedCtx).toMatchObject({ openChildrenCount: 1 });

    // previewBundleStatusPropagationAction: hidden master == missing master
    const missingPreview = await previewBundleStatusPropagationAction({
      masterTicketId: missingId,
      newStatusId: ids.statusOpen,
    });
    const hiddenPreview = await previewBundleStatusPropagationAction({
      masterTicketId: hiddenMasterB.ticket_id,
      newStatusId: ids.statusOpen,
    });
    expect(hiddenPreview).toEqual(missingPreview);
    expect(hiddenPreview).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });

    // previewBulkBundleStatusPropagationAction: hidden master == missing master ({})
    const bulkMissing = await previewBulkBundleStatusPropagationAction({
      ticketIds: [missingId],
      newStatusId: ids.statusOpen,
    });
    const bulkHidden = await previewBulkBundleStatusPropagationAction({
      ticketIds: [hiddenMasterB.ticket_id],
      newStatusId: ids.statusOpen,
    });
    expect(bulkHidden).toEqual(bulkMissing);
    expect(bulkHidden).toEqual({});

    // getBundleMasterStatusAction omits hidden master AND master with only hidden children
    const masterStatus = await getBundleMasterStatusAction({
      ticketIds: [hiddenMasterB.ticket_id, masterAWithOnlyHiddenChild.ticket_id, masterA.ticket_id],
    });
    expect(masterStatus).toEqual({ masterTicketIds: [masterA.ticket_id] });

    // Remove openHiddenChildB so only closedHiddenChildB remains as unaffected on close -> preview succeeds and hides closedHiddenChildB!
    await db('tickets').where({ tenant, ticket_id: openHiddenChildB.ticket_id }).update({ master_ticket_id: null });
    const scopedPreview = await previewBundleStatusPropagationAction({
      masterTicketId: masterA.ticket_id,
      newStatusId: ids.statusClosed,
    });
    expect(scopedPreview).toMatchObject({
      crossesBoundary: 'close',
      affectedChildren: [expect.objectContaining({ ticket_id: openChildA.ticket_id })],
      unaffectedChildren: [],
    });
    expect(JSON.stringify(scopedPreview)).not.toContain(closedHiddenChildB.ticket_id);

    // Admin sees full data (including closedHiddenChildB in unaffectedChildren and openChildrenCount)
    ref.user = mspAdminUser();
    const adminPreview = await previewBundleStatusPropagationAction({
      masterTicketId: masterA.ticket_id,
      newStatusId: ids.statusClosed,
    });
    expect(adminPreview).toMatchObject({
      unaffectedChildren: [expect.objectContaining({ ticket_id: closedHiddenChildB.ticket_id })],
    });
  });

  it('T006b: previewBundleStatusPropagationAction and previewBulkBundleStatusPropagationAction apply field-redaction projection to affectedChildren and unaffectedChildren while omitting hidden children', async () => {
    const visibleMasterA = await createTicket({
      clientId: ids.clientA,
      statusId: ids.statusOpen,
      title: 'Redacted Preview Master A',
    });
    const visibleOpenChildA = await createTicket({
      clientId: ids.clientA,
      statusId: ids.statusOpen,
      masterTicketId: visibleMasterA.ticket_id,
      title: 'Secret Affected Child Title',
    });
    const visibleClosedChildA = await createTicket({
      clientId: ids.clientA,
      statusId: ids.statusClosed,
      isClosed: true,
      masterTicketId: visibleMasterA.ticket_id,
      title: 'Secret Unaffected Child Title',
    });
    const hiddenClosedChildB = await createTicket({
      clientId: ids.clientB,
      statusId: ids.statusClosed,
      isClosed: true,
      masterTicketId: visibleMasterA.ticket_id,
      title: 'Hidden Client B Closed Child Title',
    });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: visibleMasterA.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    const hiddenMasterB = await createTicket({
      clientId: ids.clientB,
      statusId: ids.statusOpen,
      title: 'Hidden Master B',
    });
    await createTicket({
      clientId: ids.clientB,
      statusId: ids.statusOpen,
      masterTicketId: hiddenMasterB.ticket_id,
      title: 'Hidden Master B Child',
    });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: hiddenMasterB.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    const titleRedactingUserId = await createUser(db, tenant, {
      user_type: 'internal',
      first_name: 'PreviewTitleRedacted',
      last_name: 'Tech',
    });
    await assignSelectedClientBundle(titleRedactingUserId, [ids.clientA], {
      actions: ['read', 'update'],
      redactedFields: ['tickets.title'],
    });
    ref.user = {
      user_id: titleRedactingUserId,
      user_type: 'internal' as const,
      first_name: 'PreviewTitleRedacted',
      last_name: 'Tech',
      username: 'preview-title-redacted-tech',
      tenant,
      roles: [],
    };

    // 1) Single preview action
    const singlePreview = await previewBundleStatusPropagationAction({
      masterTicketId: visibleMasterA.ticket_id,
      newStatusId: ids.statusClosed,
    });
    expect('crossesBoundary' in singlePreview).toBe(true);
    if (!('crossesBoundary' in singlePreview)) {
      throw new Error('Expected BundleStatusPropagationPreview from previewBundleStatusPropagationAction');
    }
    expect(singlePreview.crossesBoundary).toBe('close');
    expect(singlePreview.affectedChildren).toHaveLength(1);
    expect(singlePreview.affectedChildren[0]).toMatchObject({
      ticket_id: visibleOpenChildA.ticket_id,
      ticket_number: visibleOpenChildA.ticket_number,
      is_closed: false,
    });
    expect(singlePreview.affectedChildren[0]).not.toHaveProperty('title');

    expect(singlePreview.unaffectedChildren).toHaveLength(1);
    expect(singlePreview.unaffectedChildren[0]).toMatchObject({
      ticket_id: visibleClosedChildA.ticket_id,
      ticket_number: visibleClosedChildA.ticket_number,
      is_closed: true,
      reason: 'already_closed',
    });
    expect(singlePreview.unaffectedChildren[0]).not.toHaveProperty('title');

    const singleSerialized = JSON.stringify(singlePreview);
    expect(singleSerialized).not.toContain(hiddenClosedChildB.ticket_id);
    expect(singleSerialized).not.toContain('Hidden Client B Closed Child Title');
    expect(singleSerialized).not.toContain('Secret Affected Child Title');
    expect(singleSerialized).not.toContain('Secret Unaffected Child Title');

    // 2) Bulk preview action (visible master + hidden master)
    const bulkPreviews = await previewBulkBundleStatusPropagationAction({
      ticketIds: [visibleMasterA.ticket_id, hiddenMasterB.ticket_id],
      newStatusId: ids.statusClosed,
    });
    expect(bulkPreviews).not.toHaveProperty('permissionError');
    expect(bulkPreviews).not.toHaveProperty('messageKey');
    const previewMap = bulkPreviews as Record<string, typeof singlePreview>;
    expect(Object.keys(previewMap)).toEqual([visibleMasterA.ticket_id]);
    expect(previewMap[hiddenMasterB.ticket_id]).toBeUndefined();

    const bulkEntry = previewMap[visibleMasterA.ticket_id];
    expect(bulkEntry.crossesBoundary).toBe('close');
    expect(bulkEntry.affectedChildren).toHaveLength(1);
    expect(bulkEntry.affectedChildren[0]).toMatchObject({
      ticket_id: visibleOpenChildA.ticket_id,
      ticket_number: visibleOpenChildA.ticket_number,
      is_closed: false,
    });
    expect(bulkEntry.affectedChildren[0]).not.toHaveProperty('title');

    expect(bulkEntry.unaffectedChildren).toHaveLength(1);
    expect(bulkEntry.unaffectedChildren[0]).toMatchObject({
      ticket_id: visibleClosedChildA.ticket_id,
      ticket_number: visibleClosedChildA.ticket_number,
      is_closed: true,
      reason: 'already_closed',
    });
    expect(bulkEntry.unaffectedChildren[0]).not.toHaveProperty('title');

    const bulkSerialized = JSON.stringify(bulkPreviews);
    expect(bulkSerialized).not.toContain(hiddenClosedChildB.ticket_id);
    expect(bulkSerialized).not.toContain('Hidden Client B Closed Child Title');
    expect(bulkSerialized).not.toContain(hiddenMasterB.ticket_id);
    expect(bulkSerialized).not.toContain('Secret Affected Child Title');
    expect(bulkSerialized).not.toContain('Secret Unaffected Child Title');
  });

  it('T007: findTicketByNumberAction rejects wildcards/prefixes, conceals out-of-scope tickets, and all bundle actions reject client principals', async () => {
    const ticketA = await createTicket({ clientId: ids.clientA, ticketNumber: `FIND-${mark}-A1` });
    const ticketB = await createTicket({ clientId: ids.clientB, ticketNumber: `FIND-${mark}-B1` });

    ref.user = restrictedUser();

    // Wildcards and prefixes never match
    expect(await findTicketByNumberAction({ ticketNumber: '%' })).toBeNull();
    expect(await findTicketByNumberAction({ ticketNumber: '_' })).toBeNull();
    expect(await findTicketByNumberAction({ ticketNumber: `FIND-${mark}` })).toBeNull();
    expect(await findTicketByNumberAction({ ticketNumber: `FIND-${mark}-%` })).toBeNull();

    // Out-of-scope exact number returns null identical to missing number
    const missing = await findTicketByNumberAction({ ticketNumber: `FIND-${mark}-NOPE` });
    const hidden = await findTicketByNumberAction({ ticketNumber: ticketB.ticket_number });
    expect(missing).toBeNull();
    expect(hidden).toBeNull();

    // Exact case-insensitive in-scope number returns only the expected fields
    const found = await findTicketByNumberAction({ ticketNumber: ticketA.ticket_number.toLowerCase() });
    expect(found).toEqual({
      ticket_id: ticketA.ticket_id,
      ticket_number: ticketA.ticket_number,
      title: `Ticket ${ticketA.ticket_number}`,
      client_id: ids.clientA,
      master_ticket_id: null,
    });

    // All 12 bundle-management actions reject client principals (F020)
    ref.user = clientPortalUser();
    const clientCalls = [
      findTicketByNumberAction({ ticketNumber: ticketA.ticket_number }),
      searchEligibleChildTicketsAction({ boardId: ids.board, searchQuery: 'FIND' }),
      bundleTicketsAction({ masterTicketId: ticketA.ticket_id, childTicketIds: [ticketB.ticket_id] }),
      addChildrenToBundleAction({ masterTicketId: ticketA.ticket_id, childTicketIds: [ticketB.ticket_id] }),
      getBundleMasterClosedContextAction({ masterTicketId: ticketA.ticket_id }),
      promoteBundleMasterAction({ oldMasterTicketId: ticketA.ticket_id, newMasterTicketId: ticketB.ticket_id }),
      updateBundleSettingsAction({ masterTicketId: ticketA.ticket_id, mode: 'link_only' }),
      removeChildFromBundleAction({ childTicketId: ticketA.ticket_id }),
      getBundleMasterStatusAction({ ticketIds: [ticketA.ticket_id] }),
      unbundleMasterTicketAction({ masterTicketId: ticketA.ticket_id }),
      previewBundleStatusPropagationAction({ masterTicketId: ticketA.ticket_id, newStatusId: ids.statusClosed }),
      previewBulkBundleStatusPropagationAction({ ticketIds: [ticketA.ticket_id], newStatusId: ids.statusClosed }),
    ];
    for (const call of clientCalls) {
      const res = await call;
      expect(res).toHaveProperty('permissionError');
    }
  });

  it('T008: searchEligibleChildTicketsAction escapes wildcards, narrows before ORDER/LIMIT, and SQL path agrees with kernel fallback', async () => {
    const tag = `SRCH-${mark}`;
    const baseTime = Date.now() - 100_000;

    // 3 older in-scope tickets (Client A) + 1 in-scope ticket with literal '%' in title
    const inScope1 = await createTicket({
      clientId: ids.clientA,
      title: `${tag} Alpha 1`,
      enteredAt: new Date(baseTime + 1_000).toISOString(),
    });
    const inScope2 = await createTicket({
      clientId: ids.clientA,
      title: `${tag} Alpha 2`,
      enteredAt: new Date(baseTime + 2_000).toISOString(),
    });
    const inScopePercent = await createTicket({
      clientId: ids.clientA,
      title: `${tag} 100% literal`,
      enteredAt: new Date(baseTime + 3_000).toISOString(),
    });

    // 5 NEWER out-of-scope tickets (Client B) — must NEVER starve limit=2 or appear in results!
    for (let i = 0; i < 5; i++) {
      await createTicket({
        clientId: ids.clientB,
        title: `${tag} Alpha Hidden ${i}`,
        enteredAt: new Date(baseTime + 50_000 + i * 1_000).toISOString(),
      });
    }

    // 1) Client principal rejected
    ref.user = clientPortalUser();
    expect(await searchEligibleChildTicketsAction({ boardId: ids.board, searchQuery: tag })).toHaveProperty('permissionError');

    // 2) SQL-narrowed restricted user: '%' matches ONLY the literal '%' in-scope ticket (never enumerates!)
    ref.user = restrictedUser();
    const percentResults = await searchEligibleChildTicketsAction({
      boardId: ids.board,
      searchQuery: '%',
      limit: 10,
    });
    expect(Array.isArray(percentResults)).toBe(true);
    expect((percentResults as any[]).map((r) => r.ticket_id)).toEqual([inScopePercent.ticket_id]);

    // 3) Limit=2 is still filled from older in-scope rows despite 5 newer out-of-scope rows
    const sqlLimited = await searchEligibleChildTicketsAction({
      boardId: ids.board,
      searchQuery: `${tag} Alpha`,
      limit: 2,
    });
    expect(Array.isArray(sqlLimited)).toBe(true);
    expect((sqlLimited as any[]).map((r) => r.ticket_id)).toEqual([inScope2.ticket_id, inScope1.ticket_id]);

    // 4) Kernel-fallback user (same Client A scope + field redaction): agrees identically with SQL path!
    ref.user = redactingUser();
    const kernelLimited = await searchEligibleChildTicketsAction({
      boardId: ids.board,
      searchQuery: `${tag} Alpha`,
      limit: 2,
    });
    expect(kernelLimited).toEqual(sqlLimited);
  });

  it('T013 (F022): public comment on sync_updates master skips mirroring into unauthorized children while mirroring to authorized children', async () => {
    const masterA = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen });
    const childA = await createTicket({ clientId: ids.clientA, statusId: ids.statusOpen, masterTicketId: masterA.ticket_id });
    const childB = await createTicket({ clientId: ids.clientB, statusId: ids.statusOpen, masterTicketId: masterA.ticket_id });
    await db('ticket_bundle_settings').insert({
      tenant,
      master_ticket_id: masterA.ticket_id,
      mode: 'sync_updates',
      reopen_on_child_reply: false,
    });

    const restricted = restrictedUser();
    const note = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Restricted public update', styles: {} }] }]);
    await withTransaction(db, (trx) =>
      addTicketCommentInTransaction(trx, restricted as any, tenant, {
        ticketId: masterA.ticket_id,
        content: note,
        isInternal: false,
        isResolution: false,
      }),
    );

    // Master and in-scope childA received the comment; out-of-scope childB received ZERO comments/mirrors!
    expect(Number((await db('comments').where({ tenant, ticket_id: masterA.ticket_id }).count('* as c'))[0].c)).toBe(1);
    expect(Number((await db('comments').where({ tenant, ticket_id: childA.ticket_id }).count('* as c'))[0].c)).toBe(1);
    expect(Number((await db('comments').where({ tenant, ticket_id: childB.ticket_id }).count('* as c'))[0].c)).toBe(0);
    expect(Number((await db('ticket_bundle_mirrors').where({ tenant, child_ticket_id: childB.ticket_id }).count('* as c'))[0].c)).toBe(0);

    // Unrestricted admin posting on master mirrors to BOTH childA and childB
    const adminNote = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Admin public update', styles: {} }] }]);
    await withTransaction(db, (trx) =>
      addTicketCommentInTransaction(trx, mspAdminUser() as any, tenant, {
        ticketId: masterA.ticket_id,
        content: adminNote,
        isInternal: false,
        isResolution: false,
      }),
    );
    expect(Number((await db('comments').where({ tenant, ticket_id: childA.ticket_id }).count('* as c'))[0].c)).toBe(2);
    expect(Number((await db('comments').where({ tenant, ticket_id: childB.ticket_id }).count('* as c'))[0].c)).toBe(1);
  });
});
