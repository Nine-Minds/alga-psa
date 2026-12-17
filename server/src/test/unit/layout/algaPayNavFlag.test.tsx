/**
 * @vitest-environment jsdom
 *
 * S12 + S14 — Billing -> Payments sidebar navigation gating (`alga-pay` flag + operational billing/AlgaPay permissions).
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

const PAYMENTS_HREF = '/msp/billing?tab=payments';

function latestBillingHrefs(): string[] {
  const latestProps = sidebarPropsSpy.mock.calls.at(-1)?.[0] as {
    billingSectionsOverride: Array<{ items: Array<{ href?: string }> }>;
  };
  return latestProps.billingSectionsOverride
    .flatMap((section) => section.items)
    .map((item) => item.href ?? '')
    .filter(Boolean);
}

describe('S12 + S14: Billing -> Payments menuConfig entry', () => {
  it('registers Payments under Invoicing with operational AlgaPay/billing permissions and no edition restriction', () => {
    const invoicingSection = billingNavigationSections.find((s) => s.title === 'Invoicing');
    expect(invoicingSection).toBeDefined();
    const paymentsItem = invoicingSection?.items.find((item) => item.href === PAYMENTS_HREF);
    expect(paymentsItem).toMatchObject({
      name: 'Payments',
      translationKey: 'nav.billing.payments',
      href: PAYMENTS_HREF,
      requiredAnyPermission: [
        'algapay:manage_connection',
        'algapay:refund',
        'algapay:withdraw',
        'invoice:read',
        'billing:read',
      ],
    });
    expect(paymentsItem?.requiredPermission).toBeUndefined();
    expect(paymentsItem?.availableEditions).toBeUndefined();
  });
});

describe('S12 + S14: SidebarWithFeatureFlags alga-pay flag & permission gating', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    heldPermissions.mockResolvedValue(['algapay:manage_connection']);
    useTier.mockReturnValue({ hasFeature: () => true });
    useProduct.mockReturnValue({ productCode: 'psa', edition: 'enterprise' });
    getLicenseStatus.mockResolvedValue({ selfHostMode: false });
  });

  afterEach(() => cleanup());

  it('checks alga-pay with defaultValue: false and hides Payments when flag is off', async () => {
    useFeatureFlag.mockImplementation((flag: string) =>
      flag === 'alga-pay' ? { enabled: false } : { enabled: true },
    );

    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

    await waitFor(() => expect(sidebarPropsSpy).toHaveBeenCalled());
    expect(useFeatureFlag).toHaveBeenCalledWith('alga-pay', { defaultValue: false });
    expect(latestBillingHrefs()).not.toContain(PAYMENTS_HREF);
    expect(latestBillingHrefs()).toContain('/msp/billing?tab=invoicing');
  });

  it('hides Payments when alga-pay is on but user lacks all operational billing/AlgaPay permissions', async () => {
    heldPermissions.mockResolvedValue(['ticket:read']);
    useFeatureFlag.mockImplementation(() => ({ enabled: true }));

    render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

    await waitFor(() => expect(sidebarPropsSpy).toHaveBeenCalled());
    expect(latestBillingHrefs()).not.toContain(PAYMENTS_HREF);
  });

  it.each(['community', 'enterprise'] as const)(
    'shows Payments in %s edition when alga-pay is on and user holds algapay:manage_connection (Admin)',
    async (edition) => {
      useProduct.mockReturnValue({ productCode: 'psa', edition });
      heldPermissions.mockResolvedValue(['algapay:manage_connection']);
      useFeatureFlag.mockImplementation(() => ({ enabled: true }));

      render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

      await waitFor(() => {
        expect(latestBillingHrefs()).toContain(PAYMENTS_HREF);
      });
    },
  );

  it.each(['community', 'enterprise'] as const)(
    'shows Payments in %s edition when alga-pay is on and billing staff (Finance) holds algapay:refund/withdraw or billing:read without manage_connection',
    async (edition) => {
      useProduct.mockReturnValue({ productCode: 'psa', edition });
      heldPermissions.mockResolvedValue(['algapay:refund', 'algapay:withdraw', 'billing:read']);
      useFeatureFlag.mockImplementation(() => ({ enabled: true }));

      render(<SidebarWithFeatureFlags sidebarOpen={true} setSidebarOpen={vi.fn()} />);

      await waitFor(() => {
        expect(latestBillingHrefs()).toContain(PAYMENTS_HREF);
      });
    },
  );
});
