import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenant = vi.hoisted(() => ({ configured: true, send: vi.fn(), suspended: false }));
vi.mock('../TenantEmailService', () => ({
  TenantEmailService: {
    getInstance: () => ({
      isConfigured: async () => tenant.configured,
      sendEmail: tenant.send,
    }),
  },
}));
vi.mock('../system/SystemEmailProviderFactory', () => ({
  SystemEmailProviderFactory: {
    getConfigFingerprint: () => 'fallback-test',
    createProvider: async () => ({ providerId: 'system-email-provider', providerType: 'smtp', sendEmail: async () => ({ success: true }) }),
  },
}));
vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn(), getConnection: vi.fn(), isTenantSuspended: async () => tenant.suspended }));

import { SystemEmailService } from '../system/SystemEmailService';

describe('SystemEmailService tenant appointment fallback', () => {
  const service = SystemEmailService.getInstance();
  const systemSend = vi.spyOn(service, 'sendEmail');

  beforeEach(() => {
    tenant.configured = true;
    tenant.suspended = false;
    tenant.send.mockReset();
    systemSend.mockReset();
    systemSend.mockResolvedValue({ success: true });
  });

  it('falls back when no tenant provider is configured', async () => {
    tenant.configured = false;
    const result = await service.sendTenantScopedEmail({ tenantId: 'tenant-1', to: 'a@example.test' }, 'scheduling');
    expect(result.success).toBe(true);
    expect(systemSend).toHaveBeenCalledOnce();
    expect(tenant.send).not.toHaveBeenCalled();
  });

  it('does not fall back for a suspended tenant', async () => {
    tenant.configured = false;
    tenant.suspended = true;
    await expect(service.sendTenantScopedEmail({ tenantId: 'tenant-1', to: 'a@example.test' }, 'scheduling'))
      .resolves.toMatchObject({ success: false, metadata: { errorCode: 'TENANT_SUSPENDED' } });
    expect(systemSend).not.toHaveBeenCalled();
    expect(tenant.send).not.toHaveBeenCalled();
  });

  it('does not fall back after routed-sender validation fails', async () => {
    tenant.send.mockRejectedValue(new Error('routed sender validation failed'));
    await expect(service.sendTenantScopedEmail({ tenantId: 'tenant-1', to: 'a@example.test' }, 'scheduling')).rejects.toThrow(/routed sender validation/);
    expect(systemSend).not.toHaveBeenCalled();
  });

  it('stops before system delivery when a stored verification template is malformed', async () => {
    const fetchTemplate = vi.spyOn(service as any, 'fetchTemplate').mockResolvedValue({
      subject: 'Verify your email',
      html: '{{#if clientName}}broken',
      text: 'Verify your email',
    });
    try {
      await expect(service.sendEmailVerification({
        email: 'recipient@example.invalid',
        verificationUrl: 'https://example.invalid/verify',
        clientName: 'Example & Co',
      }, { locale: 'en' })).resolves.toEqual({
        success: false,
        error: 'Cannot render email-verification html',
        metadata: { definitelyNotSent: true, retryable: false, errorCode: 'EMAIL_TEMPLATE_RENDER_FAILED' },
      });
      expect(systemSend).not.toHaveBeenCalled();
    } finally {
      fetchTemplate.mockRestore();
    }
  });

  it('returns provider failures without re-sending through the system provider', async () => {
    const failure = { success: false, error: 'provider rejected message' };
    tenant.send.mockResolvedValue(failure);
    await expect(service.sendTenantScopedEmail({ tenantId: 'tenant-1', to: 'a@example.test' }, 'scheduling')).resolves.toBe(failure);
    expect(systemSend).not.toHaveBeenCalled();
  });
});
