import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  redirect: vi.fn(() => { throw new Error('NEXT_REDIRECT'); }),
  user: { user_id: 'u1', tenant: 't1' } as any,
  flag: vi.fn(),
  distribution: true,
}));

vi.mock('next/navigation', () => ({ redirect: mocks.redirect }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: async () => ({ t: (_k: string, o: any) => o?.defaultValue }) }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => mocks.user }));
vi.mock('@alga-psa/core', () => ({ isFeatureFlagEnabled: (...a: unknown[]) => mocks.flag(...a) }));
vi.mock('@alga-psa/licensing', () => ({ isLicenseDistributionTenant: () => mocks.distribution }));
vi.mock('@alga-psa/client-portal/components/agreements/AgreementAcceptancePage', () => ({ default: () => null }));

const { default: AgreementPage } = await import('server/src/app/client-portal/licenses/agreement/page');

describe('client-portal licenses agreement page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.distribution = true;
    mocks.flag.mockResolvedValue(true);
  });

  it('redirects a non-distribution tenant before evaluating the flag', async () => {
    mocks.distribution = false;
    await expect(AgreementPage()).rejects.toThrow('NEXT_REDIRECT');
    expect(mocks.redirect).toHaveBeenCalledWith('/client-portal/dashboard');
    expect(mocks.flag).not.toHaveBeenCalled();
  });

  it('renders for the distribution tenant with the flag on, targeting tenant + user', async () => {
    const el = await AgreementPage();
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(el).toBeTruthy();
    expect(mocks.flag).toHaveBeenCalledWith('release-v1.5-feature', { tenantId: 't1', userId: 'u1' });
  });

  it('redirects when the flag is off', async () => {
    mocks.flag.mockResolvedValue(false);
    await expect(AgreementPage()).rejects.toThrow('NEXT_REDIRECT');
    expect(mocks.redirect).toHaveBeenCalledWith('/client-portal/dashboard');
  });
});
