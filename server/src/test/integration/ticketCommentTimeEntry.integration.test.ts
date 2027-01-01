/**
 * A ticket comment that logs time, through the real scheduling write path: the comment, the entry, the
 * link and any status change commit together, and whatever refuses the entry leaves no comment behind.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant } from '../../../test-utils/testDataFactory';
import { createBoard, createPeriod, createStopwatchUser, createTicket, grantPermissions, seedBucketClient } from './stopwatch/stopwatchTestSeed';

const { publishEvent } = vi.hoisted(() => ({ publishEvent: vi.fn(async (_event: any) => undefined) }));

vi.mock('@alga-psa/core/secrets', () => {
  const getSecret = vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || '');
  return {
    getSecret,
    getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
    secretProvider: { getSecret },
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent,
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

let currentUser: any = null;
vi.mock('@alga-psa/auth', async () => {
  const rbac = await vi.importActual<typeof import('@alga-psa/auth/rbac')>('@alga-psa/auth/rbac');
  const asUser = (action: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(currentUser.tenant, () => action(currentUser, { tenant: currentUser.tenant }, ...args));
  };
  // The contract-line resolver must get its user from the integration's own binding, never a session.
  const identity = await vi.importActual<any>('../../../../packages/auth/src/lib/apiKeyUserContext');
  return { ...rbac, ...identity, getCurrentUser: vi.fn(async () => identity.getApiKeyUserOverride() ?? null), getSession: vi.fn(async () => null), withAuth: asUser, withOptionalAuth: asUser, withAuthCheck: asUser };
});

let db: Knex;
let tenantId: string;
let serviceId: string;
let clientId: string;
let contractLineId: string;
let boardId: string;
let openStatusId: string;
let closedStatusId: string;
let ticketId: string;
let periodId: string;
let addTicketCommentWithCache: any;
let findCommentsByTicketId: any;
let findCommentById: any;
let fetchTimeEntriesForTicketCore: any;
let deleteTimeEntryCore: any;
let stopwatch: typeof import('@alga-psa/scheduling/lib/stopwatch/stopwatchCore');

const table = (name: string) => tenantDb(db, tenantId).table(name);
const isoDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
// A zone where it is around midday now, so a short entry ending now never crosses midnight.
const middayZone = () => {
  const shift = new Date().getUTCHours() - 12;
  return shift === 0 ? 'UTC' : `Etc/GMT${shift > 0 ? '+' : '-'}${Math.abs(shift)}`;
};
const REPLY = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Replaced the fuser', styles: {} }] }]);

async function createAgent(permissions?: Array<{ resource: string; action: string }>) {
  const userId = permissions
    ? await createUserWith(permissions)
    : await createStopwatchUser(db, tenantId, `agent${randomUUID().slice(0, 6)}`, middayZone());
  await grantPermissions(db, tenantId, userId, [{ resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'update' }]);
  return { ...(await table('users').where({ user_id: userId }).first()), roles: [] };
}

async function createUserWith(permissions: Array<{ resource: string; action: string }>) {
  const { createUser } = await import('../../../test-utils/testDataFactory');
  const userId = await createUser(db, tenantId, {
    email: `${randomUUID()}@example.com`, first_name: 'No', last_name: 'Time', user_type: 'internal', timezone: middayZone(),
  });
  if (permissions.length) await grantPermissions(db, tenantId, userId, permissions);
  return userId;
}

const post = (timeEntry: any, options: { isInternal?: boolean; closeTo?: string } = {}) =>
  addTicketCommentWithCache(
    ticketId, REPLY, options.isInternal ?? false, Boolean(options.closeTo), Boolean(options.closeTo),
    undefined, null, undefined, undefined, options.closeTo ? { statusId: options.closeTo } : null, timeEntry,
  );

const comments = () => table('comments').where({ ticket_id: ticketId });
const entries = () => table('time_entries').where({ work_item_id: ticketId });

beforeAll(async () => {
  db = await createTestDbConnection();
  tenantId = await createTenant(db, 'Comment time entry');
  ({ clientId, serviceId, contractLineId } = await seedBucketClient(db, tenantId));
  await table('contract_line_services').insert({ tenant: tenantId, contract_line_id: contractLineId, service_id: serviceId });
  periodId = await createPeriod(db, tenantId, isoDay(-3), isoDay(4));
  boardId = await createBoard(db, tenantId, true);
  const seeder = await createUserWith([]);
  [openStatusId, closedStatusId] = [randomUUID(), randomUUID()];
  for (const [index, [statusId, name, isClosed]] of ([[openStatusId, 'Open', false], [closedStatusId, 'Closed', true]] as const).entries()) {
    await table('statuses').insert({
      tenant: tenantId, status_id: statusId, name, status_type: 'ticket', item_type: 'ticket',
      is_closed: isClosed, is_default: !isClosed, order_number: index + 1, board_id: boardId, created_by: seeder,
    });
  }
  await table('board_close_rules').insert({ tenant: tenantId, board_id: boardId, require_time_entry: true });

  const { registerCommentTimeEntryIntegration } = await import('@alga-psa/msp-composition/tickets/registerCommentTimeEntryIntegration');
  registerCommentTimeEntryIntegration();
  ({ addTicketCommentWithCache } = await import('@alga-psa/tickets/actions/optimizedTicketActions'));
  ({ findCommentsByTicketId, findCommentById } = await import('@alga-psa/tickets/actions/comment-actions/commentActions'));
  ({ fetchTimeEntriesForTicketCore } = await import('@alga-psa/scheduling/actions/timeEntryTicketActions'));
  ({ deleteTimeEntryCore } = await import('@alga-psa/scheduling/lib/timeEntryWriteCore'));
  stopwatch = await import('@alga-psa/scheduling/lib/stopwatch/stopwatchCore');
});

afterAll(async () => {
  await db?.destroy();
});

beforeEach(async () => {
  publishEvent.mockClear();
  ({ ticketId } = await createTicket(db, tenantId, { boardId, clientId }));
  await table('tickets').where({ ticket_id: ticketId }).update({ status_id: openStatusId });
  currentUser = await createAgent();
});

describe('comment with time', () => {
  it('commits the comment, the entry and the link, readable from both sides until the entry is deleted', async () => {
    const comment = await post({ durationMinutes: 2, serviceId });
    expect(comment).toHaveProperty('comment_id');

    const [entry] = await entries();
    expect(entry).toMatchObject({
      user_id: currentUser.user_id, service_id: serviceId, billable_duration: 2,
      approval_status: 'DRAFT', notes: 'Replaced the fuser', work_item_type: 'ticket',
    });
    expect(new Date(entry.end_time).getTime() - new Date(entry.start_time).getTime()).toBe(120_000);
    expect(entry.time_sheet_id).toBeTruthy();
    // Resolved by the same resolver a manual entry uses.
    expect(entry.contract_line_id).toBe(contractLineId);
    expect(entry.contract_line_source).toMatch(/^auto_/);
    expect(publishEvent.mock.calls.map(([event]) => event.eventType)).toContain('TIME_ENTRY_CREATED');

    const [read] = await findCommentsByTicketId(ticketId);
    expect(read.time_entries).toEqual([{ entry_id: entry.entry_id, minutes: 2 }]);
    expect((await findCommentById(comment.comment_id)).time_entries).toEqual(read.time_entries);
    const summary = await fetchTimeEntriesForTicketCore(currentUser, tenantId, db, ticketId);
    expect(summary.entries[0].source_comment_id).toBe(comment.comment_id);

    await db.transaction((trx) => deleteTimeEntryCore(trx, tenantId, entry.entry_id));
    expect(await table('comment_time_entries').where({ entry_id: entry.entry_id })).toEqual([]);
    expect(await comments()).toHaveLength(1);
  });

  it('shows the time on a comment only to readers the Time list shows the entry to', async () => {
    const author = currentUser;
    const comment = await post({ durationMinutes: 2, serviceId });
    const shown = async () => {
      const summary = await fetchTimeEntriesForTicketCore(currentUser, tenantId, db, ticketId);
      const [listed] = await findCommentsByTicketId(ticketId);
      const single = await findCommentById(comment.comment_id);
      expect(single.time_entries).toEqual(listed.time_entries);
      expect((listed.time_entries ?? []).map((entry: any) => entry.entry_id))
        .toEqual(summary.entries.map((entry: any) => entry.entry_id));
      return listed.time_entries?.length ?? 0;
    };
    expect(await shown()).toBe(1);

    // A colleague with time_entry:read, who does not manage the author.
    currentUser = await createAgent();
    expect(await shown()).toBe(0);

    const teamId = randomUUID();
    await table('teams').insert({ tenant: tenantId, team_id: teamId, team_name: 'Bench', manager_id: currentUser.user_id });
    await table('team_members').insert({ tenant: tenantId, team_id: teamId, user_id: author.user_id });
    expect(await shown()).toBe(1);

    currentUser = await createAgent([]);
    expect((await findCommentsByTicketId(ticketId))[0].time_entries).toBeUndefined();
  });

  it('keeps internal text out of the entry, and honors non-billable', async () => {
    await post({ durationMinutes: 2, serviceId, isBillable: false, workDescription: 'Printer' }, { isInternal: true });
    expect((await entries())[0]).toMatchObject({ notes: 'Printer', billable_duration: 0 });
  });

  it('satisfies "Require time entry" when the same submit closes the ticket', async () => {
    const refused = await post(undefined, { closeTo: closedStatusId });
    expect(JSON.stringify(refused)).toContain('Ticket cannot be closed');
    expect(await comments()).toHaveLength(0);

    expect(await post({ durationMinutes: 1, serviceId }, { closeTo: closedStatusId })).toHaveProperty('comment_id');
    expect((await table('tickets').where({ ticket_id: ticketId }).first()).status_id).toBe(closedStatusId);
  });
});

describe('a refused entry leaves no comment', () => {
  const expectNothingWritten = async () => {
    expect(await comments()).toHaveLength(0);
    expect(await entries()).toHaveLength(0);
    expect(publishEvent).not.toHaveBeenCalled();
  };

  it('without time_entry:create', async () => {
    currentUser = await createAgent([{ resource: 'time_entry', action: 'read' }]);
    expect(await post({ durationMinutes: 2, serviceId })).toHaveProperty('permissionError');
    await expectNothingWritten();
  });

  it('without a service or a duration', async () => {
    expect(await post({ durationMinutes: 2 })).toHaveProperty('actionError');
    expect(await post({ durationMinutes: 0, serviceId })).toHaveProperty('actionError');
    await expectNothingWritten();
  });

  it('when it would cross midnight', async () => {
    expect(await post({ durationMinutes: 24 * 60 - 1, serviceId })).toMatchObject({ actionError: expect.stringContaining('same day') });
    await expectNothingWritten();
  });

  it('on a submitted sheet, or with no period for today', async () => {
    await table('time_sheets').insert({
      tenant: tenantId, id: randomUUID(), period_id: periodId, user_id: currentUser.user_id, approval_status: 'SUBMITTED',
    });
    expect(await post({ durationMinutes: 2, serviceId })).toMatchObject({ actionError: expect.stringContaining('Submitted') });

    currentUser = await createAgent();
    await table('time_periods').where({ period_id: periodId }).update({ start_date: isoDay(-30), end_date: isoDay(-20) });
    try {
      expect(await post({ durationMinutes: 2, serviceId })).toMatchObject({ actionError: expect.stringContaining('No time period') });
    } finally {
      await table('time_periods').where({ period_id: periodId }).update({ start_date: isoDay(-3), end_date: isoDay(4) });
    }
    await expectNothingWritten();
  });
});

describe('with the stopwatch', () => {
  async function runningSession(minutesAgo: number, onTicket = ticketId) {
    return db.transaction((trx) => stopwatch.startSession(
      trx, tenantId, currentUser.user_id, { workItemType: 'ticket', workItemId: onTicket },
      { now: new Date(Date.now() - minutesAgo * 60_000) },
    ));
  }
  const status = async (id: string) => (await table('time_tracking_sessions').where({ session_id: id }).first()).status;

  it('logs the shown duration and closes the session', async () => {
    const { session_id } = await runningSession(10);
    expect(await post({ durationMinutes: 7, serviceId, stopwatchSessionId: session_id })).toHaveProperty('comment_id');
    expect(await entries()).toEqual([expect.objectContaining({ billable_duration: 7, notes: 'Replaced the fuser' })]);
    expect(await status(session_id)).toBe('logged');
  });

  it('links one entry per work day when the session crossed midnight', async () => {
    const { session_id } = await runningSession(24 * 60);
    const comment = await post({ durationMinutes: 24 * 60, serviceId, stopwatchSessionId: session_id });
    expect(comment).toHaveProperty('comment_id');
    expect(await entries()).toHaveLength(2);
    expect(await table('comment_time_entries').where({ comment_id: comment.comment_id })).toHaveLength(2);
  });

  it('stays running when the entry is refused, and is never logged twice or from another ticket', async () => {
    const other = await createTicket(db, tenantId, { boardId, clientId });
    const elsewhere = await runningSession(5, other.ticketId);
    expect(await post({ durationMinutes: 5, serviceId, stopwatchSessionId: elsewhere.session_id })).toHaveProperty('actionError');
    expect(await status(elsewhere.session_id)).toBe('running');

    currentUser = await createAgent();
    const { session_id } = await runningSession(5);
    expect(await post({ durationMinutes: 5, stopwatchSessionId: session_id })).toHaveProperty('actionError');
    expect(await status(session_id)).toBe('running');

    await db.transaction((trx) => stopwatch.discardSession(trx, tenantId, currentUser.user_id, session_id));
    expect(await post({ durationMinutes: 5, serviceId, stopwatchSessionId: session_id }))
      .toMatchObject({ actionError: expect.stringContaining('already closed') });
    expect(await comments()).toHaveLength(0);
  });
});
