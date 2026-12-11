import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  isLicenseDistributionTenant: vi.fn(),
  getSecretProviderInstance: vi.fn(),
  stripeConstructor: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  getSession: mocks.getSession,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
  tenantDb: mocks.tenantDb,
}));

vi.mock('@alga-psa/licensing', () => ({
  isLicenseDistributionTenant: mocks.isLicenseDistributionTenant,
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: mocks.getSecretProviderInstance,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('stripe', () => ({
  default: mocks.stripeConstructor,
}));

const { purchaseApplianceLicense } = await import('../../lib/actions/applianceLicenseActions');

const input = {
  submissionId: 'submission-1',
  clientId: 'client-1',
  tier: 'pro' as const,
  seats: 3,
  transport: 'connected-monthly' as const,
};

describe('purchaseApplianceLicense tenant resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('rejects before any checkout work when the session has no tenant', async () => {
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: null });

    await expect(purchaseApplianceLicense(input)).rejects.toThrow('Tenant not found');

    expect(mocks.isLicenseDistributionTenant).not.toHaveBeenCalled();
    expect(mocks.getSecretProviderInstance).not.toHaveBeenCalled();
    expect(mocks.stripeConstructor).not.toHaveBeenCalled();
    expect(mocks.tenantDb).not.toHaveBeenCalled();
  });

  it('passes the resolved tenant into the distribution-tenant gate', async () => {
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    mocks.isLicenseDistributionTenant.mockReturnValue(false);

    await expect(purchaseApplianceLicense(input)).rejects.toThrow(
      'Appliance license checkout is not available for this tenant'
    );
    expect(mocks.isLicenseDistributionTenant).toHaveBeenCalledWith('tenant-1');
    expect(mocks.stripeConstructor).not.toHaveBeenCalled();
  });
});
