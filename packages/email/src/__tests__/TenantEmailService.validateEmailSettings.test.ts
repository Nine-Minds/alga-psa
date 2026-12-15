import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createSystemProvider: vi.fn(),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@alga-psa/core/rateLimit', () => ({
  TokenBucketRateLimiter: { getInstance: () => ({ isReady: () => false }) },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(), publishEvent: vi.fn(), publishNonCatalogWorkflowEvent: vi.fn(),
  publishStoredWorkflowEvent: vi.fn(), publishBuiltWorkflowPayload: vi.fn(),
  publishNonCatalogEventByName: vi.fn(), publishUnregisteredEventType: vi.fn(),
}));
vi.mock('../features', () => ({ isEnterprise: false }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getConnection: vi.fn(async () => ({})),
  isTenantSuspended: vi.fn(async () => false),
  tenantDb: vi.fn(),
}));
vi.mock('../system/SystemEmailProviderFactory', () => ({
  SystemEmailProviderFactory: {
    getConfigFingerprint: vi.fn(() => 'test-fingerprint'),
    createProvider: mocks.createSystemProvider,
  },
}));

import { TenantEmailService } from '../TenantEmailService';

const managedResendSettings = {
  tenantId: 'tenant-1',
  defaultFromDomain: 'leapforwardtech.com',
  emailProvider: 'resend',
  providerConfigs: [],
} as any;

describe('TenantEmailService.validateEmailSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes for Managed Resend tenants with empty providerConfigs when system provider is available', async () => {
    vi.spyOn(TenantEmailService, 'getTenantEmailSettings').mockResolvedValue(managedResendSettings);
    mocks.createSystemProvider.mockResolvedValue({ providerId: 'system-email-provider', providerType: 'resend' });

    const result = await TenantEmailService.validateEmailSettings('tenant-1');

    expect(result).toEqual({ valid: true, settings: managedResendSettings });
    expect(mocks.createSystemProvider).toHaveBeenCalledTimes(1);
  });

  it('rejects empty providerConfigs when no system provider is available', async () => {
    vi.spyOn(TenantEmailService, 'getTenantEmailSettings').mockResolvedValue(managedResendSettings);
    mocks.createSystemProvider.mockResolvedValue(null);

    const result = await TenantEmailService.validateEmailSettings('tenant-1');

    expect(result).toEqual({
      valid: false,
      error: 'No email provider is enabled. Please enable at least one email provider in settings.',
    });
  });

  it('rejects empty providerConfigs when system provider initialization fails', async () => {
    vi.spyOn(TenantEmailService, 'getTenantEmailSettings').mockResolvedValue(managedResendSettings);
    mocks.createSystemProvider.mockRejectedValue(new Error('Missing RESEND_API_KEY'));

    const result = await TenantEmailService.validateEmailSettings('tenant-1');

    expect(result).toEqual({
      valid: false,
      error: 'No email provider is enabled. Please enable at least one email provider in settings.',
    });
  });

  it('skips system provider lookup when a tenant provider is already enabled', async () => {
    const smtpSettings = {
      tenantId: 'tenant-1',
      defaultFromDomain: 'example.com',
      emailProvider: 'smtp',
      providerConfigs: [{ providerId: 'smtp-1', providerType: 'smtp', isEnabled: true, config: {} }],
    } as any;
    vi.spyOn(TenantEmailService, 'getTenantEmailSettings').mockResolvedValue(smtpSettings);

    const result = await TenantEmailService.validateEmailSettings('tenant-1');

    expect(result).toEqual({ valid: true, settings: smtpSettings });
    expect(mocks.createSystemProvider).not.toHaveBeenCalled();
  });

  it('still rejects missing or localhost defaultFromDomain even when system provider is available', async () => {
    vi.spyOn(TenantEmailService, 'getTenantEmailSettings').mockResolvedValue({
      ...managedResendSettings,
      defaultFromDomain: 'localhost',
    });
    mocks.createSystemProvider.mockResolvedValue({ providerId: 'system-email-provider', providerType: 'resend' });

    const result = await TenantEmailService.validateEmailSettings('tenant-1');

    expect(result).toEqual({
      valid: false,
      error: 'Default from domain is not configured. Please set a valid domain in email settings.',
    });
  });
});
