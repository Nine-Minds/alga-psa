import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { EmailProviderError } from '@alga-psa/types';
import type { SendEmailParams } from '../../../lib/notifications/sendEventEmail';

// The task-comment counterpart of ticketEmailSubscriber.mentionEmails.test.ts: driven through
// handleProjectEvent over a fake tenantDb facade, with only the provider-facing sendEventEmail replaced.

const AUTHOR = '10000000-0000-4000-8000-000000000001';
const ASSIGNEE = '10000000-0000-4000-8000-000000000002';
const AGENT = '10000000-0000-4000-8000-000000000003';
const BOB = '10000000-0000-4000-8000-000000000004';
const CAROL = '10000000-0000-4000-8000-000000000005';
const TASK = '20000000-0000-4000-8000-000000000001';
const PROJECT = '20000000-0000-4000-8000-000000000002';
const MENTION_SUBTYPE_ID = 42;

const user = (user_id: string, name: string) =>
  ({ user_id, email: `${name}@example.com`, user_type: 'internal', first_name: name, last_name: 'User' });

const state = vi.hoisted(() => ({
  sends: [] as SendEmailParams[],
  send: vi.fn<(params: SendEmailParams) => Promise<void>>(),
  enqueue: vi.fn(async (_params: SendEmailParams, _options: { retryAfterMs?: number }) => undefined),
  users: [] as Array<Record<string, unknown>>,
  seats: [] as Array<Record<string, unknown>>,
  cannotReadProject: new Set<string>(),
  optedOut: [] as Array<{ user_id: string; subtype_id: number }>,
  failTable: null as string | null,
}));

const fakeKnex = { raw: (sql: string) => sql } as unknown as Knex;

function rowsFor(table: string, where: Record<string, unknown>, whereIn: Record<string, unknown[]>): unknown[] {
  if (table === state.failTable) throw new Error(`${table} is unavailable`);
  switch (table) {
    case 'project_tasks as t':
      return [{ task_id: TASK, task_name: 'Replace switch', assigned_to: ASSIGNEE, phase_id: 'phase-1', project_id: PROJECT, project_name: 'Office move' }];
    case 'task_resources as tr':
      return [{ user_id: AGENT, email: 'Agent@example.com ' }];
    case 'users':
      return state.users.filter((row) => (!where.user_id || row.user_id === where.user_id)
        && (!where.user_type || row.user_type === where.user_type)
        && (!whereIn.user_id || whereIn.user_id.includes(row.user_id)));
    case 'co_managed_seat_assignments as sa':
      return state.seats;
    case 'notification_subtypes':
      return [{ id: where.name === 'user-mentioned' ? MENTION_SUBTYPE_ID : 1, category_id: 1 }];
    case 'user_notification_preferences':
      return state.optedOut
        .filter((row) => row.subtype_id === where.subtype_id
          && (where.user_id ? row.user_id === where.user_id : whereIn.user_id?.includes(row.user_id)))
        .map((row) => ({ ...row, is_enabled: false }));
    default:
      return [];
  }
}

function makeBuilder(table: string) {
  let where: Record<string, unknown> = {};
  const whereIn: Record<string, unknown[]> = {};
  const rows = async () => rowsFor(table, where, whereIn);
  const builder: any = {
    select: () => builder,
    where: (added: unknown, value?: unknown) => {
      if (typeof added === 'string') where = { ...where, [added]: value };
      else if (added && typeof added === 'object') where = { ...where, ...added };
      return builder;
    },
    whereIn: (column: string, values: unknown[]) => { whereIn[column] = values; return builder; },
    whereNot: () => builder,
    andWhere: () => builder,
    whereNotNull: () => builder,
    first: async () => (await rows())[0],
    insert: async () => undefined,
    then: (onOk: (rows: unknown[]) => unknown, onErr?: (error: unknown) => unknown) => rows().then(onOk, onErr),
  };
  return builder;
}

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  tenantDb: () => ({
    table: (table: string) => makeBuilder(table),
    unscoped: (table: string) => makeBuilder(table),
    tenantJoin: () => undefined,
  }),
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
vi.mock('../../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: fakeKnex, tenant }),
}));
vi.mock('../../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: state.send,
}));
vi.mock('../../../lib/notifications/EventEmailRetryQueue', () => ({
  EventEmailRetryQueue: { getInstance: () => ({ isReady: () => true, enqueue: state.enqueue }) },
}));
vi.mock('../../../lib/notifications/projectNotificationAudience', () => ({
  filterRecipientsWhoCanReadProject: async (_db: unknown, _tenant: string, _projectId: string, userIds: string[]) =>
    userIds.filter((id) => !state.cannotReadProject.has(id)),
}));
vi.mock('../../../lib/utils/notificationLinkResolver', () => ({
  resolveNotificationLinks: async () => ({ internalUrl: 'https://example.com/msp/projects/mentioned' }),
}));
vi.mock('@alga-psa/tenancy/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tenancy/server')>()),
  resolveTenantAppBase: async () => ({ source: 'canonical', baseUrl: 'https://example.com' }),
}));

let tenantSequence = 0;

function commentEvent(mentioned: string[]): any {
  tenantSequence += 1;
  return {
    id: '30000000-0000-4000-8000-000000000001',
    eventType: 'TASK_COMMENT_ADDED',
    timestamp: '2026-12-21T10:00:00.000Z',
    payload: {
      tenantId: `40000000-0000-4000-8000-${String(tenantSequence).padStart(12, '0')}`,
      taskId: TASK,
      projectId: PROJECT,
      userId: AUTHOR,
      taskCommentId: '50000000-0000-4000-8000-000000000001',
      taskName: 'Replace switch',
      commentContent: JSON.stringify([{
        type: 'paragraph',
        content: mentioned.map((userId) => ({ type: 'mention', props: { userId } })),
      }]),
    },
  };
}

const mentionSends = () => state.sends.filter((send) => send.template === 'user-mentioned').map((send) => send.to);
const standardSends = () => state.sends.filter((send) => send.template === 'task-comment-added').map((send) => send.to);

/** Fails the given template's email to one address; every attempt is recorded in `sends`. */
function failSend(template: string, address: string, isRetryable: boolean) {
  state.send.mockImplementation(async (params) => {
    state.sends.push(params);
    if (params.template === template && params.to === address) {
      throw new EmailProviderError('Provider failure', 'test', 'test', isRetryable, 'TEST', { retryAfterMs: 1200 });
    }
  });
}

describe('mention emails for a new task comment', () => {
  let handleProjectEvent: (event: any) => Promise<void>;

  beforeAll(async () => {
    ({ projectEmailSubscriberTestHarness: { handleProjectEvent } } =
      await import('../../../lib/eventBus/subscribers/projectEmailSubscriber'));
  });

  beforeEach(() => {
    state.sends = [];
    state.send.mockReset().mockImplementation(async (params) => { state.sends.push(params); });
    state.enqueue.mockClear();
    state.users = [user(AUTHOR, 'author'), user(ASSIGNEE, 'assignee'), user(AGENT, 'agent'), user(BOB, 'bob'), user(CAROL, 'carol')];
    state.seats = [];
    state.cannotReadProject.clear();
    state.optedOut = [];
    state.failTable = null;
  });

  it('mails mentioned assignees only the comment email, and a mentioned outsider only the mention', async () => {
    await handleProjectEvent(commentEvent([ASSIGNEE, AGENT, BOB]));

    expect(standardSends()).toEqual(['assignee@example.com', 'Agent@example.com ']);
    expect(mentionSends()).toEqual(['bob@example.com']);
    expect(state.sends.at(-1)).toMatchObject({
      mailClass: 'project',
      recipientUserId: BOB,
      context: { mention: {
        author: 'author User', entityName: 'Replace switch', contextName: 'Office move', isTask: true,
        url: 'https://example.com/msp/projects/mentioned',
      } },
    });
  });

  it('mails only the user mentioned by name when the comment also has @everyone', async () => {
    await handleProjectEvent(commentEvent(['@everyone', BOB]));
    expect(mentionSends()).toEqual(['bob@example.com']);
  });

  it('sends no mention email for a comment with only @everyone', async () => {
    await handleProjectEvent(commentEvent(['@everyone']));
    expect(standardSends()).toHaveLength(2);
    expect(mentionSends()).toEqual([]);
  });

  it('resolves and mails the others when one mention email fails for good', async () => {
    failSend('user-mentioned', 'bob@example.com', false);

    await expect(handleProjectEvent(commentEvent([BOB, CAROL]))).resolves.toBeUndefined();

    expect(standardSends()).toHaveLength(2);
    expect(mentionSends()).toEqual(['bob@example.com', 'carol@example.com']);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('queues a retryable mention failure and resolves', async () => {
    failSend('user-mentioned', 'bob@example.com', true);

    await expect(handleProjectEvent(commentEvent([BOB]))).resolves.toBeUndefined();

    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: 'bob@example.com', template: 'user-mentioned' }), { retryAfterMs: 1200 },
    );
  });

  it('resolves when a mention lookup fails', async () => {
    state.failTable = 'co_managed_seat_assignments as sa';
    const error = vi.spyOn(logger, 'error');
    try {
      await expect(handleProjectEvent(commentEvent([BOB]))).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith('[ProjectEmailSubscriber] Mention emails failed', expect.objectContaining({
        error: expect.objectContaining({ message: 'co_managed_seat_assignments as sa is unavailable' }),
      }));
    } finally {
      error.mockRestore();
    }
    expect(standardSends()).toHaveLength(2);
    expect(mentionSends()).toEqual([]);
  });

  it('counts a comment email queued for retry as received', async () => {
    failSend('task-comment-added', 'assignee@example.com', true);

    await handleProjectEvent(commentEvent([ASSIGNEE]));

    expect(state.enqueue).toHaveBeenCalledOnce();
    expect(mentionSends()).toEqual([]);
  });

  it('mails the mention when the comment email did not reach the assignee', async () => {
    state.optedOut = [{ user_id: ASSIGNEE, subtype_id: 1 }];

    await handleProjectEvent(commentEvent([ASSIGNEE]));

    expect(standardSends()).toEqual(['Agent@example.com ']);
    expect(mentionSends()).toEqual(['assignee@example.com']);
  });

  it('skips the author, client users, seat technicians, opted-out users and anyone who cannot read the project', async () => {
    const [CLIENT, SEAT, OPTED_OUT] = ['client', 'seat', 'opted-out'];
    state.users.push({ ...user(CLIENT, 'client'), user_type: 'client' }, user(SEAT, 'seat'), user(OPTED_OUT, 'opted-out'));
    state.seats = [{
      user_id: SEAT, email: 'seat@example.com', assignment_state: 'active',
      arrangement_id: 'arrangement-1', arrangement_state: 'active', client_id: 'client-1',
    }];
    state.optedOut = [{ user_id: OPTED_OUT, subtype_id: MENTION_SUBTYPE_ID }];
    state.cannotReadProject.add(CAROL);

    await handleProjectEvent(commentEvent([AUTHOR, CLIENT, SEAT, OPTED_OUT, CAROL, BOB]));

    expect(mentionSends()).toEqual(['bob@example.com']);
  });
});
