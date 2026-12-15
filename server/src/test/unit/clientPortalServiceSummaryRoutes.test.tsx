import { beforeEach, describe, expect, it, vi } from 'vitest';
import { grantedClientPortalReports } from '../../../../packages/client-portal/src/components/reports/clientPortalReports';

const state = vi.hoisted(() => ({
  user: { user_type: 'client', tenant: 'tenant-a' } as any,
  access: true,
  tier: true,
}));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('not-found'); },
  redirect: (href: string) => { throw new Error(`redirect:${href}`); },
}));
vi.mock('@alga-psa/client-portal/actions', () => ({
  checkClientPortalPermissions: async () => ({ hasServiceSummaryReportAccess: state.access }),
}));
vi.mock('@alga-psa/client-portal/components', () => ({
  grantedClientPortalReports,
  ServiceSummaryReport: () => null,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => state.user }));
vi.mock('@alga-psa/licensing', () => {
  class TierAccessError extends Error {}
  return { TierAccessError, assertTenantTierAccess: async () => { if (!state.tier) throw new TierAccessError(); } };
});
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: async () => ({ t: (_k: string, o: any) => o.defaultValue }) }));

const landing = (await import('../../app/client-portal/reports/page')).default;
const detail = (await import('../../app/client-portal/reports/service-summary/page')).default;
const open = (query = {}) => detail({ searchParams: Promise.resolve(query) });

describe('portal service summary routes', () => {
  beforeEach(() => { state.user = { user_type: 'client', tenant: 'tenant-a' }; state.access = true; state.tier = true; });
  it('redirects to the first granted report, using the shared catalog', async () => {
    await expect(landing()).rejects.toThrow('redirect:/client-portal/reports/service-summary');
    state.access = false;
    await expect(landing()).rejects.toThrow('not-found');
  });
  it('renders the permitted detail and retains the custom window', async () => {
    expect((await open({ from: '2026-09-01', to: '2026-09-30' })).props).toMatchObject({
      hasServiceSummaryReportAccess: true, initialRange: { from: '2026-09-01', to: '2026-09-30' },
    });
  });
  it('refuses internal sessions, absent grants/switches, and a tier refusal', async () => {
    state.user = { ...state.user, user_type: 'internal' };
    await expect(open()).rejects.toThrow('redirect:/client-portal/dashboard');
    state.user.user_type = 'client'; state.access = false;
    await expect(open()).rejects.toThrow('redirect:/client-portal/dashboard');
    state.access = true; state.tier = false;
    await expect(open()).rejects.toThrow('redirect:/client-portal/dashboard');
  });
});
