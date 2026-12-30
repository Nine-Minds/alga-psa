import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RedisClientLike } from '@alga-psa/email';

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({ default: logger }));

import { WebhookDeliveryQueue } from '../WebhookDeliveryQueue';

function memoryRedis() {
  const kv = new Map<string, string>();
  const queue = new Map<string, number>();
  return {
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: string) => { kv.set(key, value); return 'OK'; },
    del: async (key: string | string[]) => [key].flat().filter((k) => kv.delete(k)).length,
    zAdd: async (_key: string, item: { score: number; value: string }) => { queue.set(item.value, item.score); return 1; },
    zRem: async (_key: string, member: string) => (queue.delete(member) ? 1 : 0),
    zRangeByScore: async () => [...queue.keys()],
    zCard: async () => queue.size,
  } as unknown as RedisClientLike;
}

afterEach(() => WebhookDeliveryQueue.getInstance().shutdown());

describe('skipped deliveries', () => {
  it('are not requeued and not logged as an error', async () => {
    const queue = WebhookDeliveryQueue.getInstance({ checkIntervalMs: 999_999 });
    const redis = memoryRedis();
    await queue.initialize(async () => redis, async () => ({ outcome: 'skipped', reason: 'board_refused' }));
    await queue.enqueue({
      webhookId: 'webhook-1', eventId: 'event-1', eventType: 'ticket.created', occurredAt: '2026-12-21T00:00:00.000Z',
      tenantId: 'tenant-a', payload: {}, attempt: 1, deliverAt: 0,
    });
    await queue.process();

    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(
      '[WebhookDeliveryQueue] Skipped queued webhook job',
      expect.objectContaining({ webhookId: 'webhook-1', tenantId: 'tenant-a', reason: 'board_refused' }),
    ));
    expect(await redis.zCard('')).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
