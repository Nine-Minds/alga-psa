import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { TicketService } from '@/lib/api/services/TicketService';
import { ApiKeyServiceForApi } from '@/lib/services/apiKeyServiceForApi';
import { TicketModel } from '@shared/models/ticketModel';
import { runWithTenant } from '@alga-psa/db';
import { registerScheduledJobEnqueuer, registerScheduledJobCanceler } from '@alga-psa/core';
import { publishScheduledCommentHandler } from '@/lib/jobs/handlers/publishScheduledCommentHandler';
import { addTicketCommentWithCache } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { bulkUpdateTicketDueDate, bulkUpdateTicketPriority } from '@alga-psa/tickets/actions/ticketActions';
import { createComment } from '@alga-psa/tickets/actions/comment-actions/commentActions';
import { silentTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { insertTestAssets } from '@shared/test-utils/assetFixtures';
import {
  addTicketResource,
  canAddAsAdditionalAgent,
  getTicketResources,
  removeTicketResource,
} from '@alga-psa/tickets/actions/ticketResourceActions';

const eventMocks = vi.hoisted(() => {
  const publishEvent = vi.fn().mockResolvedValue(undefined);
  return {
  publishEvent,
  // The scheduled-comment handler replays through publishStoredWorkflowEvent / publishBuiltWorkflowPayload; forward both to publishEvent so the
  // dispatch assertions below keep observing the comment event and its eventId option.
  publishStoredWorkflowEvent: (...args: any[]) => (publishEvent as any)(...args),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: (...args: any[]) => (publishEvent as any)(...args),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
  };
});
const optimizedPathMocks = vi.hoisted(() => ({
  user: null as any,
  tenant: null as string | null,
  scheduleJobAt: vi.fn(),
  cancelScheduledJob: vi.fn().mockResolvedValue(true),
  maybeReopenBundleMasterFromChildReply: vi.fn(),
  hasPermission: vi.fn(),
}));
vi.mock('@alga-psa/event-bus/publishers', () => eventMocks);
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(optimizedPathMocks.user, { tenant: optimizedPathMocks.tenant }, ...args),
  hasPermission: (...args: any[]) => optimizedPathMocks.hasPermission(...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: optimizedPathMocks.hasPermission }));
vi.mock('@alga-psa/tickets/actions/ticketBundleUtils', () => ({
  maybeReopenBundleMasterFromChildReply: optimizedPathMocks.maybeReopenBundleMasterFromChildReply,
  propagateBundleMasterStatus: vi.fn(),
  revertBundlePropagationForChild: vi.fn(),
}));

// Wire the core job-enqueue DI seam to the test doubles. Production registers a
// runner-backed implementation at startup; here the tickets package schedules
// through the same seam without importing @alga-psa/jobs.
registerScheduledJobEnqueuer(optimizedPathMocks.scheduleJobAt as any);
registerScheduledJobCanceler(optimizedPathMocks.cancelScheduledJob as any);

vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrl: vi.fn().mockResolvedValue(null),
  getContactAvatarUrl: vi.fn().mockResolvedValue(null),
  getUserAvatarUrl: vi.fn().mockResolvedValue(null),
}));

const describeDb = await describeWithDb();

let db: Knex;
const tenantsToCleanup = new Set<string>();

type AbacFixture = {
  tenantId: string;
  clientAId: string;
  clientBId: string;
  boardVisibleId: string;
  boardHiddenId: string;
  groupVisibleId: string;
  contactAId: string;
  contactBId: string;
  clientUserAId: string;
  clientUserBId: string;
  internalUserId: string;
  statusId: string;
  statusHiddenId: string;
  priorityId: string;
  ticketVisibleId: string;
  ticketHiddenBoardId: string;
  ticketClientBId: string;
};

function unscopedRows(table: string) {
  return db(table);
}

function tenantRows(table: string, tenantId: string) {
  return db(table).where({ tenant: tenantId });
}

async function cleanupTenant(tenantId: string): Promise<void> {
  for (const table of [
    'ticket_materials',
    'document_associations',
    'documents',
    'comments',
    'comment_threads',
    'asset_associations',
    'asset_group_contacts',
    'asset_group_members',
    'asset_groups',
    'asset_tag_claims',
    'assets',
    'tickets',
    'client_portal_visibility_group_boards',
    'client_portal_visibility_groups',
    'contacts',
    'statuses',
    'priorities',
    'boards',
    'users',
    'clients',
    'api_keys',
  ]) {
    await tenantRows(table, tenantId).del().catch(() => undefined);
  }
  await db('tenants').where({ tenant: tenantId }).del().catch(() => undefined);
}

async function createFixture(): Promise<AbacFixture> {
  const tenantId = uuidv4();
  const clientAId = uuidv4();
  const clientBId = uuidv4();
  const boardVisibleId = uuidv4();
  const boardHiddenId = uuidv4();
  const groupVisibleId = uuidv4();
  const contactAId = uuidv4();
  const contactBId = uuidv4();
  const clientUserAId = uuidv4();
  const clientUserBId = uuidv4();
  const internalUserId = uuidv4();
  const statusId = uuidv4();
  const statusHiddenId = uuidv4();
  const priorityId = uuidv4();

  tenantsToCleanup.add(tenantId);

  await db('tenants').insert({
    tenant: tenantId,
    client_name: `Tenant ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
    product_code: 'psa',
  });

  await db('clients').insert([
    { tenant: tenantId, client_id: clientAId, client_name: 'Client A', is_inactive: false },
    { tenant: tenantId, client_id: clientBId, client_name: 'Client B', is_inactive: false },
  ]);

  await db('boards').insert([
    { tenant: tenantId, board_id: boardVisibleId, board_name: 'Visible Board', is_default: true, is_inactive: false },
    { tenant: tenantId, board_id: boardHiddenId, board_name: 'Hidden Board', is_default: false, is_inactive: false },
  ]);

  await db('client_portal_visibility_groups').insert({
    tenant: tenantId,
    group_id: groupVisibleId,
    client_id: clientAId,
    name: 'Visible only',
  });

  await db('client_portal_visibility_group_boards').insert({
    tenant: tenantId,
    group_id: groupVisibleId,
    board_id: boardVisibleId,
  });

  await db('contacts').insert([
    {
      tenant: tenantId,
      contact_name_id: contactAId,
      client_id: clientAId,
      full_name: 'Contact A',
      email: 'contact-a@example.com',
    },
    {
      tenant: tenantId,
      contact_name_id: contactBId,
      client_id: clientBId,
      full_name: 'Contact B',
      email: 'contact-b@example.com',
    },
  ]);
  await setContactGroups(db, tenantId, contactAId, groupVisibleId);

  await db('users').insert([
    {
      tenant: tenantId,
      user_id: clientUserAId,
      username: 'client-a-user',
      hashed_password: 'not-used',
      email: 'client-a@example.com',
      user_type: 'client',
      is_inactive: false,
      contact_id: contactAId,
    },
    {
      tenant: tenantId,
      user_id: clientUserBId,
      username: 'client-b-user',
      hashed_password: 'not-used',
      email: 'client-b@example.com',
      user_type: 'client',
      is_inactive: false,
      contact_id: contactBId,
    },
    {
      tenant: tenantId,
      user_id: internalUserId,
      username: 'internal-user',
      hashed_password: 'not-used',
      email: 'internal@example.com',
      user_type: 'internal',
      is_inactive: false,
    },
  ]);

  await db('priorities').insert({
    tenant: tenantId,
    priority_id: priorityId,
    priority_name: 'High',
    created_by: internalUserId,
    order_number: 10,
  });

  await db('statuses').insert([
    {
      tenant: tenantId,
      status_id: statusId,
      board_id: boardVisibleId,
      name: 'Open',
      status_type: 'ticket',
      is_closed: false,
      is_default: true,
      created_by: internalUserId,
      order_number: 10,
    },
    {
      tenant: tenantId,
      status_id: statusHiddenId,
      board_id: boardHiddenId,
      name: 'Open Hidden',
      status_type: 'ticket',
      is_closed: false,
      is_default: true,
      created_by: internalUserId,
      order_number: 10,
    },
  ]);

  const ticketVisibleId = uuidv4();
  const ticketHiddenBoardId = uuidv4();
  const ticketClientBId = uuidv4();

  await db.transaction(async (trx) => {
    await TicketModel.createTicket(
      {
        title: 'Visible Ticket',
        description: 'Visible on the assigned board for client A',
        client_id: clientAId,
        contact_id: contactAId,
        board_id: boardVisibleId,
        status_id: statusId,
        priority_id: priorityId,
        entered_by: internalUserId,
      },
      tenantId,
      trx, {}, silentTicketCreation('test fixture'),
    );

    await TicketModel.createTicket(
      {
        title: 'Hidden Board Ticket',
        description: 'Client A but on a hidden board',
        client_id: clientAId,
        contact_id: contactAId,
        board_id: boardHiddenId,
        status_id: statusHiddenId,
        priority_id: priorityId,
        entered_by: internalUserId,
      },
      tenantId,
      trx, {}, silentTicketCreation('test fixture'),
    );

    await TicketModel.createTicket(
      {
        title: 'Other Client Ticket',
        description: 'Client B on the otherwise-visible board',
        client_id: clientBId,
        contact_id: contactBId,
        board_id: boardVisibleId,
        status_id: statusId,
        priority_id: priorityId,
        entered_by: internalUserId,
      },
      tenantId,
      trx, {}, silentTicketCreation('test fixture'),
    );
  });

  const tickets = await db('tickets').where({ tenant: tenantId }).select('ticket_id', 'title');
  const byTitle = Object.fromEntries(tickets.map((t: { ticket_id: string; title: string }) => [t.title, t.ticket_id]));

  return {
    tenantId,
    clientAId,
    clientBId,
    boardVisibleId,
    boardHiddenId,
    groupVisibleId,
    contactAId,
    contactBId,
    clientUserAId,
    clientUserBId,
    internalUserId,
    statusId,
    statusHiddenId,
    priorityId,
    ticketVisibleId: byTitle['Visible Ticket'],
    ticketHiddenBoardId: byTitle['Hidden Board Ticket'],
    ticketClientBId: byTitle['Other Client Ticket'],
  };
}

function createService(): TicketService {
  const service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
  return service;
}

function clientContext(
  fixture: AbacFixture,
  user: { user_id: string; contact_id: string; clientId: string; user_type: 'client' }
) {
  return {
    userId: user.user_id,
    tenant: fixture.tenantId,
    user: {
      user_id: user.user_id,
      user_type: user.user_type,
      contact_id: user.contact_id,
      clientId: user.clientId,
      tenant: fixture.tenantId,
    },
  };
}

function internalContext(fixture: AbacFixture, userId: string) {
  return {
    userId,
    tenant: fixture.tenantId,
    user: { user_id: userId, user_type: 'internal' as const, tenant: fixture.tenantId },
  };
}

describeDb('ticket client-portal ABAC (TicketService)', () => {
  let fixture: AbacFixture;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ runSeeds: false });
    fixture = await createFixture();
  }, 300000);

  afterAll(async () => {
    for (const tenantId of tenantsToCleanup) {
      await cleanupTenant(tenantId);
    }
    tenantsToCleanup.clear();
  }, 60000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const clientA = () => ({
    user_id: fixture.clientUserAId,
    contact_id: fixture.contactAId,
    clientId: fixture.clientAId,
    user_type: 'client' as const,
  });

  it('contact scope hides sibling and NULL tickets across REST list/search/detail and retains the admin board boundary', async () => {
    const siblingId = uuidv4();
    await db('contacts').insert({ tenant: fixture.tenantId, contact_name_id: siblingId, client_id: fixture.clientAId, full_name: 'Sibling', email: 'sibling@example.com' });
    const added: string[] = [];
    try {
      for (const [title, contactId] of [['Sibling Ticket', siblingId], ['Unassigned Ticket', null]] as const) {
        const ticket = await db.transaction((trx) => TicketModel.createTicket({
          title, description: title, client_id: fixture.clientAId, contact_id: contactId,
          board_id: fixture.boardVisibleId, status_id: fixture.statusId,
          priority_id: fixture.priorityId, entered_by: fixture.internalUserId,
        }, fixture.tenantId, trx, {}, silentTicketCreation('test fixture')));
        added.push(ticket.ticket_id!);
      }
      await tenantRows('client_portal_visibility_groups', fixture.tenantId).where({ group_id: fixture.groupVisibleId }).update({ ticket_scope: 'contact' });
      const service = createService();
      const ctx = clientContext(fixture, clientA());
      const page = await service.list({ page: 1, limit: 1 }, ctx);
      expect(page.total).toBe(1);
      expect(page.data.map((ticket: any) => ticket.ticket_id)).toEqual([fixture.ticketVisibleId]);
      expect((await service.list({ page: 2, limit: 1 }, ctx)).data).toEqual([]);
      expect((await service.search({ query: 'Ticket', include_closed: true } as any, ctx) as any[]).map((ticket) => ticket.ticket_id)).toEqual([fixture.ticketVisibleId]);
      for (const id of [...added, fixture.ticketHiddenBoardId, fixture.ticketClientBId]) {
        expect(await service.getById(id, ctx)).toBeNull();
      }
      // Execute the actual portal queries against the migrated schema as well.
      optimizedPathMocks.hasPermission.mockResolvedValue(true);
      optimizedPathMocks.tenant = fixture.tenantId;
      optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };
      const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
      const dashboard = await import('@alga-psa/client-portal/actions/client-portal-actions/dashboard');
      await runWithTenant(fixture.tenantId, async () => {
        const tickets = await portal.getClientTickets('__status_filter__:all');
        expect((tickets as any[]).map((ticket) => ticket.ticket_id)).toEqual([fixture.ticketVisibleId]);
        expect(await portal.getClientTicketDetails(added[0])).toMatchObject({ actionError: 'Ticket not found or access denied' });
        expect(await portal.getClientTicketDocuments(added[0])).toMatchObject({ actionError: 'Ticket not found or access denied' });
        const ownDocuments = await portal.getClientTicketDocuments(fixture.ticketVisibleId);
        expect(Array.isArray(ownDocuments)).toBe(true);
        expect((ownDocuments as any[]).every((document) => document.is_client_visible === true)).toBe(true);
        expect(await dashboard.getDashboardMetrics()).toMatchObject({ openTickets: 1 });
        const activity = await dashboard.getRecentActivity();
        expect(Array.isArray(activity)).toBe(true);
        expect(JSON.stringify(activity)).not.toContain('Sibling Ticket');
        expect(JSON.stringify(activity)).not.toContain('Unassigned Ticket');
        expect(await portal.addClientTicketComment(added[0], 'denied')).toMatchObject({ actionError: 'Ticket not found or access denied' });
        expect(await portal.updateTicketStatus(added[0], fixture.statusId)).toMatchObject({ actionError: 'Ticket not found or access denied' });
        const optimized = await import('@alga-psa/tickets/actions/optimizedTicketActions');
        const bundles = await import('@alga-psa/authorization/bundles/service');
        // A redaction rule without an SQL facet forces the supported JS fallback.
        // Partial selects must carry contact_name_id or even the caller's own row disappears.
        const rulesSpy = vi.spyOn(bundles, 'resolveBundleNarrowingRulesForEvaluation').mockResolvedValue([
          { id: 'redact', resource: 'ticket', action: 'read', constraintKey: 'hide_sensitive_fields', redactedFields: [] },
        ]);
        try {
          const filters = { boardFilterState: 'all', statusId: '__status_filter__:all' } as any;
          expect(await optimized.getAllMatchingTicketIds(filters)).toEqual([fixture.ticketVisibleId]);
          expect(await optimized.getTicketBoardIds([fixture.ticketVisibleId, ...added])).toEqual([{ ticket_id: fixture.ticketVisibleId, board_id: fixture.boardVisibleId }]);
          expect(await optimized.getAdjacentTicketIds(fixture.ticketVisibleId, filters)).toMatchObject({ currentPosition: 1, totalCount: 1, prevTicketId: null, nextTicketId: null });
        } finally {
          rulesSpy.mockRestore();
        }

      });
      await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId }).update({ is_client_admin: true });
      await runWithTenant(fixture.tenantId, async () => {
        expect((await portal.getClientTickets('__status_filter__:all') as any[])).toHaveLength(3);
        expect(await portal.getClientTicketDetails(added[0])).toMatchObject({ ticket_id: added[0] });
        expect(await dashboard.getDashboardMetrics()).toMatchObject({ openTickets: 3 });
      });
      expect((await service.list({ page: 1, limit: 10 }, ctx)).total).toBe(3);
      for (const id of added) expect(await service.getById(id, ctx)).toBeTruthy();
      expect(await service.getById(fixture.ticketHiddenBoardId, ctx)).toBeNull();
    } finally {
      await tenantRows('tickets', fixture.tenantId).whereIn('ticket_id', added).del();
      await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: siblingId }).del();
      await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId }).update({ is_client_admin: false });
      await tenantRows('client_portal_visibility_groups', fixture.tenantId).where({ group_id: fixture.groupVisibleId }).update({ ticket_scope: 'client' });
    }
  });

  it('per-row read targets admit a ticket only because it is shared with the contact’s group', async () => {
    const siblingId = uuidv4();
    await db('contacts').insert({ tenant: fixture.tenantId, contact_name_id: siblingId, client_id: fixture.clientAId, full_name: 'Group Sibling', email: 'group-sibling@example.com' });
    const ticket = () => tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketVisibleId });
    const original = await ticket().first('contact_name_id', 'contact_group_id');
    const group = () => tenantRows('client_portal_visibility_groups', fixture.tenantId).where({ group_id: fixture.groupVisibleId });
    try {
      await group().update({ ticket_scope: 'contact' });
      optimizedPathMocks.hasPermission.mockResolvedValue(true);
      optimizedPathMocks.tenant = fixture.tenantId;
      optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };
      const { getTicketReadTargetsByIds } = await import('@alga-psa/tickets/actions/optimizedTicketActions');
      const readable = async () => (await getTicketReadTargetsByIds([fixture.ticketVisibleId]) as Array<{ ticketId: string }>).length;

      await ticket().update({ contact_name_id: siblingId, contact_group_id: null });
      expect(await readable()).toBe(0);
      await ticket().update({ contact_group_id: fixture.groupVisibleId });
      expect(await readable()).toBe(1);
    } finally {
      await ticket().update(original);
      await group().update({ ticket_scope: 'client' });
      await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: siblingId }).del();
    }
  });

  it('loads authorized portal ticket details with and without associated client-visible documents on the migrated schema', async () => {
    const ticket = await db.transaction((trx) => TicketModel.createTicket({
      title: 'Document association detail regression',
      description: 'Portal safe description',
      client_id: fixture.clientAId,
      contact_id: fixture.contactAId,
      board_id: fixture.boardVisibleId,
      status_id: fixture.statusId,
      priority_id: fixture.priorityId,
      entered_by: fixture.internalUserId,
    }, fixture.tenantId, trx, {}, silentTicketCreation('test fixture')));
    const testTicketId = ticket.ticket_id!;
    const publicDocumentId = uuidv4();
    const privateDocumentId = uuidv4();
    const otherTicketDocumentId = uuidv4();
    const privateIdentity = uuidv4();
    optimizedPathMocks.hasPermission.mockResolvedValue(true);
    optimizedPathMocks.tenant = fixture.tenantId;
    optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };

    try {
      await tenantRows('tickets', fixture.tenantId).where({ ticket_id: testTicketId }).update({
        attributes: { description: 'Portal safe description', watchers: [{ contact_id: privateIdentity, email: 'watcher-secret@example.com' }], raw_private_value: 'must-not-leak' },
        email_metadata: { email: 'internal-email-secret@example.com' },
      });

      const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
      await runWithTenant(fixture.tenantId, async () => {
        // This request is deliberately executed before attaching documents. It
        // exercises the document select against the real schema even when the
        // left-side ticket has no matching association.
        const withoutDocuments = await portal.getClientTicketDetails(testTicketId) as any;
        expect(withoutDocuments.ticket_id).toBe(testTicketId);
        expect(withoutDocuments.documents).toEqual([]);
        expect(withoutDocuments.attributes).toEqual({ description: 'Portal safe description' });
        expect(JSON.stringify(withoutDocuments)).not.toContain('internal-email-secret@example.com');
        expect(JSON.stringify(withoutDocuments)).not.toContain(privateIdentity);
        expect(JSON.stringify(withoutDocuments)).not.toContain('watcher-secret@example.com');
        expect(JSON.stringify(withoutDocuments)).not.toContain('must-not-leak');

        await db('documents').insert([
          { tenant: fixture.tenantId, document_id: publicDocumentId, document_name: 'Visible attachment', type_id: null, user_id: fixture.internalUserId, order_number: 1, created_by: fixture.internalUserId, is_client_visible: true },
          { tenant: fixture.tenantId, document_id: privateDocumentId, document_name: 'Internal attachment', type_id: null, user_id: fixture.internalUserId, order_number: 2, created_by: fixture.internalUserId, is_client_visible: false },
          { tenant: fixture.tenantId, document_id: otherTicketDocumentId, document_name: 'Other ticket attachment', type_id: null, user_id: fixture.internalUserId, order_number: 3, created_by: fixture.internalUserId, is_client_visible: true },
        ]);
        await db('document_associations').insert([
          { tenant: fixture.tenantId, document_id: publicDocumentId, entity_id: testTicketId, entity_type: 'ticket' },
          { tenant: fixture.tenantId, document_id: privateDocumentId, entity_id: testTicketId, entity_type: 'ticket' },
          { tenant: fixture.tenantId, document_id: otherTicketDocumentId, entity_id: fixture.ticketHiddenBoardId, entity_type: 'ticket' },
        ]);

        const withDocuments = await portal.getClientTicketDetails(testTicketId) as any;
        expect(withDocuments.ticket_id).toBe(testTicketId);
        expect(withDocuments.documents).toHaveLength(1);
        expect(withDocuments.documents[0]).toMatchObject({
          document_id: publicDocumentId,
          document_name: 'Visible attachment',
          ticket_id: testTicketId,
          client_id: fixture.clientAId,
        });
        expect(JSON.stringify(withDocuments)).not.toContain('Internal attachment');
        expect(JSON.stringify(withDocuments)).not.toContain('Other ticket attachment');
        expect(JSON.stringify(withDocuments)).not.toContain('internal-email-secret@example.com');
        expect(JSON.stringify(withDocuments)).not.toContain(privateIdentity);
      });
    } finally {
      await tenantRows('document_associations', fixture.tenantId).whereIn('document_id', [publicDocumentId, privateDocumentId, otherTicketDocumentId]).del();
      await tenantRows('documents', fixture.tenantId).whereIn('document_id', [publicDocumentId, privateDocumentId, otherTicketDocumentId]).del();
      await tenantRows('tickets', fixture.tenantId).where({ ticket_id: testTicketId }).del();
    }
  });

  // FR-E7 / FR-E7b. The workspace grants used to be correlated EXISTS
  // subqueries; they are now id lists resolved by the context builder, so this
  // case pins the *semantics* of both rewritten predicates against a real
  // database: the colleague's open ticket about the hot desk and the hot desk
  // itself are visible, their closed history and a colleague's own laptop
  // are not.
  it('contact scope admits a shared workspace: its devices and their open tickets, nothing else', async () => {
    const colleagueId = uuidv4();
    const groupId = uuidv4();
    const workspaceAssetId = uuidv4();
    const colleagueAssetId = uuidv4();
    const added: string[] = [];
    try {
      await db('contacts').insert({
        tenant: fixture.tenantId, contact_name_id: colleagueId, client_id: fixture.clientAId,
        full_name: 'Workspace Colleague', email: `colleague-${colleagueId.slice(0, 8)}@example.com`,
      });
      await insertTestAssets(db, [
        {
          tenant: fixture.tenantId, asset_id: workspaceAssetId, client_id: fixture.clientAId,
          asset_type: 'workstation', asset_tag: `HD-${workspaceAssetId.slice(0, 8)}`, name: 'Hot Desk PC',
          status: 'active', contact_name_id: null,
        },
        {
          // Assigned to the colleague and in no workspace: never visible.
          tenant: fixture.tenantId, asset_id: colleagueAssetId, client_id: fixture.clientAId,
          asset_type: 'workstation', asset_tag: `CL-${colleagueAssetId.slice(0, 8)}`, name: 'Colleague Laptop',
          status: 'active', contact_name_id: colleagueId,
        },
      ]);
      await db('asset_groups').insert({
        tenant: fixture.tenantId, group_id: groupId, client_id: fixture.clientAId,
        name: 'Front desk', kind: 'shared_workspace',
      });
      await db('asset_group_members').insert({ tenant: fixture.tenantId, group_id: groupId, asset_id: workspaceAssetId });
      await db('asset_group_contacts').insert({
        tenant: fixture.tenantId, group_id: groupId, contact_name_id: fixture.contactAId, role: 'user',
      });

      for (const [title, closed] of [['Workspace Open Ticket', false], ['Workspace Closed Ticket', true]] as const) {
        const ticket = await db.transaction((trx) => TicketModel.createTicket({
          title, description: title, client_id: fixture.clientAId, contact_id: colleagueId,
          board_id: fixture.boardVisibleId, status_id: fixture.statusId,
          priority_id: fixture.priorityId, entered_by: fixture.internalUserId,
        }, fixture.tenantId, trx, {}, silentTicketCreation('test fixture')));
        added.push(ticket.ticket_id!);
        await db('asset_associations').insert({
          tenant: fixture.tenantId, asset_id: workspaceAssetId, entity_id: ticket.ticket_id,
          entity_type: 'ticket', relationship_type: 'affected', created_by: fixture.internalUserId,
        });
        if (closed) {
          await tenantRows('tickets', fixture.tenantId).where({ ticket_id: ticket.ticket_id })
            .update({ is_closed: true, closed_at: new Date().toISOString() });
        }
      }
      const [openTicketId, closedTicketId] = added;

      await tenantRows('client_portal_visibility_groups', fixture.tenantId)
        .where({ group_id: fixture.groupVisibleId })
        .update({ ticket_scope: 'contact', asset_scope: 'contact' });

      optimizedPathMocks.hasPermission.mockResolvedValue(true);
      optimizedPathMocks.tenant = fixture.tenantId;
      optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };
      const { getClientContactVisibilityContext } = await import('@alga-psa/authorization/portal/visibility.server');
      const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
      const portalAssets = await import('@alga-psa/client-portal/actions/client-portal-actions/client-assets');

      await runWithTenant(fixture.tenantId, async () => {
        // The resolver finds the memberships the predicates now match against.
        const visibility = await db.transaction((trx) =>
          getClientContactVisibilityContext(trx, fixture.tenantId, fixture.contactAId));
        expect([...(visibility.workspaceTicketIds ?? [])].sort()).toEqual([...added].sort());
        expect(visibility.workspaceAssetIds).toEqual([workspaceAssetId]);
        // Nothing resolves project membership, so projects stay narrowed.
        expect(visibility.workspaceProjectIds).toBeUndefined();

        const listed = (await portal.getClientTickets('__status_filter__:all') as any[]).map((ticket) => ticket.ticket_id);
        expect(listed).toContain(fixture.ticketVisibleId);
        expect(listed).toContain(openTicketId);
        // FR-E7b grants the open ticket only: the closed one is its requester's history.
        expect(listed).not.toContain(closedTicketId);
        expect(await portal.getClientTicketDetails(openTicketId)).toMatchObject({ ticket_id: openTicketId });
        expect(await portal.getClientTicketDetails(closedTicketId))
          .toMatchObject({ actionError: 'Ticket not found or access denied' });

        const devices = (await portalAssets.getClientAssets() as any[]).map((asset) => asset.asset_id);
        expect(devices).toContain(workspaceAssetId);
        expect(devices).not.toContain(colleagueAssetId);
      });
    } finally {
      await tenantRows('asset_associations', fixture.tenantId).whereIn('entity_id', added).del().catch(() => undefined);
      await tenantRows('tickets', fixture.tenantId).whereIn('ticket_id', added).del().catch(() => undefined);
      await tenantRows('asset_group_contacts', fixture.tenantId).where({ group_id: groupId }).del().catch(() => undefined);
      await tenantRows('asset_group_members', fixture.tenantId).where({ group_id: groupId }).del().catch(() => undefined);
      await tenantRows('asset_groups', fixture.tenantId).where({ group_id: groupId }).del().catch(() => undefined);
      await tenantRows('asset_tag_claims', fixture.tenantId).whereIn('owner_id', [workspaceAssetId, colleagueAssetId]).del().catch(() => undefined);
      await tenantRows('assets', fixture.tenantId).whereIn('asset_id', [workspaceAssetId, colleagueAssetId]).del().catch(() => undefined);
      await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: colleagueId }).del().catch(() => undefined);
      await tenantRows('client_portal_visibility_groups', fixture.tenantId)
        .where({ group_id: fixture.groupVisibleId })
        .update({ ticket_scope: 'client', asset_scope: 'client' });
    }
  });

  it('authorizes client ticket-resource actions against the visible ticket record inside the action transaction', async () => {
    const additionalAgentId = uuidv4();
    const newlyAddedAgentId = uuidv4();
    await db('users').insert({
      tenant: fixture.tenantId, user_id: additionalAgentId, username: `resource-agent-${additionalAgentId}`,
      hashed_password: 'not-used', email: `${additionalAgentId}@example.com`, user_type: 'internal', is_inactive: false,
    });
    await db('users').insert({
      tenant: fixture.tenantId, user_id: newlyAddedAgentId, username: `resource-agent-${newlyAddedAgentId}`,
      hashed_password: 'not-used', email: `${newlyAddedAgentId}@example.com`, user_type: 'internal', is_inactive: false,
    });
    await db('tickets').where({ tenant: fixture.tenantId, ticket_id: fixture.ticketVisibleId }).update({ assigned_to: fixture.internalUserId });
    await db('tickets').where({ tenant: fixture.tenantId, ticket_id: fixture.ticketHiddenBoardId }).update({ assigned_to: fixture.internalUserId });
    const [visibleAssignment] = await db('ticket_resources').insert({
      tenant: fixture.tenantId, ticket_id: fixture.ticketVisibleId, assigned_to: fixture.internalUserId,
      additional_user_id: additionalAgentId, role: 'support', assigned_at: new Date(),
    }).returning('assignment_id');
    const [hiddenAssignment] = await db('ticket_resources').insert({
      tenant: fixture.tenantId, ticket_id: fixture.ticketHiddenBoardId, assigned_to: fixture.internalUserId,
      additional_user_id: additionalAgentId, role: 'support', assigned_at: new Date(),
    }).returning('assignment_id');

    optimizedPathMocks.hasPermission.mockResolvedValue(true);
    optimizedPathMocks.tenant = fixture.tenantId;
    optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };
    const beforeHiddenTicket = await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketHiddenBoardId }).first();
    const beforeHiddenResources = await tenantRows('ticket_resources', fixture.tenantId).where({ ticket_id: fixture.ticketHiddenBoardId }).select('*');
    const beforeHiddenActivity = await tenantRows('ticket_audit_logs', fixture.tenantId).where({ ticket_id: fixture.ticketHiddenBoardId }).select('*');
    const emittedBefore = eventMocks.publishWorkflowEvent.mock.calls.length;

    await runWithTenant(fixture.tenantId, async () => {
      expect(await canAddAsAdditionalAgent(fixture.ticketVisibleId, newlyAddedAgentId)).toBe(true);
      expect(await getTicketResources(fixture.ticketVisibleId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ assignment_id: visibleAssignment.assignment_id }),
      ]));
      const added = await addTicketResource(fixture.ticketVisibleId, newlyAddedAgentId, 'support');
      expect(added).toMatchObject({ additional_user_id: newlyAddedAgentId, ticket_id: fixture.ticketVisibleId });
      expect(await removeTicketResource(visibleAssignment.assignment_id)).toBeUndefined();

      expect(await getTicketResources(fixture.ticketHiddenBoardId)).toMatchObject({ permissionError: expect.any(String) });
      expect(await canAddAsAdditionalAgent(fixture.ticketHiddenBoardId, additionalAgentId)).toBe(false);
      expect(await addTicketResource(fixture.ticketHiddenBoardId, additionalAgentId, 'support')).toMatchObject({ permissionError: expect.any(String) });
      expect(await removeTicketResource(hiddenAssignment.assignment_id)).toMatchObject({ permissionError: expect.any(String) });
    });

    expect(await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketHiddenBoardId }).first()).toMatchObject({
      assigned_to: beforeHiddenTicket.assigned_to,
    });
    expect(await tenantRows('ticket_resources', fixture.tenantId).where({ ticket_id: fixture.ticketHiddenBoardId }).select('*')).toEqual(beforeHiddenResources);
    expect(await tenantRows('ticket_audit_logs', fixture.tenantId).where({ ticket_id: fixture.ticketHiddenBoardId }).select('*')).toEqual(beforeHiddenActivity);
    expect(eventMocks.publishWorkflowEvent).toHaveBeenCalledTimes(emittedBefore + 1); // visible add only; denied add emits nothing
  });

  it('bulk due-date and priority updates enforce current portal record visibility', async () => {
    optimizedPathMocks.hasPermission.mockResolvedValue(true);
    optimizedPathMocks.tenant = fixture.tenantId;
    optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };

    const nextPriorityId = uuidv4();
    await db('priorities').insert({
      tenant: fixture.tenantId,
      priority_id: nextPriorityId,
      priority_name: 'Portal update target',
      created_by: fixture.internalUserId,
      order_number: 11,
    });

    let siblingContactId: string | undefined;
    let siblingTicketId: string | undefined;
    const dueDateBefore = new Date('2026-11-01T12:00:00.000Z');
    await tenantRows('tickets', fixture.tenantId)
      .where({ ticket_id: fixture.ticketClientBId })
      .update({ due_date: dueDateBefore });

    try {
      await runWithTenant(fixture.tenantId, async () => {
        const dueDateResult = await bulkUpdateTicketDueDate(
          [fixture.ticketVisibleId, fixture.ticketClientBId, fixture.ticketHiddenBoardId],
          '2026-11-20T12:00:00.000Z',
        );
        expect(dueDateResult.updatedIds).toEqual([fixture.ticketVisibleId]);
        expect(dueDateResult.failed.map((failure) => failure.ticketId).sort()).toEqual(
          [fixture.ticketClientBId, fixture.ticketHiddenBoardId].sort(),
        );

        const priorityResult = await bulkUpdateTicketPriority(
          [fixture.ticketVisibleId, fixture.ticketClientBId, fixture.ticketHiddenBoardId],
          nextPriorityId,
        );
        expect(priorityResult.updatedIds).toEqual([fixture.ticketVisibleId]);
        expect(priorityResult.failed.map((failure) => failure.ticketId).sort()).toEqual(
          [fixture.ticketClientBId, fixture.ticketHiddenBoardId].sort(),
        );
      });

      const visible = await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketVisibleId }).first();
      const crossClient = await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketClientBId }).first();
      const hiddenBoard = await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketHiddenBoardId }).first();
      expect(visible.due_date).toEqual(new Date('2026-11-20T12:00:00.000Z'));
      expect(visible.priority_id).toBe(nextPriorityId);
      expect(crossClient.due_date).toEqual(dueDateBefore);
      expect(crossClient.priority_id).toBe(fixture.priorityId);
      expect(hiddenBoard.due_date).toBeNull();
      expect(hiddenBoard.priority_id).toBe(fixture.priorityId);

      const forgedOptions = {
        systemActor: true,
        systemAuthorization: { source: 'auto_close' },
      } as any;
      await expect(bulkUpdateTicketDueDate(
        [fixture.ticketClientBId, fixture.ticketHiddenBoardId],
        '2026-11-24T12:00:00.000Z',
        forgedOptions,
      )).rejects.toThrow('Unsupported ticket update option');
      await expect(bulkUpdateTicketPriority(
        [fixture.ticketClientBId, fixture.ticketHiddenBoardId],
        nextPriorityId,
        forgedOptions,
      )).rejects.toThrow('Unsupported ticket update option');

      const deniedClient = await tenantRows('tickets', fixture.tenantId)
        .where({ ticket_id: fixture.ticketClientBId }).first();
      const deniedBoard = await tenantRows('tickets', fixture.tenantId)
        .where({ ticket_id: fixture.ticketHiddenBoardId }).first();
      expect(deniedClient.due_date).toEqual(dueDateBefore);
      expect(deniedClient.priority_id).toBe(fixture.priorityId);
      expect(deniedBoard.due_date).toBeNull();
      expect(deniedBoard.priority_id).toBe(fixture.priorityId);

      siblingContactId = uuidv4();
      await db('contacts').insert({
        tenant: fixture.tenantId,
        contact_name_id: siblingContactId,
        client_id: fixture.clientAId,
        full_name: 'Sibling contact',
        email: `sibling-${siblingContactId.slice(0, 8)}@example.com`,
      });
      const siblingTicket = await db.transaction((trx) => TicketModel.createTicket({
        title: 'Contact hidden ticket',
        description: 'Not visible to client A contact',
        client_id: fixture.clientAId,
        contact_id: siblingContactId,
        board_id: fixture.boardVisibleId,
        status_id: fixture.statusId,
        priority_id: fixture.priorityId,
        entered_by: fixture.internalUserId,
      }, fixture.tenantId, trx, {}, silentTicketCreation('test fixture')));
      siblingTicketId = siblingTicket.ticket_id!;
      await tenantRows('client_portal_visibility_groups', fixture.tenantId)
        .where({ group_id: fixture.groupVisibleId })
        .update({ ticket_scope: 'contact' });
      await runWithTenant(fixture.tenantId, async () => {
        const contactHiddenDueDate = await bulkUpdateTicketDueDate([siblingTicket.ticket_id!], '2026-11-22T12:00:00.000Z');
        const contactHiddenPriority = await bulkUpdateTicketPriority([siblingTicket.ticket_id!], nextPriorityId);
        expect(contactHiddenDueDate.updatedIds).toEqual([]);
        expect(contactHiddenDueDate.failed).toHaveLength(1);
        expect(contactHiddenPriority.updatedIds).toEqual([]);
        expect(contactHiddenPriority.failed).toHaveLength(1);
      });
      const contactHidden = await tenantRows('tickets', fixture.tenantId).where({ ticket_id: siblingTicket.ticket_id }).first();
      expect(contactHidden.due_date).toBeNull();
      expect(contactHidden.priority_id).toBe(fixture.priorityId);

      // A contact whose board grant is revoked loses access immediately, without
      // changing the caller's coarse RBAC grant.
      await tenantRows('client_portal_visibility_group_boards', fixture.tenantId)
        .where({ group_id: fixture.groupVisibleId, board_id: fixture.boardVisibleId })
        .del();
      await runWithTenant(fixture.tenantId, async () => {
        const revokedDueDate = await bulkUpdateTicketDueDate([fixture.ticketVisibleId], '2026-11-21T12:00:00.000Z');
        const revokedPriority = await bulkUpdateTicketPriority([fixture.ticketVisibleId], fixture.priorityId);
        expect(revokedDueDate.updatedIds).toEqual([]);
        expect(revokedDueDate.failed).toHaveLength(1);
        expect(revokedPriority.updatedIds).toEqual([]);
        expect(revokedPriority.failed).toHaveLength(1);
      });
      const afterRevocation = await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketVisibleId }).first();
      expect(afterRevocation.due_date).toEqual(new Date('2026-11-20T12:00:00.000Z'));
      expect(afterRevocation.priority_id).toBe(nextPriorityId);
    } finally {
      await tenantRows('client_portal_visibility_group_boards', fixture.tenantId)
        .insert({ tenant: fixture.tenantId, group_id: fixture.groupVisibleId, board_id: fixture.boardVisibleId })
        .onConflict(['tenant', 'group_id', 'board_id']).ignore();
      await tenantRows('client_portal_visibility_groups', fixture.tenantId)
        .where({ group_id: fixture.groupVisibleId }).update({ ticket_scope: 'client' });
      await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketVisibleId })
        .update({ due_date: null, priority_id: fixture.priorityId });
      await tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketClientBId })
        .update({ due_date: null });
      if (siblingTicketId) await tenantRows('tickets', fixture.tenantId).where({ ticket_id: siblingTicketId }).del();
      if (siblingContactId) await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: siblingContactId }).del();
      await tenantRows('priorities', fixture.tenantId).where({ priority_id: nextPriorityId }).del();
    }
  });

  it('executes contact/board predicates with both ticket aliases and matches kernel JS/SQL, including NULLs', async () => {
    const { applyTicketVisibilityFilter } = await import('@alga-psa/tickets/lib');
    const { compileRelationshipTemplateSql, evaluateRelationshipTemplate } = await import('@alga-psa/authorization/kernel');
    const { createTicketRelationshipSqlAdapter } = await import('@alga-psa/tickets/lib/ticketAuthorizationSql');
    const scope = { ticketScope: 'contact' as const, effectiveTicketScope: 'contact' as const, isClientAdmin: false, contactId: fixture.contactAId, clientId: fixture.clientAId, visibilityGroupIds: [fixture.groupVisibleId], visibleBoardIds: [fixture.boardVisibleId] };
    for (const alias of ['t', 'tickets']) {
      const query = db(alias === 't' ? 'tickets as t' : 'tickets').where({ [`${alias}.tenant`]: fixture.tenantId, [`${alias}.client_id`]: fixture.clientAId });
      applyTicketVisibilityFilter(query, scope, { boardColumn: `${alias}.board_id`, contactColumn: `${alias}.contact_name_id` });
      expect((await query.select(`${alias}.ticket_id`)).map((row) => row.ticket_id)).toEqual([fixture.ticketVisibleId]);
    }
    const subject = { tenant: fixture.tenantId, userId: fixture.clientUserAId, userType: 'client' as const };
    const rows = await tenantRows('tickets', fixture.tenantId);
    for (const effectiveTicketScope of ['client', 'contact'] as const) {
      const contactVisibility = { ...scope, effectiveTicketScope };
      const query = db('tickets as t').where({ 't.tenant': fixture.tenantId });
      compileRelationshipTemplateSql(query, 'contact_visibility', { subject, contactVisibility, adapter: createTicketRelationshipSqlAdapter(db, fixture.tenantId) });
      const sqlIds = (await query.select('t.ticket_id')).map((row) => row.ticket_id).sort();
      const jsIds = rows.filter((row) => evaluateRelationshipTemplate('contact_visibility', { subject, resource: { type: 'ticket', action: 'read' }, contactVisibility, record: { clientId: row.client_id, boardId: row.board_id, contactId: row.contact_name_id } })).map((row) => row.ticket_id).sort();
      expect(sqlIds).toEqual(jsIds);
      expect(evaluateRelationshipTemplate('contact_visibility', { subject, resource: { type: 'ticket', action: 'read' }, contactVisibility, record: { clientId: fixture.clientAId, boardId: fixture.boardVisibleId, contactId: null } })).toBe(effectiveTicketScope === 'client');
    }
    expect((await tenantRows('client_portal_visibility_groups', fixture.tenantId).first()).ticket_scope).toBe('client');
    await expect(tenantRows('client_portal_visibility_groups', fixture.tenantId).where({ group_id: fixture.groupVisibleId }).update({ ticket_scope: 'invalid' })).rejects.toThrow();
  });

  it('round-trips scope through both group action modules and preserves scope on legacy updates', async () => {
    optimizedPathMocks.hasPermission.mockResolvedValue(true);
    const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/visibilityGroupActions');
    const msp = await import('@alga-psa/clients/actions/contactGroupActions');
    const groupIds: string[] = [];
    optimizedPathMocks.tenant = fixture.tenantId;
    optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };
    await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId }).update({ is_client_admin: true });
    try {
      await runWithTenant(fixture.tenantId, async () => {
        const created = await portal.createClientPortalVisibilityGroup({ name: 'Contact scope', ticketScope: 'contact', boardIds: [fixture.boardVisibleId] });
        expect(created).toHaveProperty('group_id');
        const id = (created as { group_id: string }).group_id;
        groupIds.push(id);
        expect(await portal.getClientPortalVisibilityGroup(id)).toMatchObject({ ticket_scope: 'contact' });
        await portal.updateClientPortalVisibilityGroup(id, { name: 'Client scope', ticketScope: 'client', boardIds: [fixture.boardVisibleId] });
        expect(await portal.getClientPortalVisibilityGroup(id)).toMatchObject({ ticket_scope: 'client' });
        optimizedPathMocks.user = { user_id: fixture.internalUserId, user_type: 'internal', tenant: fixture.tenantId };
        const mspGroup = async () => {
          const list = await msp.listClientContactGroups(fixture.clientAId) as { groups: Array<{ group_id: string }> };
          return list.groups.find((group) => group.group_id === mspId);
        };
        const mspCreated = await msp.createClientContactGroup(fixture.clientAId, { name: 'MSP scope', limitsPortalVisibility: true, ticketScope: 'contact', boardIds: [fixture.boardVisibleId] });
        expect(mspCreated).toHaveProperty('group_id');
        const mspId = (mspCreated as { group_id: string }).group_id;
        groupIds.push(mspId);
        await msp.updateClientContactGroup(mspId, { name: 'Scope left alone', boardIds: [fixture.boardVisibleId] });
        expect(await mspGroup()).toMatchObject({ ticket_scope: 'contact', limits_portal_visibility: true });
        await msp.updateClientContactGroup(mspId, { name: 'Changed scope', ticketScope: 'client', boardIds: [fixture.boardVisibleId] });
        expect(await mspGroup()).toMatchObject({ ticket_scope: 'client' });
      });
    } finally {
      await tenantRows('client_portal_visibility_group_boards', fixture.tenantId).whereIn('group_id', groupIds).del();
      await tenantRows('client_portal_visibility_groups', fixture.tenantId).whereIn('group_id', groupIds).del();
      await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId }).update({ is_client_admin: false });
    }
  });

  it('list returns only same-client tickets on visible boards, with an accurate total', async () => {
    const service = createService();
    const result = await service.list({ page: 1, limit: 10 }, clientContext(fixture, clientA()));

    const titles = result.data.map((t: any) => t.title).sort();
    expect(titles).toEqual(['Visible Ticket']);
    expect(result.total).toBe(1);
  });

  it('search applies client and board scope', async () => {
    const service = createService();
    const result = await service.search(
      { query: 'Ticket', include_closed: true } as any,
      clientContext(fixture, clientA())
    );

    const titles = (result as any[]).map((t) => t.title).sort();
    expect(titles).toEqual(['Visible Ticket']);
  });

  it('never tells a portal caller which contact group a ticket is shared with', async () => {
    const service = createService();
    const portal = clientContext(fixture, clientA());
    const filters = { contact_group_id: fixture.groupVisibleId };
    const visible = tenantRows('tickets', fixture.tenantId).where({ ticket_id: fixture.ticketVisibleId });
    await visible.clone().update(filters);
    try {
      const listed = await service.list({ page: 1, limit: 10 }, portal);
      const found = await service.search({ query: 'Ticket', include_closed: true } as any, portal);
      const read = await service.getById(fixture.ticketVisibleId, portal);
      expect(listed.data).toHaveLength(1);
      const updated = await service.update(fixture.ticketVisibleId, { title: 'Visible Ticket' }, portal);
      for (const ticket of [...listed.data, ...(found as any[]), read, updated]) {
        expect(Object.keys(ticket as object).filter((key) => key.startsWith('contact_group'))).toEqual([]);
      }
      expect((await service.list({ page: 1, limit: 10, filters } as any, portal)).data).toEqual([]);
      const staff = { tenant: fixture.tenantId, userId: fixture.internalUserId, user: { user_id: fixture.internalUserId, user_type: 'internal', tenant: fixture.tenantId } } as any;
      expect((await service.list({ page: 1, limit: 10, filters } as any, staff)).data).toHaveLength(1);
    } finally {
      await visible.clone().update({ contact_group_id: null });
    }
  });

  it('getById returns null for a hidden-board ticket and a different-client ticket', async () => {
    const service = createService();
    const ctx = clientContext(fixture, clientA());

    const visible = await service.getById(fixture.ticketVisibleId, ctx);
    expect(visible).toBeTruthy();

    const hiddenBoard = await service.getById(fixture.ticketHiddenBoardId, ctx);
    expect(hiddenBoard).toBeNull();

    const otherClient = await service.getById(fixture.ticketClientBId, ctx);
    expect(otherClient).toBeNull();
  });

  it('list pagination total and page boundaries agree after client+board scope', async () => {
    // Seed an extra visible ticket so there are two rows to paginate.
    await db.transaction(async (trx) => {
      await TicketModel.createTicket(
        {
          title: 'Visible Ticket Two',
          description: 'Another visible ticket',
          client_id: fixture.clientAId,
          contact_id: fixture.contactAId,
          board_id: fixture.boardVisibleId,
          status_id: fixture.statusId,
          priority_id: fixture.priorityId,
          entered_by: fixture.internalUserId,
        },
        fixture.tenantId,
        trx, {}, silentTicketCreation('test fixture'),
      );
    });

    const service = createService();
    const ctx = clientContext(fixture, clientA());
    const page1 = await service.list({ page: 1, limit: 1 }, ctx);
    const page2 = await service.list({ page: 2, limit: 1 }, ctx);

    expect(page1.total).toBe(2);
    expect(page2.total).toBe(2);
    expect(page1.data).toHaveLength(1);
    expect(page2.data).toHaveLength(1);
    expect((page1.data[0] as any).title).not.toBe((page2.data[0] as any).title);

    // Clean up the extra ticket so later tests observe the stable 1-ticket set.
    await db('tickets')
      .where({ tenant: fixture.tenantId, title: 'Visible Ticket Two' })
      .del();
  });

  it('a client with no visibility group sees all its own boards but never another client', async () => {
    const noGroupTenantId = uuidv4();
    tenantsToCleanup.add(noGroupTenantId);
    await db('tenants').insert({
      tenant: noGroupTenantId,
      client_name: 'NoGroup Tenant',
      email: 'nogroup@example.com',
      product_code: 'psa',
    });
    const cId = uuidv4();
    const b1 = uuidv4();
    const b2 = uuidv4();
    const contactId = uuidv4();
    const userId = uuidv4();
    const statusId2 = uuidv4();
    const statusId2b = uuidv4();
    const priorityId2 = uuidv4();
    await db('clients').insert({ tenant: noGroupTenantId, client_id: cId, client_name: 'C', is_inactive: false });
    await db('boards').insert([
      { tenant: noGroupTenantId, board_id: b1, board_name: 'B1', is_default: true, is_inactive: false },
      { tenant: noGroupTenantId, board_id: b2, board_name: 'B2', is_default: false, is_inactive: false },
    ]);
    await db('contacts').insert({
      tenant: noGroupTenantId,
      contact_name_id: contactId,
      client_id: cId,
      full_name: 'NG Contact',
      email: 'ng@example.com',
    });
    await db('users').insert({
      tenant: noGroupTenantId,
      user_id: userId,
      username: 'ng-user',
      hashed_password: 'x',
      email: 'ng@example.com',
      user_type: 'client',
      is_inactive: false,
      contact_id: contactId,
    });
    await db('priorities').insert({
      tenant: noGroupTenantId,
      priority_id: priorityId2,
      priority_name: 'High',
      created_by: userId,
    });
    await db('statuses').insert([
      {
        tenant: noGroupTenantId,
        status_id: statusId2,
        board_id: b1,
        name: 'Open',
        status_type: 'ticket',
        is_closed: false,
        is_default: true,
        created_by: userId,
        order_number: 1,
      },
      {
        tenant: noGroupTenantId,
        status_id: statusId2b,
        board_id: b2,
        name: 'Open B2',
        status_type: 'ticket',
        is_closed: false,
        is_default: true,
        created_by: userId,
        order_number: 1,
      },
    ]);
    await db.transaction(async (trx) => {
      await TicketModel.createTicket(
        { title: 'NG-1', description: 'x', client_id: cId, contact_id: contactId, board_id: b1, status_id: statusId2, priority_id: priorityId2, entered_by: userId },
        noGroupTenantId,
        trx, {}, silentTicketCreation('test fixture'),
      );
      await TicketModel.createTicket(
        { title: 'NG-2', description: 'x', client_id: cId, contact_id: contactId, board_id: b2, status_id: statusId2b, priority_id: priorityId2, entered_by: userId },
        noGroupTenantId,
        trx, {}, silentTicketCreation('test fixture'),
      );
    });

    const service = createService();
    const result = await service.list(
      { page: 1, limit: 20 },
      {
        userId,
        tenant: noGroupTenantId,
        user: { user_id: userId, user_type: 'client', contact_id: contactId, clientId: cId, tenant: noGroupTenantId },
      }
    );

    expect(result.total).toBe(2);
    expect((result.data as any[]).map((t) => t.title).sort()).toEqual(['NG-1', 'NG-2']);
  });

  it('an empty visibility group returns zero tickets', async () => {
    const emptyGroupId = uuidv4();
    await db('client_portal_visibility_groups').insert({
      tenant: fixture.tenantId,
      group_id: emptyGroupId,
      client_id: fixture.clientAId,
      name: 'Empty group',
    });
    await setContactGroups(db, fixture.tenantId, fixture.contactAId, emptyGroupId);

    const service = createService();
    const result = await service.list({ page: 1, limit: 10 }, clientContext(fixture, clientA()));

    expect(result.total).toBe(0);
    expect(result.data).toHaveLength(0);

    // Restore the original group for subsequent tests.
    await setContactGroups(db, fixture.tenantId, fixture.contactAId, fixture.groupVisibleId);
  });

  it('a member of a group that does not limit the portal sees the same tickets as a contact with no group', async () => {
    const namedGroupId = uuidv4();
    const setGroups = (...groupIds: string[]) => setContactGroups(db, fixture.tenantId, fixture.contactAId, ...groupIds);
    const listIds = async () => ((await createService().list({ page: 1, limit: 50 }, clientContext(fixture, clientA()))).data as any[])
      .map((ticket) => ticket.ticket_id).sort();
    await db('client_portal_visibility_groups').insert({
      tenant: fixture.tenantId, group_id: namedGroupId, client_id: fixture.clientAId, name: 'Named only',
      ticket_scope: 'contact', limits_portal_visibility: false,
    });
    try {
      await setGroups();
      const withoutGroup = await listIds();
      expect(withoutGroup).toContain(fixture.ticketHiddenBoardId);
      await setGroups(namedGroupId);
      expect(await listIds()).toEqual(withoutGroup);
    } finally {
      await setGroups(fixture.groupVisibleId);
      await db('client_portal_visibility_groups').where({ tenant: fixture.tenantId, group_id: namedGroupId }).del();
    }
  });

  describe('a contact in several groups', () => {
    const extraGroups: string[] = [];
    const extraTickets: string[] = [];
    let siblingId: string;
    const siblingTickets = { visible: '', hidden: '' };

    type Group = { boards?: string[]; clientId?: string; ticket_scope?: string; asset_scope?: string; project_scope?: string; limits_portal_visibility?: boolean };
    const createGroup = async ({ boards = [], clientId = fixture.clientAId, ...row }: Group) => {
      const group_id = uuidv4();
      await db('client_portal_visibility_groups').insert({ tenant: fixture.tenantId, group_id, client_id: clientId, name: `Group ${group_id}`, ...row });
      if (boards.length) await db('client_portal_visibility_group_boards').insert(boards.map((board_id) => ({ tenant: fixture.tenantId, group_id, board_id })));
      extraGroups.push(group_id);
      return group_id;
    };
    const setGroups = async (...groups: Group[]) => {
      const ids: string[] = [];
      for (const group of groups) ids.push(await createGroup(group));
      await setContactGroups(db, fixture.tenantId, fixture.contactAId, ...ids);
      return ids;
    };
    const context = async () => {
      const { getClientContactVisibilityContext } = await import('@alga-psa/authorization/portal/visibility.server');
      return db.transaction((trx) => getClientContactVisibilityContext(trx, fixture.tenantId, fixture.contactAId));
    };
    /** Ids of client A's tickets the contact reads: REST list, REST detail and the in-memory twin must agree. */
    const visibleTickets = async () => {
      const { ticketMatchesVisibility } = await import('@alga-psa/authorization/portal/visibility');
      const ctx = clientContext(fixture, clientA());
      const service = createService();
      const listed = ((await service.list({ page: 1, limit: 50 }, ctx)).data as any[]).map((ticket) => ticket.ticket_id).sort();
      const scope = await context();
      const rows = await tenantRows('tickets', fixture.tenantId);
      expect(rows.filter((row) => ticketMatchesVisibility(
        { clientId: row.client_id, boardId: row.board_id, contactId: row.contact_name_id, contactGroupId: row.contact_group_id }, scope
      )).map((row) => row.ticket_id).sort()).toEqual(listed);
      for (const row of rows) expect(Boolean(await service.getById(row.ticket_id, ctx))).toBe(listed.includes(row.ticket_id));
      return listed;
    };

    beforeAll(async () => {
      siblingId = uuidv4();
      await db('contacts').insert({ tenant: fixture.tenantId, contact_name_id: siblingId, client_id: fixture.clientAId, full_name: 'Group sibling', email: 'group-sibling@example.com' });
      for (const [key, board_id, status_id] of [['visible', fixture.boardVisibleId, fixture.statusId], ['hidden', fixture.boardHiddenId, fixture.statusHiddenId]] as const) {
        const ticket = await db.transaction((trx) => TicketModel.createTicket({
          title: `Sibling ${key}`, description: key, client_id: fixture.clientAId, contact_id: siblingId, board_id, status_id,
          priority_id: fixture.priorityId, entered_by: fixture.internalUserId,
        }, fixture.tenantId, trx, {}, silentTicketCreation('test fixture')));
        siblingTickets[key] = ticket.ticket_id!;
        extraTickets.push(ticket.ticket_id!);
      }
    });

    afterEach(async () => {
      const groupIds = extraGroups.splice(0);
      await tenantRows('client_portal_visibility_group_boards', fixture.tenantId).whereIn('group_id', groupIds).del();
      await tenantRows('client_portal_visibility_groups', fixture.tenantId).whereIn('group_id', groupIds).del();
      await setContactGroups(db, fixture.tenantId, fixture.contactAId, fixture.groupVisibleId);
    });

    afterAll(async () => {
      for (const table of ['ticket_audit_logs', 'comments', 'comment_threads', 'tickets']) await tenantRows(table, fixture.tenantId).whereIn('ticket_id', extraTickets).del();
      await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: siblingId }).del();
    });

    const own = () => [fixture.ticketVisibleId, fixture.ticketHiddenBoardId];

    it('sees every ticket of one board and only its own on the other', async () => {
      await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'client' }, { boards: [fixture.boardHiddenId], ticket_scope: 'contact' });
      expect(await visibleTickets()).toEqual([...own(), siblingTickets.visible].sort());
      expect(await context()).toMatchObject({ effectiveTicketScope: 'contact', wholeClientBoardIds: [fixture.boardVisibleId] });
    });

    it('sees every ticket of a board that is in both groups', async () => {
      await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'client' }, { boards: [fixture.boardVisibleId, fixture.boardHiddenId], ticket_scope: 'contact' });
      expect(await visibleTickets()).toEqual([...own(), siblingTickets.visible].sort());
    });

    it('adds up the boards of groups with the same scope', async () => {
      await setGroups({ boards: [fixture.boardVisibleId] }, { boards: [fixture.boardHiddenId] });
      expect(await visibleTickets()).toEqual([...own(), siblingTickets.visible, siblingTickets.hidden].sort());
      await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' }, { boards: [fixture.boardHiddenId], ticket_scope: 'contact' });
      expect(await visibleTickets()).toEqual(own().sort());
    });

    it('is not widened by a limiting group without boards or by a group that does not limit', async () => {
      await setGroups({ boards: [fixture.boardVisibleId] }, { ticket_scope: 'contact' }, { limits_portal_visibility: false });
      expect(await visibleTickets()).toEqual([fixture.ticketVisibleId, siblingTickets.visible].sort());
    });

    it('ignores a membership in a group of another client', async () => {
      const [kept] = await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' }, { boards: [fixture.boardHiddenId], clientId: fixture.clientBId });
      expect(await visibleTickets()).toEqual([fixture.ticketVisibleId]);
      expect((await context()).visibilityGroupIds).toEqual([kept]);
    });

    it('takes the widest device and project scope', async () => {
      await setGroups({ asset_scope: 'contact', project_scope: 'contact' }, { asset_scope: 'client', project_scope: 'contact' });
      expect(await context()).toMatchObject({ effectiveAssetScope: 'client', effectiveProjectScope: 'contact' });
      await setGroups({ asset_scope: 'contact', project_scope: 'client' }, { asset_scope: 'contact', project_scope: 'contact' });
      expect(await context()).toMatchObject({ effectiveAssetScope: 'contact', effectiveProjectScope: 'client' });
    });

    it('gives a client admin every ticket of the boards of all groups', async () => {
      await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' }, { boards: [fixture.boardHiddenId], ticket_scope: 'contact' });
      const contact = tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId });
      await contact.clone().update({ is_client_admin: true });
      try {
        expect(await visibleTickets()).toEqual([...own(), siblingTickets.visible, siblingTickets.hidden].sort());
      } finally {
        await contact.clone().update({ is_client_admin: false });
      }
    });

    describe('on a ticket shared with a contact group', () => {
      const DENIED = { actionError: 'Ticket not found or access denied' };
      const share = (groupId: string | null, ...ticketIds: string[]) =>
        tenantRows('tickets', fixture.tenantId).whereIn('ticket_id', ticketIds).update({ contact_group_id: groupId });

      /** Every ticket surface a portal session has answers the same for every ticket of the tenant. */
      const readable = async () => {
        optimizedPathMocks.hasPermission.mockResolvedValue(true);
        optimizedPathMocks.tenant = fixture.tenantId;
        optimizedPathMocks.user = { ...clientA(), tenant: fixture.tenantId };
        const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
        const dashboard = await import('@alga-psa/client-portal/actions/client-portal-actions/dashboard');
        const optimized = await import('@alga-psa/tickets/actions/optimizedTicketActions');
        const bundles = await import('@alga-psa/authorization/bundles/service');
        const { canReadTicket, canWriteTicket } = await import('@alga-psa/authorization/portal/ticketAccess.server');
        const { assertAuthorizedAssociationTarget } = await import('@shared/lib/documentAssociationTargetAuthorization');
        const { default: User } = await import('@alga-psa/db/models/user');
        const expected = await visibleTickets();
        await runWithTenant(fixture.tenantId, async () => {
          const listed = await portal.getClientTickets('__status_filter__:all') as any[];
          expect(listed.map((ticket) => ticket.ticket_id).sort()).toEqual(expected);
          expect(await dashboard.getDashboardMetrics()).toMatchObject({ openTickets: expected.length });
          for (const { ticket_id } of await tenantRows('tickets', fixture.tenantId).select('ticket_id')) {
            const allowed = expected.includes(ticket_id);
            const details = await portal.getClientTicketDetails(ticket_id);
            expect(details).toMatchObject(allowed ? { ticket_id, can_interact: true } : DENIED);
            const documents = await portal.getClientTicketDocuments(ticket_id);
            if (allowed) expect(Array.isArray(documents)).toBe(true);
            else expect(documents).toMatchObject(DENIED);
            expect(await canReadTicket(db, fixture.tenantId, fixture.clientUserAId, ticket_id)).toBe(allowed);
            expect(await canWriteTicket(db, fixture.tenantId, fixture.clientUserAId, ticket_id)).toBe(allowed);
            // This path asks RBAC for the user's own roles, which the fixture does not create.
            const roles = vi.spyOn(User, 'getUserRolesWithPermissions').mockResolvedValue([{
              role_id: uuidv4(), role_name: 'Portal user', msp: false, client: true,
              permissions: ['read', 'update'].map((action) => ({ permission_id: uuidv4(), resource: 'ticket', action, msp: false, client: true })),
            }]);
            try {
              for (const action of ['read', 'update'] as const) {
                expect(Boolean(await db.transaction((trx) => assertAuthorizedAssociationTarget(
                  trx, fixture.tenantId, optimizedPathMocks.user, 'ticket', ticket_id, action,
                )))).toBe(allowed);
              }
            } finally {
              roles.mockRestore();
            }
          }
          const filters = { boardFilterState: 'all', statusId: '__status_filter__:all' } as any;
          const matching = async () => [...await optimized.getAllMatchingTicketIds(filters) as string[]].sort();
          expect(await matching()).toEqual(expected);
          // A redaction rule has no SQL form: the same rows must come out of the per-record path.
          const rules = vi.spyOn(bundles, 'resolveBundleNarrowingRulesForEvaluation').mockResolvedValue([
            { id: 'redact', resource: 'ticket', action: 'read', constraintKey: 'hide_sensitive_fields', redactedFields: [] },
          ]);
          try {
            expect(await matching()).toEqual(expected);
          } finally {
            rules.mockRestore();
          }
        });
        return expected;
      };

      afterEach(async () => {
        await share(null, fixture.ticketVisibleId, fixture.ticketHiddenBoardId, fixture.ticketClientBId, ...extraTickets);
      });

      it('a contact-scoped member reads, answers and closes it, and is told which group it is shared with', async () => {
        const [group] = await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' });
        expect(await readable()).toEqual([fixture.ticketVisibleId]);
        await share(group, siblingTickets.visible);
        expect(await readable()).toEqual([fixture.ticketVisibleId, siblingTickets.visible].sort());

        const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
        const note = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'From a member', styles: {} }] }]);
        const closedId = uuidv4();
        await db('statuses').insert({
          tenant: fixture.tenantId, status_id: closedId, board_id: fixture.boardVisibleId, name: 'Done', status_type: 'ticket',
          is_closed: true, is_default: false, created_by: fixture.internalUserId, order_number: 90,
        });
        try {
          await runWithTenant(fixture.tenantId, async () => {
            const name = `Group ${group}`;
            const listed = await portal.getClientTickets('__status_filter__:all') as any[];
            expect(listed.find((ticket) => ticket.ticket_id === siblingTickets.visible)).toMatchObject({ contact_group_name: name, shared_with_my_groups: true });
            expect(listed.find((ticket) => ticket.ticket_id === fixture.ticketVisibleId)).toMatchObject({ contact_group_name: null, shared_with_my_groups: false });
            expect(await portal.isInClientContactGroup()).toBe(true);

            expect(await portal.addClientTicketComment(siblingTickets.visible, note)).toBe(true);
            const details = await portal.getClientTicketDetails(siblingTickets.visible) as any;
            expect(details).toMatchObject({ contact_group_name: name, shared_with_my_groups: true });
            expect(details).not.toHaveProperty('contact_group_id');
            const [reply] = details.conversations.filter((comment: any) => comment.note?.includes('From a member'));
            expect(reply).toMatchObject({ portal_can_edit: true, portal_can_delete: true });

            expect(await portal.updateTicketStatus(siblingTickets.visible, closedId)).toBeUndefined();
          });
          expect(await tenantRows('tickets', fixture.tenantId).where({ ticket_id: siblingTickets.visible }).first())
            .toMatchObject({ is_closed: true, contact_name_id: siblingId, contact_group_id: group });
        } finally {
          await tenantRows('tickets', fixture.tenantId).where({ ticket_id: siblingTickets.visible })
            .update({ status_id: fixture.statusId, is_closed: false, closed_at: null, closed_by: null });
          await tenantRows('statuses', fixture.tenantId).where({ status_id: closedId }).del();
        }
      });

      it('sharing never overrides the board limits of the member or of the portal', async () => {
        const [, open] = await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' }, { limits_portal_visibility: false });
        await share(open, siblingTickets.visible, siblingTickets.hidden);
        expect(await readable()).toEqual([fixture.ticketVisibleId, siblingTickets.visible].sort());

        const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
        await runWithTenant(fixture.tenantId, async () => {
          expect(await portal.addClientTicketComment(siblingTickets.hidden, 'denied')).toMatchObject(DENIED);
          expect(await portal.updateTicketStatus(siblingTickets.hidden, fixture.statusHiddenId)).toMatchObject(DENIED);
        });

        const board = tenantRows('boards', fixture.tenantId).where({ board_id: fixture.boardVisibleId });
        await board.clone().update({ client_portal_visible: false });
        try {
          expect(await readable()).toEqual([]);
        } finally {
          await board.clone().update({ client_portal_visible: true });
        }
      });

      it('gives nothing to a contact outside the group, nor to the manager of a member', async () => {
        await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' });
        const group = await createGroup({ limits_portal_visibility: false });
        const reportId = uuidv4();
        await db('contacts').insert({
          tenant: fixture.tenantId, contact_name_id: reportId, client_id: fixture.clientAId, full_name: 'Report',
          email: 'group-report@example.com', manager_contact_id: fixture.contactAId,
        });
        try {
          await setContactGroups(db, fixture.tenantId, reportId, group);
          await share(group, siblingTickets.visible);
          expect(await readable()).toEqual([fixture.ticketVisibleId]);
          // The requester sees that the ticket is shared although the group is not theirs.
          await share(group, fixture.ticketVisibleId);
          const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
          await runWithTenant(fixture.tenantId, async () => {
            expect(await portal.getClientTicketDetails(fixture.ticketVisibleId))
              .toMatchObject({ contact_group_name: `Group ${group}`, shared_with_my_groups: false });
          });
        } finally {
          await setContactGroups(db, fixture.tenantId, reportId);
          await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: reportId }).del();
        }
      });

      it('ends on the next request when the membership or the group on the ticket goes', async () => {
        const [limiting, open] = await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' }, { limits_portal_visibility: false });
        const both = [fixture.ticketVisibleId, siblingTickets.visible].sort();
        await share(open, siblingTickets.visible);
        expect(await readable()).toEqual(both);
        await setContactGroups(db, fixture.tenantId, fixture.contactAId, limiting);
        expect(await readable()).toEqual([fixture.ticketVisibleId]);
        await setContactGroups(db, fixture.tenantId, fixture.contactAId, limiting, open);
        expect(await readable()).toEqual(both);
        await share(null, siblingTickets.visible);
        expect(await readable()).toEqual([fixture.ticketVisibleId]);
      });

      it('a membership row in a group of another client opens nothing, before or after a move', async () => {
        const [, foreign] = await setGroups(
          { boards: [fixture.boardVisibleId], ticket_scope: 'contact' },
          { clientId: fixture.clientBId, limits_portal_visibility: false },
        );
        await share(foreign, siblingTickets.visible, fixture.ticketClientBId);
        expect(await readable()).toEqual([fixture.ticketVisibleId]);

        // A row the move left behind: the old client's group no longer counts at the new client.
        const [old] = await setGroups({ boards: [fixture.boardVisibleId], ticket_scope: 'contact' });
        await share(old, siblingTickets.visible);
        // A ticket cannot keep a requester from another client, so the move drops them first.
        const requested = await tenantRows('tickets', fixture.tenantId)
          .where({ contact_name_id: fixture.contactAId }).pluck('ticket_id');
        await tenantRows('tickets', fixture.tenantId).whereIn('ticket_id', requested).update({ contact_name_id: null });
        await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId }).update({ client_id: fixture.clientBId });
        try {
          const { canReadTicket } = await import('@alga-psa/authorization/portal/ticketAccess.server');
          const portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
          await runWithTenant(fixture.tenantId, async () => {
            expect((await portal.getClientTickets('__status_filter__:all') as any[]).map((ticket) => ticket.ticket_id)).toEqual([fixture.ticketClientBId]);
            expect(await portal.getClientTicketDetails(siblingTickets.visible)).toMatchObject(DENIED);
            expect(await portal.isInClientContactGroup()).toBe(false);
          });
          expect(await canReadTicket(db, fixture.tenantId, fixture.clientUserAId, siblingTickets.visible)).toBe(false);
        } finally {
          await tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId }).update({ client_id: fixture.clientAId });
          await tenantRows('tickets', fixture.tenantId).whereIn('ticket_id', requested).update({ contact_name_id: fixture.contactAId });
        }
      });

      it('client scope and client admins see the same tickets shared or not', async () => {
        const other = await createGroup({ limits_portal_visibility: false });
        const contact = tenantRows('contacts', fixture.tenantId).where({ contact_name_id: fixture.contactAId });
        for (const [admin, ticket_scope] of [[false, 'client'], [true, 'contact']] as const) {
          await setGroups({ boards: [fixture.boardVisibleId], ticket_scope });
          await contact.clone().update({ is_client_admin: admin });
          try {
            const before = await readable();
            expect(before).toEqual([fixture.ticketVisibleId, siblingTickets.visible].sort());
            await share(other, siblingTickets.visible, siblingTickets.hidden);
            expect(await readable()).toEqual(before);
          } finally {
            await share(null, siblingTickets.visible, siblingTickets.hidden);
            await contact.clone().update({ is_client_admin: false });
          }
        }
      });
    });
  });

  it('a client context with an unresolvable or mismatched client scope fails closed', async () => {
    const service = createService();

    await expect(
      service.list(
        { page: 1, limit: 10 },
        {
          userId: fixture.clientUserAId,
          tenant: fixture.tenantId,
          user: { user_id: fixture.clientUserAId, user_type: 'client', tenant: fixture.tenantId },
        }
      )
    ).rejects.toThrow(/client scope is unavailable/);

    await expect(
      service.list(
        { page: 1, limit: 10 },
        {
          userId: fixture.clientUserAId,
          tenant: fixture.tenantId,
          user: {
            user_id: fixture.clientUserAId,
            user_type: 'client',
            contact_id: fixture.contactAId,
            clientId: fixture.clientBId,
            tenant: fixture.tenantId,
          },
        }
      )
    ).rejects.toThrow(/client scope mismatch/);
  });

  it('internal context returns the same tenant-scoped set as before', async () => {
    const service = createService();
    const result = await service.list(
      { page: 1, limit: 20 },
      internalContext(fixture, fixture.internalUserId)
    );

    const titles = (result.data as any[]).map((t) => t.title).sort();
    expect(titles).toEqual(['Hidden Board Ticket', 'Other Client Ticket', 'Visible Ticket']);
  });

  it('client-visible comments and documents only; internal threads and private docs are hidden', async () => {
    const publicThreadId = uuidv4();
    const internalThreadId = uuidv4();
    const docPublicId = uuidv4();
    const docPrivateId = uuidv4();
    const now = new Date().toISOString();

    await db('comment_threads').insert([
      {
        tenant: fixture.tenantId,
        thread_id: publicThreadId,
        ticket_id: fixture.ticketVisibleId,
        project_task_id: null,
        root_comment_id: uuidv4(),
        is_internal: false,
        reply_count: 1,
        last_activity_at: now,
        created_at: now,
        created_by: fixture.internalUserId,
      },
      {
        tenant: fixture.tenantId,
        thread_id: internalThreadId,
        ticket_id: fixture.ticketVisibleId,
        project_task_id: null,
        root_comment_id: uuidv4(),
        is_internal: true,
        reply_count: 1,
        last_activity_at: now,
        created_at: now,
        created_by: fixture.internalUserId,
      },
    ]);

    await db('comments').insert([
      {
        tenant: fixture.tenantId,
        comment_id: uuidv4(),
        thread_id: publicThreadId,
        ticket_id: fixture.ticketVisibleId,
        author_type: 'internal',
        note: 'Scheduled comment must not leak',
        is_internal: false,
        is_resolution: false,
        created_at: now,
        user_id: fixture.internalUserId,
        publish_state: 'scheduled',
        scheduled_publish_at: new Date(Date.now() + 60_000),
        scheduled_publish_tz: 'UTC',
      },
      {
        tenant: fixture.tenantId,
        comment_id: uuidv4(),
        thread_id: publicThreadId,
        ticket_id: fixture.ticketVisibleId,
        author_type: 'internal',
        note: 'Public comment',
        is_internal: false,
        is_resolution: false,
        created_at: now,
        user_id: fixture.internalUserId,
      },
      {
        tenant: fixture.tenantId,
        comment_id: uuidv4(),
        thread_id: internalThreadId,
        ticket_id: fixture.ticketVisibleId,
        author_type: 'internal',
        note: 'Internal comment',
        is_internal: true,
        is_resolution: false,
        created_at: now,
        user_id: fixture.internalUserId,
      },
    ]);

    await db('documents').insert([
      {
        tenant: fixture.tenantId,
        document_id: docPublicId,
        document_name: 'public.pdf',
        user_id: fixture.internalUserId,
        order_number: 0,
        created_by: fixture.internalUserId,
        is_client_visible: true,
      },
      {
        tenant: fixture.tenantId,
        document_id: docPrivateId,
        document_name: 'private.pdf',
        user_id: fixture.internalUserId,
        order_number: 0,
        created_by: fixture.internalUserId,
        is_client_visible: false,
      },
    ]);

    await db('document_associations').insert([
      { association_id: uuidv4(), document_id: docPublicId, entity_id: fixture.ticketVisibleId, entity_type: 'ticket', tenant: fixture.tenantId },
      { association_id: uuidv4(), document_id: docPrivateId, entity_id: fixture.ticketVisibleId, entity_type: 'ticket', tenant: fixture.tenantId },
    ]);

    const service = createService();
    const ctx = clientContext(fixture, clientA());

    const comments = await service.getTicketComments(fixture.ticketVisibleId, ctx, {});
    expect((comments as any[]).map((c) => c.note)).toContain('Public comment');
    expect((comments as any[]).map((c) => c.note)).not.toContain('Scheduled comment must not leak');

    const documents = await service.getTicketDocuments(fixture.ticketVisibleId, ctx);
    expect((documents as any[]).map((d) => d.document_name)).toEqual(['public.pdf']);
  });

  it('publishes an overdue comment once and re-drives a crash between transition and dispatch', async () => {
    const commentId = uuidv4();
    const threadId = uuidv4();
    await db('comment_threads').insert({
      tenant: fixture.tenantId, thread_id: threadId, ticket_id: fixture.ticketVisibleId,
      root_comment_id: commentId, is_internal: false, created_at: new Date(),
    });
    await db('comments').insert({
      tenant: fixture.tenantId, comment_id: commentId, thread_id: threadId,
      ticket_id: fixture.ticketVisibleId, user_id: fixture.internalUserId,
      author_type: 'internal', note: 'Release me once', is_internal: false,
      is_resolution: false, publish_state: 'scheduled',
      scheduled_publish_at: new Date(Date.now() - 1_000), scheduled_publish_tz: 'UTC',
    });

    eventMocks.publishEvent.mockClear();
    let failCommentDispatch = true;
    eventMocks.publishEvent.mockImplementation(async (event: any) => {
      if (event.eventType === 'TICKET_COMMENT_ADDED' && failCommentDispatch) {
        failCommentDispatch = false;
        throw new Error('simulated dispatch crash');
      }
    });
    await expect(publishScheduledCommentHandler({ tenantId: fixture.tenantId, ticketId: fixture.ticketVisibleId, commentId }))
      .rejects.toThrow('simulated dispatch crash');
    let row = await db('comments').where({ tenant: fixture.tenantId, comment_id: commentId }).first();
    expect(row.publish_state).toBe('published');
    expect(row.scheduled_publish_dispatched_at).toBeNull();

    eventMocks.publishEvent.mockResolvedValue(undefined);
    await publishScheduledCommentHandler({ tenantId: fixture.tenantId, ticketId: fixture.ticketVisibleId, commentId });
    await publishScheduledCommentHandler({ tenantId: fixture.tenantId, ticketId: fixture.ticketVisibleId, commentId });
    row = await db('comments').where({ tenant: fixture.tenantId, comment_id: commentId }).first();
    expect(row.scheduled_publish_dispatched_at).not.toBeNull();
    expect(eventMocks.publishEvent.mock.calls.filter(([event]) => event.eventType === 'TICKET_COMMENT_ADDED')).toHaveLength(2);
    expect(eventMocks.publishEvent.mock.calls.filter(([event]) => event.eventType === 'TICKET_COMMENT_ADDED').map(([, options]) => options.eventId))
      .toEqual([row.scheduled_publish_event_id, row.scheduled_publish_event_id]);

    const service = createService();
    const comments = await service.getTicketComments(fixture.ticketVisibleId, clientContext(fixture, clientA()), {});
    expect((comments as any[]).map((comment) => comment.note)).toContain('Release me once');
    const activities = await db('ticket_audit_logs').where({ tenant: fixture.tenantId, entity_id: commentId, event_type: 'TICKET_COMMENT_PUBLISHED' });
    expect(activities).toHaveLength(1);
  });

  it('persists an optimized MSP schedule and defers all public-comment side effects until publication', async () => {
    const publishAt = new Date(Date.now() + 3_600_000);
    const scheduledJobId = uuidv4();
    const before = await db('tickets')
      .where({ tenant: fixture.tenantId, ticket_id: fixture.ticketVisibleId })
      .first('response_state', 'status_id');

    optimizedPathMocks.user = {
      user_id: fixture.internalUserId,
      user_type: 'internal',
      first_name: 'Internal',
      last_name: 'User',
    };
    optimizedPathMocks.tenant = fixture.tenantId;
    optimizedPathMocks.scheduleJobAt.mockResolvedValue({ jobId: scheduledJobId });
    optimizedPathMocks.hasPermission.mockResolvedValue(true);
    optimizedPathMocks.maybeReopenBundleMasterFromChildReply.mockClear();
    eventMocks.publishEvent.mockClear();
    eventMocks.publishWorkflowEvent.mockClear();

    const result = await addTicketCommentWithCache(
      fixture.ticketVisibleId,
      JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Publish later', styles: {} }] }]),
      false,
      true,
      true,
      undefined,
      { publishAt: publishAt.toISOString(), timeZone: 'America/New_York' },
    );

    expect(result).toHaveProperty('comment_id');
    const comment = await db('comments')
      .where({ tenant: fixture.tenantId, comment_id: (result as any).comment_id })
      .first();
    expect(comment).toMatchObject({
      publish_state: 'scheduled',
      scheduled_publish_tz: 'America/New_York',
      schedule_job_id: scheduledJobId,
      is_internal: false,
      is_resolution: true,
    });
    expect(new Date(comment.scheduled_publish_at).toISOString()).toBe(publishAt.toISOString());
    expect(comment.metadata?.closes_ticket).toBeUndefined();
    expect(optimizedPathMocks.scheduleJobAt).toHaveBeenCalledWith(
      'publish-scheduled-comment',
      { tenantId: fixture.tenantId, ticketId: fixture.ticketVisibleId, commentId: comment.comment_id },
      publishAt,
      expect.objectContaining({ singletonKey: `publish-comment:${comment.comment_id}` }),
    );
    expect(eventMocks.publishEvent).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'TICKET_COMMENT_ADDED' }));
    expect(eventMocks.publishWorkflowEvent).not.toHaveBeenCalled();
    expect(optimizedPathMocks.maybeReopenBundleMasterFromChildReply).not.toHaveBeenCalled();

    const after = await db('tickets')
      .where({ tenant: fixture.tenantId, ticket_id: fixture.ticketVisibleId })
      .first('response_state', 'status_id');
    expect(after).toEqual(before);
    expect(await db('ticket_bundle_mirrors').where({ tenant: fixture.tenantId, source_comment_id: comment.comment_id })).toEqual([]);
  });

  it('does not reopen a bundle master when the non-optimized createComment path schedules a public comment', async () => {
    const scheduledJobId = uuidv4();
    optimizedPathMocks.user = { user_id: fixture.internalUserId, user_type: 'internal' };
    optimizedPathMocks.tenant = fixture.tenantId;
    // createComment requires ticket:update before it touches the database.
    optimizedPathMocks.hasPermission.mockResolvedValue(true);
    optimizedPathMocks.scheduleJobAt.mockResolvedValue({ jobId: scheduledJobId });
    optimizedPathMocks.maybeReopenBundleMasterFromChildReply.mockClear();

    const commentId = await createComment({
      ticket_id: fixture.ticketVisibleId,
      user_id: fixture.internalUserId,
      author_type: 'internal',
      note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Also publish later', styles: {} }] }]),
      is_internal: false,
      is_resolution: false,
      scheduled_publish_at: new Date(Date.now() + 3_600_000).toISOString(),
      scheduled_publish_tz: 'UTC',
    } as any);

    expect(typeof commentId).toBe('string');
    expect(optimizedPathMocks.maybeReopenBundleMasterFromChildReply).not.toHaveBeenCalled();
    expect(await db('comments').where({ tenant: fixture.tenantId, comment_id: commentId }).first('publish_state'))
      .toMatchObject({ publish_state: 'scheduled' });
  });
});

describe('client-owned API-key exploit chain (DB-backed)', () => {
  let fixture: AbacFixture;

  beforeAll(async () => {
    // Reuses the module-level DB bootstrapped by the ABAC suite above. Do NOT
    // drop/recreate it here — that would terminate the earlier suite's live
    // connection mid-run.
    if (!db) {
      wireLocalTestDbEnv();
      db = await createTestDbConnection({ runSeeds: false });
    }
    fixture = await createFixture();
  }, 300000);

  afterAll(async () => {
    for (const tenantId of tenantsToCleanup) {
      await cleanupTenant(tenantId);
    }
    tenantsToCleanup.clear();
  }, 60000);

  it('an historical active client-owned key is rejected by both validators, deactivated, and never records use', async () => {
    const { createHash } = await import('node:crypto');
    const plaintext = 'historically-issued-client-key';
    const hashed = createHash('sha256').update(plaintext).digest('hex');

    await db('api_keys').insert({
      tenant: fixture.tenantId,
      api_key_id: uuidv4(),
      api_key: hashed,
      user_id: fixture.clientUserAId,
      active: true,
      purpose: 'general',
      last_used_at: null,
      usage_count: 0,
    });

    // With x-tenant-id.
    const tenantPath = await ApiKeyServiceForApi.validateApiKeyForTenant(plaintext, fixture.tenantId);
    expect(tenantPath).toBeNull();

    const keyAfterTenantPath = await db('api_keys')
      .where({ tenant: fixture.tenantId, api_key: hashed })
      .first();
    expect(keyAfterTenantPath.active).toBe(false);
    expect(keyAfterTenantPath.last_used_at).toBeNull();

    // Without x-tenant-id (tenant discovery).
    const anyTenantPath = await ApiKeyServiceForApi.validateApiKeyAnyTenant(plaintext);
    expect(anyTenantPath).toBeNull();
    expect(keyAfterTenantPath.usage_count).toBe(0);
  });

  it('a client-owned mobile_session key is equally invalid', async () => {
    const { createHash } = await import('node:crypto');
    const plaintext = 'client-mobile-session-key';
    const hashed = createHash('sha256').update(plaintext).digest('hex');

    await db('api_keys').insert({
      tenant: fixture.tenantId,
      api_key_id: uuidv4(),
      api_key: hashed,
      user_id: fixture.clientUserAId,
      active: true,
      purpose: 'mobile_session',
      last_used_at: null,
      usage_count: 0,
    });

    await expect(ApiKeyServiceForApi.validateApiKeyForTenant(plaintext, fixture.tenantId)).resolves.toBeNull();

    const row = await db('api_keys').where({ tenant: fixture.tenantId, api_key: hashed }).first();
    expect(row.active).toBe(false);
    expect(row.last_used_at).toBeNull();
  });

  it('an internal key still authenticates through both validators', async () => {
    const { createHash } = await import('node:crypto');
    const plaintext = 'internal-key-still-works';
    const hashed = createHash('sha256').update(plaintext).digest('hex');

    await db('api_keys').insert({
      tenant: fixture.tenantId,
      api_key_id: uuidv4(),
      api_key: hashed,
      user_id: fixture.internalUserId,
      active: true,
      purpose: 'general',
      last_used_at: null,
      usage_count: 0,
    });

    const tenantPath = await ApiKeyServiceForApi.validateApiKeyForTenant(plaintext, fixture.tenantId);
    expect(tenantPath).not.toBeNull();
    expect(tenantPath?.user_id).toBe(fixture.internalUserId);
  });
});
