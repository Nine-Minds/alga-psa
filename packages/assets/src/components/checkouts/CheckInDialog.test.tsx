/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetStatus } from '@alga-psa/types';

const mockCheckInAsset = vi.fn();
const mockGetClientLocations = vi.fn();
const mockMutate = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
let mockStatuses: AssetStatus[] | null = [];

vi.mock('swr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('swr')>();
  return {
    ...actual,
    useSWRConfig: () => ({ mutate: mockMutate }),
  };
});

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

vi.mock('../../actions/assetCheckoutActions', () => ({
  checkInAsset: (...args: unknown[]) => mockCheckInAsset(...args),
}));

const mockGetSettings = vi.fn();
vi.mock('../../actions/assetCheckoutSettingsActions', () => ({
  getAssetCheckoutSettings: (...args: unknown[]) => mockGetSettings(...args),
}));

vi.mock('../../actions/clientLookupActions', () => ({
  getClientLocationsForAssets: (...args: unknown[]) => mockGetClientLocations(...args),
}));

vi.mock('../../actions/assetStatusActions', () => ({
  listAssetStatuses: vi.fn(async () => []),
}));

vi.mock('../shared/useAssetStatusOptions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/useAssetStatusOptions')>();
  return {
    ...actual,
    useAssetStatusRegistry: () => ({ statuses: mockStatuses, reload: vi.fn() }),
  };
});

const stableT = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer, id, title }: any) =>
    isOpen ? (
      <div id={id} role="dialog" aria-label={title}>
        {children}
        <div>{footer}</div>
      </div>
    ) : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange }: any) => (
    <select id={id} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}>
      {options.map((opt: any) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ id, value, onChange, label: _l, ...props }: any) => (
    <textarea id={id} value={value} onChange={onChange} {...props} />
  ),
}));

import { CheckInDialog } from './CheckInDialog';

function makeStatus(overrides: Partial<AssetStatus>): AssetStatus {
  return {
    tenant: 't1',
    status_id: 's1',
    slug: 'active',
    label: 'Active',
    kind: 'deployable',
    is_builtin: true,
    is_active: true,
    display_order: 1,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

describe('CheckInDialog (F020)', () => {
  beforeEach(() => {
    mockCheckInAsset.mockReset();
    mockGetClientLocations.mockReset();
    mockMutate.mockReset();
    mockToastSuccess.mockReset();
    mockToastError.mockReset();
    mockGetSettings.mockReset();
    mockGetSettings.mockResolvedValue({ email_holders_on_checkin: false, notify_effective_holder: false });
    mockStatuses = [
      makeStatus({ status_id: 's-maint', slug: 'maintenance', label: 'Maintenance', kind: 'undeployable', display_order: 0 }),
      makeStatus({ status_id: 's-stock', slug: 'in_stock', label: 'In Stock', kind: 'deployable', display_order: 1 }),
      makeStatus({ status_id: 's-active', slug: 'active', label: 'Active', kind: 'deployable', display_order: 2 }),
    ];
    mockGetClientLocations.mockResolvedValue([
      { location_id: 'loc-hq', location_name: 'HQ Storage' },
      { location_id: 'loc-branch', location_name: 'Branch Office' },
    ]);
  });

  afterEach(cleanup);

  it('preselects the tenant first active deployable status and omits locationId when Keep current location is unchanged', async () => {
    const onClose = vi.fn();
    mockCheckInAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, status: 'in_stock' });

    render(
      <CheckInDialog
        isOpen={true}
        onClose={onClose}
        assetId="asset-1"
        clientId="client-1"
        checkoutId="co-1"
        currentStatus="active"
      />
    );

    const statusSelect = document.getElementById('asset-checkin-dialog-status') as HTMLSelectElement;
    expect(statusSelect.value).toBe('in_stock');

    fireEvent.change(document.getElementById('asset-checkin-dialog-note')!, {
      target: { value: 'Screen intact, charger included' },
    });

    fireEvent.click(document.getElementById('asset-checkin-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckInAsset).toHaveBeenCalledWith('co-1', {
        note: 'Screen intact, charger included',
        status: 'in_stock',
      });
    });

    expect(mockMutate).toHaveBeenCalledTimes(1);
    const matcher = mockMutate.mock.calls[0][0] as (key: unknown) => boolean;
    expect(matcher(['asset', 'asset-1', 'checkouts'])).toBe(true);
    expect(onClose).toHaveBeenCalled();
  });

  it('passes locationId when a return location is chosen and respects a manual status change', async () => {
    const onClose = vi.fn();
    mockCheckInAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, status: 'maintenance' });

    render(
      <CheckInDialog
        isOpen={true}
        onClose={onClose}
        assetId="asset-1"
        clientId="client-1"
        checkoutId="co-1"
      />
    );

    await waitFor(() => {
      const locSelect = document.getElementById('asset-checkin-dialog-location') as HTMLSelectElement;
      expect(locSelect.options.length).toBeGreaterThan(1);
    });

    fireEvent.change(document.getElementById('asset-checkin-dialog-status')!, {
      target: { value: 'maintenance' },
    });
    fireEvent.change(document.getElementById('asset-checkin-dialog-location')!, {
      target: { value: 'loc-hq' },
    });
    fireEvent.click(document.getElementById('asset-checkin-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckInAsset).toHaveBeenCalledWith('co-1', {
        note: null,
        status: 'maintenance',
        locationId: 'loc-hq',
      });
    });
  });

  it('surfaces AssetActionError without closing the dialog', async () => {
    const onClose = vi.fn();
    mockCheckInAsset.mockResolvedValue({ actionError: 'Checkout is already closed' });

    render(
      <CheckInDialog
        isOpen={true}
        onClose={onClose}
        assetId="asset-1"
        clientId="client-1"
        checkoutId="co-1"
      />
    );

    fireEvent.click(document.getElementById('asset-checkin-dialog-submit')!);

    expect(await screen.findByRole('alert')).toHaveTextContent('Checkout is already closed');
    expect(mockToastError).toHaveBeenCalledWith('Checkout is already closed');
    expect(onClose).not.toHaveBeenCalled();
  });
  describe('Email the holder (F039)', () => {
    const checkbox = () => document.getElementById('asset-checkin-dialog-email-holder') as HTMLInputElement | null;
    const renderDialog = (holderKind: any) =>
      render(
        <CheckInDialog isOpen={true} onClose={vi.fn()} assetId="asset-1" clientId="client-1" checkoutId="co-1" currentStatus="active" holderKind={holderKind} />
      );

    it('shows for a contact holder, defaults on, and sends notifyHolder', async () => {
      mockGetSettings.mockResolvedValue({ email_holders_on_checkin: true, notify_effective_holder: false });
      mockCheckInAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, status: 'in_stock' });
      renderDialog('contact');
      await waitFor(() => expect(checkbox()).not.toBeNull());
      expect(checkbox()!.checked).toBe(true);

      fireEvent.click(document.getElementById('asset-checkin-dialog-submit')!);
      await waitFor(() => {
        expect(mockCheckInAsset).toHaveBeenCalledWith('co-1', expect.objectContaining({ notifyHolder: true }));
      });
    });

    it('is unchecked for a user holder and omits notifyHolder until ticked', async () => {
      mockGetSettings.mockResolvedValue({ email_holders_on_checkin: true, notify_effective_holder: false });
      mockCheckInAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, status: 'in_stock' });
      renderDialog('user');
      await waitFor(() => expect(checkbox()).not.toBeNull());
      expect(checkbox()!.checked).toBe(false);

      fireEvent.click(document.getElementById('asset-checkin-dialog-submit')!);
      await waitFor(() => expect(mockCheckInAsset).toHaveBeenCalled());
      expect(mockCheckInAsset.mock.calls[0][1]).not.toHaveProperty('notifyHolder');
    });

    it('is hidden when the tenant setting is off, for client holders, and for location/asset holders without notify_effective_holder', async () => {
      mockGetSettings.mockResolvedValue({ email_holders_on_checkin: false, notify_effective_holder: true });
      const off = renderDialog('contact');
      await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(checkbox()).toBeNull();
      off.unmount();

      mockGetSettings.mockResolvedValue({ email_holders_on_checkin: true, notify_effective_holder: false });
      for (const kind of ['location', 'asset', 'client']) {
        const view = renderDialog(kind);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(checkbox()).toBeNull();
        view.unmount();
      }

      // With notify_effective_holder on: a location still has no effective contact; an asset does.
      mockGetSettings.mockResolvedValue({ email_holders_on_checkin: true, notify_effective_holder: true });
      const location = renderDialog('location');
      await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(checkbox()).toBeNull();
      location.unmount();

      renderDialog('asset');
      await waitFor(() => expect(checkbox()).not.toBeNull());
    });
  });
});
