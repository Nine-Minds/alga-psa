/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientPortalSidebar } from './ClientPortalSidebar';

vi.mock('next/link', () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('next/navigation', () => ({ usePathname: () => '/client-portal/dashboard' }));
vi.mock('@alga-psa/tenancy/components', () => ({ useBranding: () => ({ branding: null }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => (typeof f === 'string' ? f : k) }),
}));
vi.mock('@alga-psa/ui/components/CollapseToggleButton', () => ({ CollapseToggleButton: () => null }));
vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => null }));
vi.mock('@alga-psa/ui/hooks/useSurfaceIsLight', () => ({ useSurfaceIsLight: () => true }));
vi.mock('@alga-psa/ui/lib/surfaceColor', () => ({ pickLogoForSurface: () => null }));
vi.mock('@alga-psa/ui/lib/cookies', () => ({
  getPreferenceWithFallback: (_k: string, d: string) => d,
  savePreference: () => {},
}));
const flag = vi.hoisted(() => ({ enabled: false }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: flag.enabled, loading: false, error: null }) }));
vi.mock('./ClientPortalExtensionsNav', () => ({ ClientPortalExtensionsNav: () => null }));

const permissions = {
  hasClientReadAccess: false,
  hasBillingAccess: false,
  hasUserManagementAccess: false,
  hasVisibilityGroupAccess: false,
  hasProjectAccess: false,
  hasDocumentAccess: false,
  isLicenseDistributor: false,
};
const hrefs = (c: HTMLElement) => Array.from(c.querySelectorAll('a')).map((a) => a.getAttribute('href'));

// S39: with `asset-checkout` off the nav is exactly what it was before My equipment existed.
describe('ClientPortalSidebar My equipment link (asset-checkout flag)', () => {
  afterEach(cleanup);

  it('is absent with the flag off, and My devices is untouched', () => {
    flag.enabled = false;
    const { container } = render(<ClientPortalSidebar permissions={permissions} permissionsLoaded />);
    expect(hrefs(container)).not.toContain('/client-portal/equipment');
    expect(hrefs(container)).toContain('/client-portal/devices');
  });

  it('is present next to My devices with the flag on', () => {
    flag.enabled = true;
    const { container } = render(<ClientPortalSidebar permissions={permissions} permissionsLoaded />);
    const list = hrefs(container);
    expect(list).toContain('/client-portal/equipment');
    expect(list.indexOf('/client-portal/equipment')).toBe(list.indexOf('/client-portal/devices') + 1);
  });
});
