import { afterEach, describe, expect, it, vi } from 'vitest';
import { featureFlags } from '@alga-psa/core/server';
import { ALGAPAY_FEATURE_FLAG, resolveAlgaPayFlag } from '../../src/services/algapay';

describe('resolveAlgaPayFlag', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns true when evaluated on', async () => {
    const evaluate = vi.spyOn(featureFlags, 'evaluate').mockResolvedValue({
      status: 'evaluated',
      enabled: true,
    });

    await expect(resolveAlgaPayFlag({ tenantId: 'tenant-1', userId: 'user-1' })).resolves.toBe(true);
    expect(evaluate).toHaveBeenCalledWith(ALGAPAY_FEATURE_FLAG, {
      tenantId: 'tenant-1',
      userId: 'user-1',
    });
  });

  it('returns false when evaluated off', async () => {
    const evaluate = vi.spyOn(featureFlags, 'evaluate').mockResolvedValue({
      status: 'evaluated',
      enabled: false,
    });

    await expect(resolveAlgaPayFlag({ tenantId: 'tenant-1', userId: null })).resolves.toBe(false);
    expect(evaluate).toHaveBeenCalledWith(ALGAPAY_FEATURE_FLAG, {
      tenantId: 'tenant-1',
    });
  });

  it('returns the default boolean when PostHog is not configured', async () => {
    vi.spyOn(featureFlags, 'evaluate').mockResolvedValue({
      status: 'unavailable',
      enabled: false,
      reason: 'not_configured',
    });

    await expect(resolveAlgaPayFlag({ tenantId: 'tenant-1' })).resolves.toBe(false);
  });

  it('returns unknown when lookup failed', async () => {
    vi.spyOn(featureFlags, 'evaluate').mockResolvedValue({
      status: 'unavailable',
      enabled: false,
      reason: 'lookup_failed',
    });

    await expect(resolveAlgaPayFlag({ tenantId: 'tenant-1' })).resolves.toBe('unknown');
  });

  it('returns unknown when unavailable carries no reason', async () => {
    vi.spyOn(featureFlags, 'evaluate').mockResolvedValue({
      status: 'unavailable',
      enabled: false,
    });

    await expect(resolveAlgaPayFlag({ tenantId: 'tenant-1' })).resolves.toBe('unknown');
  });

  it('returns unknown when evaluation throws', async () => {
    vi.spyOn(featureFlags, 'evaluate').mockRejectedValue(new Error('PostHog unreachable'));

    await expect(resolveAlgaPayFlag({ tenantId: 'tenant-1' })).resolves.toBe('unknown');
  });
});
