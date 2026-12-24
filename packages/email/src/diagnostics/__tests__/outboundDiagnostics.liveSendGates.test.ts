import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  blocked: vi.fn(async (): Promise<string[]> => []),
  isTenantSuspended: vi.fn(),
  initialize: vi.fn(),
  sendEmail: vi.fn(),
  tryConsumeAtomic: vi.fn(),
  limiterReady: { value: true },
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: {
    getInstance: () => ({
      isReady: () => mocks.limiterReady.value,
      tryConsumeAtomic: mocks.tryConsumeAtomic,
    }),
  },
}));

vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({})),
  isTenantSuspended: mocks.isTenantSuspended,
  tenantDb: () => ({ table: () => ({ where: vi.fn().mockReturnThis(), whereIn: () => ({ pluck: mocks.blocked }) }) }),
}));

vi.mock('../../providers/EmailProviderManager', () => ({
  EmailProviderManager: class {
    initialize = mocks.initialize;
    sendEmail = mocks.sendEmail;
  },
}));

import { defaultSendLive } from '../outboundDiagnostics';

const input = {
  tenant: 'tenant-1',
  settings: { tenantId: 'tenant-1', providerConfigs: [] } as any,
  from: 'sender@example.com',
  recipient: 'admin@example.com',
  userId: 'user-9',
};

describe('diagnostics live-send gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.limiterReady.value = true;
    mocks.isTenantSuspended.mockResolvedValue(false);
    mocks.tryConsumeAtomic.mockResolvedValue({ allowed: true });
    mocks.initialize.mockResolvedValue(undefined);
    mocks.sendEmail.mockResolvedValue({ success: true, messageId: 'm1' });
  });

  it('refuses a suspended tenant without initializing or calling the provider', async () => {
    mocks.isTenantSuspended.mockResolvedValue(true);

    const result = await defaultSendLive(input);

    expect(result).toMatchObject({ success: false, definitelyNotSent: true, retryable: false, errorCode: 'TENANT_SUSPENDED' });
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('checks the blocklist before consuming quota or contacting a provider', async () => {
    mocks.blocked.mockResolvedValueOnce([input.recipient]);
    expect(await defaultSendLive(input)).toMatchObject({
      success: false, definitelyNotSent: true, retryable: false, errorCode: 'RECIPIENT_BLOCKED',
    });
    expect(mocks.tryConsumeAtomic).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  it('does not send when the blocklist lookup fails', async () => {
    mocks.blocked.mockRejectedValueOnce(new Error('Database unavailable'));
    expect(await defaultSendLive(input)).toMatchObject({
      success: false, definitelyNotSent: true, retryable: true, errorCode: 'RECIPIENT_CHECK_FAILED',
    });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('refuses a rate-limited tenant without initializing or calling the provider', async () => {
    mocks.tryConsumeAtomic.mockResolvedValue({ allowed: false, reason: 'bucket empty', retryAfterMs: 1500 });

    const result = await defaultSendLive(input);

    expect(result).toMatchObject({ success: false, definitelyNotSent: true, retryable: true, errorCode: 'RATE_LIMITED' });
    expect(result.metadata).toMatchObject({ retryAfterMs: 1500 });
    expect(mocks.tryConsumeAtomic).toHaveBeenCalledWith('email', 'tenant-1', 'user-9');
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('sends when the tenant is active and within budget', async () => {
    const result = await defaultSendLive(input);

    expect(result.success).toBe(true);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });
});
