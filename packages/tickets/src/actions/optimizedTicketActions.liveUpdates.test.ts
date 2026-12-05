import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createInstance } from 'i18next';
import { AUTO_CLOSE_TICKET_AUTHORIZATION } from '../lib/ticketUpdateAuthorization';

let currentUser: any;
let currentLocale = 'en';
const localesRoot = path.resolve(__dirname, '../../../../server/public/locales');
const locales = readdirSync(localesRoot).filter(locale =>
  readdirSync(path.join(localesRoot, locale)).includes('features'));
const ticketMessages = (locale: string) => JSON.parse(readFileSync(path.join(localesRoot, locale, 'features/tickets.json'), 'utf8'));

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

// The human-work guard is covered against a real database in T043; this fake DB has no users table.
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({
  assertHumanWorkAssignee: vi.fn(async () => undefined),
  assertHumanWorkOwner: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({
  resolveSeatAssigneeAudience: vi.fn(async () => null),
  restrictToSeatAudience: vi.fn((query: unknown) => query),
  assertActorMayAssign: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', () => ({
  publishTicketTransitionsAfterCommit: vi.fn(async () => []),
  captureTicketTransitionSnapshot: vi.fn(async () => null),
}));

vi.mock('@alga-psa/auth', async () => {
  const { localizeActionError } = await import('../../../auth/src/lib/localizeActionError');
  return {
    withAuth: (action: any) => async (...args: any[]) =>
      localizeActionError(await action(currentUser, { tenant: currentUser.tenant }, ...args)),
  };
});

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const i18n = createInstance();
    await i18n.init({ lng: currentLocale, fallbackLng: false, resources: {
      [currentLocale]: { 'features/tickets': ticketMessages(currentLocale) },
    } });
    return { t: i18n.getFixedT(currentLocale, namespace) };
  },
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

// This suite supplies policy results at the resolver boundary; its fake DB only
// models ticket/comment persistence. Policy lookup failures must propagate.
vi.mock('@alga-psa/authorization/bundles/service', () => ({
  // LEVERAGE: pattern authorization-snapshot-test-fixture — repeated bundle snapshot adapters can move to a shared test helper.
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
  // Seat work revisions are covered against a real database in coManagedSeatTicketNativeReassignment.db.test.ts.
  recordTicketAssigneeChange: vi.fn(async () => null),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (query: any) => query,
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
  // After-commit publication dispatch re-reads the comment on a fresh connection.
  getConnection: async () => lastTrx,
}));

// The resource helper imports the facade directly rather than the db barrel.
vi.mock('../../../db/src/lib/tenantDb', () => ({
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table) }),
}));

let lastTrx: any;

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('@alga-psa/validation', () => ({
  validateData: (_schema: unknown, value: unknown) => value,
}));

vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({
  convertBlockNoteToMarkdown: vi.fn(async () => 'Resolution text'),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: (...args: any[]) => publishEventMock(...args),
  publishWorkflowEvent: (...args: any[]) => publishWorkflowEventMock(...args),
  // Comment-publication outbox replay (persisted intent, dispatched after commit).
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
  getRedisClient: vi.fn(async () => ({
    publish: publishRedisMock,
    disconnect: disconnectRedisMock,
  })),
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
  // The real helper publishes through publishWorkflowEvent with the event's own idempotency key.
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
  assertCloseResolutionComment: vi.fn(async () => undefined),
}));

vi.mock('./ticketBundleUtils', () => ({
  maybeReopenBundleMasterFromChildReply: vi.fn(async () => undefined),
  revertBundlePropagationForChild: vi.fn(async () => undefined),
  previewBundleStatusPropagation: vi.fn(async () => ({
    mode: 'sync_updates',
    masterTicketId: '',
    newStatusId: '',
    crossesBoundary: null,
    affectedChildren: [],
    unaffectedChildren: [],
  })),
  // Non-boundary propagation is the legacy mirror-to-all-children path; mirror
  // it here so the live-update fan-out assertions keep exercising the shared
  // registry contract without a real database.
  propagateBundleMasterStatus: vi.fn(
    async (
      trx: any,
      ctx: { tenant: string; user: { user_id: string } },
      masterId: string,
      updateData: Record<string, unknown>,
    ) => {
      const { registerAfterCommit } = await import('@alga-psa/db');
      const { publishTicketUpdate, diffTicketFields } = await import('../lib/liveUpdates');

      const propagateFields: Record<string, unknown> = {};
      for (const key of ['status_id', 'assigned_to', 'priority_id', 'closed_by', 'closed_at']) {
        if (Object.prototype.hasOwnProperty.call(updateData, key)) {
          propagateFields[key] = updateData[key];
        }
      }
      if (Object.keys(propagateFields).length === 0) {
        return { propagated: false, action: null, affectedChildIds: [] };
      }

      const childRows = await trx('tickets')
        .where({ master_ticket_id: masterId })
        .select(['ticket_id', 'status_id', 'assigned_to', 'priority_id', 'closed_at', 'closed_by']);

      const childPublishes = childRows
        .map((child: Record<string, unknown>) => ({
          ticketId: child.ticket_id as string,
          updatedFields: diffTicketFields(child, propagateFields),
        }))
        .filter((publish: { updatedFields: string[] }) => publish.updatedFields.length > 0);

      const propagate = { ...propagateFields, updated_by: ctx.user.user_id, updated_at: new Date().toISOString() };
      await trx('tickets').where({ master_ticket_id: masterId }).update(propagate);

      for (const publish of childPublishes) {
        registerAfterCommit(
          trx,
          () =>
            publishTicketUpdate({
              tenantId: ctx.tenant,
              ticketId: publish.ticketId,
              updatedFields: publish.updatedFields,
              updatedBy: { userId: ctx.user.user_id, displayName: 'Test User' },
              updatedAt: propagate.updated_at as string,
            }),
          `ticket-live-update ticket=${publish.ticketId}`,
        );
      }

      return {
        propagated: false,
        action: null,
        affectedChildIds: childRows.map((child: Record<string, unknown>) => child.ticket_id as string),
      };
    },
  ),
}));

import {
  resetTicketUpdatePublisherClientForTests,
  setTicketUpdateEventBusLoaderForTests,
} from '../lib/liveUpdates';

function makeTicket(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: 'ticket-1',
    tenant: 'tenant-1',
    title: 'Original title',
    status_id: 'status-1',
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
  bundleSettings?: Record<string, unknown> | undefined;
  childTickets?: Array<Record<string, unknown>>;
  boards?: Array<{ board_id: string; is_inactive: boolean }>;
  tenantSettings?: Record<string, unknown>;
  resources?: Array<Record<string, unknown>>;
  teamLead?: string | null;
}) {
  const currentTicket = { ...makeTicket(), ...(params.currentTicket ?? {}) };
  const resources = params.resources ?? [];
  const boards = params.boards ?? [{ board_id: 'board-1', is_inactive: false }, { board_id: 'board-2', is_inactive: false }];
  let childTickets = (params.childTickets ?? []).map((child) => ({ ...child }));
  const bundleSettings = params.bundleSettings;

  const ticketsTable = {
    select() {
      return {
        where: vi.fn(() => ({
          first: vi.fn(async () => ({ response_state: currentTicket.response_state ?? null })),
        })),
      };
    },
    where(whereArgs: Record<string, unknown>) {
      if ('ticket_id' in whereArgs) {
        const query = {
          forUpdate: vi.fn(() => query),
          first: vi.fn(async () => ({ ...currentTicket })),
          update: vi.fn((data: Record<string, unknown>) => {
            ticketUpdates.push(data);
            Object.assign(currentTicket, data, { updated_at: '2026-05-07T12:00:00.000Z' });
            return makeUpdateResult(1, [{ ...currentTicket }]);
          }),
        };
        return query;
      }

      if ('master_ticket_id' in whereArgs) {
        return {
          select: vi.fn(async (columns: string[]) =>
            childTickets.map((child) =>
              columns.reduce<Record<string, unknown>>((acc, column) => {
                acc[column] = child[column];
                return acc;
              }, {})
            )
          ),
          update: vi.fn((data: Record<string, unknown>) => {
            childTickets = childTickets.map((child) => ({ ...child, ...data }));
            return makeUpdateResult(childTickets.length, childTickets.length);
          }),
        };
      }

      throw new Error(`Unexpected tickets.where args: ${JSON.stringify(whereArgs)}`);
    },
  };

  const statusesTable = {
    where(whereArgs: Record<string, unknown>) {
      return {
        first: vi.fn(async () => {
          if (whereArgs.status_id === currentTicket.status_id) {
            return makeStatus(String(currentTicket.status_id), false);
          }

          return makeStatus(String(whereArgs.status_id), false);
        }),
      };
    },
  };

  const bundleSettingsTable = {
    where: vi.fn(() => ({
      first: vi.fn(async () => bundleSettings),
    })),
  };

  // The inserted comment row: attachment reconciliation locks it, the
  // publication intent is written onto it, and after commit the dispatch
  // re-reads it (jsonb payload) and marks it dispatched.
  const commentRow: Record<string, any> = { comment_id: 'comment-1', ticket_id: 'ticket-1', note: '', publish_state: 'published' };
  const commentRowQuery: any = {
    whereNull: () => commentRowQuery,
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
    if (table === 'tickets') {
      return ticketsTable;
    }

    if (table === 'statuses') {
      return statusesTable;
    }

    if (table === 'boards') {
      const boardsBuilder: any = {
        select: vi.fn(() => boardsBuilder),
        where: vi.fn((whereArgs: Record<string, unknown>) => ({
          first: vi.fn(async () => boards.find((board) => board.board_id === whereArgs.board_id)),
        })),
      };
      return boardsBuilder;
    }

    if (table === 'priorities') {
      return {
        where: vi.fn(() => ({
          first: vi.fn(async () => ({ priority_name: 'Normal', is_from_itil_standard: false })),
        })),
      };
    }

    if (table === 'tenant_settings') {
      return { select: () => ({ first: async () => params.tenantSettings }) };
    }

    if (table === 'ticket_bundle_settings') {
      return bundleSettingsTable;
    }

    if (table === 'teams') {
      return { where: () => ({ first: async () => ({ manager_id: params.teamLead === undefined ? 'lead-1' : params.teamLead }) }) };
    }

    if (table === 'team_members') {
      const query: any = {
        where: () => query,
        andWhere: () => query,
        select: async () => [{ user_id: 'lead-1' }, { user_id: 'member-1' }],
      };
      return query;
    }

    if (table === 'ticket_resources') {
      return {
        where: (where: Record<string, unknown>) => {
          let matches = (row: Record<string, unknown>) => Object.entries(where).every(([key, value]) => row[key] === value);
          const query: any = {
            whereIn: (key: string, values: unknown[]) => {
              const previous = matches;
              matches = row => previous(row) && values.includes(row[key]);
              return query;
            },
            delete: async () => {
              const remaining = resources.filter(row => !matches(row));
              resources.splice(0, resources.length, ...remaining);
            },
            select: async () => resources.filter(matches).map(row => ({ ...row })),
          };
          return query;
        },
        insert: async (input: Record<string, unknown> | Array<Record<string, unknown>>) => {
          for (const row of Array.isArray(input) ? input : [input]) {
            if (!row.assigned_to) throw new Error('ticket_resources.assigned_to is NOT NULL');
            expect(row.assigned_to).toBe(currentTicket.assigned_to);
            expect(row.additional_user_id).not.toBe(row.assigned_to);
            resources.push(row);
          }
        },
      };
    }

    if (table === 'ticket_audit_logs') {
      return {
        insert: vi.fn(async (row: Record<string, unknown>) => {
          auditLogInserts.push(row);
          return undefined;
        }),
      };
    }

    if (table === 'comment_threads') {
      return {
        insert: vi.fn(async () => undefined),
      };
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
      // No draft uploads in these scenarios.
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
  trx.raw = vi.fn(async () => ({
    rows: [{ comment_id: 'comment-1', thread_id: 'thread-1' }],
  }));
  return trx;
}

describe('updateTicketWithCache live updates', () => {
  beforeEach(async () => {
    currentLocale = 'en';
    await resetTicketUpdatePublisherClientForTests();
    vi.clearAllMocks();
    auditLogInserts.length = 0;
    ticketUpdates.length = 0;
    afterCommitHooksQueue.length = 0;
    setTicketUpdateEventBusLoaderForTests(async () => ({
      getRedisClient: vi.fn(async () => ({
        publish: publishRedisMock,
        disconnect: disconnectRedisMock,
      })),
    }));
    delete process.env.LIVE_TICKET_UPDATES_DISABLED;
    currentUser = {
      user_id: 'user-1',
      username: 'pat.agent',
      first_name: 'Pat',
      last_name: 'Agent',
      tenant: 'tenant-1',
      user_type: 'internal',
      seat_reader: false, // a loaded staff row: the write resolves its author with no seat SQL
    };
    hasPermissionMock.mockResolvedValue(true);
    resolveBundleRulesMock.mockReset().mockResolvedValue([]);
    createTenantKnexMock.mockResolvedValue({ knex: { any: true } });
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({})));
  });

  it('T004: successful update publishes exactly one live update with only changed fields', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(
        buildTrx({
          currentTicket: makeTicket({
            title: 'Original title',
            status_id: 'status-1',
          }),
        })
      )
    );

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(
      updateTicketWithCache('ticket-1', {
        title: 'Original title',
        status_id: 'status-2',
      })
    ).resolves.toBe('success');

    expect(publishRedisMock).toHaveBeenCalledTimes(1);
    expect(publishRedisMock).toHaveBeenCalledWith(
      'alga-psa:ticket-updates:tenant-1:ticket-1',
      expect.stringContaining('"updatedFields":["status_id"]')
    );
  });

  it.each([false, true])('drops a cleared principal unless a team is supplied (explicit team: %s)', async (explicitTeam) => {
    const resources = [{ ticket_id: 'ticket-1', assigned_to: 'old-user', additional_user_id: 'member-1', role: 'team_member' }];
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({
      currentTicket: makeTicket({ assigned_to: 'old-user', assigned_team_id: 'team-1' }),
      resources,
    })));
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    expect(await updateTicketWithCache('ticket-1', {
      assigned_to: null,
      ...(explicitTeam ? { assigned_team_id: 'team-2' } : {}),
    })).toBe('success');
    expect(resources).toEqual(explicitTeam ? [expect.objectContaining({ assigned_to: 'lead-1', additional_user_id: 'member-1' })] : []);
    const assignments = publishWorkflowEventMock.mock.calls.map(([event]) => event).filter(event => event.eventType === 'TICKET_ASSIGNED');
    expect(assignments).toHaveLength(explicitTeam ? 1 : 0);
    if (explicitTeam) expect(assignments[0].payload).toMatchObject({ newAssigneeId: 'lead-1', assignedTeamId: 'team-2' });
  });

  it('keeps a person-only reassignment individual when the ticket retains its team', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({
      currentTicket: makeTicket({ assigned_to: 'old-user', assigned_team_id: 'team-1' }),
    })));
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    expect(await updateTicketWithCache('ticket-1', { assigned_to: 'explicit-user' })).toBe('success');
    const assignments = publishWorkflowEventMock.mock.calls.map(([event]) => event).filter(event => event.eventType === 'TICKET_ASSIGNED');
    expect(assignments).toHaveLength(1);
    expect(assignments[0].payload).toMatchObject({ previousAssigneeId: 'old-user', newAssigneeId: 'explicit-user' });
    expect(assignments[0].payload).not.toHaveProperty('assignedTeamId');
  });

  it('announces a team change once while preserving the principal and old resources', async () => {
    const resources = [{ ticket_id: 'ticket-1', assigned_to: 'explicit-user', additional_user_id: 'old-member', role: 'support' }];
    const trx = buildTrx({ currentTicket: makeTicket({ assigned_to: 'explicit-user', assigned_team_id: 'team-1' }), resources });
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(trx));
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    expect(await updateTicketWithCache('ticket-1', { assigned_team_id: 'team-2' })).toBe('success');
    expect(resources.map(row => row.additional_user_id).sort()).toEqual(['lead-1', 'member-1', 'old-member']);
    expect(resources.every(row => row.assigned_to === 'explicit-user')).toBe(true);
    const assignments = () => publishWorkflowEventMock.mock.calls.map(([event]) => event).filter(event => event.eventType === 'TICKET_ASSIGNED');
    expect(assignments()).toHaveLength(1);
    expect(assignments()[0].payload).toMatchObject({ newAssigneeId: 'explicit-user', assignedTeamId: 'team-2' });
    expect(assignments()[0].payload.changes).not.toHaveProperty('assigned_team_id');
    expect(await updateTicketWithCache('ticket-1', { assigned_team_id: 'team-2' })).toBe('success');
    expect(assignments()).toHaveLength(1);
    expect(resources).toHaveLength(3);
  });

  it('allows explicitly clearing both team and principal', async () => {
    const resources = [{ ticket_id: 'ticket-1', assigned_to: 'old-user', additional_user_id: 'member-1' }];
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({
      currentTicket: makeTicket({ assigned_to: 'old-user', assigned_team_id: 'team-1' }), resources,
    })));
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    expect(await updateTicketWithCache('ticket-1', { assigned_to: null, assigned_team_id: null })).toBe('success');
    expect(resources).toEqual([]);
    expect(publishWorkflowEventMock.mock.calls.some(([event]) => event.eventType === 'TICKET_ASSIGNED')).toBe(false);
  });

  it('drops a leadless team without an assignment announcement', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({
      currentTicket: makeTicket({ assigned_to: 'old-user', assigned_team_id: 'team-1' }), teamLead: null,
    })));
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    expect(await updateTicketWithCache('ticket-1', { assigned_to: null })).toBe('success');
    expect(publishWorkflowEventMock.mock.calls.some(([event]) => event.eventType === 'TICKET_ASSIGNED')).toBe(false);
  });

  it.each(locales)('localizes a team-only sync child refusal in %s before writes or events', async locale => {
    currentLocale = locale;
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({
      currentTicket: makeTicket({ master_ticket_id: 'master-1', assigned_to: null }),
      bundleSettings: { mode: 'sync_updates' },
    })));
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    const expected = ticketMessages(locale).errors.action.bundledAssignmentLocked;
    expect(expected).toBeTruthy();
    if (locale !== 'en') expect(expected).not.toBe(ticketMessages('en').errors.action.bundledAssignmentLocked);
    expect(await updateTicketWithCache('ticket-1', { assigned_team_id: 'team-1' })).toEqual({
      messageKey: 'features/tickets:errors.action.bundledAssignmentLocked',
      actionError: expected,
    });
    expect(ticketUpdates).toEqual([]);
    expect(auditLogInserts).toEqual([]);
    expect(afterCommitHooksQueue).toEqual([]);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(publishRedisMock).not.toHaveBeenCalled();
  });

  it.each([
    { patch: { assigned_to: 'user-2' }, fields: 'assigned_to' },
    { patch: { status_id: 'status-2', assigned_team_id: 'team-1' }, fields: 'status_id, assigned_to' },
  ])('preserves the explicit bundle-lock refusal for $fields', async ({ patch, fields }) => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(buildTrx({
      currentTicket: makeTicket({ master_ticket_id: 'master-1', assigned_to: null }),
      bundleSettings: { mode: 'sync_updates' },
    })));
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    expect(await updateTicketWithCache('ticket-1', patch)).toEqual({
      actionError: `This ticket is bundled; workflow fields are locked (${fields}). Update the master ticket instead.`,
    });
    expect(ticketUpdates).toEqual([]);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(publishRedisMock).not.toHaveBeenCalled();
  });

  it('status clock: a status change includes the status_changed_at CASE patch in the tickets UPDATE', async () => {
    let capturedTrx: any;
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      capturedTrx = buildTrx({ currentTicket: makeTicket({ status_id: 'status-1' }) });
      return callback(capturedTrx);
    });

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(updateTicketWithCache('ticket-1', { status_id: 'status-2' })).resolves.toBe('success');

    expect(ticketUpdates[0]).toHaveProperty('status_changed_at');
    expect(capturedTrx.raw).toHaveBeenCalledWith(
      expect.stringContaining('CASE WHEN status_id IS DISTINCT FROM ?::uuid THEN ?::timestamptz ELSE status_changed_at END'),
      ['status-2', expect.any(String)]
    );
  });

  it('status clock: an update that does not write status_id never touches status_changed_at', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(updateTicketWithCache('ticket-1', { title: 'Renamed' })).resolves.toBe('success');

    expect(ticketUpdates[0]).toMatchObject({ title: 'Renamed' });
    expect(ticketUpdates[0]).not.toHaveProperty('status_changed_at');
  });

  it('rejects moving a ticket onto an inactive board and writes nothing', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(buildTrx({ boards: [{ board_id: 'board-1', is_inactive: false }, { board_id: 'board-2', is_inactive: true }] }))
    );

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    const result = await updateTicketWithCache('ticket-1', { board_id: 'board-2', status_id: 'status-2' });

    expect(result).toEqual(
      expect.objectContaining({ actionError: 'The destination board is inactive. Choose an active board.' })
    );
    expect(ticketUpdates).toHaveLength(0);
    expect(publishRedisMock).not.toHaveBeenCalled();
  });

  it('moves a ticket onto an active board', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(updateTicketWithCache('ticket-1', { board_id: 'board-2', status_id: 'status-2' })).resolves.toBe('success');

    expect(ticketUpdates[0]).toMatchObject({ board_id: 'board-2', status_id: 'status-2' });
  });

  it('T005: permission failure results in zero live-update publishes', async () => {
    hasPermissionMock.mockResolvedValue(false);

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    // Expected failures return a typed action error instead of throwing.
    const result = await updateTicketWithCache('ticket-1', { status_id: 'status-2' });
    expect(result).toEqual(
      expect.objectContaining({ permissionError: 'Permission denied: Cannot update ticket' })
    );

    expect(publishRedisMock).not.toHaveBeenCalled();
  });

  it('T007: rejects a client-portal caller before any permission check or ticket access', async () => {
    currentUser = { ...currentUser, user_id: 'client-user-1', user_type: 'client' };

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    const result = await updateTicketWithCache('ticket-1', { status_id: 'status-2' });

    expect(result).toEqual(
      expect.objectContaining({ permissionError: 'Permission denied: operation not available in client portal' })
    );
    expect(hasPermissionMock).not.toHaveBeenCalled();
    expect(createTenantKnexMock).not.toHaveBeenCalled();
  });

  it('T006: bundled child sync publishes one live update per affected child', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(
        buildTrx({
          currentTicket: makeTicket({
            ticket_id: 'parent-1',
            status_id: 'status-1',
          }),
          bundleSettings: {
            tenant: 'tenant-1',
            master_ticket_id: 'parent-1',
            mode: 'sync_updates',
          },
          childTickets: [
            makeTicket({ ticket_id: 'child-1', master_ticket_id: 'parent-1', status_id: 'status-1' }),
            makeTicket({ ticket_id: 'child-2', master_ticket_id: 'parent-1', status_id: 'status-2' }),
          ],
        })
      )
    );

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(updateTicketWithCache('parent-1', { status_id: 'status-2' })).resolves.toBe('success');

    const channels = publishRedisMock.mock.calls.map((call) => call[0]);
    expect(channels).toContain('alga-psa:ticket-updates:tenant-1:parent-1');
    expect(channels.filter((channel) => channel === 'alga-psa:ticket-updates:tenant-1:child-1')).toHaveLength(1);
    expect(channels).not.toContain('alga-psa:ticket-updates:tenant-1:child-2');
  });

  it('T024: suppressed bundled master close publishes no per-child close events (master event carries the flags)', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(
        buildTrx({
          currentTicket: makeTicket({
            ticket_id: 'parent-1',
            status_id: 'status-1',
          }),
          bundleSettings: {
            tenant: 'tenant-1',
            master_ticket_id: 'parent-1',
            mode: 'sync_updates',
          },
          childTickets: [
            makeTicket({ ticket_id: 'child-1', master_ticket_id: 'parent-1', status_id: 'status-1' }),
            makeTicket({ ticket_id: 'child-2', master_ticket_id: 'parent-1', status_id: 'closed-status-1' }),
          ],
        })
      )
    );

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(
      updateTicketWithCache(
        'parent-1',
        { status_id: 'closed-status-1' },
        {
          suppressContactNotifications: true,
          suppressInternalNotifications: true,
        }
      )
    ).resolves.toBe('success');

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_CLOSED',
        payload: expect.objectContaining({
          ticketId: 'parent-1',
          suppressContactNotifications: true,
          suppressInternalNotifications: true,
        }),
      })
    );
    // Children never publish TICKET_CLOSED of their own — the master's event
    // (with flags) drives child requester handling in the close subscriber.
    // A silent close must not fan out events a normal close doesn't.
    expect(
      publishWorkflowEventMock.mock.calls.some(
        ([event]) =>
          event.eventType === 'TICKET_CLOSED' &&
          (event.payload?.ticketId === 'child-1' || event.payload?.ticketId === 'child-2')
      )
    ).toBe(false);

    // Child live UI updates still fire for the changed child only.
    const channels = publishRedisMock.mock.calls.map((call) => call[0]);
    expect(channels.filter((channel) => channel === 'alga-psa:ticket-updates:tenant-1:child-1')).toHaveLength(1);
    expect(channels).not.toContain('alga-psa:ticket-updates:tenant-1:child-2');
  });

  it('T007: live-update kill switch skips Redis publish without blocking the ticket update', async () => {
    process.env.LIVE_TICKET_UPDATES_DISABLED = '1';

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(updateTicketWithCache('ticket-1', { status_id: 'status-2' })).resolves.toBe('success');

    expect(publishRedisMock).not.toHaveBeenCalled();
  });

  it('accepts contact-only suppression and publishes it on TICKET_UPDATED without changing dedupe behavior', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');

    await expect(
      updateTicketWithCache(
        'ticket-1',
        { title: 'Silently changed title' },
        { suppressContactNotifications: true }
      )
    ).resolves.toBe('success');

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_UPDATED',
        payload: expect.objectContaining({
          ticketId: 'ticket-1',
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
        }),
      })
    );
    const activityDetails = JSON.parse(String(auditLogInserts.at(-1)?.details ?? '{}'));
    expect(activityDetails.notification_suppression).toEqual({
      suppress_contact_notifications: true,
      suppress_internal_notifications: false,
    });
  });

  it('accepts full suppression and publishes it on TICKET_UPDATED', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');

    await expect(
      updateTicketWithCache(
        'ticket-1',
        { title: 'Fully silent title' },
        {
          suppressContactNotifications: true,
          suppressInternalNotifications: true,
        }
      )
    ).resolves.toBe('success');

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_UPDATED',
        payload: expect.objectContaining({
          suppressContactNotifications: true,
          suppressInternalNotifications: true,
        }),
      })
    );
  });

  it('rejects internal suppression unless contact suppression is also set', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');

    await expect(
      updateTicketWithCache(
        'ticket-1',
        { title: 'Invalid suppression request' },
        { suppressInternalNotifications: true }
      )
    ).rejects.toThrow('suppressInternalNotifications requires suppressContactNotifications');

    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });

  it('publishes default-false suppression flags when no suppression options are supplied', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');

    await expect(updateTicketWithCache('ticket-1', { title: 'Normal title' })).resolves.toBe('success');

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_UPDATED',
        payload: expect.objectContaining({
          suppressContactNotifications: false,
          suppressInternalNotifications: false,
        }),
      })
    );
    const activityDetails = JSON.parse(String(auditLogInserts.at(-1)?.details ?? '{}'));
    expect(activityDetails.notification_suppression).toBeUndefined();
  });

  it('propagates suppression flags on a non-closing status update without error', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');

    await expect(
      updateTicketWithCache(
        'ticket-1',
        { status_id: 'status-2' },
        { suppressContactNotifications: true }
      )
    ).resolves.toBe('success');

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_UPDATED',
        payload: expect.objectContaining({
          changes: expect.objectContaining({
            status_id: { old: 'status-1', new: 'status-2' },
          }),
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
        }),
      })
    );
  });

  it('publishes suppression flags on TICKET_ASSIGNED', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');

    await expect(
      updateTicketWithCache(
        'ticket-1',
        { assigned_to: 'user-2' },
        {
          suppressContactNotifications: true,
          suppressInternalNotifications: true,
        }
      )
    ).resolves.toBe('success');

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_ASSIGNED',
        payload: expect.objectContaining({
          newAssigneeId: 'user-2',
          suppressContactNotifications: true,
          suppressInternalNotifications: true,
        }),
      })
    );
  });

  it('publishes suppression flags on TICKET_CLOSED', async () => {
    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(
      updateTicketWithCache(
        'ticket-1',
        { status_id: 'closed-status-1' },
        { suppressContactNotifications: true }
      )
    ).resolves.toBe('success');

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_CLOSED',
        payload: expect.objectContaining({
          ticketId: 'ticket-1',
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
        }),
      })
    );
    // The resolution subscriber publishes the stage once for every close surface.
    expect(publishWorkflowEventMock.mock.calls.filter(([event]) => event.eventType.startsWith('TICKET_SLA_STAGE_'))).toEqual([]);
  });

  it('validates and publishes the specific resolution paired with a close', async () => {
    const { updateTicketInTransaction } = await import('./optimizedTicketActions');
    const { withTransaction } = await import('@alga-psa/db');
    const { assertCloseResolutionComment } = await import('../lib/validateTicketClosure');
    await expect(withTransaction({} as any, trx => updateTicketInTransaction(
      trx, currentUser, 'tenant-1', 'ticket-1',
      { status_id: 'closed-status-1' }, { resolutionCommentId: 'comment-1' },
    ))).resolves.toBe('success');

    expect(assertCloseResolutionComment).toHaveBeenCalledWith(
      expect.anything(), 'tenant-1', 'ticket-1', 'comment-1', 'user-1',
    );
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TICKET_CLOSED',
      payload: expect.objectContaining({ resolutionCommentId: 'comment-1' }),
    }));
  });

  it('creates and pairs a resolution within the close transaction', async () => {
    const { resolveTicketWithComment } = await import('./optimizedTicketActions');
    await expect(resolveTicketWithComment(
      'ticket-1',
      'closed-status-1',
      { content: '[{"type":"paragraph","content":"Resolved"}]', isInternal: false },
    )).resolves.toBe('success');
    expect(withTransactionMock).toHaveBeenCalledTimes(1);
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TICKET_CLOSED',
      payload: expect.objectContaining({ resolutionCommentId: 'comment-1' }),
    }));
  });

  it('rejects a paired resolution when the update does not close the ticket', async () => {
    const { updateTicketInTransaction } = await import('./optimizedTicketActions');
    const { withTransaction } = await import('@alga-psa/db');
    await expect(withTransaction({} as any, trx => updateTicketInTransaction(
      trx, currentUser, 'tenant-1', 'ticket-1',
      { title: 'Updated' }, { resolutionCommentId: 'comment-1' },
    ))).rejects.toThrow('A paired resolution comment requires a user-initiated ticket close');
    expect(ticketUpdates).toEqual([]);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });

  it.each(['lookup failure', 'record outside bundle scope'] as const)(
    'refuses a comment without writes or events on %s', async (scenario) => {
      if (scenario === 'lookup failure') {
        resolveBundleRulesMock.mockRejectedValue(new Error('bundle policy database unavailable'));
      } else {
        resolveBundleRulesMock.mockResolvedValue([
          { id: 'selected-clients', resource: 'ticket', action: 'update', templateKey: 'selected_clients', selectedClientIds: ['other-client'] },
        ]);
      }
      const connection = buildTrx({});
      const trx = Object.assign(vi.fn(connection), connection);
      withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback(trx));
      const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

      const result = addTicketCommentWithCache(
        'ticket-1', '[{"type":"paragraph","content":"Resolution text"}]', false, true, true,
      );
      if (scenario === 'lookup failure') {
        await expect(result).rejects.toThrow('bundle policy database unavailable');
      } else {
        await expect(result).resolves.toEqual({ permissionError: 'Permission denied: Cannot access ticket' });
      }

      expect(resolveBundleRulesMock).toHaveBeenCalledWith(trx, {
        tenant: 'tenant-1', userId: 'user-1', apiKeyId: null,
      });
      expect(trx).not.toHaveBeenCalledWith('comment_threads');
      expect(trx).not.toHaveBeenCalledWith('comments');
      expect(ticketUpdates).toEqual([]);
      expect(auditLogInserts).toEqual([]);
      expect(afterCommitHooksQueue).toEqual([]);
      expect(publishEventMock).not.toHaveBeenCalled();
      expect(publishWorkflowEventMock).not.toHaveBeenCalled();
      expect(publishRedisMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'contact notifications',
      options: { suppressContactNotifications: true },
      expectedInternalSuppression: false,
    },
    {
      label: 'contact and internal notifications',
      options: {
        suppressContactNotifications: true,
        suppressInternalNotifications: true,
      },
      expectedInternalSuppression: true,
    },
  ])('publishes selected suppression flags for a closing resolution comment ($label)', async ({
    options,
    expectedInternalSuppression,
  }) => {
    const { addTicketCommentWithCache } = await import('./optimizedTicketActions');

    await expect(
      addTicketCommentWithCache(
        'ticket-1',
        '[{"type":"paragraph","content":"Resolution text"}]',
        false,
        true,
        true,
        options,
      ),
    ).resolves.toEqual(expect.objectContaining({ comment_id: 'comment-1' }));

    // Dispatched after commit from the persisted intent, with a durable event id.
    expect(publishEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_COMMENT_ADDED',
        payload: expect.objectContaining({
          ticketId: 'ticket-1',
          suppressContactNotifications: true,
          suppressInternalNotifications: expectedInternalSuppression,
        }),
      }),
      expect.objectContaining({ strict: true }),
    );
  });

  it('clears a pending response state when closing the ticket', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(
        buildTrx({
          currentTicket: makeTicket({
            status_id: 'status-1',
            response_state: 'awaiting_client',
          }),
        })
      )
    );

    const { updateTicketWithCache } = await import('./optimizedTicketActions');
    await expect(
      updateTicketWithCache('ticket-1', { status_id: 'closed-status-1' })
    ).resolves.toBe('success');

    expect(ticketUpdates[0]).toEqual({
      status_id: 'closed-status-1',
      status_changed_at: expect.anything(),
      response_state: null,
      updated_at: expect.anything(),
      updated_by: 'user-1',
    });
    expect(publishRedisMock).toHaveBeenCalledWith(
      'alga-psa:ticket-updates:tenant-1:ticket-1',
      expect.stringContaining('"updatedFields":["status_id","response_state"]')
    );
    expect(publishWorkflowEventMock).toHaveBeenCalledWith({
      eventType: 'TICKET_RESPONSE_STATE_CHANGED',
      ctx: expect.objectContaining({
        tenantId: 'tenant-1',
        occurredAt: expect.any(String),
        actor: { actorType: 'USER', actorUserId: 'user-1' },
      }),
      payload: {
        ticketId: 'ticket-1',
        userId: 'user-1',
        previousResponseState: 'awaiting_client',
        newResponseState: null,
        previousState: 'awaiting_client',
        newState: null,
        trigger: 'close',
      },
    });
  });
  it('keeps the existing USER event actor for auto-close capability updates', async () => {
    const trx = buildTrx({
      currentTicket: makeTicket({ status_id: 'status-1', response_state: 'awaiting_client' }),
    });

    const { updateTicketInTransaction } = await import('./optimizedTicketActions');
    const systemUser = { ...currentUser, user_id: 'system-user-1' };
    // Run inside the mocked withTransaction so registerAfterCommit hooks flush.
    const { withTransaction } = await import('@alga-psa/db');
    withTransactionMock.mockImplementation(async (_db: any, callback: (t: any) => Promise<any>) => callback(trx));
    await expect(
      withTransaction({ any: true } as any, (t: any) =>
        updateTicketInTransaction(
          t,
          systemUser,
          'tenant-1',
          'ticket-1',
          { status_id: 'closed-status-1' },
          undefined,
          undefined,
          AUTO_CLOSE_TICKET_AUTHORIZATION,
        ),
      ),
    ).resolves.toBe('success');

    // Main always published a USER actor here; a SYSTEM actor would be a native regression.
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_RESPONSE_STATE_CHANGED',
        ctx: expect.objectContaining({
          tenantId: 'tenant-1',
          actor: { actorType: 'USER', actorUserId: 'system-user-1' },
        }),
        payload: expect.objectContaining({ ticketId: 'ticket-1', newResponseState: null, trigger: 'close' }),
      }),
    );
  });
  it('rejects serialized attempts to forge trusted update authority', async () => {
    const trx = buildTrx({
      currentTicket: makeTicket({ status_id: 'status-1', response_state: 'awaiting_client' }),
    });
    const { updateTicketInTransaction } = await import('./optimizedTicketActions');

    await expect(updateTicketInTransaction(
      trx,
      { ...currentUser, user_id: 'system-user-1' },
      'tenant-1',
      'ticket-1',
      { status_id: 'closed-status-1' },
      { systemActor: true, systemAuthorization: { source: 'auto_close' } } as any,
    )).rejects.toThrow('Unsupported ticket update option');
    expect(ticketUpdates).toHaveLength(0);
  });

  describe('comment response state (shared engine)', () => {
    const plainContent = '[{"type":"paragraph","content":"Reply"}]';

    it('moves the state and emits one change event when tracking is enabled', async () => {
      withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(buildTrx({ currentTicket: makeTicket({ response_state: 'awaiting_internal' }) }))
      );
      const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
      await addTicketCommentWithCache('ticket-1', plainContent, false, false);

      expect(ticketUpdates).toContainEqual({ response_state: 'awaiting_client' });
      const changed = publishWorkflowEventMock.mock.calls.filter(
        ([event]: any[]) => event?.eventType === 'TICKET_RESPONSE_STATE_CHANGED'
      );
      expect(changed).toHaveLength(1);
      expect(changed[0][0].payload).toEqual(
        expect.objectContaining({
          previousResponseState: 'awaiting_internal',
          newResponseState: 'awaiting_client',
          trigger: 'comment',
          userId: 'user-1',
        })
      );
    });

    it.each([
      ['the tenant_settings column', { ticket_display_settings: { responseStateTrackingEnabled: false } }],
      [
        'the nested settings.ticketing.display path',
        { ticket_display_settings: {}, settings: { ticketing: { display: { responseStateTrackingEnabled: false } } } },
      ],
    ])('does not write state or emit when tracking is disabled via %s', async (_label, tenantSettings) => {
      withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(
          buildTrx({
            currentTicket: makeTicket({ response_state: 'awaiting_internal' }),
            tenantSettings,
          })
        )
      );
      const { addTicketCommentWithCache } = await import('./optimizedTicketActions');
      await addTicketCommentWithCache('ticket-1', plainContent, false, false);

      expect(ticketUpdates.filter((u) => 'response_state' in u)).toEqual([]);
      expect(
        publishWorkflowEventMock.mock.calls.filter(([event]: any[]) => event?.eventType === 'TICKET_RESPONSE_STATE_CHANGED')
      ).toEqual([]);
    });
  });
});
