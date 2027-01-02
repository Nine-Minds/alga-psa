import { beforeEach, describe, expect, it, vi } from 'vitest';
import knex from 'knex';

// Static import keeps the (expensive) ticketActions module evaluation in the
// collection phase instead of counting against the 5s timeout of whichever
// test happens to run first. vi.mock factories below are hoisted above this
// import by vitest.
import { getTicketById, getTicketsForList, updateTicket, bulkUpdateTicketStatus } from './ticketActions';
import { summarizeTicketActivityHistory, countAuthorizedTicketChanges } from '../lib/ticketChangeCounts';
import { TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_ENTITY, TICKET_ACTIVITY_EVENT, TICKET_ACTIVITY_SOURCE } from '@alga-psa/shared/lib/ticketActivity';

let currentUser: any;
let currentBundleRules: Array<Record<string, unknown>> = [];

const hasPermissionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();
const getClientContactVisibilityContextMock = vi.fn();
vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', () => ({
  publishTicketTransitionsAfterCommit: vi.fn(async () => []),
}));

vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({
  resolveSeatAssigneeAudience: vi.fn(async () => null),
  restrictToSeatAudience: vi.fn((query: unknown) => query),
  assertActorMayAssign: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  withOptionalAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
  getCurrentUser: vi.fn(async () => null),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  // Seat work state settles only when a write moves the ticket's client/board; these tests never do.
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
  tenantDb:(conn: any) => ({
    table: (table: string) => conn(table),
    subquery: (table: string) => conn(table),
    tenantJoin: (query: any) => query.join?.() ?? query,
    unscoped: (table: string) => conn(table),
    scoped: (table: string) => ({ builder: conn(table) }),
  }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('../models/ticket', () => ({
  default: class Ticket {},
}));

vi.mock('@alga-psa/auth/actions', () => ({
  getTicketAttributes: vi.fn(),
}));

vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({
  deleteEntityTags: vi.fn(),
}));

vi.mock('@alga-psa/validation', () => ({
  validateData: (_schema: unknown, value: unknown) => value,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: () => ({
    publish: vi.fn(),
  }),
}));

vi.mock('@alga-psa/event-bus/events', () => ({
  TicketCreatedEvent: class {},
  TicketUpdatedEvent: class {},
  TicketClosedEvent: class {},
  TicketResponseStateChangedEvent: class {},
}));

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: {},
}));

vi.mock('@alga-psa/shared/services/tickets/ticketModelEventPublisher', () => ({
  TicketModelEventPublisher: class {},
}));

vi.mock('../lib/adapters/TicketModelAnalyticsTracker', () => ({
  TicketModelAnalyticsTracker: class {},
}));

vi.mock('@alga-psa/tickets/lib/itilUtils', () => ({
  calculateItilPriority: vi.fn(),
}));

vi.mock('../lib/workflowTicketTransitionEvents', () => ({
  buildTicketTransitionWorkflowEvents: vi.fn(() => []),
}));

vi.mock('../lib/workflowTicketCommunicationEvents', () => ({
  buildTicketCommunicationWorkflowEvents: vi.fn(() => []),
}));

vi.mock('@alga-psa/shared/services/tickets/ticketSlaStageEvents', () => ({
  buildTicketResolutionSlaStageCompletionEvent: vi.fn(() => null),
  buildTicketResolutionSlaStageEnteredEvent: vi.fn(() => null),
}));

vi.mock('../lib/clientPortalVisibility.server', () => ({
  getClientContactVisibilityContext: (...args: any[]) => getClientContactVisibilityContextMock(...args),
}));
vi.mock('@alga-psa/authorization/portal/visibility.server', () => ({
  getClientContactVisibilityContext: (...args: any[]) => getClientContactVisibilityContextMock(...args),
}));

vi.mock('@alga-psa/authorization/bundles/service', async original => ({
  ...await original<typeof import('@alga-psa/authorization/bundles/service')>(),
  resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => currentBundleRules),
  loadAuthorizationEvaluationSnapshot: vi.fn(async () => ({
    roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [], rules: currentBundleRules,
  })),
  bundleNarrowingRuleFromRow: (rule: unknown) => rule,
}));


function makeTicket(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: 'ticket-1',
    ticket_number: 'T-1001',
    title: 'Ticket Title',
    board_id: 'board-1',
    client_id: 'client-1',
    status_id: 'status-1',
    priority_id: 1,
    entered_by: 'creator-1',
    assigned_to: null,
    entered_at: '2026-02-09T00:00:00.000Z',
    updated_at: '2026-02-09T00:00:00.000Z',
    closed_at: null,
    attributes: {},
    status_name: 'Open',
    is_closed: false,
    board_name: 'Service Board',
    assigned_to_first_name: null,
    assigned_to_last_name: null,
    contact_name: null,
    client_name: 'Client A',
    source: null,
    email_metadata: null,
    entered_by_user_type: 'internal',
    ...overrides,
  };
}

function buildTrx(params: {
  listTickets: Record<string, unknown>[];
  detailTicketsById: Record<string, Record<string, unknown>>;
  originQuery?: any;
  searchQueries?: any[];
}) {
  const trx = ((table: string) => {
    if (table === 'external_entity_links as origin') return params.originQuery;
    if (table === 'tickets as t') {
      const whereClauses: Array<Record<string, unknown>> = [];
      const queryBuilder: any = {
        select: vi.fn().mockReturnThis(),
        leftJoin: vi.fn().mockReturnThis(),
        where: vi.fn((...args: any[]) => {
          if (typeof args[0] === 'function') {
            args[0].call(queryBuilder);
          } else if (args.length > 0 && args[0] && typeof args[0] === 'object') {
            whereClauses.push(args[0]);
          } else if (args.length >= 2 && typeof args[0] === 'string') {
            whereClauses.push({ [args[0]]: args[1] });
          }
          return queryBuilder;
        }),
        orWhere: vi.fn().mockReturnThis(),
        orWhereExists: vi.fn((query: any) => { params.searchQueries?.push(query); return queryBuilder; }),
        andWhere: vi.fn().mockReturnThis(),
        whereIn: vi.fn().mockReturnThis(),
        whereNull: vi.fn().mockReturnThis(),
        whereExists: vi.fn().mockReturnThis(),
        modify: vi.fn((callback: (qb: any) => void) => {
          callback(queryBuilder);
          return queryBuilder;
        }),
        orderByRaw: vi.fn().mockReturnThis(),
        orderBy: vi.fn((column: string) => {
          if (column === 't.ticket_id') {
            return Promise.resolve(params.listTickets);
          }
          return queryBuilder;
        }),
        first: vi.fn(async () => {
          const ticketId = whereClauses
            .find((clause) => typeof clause['t.ticket_id'] === 'string')?.['t.ticket_id'] as string | undefined;

          if (!ticketId) {
            return undefined;
          }

          return params.detailTicketsById[ticketId];
        }),
      };

      return queryBuilder;
    }

    if (table === 'user_client_portfolios') {
      return { where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ select: vi.fn().mockResolvedValue([]) }) }) };
    }

    if (table === 'user_roles' || table === 'team_members') {
      return {
        where: vi.fn().mockReturnValue({
          select: vi.fn().mockResolvedValue([]),
        }),
      };
    }

    if (table === 'statuses') {
      const builder: any = {
        select: vi.fn(() => builder),
        whereRaw: vi.fn(() => builder),
        andWhereRaw: vi.fn(() => builder),
        andWhere: vi.fn(() => builder),
      };
      return builder;
    }

    if (table === 'users') {
      // Agent directory: `.select(...).where(...).orderBy(...)`; authorization subject lookup:
      // `.where({ reports_to }).select('user_id')`.
      const builder: any = {
        select: vi.fn(() => builder),
        where: vi.fn(() => builder),
        orderBy: vi.fn().mockResolvedValue([]),
        then: (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject),
      };
      return builder;
    }

    if (table === 'statuses') {
      const builder: any = {
        select: vi.fn(() => builder),
        whereRaw: vi.fn(() => builder),
        andWhereRaw: vi.fn(() => builder),
        andWhere: vi.fn(() => builder),
      };
      return builder;
    }

    if (table === 'ticket_resources') {
      // Chainable + awaitable builder: supports the legacy `await trx(...).where(...)`
      // shape and the newer `.where().whereIn().whereNotNull().select()` chain.
      const builder: any = {
        where: vi.fn(() => builder),
        whereIn: vi.fn(() => builder),
        whereNotNull: vi.fn(() => builder),
        select: vi.fn(async () => []),
        then: (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject),
      };
      return builder;
    }

    throw new Error(`Unexpected table: ${table}`);
  }) as any;
  trx.raw = vi.fn((value: string) => value);
  return trx;
}

describe('ticket authorization narrowing for migrated list/detail paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentBundleRules = [];
    currentUser = {
      user_id: 'internal-user-1',
      user_type: 'internal',
      tenant: 'tenant-1',
      roles: [],
    };
    createTenantKnexMock.mockResolvedValue({
      knex: {
        raw: vi.fn((value: string) => value),
      } as any,
    });
    hasPermissionMock.mockResolvedValue(true);
    getClientContactVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-allow'],
    });
  });

  it('searches public source numbers through a correlated tenant-scoped origin subquery', async () => {
    const sqlDb = knex({ client: 'pg' });
    const searchQueries: any[] = [];
    const trx = buildTrx({ listTickets: [], detailTicketsById: {}, searchQueries,
      originQuery: sqlDb('external_entity_links as origin').where('origin.tenant', 'tenant-1'),
    });
    withTransactionMock.mockImplementation(async (_db: unknown, callback: any) => callback(trx));
    try {
      await getTicketsForList({ boardFilterState: 'all', searchQuery: 'OLD-10421' } as any);
      expect(searchQueries).toHaveLength(1);
      const { sql, bindings } = searchQueries[0].toSQL();
      expect(sql).toContain('origin.tenant = t.tenant');
      expect(sql).toContain('origin.entity_id = t.ticket_id');
      expect(sql).toContain('"origin"."portal_visible" = ?');
      expect(sql).toContain('"origin"."external_id" ilike ?');
      expect(bindings).toEqual(['tenant-1', 'ticket', 'origin', true, '%OLD-10421%']);
    } finally { await sqlDb.destroy(); }
  });

  it.each(['external_links.external_id', 'external_entity_links', 'ticket_number'])(
    'never searches origin IDs hidden by %s', async (field) => {
      currentBundleRules = [{ resource: 'ticket', action: 'read', constraintKey: 'hide_sensitive_fields', redactedFields: [field] }];
      const searchQueries: any[] = [];
      const trx = buildTrx({ listTickets: [], detailTicketsById: {}, searchQueries });
      withTransactionMock.mockImplementation(async (_db: unknown, callback: any) => callback(trx));
      await getTicketsForList({ boardFilterState: 'all', searchQuery: 'OLD-10421' } as any);
      expect(searchQueries).toEqual([]);
    },
  );

  it('preserves client board narrowing semantics on list/detail ticket reads', async () => {
    currentUser = {
      user_id: 'client-user-1',
      user_type: 'client',
      tenant: 'tenant-1',
      clientId: 'client-1',
      contact_id: 'contact-1',
      roles: [],
    };

    const allowedTicket = makeTicket({ ticket_id: 'ticket-allow', board_id: 'board-allow', client_id: 'client-1' });
    const deniedBoardTicket = makeTicket({ ticket_id: 'ticket-deny-board', board_id: 'board-deny', client_id: 'client-1' });

    withTransactionMock.mockImplementation(
      async (_db: unknown, callback: (trx: unknown) => Promise<unknown>) =>
        callback(
          buildTrx({
            listTickets: [allowedTicket, deniedBoardTicket],
            detailTicketsById: {
              'ticket-allow': allowedTicket,
              'ticket-deny-board': deniedBoardTicket,
            },
          })
        )
    );

    const tickets = await getTicketsForList({ boardFilterState: 'all' } as any);
    expect(tickets.map((ticket) => ticket.ticket_id)).toEqual(['ticket-allow']);

    await expect(getTicketById('ticket-deny-board')).resolves.toEqual({
      permissionError: 'Permission denied: Cannot view ticket',
    });
    const allowed = await getTicketById('ticket-allow');
    expect(allowed.ticket_id).toBe('ticket-allow');
  });

  it('honors bundle selected-client and selected-board restrictions on list/detail reads', async () => {
    currentBundleRules = [
      {
        id: 'rule-client',
        resource: 'ticket',
        action: 'read',
        templateKey: 'selected_clients',
        selectedClientIds: ['client-allow'],
      },
      {
        id: 'rule-board',
        resource: 'ticket',
        action: 'read',
        templateKey: 'selected_boards',
        selectedBoardIds: ['board-allow'],
      },
    ];

    const allowedTicket = makeTicket({ ticket_id: 'ticket-allow', board_id: 'board-allow', client_id: 'client-allow' });
    const deniedClientTicket = makeTicket({ ticket_id: 'ticket-deny-client', board_id: 'board-allow', client_id: 'client-deny' });
    const deniedBoardTicket = makeTicket({ ticket_id: 'ticket-deny-board', board_id: 'board-deny', client_id: 'client-allow' });

    withTransactionMock.mockImplementation(
      async (_db: unknown, callback: (trx: unknown) => Promise<unknown>) =>
        callback(
          buildTrx({
            listTickets: [allowedTicket, deniedClientTicket, deniedBoardTicket],
            detailTicketsById: {
              'ticket-allow': allowedTicket,
              'ticket-deny-client': deniedClientTicket,
              'ticket-deny-board': deniedBoardTicket,
            },
          })
        )
    );

    const tickets = await getTicketsForList({ boardFilterState: 'all' } as any);
    expect(tickets.map((ticket) => ticket.ticket_id)).toEqual(['ticket-allow']);

    await expect(getTicketById('ticket-deny-client')).resolves.toEqual({
      permissionError: 'Permission denied: Cannot view ticket',
    });
    await expect(getTicketById('ticket-deny-board')).resolves.toEqual({
      permissionError: 'Permission denied: Cannot view ticket',
    });
    const allowed = await getTicketById('ticket-allow');
    expect(allowed.ticket_id).toBe('ticket-allow');
  });

  it('maintains parity between migrated ticket UI list scope and API read scope for the same context', async () => {
    currentBundleRules = [
      {
        id: 'rule-client',
        resource: 'ticket',
        action: 'read',
        templateKey: 'selected_clients',
        selectedClientIds: ['client-allow'],
      },
      {
        id: 'rule-board',
        resource: 'ticket',
        action: 'read',
        templateKey: 'selected_boards',
        selectedBoardIds: ['board-allow'],
      },
    ];

    const allowedTicket = makeTicket({ ticket_id: 'ticket-allow', board_id: 'board-allow', client_id: 'client-allow' });
    const deniedClientTicket = makeTicket({ ticket_id: 'ticket-deny-client', board_id: 'board-allow', client_id: 'client-deny' });
    const deniedBoardTicket = makeTicket({ ticket_id: 'ticket-deny-board', board_id: 'board-deny', client_id: 'client-allow' });
    const listTickets = [allowedTicket, deniedClientTicket, deniedBoardTicket];

    const trx = buildTrx({
      listTickets,
      detailTicketsById: {},
    });

    withTransactionMock.mockImplementation(
      async (_db: unknown, callback: (trx: unknown) => Promise<unknown>) => callback(trx)
    );

    const {
      BuiltinAuthorizationKernelProvider,
      BundleAuthorizationKernelProvider,
      createAuthorizationKernel,
    } = await import('@alga-psa/authorization/kernel');
    const { resolveBundleNarrowingRulesForEvaluation } = await import('@alga-psa/authorization/bundles/service');
    const apiKernel = createAuthorizationKernel({
      builtinProvider: new BuiltinAuthorizationKernelProvider(),
      bundleProvider: new BundleAuthorizationKernelProvider({
        resolveRules: (input) => resolveBundleNarrowingRulesForEvaluation(trx as any, input),
      }),
      rbacEvaluator: async () => true,
    });

    const uiAllowedIds = (await getTicketsForList({ boardFilterState: 'all' } as any)).map((ticket) => ticket.ticket_id).sort();

    const apiAllowedIds: string[] = [];
    for (const ticket of listTickets) {
      const decision = await apiKernel.authorizeResource({
        knex: trx,
        subject: {
          tenant: currentUser.tenant,
          userId: currentUser.user_id,
          userType: currentUser.user_type === 'client' ? 'client' : 'internal',
        },
        resource: { type: 'ticket', action: 'read' },
        record: {
          id: ticket.ticket_id as string,
          ownerUserId: (ticket.entered_by as string) ?? undefined,
          assignedUserIds: typeof ticket.assigned_to === 'string' ? [ticket.assigned_to] : [],
          clientId: (ticket.client_id as string) ?? undefined,
          boardId: (ticket.board_id as string) ?? undefined,
        },
      });
      if (decision.allowed) {
        apiAllowedIds.push(ticket.ticket_id as string);
      }
    }

    expect(apiAllowedIds.sort()).toEqual(uiAllowedIds);
  });

  it('rejects internal notification suppression unless contact suppression is set on the mirror update path', async () => {
    await expect(
      updateTicket(
        'ticket-1',
        { title: 'Invalid silent update' } as any,
        { suppressInternalNotifications: true }
      )
    ).rejects.toThrow('suppressInternalNotifications requires suppressContactNotifications');

    expect(createTenantKnexMock).not.toHaveBeenCalled();
  });

  it('persists mutation actors so a later viewer edit cannot erase another user’s recovery activity', async () => {
    const ticketId = '10000000-0000-4000-8000-000000000001';
    const ticket = makeTicket({ ticket_id: ticketId, title: 'Before' });
    const auditRows: any[] = [];
    const trx: any = (table: string) => {
      if (table === 'tickets') return {
        where: () => ({
          forUpdate() { return this; },
          first: async () => ticket,
          update: (data: any) => ({ returning: async () => [{ ...ticket, ...data }] }),
        }),
      };
      if (table === 'statuses') return { where: () => ({ first: async () => ({ status_id: 'status-1', is_closed: false }) }) };
      // The update guard resolves the editor as an authorization subject: an ordinary internal user with no
      // roles, teams, reports or client portfolio, so no built-in rule resolver governs the write.
      if (table === 'users') return { where: () => ({
        forShare() { return this; },
        first: async () => currentUser,
        select: async () => [],
      }) };
      if (table === 'user_roles' || table === 'team_members') return { where: () => ({ select: async () => [] }) };
      if (table === 'user_client_portfolios') return { where: () => ({ orderBy: () => ({ select: async () => [] }) }) };
      if (table === 'ticket_audit_logs') return { insert: async (row: any) => { auditRows.push(row); } };
      throw new Error(`Unexpected table ${table}`);
    };
    trx.fn = { now: () => new Date().toISOString() };
    trx.raw = (value: string) => value;
    trx.isTransaction = true;
    createTenantKnexMock.mockResolvedValue({ knex: {} });
    withTransactionMock.mockImplementation(async (_db, callback) => callback(trx));

    currentUser = { user_id: 'editor-other', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    expect(await updateTicket(ticketId, { title: 'Other user edit' })).toBe('success');
    currentUser = { user_id: 'viewer', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    expect(await updateTicket(ticketId, { title: 'Viewer edit' })).toBe('success');

    const recovered = auditRows.map(({ actor_user_id, occurred_at }) => ({ actorUserId: actor_user_id, occurredAt: occurred_at }));
    const summary = summarizeTicketActivityHistory({ entries: recovered, currentUserId: 'viewer', listSince: 0 });
    const counts = countAuthorizedTicketChanges({
      candidates: [{ ticket_id: ticketId, board_id: 'board-1', ...summary }],
      matchingTicketIds: new Set([ticketId]), loadedTicketIds: new Set(), currentUserId: 'viewer', since: 0,
    });
    expect(auditRows.map((entry) => entry.actor_user_id)).toEqual(['editor-other', 'viewer']);
    expect(auditRows.every((entry) => entry.tenant === 'tenant-1' && entry.event_type === TICKET_ACTIVITY_EVENT.UPDATED && entry.entity_type === TICKET_ACTIVITY_ENTITY.TICKET && entry.source === TICKET_ACTIVITY_SOURCE.UI && entry.actor_type === TICKET_ACTIVITY_ACTOR.USER)).toBe(true);
    expect(counts.newCount).toBe(1);
  });
  it.each([false, true])('uses the real kernel for contact narrowing on list/detail (admin=%s)', async (admin) => {
    currentUser = { user_id: 'client-user-1', user_type: 'client', tenant: 'tenant-1', clientId: 'client-1', contact_id: 'contact-1', roles: [] };
    getClientContactVisibilityContextMock.mockResolvedValue({ ticketScope: 'contact', effectiveTicketScope: admin ? 'client' : 'contact', isClientAdmin: admin, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: ['g'], visibleBoardIds: ['board-allow'] });
    const own = makeTicket({ ticket_id: 'own', board_id: 'board-allow', client_id: 'client-1', contact_name_id: 'contact-1' });
    const sibling = makeTicket({ ticket_id: 'sibling', board_id: 'board-allow', client_id: 'client-1', contact_name_id: 'contact-2' });
    const unassigned = makeTicket({ ticket_id: 'null', board_id: 'board-allow', client_id: 'client-1', contact_name_id: null });
    withTransactionMock.mockImplementation(async (_db, callback) => callback(buildTrx({ listTickets: [own, sibling, unassigned], detailTicketsById: { sibling } })));
    expect((await getTicketsForList({ boardFilterState: 'all' } as any)).map((ticket) => ticket.ticket_id)).toEqual(admin ? ['own', 'sibling', 'null'] : ['own']);
    if (admin) expect(await getTicketById('sibling')).toMatchObject({ ticket_id: 'sibling' });
    else expect(await getTicketById('sibling')).toMatchObject({ permissionError: 'Permission denied: Cannot view ticket' });
  });

  it('reads a profile-granted, a report\'s and a watched ticket through getTicketById, and still denies a peer\'s', async () => {
    currentUser = { user_id: 'client-user-1', user_type: 'client', tenant: 'tenant-1', clientId: 'client-1', contact_id: 'contact-1', roles: [] };
    getClientContactVisibilityContextMock.mockResolvedValue({
      ticketScope: 'contact',
      effectiveTicketScope: 'contact',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['g'],
      visibleBoardIds: ['board-allow'],
      grantedTicketProfileIds: ['profile-north'],
      defaultBillingProfileId: 'profile-default',
      visibleContactIds: ['contact-1', 'contact-2'],
      watchGrant: true,
    });
    const base = { board_id: 'board-allow', client_id: 'client-1' };
    const profileTicket = makeTicket({ ...base, ticket_id: 'profile', contact_name_id: 'contact-9', billing_profile_id: 'profile-north' });
    const reportTicket = makeTicket({ ...base, ticket_id: 'report', contact_name_id: 'contact-2' });
    const watchedTicket = makeTicket({
      ...base,
      ticket_id: 'watched',
      contact_name_id: 'contact-9',
      attributes: { watch_list: [{ email: 'a@x.com', active: true, entity_type: 'contact', entity_id: 'contact-1' }] },
    });
    const inactiveWatch = makeTicket({
      ...base,
      ticket_id: 'inactive-watch',
      contact_name_id: 'contact-9',
      attributes: { watch_list: [{ email: 'a@x.com', active: false, entity_type: 'contact', entity_id: 'contact-1' }] },
    });
    const peerTicket = makeTicket({ ...base, ticket_id: 'peer', contact_name_id: 'contact-9', billing_profile_id: 'profile-south' });
    withTransactionMock.mockImplementation(async (_db, callback) => callback(buildTrx({
      listTickets: [],
      detailTicketsById: { profile: profileTicket, report: reportTicket, watched: watchedTicket, 'inactive-watch': inactiveWatch, peer: peerTicket },
    })));

    for (const id of ['profile', 'report', 'watched']) {
      expect(await getTicketById(id), id).toMatchObject({ ticket_id: id });
    }
    for (const id of ['inactive-watch', 'peer']) {
      expect(await getTicketById(id), id).toMatchObject({ permissionError: 'Permission denied: Cannot view ticket' });
    }
  });

  it('denies client list/detail when context resolution throws', async () => {
    currentUser = { user_id: 'client-user-1', user_type: 'client', tenant: 'tenant-1', contact_id: 'contact-1', roles: [] };
    getClientContactVisibilityContextMock.mockRejectedValue(new Error('missing group'));
    const ticket = makeTicket({ ticket_id: 'ticket-1' });
    withTransactionMock.mockImplementation(async (_db, callback) => callback(buildTrx({ listTickets: [ticket], detailTicketsById: { 'ticket-1': ticket } })));
    expect(await getTicketsForList({ boardFilterState: 'all' } as any)).toEqual([]);
    expect(await getTicketById('ticket-1')).toMatchObject({ permissionError: 'Permission denied: Cannot view ticket' });
  });

  it('T007: rejects a client-portal caller on MSP status writes before permission or ticket access', async () => {
    currentUser = {
      user_id: 'client-user-1',
      user_type: 'client',
      tenant: 'tenant-1',
      roles: [],
    };

    const updateResult = await updateTicket('ticket-1', { status_id: 'status-2' } as any);
    expect(updateResult).toMatchObject({ messageKey: 'features/tickets:errors.action.ticketNotFound' });

    const bulkResult = await bulkUpdateTicketStatus(['ticket-1', 'ticket-2'], 'status-2');
    expect(bulkResult.updatedIds).toEqual([]);
    expect(bulkResult.failed.map((failure) => failure.ticketId).sort()).toEqual(['ticket-1', 'ticket-2']);

    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(hasPermissionMock).not.toHaveBeenCalled();
  });
});
