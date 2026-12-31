/**
 * @vitest-environment jsdom
 *
 * S38 — Assets → Checkouts navigation gating by the `asset-checkout` flag (off by default).
 */
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { navigationSections } from '../../../config/menuConfig';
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
vi.mock('../../../context/TierContext', () => ({ useTier: (...args: unknown[]) => useTier(...args) }));
vi.mock('../../../context/ProductContext', () => ({ useProduct: (...args: unknown[]) => useProduct(...args) }));
vi.mock('../../../components/layout/Sidebar', () => ({
  default: (props: unknown) => {
    sidebarPropsSpy(props);
    return <div data-testid="sidebar-shell" />;
  },
}));
vi.mock('../../../lib/actions/licenseManagementActions', () => ({
  getLicenseStatus: (...args: unknown[]) => getLicenseStatus(...args),
}));

const CHECKOUTS_HREF = '/msp/assets/checkouts';

function assetsSubHrefs(): string[] {
  const props = sidebarPropsSpy.mock.calls.at(-1)?.[0] as {
    menuSections: Array<{ items: Array<{ name: string; subItems?: Array<{ href?: string }> }> }>;
  };
  const assets = props.menuSections.flatMap((s) => s.items).find((item) => item.name === 'Assets');
  return (assets?.subItems ?? []).map((sub) => sub.href ?? '');
}

describe('S38: Assets → Checkouts menuConfig entry', () => {
  it('registers Checkouts under Assets with its translation key', () => {
    const assets = navigationSections.flatMap((s) => s.items).find((item) => item.name === 'Assets');
    expect(assets?.subItems).toContainEqual(expect.objectContaining({
      name: 'Checkouts', translationKey: 'nav.assetsCheckouts', href: CHECKOUTS_HREF,
    }));
  });
});

describe('S38: SidebarWithFeatureFlags asset-checkout gating', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    heldPermissions.mockResolvedValue([]);
    useTier.mockReturnValue({ hasFeature: () => true });
    useProduct.mockReturnValue({ productCode: 'psa', edition: 'enterprise' });
    getLicenseStatus.mockResolvedValue({ selfHostMode: false });
  });
  afterEach(() => cleanup());

  it('checks asset-checkout with defaultValue false and hides Checkouts when it is off', async () => {
    useFeatureFlag.mockImplementation((flag: string) => (flag === 'asset-checkout' ? { enabled: false } : { enabled: true }));
    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);
    await waitFor(() => expect(sidebarPropsSpy).toHaveBeenCalled());
    expect(useFeatureFlag).toHaveBeenCalledWith('asset-checkout', { defaultValue: false });
    expect(assetsSubHrefs()).not.toContain(CHECKOUTS_HREF);
    // Everything else under Assets is untouched.
    expect(assetsSubHrefs()).toEqual(expect.arrayContaining(['/msp/assets', '/msp/assets/custody', '/msp/assets/licenses']));
  });

  it('shows Checkouts when asset-checkout is on', async () => {
    useFeatureFlag.mockImplementation(() => ({ enabled: true }));
    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);
    await waitFor(() => expect(assetsSubHrefs()).toContain(CHECKOUTS_HREF));
  });

  it('leaves the other Assets entries identical whether the flag is on or off', async () => {
    useFeatureFlag.mockImplementation((flag: string) => (flag === 'asset-checkout' ? false : true));
    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);
    await waitFor(() => expect(sidebarPropsSpy).toHaveBeenCalled());
    const off = assetsSubHrefs();
    cleanup();
    sidebarPropsSpy.mockClear();
    useFeatureFlag.mockImplementation(() => true);
    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);
    await waitFor(() => expect(assetsSubHrefs()).toContain(CHECKOUTS_HREF));
    expect(assetsSubHrefs().filter((href) => href !== CHECKOUTS_HREF)).toEqual(off);
  });
});
