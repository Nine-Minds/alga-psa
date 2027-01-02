import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTicketUpdateEventBusLoaderForTests } from '../lib/liveUpdates';

// The DB integration suite exercises lock and record-policy behavior. These
// event tests supply an admitted ticket at the mutation boundary.
vi.mock('../lib/ticketRecordAuthorization', async (original) => ({
  ...await original<typeof import('../lib/ticketRecordAuthorization')>(),
  authorizeTicketRecordMutation: async ({ trx, ticketId }: any) =>
    trx('tickets').where({ ticket_id: ticketId }).forUpdate().first(),
}));

let currentUser: any;

const hasPermissionMock = vi.fn();
const resolveBundleRulesMock = vi.hoisted(() => vi.fn<(
  trx: unknown,
  subject: { tenant: string; userId: string; apiKeyId: string | null },
) => Promise<any[]>>());
const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();
const publishWorkflowEventMock = vi.fn();
const publishEventMock = vi.fn();
const publishRedisMock = vi.fn();
const disconnectRedisMock = vi.fn();
const validateStatusBelongsToBoardMock = vi.fn(
  async (_statusId: string, _boardId: string, _tenant: string, _trx: unknown) => ({ valid: true })
);
const auditLogInserts: Record<string, unknown>[] = [];
const ticketUpdates: Record<string, unknown>[] = [];
// Queue mirroring @alga-psa/db's after-commit hook registry: hooks registered
// via registerAfterCommit during a transaction run after the (mocked)
// transaction resolves, matching production's flush-after-commit semantics.
const afterCommitHooksQueue: Array<() => unknown | Promise<unknown>> = [];

// This harness mirrors optimizedTicketActions.liveUpdates.test.ts's buildTrx
// fixture (same tables, same shape) so the comment write and the paired
// status write run through the identical fake transaction `updateTicketInTransaction`
// and `addTicketCommentInTransaction` already exercise there.

vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({
  assertHumanWorkAssignee: vi.fn(async () => undefined),
  assertHumanWorkOwner: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({
  resolveSeatAssigneeAudience: vi.fn(async () => null),
  restrictToSeatAudience: vi.fn((query: unknown) => query),
  assertActorMayAssign: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  bundleNarrowingRuleFromRow: (rule: any) => ({
    id: rule.rule_id, resource: rule.resource_type, action: rule.action,
    templateKey: rule.template_key, constraintKey: rule.constraint_key,
    constraints: rule.config.constraints ?? [], redactedFields: rule.config.redactedFields ?? [],
    selectedBoardIds: rule.config.selectedBoardIds, selectedClientIds: rule.config.selectedClientIds,
  }),
  resolveBundleNarrowingRulesForEvaluation: resolveBundleRulesMock,
  loadAuthorizationEvaluationSnapshot: async (trx: unknown, subject: { tenant: string; userId: string; apiKeyId: string | null }) => ({
    roleIds: [], teamIds: [], managedUserIds: [],
    rules: (await resolveBundleRulesMock(trx, subject)).map((rule: any) => ({
      rule_id: rule.id, resource_type: rule.resource, action: rule.action,
      template_key: rule.templateKey, constraint_key: rule.constraintKey ?? null,
      config: { selectedBoardIds: rule.selectedBoardIds, selectedClientIds: rule.selectedClientIds },
    })),
  }),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  recordTicketAssigneeChange: vi.fn(async () => null),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (query: unknown) => query,
  }),
  withTransaction: async (...args: any[]) => {
    try {
      const result = await withTransactionMock(...args);
      const hooks = afterCommitHooksQueue.splice(0);
      for (const hook of hooks) {
        try {
          await hook();
        } catch {
          // Production swallows after-commit hook failures.
        }
      }
      return result;
    } catch (error) {
      afterCommitHooksQueue.length = 0;
      throw error;
    }
  },
  registerAfterCommit: (_trx: unknown, hook: () => unknown | Promise<unknown>, _label?: string) => {
    afterCommitHooksQueue.push(hook);
  },
  getConnection: async () => lastTrx,
}));

let lastTrx: any;

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('@alga-psa/validation', () => ({
  validateData: (_schema: unknown, value: unknown) => value,
}));

vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({
  convertBlockNoteToMarkdown: vi.fn(async () => 'Reply text'),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: (...args: any[]) => publishEventMock(...args),
  publishWorkflowEvent: (...args: any[]) => publishWorkflowEventMock(...args),
  publishStoredWorkflowEvent: (...args: any[]) => publishEventMock(...args),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: () => ({
    publish: vi.fn(),
  }),
  getRedisConfig: vi.fn(() => ({ prefix: 'alga-psa:' })),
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

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: {
    validateStatusBelongsToBoard: (
      statusId: string,
      boardId: string,
      tenant: string,
      trx: unknown
    ) => validateStatusBelongsToBoardMock(statusId, boardId, tenant, trx),
  },
}));

vi.mock('../lib/workflowTicketTransitionEvents', () => ({
  buildTicketTransitionWorkflowEvents: vi.fn(() => []),
}));

vi.mock('../lib/workflowTicketCommunicationEvents', () => ({
  buildTicketCommunicationWorkflowEvents: vi.fn(() => []),
}));

vi.mock('@alga-psa/shared/services/tickets/ticketSlaStageEvents', () => ({
  buildTicketResolutionSlaStageCompletionEvent: vi.fn(() => null),
  publishWorkflowTicketSlaStageEvent: (event: any, ctx: any) =>
    publishWorkflowEventMock({
      eventType: event.eventType,
      payload: event.payload,
      ctx,
      idempotencyKey: event.idempotencyKey,
    }),
}));

vi.mock('../lib/validateTicketClosure', () => ({
  enforceTicketCloseRules: vi.fn(async () => undefined),
}));

vi.mock('./ticketBundleUtils', async (importOriginal) => ({
  ...await importOriginal<typeof import('./ticketBundleUtils')>(),
  revertBundlePropagationForChild: vi.fn(async () => undefined),
  previewBundleStatusPropagation: vi.fn(async () => ({
    mode: 'sync_updates',
    masterTicketId: '',
    newStatusId: '',
    crossesBoundary: null,
    affectedChildren: [],
    unaffectedChildren: [],
  })),
  propagateBundleMasterStatus: vi.fn(async () => ({ propagated: false, action: null, affectedChildIds: [] })),
}));

function makeTicket(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: 'ticket-1',
    tenant: 'tenant-1',
    title: 'Original title',
    status_id: 'status-open-1',
    priority_id: 1,
    assigned_to: null,
    board_id: 'board-1',
    category_id: null,
    subcategory_id: null,
    itil_impact: null,
    itil_urgency: null,
    itil_priority_level: null,
    response_state: null,
    escalated: false,
    entered_at: '2026-05-07T11:55:00.000Z',
    updated_at: '2026-05-07T11:55:00.000Z',
    closed_at: null,
    closed_by: null,
    is_closed: false,
    master_ticket_id: null,
    ...overrides,
  };
}

function makeStatus(status_id: string, is_closed = false) {
  return {
    status_id,
    tenant: 'tenant-1',
    is_closed: is_closed || status_id.startsWith('closed-'),
  };
}

function makeUpdateResult(awaitValue: unknown, returningValue: unknown) {
  return {
    returning: vi.fn(async () => returningValue),
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(awaitValue).then(resolve, reject),
    catch: (reject: (reason: unknown) => unknown) =>
      Promise.resolve(awaitValue).catch(reject),
    finally: (handler: () => void) =>
      Promise.resolve(awaitValue).finally(handler),
  };
}

function buildTrx(params: {
  currentTicket?: Record<string, unknown>;
  tenantSettings?: Record<string, unknown>;
  commentEmailsDisabled?: boolean;
  bundleMaster?: Record<string, unknown>;
} = {}) {
  const currentTicket = { ...makeTicket(), ...(params.currentTicket ?? {}) };
  const masterTicket = params.bundleMaster ? makeTicket(params.bundleMaster) : null;

  const ticketsTable = {
    select() {
      return ticketsTable;
    },
    where(whereArgs: Record<string, unknown>) {
      if ('ticket_id' in whereArgs || 't.ticket_id' in whereArgs) {
        const ticketId = whereArgs.ticket_id ?? whereArgs['t.ticket_id'];
        const ticket = masterTicket && ticketId === masterTicket.ticket_id ? masterTicket : currentTicket;
        return {
          forUpdate() { return this; },
          first: vi.fn(async () => ticket),
          update: vi.fn((data: Record<string, unknown>) => {
            ticketUpdates.push(data);
            if (ticket === masterTicket) Object.assign(ticket, data);
            return makeUpdateResult(1, [{ ...ticket, ...data, updated_at: '2026-05-07T12:00:00.000Z' }]);
          }),
        };
      }

      if ('master_ticket_id' in whereArgs) {
        return {
          select: vi.fn(async () => []),
          update: vi.fn(() => makeUpdateResult(0, 0)),
        };
      }

      throw new Error(`Unexpected tickets.where args: ${JSON.stringify(whereArgs)}`);
    },
  };

  const statusesTable = {
    select: () => ({
      whereIn: async (_column: string, ids: string[]) => ids.map((id) => makeStatus(id)),
      where: () => {
        const query = {
          andWhere: () => query,
          orderBy: () => query,
          first: async () => makeStatus('status-open-1'),
        };
        return query;
      },
    }),
    where(whereArgs: Record<string, unknown>) {
      return {
        first: vi.fn(async () => {
          if (whereArgs.status_id === currentTicket.status_id) {
            return makeStatus(String(currentTicket.status_id));
          }
          return makeStatus(String(whereArgs.status_id));
        }),
      };
    },
  };

  const commentRow: Record<string, any> = { comment_id: 'comment-1', ticket_id: 'ticket-1', note: '', publish_state: 'published' };
  const commentRowQuery: any = {
    whereNull: () => commentRowQuery,
    whereRaw: () => commentRowQuery,
    forUpdate: () => commentRowQuery,
    first: async () => commentRow,
    update: async (row: Record<string, unknown>) => {
      Object.assign(commentRow, row);
      if (typeof commentRow.comment_publication_payload === 'string') {
        commentRow.comment_publication_payload = JSON.parse(commentRow.comment_publication_payload);
      }
      return 1;
    },
  };

  const trx = ((table: string) => {
    if (table === 'tickets' || table === 'tickets as t') return ticketsTable;
    if (table === 'statuses') return statusesTable;
    if (table === 'boards') {
      const boardsBuilder: any = {
        select: vi.fn(() => boardsBuilder),
        where: vi.fn(() => ({ first: vi.fn(async () => ({ board_id: 'board-1', is_inactive: false })) })),
      };
      return boardsBuilder;
    }
    if (table === 'priorities') {
      return { where: vi.fn(() => ({ first: vi.fn(async () => ({ priority_name: 'Normal', is_from_itil_standard: false })) })) };
    }
    if (table === 'notification_settings') return { first: async () => undefined };
    if (table === 'notification_subtypes') {
      return { where: () => ({ first: async () => ({ id: 11, category_id: 1 }) }) };
    }
    if (table === 'tenant_notification_subtype_settings') {
      return { where: () => ({ first: async () => ({ is_enabled: !params.commentEmailsDisabled }) }) };
    }
    if (table === 'tenant_notification_category_settings') {
      return { where: () => ({ first: async () => undefined }) };
    }
    if (table === 'tenant_settings') {
      return { select: () => ({ first: async () => params.tenantSettings }) };
    }
    if (table === 'ticket_bundle_settings') {
      const query = {
        select: () => query,
        where: (where: Record<string, unknown>) => ({
          first: async () => masterTicket && where.master_ticket_id === masterTicket.ticket_id
            ? { mode: 'link_only', reopen_on_child_reply: true }
            : undefined,
        }),
      };
      return query;
    }
    if (table === 'ticket_resources') {
      return { where: vi.fn(() => ({ delete: vi.fn(async () => 0), select: vi.fn(async () => []) })) };
    }
    if (table === 'ticket_audit_logs') {
      return { insert: vi.fn(async (row: Record<string, unknown>) => { auditLogInserts.push(row); return undefined; }) };
    }
    if (table === 'comment_threads') {
      return { insert: vi.fn(async () => undefined) };
    }
    if (table === 'comments') {
      return {
        insert: vi.fn((row: Record<string, unknown>) => {
          Object.assign(commentRow, row);
          return { returning: vi.fn(async () => [{ ...row, comment_id: 'comment-1' }]) };
        }),
        where: vi.fn(() => commentRowQuery),
      };
    }
    if (table === 'ticket_comment_attachments') {
      const builder: any = {};
      for (const method of ['where', 'whereIn', 'orderBy', 'forUpdate']) builder[method] = vi.fn(() => builder);
      builder.then = (resolve: any, reject?: any) => Promise.resolve([]).then(resolve, reject);
      return builder;
    }
    throw new Error(`Unexpected table: ${table}`);
  }) as any;
  trx.isTransaction = true;
  trx.fn = { now: () => 'now()' };
  lastTrx = trx;
  trx.raw = vi.fn(async () => ({ rows: [{ comment_id: 'comment-1', thread_id: 'thread-1' }] }));
  return trx;
}

beforeEach(() => {
  setTicketUpdateEventBusLoaderForTests(async () => ({
    getSharedRedisClient: vi.fn(async () => ({
      publish: publishRedisMock,
      disconnect: disconnectRedisMock,
    })),
  }));
});

describe('status-after-posting: comment + status in one transaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auditLogInserts.length = 0;
    ticketUpdates.length = 0;
    afterCommitHooksQueue.length = 0;
    currentUser = {
      user_id: 'user-1',
      username: 'pat.agent',
      first_name: 'Pat',
      last_name: 'Agent',
      tenant: 'tenant-1',
      user_type: 'internal',
      seat_reader: false,
    };
    hasPermissionMock.mockResolvedValue(true);
    resolveBundleRulesMock.mockReset().mockResolvedValue([]);
    createTenantKnexMock.mockResolvedValue({ knex: { any: true } });
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({})));
  });

  it('persists the comment and the status change in the same transaction', async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    let capturedTrx: any;
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      capturedTrx = buildTrx({});
      return callback(capturedTrx);
    });

    const result = await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Reply"}]',
      false,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { statusId: 'status-open-2' },
    );

    expect(result).toEqual(expect.objectContaining({ comment_id: 'comment-1' }));
    const statusUpdate = ticketUpdates.find((update) => 'status_id' in update);
    expect(statusUpdate).toMatchObject({ status_id: 'status-open-2' });
    // One `withTransaction` call, one trx handed to both writes.
    expect(withTransactionMock).toHaveBeenCalledTimes(1);
    expect(lastTrx).toBe(capturedTrx);
  });

  it('forces suppressContactNotifications on the TICKET_UPDATED payload for a public comment, regardless of the caller', async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Reply"}]',
      false, // public comment
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      // A caller that tried to leave suppression off is overridden: the comment
      // email is the customer's one email for this submit.
      { statusId: 'status-open-2', suppressContactNotifications: false, suppressInternalNotifications: false },
    );

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_UPDATED',
        payload: expect.objectContaining({
          ticketId: 'ticket-1',
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
          // Says WHY the customer copy is suppressed, so a tenant that sends
          // no comment emails still hears about the status change.
          contactNotificationCarriedByComment: true,
        }),
      }),
    );
  });

  // "Resolve and close": the resolution and the close are one transaction, and the close event
  // names the comment it was saved with. Nothing else can establish that pairing, and it is what
  // lets the close email carry this resolution's files, images and one-off Cc/Bcc — only this
  // one's. The comment email is the suppressed one here, so the close must reach the customer.
  it('names the resolution on the close event and leaves the customer close email enabled', async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Replaced the fuser unit."}]',
      false, // client-visible resolution
      true, // isResolution
      true, // closesTicket
      undefined,
      undefined,
      undefined,
      undefined,
      { statusId: 'closed-done' },
    );

    const closedEvent = publishWorkflowEventMock.mock.calls
      .map(([event]) => event).find((event) => event.eventType === 'TICKET_CLOSED');
    expect(closedEvent.payload).toMatchObject({
      ticketId: 'ticket-1',
      closingCommentIds: ['comment-1'],
      suppressContactNotifications: false,
      suppressInternalNotifications: false,
    });
    // The comment email is the one that was suppressed, so nothing claims to carry the customer's
    // copy of this close.
    expect(closedEvent.payload).not.toHaveProperty('contactNotificationCarriedByComment');
  });

  // A composer comment that merely picks a closed status is not a close resolution: its own email
  // went out with its files, so the close names no comment and carries none of them.
  it('names no comment on the close event when the comment keeps its own email', async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await addTicketCommentWithCache(
      'ticket-1', '[{"type":"paragraph","content":"Reply"}]', false, false, false,
      undefined, undefined, undefined, undefined,
      { statusId: 'closed-done' },
    );

    const closedEvent = publishWorkflowEventMock.mock.calls
      .map(([event]) => event).find((event) => event.eventType === 'TICKET_CLOSED');
    expect(closedEvent.payload).not.toHaveProperty('closingCommentIds');
    // The comment carried the customer's copy of this submit, as on any other status pick.
    expect(closedEvent.payload).toMatchObject({ suppressContactNotifications: true });
  });

  // The pairing is server-written: a caller must not be able to claim a close wrote a comment it
  // did not write and have its files mailed to the ticket's audience.
  it('refuses a close pairing claimed through the public status surface', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');

    await expect(updateTicketWithCache(
      'ticket-1',
      { status_id: 'closed-done' },
      { closingCommentIds: ['comment-1'] } as never,
    )).rejects.toThrow('Unsupported ticket update option: closingCommentIds');
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('honors public reply suppression without claiming contact delivery (internal=%s)', async (suppressInternalNotifications) => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    const { propagateBundleMasterStatus } = await import('./ticketBundleUtils');
    const suppression = { suppressContactNotifications: true, suppressInternalNotifications };
    await addTicketCommentWithCache(
      'ticket-1', 'Silent reply', false, false, false,
      suppression, undefined, undefined, undefined,
      { statusId: 'status-open-2', ...suppression },
    );
    expect(withTransactionMock).toHaveBeenCalledTimes(1);
    expect(propagateBundleMasterStatus).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ tenant: 'tenant-1' }), 'ticket-1',
      expect.objectContaining({ status_id: 'status-open-2' }),
      expect.objectContaining(suppression),
    );
    for (const eventType of ['TICKET_COMMENT_ADDED', 'TICKET_UPDATED', 'TICKET_STATUS_CHANGED']) {
      const publisher = eventType === 'TICKET_COMMENT_ADDED' ? publishEventMock : publishWorkflowEventMock;
      expect(publisher.mock.calls.map(([event]) => event)).toEqual(expect.arrayContaining([
        expect.objectContaining({ eventType, payload: expect.objectContaining({
          suppressContactNotifications: true,
          suppressInternalNotifications,
        }) }),
      ]));
    }
    const updatedEvent = publishWorkflowEventMock.mock.calls
      .map(([event]) => event).find((event) => event.eventType === 'TICKET_UPDATED');
    expect(updatedEvent.payload).not.toHaveProperty('contactNotificationCarriedByComment');
    const statusActivity = auditLogInserts.find((row) => row.event_type === 'TICKET_STATUS_CHANGED');
    expect(JSON.parse(String(statusActivity?.details ?? '{}')).notification_suppression).toEqual({
      suppress_contact_notifications: true,
      suppress_internal_notifications: suppressInternalNotifications,
    });
  });

  it.each([
    { suppressContactNotifications: false, suppressInternalNotifications: false },
    { suppressContactNotifications: true, suppressInternalNotifications: false },
    { suppressContactNotifications: true, suppressInternalNotifications: true },
  ])('carries selected suppression to the reopened bundle master: %j', async (suppression) => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(buildTrx({
        currentTicket: { master_ticket_id: 'master-1' },
        bundleMaster: { ticket_id: 'master-1', status_id: 'closed-1', is_closed: true },
      })),
    );

    await addTicketCommentWithCache(
      'ticket-1', 'Child reply', false, false, false,
      suppression, undefined, undefined, undefined,
      { statusId: 'status-open-2', ...suppression },
    );

    expect(withTransactionMock).toHaveBeenCalledTimes(1);
    expect(await lastTrx('tickets').where({ ticket_id: 'master-1' }).first()).toMatchObject({
      status_id: 'status-open-1', is_closed: false,
    });
    // Exercise the real child-reply helper, master write, transition snapshots,
    // and after-commit publisher, including the flags consumed by both staff
    // email and in-app status-entered notification rules.
    const masterTransitions = publishWorkflowEventMock.mock.calls
      .map(([event]) => event)
      .filter((event) => event.eventType === 'TICKET_STATUS_CHANGED' && event.payload.ticketId === 'master-1');
    expect(masterTransitions).toHaveLength(1);
    expect(masterTransitions[0]).toMatchObject({
      payload: {
        previousStatusId: 'closed-1',
        newStatusId: 'status-open-1',
        ...suppression,
      },
      ctx: { tenantId: 'tenant-1' },
    });
  });

  it.each([false, true])('rejects internal-only suppression before writing a paired comment (internal=%s)', async (isInternal) => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    await expect(addTicketCommentWithCache(
      'ticket-1', 'Reply', isInternal, false, false,
      { suppressContactNotifications: false, suppressInternalNotifications: true },
      undefined, undefined, undefined,
      { statusId: 'status-open-2', suppressContactNotifications: true },
    )).rejects.toThrow('suppressInternalNotifications requires suppressContactNotifications');
    expect(ticketUpdates).toEqual([]);
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects internal-only status suppression before automatic contact suppression (internal=%s)', async (isInternal) => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    await expect(addTicketCommentWithCache(
      'ticket-1', 'Reply', isInternal, false, false,
      undefined, undefined, undefined, undefined,
      { statusId: 'status-open-2', suppressInternalNotifications: true },
    )).rejects.toThrow('suppressInternalNotifications requires suppressContactNotifications');
    expect(ticketUpdates).toEqual([]);
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });

  it("honors the caller's checkbox flags for an internal note's paired status change", async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Internal note"}]',
      true, // internal note: no comment email reaches the customer
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { statusId: 'status-open-2', suppressContactNotifications: false, suppressInternalNotifications: false },
    );

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_UPDATED',
        payload: expect.objectContaining({
          ticketId: 'ticket-1',
          suppressContactNotifications: false,
          suppressInternalNotifications: false,
        }),
      }),
    );
  });

  it("honors a ticked 'Don't notify the customer' checkbox for an internal note's paired status change", async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Internal note"}]',
      true,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { statusId: 'status-open-2', suppressContactNotifications: true, suppressInternalNotifications: false },
    );

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_UPDATED',
        payload: expect.objectContaining({
          ticketId: 'ticket-1',
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
        }),
      }),
    );
    // An internal note sends the customer no comment email, so nothing carries
    // their copy: the ticked checkbox is the whole reason, and absolute.
    const updatedEvent = publishWorkflowEventMock.mock.calls
      .map((call: any[]) => call[0])
      .find((event: any) => event?.eventType === 'TICKET_UPDATED');
    expect(updatedEvent.payload).not.toHaveProperty('contactNotificationCarriedByComment');
  });

  it("tells the activity timeline the customer heard the status change in the comment", async () => {
    // The timeline renders `notification_suppression` as "silent — contact not
    // notified". For this flow that sentence would be false, so the row carries
    // the reason the customer's copy was dropped: the comment is their notice.
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Reply"}]',
      false, // public comment
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { statusId: 'status-open-2' },
    );

    const statusActivity = auditLogInserts.find(
      (row) => row.event_type === 'TICKET_STATUS_CHANGED',
    );
    expect(statusActivity).toBeDefined();
    expect(JSON.parse(String(statusActivity?.details ?? '{}')).notification_suppression).toEqual({
      suppress_contact_notifications: true,
      suppress_internal_notifications: false,
      contact_notification_carried_by_comment: true,
    });
  });

  it('records a silent action when comment emails are disabled, without an update fallback', async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(buildTrx({ commentEmailsDisabled: true })));

    await addTicketCommentWithCache(
      'ticket-1', 'Reply', false, false, false,
      undefined, undefined, undefined, undefined, { statusId: 'status-open-2' },
    );

    const statusActivity = auditLogInserts.find((row) => row.event_type === 'TICKET_STATUS_CHANGED');
    expect(statusActivity).toBeDefined();
    expect(JSON.parse(String(statusActivity?.details ?? '{}')).notification_suppression).toEqual({
      suppress_contact_notifications: true,
      suppress_internal_notifications: false,
    });
    // The event keeps its explicit suppression regardless of comment settings.
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TICKET_UPDATED',
      payload: expect.objectContaining({ contactNotificationCarriedByComment: true, suppressContactNotifications: true }),
    }));
  });

  it.each([false, true])('carries internal suppression=%s through the status transition publisher', async (suppressInternalNotifications) => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    await addTicketCommentWithCache(
      'ticket-1', 'Internal note', true, false, false,
      undefined, undefined, undefined, undefined,
      { statusId: 'status-open-2', suppressContactNotifications: true, suppressInternalNotifications },
    );

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TICKET_STATUS_CHANGED',
      payload: expect.objectContaining({
        suppressContactNotifications: true,
        suppressInternalNotifications,
      }),
    }));
  });

  it('leaves an internal note’s suppressed status change reading as genuinely silent', async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Internal note"}]',
      true, // internal note: nothing carries the customer's copy
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { statusId: 'status-open-2', suppressContactNotifications: true, suppressInternalNotifications: false },
    );

    const statusActivity = auditLogInserts.find(
      (row) => row.event_type === 'TICKET_STATUS_CHANGED',
    );
    expect(statusActivity).toBeDefined();
    expect(JSON.parse(String(statusActivity?.details ?? '{}')).notification_suppression).toEqual({
      suppress_contact_notifications: true,
      suppress_internal_notifications: false,
    });
  });

  it('refuses a status change scheduled together with the comment, with no writes', async () => {
    const { addTicketCommentInTransaction } = await import('./optimizedTicketActions');
    const trx = buildTrx({});

    await expect(
      addTicketCommentInTransaction(trx, currentUser, 'tenant-1', {
        ticketId: 'ticket-1',
        content: '[{"type":"paragraph","content":"Reply"}]',
        isInternal: false,
        isResolution: false,
        schedule: { publishAt: new Date(Date.now() + 3_600_000).toISOString(), timeZone: 'UTC' },
        statusAfterPosting: { statusId: 'status-open-2' },
      }),
    ).rejects.toThrow(/scheduled/);

    expect(ticketUpdates).toEqual([]);
  });

  it('refuses a status rider from a client-portal principal, with no writes', async () => {
    // The picker is an MSP composer control, but the action is directly
    // invocable: a portal contact who may comment must not reach a board
    // status through it (the portal's own action refuses statuses that are
    // not portal-selectable, and updateTicketWithCache refuses portal
    // sessions outright).
    const { addTicketCommentInTransaction } = await import('./optimizedTicketActions');
    const trx = buildTrx({});
    const portalUser = { ...currentUser, user_type: 'client', contact_id: 'contact-1' };

    await expect(
      addTicketCommentInTransaction(trx, portalUser, 'tenant-1', {
        ticketId: 'ticket-1',
        content: '[{"type":"paragraph","content":"Reply"}]',
        isInternal: false,
        isResolution: false,
        statusAfterPosting: { statusId: 'status-open-2' },
      }),
    ).rejects.toThrow(/Permission denied/);

    expect(ticketUpdates).toEqual([]);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });

  it('is a no-op when the chosen status matches the one the ticket is already on', async () => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    const result = await addTicketCommentWithCache(
      'ticket-1',
      '[{"type":"paragraph","content":"Reply"}]',
      false,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      // Same status the ticket (status-open-1) is already on.
      { statusId: 'status-open-1' },
    );

    expect(result).toEqual(expect.objectContaining({ comment_id: 'comment-1' }));
    expect(ticketUpdates.find((update) => 'status_id' in update)).toBeUndefined();
    expect(publishWorkflowEventMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'TICKET_UPDATED' }),
    );
  });
});

describe('comment + time entry in one transaction', () => {
  const writer = vi.fn();
  const publishEvents = vi.fn();
  const time = { durationMinutes: 15, serviceId: 'service-1' };
  const REPLY = '[{"type":"paragraph","content":[{"type":"text","text":"Replaced the fuser","styles":{}}]}]';

  beforeEach(async () => {
    vi.clearAllMocks();
    ticketUpdates.length = 0;
    afterCommitHooksQueue.length = 0;
    currentUser = {
      user_id: 'user-1', username: 'pat.agent', first_name: 'Pat', last_name: 'Agent',
      tenant: 'tenant-1', user_type: 'internal', seat_reader: false,
    };
    hasPermissionMock.mockResolvedValue(true);
    resolveBundleRulesMock.mockReset().mockResolvedValue([]);
    createTenantKnexMock.mockResolvedValue({ knex: { any: true } });
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({})));
    publishEvents.mockReset().mockResolvedValue(undefined);
    writer.mockReset().mockResolvedValue({ entryIds: ['entry-1'], publishEvents });
    const { registerCommentTimeEntryWriter } = await import('../lib/commentTimeEntryHooks');
    registerCommentTimeEntryWriter(writer);
  });

  afterEach(async () => {
    const { clearCommentTimeEntryWriterForTest } = await import('../lib/commentTimeEntryHooks');
    clearCommentTimeEntryWriterForTest();
  });

  async function post(options: {
    content?: string; isInternal?: boolean; schedule?: any; statusId?: string; timeEntry?: any;
  } = {}) {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
    return addTicketCommentWithCache(
      'ticket-1', options.content ?? REPLY, options.isInternal ?? false, false, false,
      undefined, options.schedule, undefined, undefined,
      options.statusId ? { statusId: options.statusId } : null,
      'timeEntry' in options ? options.timeEntry : time,
    );
  }

  it('hands the writer the comment transaction, after the comment and before the status', async () => {
    let statusWrittenFirst: boolean | null = null;
    writer.mockImplementation(async () => {
      statusWrittenFirst = ticketUpdates.some((update) => 'status_id' in update);
      expect(publishEvents).not.toHaveBeenCalled();
      return { entryIds: ['entry-1'], publishEvents };
    });

    await post({ statusId: 'closed-done' });

    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer.mock.calls[0][0]).toBe(lastTrx);
    expect(writer.mock.calls[0][1]).toMatchObject({
      tenant: 'tenant-1', ticketId: 'ticket-1', commentId: 'comment-1', input: time, notes: 'Replaced the fuser',
    });
    expect(statusWrittenFirst).toBe(false);
    expect(ticketUpdates.some((update) => update.status_id === 'closed-done')).toBe(true);
    expect(publishEvents).toHaveBeenCalledTimes(1);
  });

  it('returns the refusal and publishes nothing when the time entry cannot be created', async () => {
    const { CommentTimeEntryError } = await import('../lib/commentTimeEntryHooks');
    writer.mockRejectedValue(new CommentTimeEntryError({ actionError: 'The time sheet is locked' } as never));

    await expect(post({ statusId: 'status-open-2' })).resolves.toEqual({ actionError: 'The time sheet is locked' });
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(ticketUpdates.some((update) => 'status_id' in update)).toBe(false);
  });

  it('refuses time on a scheduled comment, from a portal user, and with no writer registered', async () => {
    await expect(post({ schedule: { publishAt: '2099-01-01T00:00:00.000Z', timeZone: 'UTC' } })).rejects.toThrow('scheduled comment');

    currentUser = { ...currentUser, user_type: 'client' };
    expect(await post()).toHaveProperty('permissionError');
    currentUser = { ...currentUser, user_type: 'internal' };

    const { clearCommentTimeEntryWriterForTest } = await import('../lib/commentTimeEntryHooks');
    clearCommentTimeEntryWriterForTest();
    await expect(post()).rejects.toThrow('No comment time entry writer');

    expect(writer).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('never copies internal text into the notes', async () => {
    await post({ isInternal: true });
    expect(writer.mock.calls[0][1].notes).toBeNull();

    await post({ isInternal: true, timeEntry: { ...time, workDescription: 'Printer work' } });
    expect(writer.mock.calls[1][1].notes).toBe('Printer work');
  });

  it('notifies exactly as the same comment without time', async () => {
    const published = () => publishEventMock.mock.calls.map(([event]) => {
      const { occurredAt: _at, timestamp: _ts, ...payload } = event.payload;
      return { eventType: event.eventType, payload };
    });
    await post({ timeEntry: undefined });
    const plain = published();
    expect(writer).not.toHaveBeenCalled();
    publishEventMock.mockClear();
    await post();
    expect(plain.length).toBeGreaterThan(0);
    expect(published()).toEqual(plain);
  });
});
