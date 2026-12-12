/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUseFeatureFlag = vi.fn();
const mockGetAssetCheckoutSettings = vi.fn();
const mockCanManageAssetCheckoutSettings = vi.fn();
const mockUpdateAssetCheckoutSettings = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

vi.mock('../../actions/assetCheckoutSettingsActions', () => ({
  getAssetCheckoutSettings: (...args: unknown[]) => mockGetAssetCheckoutSettings(...args),
  canManageAssetCheckoutSettings: (...args: unknown[]) =>
    mockCanManageAssetCheckoutSettings(...args),
  updateAssetCheckoutSettings: (...args: unknown[]) => mockUpdateAssetCheckoutSettings(...args),
}));

const stableT = (key: string, options?: Record<string, unknown>) => {
  const base = String(options?.defaultValue ?? key);
  return base.replace(/\{\{(\w+)\}\}/g, (_, token) => String(options?.[token] ?? ''));
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, variant }: any) => (
    <div role="alert" data-variant={variant ?? 'default'}>
      {children}
    </div>
  ),
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children, id }: any) => <span id={id}>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, label, ...props }: any) => (
    <div>
      {label && <label htmlFor={id}>{label}</label>}
      <input id={id} {...props} />
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({
  SwitchWithLabel: ({ id, label, checked, onCheckedChange, disabled }: any) => (
    <label htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onCheckedChange(e.target.checked)}
      />
      <span>{label}</span>
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ id, value, onChange, disabled, ...props }: any) => (
    <textarea id={id} value={value} onChange={onChange} disabled={disabled} {...props} />
  ),
}));

import AssetCheckoutSettings from './AssetCheckoutSettings';

const BASE_SETTINGS = {
  tenant: 'tenant-1',
  default_checkout_period_days: 14,
  reminder_lead_days: 3,
  default_requires_acceptance: false,
  email_holders_on_checkout: false,
  email_holders_on_checkin: false,
  notify_effective_holder: false,
  agreement_text: 'Take good care of this equipment.',
  agreement_version: 1,
  agreement_text_hash: 'sha256:abc',
  agreement_updated_at: null,
  updated_by: null,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

describe('AssetCheckoutSettings (S27 / F017)', () => {
  beforeEach(() => {
    mockUseFeatureFlag.mockReset();
    mockGetAssetCheckoutSettings.mockReset();
    mockCanManageAssetCheckoutSettings.mockReset();
    mockUpdateAssetCheckoutSettings.mockReset();
    mockToastSuccess.mockReset();
    mockToastError.mockReset();

    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false });
    mockGetAssetCheckoutSettings.mockResolvedValue(BASE_SETTINGS);
    mockCanManageAssetCheckoutSettings.mockResolvedValue(true);
  });

  afterEach(cleanup);

  it('renders nothing and does not fetch when asset-checkout flag is off', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false });

    const { container } = render(<AssetCheckoutSettings />);

    expect(container.firstChild).toBeNull();
    expect(mockGetAssetCheckoutSettings).not.toHaveBeenCalled();
  });

  it('renders nothing and does not fetch while asset-checkout flag is loading', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: true });

    const { container } = render(<AssetCheckoutSettings />);

    expect(container.firstChild).toBeNull();
    expect(mockGetAssetCheckoutSettings).not.toHaveBeenCalled();
  });

  it('renders all controls when flag is on, saves edits, and updates agreement version on text change', async () => {
    mockUpdateAssetCheckoutSettings.mockResolvedValue({
      ...BASE_SETTINGS,
      default_checkout_period_days: 30,
      reminder_lead_days: null,
      default_requires_acceptance: true,
      email_holders_on_checkout: true,
      email_holders_on_checkin: true,
      notify_effective_holder: true,
      agreement_text: 'Updated agreement v2 wording.',
      agreement_version: 2,
      agreement_updated_at: '2026-12-10T12:00:00.000Z',
    });

    render(<AssetCheckoutSettings />);

    await waitFor(() => {
      expect(
        (document.getElementById('asset-checkout-settings-default-period') as HTMLInputElement)
          .value,
      ).toBe('14');
    });

    expect(document.getElementById('asset-checkout-settings-agreement-version')).toHaveTextContent(
      'v1',
    );
    expect(
      document.getElementById('asset-checkout-settings-agreement-updated-at'),
    ).toBeNull();

    fireEvent.change(document.getElementById('asset-checkout-settings-default-period')!, {
      target: { value: '30' },
    });
    fireEvent.change(document.getElementById('asset-checkout-settings-reminder-lead')!, {
      target: { value: '' },
    });
    fireEvent.click(
      document.getElementById('asset-checkout-settings-default-requires-acceptance')!,
    );
    fireEvent.click(document.getElementById('asset-checkout-settings-email-on-checkout')!);
    fireEvent.click(document.getElementById('asset-checkout-settings-email-on-checkin')!);
    fireEvent.click(document.getElementById('asset-checkout-settings-notify-effective-holder')!);
    fireEvent.change(document.getElementById('asset-checkout-settings-agreement-text')!, {
      target: { value: 'Updated agreement v2 wording.' },
    });

    fireEvent.click(document.getElementById('asset-checkout-settings-save')!);

    await waitFor(() => {
      expect(mockUpdateAssetCheckoutSettings).toHaveBeenCalledWith({
        default_checkout_period_days: 30,
        reminder_lead_days: null,
        default_requires_acceptance: true,
        email_holders_on_checkout: true,
        email_holders_on_checkin: true,
        notify_effective_holder: true,
        agreement_text: 'Updated agreement v2 wording.',
      });
    });

    await waitFor(() => {
      expect(document.getElementById('asset-checkout-settings-agreement-version')).toHaveTextContent(
        'v2',
      );
      expect(
        document.getElementById('asset-checkout-settings-agreement-updated-at'),
      ).not.toBeNull();
    });
    expect(mockToastSuccess).toHaveBeenCalledWith('Checkout settings saved');
  });

  it('enforces read-only mode when user cannot manage system settings', async () => {
    mockCanManageAssetCheckoutSettings.mockResolvedValue(false);

    render(<AssetCheckoutSettings />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/permission to update system settings/i);
    });

    expect(document.getElementById('asset-checkout-settings-default-period')).toBeDisabled();
    expect(document.getElementById('asset-checkout-settings-reminder-lead')).toBeDisabled();
    expect(
      document.getElementById('asset-checkout-settings-default-requires-acceptance'),
    ).toBeDisabled();
    expect(document.getElementById('asset-checkout-settings-email-on-checkout')).toBeDisabled();
    expect(document.getElementById('asset-checkout-settings-email-on-checkin')).toBeDisabled();
    expect(
      document.getElementById('asset-checkout-settings-notify-effective-holder'),
    ).toBeDisabled();
    expect(document.getElementById('asset-checkout-settings-agreement-text')).toBeDisabled();
    expect(document.getElementById('asset-checkout-settings-save')).toBeDisabled();
  });
});
