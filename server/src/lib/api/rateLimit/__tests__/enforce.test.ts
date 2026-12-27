import { beforeEach, describe, expect, it, vi } from 'vitest';

const tryConsumeAtomicMock = vi.hoisted(() => vi.fn());
const apiRateLimitConfigGetterMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: {
    getInstance: () => ({
      tryConsumeAtomic: tryConsumeAtomicMock,
    }),
  },
}));

vi.mock('@/lib/api/rateLimit/apiRateLimitConfigGetter', () => ({
  apiRateLimitConfigGetter: apiRateLimitConfigGetterMock,
}));

describe('enforceApiRateLimit', () => {
  beforeEach(() => {
    delete process.env.RATE_LIMIT_ENFORCE;
    tryConsumeAtomicMock.mockReset();
    apiRateLimitConfigGetterMock.mockReset();
    apiRateLimitConfigGetterMock.mockResolvedValue({ maxTokens: 120, refillRate: 1 });
  });

  it('bypasses health and mobile-auth routes', async () => {
    const { enforceApiRateLimit, shouldBypassRateLimit } = await import('@/lib/api/rateLimit/enforce');

    expect(shouldBypassRateLimit('/api/health')).toBe(true);
    expect(shouldBypassRateLimit('/api/v1/mobile/auth/exchange')).toBe(true);
    expect(shouldBypassRateLimit('/api/internal/ext-runner/install-config')).toBe(true);
    expect(shouldBypassRateLimit('/api/v1/tickets')).toBe(false);

    const decision = await enforceApiRateLimit('http://example.com/api/health', {
      tenant: 'tenant-1',
      userId: 'user-1',
      apiKeyId: 'key-1',
    });

    expect(decision).toBeNull();
    expect(tryConsumeAtomicMock).not.toHaveBeenCalled();
  });

  it('returns a decision instead of throwing when RATE_LIMIT_ENFORCE is false', async () => {
    tryConsumeAtomicMock.mockResolvedValue({
      allowed: false,
      remaining: 0,
      retryAfterMs: 1500,
    });

    const { enforceApiRateLimit } = await import('@/lib/api/rateLimit/enforce');

    const decision = await enforceApiRateLimit('http://example.com/api/v1/tickets', {
      tenant: 'tenant-1',
      userId: 'user-1',
      apiKeyId: 'key-1',
    });

    expect(decision).toMatchObject({
      limit: 120,
      remaining: 0,
    });
  });

  it('uses a non-uuid subject for the bucket identity but not for the config lookup', async () => {
    tryConsumeAtomicMock.mockResolvedValue({
      allowed: true,
      remaining: 100,
    });

    const { enforceApiRateLimit } = await import('@/lib/api/rateLimit/enforce');

    const decision = await enforceApiRateLimit('http://example.com/api/v1/tickets', {
      tenant: 'tenant-1',
      userId: '00000000-0000-0000-0000-000000000000',
      rateLimitSubjectId: 'nm_store',
    });

    // 'nm_store' must never reach the config getter (api_key_id is a uuid
    // column); it is only the token-bucket identity.
    expect(apiRateLimitConfigGetterMock).toHaveBeenCalledWith('tenant-1', undefined);
    expect(tryConsumeAtomicMock).toHaveBeenCalledWith('api', 'tenant-1', 'nm_store', 1, { config: { maxTokens: 120, refillRate: 1 }, failurePolicy: 'open' });
    expect(decision).toMatchObject({ limit: 120, remaining: 100 });
  });

  it('throws TooManyRequestsError with retry headers when RATE_LIMIT_ENFORCE is true', async () => {
    process.env.RATE_LIMIT_ENFORCE = 'true';
    tryConsumeAtomicMock.mockResolvedValue({
      allowed: false,
      remaining: 0,
      retryAfterMs: 1500,
    });

    const { enforceApiRateLimit } = await import('@/lib/api/rateLimit/enforce');
    const { TooManyRequestsError } = await import('@/lib/api/middleware/apiMiddleware');

    await expect(
      enforceApiRateLimit('http://example.com/api/v1/tickets', {
        tenant: 'tenant-1',
        userId: 'user-1',
        apiKeyId: 'key-1',
      }),
    ).rejects.toMatchObject({
      name: TooManyRequestsError.name,
      details: {
        retry_after_ms: 1500,
        remaining: 0,
      },
      headers: {
        'Retry-After': '2',
        'X-RateLimit-Limit': '120',
        'X-RateLimit-Remaining': '0',
      },
    });
  });

  it('F005: honors a context-supplied rateLimitConfig override for the bucket and the decision', async () => {
    tryConsumeAtomicMock.mockResolvedValue({ allowed: true, remaining: 7 });
    apiRateLimitConfigGetterMock.mockImplementation(async (_t: string, _k: string, override?: unknown) => override ?? { maxTokens: 120, refillRate: 1 });
    const override = { maxTokens: 10, refillRate: 0.5 };

    const { enforceApiRateLimit } = await import('@/lib/api/rateLimit/enforce');
    const decision = await enforceApiRateLimit('http://example.com/api/v1/tickets', {
      tenant: 'tenant-1',
      userId: 'user-1',
      apiKeyId: 'key-1',
      rateLimitSubjectId: 'sp:user-1',
      rateLimitConfig: override,
    });

    expect(decision?.limit).toBe(10);
    expect(tryConsumeAtomicMock).toHaveBeenCalledWith('api', 'tenant-1', 'sp:user-1', 1, { config: override, failurePolicy: 'open' });
  });

  it('F005: without an override the calls are exactly the default calls', async () => {
    tryConsumeAtomicMock.mockResolvedValue({ allowed: true, remaining: 100 });

    const { enforceApiRateLimit } = await import('@/lib/api/rateLimit/enforce');
    await enforceApiRateLimit('http://example.com/api/v1/tickets', {
      tenant: 'tenant-1',
      userId: 'user-1',
      apiKeyId: 'key-1',
    });
    // A malformed override is ignored too.
    await enforceApiRateLimit('http://example.com/api/v1/tickets', {
      tenant: 'tenant-1',
      userId: 'user-1',
      apiKeyId: 'key-1',
      rateLimitConfig: { maxTokens: 0, refillRate: NaN },
    });

    expect(apiRateLimitConfigGetterMock).toHaveBeenNthCalledWith(1, 'tenant-1', 'key-1');
    expect(apiRateLimitConfigGetterMock).toHaveBeenNthCalledWith(2, 'tenant-1', 'key-1');
    expect(tryConsumeAtomicMock).toHaveBeenNthCalledWith(1, 'api', 'tenant-1', 'key-1', 1, { config: { maxTokens: 120, refillRate: 1 }, failurePolicy: 'open' });
    expect(tryConsumeAtomicMock).toHaveBeenNthCalledWith(2, 'api', 'tenant-1', 'key-1', 1, { config: { maxTokens: 120, refillRate: 1 }, failurePolicy: 'open' });
  });
});
