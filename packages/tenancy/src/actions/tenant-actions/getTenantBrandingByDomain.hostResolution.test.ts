import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveTenantFromPortalDomainMock = vi.hoisted(() => vi.fn());
const readSettingsMock = vi.hoisted(() => vi.fn());

vi.mock('next/cache', () => ({ unstable_cache: (fn: any) => fn }));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: false }));
vi.mock('@alga-psa/auth/lib/portalDomainTenant', () => ({
  resolveTenantFromPortalDomain: (...args: unknown[]) => resolveTenantFromPortalDomainMock(...args),
}));
vi.mock('../../server/tenantSettingsStore', () => ({
  readTenantPortalSettings: (...args: unknown[]) => readSettingsMock(...args),
}));
vi.mock('@alga-psa/db', () => ({
  buildTenantPortalSlug: (tenant: string) => `slug-${tenant}`,
  getTenantIdBySlug: async () => null,
}));

import { getTenantBrandingByDomain, getTenantSlugByDomain } from './getTenantBrandingByDomain';

beforeEach(() => {
  resolveTenantFromPortalDomainMock.mockReset().mockResolvedValue(null);
  readSettingsMock.mockReset().mockResolvedValue({
    branding: { clientName: 'Acme' },
    defaultLocale: 'en',
  });
});

describe('getTenantSlugByDomain', () => {
  it('slugs the tenant the shared resolver finds, handing it the normalized host (scheme, port, www. stripped)', async () => {
    resolveTenantFromPortalDomainMock.mockResolvedValue('tenant-a');
    await expect(getTenantSlugByDomain('https://www.Portal.Acme.test:3000')).resolves.toBe('slug-tenant-a');
    expect(resolveTenantFromPortalDomainMock).toHaveBeenCalledWith('portal.acme.test');
  });

  it('is null when no active portal domain claims the host', async () => {
    await expect(getTenantSlugByDomain('portal.acme.test')).resolves.toBeNull();
  });

  it.each(['localhost', 'LOCALHOST:3000', '127.0.0.1', 'acme.localhost', ''])(
    'rejects dev host %j before any lookup',
    async (host) => {
      await expect(getTenantSlugByDomain(host)).resolves.toBeNull();
      expect(resolveTenantFromPortalDomainMock).not.toHaveBeenCalled();
    }
  );

  it('is null when the resolver throws', async () => {
    resolveTenantFromPortalDomainMock.mockRejectedValue(new Error('boom'));
    await expect(getTenantSlugByDomain('portal.acme.test')).resolves.toBeNull();
  });
});

describe('getTenantBrandingByDomain', () => {
  it('reads the settings of the tenant owning the active host', async () => {
    resolveTenantFromPortalDomainMock.mockResolvedValue('tenant-a');
    const branding = await getTenantBrandingByDomain('www.portal.acme.test');
    expect(resolveTenantFromPortalDomainMock).toHaveBeenCalledWith('portal.acme.test');
    expect(readSettingsMock).toHaveBeenCalledWith('tenant-a');
    expect(branding?.clientName).toBe('Acme');
  });

  it('returns no branding for a host without an active portal domain (inactive rows no longer brand)', async () => {
    await expect(getTenantBrandingByDomain('portal.acme.test')).resolves.toBeNull();
    expect(readSettingsMock).not.toHaveBeenCalled();
  });

  it('skips dev hosts', async () => {
    await expect(getTenantBrandingByDomain('localhost:3000')).resolves.toBeNull();
    expect(resolveTenantFromPortalDomainMock).not.toHaveBeenCalled();
  });
});
