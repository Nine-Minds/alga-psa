import { beforeEach, describe, expect, it, vi } from 'vitest';

const rateLimitMocks = vi.hoisted(() => ({
  tryConsume: vi.fn(),
}));

vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: {
    getInstance: vi.fn(() => ({
      tryConsume: rateLimitMocks.tryConsume,
    })),
  },
}));

import {
  checkInboundWebhookRateLimit,
  DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_CONFIG,
  inboundWebhookRateLimitConfigGetter,
  INBOUND_WEBHOOK_RATE_LIMIT_NAMESPACE,
} from '@/lib/inboundWebhooks/rateLimitConfig';

describe('inbound webhook rate limiting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rateLimitMocks.tryConsume.mockResolvedValue({ allowed: true });
  });

  it('T071: isolates token buckets per webhook', async () => {
    await checkInboundWebhookRateLimit('tenant-a', 'webhook-a');
    await checkInboundWebhookRateLimit('tenant-a', 'webhook-b');

    expect(rateLimitMocks.tryConsume).toHaveBeenNthCalledWith(
      1,
      INBOUND_WEBHOOK_RATE_LIMIT_NAMESPACE,
      'tenant-a',
      'webhook-a',
    );
    expect(rateLimitMocks.tryConsume).toHaveBeenNthCalledWith(
      2,
      INBOUND_WEBHOOK_RATE_LIMIT_NAMESPACE,
      'tenant-a',
      'webhook-b',
    );
  });

  it('T072: isolates token buckets per tenant', async () => {
    await checkInboundWebhookRateLimit('tenant-a', 'shared-webhook-id');
    await checkInboundWebhookRateLimit('tenant-b', 'shared-webhook-id');

    expect(rateLimitMocks.tryConsume).toHaveBeenNthCalledWith(
      1,
      INBOUND_WEBHOOK_RATE_LIMIT_NAMESPACE,
      'tenant-a',
      'shared-webhook-id',
    );
    expect(rateLimitMocks.tryConsume).toHaveBeenNthCalledWith(
      2,
      INBOUND_WEBHOOK_RATE_LIMIT_NAMESPACE,
      'tenant-b',
      'shared-webhook-id',
    );
  });

  // The telephony receivers name their bucket ('telephony-yeastar',
  // 'telephony-3cx') instead of carrying an inbound_webhooks row id, so the
  // per-webhook override lookup must be skipped rather than attempted against
  // a uuid column.
  it('uses the default allowance for a provider bucket name without touching the database', async () => {
    await expect(inboundWebhookRateLimitConfigGetter('tenant-a', 'telephony-yeastar'))
      .resolves.toEqual(DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_CONFIG);
    await expect(inboundWebhookRateLimitConfigGetter('tenant-a'))
      .resolves.toEqual(DEFAULT_INBOUND_WEBHOOK_RATE_LIMIT_CONFIG);
  });
});
