import { afterEach, describe, expect, it, vi } from 'vitest';

describe('FeatureFlags runtime', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { failure: 'undefined result', expectedReason: 'lookup_failed' },
    { failure: 'null result', expectedReason: 'lookup_failed' },
    { failure: 'client error', expectedReason: 'lookup_failed' },
    { failure: 'resolver error', expectedReason: 'lookup_failed' },
    { failure: 'missing client', expectedReason: 'not_configured' },
  ] as const)('caches $failure with its unavailable status ($expectedReason) and retries after expiry', async ({ failure, expectedReason }) => {
    vi.useFakeTimers();
    const { FeatureFlags } = await import('./featureFlagRuntime');
    const isFeatureEnabled = vi.fn().mockImplementation(async () => {
      if (failure === 'client error') throw new Error('PostHog unavailable');
      if (failure === 'null result') return null;
      return undefined;
    });
    const client = { isFeatureEnabled } as any;
    const clientResolver = vi.fn(() => {
      if (failure === 'resolver error') throw new Error('Client resolution failed');
      return failure === 'missing client' ? null : client;
    });
    const onBooleanEvaluation = vi.fn();
    const runtime = new FeatureFlags({ clientResolver, onBooleanEvaluation, cacheTtlMs: 60_000 });
    const context = { tenantId: 'tenant-a' };

    for (let request = 0; request < 5; request++) {
      await expect(runtime.evaluate('enable_time_tracking', context)).resolves.toEqual({
        status: 'unavailable',
        enabled: true,
        reason: expectedReason,
      });
      await expect(runtime.isEnabled('enable_time_tracking', context)).resolves.toBe(true);
    }
    expect(clientResolver).toHaveBeenCalledTimes(1);
    expect(onBooleanEvaluation).not.toHaveBeenCalled();

    clientResolver.mockReturnValue(client);
    isFeatureEnabled.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(60_001);
    await expect(runtime.evaluate('enable_time_tracking', context)).resolves.toEqual({ status: 'evaluated', enabled: false });
    await expect(runtime.isEnabled('enable_time_tracking', context)).resolves.toBe(false);
    expect(clientResolver).toHaveBeenCalledTimes(2);
    expect(onBooleanEvaluation).toHaveBeenCalledTimes(1);
  });

  it('shares concurrent evaluations without conflating tenants or bypassing overrides', async () => {
    const { FeatureFlags } = await import('./featureFlagRuntime');
    let finish!: (value: undefined) => void;
    const isFeatureEnabled = vi.fn(() => new Promise<undefined>((resolve) => { finish = resolve; }));
    const runtime = new FeatureFlags({ clientResolver: () => ({ isFeatureEnabled } as any) });
    const context = { tenantId: 'tenant-a' };
    const requests = [runtime.evaluate('sample-release-flag', context), runtime.isEnabled('sample-release-flag', context)];
    await vi.waitFor(() => expect(isFeatureEnabled).toHaveBeenCalledTimes(1));
    finish(undefined);
    await expect(Promise.all(requests)).resolves.toEqual([{ status: 'unavailable', enabled: false, reason: 'lookup_failed' }, false]);

    runtime.setOverride('sample-release-flag', true);
    await expect(runtime.evaluate('sample-release-flag', context)).resolves.toEqual({ status: 'evaluated', enabled: true });
    runtime.clearOverride('sample-release-flag');
    isFeatureEnabled.mockImplementation(async () => undefined);
    await runtime.evaluate('sample-release-flag', { tenantId: 'tenant-b' });
    expect(isFeatureEnabled).toHaveBeenCalledTimes(2);
    runtime.clearCache();
    await runtime.evaluate('sample-release-flag', context);
    expect(isFeatureEnabled).toHaveBeenCalledTimes(3);
  });

  it('does not restore a cleared cache when an older evaluation completes', async () => {
    const { FeatureFlags } = await import('./featureFlagRuntime');
    let finish!: (value: boolean) => void;
    const isFeatureEnabled = vi.fn().mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }))
      .mockResolvedValue(true);
    const runtime = new FeatureFlags({ clientResolver: () => ({ isFeatureEnabled } as any) });
    const context = { tenantId: 'tenant-a' };
    const older = runtime.evaluate('sample-release-flag', context);
    await vi.waitFor(() => expect(isFeatureEnabled).toHaveBeenCalledTimes(1));
    runtime.clearCache();
    await expect(runtime.isEnabled('sample-release-flag', context)).resolves.toBe(true);
    finish(false);
    await older;
    await expect(runtime.isEnabled('sample-release-flag', context)).resolves.toBe(true);
    expect(isFeatureEnabled).toHaveBeenCalledTimes(2);
  });

  it('uses the shared default runtime without an external checker', async () => {
    // Under NODE_ENV=test the PostHog client is opt-in (see usageStatsEnabled).
    vi.stubEnv('ALGA_USAGE_STATS', 'true');
    vi.doMock('posthog-node', () => ({
      PostHog: class {
        async isFeatureEnabled() {
          return true;
        }
      },
    }));

    const { FeatureFlags } = await import('./featureFlagRuntime');
    const runtime = new FeatureFlags();

    await expect(
      runtime.isEnabled('ai-assistant-activation', {
        tenantId: 'tenant-a',
        userId: 'user-a',
      })
    ).resolves.toBe(true);
  });

  it('reads flags from the configured PostHog project', async () => {
    vi.stubEnv('ALGA_USAGE_STATS', 'true');
    vi.stubEnv('POSTHOG_HOST', 'https://eu.i.posthog.com');
    vi.stubEnv('POSTHOG_KEY', 'phc_eu');
    const constructed = vi.fn();
    vi.doMock('posthog-node', () => ({
      PostHog: class {
        constructor(key: string, options: { host: string }) {
          constructed(key, options.host);
        }
        async isFeatureEnabled() {
          return true;
        }
      },
    }));

    const { FeatureFlags } = await import('./featureFlagRuntime');
    await new FeatureFlags().isEnabled('ai-assistant-activation', { tenantId: 'tenant-a', userId: 'user-a' });

    expect(constructed).toHaveBeenCalledExactlyOnceWith('phc_eu', 'https://eu.i.posthog.com');
  });

  it('never contacts PostHog under NODE_ENV=test unless usage stats are opted in', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('ALGA_USAGE_STATS', '');
    const posthogSpy = vi.fn();
    vi.doMock('posthog-node', () => ({
      PostHog: class {
        async isFeatureEnabled(...args: unknown[]) {
          posthogSpy(...args);
          return true;
        }
      },
    }));

    const { FeatureFlags } = await import('./featureFlagRuntime');
    const runtime = new FeatureFlags();

    await expect(
      runtime.isEnabled('ai-assistant-activation', {
        tenantId: 'tenant-a',
        userId: 'user-a',
      })
    ).resolves.toBe(false);
    expect(posthogSpy).not.toHaveBeenCalled();
  });

  it('uses manual overrides before consulting PostHog', async () => {
    const posthogSpy = vi.fn();
    vi.doMock('posthog-node', () => ({
      PostHog: class {
        async isFeatureEnabled(...args: unknown[]) {
          posthogSpy(...args);
          return true;
        }
      },
    }));

    const { FeatureFlags } = await import('./featureFlagRuntime');
    const runtime = new FeatureFlags();
    runtime.setOverride('ai-assistant-activation', false);

    await expect(
      runtime.isEnabled('ai-assistant-activation', {
        tenantId: 'tenant-a',
        userId: 'user-a',
      })
    ).resolves.toBe(false);
    expect(posthogSpy).not.toHaveBeenCalled();
  });

  it('distinguishes deliberate false from missing clients, undefined results, and client errors', async () => {
    const { FeatureFlags } = await import('./featureFlagRuntime');
    const evaluatedFalse = new FeatureFlags({ clientResolver: () => ({ isFeatureEnabled: async () => false } as any) });
    const missingClient = new FeatureFlags({ clientResolver: () => null });
    const undefinedResult = new FeatureFlags({ clientResolver: () => ({ isFeatureEnabled: async () => undefined } as any) });
    const failedClient = new FeatureFlags({ clientResolver: () => ({ isFeatureEnabled: async () => { throw new Error('PostHog unavailable'); } } as any) });

    await expect(evaluatedFalse.evaluate('sample-release-flag', { tenantId: 'tenant-a' }))
      .resolves.toEqual({ status: 'evaluated', enabled: false });
    await expect(missingClient.evaluate('sample-release-flag', { tenantId: 'tenant-a' }))
      .resolves.toEqual({ status: 'unavailable', enabled: false, reason: 'not_configured' });
    await expect(undefinedResult.evaluate('sample-release-flag', { tenantId: 'tenant-a' }))
      .resolves.toEqual({ status: 'unavailable', enabled: false, reason: 'lookup_failed' });
    await expect(failedClient.evaluate('sample-release-flag', { tenantId: 'tenant-a' }))
      .resolves.toEqual({ status: 'unavailable', enabled: false, reason: 'lookup_failed' });
    await expect(failedClient.isEnabled('sample-release-flag', { tenantId: 'tenant-a' })).resolves.toBe(false);
  });

  it.each([
    { failure: 'missing client', expectedReason: 'not_configured' },
    { failure: 'undefined result', expectedReason: 'lookup_failed' },
    { failure: 'client error', expectedReason: 'lookup_failed' },
  ] as const)('preserves boolean defaults without losing unavailable status on $failure', async ({ failure, expectedReason }) => {
    const { FeatureFlags } = await import('./featureFlagRuntime');
    const runtime = new FeatureFlags({ clientResolver: () => failure === 'missing client' ? null : ({
      isFeatureEnabled: async () => {
        if (failure === 'client error') throw new Error('PostHog unavailable');
        return undefined;
      },
    } as any) });
    const context = { tenantId: 'tenant-a' };

    // Existing callers keep their flag-specific defaults, including defaults that enable a feature.
    await expect(runtime.isEnabled('enable_time_tracking', context)).resolves.toBe(true);
    await expect(runtime.isEnabled('sample-release-flag', context)).resolves.toBe(false);
    // Gates receive the evaluation status independently of those fallback values.
    await expect(runtime.evaluate('enable_time_tracking', context)).resolves.toEqual({
      status: 'unavailable',
      enabled: true,
      reason: expectedReason,
    });
    await expect(runtime.evaluate('sample-release-flag', context)).resolves.toEqual({
      status: 'unavailable',
      enabled: false,
      reason: expectedReason,
    });
  });
});
