import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A mailbox owner's reply fetched before its ticket exists, through the real V1 queue, consumer and
 * job processor over an in-memory Redis and `email_processed_messages`. Only the fetch and the
 * in-app processing are faked; the provider does not matter here.
 */
const state = vi.hoisted(() => ({
  records: [] as any[],
  ready: [] as string[],
  delayed: [] as Array<{ score: number; value: string }>,
  dlq: [] as string[],
  fetchMessage: null as unknown as (id: string) => Promise<any>,
  outcomes: [] as any[],
}));
const processInboundEmailInAppMock = vi.hoisted(() => vi.fn());

vi.mock('redis', () => ({
  createClient: () => {
    const pop = (raw: string | undefined) => {
      if (!raw) return JSON.stringify({ status: 'empty' });
      const job = JSON.parse(raw);
      return JSON.stringify({ status: 'claimed', claim: JSON.stringify({ job, originalPayload: raw, consumerId: 'c', claimedAt: '', leaseExpiresAt: '' }) });
    };
    const push = (key: string, value: string) => { (key.endsWith(':dlq') ? state.dlq : state.ready).push(value); };
    return {
      on: () => undefined,
      isOpen: true,
      isReady: true,
      connect: async () => undefined,
      disconnect: async () => undefined,
      rPush: async (key: string, value: string) => { push(key, value); return 1; },
      zRangeByScore: async () => [],
      eval: async (script: string, { arguments: [now] }: { arguments: string[] }) => {
        if (script.includes('RPOPLPUSH')) return pop(state.ready.pop());
        const due = state.delayed.filter((entry) => entry.score <= Number(now));
        state.delayed = state.delayed.filter((entry) => entry.score > Number(now));
        state.ready.unshift(...due.map((entry) => entry.value));
        return due.length;
      },
      multi: () => {
        const chain: any = { exec: async () => [] };
        for (const method of ['lRem', 'hDel', 'zRem']) chain[method] = () => chain;
        chain.rPush = (key: string, value: string) => { push(key, value); return chain; };
        chain.zAdd = (_key: string, entry: { score: number; value: string }) => { state.delayed.push(entry); return chain; };
        return chain;
      },
    };
  },
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecret: async () => null, getSecretProviderInstance: async () => ({}) }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({ raw: (sql: string) => sql, fn: { now: () => 'now' } }) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (table: string) => {
      const filters: Array<(row: any) => boolean> = [];
      const matches = () => state.records.filter((row) => filters.every((filter) => filter(row)));
      const builder: any = {
        where: (criteria: any) => {
          if (typeof criteria === 'object') filters.push((row) => Object.entries(criteria).every(([key, value]) => row[key] === value));
          return builder;
        },
        andWhere: () => builder,
        whereNull: () => builder,
        whereRaw: (sql: string, [value]: unknown[]) => {
          if (sql.includes('queueJobId')) filters.push((row) => JSON.parse(row.metadata).queueJobId === value);
          return builder;
        },
        first: async () => (table === 'email_processed_messages'
          ? matches()[0]
          : { id: 'provider-1', tenant: 'tenant-1', is_active: true, mailbox: 'tech@example.com' }),
        insert: async (row: any) => {
          if (state.records.some((existing) => existing.message_id === row.message_id)) throw Object.assign(new Error('duplicate'), { code: '23505' });
          state.records.push(row);
        },
        update: async (patch: any) => {
          if (table === 'email_processed_messages') matches().forEach((row) => Object.assign(row, patch));
          return 1;
        },
      };
      return builder;
    },
  }),
}));
vi.mock('../processInboundEmailInApp', () => ({ processInboundEmailInApp: processInboundEmailInAppMock }));
vi.mock('../inboundAuthTrust', () => ({ resolveInboundAuthTrust: async () => null }));
vi.mock('../EmailProviderLifecycleService', () => ({
  EmailProviderLifecycleService: class { recordSourceAccessSuccess = async () => undefined; },
}));
vi.mock('../providers/GmailAdapter', () => ({
  GmailAdapter: class {
    connect = async () => undefined;
    getMessageDetails = (id: string) => state.fetchMessage(id);
  },
}));
vi.mock('../inboundEmailMetrics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../inboundEmailMetrics')>()),
  recordMessageOutcome: (event: any) => { state.outcomes.push(event); },
}));

const NO_TICKET = {
  outcome: 'skipped', reason: 'self_notification', ticketMayFollow: true,
  diagnostics: { ownerReply: { eligible: false, failedGate: 'no_ticket_match' } },
};
const REPLIED = { outcome: 'replied', matchedBy: 'thread_headers', ticketId: 'ticket-1', commentId: 'comment-1', diagnostics: {} };

async function setup() {
  const { UnifiedInboundEmailQueueConsumer } = await import('../unifiedInboundEmailQueueConsumer');
  const { processUnifiedInboundEmailQueueJob } = await import('../unifiedInboundEmailQueueJobProcessor');
  const { enqueueUnifiedInboundEmailQueueJob } = await import('../unifiedInboundEmailQueue');
  const consumer = new UnifiedInboundEmailQueueConsumer({ blockSeconds: 0, handleJob: processUnifiedInboundEmailQueueJob });
  await enqueueUnifiedInboundEmailQueueJob({
    tenantId: 'tenant-1', providerId: 'provider-1', provider: 'google',
    pointer: { historyId: '1', emailAddress: 'tech@example.com', discoveredMessageIds: ['reply-1'] },
  });
  /** Everything the queue does in the given time, polled every 10 seconds. */
  const runFor = async (ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
      while (state.ready.length > 0) await consumer.runOnce();
      await consumer.runOnce();
      if (Date.now() >= end) return;
      vi.setSystemTime(Date.now() + 10_000);
    }
  };
  return { runFor, enqueueUnifiedInboundEmailQueueJob };
}

describe('owner reply that arrives before its ticket (V1 queue)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-11T00:00:00.000Z') });
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    Object.assign(state, { records: [], ready: [], delayed: [], dlq: [], outcomes: [] });
    state.fetchMessage = async (id) => ({ id: `<${id}@example.com>`, providerIdentity: id, provider: 'google', from: { email: 'tech@example.com' }, to: [], subject: 'Re: Printer', body: { text: '' } });
    processInboundEmailInAppMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('records the reply once when the ticket appears before the next look', async () => {
    processInboundEmailInAppMock.mockResolvedValueOnce(NO_TICKET).mockResolvedValue(REPLIED);
    const { runFor } = await setup();

    await runFor(0);
    // It waits as the skip it would end as, so nothing is lost if the job never comes back.
    expect(state.records).toMatchObject([{ processing_status: 'partial', error_message: 'skipped:self_notification' }]);
    expect(state.delayed).toHaveLength(1);

    await runFor(20_000);
    expect(processInboundEmailInAppMock).toHaveBeenCalledTimes(1);

    await runFor(10 * 60_000);
    expect(processInboundEmailInAppMock).toHaveBeenCalledTimes(2);
    expect(state.records).toMatchObject([{ processing_status: 'success', ticket_id: 'ticket-1', error_message: null }]);
    expect(state.outcomes).toEqual([{ providerType: 'google', outcome: 'replied', reason: undefined }]);
    expect([state.ready, state.delayed, state.dlq]).toEqual([[], [], []]);
  });

  it('ends as the usual skip after three looks when no ticket comes', async () => {
    processInboundEmailInAppMock.mockResolvedValue(NO_TICKET);
    const { runFor } = await setup();

    await runFor(10 * 60_000);

    expect(processInboundEmailInAppMock).toHaveBeenCalledTimes(3);
    expect(state.records).toMatchObject([{ processing_status: 'partial', error_message: 'skipped:self_notification' }]);
    expect(JSON.parse(state.records[0].metadata).ownerReply.failedGate).toBe('no_ticket_match');
    expect(state.outcomes).toEqual([{ providerType: 'google', outcome: 'skipped', reason: 'self_notification' }]);
    expect([state.ready, state.delayed, state.dlq]).toEqual([[], [], []]);
  });

  it('stays a skip, not a dead letter, when the message cannot be fetched again', async () => {
    processInboundEmailInAppMock.mockResolvedValue(NO_TICKET);
    const { runFor } = await setup();
    await runFor(0);

    state.fetchMessage = async () => { throw new Error('mail server is down'); };
    await runFor(10 * 60_000);

    expect(state.records).toMatchObject([{ processing_status: 'partial', error_message: 'skipped:self_notification' }]);
    expect([state.ready, state.delayed, state.dlq]).toEqual([[], [], []]);
  });

  it('lets other mail through while it waits, and ignores a second delivery of the same message', async () => {
    processInboundEmailInAppMock.mockImplementation(async ({ emailData }: any) => (emailData.id.includes('reply') ? NO_TICKET : REPLIED));
    const { runFor, enqueueUnifiedInboundEmailQueueJob } = await setup();
    await runFor(0);

    for (const id of ['other-1', 'reply-1']) {
      await enqueueUnifiedInboundEmailQueueJob({
        tenantId: 'tenant-1', providerId: 'provider-1', provider: 'google',
        pointer: { historyId: '2', emailAddress: 'tech@example.com', discoveredMessageIds: [id] },
      });
    }
    await runFor(0);

    expect(state.records.map((row) => [row.message_id.includes('other'), row.processing_status])).toEqual([[false, 'partial'], [true, 'success']]);
    expect(state.delayed).toHaveLength(1);
  });

  it('does not wait for any other skip', async () => {
    processInboundEmailInAppMock.mockResolvedValue({ outcome: 'skipped', reason: 'self_notification', diagnostics: {} });
    const { runFor } = await setup();

    await runFor(10 * 60_000);

    expect(processInboundEmailInAppMock).toHaveBeenCalledTimes(1);
  });
});
