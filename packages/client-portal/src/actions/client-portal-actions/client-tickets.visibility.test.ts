import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCommentThreadGroups } from '@alga-psa/ui/components/CommentThreadList';

const TICKET_1 = '00000000-0000-4000-8000-000000000001';
const TICKET_HIDDEN = '00000000-0000-4000-8000-000000000002';
const SIBLING_TICKET = '00000000-0000-4000-8000-000000000003';
const COMMENT_1 = '00000000-0000-4000-8000-000000000011';
const OWN_COMMENT = '00000000-0000-4000-8000-000000000012';
const REQUESTED_COMMENT = '00000000-0000-4000-8000-000000000013';
const OTHER_OWN_COMMENT = '00000000-0000-4000-8000-000000000014';
const ANOTHER_AUTHORS_COMMENT = '00000000-0000-4000-8000-000000000015';

/** A requester-visible comment of user 'u', as the comment gate reads it. */
const gatedComment = (ticketId: string) => ({
  comment_id: COMMENT_1, thread_id: 'thread-1', ticket_id: ticketId, user_id: 'u', publish_state: 'published',
  is_internal: false, is_system_generated: false, deleted_at: null, actor_display_name: null,
});

const originPolicy = vi.hoisted(() => ({ readable: true }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => originPolicy.readable }));
vi.mock('../../lib/portalTicketExternalLinks', () => ({ loadPortalTicketExternalLinks: vi.fn(async () => []) }));
vi.mock('@shared/lib/ticketCommentAttachments', () => ({
  reconcileCommentAttachments: vi.fn(), filterReadableCommentAttachments: vi.fn(async (_trx, _tenant, _userId, rows) => rows),
  withdrawCommentAttachments: vi.fn(),
}));

let currentUser: any;

const hasPermissionMock = vi.fn();
const getConnectionMock = vi.fn();
const withTransactionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const getVisibilityContextMock = vi.fn();
type ApplyTicketVisibilityFilter = typeof import('@alga-psa/authorization/portal/visibility').applyTicketVisibilityFilter;
const applyTicketVisibilityFilterMock = vi.fn<ApplyTicketVisibilityFilter>((query) => query);
const createTicketWithRetryMock = vi.fn();
const getDefaultStatusIdMock = vi.fn();
const publishEventMock = vi.fn();
const { getUserAvatarUrlsBatchMock, getContactAvatarUrlsBatchMock } = vi.hoisted(() => ({
  getUserAvatarUrlsBatchMock: vi.fn(),
  getContactAvatarUrlsBatchMock: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  withOptionalAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  getConnection: (...args: any[]) => getConnectionMock(...args),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (query: any, _table?: string, _left?: string, _right?: string, options: any = {}) => {
      const join = options?.type === 'left' ? query.leftJoin : query.join;
      return typeof join === 'function' ? join.call(query) : query;
    },
  }),
}));

vi.mock('@alga-psa/tickets/lib', () => ({
  applyTicketVisibilityFilter: (...args: Parameters<ApplyTicketVisibilityFilter>) => applyTicketVisibilityFilterMock(...args),
  getClientContactVisibilityContext: (...args: any[]) => getVisibilityContextMock(...args),
  getTicketOrigin: (ticket: any) => ticket?.ticket_origin ?? 'internal',
  // Mirrors @alga-psa/tickets/lib/ticketStatusFilter parseTicketStatusFilterValue.
  parseTicketStatusFilterValue: (statusId?: string | null) => {
    if (!statusId || statusId === '__status_filter__:open') {
      return { kind: 'open' };
    }
    if (statusId === '__status_filter__:all') {
      return { kind: 'all' };
    }
    if (statusId === '__status_filter__:closed') {
      return { kind: 'closed' };
    }
    if (statusId.startsWith('__status_name__:')) {
      return {
        kind: 'name',
        statusName: decodeURIComponent(statusId.slice('__status_name__:'.length)),
      };
    }
    return { kind: 'id', statusId };
  },
}));

// Production imports the visibility context resolver from the `.server` subpath
// (@alga-psa/tickets/lib/clientPortalVisibility.server), so it must be mocked there
// rather than only on the @alga-psa/tickets/lib index.
vi.mock('@alga-psa/tickets/lib/clientPortalVisibility.server', () => ({
  getClientContactVisibilityContext: (...args: any[]) => getVisibilityContextMock(...args),
  applyTicketVisibilityFilter: (...args: any[]) => applyTicketVisibilityFilterMock(...args),
}));
vi.mock('@alga-psa/authorization/portal/visibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/portal/visibility')>()),
  applyTicketVisibilityFilter: (...args: Parameters<ApplyTicketVisibilityFilter>) =>
    applyTicketVisibilityFilterMock(...args),
}));


vi.mock('@shared/models/ticketModel', () => ({
  TicketModel: {
    createTicketWithRetry: (...args: any[]) => createTicketWithRetryMock(...args),
    getDefaultStatusId: (...args: any[]) => getDefaultStatusIdMock(...args),
  },
}));

vi.mock('@alga-psa/event-bus', () => ({
  ServerEventPublisher: class {},
}));

vi.mock('@alga-psa/analytics', () => ({
  ServerAnalyticsTracker: class {},
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: (...args: any[]) => publishEventMock(...args),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/tickets/actions/ticketBundleUtils', () => ({
  maybeReopenBundleMasterFromChildReply: vi.fn(),
  revertBundlePropagationForChild: vi.fn(),
}));

vi.mock('@alga-psa/tickets/lib/liveUpdates', () => ({
  publishTicketUpdate: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlAction: vi.fn().mockResolvedValue(null),
  getContactAvatarUrlAction: vi.fn().mockResolvedValue(null),
}));

vi.mock('@alga-psa/user-composition/actions/avatarActions', () => ({
  getUserAvatarUrlAction: vi.fn().mockResolvedValue(null),
  getUserAvatarUrlsBatchAction: (...args: any[]) => getUserAvatarUrlsBatchMock(...args),
  getContactAvatarUrlAction: vi.fn().mockResolvedValue(null),
  getContactAvatarUrlsBatchAction: (...args: any[]) => getContactAvatarUrlsBatchMock(...args),
}));

/** The comment gate locks inside a savepoint of the caller's transaction. */
function asTransaction(table: (name: string) => any) {
  const trx: any = Object.assign(table, { raw: vi.fn(), isTransaction: true });
  trx.transaction = async (callback: any) => callback(trx);
  return trx;
}

function makeConnection() {
  return Object.assign(vi.fn(), {
    raw: vi.fn(),
  });
}

/** Board lookup chain used by createClientTicket: where → modify → orderBy → first. */
function makeBoardQuery(row: Record<string, unknown> | undefined) {
  const builder: any = {
    where: vi.fn(() => builder),
    whereIn: vi.fn(() => builder),
    modify: vi.fn((callback: (query: any) => void) => {
      callback(builder);
      return builder;
    }),
    orderBy: vi.fn(() => builder),
    first: vi.fn().mockResolvedValue(row),
  };
  return builder;
}

function makeUserQuery(contactId = 'contact-1') {
  return {
    where: vi.fn().mockReturnValue({
      first: vi.fn().mockResolvedValue({ user_id: currentUser.user_id, contact_id: contactId }),
    }),
  };
}

function makeListBuilder(rows: any[]) {
  return {
    select: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockResolvedValue(rows),
  };
}

// Generic chain-/thenable query-builder stand-in. Every builder method returns the
// same builder (so the SUT can chain arbitrarily), `modify` invokes its callback so
// applyTicketVisibilityFilter is still recorded, and awaiting the builder resolves to
// `result`. Used for the ticket_resources/comments/users subqueries the refactored
// SUT builds via tenantDb(trx, tenant).table(...) and then awaits directly.
function makeChainable(result: any = []) {
  const builder: any = {};
  for (const method of [
    'select', 'distinct', 'where', 'whereRaw', 'whereNotNull', 'whereNull', 'whereIn',
    'orWhereIn', 'whereNotExists', 'join', 'leftJoin', 'innerJoin', 'orderBy', 'as', 'first',
    'forUpdate', 'forNoKeyUpdate', 'forKeyShare', 'noWait',
  ]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.modify = vi.fn((callback: (query: any) => void) => {
    if (typeof callback === 'function') callback(builder);
    return builder;
  });
  builder.then = (resolve: any, reject?: any) => Promise.resolve(result).then(resolve, reject);
  return builder;
}

function makeDetailBuilder(ticket: any) {
  // The SUT builds the ticket query then awaits the builder itself inside Promise.all
  // (it no longer captures the `.first()` result), so the builder must be thenable.
  // Override `then` directly so an absent ticket resolves to `undefined` (not the
  // `[]` default), which the SUT treats as "not found / access denied".
  const builder = makeChainable();
  builder.then = (resolve: any, reject?: any) => Promise.resolve(ticket).then(resolve, reject);
  return builder;
}

describe('client portal ticket visibility enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    originPolicy.readable = true;
    applyTicketVisibilityFilterMock.mockImplementation((query) => query);
    currentUser = {
      user_id: 'client-user-1',
      user_type: 'client',
      email: 'client@example.com',
      tenant: 'tenant-1',
    };
    hasPermissionMock.mockResolvedValue(true);
    getConnectionMock.mockResolvedValue(makeConnection());
    createTenantKnexMock.mockResolvedValue({ knex: {} as any });
    getDefaultStatusIdMock.mockResolvedValue('status-1');
  });

  it('projects standalone ticket documents after readable attachment filtering', async () => {
    const rawDocument = {
      document_id: 'document-1',
      document_name: 'Client handoff.pdf',
      type_id: 'type-1',
      ticket_id: TICKET_1,
      order_number: 4,
      file_id: 'file-1',
      mime_type: 'application/pdf',
      file_size: 128,
      is_client_visible: true,
      user_id: 'private-user-id',
      contact_name_id: 'private-contact-id',
      created_by: 'private-creator-id',
      storage_path: 'private/storage/key',
      unexpected_internal_field: 'must not escape',
    };
    const ticketBuilder = makeChainable();
    ticketBuilder.first = vi.fn().mockResolvedValue({ ticket_id: TICKET_1, client_id: 'client-1' });
    const documentBuilder = makeChainable([rawDocument]);
    const trx = Object.assign((table: string) => {
      if (table === 'users') {
        const userBuilder = makeChainable();
        userBuilder.first = vi.fn().mockResolvedValue({ contact_id: 'contact-1' });
        return userBuilder;
      }
      if (table === 'tickets') return ticketBuilder;
      if (table === 'documents as d') return documentBuilder;
      if (table === 'clients') return makeChainable();
      throw new Error(`Unexpected table: ${table}`);
    }, { raw: vi.fn() });
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(trx));
    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client', effectiveTicketScope: 'client', isClientAdmin: false,
      contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: ['group-1'], visibleBoardIds: ['board-visible'],
    });

    const { getClientTicketDocuments } = await import('./client-tickets');
    const result = await getClientTicketDocuments(TICKET_1);

    expect(documentBuilder.select).toHaveBeenCalledWith(
      'd.document_id', 'd.document_name', 'd.type_id', 'da.entity_id as ticket_id',
      'd.order_number', 'd.entered_at', 'd.updated_at', 'd.file_id', 'd.mime_type',
      'd.file_size', 'd.folder_path', 'd.is_client_visible',
    );
    expect(result).toEqual([{
      document_id: 'document-1', document_name: 'Client handoff.pdf', type_id: 'type-1',
      client_id: 'client-1', ticket_id: TICKET_1, order_number: 4, file_id: 'file-1',
      mime_type: 'application/pdf', file_size: 128, is_client_visible: true,
    }]);
  });

  it.each([true, false])('T008: portal board scope with origin readability %s', async readable => {
    originPolicy.readable = readable;
    const originQuery = makeChainable();
    const ticketsBuilder = makeListBuilder([
      {
        ticket_id: TICKET_1,
        entered_at: '2026-03-15T00:00:00.000Z',
        updated_at: '2026-03-15T00:00:00.000Z',
        closed_at: null,
      },
    ]);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = Object.assign(
        (table: string) => {
          if (table === 'users') {
            return makeUserQuery();
          }

          if (table === 'tickets as t') {
            return ticketsBuilder;
          }

          // Additional-agent subqueries are built via tenantDb(trx, tenant)
          // .table('ticket_resources as tr' | 'ticket_resources as tr2').
          if (table === 'external_entity_links as origin') return originQuery;
          if (table === 'ticket_resources as tr' || table === 'ticket_resources as tr2') {
            return makeChainable();
          }

          throw new Error(`Unexpected table: ${table}`);
        },
        { raw: vi.fn() }
      );

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-1'],
    });

    const { getClientTickets } = await import('./client-tickets');
    await getClientTickets('all');
    if (readable) {
      expect(originQuery.whereRaw).toHaveBeenCalledWith('origin.tenant = t.tenant');
      expect(originQuery.whereRaw).toHaveBeenCalledWith('origin.entity_id = t.ticket_id');
      expect(originQuery.where).toHaveBeenCalledWith({ 'origin.entity_type': 'ticket', 'origin.relationship': 'origin', 'origin.portal_visible': true });
    } else {
      expect(originQuery.select).not.toHaveBeenCalled();
    }

    expect(applyTicketVisibilityFilterMock).toHaveBeenCalledWith(
      ticketsBuilder,
      expect.objectContaining({ visibleBoardIds: ['board-1'] }),
      { boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id', watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id', sharedWorkspaceTickets: { ticketIdColumn: 't.ticket_id', closedColumn: 't.is_closed' } }
    );
  });

  it('T009: client portal ticket list stays unrestricted when no visibility group is assigned', async () => {
    const originQuery = makeChainable();
    const ticketsBuilder = makeListBuilder([]);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = Object.assign(
        (table: string) => {
          if (table === 'users') {
            return makeUserQuery();
          }

          if (table === 'tickets as t') {
            return ticketsBuilder;
          }

          // Additional-agent subqueries are built via tenantDb(trx, tenant)
          // .table('ticket_resources as tr' | 'ticket_resources as tr2').
          if (table === 'external_entity_links as origin') return originQuery;
          if (table === 'ticket_resources as tr' || table === 'ticket_resources as tr2') {
            return makeChainable();
          }

          throw new Error(`Unexpected table: ${table}`);
        },
        { raw: vi.fn() }
      );

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: [],
      visibleBoardIds: null,
    });

    const { getClientTickets } = await import('./client-tickets');
    await getClientTickets('all');
    expect(originQuery.whereRaw).toHaveBeenCalledWith('origin.tenant = t.tenant');
    expect(originQuery.whereRaw).toHaveBeenCalledWith('origin.entity_id = t.ticket_id');
    expect(originQuery.where).toHaveBeenCalledWith({ 'origin.entity_type': 'ticket', 'origin.relationship': 'origin', 'origin.portal_visible': true });

    expect(applyTicketVisibilityFilterMock).toHaveBeenCalledWith(
      ticketsBuilder,
      expect.objectContaining({ visibleBoardIds: null }),
      { boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id', watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id', sharedWorkspaceTickets: { ticketIdColumn: 't.ticket_id', closedColumn: 't.is_closed' } }
    );
  });

  it('T010: client portal ticket detail succeeds for a ticket on a visible board', async () => {
    const ticketBuilder = makeDetailBuilder({
      ticket_id: TICKET_1,
      ticket_number: 'T-1',
      title: 'Visible ticket',
      board_id: 'board-1',
      client_id: 'client-1',
      entered_by_user_type: 'internal',
      entered_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
      closed_at: null,
    });

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = Object.assign(
        (table: string) => {
          if (table === 'users') {
            return makeUserQuery();
          }

          if (table === 'tickets as t') {
            return ticketBuilder;
          }

          if (table === 'comments') {
            // The conversations query now selects/joins/filters before ordering;
            // the chainable builder is thenable and resolves to no comments.
            return makeChainable();
          }

          if (table === 'documents as d') {
            // Awaited as a builder; comment-attachment filtering runs on the resolved rows.
            return makeChainable();
          }

          // Subqueries the detail SUT builds via tenantDb(trx, tenant).table(...):
          // additional-agent aggregation plus the comment/assigned/additional user-id
          // sources and the involved-users query (awaited directly in Promise.all).
          if (
            table === 'ticket_resources as tr' ||
            table === 'ticket_resources as tr2' ||
            table === 'comments as c' ||
            table === 'tickets as assigned_ticket' ||
            table === 'users as u'
          ) {
            return makeChainable();
          }

          if (table === 'clients') return makeChainable();

          if (table === 'asset_associations as aa') {
            return {
              innerJoin: vi.fn().mockReturnThis(),
              where: vi.fn().mockReturnThis(),
              select: vi.fn().mockResolvedValue([]),
            };
          }

          throw new Error(`Unexpected table: ${table}`);
        },
        {
          raw: vi.fn().mockResolvedValue({ rows: [] }),
        }
      );

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-1'],
    });

    const { getClientTicketDetails } = await import('./client-tickets');
    const ticket = await getClientTicketDetails(TICKET_1);

    expect(ticket.ticket_id).toBe(TICKET_1);
    expect(applyTicketVisibilityFilterMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ visibleBoardIds: ['board-1'] }),
      { boardColumn: 't.board_id', contactColumn: 't.contact_name_id', billingProfileColumn: 't.billing_profile_id', watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id', sharedWorkspaceTickets: { ticketIdColumn: 't.ticket_id', closedColumn: 't.is_closed' } }
    );
  });

  it('T011: client portal ticket detail rejects direct access to a hidden-board ticket', async () => {
    const ticketBuilder = makeDetailBuilder(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = Object.assign(
        (table: string) => {
          if (table === 'users') {
            return makeUserQuery();
          }

          if (table === 'tickets as t') {
            return ticketBuilder;
          }

          if (table === 'comments') {
            return makeChainable();
          }

          if (table === 'documents as d') {
            // Awaited as a builder; comment-attachment filtering runs on the resolved rows.
            return makeChainable();
          }

          // Subqueries the detail SUT builds via tenantDb(trx, tenant).table(...):
          // additional-agent aggregation plus the comment/assigned/additional user-id
          // sources and the involved-users query (awaited directly in Promise.all).
          if (
            table === 'ticket_resources as tr' ||
            table === 'ticket_resources as tr2' ||
            table === 'comments as c' ||
            table === 'tickets as assigned_ticket' ||
            table === 'users as u'
          ) {
            return makeChainable();
          }

          if (table === 'clients') return makeChainable();

          if (table === 'asset_associations as aa') {
            return {
              innerJoin: vi.fn().mockReturnThis(),
              where: vi.fn().mockReturnThis(),
              select: vi.fn().mockResolvedValue([]),
            };
          }

          throw new Error(`Unexpected table: ${table}`);
        },
        {
          raw: vi.fn().mockResolvedValue({ rows: [] }),
        }
      );

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-visible'],
    });

    const { getClientTicketDetails } = await import('./client-tickets');

    await expect(getClientTicketDetails(TICKET_HIDDEN)).resolves.toEqual({
      actionError: 'Ticket not found or access denied',
      messageKey: 'client-portal:errors.tickets.notFoundOrDenied',
    });
  });

  describe('portal comment projection (alga-2026-0002972)', () => {
    const SCHEDULING_COLUMNS = [
      'schedule_job_id',
      'scheduled_publish_event_id',
      'scheduled_publish_dispatched_at',
      'scheduled_response_event_id',
      'scheduled_previous_response_state',
      'scheduled_response_dispatched_at',
    ];

    let lastDetail: any;
    let lastProjection: ReturnType<typeof vi.fn>;

    async function loadConversations(commentRows: any[]) {
      lastProjection = vi.fn().mockResolvedValue({ rows: [] });
      const ticketBuilder = makeDetailBuilder({
        ticket_id: TICKET_1,
        ticket_number: 'T-1',
        title: 'Visible ticket',
        board_id: 'board-1',
        client_id: 'client-1',
        entered_by_user_type: 'internal',
        entered_at: '2026-03-15T00:00:00.000Z',
        updated_at: '2026-03-15T00:00:00.000Z',
        closed_at: null,
      });
      withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
        const trx = Object.assign(
          (table: string) => {
            if (table === 'users') return makeUserQuery();
            if (table === 'tickets as t') return ticketBuilder;
            if (table === 'comments') return makeChainable(commentRows);
            if (table === 'asset_associations as aa') {
              return {
                innerJoin: vi.fn().mockReturnThis(),
                where: vi.fn().mockReturnThis(),
                select: vi.fn().mockResolvedValue([]),
              };
            }
            return makeChainable();
          },
          { raw: lastProjection },
        );
        return callback(trx);
      });
      getVisibilityContextMock.mockResolvedValue({
        ticketScope: 'client',
        effectiveTicketScope: 'client',
        isClientAdmin: false,
        contactId: 'contact-1',
        clientId: 'client-1',
        visibilityGroupIds: ['group-1'],
        visibleBoardIds: ['board-1'],
      });
      const { getClientTicketDetails } = await import('./client-tickets');
      const detail: any = await getClientTicketDetails(TICKET_1);
      lastDetail = detail;
      return detail.conversations as any[];
    }

    const row = (over: any = {}) => ({
      comment_id: 'c1',
      ticket_id: TICKET_1,
      thread_id: 't1',
      parent_comment_id: null,
      note: 'hello',
      markdown_content: 'hello',
      is_internal: false,
      publish_state: 'published',
      deleted_at: null,
      created_at: '2026-03-15T00:00:00.000Z',
      user_id: 'u1',
      contact_id: null,
      metadata: null,
      bundle_mirror_source_comment_id: null,
      ...over,
    });

    it.each([false, true])('retains microseconds for conversation ordering (newestFirst=%s)', async newestFirst => {
      const source = [
        row({ comment_id: 'earlier', thread_id: 'earlier', created_at: '2026-03-15T00:00:00.123Z', created_at_iso: '2026-03-15T00:00:00.123100Z' }),
        row({ comment_id: 'later', thread_id: 'later', created_at: '2026-03-15T00:00:00.123Z', created_at_iso: '2026-03-15T00:00:00.123900Z' }),
      ];
      const comments = await loadConversations(source);
      expect(lastProjection).toHaveBeenCalledWith(
        `to_char(?? AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ??`,
        ['comments.created_at', 'created_at_iso'],
      );
      expect(comments.map(comment => comment.created_at)).toEqual(source.map(comment => comment.created_at_iso));
      expect(comments.every(comment => !('created_at_iso' in comment))).toBe(true);
      const groups = buildCommentThreadGroups<any>({
        comments, newestFirst,
        getCommentId: comment => comment.comment_id,
        getThreadId: comment => comment.thread_id,
        getParentCommentId: comment => comment.parent_comment_id,
        getCreatedAt: comment => comment.created_at,
      });
      expect(groups.map(group => group.root.comment_id)).toEqual(newestFirst ? ['later', 'earlier'] : ['earlier', 'later']);
    });

    it('drops metadata.email and Bcc from published comments, keeps Cc', async () => {
      const [c] = await loadConversations([
        row({
          metadata: {
            responseSource: 'inbound_email',
            email: { providerId: 'p', messageId: 'm', from: 'a@x', subject: 's' },
            email_recipients: { cc: [{ email: 'cc@x' }], bcc: [{ email: 'secret@x' }] },
          },
        }),
      ]);
      expect(c.metadata.email).toBeUndefined();
      expect(c.metadata.responseSource).toBe('inbound_email');
      expect(JSON.stringify(c.metadata)).not.toContain('secret@x');
      expect(JSON.stringify(c.metadata)).toContain('cc@x');
    });

    it('removes every CLIENT_REDACTED_COMMENT_FIELDS column', async () => {
      const scheduling = Object.fromEntries(SCHEDULING_COLUMNS.map((k) => [k, 'x']));
      const [c] = await loadConversations([row(scheduling)]);
      for (const k of SCHEDULING_COLUMNS) expect(c).not.toHaveProperty(k);
    });

    it('drops comment_publication_payload and scheduling columns from live public comments', async () => {
      const [c] = await loadConversations([
        row({
          note: 'POSTEDIT',
          markdown_content: 'POSTEDIT',
          comment_publication_payload: {
            comment: { content: 'PREEDIT' },
            tenantId: 'tenant-1',
            suppressContactNotifications: true,
          },
          scheduled_publish_at: '2026-04-01T00:00:00.000Z',
          scheduled_publish_tz: 'UTC',
        }),
      ]);
      expect(c.note).toBe('POSTEDIT');
      expect(c).not.toHaveProperty('comment_publication_payload');
      expect(c).not.toHaveProperty('scheduled_publish_at');
      expect(c).not.toHaveProperty('scheduled_publish_tz');
      expect(JSON.stringify(lastDetail)).not.toContain('PREEDIT');
    });

    it('nulls unparseable string metadata', async () => {
      const [c] = await loadConversations([row({ metadata: '{not json' })]);
      expect(c.metadata).toBeNull();
    });

    it('returns deleted comments as minimal tombstones without metadata', async () => {
      const scheduling = Object.fromEntries(SCHEDULING_COLUMNS.map((k) => [k, 'x']));
      const [c] = await loadConversations([
        row({
          deleted_at: '2026-03-16T00:00:00.000Z',
          note: 'secret body',
          markdown_content: 'secret body',
          metadata: { email: { messageId: 'm' } },
          bundle_mirror_source_comment_id: 'src-1',
          ...scheduling,
        }),
      ]);
      expect(c).not.toHaveProperty('metadata');
      expect(Object.keys(c).sort()).toEqual(
        [
          'comment_id', 'thread_id', 'parent_comment_id', 'created_at', 'deleted_at',
          'is_internal', 'publish_state', 'note', 'markdown_content', 'bundle_mirror_source',
        ].sort(),
      );
      expect(c.note).toBe('[deleted]');
      expect(c.markdown_content).toBe('[deleted]');
      expect(c.bundle_mirror_source).toEqual({ source_comment_id: 'src-1' });
    });

    it('masks parent_comment_id when the parent was not served', async () => {
      const [reply, deletedReply] = await loadConversations([
        row({ comment_id: 'r1', parent_comment_id: 'unserved' }),
        row({ comment_id: 'r2', parent_comment_id: 'unserved', deleted_at: '2026-03-16T00:00:00.000Z' }),
      ]);
      expect(reply.parent_comment_id).toBeNull();
      expect(deletedReply.parent_comment_id).toBeNull();
    });

    it('keeps parent_comment_id when the parent was served', async () => {
      const rows = await loadConversations([
        row({ comment_id: 'p1' }),
        row({ comment_id: 'r1', parent_comment_id: 'p1' }),
      ]);
      expect(rows[1].parent_comment_id).toBe('p1');
    });
  });

  it('T018: client portal ticket detail excludes internal comments and internal-only commenters', async () => {
    const ticketBuilder = makeDetailBuilder({
      ticket_id: TICKET_1,
      ticket_number: 'T-1',
      title: 'Visible ticket',
      board_id: 'board-1',
      client_id: 'client-1',
      entered_by_user_type: 'internal',
      entered_at: '2026-03-15T00:00:00.000Z',
      updated_at: '2026-03-15T00:00:00.000Z',
      closed_at: null,
    });
    const conversationsBuilder = makeChainable();
    const commentUserIdsBuilder = makeChainable();

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = Object.assign(
        (table: string) => {
          if (table === 'users') {
            return makeUserQuery();
          }

          if (table === 'tickets as t') {
            return ticketBuilder;
          }

          if (table === 'comments') {
            return conversationsBuilder;
          }

          if (table === 'comments as c') {
            return commentUserIdsBuilder;
          }

          if (table === 'documents as d') {
            // Awaited as a builder; comment-attachment filtering runs on the resolved rows.
            return makeChainable();
          }

          if (
            table === 'ticket_resources as tr' ||
            table === 'ticket_resources as tr2' ||
            table === 'tickets as assigned_ticket' ||
            table === 'users as u'
          ) {
            return makeChainable();
          }

          if (table === 'clients') return makeChainable();

          if (table === 'asset_associations as aa') {
            return {
              innerJoin: vi.fn().mockReturnThis(),
              where: vi.fn().mockReturnThis(),
              select: vi.fn().mockResolvedValue([]),
            };
          }

          throw new Error(`Unexpected table: ${table}`);
        },
        {
          raw: vi.fn().mockResolvedValue({ rows: [] }),
        }
      );

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-1'],
    });

    const { getClientTicketDetails } = await import('./client-tickets');
    await getClientTicketDetails(TICKET_1);

    // The serialized conversation list filters out internal comments at the
    // query (not just in the client component) and joins comment_threads so
    // internal threads are excluded too. Scheduled (unpublished) comments are an
    // MSP-only draft state, so the query also restricts to published comments and
    // portal callers cannot infer a pending one.
    expect(conversationsBuilder.whereIn).toHaveBeenCalledWith('comments.ticket_id', [TICKET_1]);
    expect(conversationsBuilder.where).toHaveBeenCalledWith({
      'comments.is_internal': false,
      'comments.publish_state': 'published',
    });
    expect(conversationsBuilder.leftJoin).toHaveBeenCalled();

    // Comment-derived involved-user ids are likewise restricted to
    // client-visible comments so internal-only commenters aren't enumerated.
    expect(commentUserIdsBuilder.where).toHaveBeenCalledWith('c.is_internal', false);

    // L4a: both reads also apply the shared audience predicate (commentAudienceVisibleSql), so only
    // requester-audience comments reach the portal and shared_it / organization_private never do.
    expect(conversationsBuilder.whereRaw).toHaveBeenCalledWith('?', expect.any(Array));
    expect(commentUserIdsBuilder.whereRaw).toHaveBeenCalledWith('?', expect.any(Array));
  });

  it('T012: client portal ticket documents reject hidden-board access', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'users') {
          return makeUserQuery();
        }

        if (table === 'tickets') {
          return {
            where: vi.fn().mockReturnThis(),
            modify: vi.fn().mockReturnThis(),
            first: vi.fn().mockResolvedValue(undefined),
          };
        }

        if (table === 'documents as d') {
          return {
            select: vi.fn().mockReturnThis(),
            join: vi.fn().mockReturnThis(),
            where: vi.fn().mockResolvedValue([]),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-visible'],
    });

    const { getClientTicketDocuments } = await import('./client-tickets');

    await expect(getClientTicketDocuments(TICKET_HIDDEN)).resolves.toEqual({
      actionError: 'Ticket not found or access denied',
      messageKey: 'client-portal:errors.tickets.notFoundOrDenied',
    });
  });

  it('T015: client portal ticket creation rejects manually submitted disallowed boards', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'users') {
          return makeUserQuery();
        }

        if (table === 'statuses') {
          return {
            where: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({ status_id: 'status-1' }),
            }),
          };
        }

        if (table === 'boards') {
          return makeBoardQuery({ board_id: 'board-allowed' });
        }

        if (table === 'tickets') {
          return {
            where: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({
                ticket_id: 'ticket-new',
                board_id: 'board-allowed',
              }),
            }),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-allowed'],
    });

    const formData = new FormData();
    formData.append('title', 'Restricted ticket');
    formData.append('description', 'Should fail');
    formData.append('priority_id', 'priority-1');
    formData.append('board_id', 'board-hidden');

    const { createClientTicket } = await import('./client-tickets');

    await expect(createClientTicket(formData)).resolves.toEqual({
      actionError: 'Visibility group assignment is invalid for this contact.',
    });
    expect(createTicketWithRetryMock).not.toHaveBeenCalled();
  });

  it('T008: client portal ticket creation rejects inactive boards even when they appear in visibility memberships', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'users') {
          return makeUserQuery();
        }

        if (table === 'boards') {
          return makeBoardQuery(undefined);
        }

        if (table === 'statuses') {
          return {
            where: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({ status_id: 'status-1' }),
            }),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-inactive'],
    });

    const formData = new FormData();
    formData.append('title', 'Inactive board ticket');
    formData.append('description', 'Should fail');
    formData.append('priority_id', 'priority-1');
    formData.append('board_id', 'board-inactive');

    const { createClientTicket } = await import('./client-tickets');

    await expect(createClientTicket(formData)).resolves.toEqual({
      actionError: 'Visibility group assignment is invalid for this contact.',
    });
    expect(createTicketWithRetryMock).not.toHaveBeenCalled();
  });

  it('T016: unassigned contacts can still create tickets with unrestricted behavior', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'users') {
          return makeUserQuery();
        }

        if (table === 'boards') {
          return makeBoardQuery({ board_id: 'board-open' });
        }

        if (table === 'statuses') {
          return {
            where: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({ status_id: 'status-1' }),
            }),
          };
        }

        // The creating contact belongs to no billing profile, so the ticket is
        // left for the model's location → client-default chain to attribute.
        if (table === 'billing_profile_contacts as bpc') {
          return {
            where: vi.fn().mockReturnValue({
              select: vi.fn().mockResolvedValue([]),
            }),
          };
        }

        if (table === 'tickets') {
          return {
            where: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({
                ticket_id: 'ticket-new',
                board_id: 'board-open',
                title: 'Created ticket',
              }),
            }),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: [],
      visibleBoardIds: null,
    });
    createTicketWithRetryMock.mockResolvedValue({ ticket_id: 'ticket-new' });

    const formData = new FormData();
    formData.append('title', 'Open access ticket');
    formData.append('description', 'Allowed');
    formData.append('priority_id', 'priority-1');
    formData.append('board_id', 'board-open');

    const { createClientTicket } = await import('./client-tickets');
    const ticket = await createClientTicket(formData);

    expect(createTicketWithRetryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        board_id: 'board-open',
        client_id: 'client-1',
        contact_id: 'contact-1',
      }),
      'tenant-1',
      expect.anything(),
      {},
      expect.anything(),
      expect.anything(),
      'client-user-1',
      3
    );
    expect(ticket.ticket_id).toBe('ticket-new');
  });
});

describe('client portal own-comment deletion authorization', () => {
  const ownComment = { tenant: 'tenant-1', comment_id: OWN_COMMENT, thread_id: 'thread-1', publish_state: 'published', ticket_id: TICKET_1, user_id: 'portal-user', is_internal: false, is_system_generated: false, deleted_at: null, actor_display_name: null };
  let persistedComments: any[];
  let persistedReplyTokens: any[];
  let deletedCount: number;

  function query(rows: any[], table?: string) {
    const q: any = {};
    const predicates: Array<(row: any) => boolean> = [];
    const matches = (row: any) => predicates.every((predicate) => predicate(row));
    q.select = vi.fn(() => q);
    q.where = vi.fn((column: any, value?: any) => {
      if (typeof column === 'function') column(q);
      else if (typeof column === 'string') predicates.push((row) => row[column.split('.').pop()!] === value);
      else if (column && typeof column === 'object') predicates.push((row) => Object.entries(column).every(([key, expected]) => row[key.split('.').pop()!] === expected));
      return q;
    });
    q.whereRaw = vi.fn(() => q);
    q.whereNull = vi.fn((column: string) => {
      predicates.push((row) => row[column.split('.').pop()!] == null);
      return q;
    });
    q.whereNotNull = vi.fn((column: string) => {
      predicates.push((row) => row[column.split('.').pop()!] != null);
      return q;
    });
    q.modify = vi.fn((callback: any) => { callback?.(q); return q; });
    q.whereIn = vi.fn((column: string, values: any[]) => {
      predicates.push((row) => values.includes(row[column.split('.').pop()!]));
      return q;
    });
    for (const method of ['whereRaw', 'orderBy', 'forUpdate', 'forNoKeyUpdate', 'forKeyShare', 'noWait']) q[method] = vi.fn(() => q);
    q.first = vi.fn(async () => rows.find(matches));
    q.del = vi.fn(async () => {
      const matchedRows = rows.filter(matches);
      if (table === 'comments' && matchedRows.some((comment) => persistedReplyTokens.some((token) => token.comment_id === comment.comment_id))) {
        throw new Error('email_reply_tokens_tenant_comment_id_foreign');
      }
      for (const row of matchedRows) rows.splice(rows.indexOf(row), 1);
      if (table === 'comments') deletedCount += matchedRows.length;
      return matchedRows.length;
    });
    q.update = vi.fn(async (changes: any) => {
      const matchedRows = rows.filter(matches);
      for (const row of matchedRows) Object.assign(row, changes);
      return matchedRows.length;
    });
    q.then = (resolve: any, reject?: any) => Promise.resolve(rows.filter(matches)).then(resolve, reject);
    return q;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = { user_id: 'portal-user', user_type: 'client', email: 'portal@example.test', tenant: 'tenant-1' };
    getConnectionMock.mockResolvedValue({ raw: vi.fn() });
    hasPermissionMock.mockImplementation(async (_user: any, resource: string, action: string) => resource === 'ticket' && ['read', 'create', 'update'].includes(action));
    getVisibilityContextMock.mockResolvedValue({ ticketScope: 'client', effectiveTicketScope: 'client', isClientAdmin: false, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: [], visibleBoardIds: null });
    deletedCount = 0;
    persistedComments = [ownComment];
    persistedReplyTokens = [];
    withTransactionMock.mockImplementation(async (_db: any, callback: any) => callback(asTransaction((table: string) => {
      if (table === 'comment_threads') return query([{ thread_id: 'thread-1', root_comment_id: 'thread-root' }]);
      if (table === 'comments as c') return query(persistedComments, table);
      if (table === 'users') return query([{ user_id: 'portal-user', contact_id: 'contact-1', first_name: 'Dorothy', last_name: 'User' }]);
      if (table === 'comments') return query(persistedComments, table);
      if (table === 'email_reply_tokens') return query(persistedReplyTokens, table);
      if (table === 'tickets as t') return query([{ ticket_id: TICKET_1, client_id: 'client-1', contact_name_id: 'contact-1', board_id: 'board-1' }]);
      return query([]);
    })));
  });

  it('deletes and persists an own comment with read/create/update and no ticket:delete', async () => {
    const { deleteClientTicketComment } = await import('./client-tickets');
    const requestedComment = { ...ownComment, comment_id: REQUESTED_COMMENT };
    const otherOwnComment = { ...ownComment, comment_id: OTHER_OWN_COMMENT };
    const anotherAuthorsComment = { ...ownComment, comment_id: ANOTHER_AUTHORS_COMMENT, user_id: 'someone-else' };
    persistedComments = [requestedComment, otherOwnComment, anotherAuthorsComment];
    const result = await deleteClientTicketComment(requestedComment.comment_id);
    expect(result).toBeUndefined();
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'ticket', 'update', expect.anything());
    expect(hasPermissionMock).not.toHaveBeenCalledWith(expect.anything(), 'ticket', 'delete', expect.anything());
    expect(deletedCount).toBe(1);
    expect(persistedComments).toEqual([otherOwnComment, anotherAuthorsComment]);
  });

  it('detaches retained email reply tokens before deleting an owned comment', async () => {
    const { deleteClientTicketComment } = await import('./client-tickets');
    const requestedComment = { ...ownComment, comment_id: REQUESTED_COMMENT };
    const anotherAuthorsComment = { ...ownComment, comment_id: ANOTHER_AUTHORS_COMMENT, user_id: 'someone-else' };
    const replyToken = { tenant: 'tenant-1', token: 'reply-token', ticket_id: TICKET_1, comment_id: requestedComment.comment_id };
    persistedComments = [requestedComment, anotherAuthorsComment];
    persistedReplyTokens = [replyToken];

    await expect(deleteClientTicketComment(requestedComment.comment_id)).resolves.toBeUndefined();

    expect(persistedComments).toEqual([anotherAuthorsComment]);
    expect(persistedReplyTokens).toEqual([{ ...replyToken, comment_id: null }]);
  });

  it('denies another author and read-only callers without deleting persisted data', async () => {
    const { deleteClientTicketComment } = await import('./client-tickets');
    persistedComments = [{ ...ownComment, user_id: 'someone-else' }];
    const anotherAuthor = await deleteClientTicketComment(OWN_COMMENT);
    expect(anotherAuthor).toMatchObject({ actionError: 'Comment not found or not authorized to delete' });
    expect(deletedCount).toBe(0);
    hasPermissionMock.mockImplementation(async (_user: any, resource: string, action: string) => resource === 'ticket' && ['read', 'create'].includes(action));
    const readOnly = await deleteClientTicketComment(OWN_COMMENT);
    expect(readOnly).toMatchObject({ permissionError: expect.any(String) });
    expect(deletedCount).toBe(0);
  });
});

describe('client portal ticket response projection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = { user_id: 'portal-user', user_type: 'client', email: 'portal@example.test', tenant: 'tenant-1' };
    hasPermissionMock.mockResolvedValue(true);
    const db = makeConnection();
    db.mockImplementation((table: string) => table === 'contacts'
      ? makeChainable([{ contact_name_id: 'contact-1', full_name: 'Morgan Contact', email: 'contact-secret@example.test' }])
      : makeChainable([]));
    getConnectionMock.mockResolvedValue(db);
    getVisibilityContextMock.mockResolvedValue({ ticketScope: 'client', effectiveTicketScope: 'client', isClientAdmin: false, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: [], visibleBoardIds: null });
  });

  it('serializes list and detail using safe identity and ticket allowlists', async () => {
    const secretUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    getUserAvatarUrlsBatchMock.mockResolvedValue(new Map([[secretUserId, '/api/documents/view/avatar-file?t=1']]));
    getContactAvatarUrlsBatchMock.mockResolvedValue(new Map([['contact-portal', '/api/documents/view/contact-avatar?t=2']]));
    const listRow = {
      ticket_id: TICKET_1, ticket_number: 'T-1', title: 'Portal title', url: null,
      board_id: 'board-1', client_id: 'client-1', contact_name_id: 'contact-1', status_id: 'status-1',
      category_id: null, subcategory_id: null, entered_at: '2026-01-01T00:00:00.000Z', updated_at: null,
      closed_at: null, due_date: null, priority_id: 'priority-1', response_state: null,
      status_name: 'Open', priority_name: 'Normal', priority_color: '#123456', board_name: 'Support',
      category_name: null, assigned_to: secretUserId, assigned_to_name: 'Avery Agent', assigned_team_id: 'team-1',
      assigned_team_name: 'Support Team', tenant: 'tenant-1', additional_agent_count: 1,
      additional_agents: [{ user_id: secretUserId, name: 'Avery Agent' }],
      attributes: { description: 'private-watch-data', watch_list: [{ email: 'watcher-secret@example.test', user_id: secretUserId }] },
      email_metadata: { from: 'sender-secret@example.test' }, future_internal_field: 'unknown-secret',
    };
    const listBuilder = makeListBuilder([listRow]);
    withTransactionMock.mockImplementation(async (_db: any, callback: any) => callback(Object.assign((table: string) => {
      if (table === 'users') return makeUserQuery();
      if (table === 'tickets as t') return listBuilder;
      return makeChainable([]);
    }, { raw: vi.fn() })));

    const { getClientTickets, getClientTicketDetails } = await import('./client-tickets');
    const list = await getClientTickets('__status_filter__:all') as any[];
    const serializedList = JSON.stringify(list);
    expect(serializedList).not.toContain('watcher-secret@example.test');
    expect(serializedList).not.toContain('private-watch-data');
    expect(serializedList).not.toContain('sender-secret@example.test');
    expect(serializedList).not.toContain(secretUserId);
    expect(serializedList).not.toContain('unknown-secret');
    expect(list[0]).toMatchObject({
      ticket_number: 'T-1', title: 'Portal title', assigned_to_name: 'Avery Agent',
      assigned_to_avatar_url: '/api/documents/view/avatar-file?t=1',
      additional_agents: [{ name: 'Avery Agent', role: 'staff', avatar_url: '/api/documents/view/avatar-file?t=1' }],
    });
    expect(getUserAvatarUrlsBatchMock).toHaveBeenLastCalledWith([secretUserId], 'tenant-1');

    const detailRow = {
      ...listRow,
      attributes: { description: 'Customer facing description', watch_list: [{ email: 'watcher-secret@example.test', user_id: secretUserId }], hidden: 'unknown-secret' },
      email_metadata: { from: 'sender-secret@example.test', messageId: 'message-secret' },
      ticket_origin: 'inbound_email', entered_by_user_type: 'internal',
      future_internal_field: 'unknown-secret',
    };
    const comment = {
      comment_id: 'comment-1', ticket_id: TICKET_1, thread_id: 'thread-1', parent_comment_id: null,
      user_id: secretUserId, contact_id: null, author_type: 'internal', note: 'Visible response',
      is_internal: false, is_system_generated: false, is_resolution: false, audience: 'requester',
      publish_state: 'published', created_at: '2026-01-01T00:00:00.000Z', updated_at: null, deleted_at: null,
      metadata: { email: { fromAddress: 'comment-secret@example.test' } },
    };
    const ownComment = { ...comment, comment_id: 'comment-own', user_id: 'portal-user', note: 'My response' };
    const contactComment = { ...comment, comment_id: 'comment-2', user_id: null, contact_id: 'contact-1', author_type: 'contact', note: 'Customer reply' };
    const collaboratorComment = { ...comment, comment_id: 'comment-collaborator', user_id: null, actor_reference_id: 'foreign-uuid', actor_display_name: 'Taylor Tech', actor_organization_name: 'Partner Co', note: 'Partner response' };
    const systemComment = { ...comment, comment_id: 'comment-system', user_id: null, is_system_generated: true, author_type: 'system', note: 'System update' };
    const deletedComment = { ...ownComment, comment_id: 'comment-deleted', deleted_at: '2026-01-02T00:00:00.000Z', note: '' };
    const involved = makeChainable([
      { user_id: secretUserId, first_name: 'Avery', last_name: 'Agent', email: 'staff-secret@example.test', user_type: 'internal', avatar_file_id: 'avatar-file', avatar_mime_type: 'image/png', avatar_updated_at: '2026-01-02T00:00:00.000Z' },
      { user_id: 'portal-user', first_name: 'Portal', last_name: 'User', email: 'portal-secret@example.test', user_type: 'client', contact_id: 'contact-portal', avatar_file_id: null },
    ]);
    withTransactionMock.mockImplementation(async (_db: any, callback: any) => callback(Object.assign((table: string) => {
      if (table === 'users') return makeUserQuery();
      if (table === 'tickets as t') return makeDetailBuilder(detailRow);
      if (table === 'comments') return makeChainable([comment, ownComment, contactComment, collaboratorComment, systemComment, deletedComment]);
      if (table === 'users as u') return involved;
      if (table === 'ticket_comment_attachments') return { where: vi.fn().mockReturnThis(), first: vi.fn().mockResolvedValue(undefined) };
      if (table === 'documents as d') return makeChainable([{
        document_id: 'document-1', document_name: 'portal.pdf', type_id: null, client_id: 'client-1',
        ticket_id: TICKET_1, order_number: 1, file_id: 'file-1', mime_type: 'application/pdf', file_size: 12,
        user_id: secretUserId, created_by: secretUserId, edited_by: secretUserId, future_internal_field: 'unknown-secret',
      }]);
      if (table === 'asset_associations as aa') return makeChainable([]);
      return makeChainable([]);
    }, { raw: vi.fn() })));
    const detail = await getClientTicketDetails(TICKET_1) as any;
    const serializedDetail = JSON.stringify(detail);
    for (const secret of [secretUserId, 'portal-user', 'foreign-uuid', 'watcher-secret@example.test', 'sender-secret@example.test', 'message-secret', 'staff-secret@example.test', 'portal-secret@example.test', 'contact-secret@example.test', 'comment-secret@example.test', 'unknown-secret', 'email_metadata', 'watch_list']) {
      expect(serializedDetail).not.toContain(secret);
    }
    expect(detail.attributes).toEqual({ description: 'Customer facing description' });
    expect(detail.has_original_email).toBe(true);
    expect(detail.ticket_origin).toBe('inbound_email');
    expect(detail.assigned_to_name).toBe('Avery Agent');
    expect(detail.assigned_team_id).toBe('team-1');
    expect(detail.additional_agents).toEqual([{ name: 'Avery Agent', role: 'staff', avatar_url: '/api/documents/view/avatar-file?t=1767312000000' }]);
    expect(detail.assigned_to_avatar_url).toBe('/api/documents/view/avatar-file?t=1767312000000');
    expect(getUserAvatarUrlsBatchMock).toHaveBeenCalledTimes(1);
    expect(getContactAvatarUrlsBatchMock).toHaveBeenCalledWith(['contact-portal'], 'tenant-1');
    expect(detail.conversations[0].note).toBe('Visible response');
    expect(detail.conversations[0].portal_author).toMatchObject({ name: 'Avery Agent', role: 'staff' });
    expect(detail.conversations[1].portal_author).toMatchObject({ name: 'Portal User', role: 'client' });
    expect(detail.conversations[1].portal_author.avatarUrl).toBe('/api/documents/view/contact-avatar?t=2');
    expect(detail.conversations[2].portal_author).toMatchObject({ name: 'Morgan Contact', role: 'contact' });
    expect(detail.conversations[3].portal_author).toMatchObject({ name: 'Taylor Tech (Partner Co)', role: 'collaborator' });
    expect(detail.conversations[0].portal_can_edit).toBe(false);
    expect(detail.conversations[1].portal_can_edit).toBe(true);
    expect(detail.conversations[1].portal_can_delete).toBe(true);
    expect(detail.conversations[2].portal_can_edit).toBe(false);
    expect(detail.conversations[3].portal_can_edit).toBe(false);
    expect(detail.conversations[4].portal_can_edit).toBe(false);
    expect(detail.conversations[5]).not.toHaveProperty('portal_can_edit');
    expect(detail.documents).toEqual([expect.objectContaining({ document_id: 'document-1', document_name: 'portal.pdf' })]);
    expect(detail.documents[0]).not.toHaveProperty('user_id');
    expect(detail.documents[0]).not.toHaveProperty('created_by');
    expect(detail.conversations[0]).not.toHaveProperty('user_id');
    expect(detail.can_interact).toBe(true);
    expect(detail).not.toHaveProperty('userMap');
    expect(detail).not.toHaveProperty('contactMap');

    getVisibilityContextMock.mockResolvedValue({ ticketScope: 'contact', effectiveTicketScope: 'contact', isClientAdmin: false, contactId: 'different-contact', clientId: 'client-1', visibilityGroupIds: [], visibleBoardIds: null, grantedProfileIds: [], includesUnattributed: false, watchGrant: false });
    const sharedWorkspaceDetail = await getClientTicketDetails(TICKET_1) as any;
    expect(sharedWorkspaceDetail.can_interact).toBe(false);
    const sharedWorkspaceOwnComment = sharedWorkspaceDetail.conversations.find((c: any) => c.comment_id === 'comment-own');
    expect(sharedWorkspaceOwnComment.portal_can_edit).toBe(false);
    expect(sharedWorkspaceOwnComment.portal_can_delete).toBe(false);

    getVisibilityContextMock.mockResolvedValue({ ticketScope: 'client', effectiveTicketScope: 'client', isClientAdmin: false, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: [], visibleBoardIds: null });
    hasPermissionMock.mockImplementation(async (_user: any, _resource: string, action: string) => action !== 'update');
    const readOnlyDetail = await getClientTicketDetails(TICKET_1) as any;
    const readOnlyOwnComment = readOnlyDetail.conversations.find((c: any) => c.comment_id === 'comment-own');
    expect(readOnlyDetail.can_interact).toBe(true);
    expect(readOnlyOwnComment.portal_can_edit).toBe(false);
    expect(readOnlyOwnComment.portal_can_delete).toBe(false);
  });
});

// Exercise the real predicate, not just its invocation, against sibling and
// unassigned rows. The DB suite separately verifies the same column aliases.
describe('contact-scoped portal enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyTicketVisibilityFilterMock.mockImplementation((query) => query);
    currentUser = { user_id: 'u', user_type: 'client', email: 'u@example.com', tenant: 'tenant-1', contact_id: 'contact-1' };
    hasPermissionMock.mockResolvedValue(true);
    getConnectionMock.mockResolvedValue({ raw: vi.fn() });
    createTenantKnexMock.mockResolvedValue({ knex: {} });
  });

  it.each(['client', 'contact'] as const)('list enforces %s scope, including NULL contacts', async (scope) => {
    const { applyTicketVisibilityFilter } = await vi.importActual<typeof import('@alga-psa/authorization/portal/visibility')>('@alga-psa/authorization/portal/visibility');
    applyTicketVisibilityFilterMock.mockImplementation(applyTicketVisibilityFilter as any);
    const rows = [
      { ticket_id: 'own', client_id: 'client-1', contact_name_id: 'contact-1', board_id: 'board-1' },
      { ticket_id: 'sibling', client_id: 'client-1', contact_name_id: 'contact-2', board_id: 'board-1' },
      { ticket_id: 'null', client_id: 'client-1', contact_name_id: null, board_id: 'board-1' },
      { ticket_id: 'other-board', client_id: 'client-1', contact_name_id: 'contact-1', board_id: 'board-2' },
    ];
    getVisibilityContextMock.mockResolvedValue({ ticketScope: scope, effectiveTicketScope: scope, isClientAdmin: false, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: ['g'], visibleBoardIds: ['board-1'] });
    withTransactionMock.mockImplementation(async (_db, callback) => callback(Object.assign((table: string) => {
      if (table === 'users') return makeUserQuery();
      if (table === 'tickets as t') return filteredTickets(rows);
      return makeChainable([]);
    }, { raw: vi.fn() })));
    const { getClientTickets } = await import('./client-tickets');
    const result = await getClientTickets('__status_filter__:all');
    expect((result as any[]).map((ticket) => ticket.ticket_id)).toEqual(scope === 'contact' ? ['own'] : ['own', 'sibling', 'null']);
  });

  it.each(['detail', 'documents', 'comment', 'edit-comment', 'delete-comment', 'status'])('denies sibling direct-ID %s access before reading content or writing', async (path) => {
    const { applyTicketVisibilityFilter } = await vi.importActual<typeof import('@alga-psa/authorization/portal/visibility')>('@alga-psa/authorization/portal/visibility');
    applyTicketVisibilityFilterMock.mockImplementation(applyTicketVisibilityFilter as any);
    getVisibilityContextMock.mockResolvedValue({ ticketScope: 'contact', effectiveTicketScope: 'contact', isClientAdmin: false, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: ['g'], visibleBoardIds: ['board-1'] });
    const touched: string[] = [];
    withTransactionMock.mockImplementation(async (_db, callback) => callback(asTransaction((table: string) => {
      touched.push(table);
      if ((table === 'comments' || table === 'comments as c') && (path === 'edit-comment' || path === 'delete-comment')) return filteredTickets([gatedComment(SIBLING_TICKET)]);
      if (table === 'users') return makeUserQuery();
      if (table === 'tickets as t' || table === 'tickets') return filteredTickets([{ ticket_id: SIBLING_TICKET, client_id: 'client-1', contact_name_id: 'contact-2', board_id: 'board-1' }]);
      return makeChainable([]);
    })));
    const actions = await import('./client-tickets');
    const result = path === 'detail' ? await actions.getClientTicketDetails(SIBLING_TICKET)
      : path === 'documents' ? await actions.getClientTicketDocuments(SIBLING_TICKET)
      : path === 'comment' ? await actions.addClientTicketComment(SIBLING_TICKET, 'private')
      : path === 'edit-comment' ? await actions.updateClientTicketComment(COMMENT_1, { note: 'changed' })
      : path === 'delete-comment' ? await actions.deleteClientTicketComment(COMMENT_1)
      : await actions.updateTicketStatus(SIBLING_TICKET, 'status-2');
    expect(result).toMatchObject({ actionError: 'Ticket not found or access denied' });
    if (path === 'documents') expect(touched).not.toContain('documents as d');
    expect(touched).not.toContain('statuses');
  });

  // T156 / FR-E7b: a shared-workspace colleague reads the ticket but must not
  // be able to comment on it, edit or delete a comment, or close it. That is
  // decided by whether the gate for each path passes `sharedWorkspaceTickets`.
  it.each([
    ['comment', false],
    ['edit-comment', false],
    ['delete-comment', false],
    ['status', false],
    // The detail and list read paths are asserted by call shape in T008-T010
    // above; `documents` is the read path this harness can drive to the end.
    ['documents', true],
  ] as Array<[string, boolean]>)('%s gate includes workspace tickets: %s', async (path, expectsWorkspace) => {
    getVisibilityContextMock.mockResolvedValue({ ticketScope: 'contact', effectiveTicketScope: 'contact', isClientAdmin: false, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: ['g'], visibleBoardIds: ['board-1'] });
    withTransactionMock.mockImplementation(async (_db: any, callback: any) => callback(asTransaction((table: string) => {
      if (table === 'comments' || table === 'comments as c') return filteredTickets([gatedComment(TICKET_1)]);
      if (table === 'users') return makeUserQuery();
      if (table === 'tickets as t' || table === 'tickets') return filteredTickets([]);
      return makeChainable([]);
    })));

    const actions = await import('./client-tickets');
    if (path === 'comment') await actions.addClientTicketComment(TICKET_1, 'note');
    else if (path === 'edit-comment') await actions.updateClientTicketComment(COMMENT_1, { note: 'changed' });
    else if (path === 'delete-comment') await actions.deleteClientTicketComment(COMMENT_1);
    else if (path === 'status') await actions.updateTicketStatus(TICKET_1, 'status-2');
    else await actions.getClientTicketDocuments(TICKET_1);

    expect(applyTicketVisibilityFilterMock).toHaveBeenCalled();
    const workspaceGates = applyTicketVisibilityFilterMock.mock.calls.filter(
      (call: any[]) => Boolean(call[2]?.sharedWorkspaceTickets)
    );
    expect(workspaceGates.length > 0).toBe(expectsWorkspace);
    for (const call of workspaceGates) {
      // The id list now comes from the context, so the adapter carries the
      // ticket's own id and closed flag and nothing to correlate on.
      expect(call[2].sharedWorkspaceTickets).toEqual({
        ticketIdColumn: expect.any(String),
        closedColumn: expect.any(String),
      });
    }
  });
});

function filteredTickets(initial: any[]) {
  let rows = initial;
  let first = false;
  const builder = makeChainable();
  const field = (name: string) => name.split('.').pop()!;
  builder.where = vi.fn((column: any, value?: any) => {
    // applyTicketVisibilityFilter uses a nested `where(callback)` as soon as it
    // has more than the plain contact predicate (profiles, watchers, shared
    // workspaces). Apply the callback's base predicates and ignore its `or*`
    // branches: this harness has no join data to satisfy them, so ignoring
    // them keeps the fake conservative rather than accidentally widening.
    if (typeof column === 'function') {
      const nested: any = {
        where: (nestedColumn: any, nestedValue?: any) => {
          const conditions = typeof nestedColumn === 'string' ? { [nestedColumn]: nestedValue } : nestedColumn;
          if (conditions && typeof conditions === 'object') {
            rows = rows.filter((row) => Object.entries(conditions).every(([key, val]) => row[field(key)] === val));
          }
          return nested;
        },
        whereIn: (nestedColumn: string, values: any[]) => {
          rows = rows.filter((row) => values.includes(row[field(nestedColumn)]));
          return nested;
        },
        whereRaw: () => nested,
        orWhere: () => nested,
        orWhereIn: () => nested,
        orWhereNull: () => nested,
        orWhereRaw: () => nested,
      };
      column(nested);
      return builder;
    }
    const conditions = typeof column === 'string' ? { [column]: value } : column;
    if (conditions && typeof conditions === 'object') {
      rows = rows.filter((row) => Object.entries(conditions).every(([key, val]) => row[field(key)] === val));
    }
    return builder;
  });
  builder.whereIn = vi.fn((column: string, values: any[]) => { rows = rows.filter((row) => values.includes(row[field(column)])); return builder; });
  builder.first = vi.fn(() => { first = true; return builder; });
  builder.then = (resolve: any, reject?: any) => Promise.resolve(first ? rows[0] : rows).then(resolve, reject);
  return builder;
}
