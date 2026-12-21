/**
 * @vitest-environment jsdom
 *
 * S16 — Billing -> Issue Queue sidebar navigation gating (`marketplace-core` flag + Enterprise Edition + billing/invoice read permissions).
 */
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { billingNavigationSections } from '../../../config/menuConfig';
import SidebarWithFeatureFlags from '../../../components/layout/SidebarWithFeatureFlags';

const useFeatureFlag = vi.fn();
const heldPermissions = vi.fn();
const useTier = vi.fn();
const useProduct = vi.fn();
const sidebarPropsSpy = vi.fn();
const getLicenseStatus = vi.fn();

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: (...args: unknown[]) => useFeatureFlag(...args),
  useCapability: () => ({ enabled: false, admitted: false, resolved: true }),
  useServedCapabilities: () => new Set(),
}));

vi.mock('../../../lib/auth/currentUserGrants', () => ({
  resolveCurrentUserGrants: async (keys: readonly string[]) =>
    ((await heldPermissions()) as string[]).filter((key) => keys.includes(key)),
}));

vi.mock('../../../context/TierContext', () => ({
  useTier: (...args: unknown[]) => useTier(...args),
}));

vi.mock('../../../context/ProductContext', () => ({
  useProduct: (...args: unknown[]) => useProduct(...args),
}));

vi.mock('../../../components/layout/Sidebar', () => ({
  default: (props: unknown) => {
    sidebarPropsSpy(props);
    return <div data-testid="sidebar-shell" />;
  },
}));

vi.mock('../../../lib/actions/licenseManagementActions', () => ({
  getLicenseStatus: (...args: unknown[]) => getLicenseStatus(...args),
}));

const MARKETPLACE_ISSUES_HREF = '/msp/billing?tab=marketplace-issues';

function latestBillingHrefs(): string[] {
  const latestProps = sidebarPropsSpy.mock.calls.at(-1)?.[0] as {
    billingSectionsOverride: Array<{ items: Array<{ href?: string }> }>;
  };
  return latestProps.billingSectionsOverride
    .flatMap((section) => section.items)
    .map((item) => item.href ?? '')
    .filter(Boolean);
}

describe('S16: Billing -> Issue Queue menuConfig entry', () => {
  it('registers Issue Queue as Enterprise-only with billing:read / invoice:read permissions', () => {
    const trackingSection = billingNavigationSections.find(
      (s) => s.title === 'Tracking & Reports'
    );
    expect(trackingSection).toBeDefined();
    const issueQueueItem = trackingSection?.items.find(
      (item) => item.href === MARKETPLACE_ISSUES_HREF
    );
    expect(issueQueueItem).toMatchObject({
      name: 'Issue Queue',
      translationKey: 'nav.billing.marketplaceIssues',
      href: MARKETPLACE_ISSUES_HREF,
      availableEditions: ['enterprise'],
      requiredAnyPermission: ['billing:read', 'invoice:read'],
    });
  });
});

describe('S16: SidebarWithFeatureFlags marketplace-core flag, edition & permission gating', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    heldPermissions.mockResolvedValue(['billing:read']);
    useTier.mockReturnValue({ hasFeature: () => true });
    useProduct.mockReturnValue({ productCode: 'psa', edition: 'enterprise' });
    getLicenseStatus.mockResolvedValue({ selfHostMode: false });
  });

  afterEach(() => cleanup());

  it('checks marketplace-core with defaultValue: false and hides Issue Queue when flag is off', async () => {
    useFeatureFlag.mockImplementation((flag: string) =>
      flag === 'marketplace-core' ? { enabled: false, loading: false } : { enabled: true }
    );

    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

    await waitFor(() => expect(sidebarPropsSpy).toHaveBeenCalled());
    expect(useFeatureFlag).toHaveBeenCalledWith('marketplace-core', { defaultValue: false });
    expect(latestBillingHrefs()).not.toContain(MARKETPLACE_ISSUES_HREF);
  });

  it('hides Issue Queue in Community Edition even when marketplace-core flag is on', async () => {
    useProduct.mockReturnValue({ productCode: 'psa', edition: 'community' });
    useFeatureFlag.mockImplementation(() => ({ enabled: true, loading: false }));

    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

    await waitFor(() => expect(sidebarPropsSpy).toHaveBeenCalled());
    expect(latestBillingHrefs()).not.toContain(MARKETPLACE_ISSUES_HREF);
  });

  it('hides Issue Queue when user lacks billing:read and invoice:read', async () => {
    heldPermissions.mockResolvedValue(['ticket:read']);
    useFeatureFlag.mockImplementation(() => ({ enabled: true, loading: false }));

    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

    await waitFor(() => expect(sidebarPropsSpy).toHaveBeenCalled());
    expect(latestBillingHrefs()).not.toContain(MARKETPLACE_ISSUES_HREF);
  });

  it('shows Issue Queue in Enterprise Edition when marketplace-core is on and user holds invoice:read', async () => {
    heldPermissions.mockResolvedValue(['invoice:read']);
    useFeatureFlag.mockImplementation(() => ({ enabled: true, loading: false }));

    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

    await waitFor(() => {
      expect(latestBillingHrefs()).toContain(MARKETPLACE_ISSUES_HREF);
    });
  });
});
