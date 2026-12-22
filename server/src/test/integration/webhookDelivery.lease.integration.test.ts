/** The lease rule lives in SQL, so these run withWebhookDeliveryReceipt against a real database. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { RedisClientLike } from '@alga-psa/email';

import { createTestDbConnection } from '../../../test-utils/dbConfig';

const state = vi.hoisted(() => ({ knex: null as any, webhook: null as any, send: vi.fn(), recordDelivery: vi.fn() }));

vi.mock('@/lib/db/db', () => ({ getConnection: async () => state.knex }));
vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: { getInstance: () => ({ tryConsume: async () => ({ allowed: true, remaining: 1 }) }) },
}));
vi.mock('@/lib/webhooks/autoDisable', () => ({ maybeAutoDisable: vi.fn() }));
vi.mock('@/lib/webhooks/transport', () => ({ sendWithValidatedRedirects: state.send }));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: {
    getById: async () => state.webhook,
    getSigningSecret: async () => 'secret',
    recordDelivery: state.recordDelivery,
    updateStats: async () => null,
  },
}));

import { WebhookDeliveryQueue, type WebhookDeliveryJob } from '@/lib/webhooks/WebhookDeliveryQueue';
import { processWebhookDeliveryJob } from '@/lib/webhooks/processWebhookDeliveryJob';

describe('a held event lease', () => {
  let knex: Knex;
  let tenant: string;
  let queue: WebhookDeliveryQueue;
  let job: WebhookDeliveryJob;
  let members: Map<string, number>;

  const receipt = () => tenantDb(knex, tenant).table('webhook_event_receipts').where({ webhook_id: job.webhookId, event_id: job.eventId });
  const holdLease = (leaseMs: number) => receipt().insert({
    tenant, webhook_id: job.webhookId, event_id: job.eventId, lease_token: uuidv4(),
    lease_until: new Date(Date.now() + leaseMs), delivered: false,
  });

  beforeAll(async () => {
    knex = await createTestDbConnection({ runSeeds: true, recreate: false });
    state.knex = knex;
    tenant = (await knex('tenants').select('tenant').first()).tenant;
  }, 300_000);

  afterAll(async () => {
    await knex?.destroy();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    state.send.mockResolvedValue({ ok: true, status: 200, headers: {}, text: '' });
    job = {
      webhookId: uuidv4(), eventId: uuidv4(), eventType: 'ticket.created', occurredAt: '2026-12-22T12:00:00.000Z',
      tenantId: tenant, payload: { ticket_id: 't-1' }, attempt: 1, deliverAt: Date.now() - 1,
    };
    state.webhook = {
      tenant, webhookId: job.webhookId, url: 'https://client.example.org/hook', method: 'POST',
      customHeaders: null, verifySsl: true, isActive: true, rateLimitPerMin: 100,
    };

    const kv = new Map<string, string>();
    members = new Map();
    WebhookDeliveryQueue.resetInstance();
    queue = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    await queue.initialize(async () => ({
      get: async (key: string) => kv.get(key) ?? null,
      set: async (key: string, value: string) => { kv.set(key, value); return 'OK'; },
      del: async (key: string) => Number(kv.delete(key)),
      zAdd: async (_key: string, item: { value: string; score: number }) => { members.set(item.value, item.score); return 1; },
      zRem: async (_key: string, member: string) => Number(members.delete(member)),
      zRangeByScore: async (_key: string, min: number, max: number) =>
        [...members].filter(([, score]) => score >= min && score <= max).map(([member]) => member),
      zCard: async () => members.size,
    }) as unknown as RedisClientLike, processWebhookDeliveryJob);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await queue.shutdown();
    await receipt().delete();
  });

  it('is waited out without using attempts, then the event is delivered once', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    await holdLease(5 * 60_000);
    await queue.enqueue(job);

    // Each wake finds the lease of the dead worker, until the five minutes are over.
    let wakes = 0;
    while (members.size > 0 && wakes < 20) {
      const [[member, dueAt]] = [...members];
      expect(member).toBe(`${job.eventId}:${job.webhookId}:1`);
      vi.setSystemTime(Math.max(Date.now(), dueAt));
      await queue.process();
      await expect.poll(() => members.size + state.recordDelivery.mock.calls.length, { interval: 5 }).toBe(1);
      wakes += 1;
    }

    expect(wakes).toBeGreaterThan(5);
    expect(wakes).toBeLessThan(10);
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.recordDelivery.mock.calls[0]![0]).toMatchObject({ status: 'delivered', attemptNumber: 1 });
    expect(Date.now() - start).toBeGreaterThanOrEqual(5 * 60_000);
    await expect.poll(async () => (await receipt().first('delivered'))?.delivered).toBe(true);
  });

  it.each([
    ['at least five seconds', 1_000, 5_000, 5_000],
    ['until a short lease ends', 30_000, 25_000, 30_000],
    ['at most a minute', 5 * 60_000, 60_000, 60_000],
  ])('waits %s', async (_name, leaseMs, min, max) => {
    await holdLease(leaseMs);
    const result = await processWebhookDeliveryJob(job);
    expect(result).toMatchObject({ outcome: 'wait', reason: 'lease_held' });
    const { retryDelayMs } = result as { retryDelayMs: number };
    expect(retryDelayMs).toBeGreaterThanOrEqual(min);
    expect(retryDelayMs).toBeLessThanOrEqual(max);
    expect(state.send).not.toHaveBeenCalled();
  });
});
