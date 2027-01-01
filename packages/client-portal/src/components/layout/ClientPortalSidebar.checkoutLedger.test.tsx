/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientPortalSidebar } from './ClientPortalSidebar';

const flags = vi.hoisted(() => ({ 'asset-checkout': false } as Record<string, boolean>));

vi.mock('next/link', () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('next/navigation', () => ({ usePathname: () => '/client-portal/dashboard' }));
vi.mock('@alga-psa/tenancy/components', () => ({ useBranding: () => ({ branding: null }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => (typeof f === 'string' ? f : k) }),
}));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (key: string) => ({ enabled: flags[key] === true, loading: false, error: null, resolved: true }),
}));
vi.mock('@alga-psa/ui/components/CollapseToggleButton', () => ({ CollapseToggleButton: () => null }));
vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => null }));
vi.mock('@alga-psa/ui/hooks/useSurfaceIsLight', () => ({ useSurfaceIsLight: () => true }));
vi.mock('@alga-psa/ui/lib/surfaceColor', () => ({ pickLogoForSurface: () => null }));
vi.mock('@alga-psa/ui/lib/cookies', () => ({
  getPreferenceWithFallback: (_k: string, d: string) => d,
  savePreference: () => {},
}));
vi.mock('./ClientPortalExtensionsNav', () => ({ ClientPortalExtensionsNav: () => null }));

const base = {
  hasClientReadAccess: false,
  hasBillingAccess: false,
  hasUserManagementAccess: false,
  hasVisibilityGroupAccess: false,
  hasProjectAccess: false,
  hasDocumentAccess: false,
  isLicenseDistributor: false,
};
const link = (c: HTMLElement) => c.querySelector('a[href="/client-portal/checkouts"]');
const navLinks = (c: HTMLElement) => [...c.querySelectorAll('nav a')].map((a) => a.getAttribute('href'));

describe('ClientPortalSidebar checkout ledger link (S40)', () => {
  beforeEach(() => {
    flags['asset-checkout'] = false;
  });
  afterEach(cleanup);

  it('is shown only with the flag on and client asset scope', () => {
    flags['asset-checkout'] = true;
    const { container } = render(
      <ClientPortalSidebar permissions={{ ...base, hasClientAssetScope: true }} permissionsLoaded />,
    );
    expect(link(container)).not.toBeNull();
  });

  it('is hidden with the flag on for a user who is not client scope', () => {
    flags['asset-checkout'] = true;
    expect(link(render(<ClientPortalSidebar permissions={{ ...base, hasClientAssetScope: false }} permissionsLoaded />).container)).toBeNull();
    cleanup();
    expect(link(render(<ClientPortalSidebar permissions={base} permissionsLoaded />).container)).toBeNull();
  });

  it('is hidden with the flag off, and the nav is then identical to one without the scope signal', () => {
    const withScope = render(
      <ClientPortalSidebar permissions={{ ...base, hasClientAssetScope: true }} permissionsLoaded />,
    ).container;
    expect(link(withScope)).toBeNull();
    const withScopeLinks = navLinks(withScope);
    const withScopeHtml = withScope.innerHTML;
    cleanup();
    const without = render(<ClientPortalSidebar permissions={base} permissionsLoaded />).container;
    expect(navLinks(without)).toEqual(withScopeLinks);
    expect(without.innerHTML).toBe(withScopeHtml);
  });
});
