import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ClaimedUnifiedInboundEmailQueueJob,
  FailUnifiedInboundEmailQueueJobResult,
} from '../unifiedInboundEmailQueue';
import { UnifiedInboundEmailQueueConsumer } from '../unifiedInboundEmailQueueConsumer';

const claimUnifiedInboundEmailQueueJobMock = vi.fn();
const ackUnifiedInboundEmailQueueJobMock = vi.fn();
const failUnifiedInboundEmailQueueJobMock = vi.fn();
const reclaimExpiredUnifiedInboundEmailQueueJobsMock = vi.fn();

vi.mock('../unifiedInboundEmailQueue', () => ({
  claimUnifiedInboundEmailQueueJob: (...args: any[]) => claimUnifiedInboundEmailQueueJobMock(...args),
  ackUnifiedInboundEmailQueueJob: (...args: any[]) => ackUnifiedInboundEmailQueueJobMock(...args),
  failUnifiedInboundEmailQueueJob: (...args: any[]) => failUnifiedInboundEmailQueueJobMock(...args),
  deferUnifiedInboundEmailQueueJob: vi.fn(),
  promoteDueUnifiedInboundEmailQueueJobs: vi.fn(async () => 0),
  reclaimExpiredUnifiedInboundEmailQueueJobs: (...args: any[]) =>
    reclaimExpiredUnifiedInboundEmailQueueJobsMock(...args),
}));

function buildClaimedJob(provider: 'microsoft' | 'google' | 'imap'): ClaimedUnifiedInboundEmailQueueJob {
  const base = {
    jobId: `job-${provider}-1`,
    schemaVersion: 1 as const,
    tenantId: 'tenant-1',
    providerId: `provider-${provider}-1`,
    enqueuedAt: new Date().toISOString(),
    attempt: 0,
    maxAttempts: 5,
    provider,
  };

  const job =
    provider === 'microsoft'
      ? {
          ...base,
          pointer: {
            subscriptionId: 'sub-ms-1',
            messageId: 'ms-msg-1',
            resource: '/users/user/messages/ms-msg-1',
            changeType: 'created',
          },
        }
      : provider === 'google'
        ? {
            ...base,
            pointer: {
              historyId: '200',
              emailAddress: 'support@example.com',
              pubsubMessageId: 'pubsub-1',
            },
          }
        : {
            ...base,
            pointer: {
              mailbox: 'INBOX',
              uid: '300',
              uidValidity: '400',
              messageId: '<imap-msg-1@example.com>',
            },
          };

  return {
    job,
    originalPayload: JSON.stringify(job),
    consumerId: 'consumer-test-1',
    claimedAt: new Date().toISOString(),
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  } as ClaimedUnifiedInboundEmailQueueJob;
}

describe('UnifiedInboundEmailQueueConsumer provider claim/processing flow', () => {
  beforeEach(() => {
    claimUnifiedInboundEmailQueueJobMock.mockReset();
    ackUnifiedInboundEmailQueueJobMock.mockReset();
    failUnifiedInboundEmailQueueJobMock.mockReset();
    reclaimExpiredUnifiedInboundEmailQueueJobsMock.mockReset();

    reclaimExpiredUnifiedInboundEmailQueueJobsMock.mockResolvedValue(0);
    ackUnifiedInboundEmailQueueJobMock.mockResolvedValue(undefined);
    failUnifiedInboundEmailQueueJobMock.mockResolvedValue({
      action: 'retried',
      attempt: 1,
      queueDepth: 1,
    } as FailUnifiedInboundEmailQueueJobResult);
  });

  it('T009: consumer claims and processes queued Microsoft pointer jobs', async () => {
    const claim = buildClaimedJob('microsoft');
    claimUnifiedInboundEmailQueueJobMock.mockResolvedValue(claim);
    const handleJobMock = vi.fn(async () => ({ outcome: 'processed' }));
    const consumer = new UnifiedInboundEmailQueueConsumer({ handleJob: handleJobMock });

    const processed = await consumer.runOnce();

    expect(processed).toBe(true);
    expect(handleJobMock).toHaveBeenCalledTimes(1);
    expect(handleJobMock).toHaveBeenCalledWith(claim.job);
    expect(ackUnifiedInboundEmailQueueJobMock).toHaveBeenCalledTimes(1);
    expect(ackUnifiedInboundEmailQueueJobMock).toHaveBeenCalledWith(claim);
    expect(failUnifiedInboundEmailQueueJobMock).not.toHaveBeenCalled();
  });

  it('T010: consumer claims and processes queued Google pointer jobs', async () => {
    const claim = buildClaimedJob('google');
    claimUnifiedInboundEmailQueueJobMock.mockResolvedValue(claim);
    const handleJobMock = vi.fn(async () => ({ outcome: 'processed' }));
    const consumer = new UnifiedInboundEmailQueueConsumer({ handleJob: handleJobMock });

    const processed = await consumer.runOnce();

    expect(processed).toBe(true);
    expect(handleJobMock).toHaveBeenCalledTimes(1);
    expect(handleJobMock).toHaveBeenCalledWith(claim.job);
    expect(ackUnifiedInboundEmailQueueJobMock).toHaveBeenCalledTimes(1);
    expect(failUnifiedInboundEmailQueueJobMock).not.toHaveBeenCalled();
  });

  it('T011: consumer claims and processes queued IMAP pointer jobs', async () => {
    const claim = buildClaimedJob('imap');
    claimUnifiedInboundEmailQueueJobMock.mockResolvedValue(claim);
    const handleJobMock = vi.fn(async () => ({ outcome: 'processed' }));
    const consumer = new UnifiedInboundEmailQueueConsumer({ handleJob: handleJobMock });

    const processed = await consumer.runOnce();

    expect(processed).toBe(true);
    expect(handleJobMock).toHaveBeenCalledTimes(1);
    expect(handleJobMock).toHaveBeenCalledWith(claim.job);
    expect(ackUnifiedInboundEmailQueueJobMock).toHaveBeenCalledTimes(1);
    expect(failUnifiedInboundEmailQueueJobMock).not.toHaveBeenCalled();
  });

  it('T019: processing failure does not ACK and routes claim into retry failure handling', async () => {
    const claim = buildClaimedJob('microsoft');
    claimUnifiedInboundEmailQueueJobMock.mockResolvedValue(claim);
    failUnifiedInboundEmailQueueJobMock.mockResolvedValue({
      action: 'retried',
      attempt: 1,
      queueDepth: 2,
    } as FailUnifiedInboundEmailQueueJobResult);

    const handleJobMock = vi.fn(async () => {
      throw new Error('processor_failed');
    });
    const consumer = new UnifiedInboundEmailQueueConsumer({ handleJob: handleJobMock });

    const processed = await consumer.runOnce();

    expect(processed).toBe(false);
    expect(handleJobMock).toHaveBeenCalledTimes(1);
    expect(ackUnifiedInboundEmailQueueJobMock).not.toHaveBeenCalled();
    expect(failUnifiedInboundEmailQueueJobMock).toHaveBeenCalledTimes(1);
    expect(failUnifiedInboundEmailQueueJobMock).toHaveBeenCalledWith({
      claim,
      error: 'processor_failed',
    });
  });

  it('T024: skipped source-unavailable outcomes are ACKed and do not enter retry loop', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const claim = buildClaimedJob('imap');
    claimUnifiedInboundEmailQueueJobMock.mockResolvedValue(claim);

    const handleJobMock = vi.fn(async () => ({
      outcome: 'skipped',
      reason: 'source_unavailable:imap_message_not_found',
      processedCount: 0,
      dedupedCount: 0,
      skippedCount: 1,
    }));
    const consumer = new UnifiedInboundEmailQueueConsumer({ handleJob: handleJobMock });

    const processed = await consumer.runOnce();

    expect(processed).toBe(true);
    expect(handleJobMock).toHaveBeenCalledTimes(1);
    expect(ackUnifiedInboundEmailQueueJobMock).toHaveBeenCalledTimes(1);
    expect(ackUnifiedInboundEmailQueueJobMock).toHaveBeenCalledWith(claim);
    expect(failUnifiedInboundEmailQueueJobMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      '[UnifiedInboundEmailQueueConsumer] Job skipped',
      expect.objectContaining({
        event: 'inbound_email_queue_skip',
        attempt: 0,
        reason: 'source_unavailable:imap_message_not_found',
      })
    );
    warnSpy.mockRestore();
  });
});

describe('UnifiedInboundEmailQueueConsumer loop resilience (alga0002256)', () => {
  beforeEach(() => {
    claimUnifiedInboundEmailQueueJobMock.mockReset();
    reclaimExpiredUnifiedInboundEmailQueueJobsMock.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps looping with backoff after runOnce throws, and only a successful tick advances the heartbeat', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    reclaimExpiredUnifiedInboundEmailQueueJobsMock.mockRejectedValueOnce(new Error('redis down'));
    reclaimExpiredUnifiedInboundEmailQueueJobsMock.mockRejectedValueOnce(new Error('redis down'));
    reclaimExpiredUnifiedInboundEmailQueueJobsMock.mockResolvedValue(0);
    claimUnifiedInboundEmailQueueJobMock.mockResolvedValue(null);

    const consumer = new UnifiedInboundEmailQueueConsumer({ handleJob: vi.fn(), pollDelayMs: 250 });
    expect(consumer.lastSuccessfulTickAt).toBeNull();

    const task = consumer.start();
    await vi.advanceTimersByTimeAsync(0);
    // First tick failed: loop still alive, heartbeat has not advanced.
    expect(reclaimExpiredUnifiedInboundEmailQueueJobsMock).toHaveBeenCalledTimes(1);
    expect(consumer.lastSuccessfulTickAt).toBeNull();

    await vi.advanceTimersByTimeAsync(1_000); // 1s backoff
    expect(reclaimExpiredUnifiedInboundEmailQueueJobsMock).toHaveBeenCalledTimes(2);
    expect(consumer.lastSuccessfulTickAt).toBeNull();

    await vi.advanceTimersByTimeAsync(1_999); // not yet: second backoff is 2s
    expect(reclaimExpiredUnifiedInboundEmailQueueJobsMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(reclaimExpiredUnifiedInboundEmailQueueJobsMock).toHaveBeenCalledTimes(3);
    // Empty poll is a successful tick.
    expect(consumer.lastSuccessfulTickAt).not.toBeNull();

    consumer.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
  });

  it('exposes a stale threshold of job timeout + 30s', () => {
    const consumer = new UnifiedInboundEmailQueueConsumer({ handleJob: vi.fn(), handleJobTimeoutMs: 90_000 });
    expect(consumer.heartbeatStaleAfterMs).toBe(120_000);
  });
});
