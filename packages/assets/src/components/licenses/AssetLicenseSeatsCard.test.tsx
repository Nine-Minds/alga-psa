/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockListAssetSeats = vi.fn();

vi.mock('next/link', () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../actions/licenseActions', () => ({
  listAssetLicenseSeats: (...a: unknown[]) => mockListAssetSeats(...a),
  checkInLicenseSeat: vi.fn(),
}));
vi.mock('./LicenseSeatCheckInDialog', () => ({ LicenseSeatCheckInDialog: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    let text = String(options?.defaultValue ?? key);
    for (const [name, value] of Object.entries(options ?? {})) text = text.replace(`{{${name}}}`, String(value));
    return text;
  };
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...p }: any) => <button {...p}>{children}</button> }));

import { AssetLicenseSeatsCard } from './AssetLicenseSeatsCard';

const seat = (overrides: Record<string, unknown> = {}) => ({
  checkout_id: 'co-1',
  license_id: 'lic-1',
  license_name: 'Office 365',
  reassignable: true,
  checked_out_at: '2026-12-01T10:00:00.000Z',
  expected_checkin_at: null,
  ...overrides,
});

function renderCard() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <div id="host"><AssetLicenseSeatsCard assetId="asset-1" /></div>
    </SWRConfig>,
  );
}

describe('AssetLicenseSeatsCard', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders nothing when the asset holds no seats', async () => {
    mockListAssetSeats.mockResolvedValue({ seats: [], can_check_in: true });
    renderCard();
    await waitFor(() => expect(mockListAssetSeats).toHaveBeenCalledWith('asset-1'));
    expect(document.getElementById('asset-license-seats-card')).toBeNull();
  });

  it('renders nothing when the caller lacks access (action error)', async () => {
    mockListAssetSeats.mockResolvedValue({ permissionError: 'Permission denied' });
    renderCard();
    await waitFor(() => expect(mockListAssetSeats).toHaveBeenCalled());
    expect(document.getElementById('asset-license-seats-card')).toBeNull();
  });

  it('lists held seats with a link to the license and a check-in action', async () => {
    mockListAssetSeats.mockResolvedValue({ seats: [seat()], can_check_in: true });
    renderCard();
    await waitFor(() => expect(screen.getByText('Office 365')).toBeInTheDocument());
    expect(screen.getByText('Office 365').closest('a')).toHaveAttribute('href', '/msp/assets/licenses/lic-1');
    expect(document.getElementById('asset-license-seat-checkin-co-1')).not.toBeNull();
  });

  it('omits check-in when not permitted or the license is not reassignable', async () => {
    mockListAssetSeats.mockResolvedValue({ seats: [seat({ reassignable: false })], can_check_in: true });
    renderCard();
    await waitFor(() => expect(screen.getByText('Office 365')).toBeInTheDocument());
    expect(document.getElementById('asset-license-seat-checkin-co-1')).toBeNull();
  });
});
