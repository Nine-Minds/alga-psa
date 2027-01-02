import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClientLike } from '@alga-psa/email';

const state = vi.hoisted(() => ({
  webhook: null as Record<string, any> | null,
  secrets: [] as string[],
  send: vi.fn(),
  tryConsumeAtomic: vi.fn(),
  recordDelivery: vi.fn(),
  updateStats: vi.fn(),
  autoDisable: vi.fn(),
}));

vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('../deliveryReceipt', () => ({
  withWebhookDeliveryReceipt: async (_db: unknown, _job: unknown, deliver: () => Promise<unknown>) => deliver(),
}));
vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: { getInstance: () => ({ tryConsumeAtomic: state.tryConsumeAtomic }) },
}));
vi.mock('../ownerAccess', () => ({ checkOwnerAccess: async () => ({ outcome: 'allow' }) }));
vi.mock('../autoDisable', () => ({ maybeAutoDisable: state.autoDisable }));
vi.mock('../transport', () => ({ sendWithValidatedRedirects: state.send }));
vi.mock('../webhookModel', () => ({
  webhookModel: {
    getById: async () => state.webhook,
    getSigningSecret: async () => state.secrets[0] ?? null,
    getSigningSecrets: async () => state.secrets,
    recordDelivery: state.recordDelivery,
    updateStats: state.updateStats,
  },
}));

import { WebhookDeliveryQueue, type WebhookDeliveryJob } from '../WebhookDeliveryQueue';
import { algaProfile, mcpEventsProfile, resolveDeliveryProfile } from '../deliveryProfiles';
import { processWebhookDeliveryJob } from '../processWebhookDeliveryJob';
import { signStandardWebhook } from '../sign';

const EVENT_ID = '33333333-3333-4333-8333-333333333333';
const CURRENT = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
const PREVIOUS = `whsec_${Buffer.alloc(32, 2).toString('base64')}`;
const START = new Date('2026-12-21T12:00:00.000Z');

const job = (over: Partial<WebhookDeliveryJob> = {}): WebhookDeliveryJob => ({
  webhookId: 'webhook-1',
  eventId: EVENT_ID,
  eventType: 'ticket.created',
  occurredAt: '2026-12-21T11:59:59.000Z',
  tenantId: 'tenant-a',
  payload: { ticket_id: 't-1', board_id: 'b-1' },
  attempt: 1,
  deliverAt: 0,
  messageId: 'msg_stable',
  ...over,
});
const respond = (status: number) =>
  state.send.mockResolvedValue({ ok: status < 300, status, headers: {}, text: '' });
const sent = (call = 0) => state.send.mock.calls[call]![0];
const recorded = (call = 0) => state.recordDelivery.mock.calls[call]![0];

function memoryRedis() {
  const kv = new Map<string, string>();
  const queue = new Map<string, number>();
  return {
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: string) => { kv.set(key, value); return 'OK'; },
    del: async (key: string | string[]) => [key].flat().filter((k) => kv.delete(k)).length,
    zAdd: async (_key: string, item: { score: number; value: string }) => { queue.set(item.value, item.score); return 1; },
    zRem: async (_key: string, member: string) => (queue.delete(member) ? 1 : 0),
    zRangeByScore: async (_key: string, min: number, max: number) =>
      [...queue].filter(([, score]) => score >= min && score <= max).map(([member]) => member),
    zCard: async () => queue.size,
  } as unknown as RedisClientLike;
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  for (const mock of [state.send, state.recordDelivery, state.updateStats, state.autoDisable]) mock.mockReset();
  state.updateStats.mockResolvedValue({ webhookId: 'webhook-1' });
  state.tryConsumeAtomic.mockReset().mockResolvedValue({ allowed: true });
  state.secrets = [CURRENT];
  state.webhook = {
    tenant: 'tenant-a',
    webhookId: 'webhook-1',
    url: 'https://client.example.org/callback',
    method: 'PUT',
    customHeaders: { 'X-Leak': '1' },
    verifySsl: false,
    isActive: true,
    ownerKind: 'mcp_user',
    deliveryProfile: 'mcp_events',
    subscriptionKey: 'sub_1',
    subscriptionMeta: { event_name: 'ticket_created', dialect: 'spec' },
    expiresAt: new Date(START.getTime() + 60 * 60_000),
  };
});

afterEach(() => vi.useRealTimers());

describe('mcp_events delivery', () => {
  it('sends the SEP-3415 envelope over the strict transport and signs the exact bytes', async () => {
    respond(204);

    await expect(processWebhookDeliveryJob(job())).resolves.toEqual({ outcome: 'delivered' });

    const body = JSON.stringify({
      eventId: EVENT_ID,
      name: 'ticket_created',
      timestamp: '2026-12-21T11:59:59.000Z',
      data: { ticket_id: 't-1', board_id: 'b-1' },
      cursor: null,
    });
    const timestamp = String(START.getTime() / 1000);
    expect(sent()).toMatchObject({ method: 'POST', verifySsl: true, strictCallback: true, body });
    expect(sent().headers).toEqual({
      'content-type': 'application/json',
      'webhook-id': 'msg_stable',
      'webhook-timestamp': timestamp,
      'webhook-signature': signStandardWebhook([CURRENT], 'msg_stable', timestamp, body),
      'X-MCP-Subscription-Id': 'sub_1',
    });
  });

  it('uses the bus event id as webhook-id in the chatgpt dialect', async () => {
    state.webhook!.subscriptionMeta.dialect = 'chatgpt';
    respond(200);
    await processWebhookDeliveryJob(job());
    expect(sent().headers['webhook-id']).toBe(EVENT_ID);
  });

  it('signs with both secrets during a rotation', async () => {
    state.webhook!.subscriptionMeta.secret_rotation = { previous_expires_at: '2026-12-21T13:00:00.000Z' };
    state.secrets = [CURRENT, PREVIOUS];
    respond(200);
    await processWebhookDeliveryJob(job());
    const { headers, body } = sent();
    expect(headers['webhook-signature']).toBe(
      signStandardWebhook([CURRENT, PREVIOUS], 'msg_stable', headers['webhook-timestamp'], body),
    );
    expect(headers['webhook-signature'].split(' ')).toHaveLength(2);
  });

  it('keeps webhook-id across queued retries while timestamp and signature change', async () => {
    WebhookDeliveryQueue.resetInstance();
    const queue = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    const redis = memoryRedis();
    await queue.initialize(async () => redis, processWebhookDeliveryJob);
    try {
      respond(503);
      await queue.enqueue(job({ messageId: undefined }));
      for (const [index, advanceMs] of [0, 60_000, 5 * 60_000].entries()) {
        vi.setSystemTime(Date.now() + advanceMs);
        await queue.process();
        await vi.waitFor(() => expect(state.updateStats).toHaveBeenCalledTimes(index + 1));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(await redis.zCard('')).toBe(0);
    } finally {
      await queue.shutdown();
    }

    const headers = state.send.mock.calls.map(([request]) => request.headers);
    expect(headers).toHaveLength(3);
    expect(new Set(headers.map((h) => h['webhook-id'])).size).toBe(1);
    expect(headers[0]['webhook-id']).toMatch(/^msg_/);
    expect(headers[0]['webhook-id']).not.toContain(EVENT_ID);
    expect(new Set(headers.map((h) => h['webhook-timestamp'])).size).toBe(3);
    expect(new Set(headers.map((h) => h['webhook-signature'])).size).toBe(3);
    expect(state.recordDelivery.mock.calls.map(([d]) => d.status)).toEqual(['retrying', 'retrying', 'abandoned']);
  });

  it('keeps its three real attempts however often it had to wait', async () => {
    const wait = { allowed: false, remaining: 0, retryAfterMs: 600 };
    const go = { allowed: true, remaining: 0 };
    for (const answer of [wait, wait, wait, go, wait, wait, go, go]) state.tryConsumeAtomic.mockResolvedValueOnce(answer);
    respond(500);

    WebhookDeliveryQueue.resetInstance();
    const queue = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    const redis = memoryRedis();
    await queue.initialize(async () => redis, processWebhookDeliveryJob);
    try {
      await queue.enqueue(job({ messageId: undefined }));
      for (let i = 0; i < 300 && state.recordDelivery.mock.calls.length < 3; i += 1) {
        vi.setSystemTime(Date.now() + 2_000);
        await queue.process();
        await vi.advanceTimersByTimeAsync(0);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(await redis.zCard('')).toBe(0);
    } finally {
      await queue.shutdown();
    }

    const log = state.recordDelivery.mock.calls.map(([d]) => d);
    expect(log.map((d) => [d.status, d.attemptNumber])).toEqual([['retrying', 1], ['retrying', 2], ['abandoned', 3]]);
    expect(log.map((d) => d.nextRetryAt && d.nextRetryAt - d.attemptedAt)).toEqual([60_000, 5 * 60_000, null]);
    expect(state.tryConsumeAtomic).toHaveBeenCalledTimes(8);
    expect(state.send).toHaveBeenCalledTimes(3);
    expect(new Set(state.send.mock.calls.map(([request]) => request.headers['webhook-id'])).size).toBe(1);
  });

  it('drops a 410 delivery without touching the subscription', async () => {
    respond(410);
    await expect(processWebhookDeliveryJob(job())).resolves.toMatchObject({ outcome: 'abandoned' });
    expect(recorded()).toMatchObject({ status: 'rejected', responseStatusCode: 410, nextRetryAt: null });
    expect(state.updateStats).not.toHaveBeenCalled();
    expect(state.autoDisable).not.toHaveBeenCalled();
  });

  it('does not retry a 413 but counts it as a failure', async () => {
    respond(413);
    await expect(processWebhookDeliveryJob(job())).resolves.toMatchObject({ outcome: 'abandoned' });
    expect(recorded().status).toBe('abandoned');
    expect(state.updateStats).toHaveBeenCalledTimes(1);
  });

  it('sends a body of exactly 256 KiB and refuses one byte more', async () => {
    respond(200);
    const sizeOf = (filler: string) =>
      Buffer.byteLength(mcpEventsProfile.buildBody(job({ payload: { filler } }), state.webhook as any).body);
    const room = 262_144 - sizeOf('');

    await expect(processWebhookDeliveryJob(job({ payload: { filler: 'x'.repeat(room) } })))
      .resolves.toEqual({ outcome: 'delivered' });
    expect(Buffer.byteLength(sent().body)).toBe(262_144);

    await expect(processWebhookDeliveryJob(job({ payload: { filler: 'x'.repeat(room + 1) } })))
      .resolves.toMatchObject({ outcome: 'abandoned' });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(recorded(1)).toMatchObject({ status: 'abandoned', errorMessage: 'Payload exceeds the 262144 byte limit' });
  });

  it('drops a queued job once the subscription has expired', async () => {
    state.webhook!.expiresAt = START;
    await expect(processWebhookDeliveryJob(job({ attempt: 2 }))).resolves.toEqual({ outcome: 'skipped', reason: 'subscription_expired' });
    expect(recorded()).toMatchObject({ status: 'skipped_access', errorMessage: 'subscription_expired', attemptNumber: 2 });
    expect(state.updateStats).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('abandons instead of throwing when the stored secret is not a whsec_ secret', async () => {
    state.secrets = ['plain'];
    await expect(processWebhookDeliveryJob(job())).resolves.toMatchObject({ outcome: 'abandoned' });
    expect(state.send).not.toHaveBeenCalled();
  });
});

describe('profile rules', () => {
  it.each([
    [410, undefined, false],
    [413, undefined, false],
    [429, undefined, true],
    [500, undefined, true],
    [503, undefined, true],
    [404, undefined, true],
    [undefined, 'timeout', true],
    [undefined, 'ssrf', false],
  ] as const)('mcp_events shouldRetry(%s, %s) is %s below the attempt cap', (status, errorType, expected) => {
    expect(mcpEventsProfile.shouldRetry(status, errorType, 2)).toBe(expected);
    expect(mcpEventsProfile.shouldRetry(status, errorType, 3)).toBe(false);
  });

  it('falls back to the alga profile', () => {
    expect(resolveDeliveryProfile(undefined)).toBe(algaProfile);
    expect(resolveDeliveryProfile('alga')).toBe(algaProfile);
    expect(resolveDeliveryProfile('mcp_events')).toBe(mcpEventsProfile);
  });
});
