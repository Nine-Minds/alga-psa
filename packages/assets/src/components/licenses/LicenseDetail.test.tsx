/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetLicense = vi.fn();
const mockListSeats = vi.fn();
const mockCheckOut = vi.fn();
const mockCheckIn = vi.fn();
const mockReveal = vi.fn();
let mockCanUpdate = true;
let lastCheckOutProps: any = null;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../actions/licenseActions', () => ({
  getLicense: (...a: unknown[]) => mockGetLicense(...a),
  listLicenseSeats: (...a: unknown[]) => mockListSeats(...a),
  checkOutLicenseSeat: (...a: unknown[]) => mockCheckOut(...a),
  checkInLicenseSeat: (...a: unknown[]) => mockCheckIn(...a),
  revealLicenseProductKey: (...a: unknown[]) => mockReveal(...a),
}));
vi.mock('./useLicensePermissions', () => ({
  useLicensePermissions: () => ({ canCreate: true, canUpdate: mockCanUpdate, canDelete: true, isLoading: false }),
}));
vi.mock('./LicenseFormDialog', () => ({ LicenseFormDialog: () => null }));
vi.mock('../checkouts/CheckOutDialog', () => ({
  CheckOutDialog: (props: any) => {
    lastCheckOutProps = props;
    return props.isOpen ? <div id={props.id} role="dialog" /> : null;
  },
}));
vi.mock('../checkouts/CheckoutHolderChip', () => ({
  CheckoutHolderChip: ({ holderName, holderKind }: any) => <span data-kind={holderKind}>{holderName}</span>,
}));
vi.mock('./LicenseSeatCheckInDialog', () => ({
  LicenseSeatCheckInDialog: ({ isOpen, onConfirm }: any) =>
    isOpen ? <button id="confirm-checkin" onClick={() => void onConfirm(null)}>confirm</button> : null,
}));
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrentDateInUserTimeZone: () => '2026-12-12',
}));
vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({
  useCurrencyFormat: () => ({ money: (minor: number, cur?: string) => `${cur ?? 'USD'} ${(minor / 100).toFixed(2)}` }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    let text = String(options?.defaultValue ?? key);
    for (const [name, value] of Object.entries(options ?? {})) text = text.replace(`{{${name}}}`, String(value));
    return text;
  };
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...p }: any) => <button {...p}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ content, children }: any) => <span data-testid="tooltip" data-content={content}>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}>
      <tbody>
        {data.map((row: any, index: number) => (
          <tr key={index}>
            {columns.map((col: any, c: number) => (
              <td key={c}>{col.render ? col.render(row[col.dataIndex], row, index) : String(row[col.dataIndex] ?? '')}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import { LicenseDetail } from './LicenseDetail';

const baseLicense = {
  license_id: 'lic-1',
  name: 'Office 365',
  client_id: 'client-1',
  client_name: 'Acme Corp',
  seats: 3,
  seats_used: 1,
  seats_available: 2,
  reassignable: true,
  purchase_cost: 123456,
  purchase_cost_currency: 'EUR',
  expiration_date: null,
  has_product_key: true,
  product_key_masked: '••••-ABCD',
  software_name: null,
  vendor_name: null,
  manufacturer: null,
  order_number: null,
  purchase_date: null,
  licensed_to_name: null,
  licensed_to_email: null,
  notes: null,
};
const seat = {
  checkout_id: 'co-1',
  holder_kind: 'contact',
  holder_id: 'contact-1',
  holder_name: 'Jane Doe',
  client_id: 'client-1',
  checked_out_at: '2026-12-01T10:00:00.000Z',
  expected_checkin_at: null,
  checkout_note: 'Laptop user',
};

function renderDetail() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <LicenseDetail licenseId="lic-1" />
    </SWRConfig>,
  );
}

describe('LicenseDetail', () => {
  beforeEach(() => {
    mockCanUpdate = true;
    lastCheckOutProps = null;
    mockGetLicense.mockResolvedValue(baseLicense);
    mockListSeats.mockResolvedValue([seat]);
    mockCheckIn.mockResolvedValue({});
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows used/total, purchase cost through the currency formatter, and the masked key', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText('Office 365')).toBeInTheDocument());
    expect(screen.getByText('1 / 3')).toBeInTheDocument();
    expect(screen.getByText('EUR 1234.56')).toBeInTheDocument();
    expect(screen.getByText('••••-ABCD')).toBeInTheDocument();
    expect(screen.getByText('Jane Doe')).toBeInTheDocument();
  });

  it('opens CheckOutDialog limited to contact, user and asset with the license client and name', async () => {
    renderDetail();
    await waitFor(() => expect(document.getElementById('license-checkout-seat-button')).not.toBeNull());
    fireEvent.click(document.getElementById('license-checkout-seat-button')!);
    expect(document.getElementById('license-checkout-dialog')).not.toBeNull();
    expect([...lastCheckOutProps.allowedHolderKinds]).toEqual(['contact', 'user', 'asset']);
    expect(lastCheckOutProps.clientId).toBe('client-1');
    expect(lastCheckOutProps.itemSummary).toBe('Office 365');
  });

  it('disables check out with a tooltip when no seats are available', async () => {
    mockGetLicense.mockResolvedValue({ ...baseLicense, seats_used: 3, seats_available: 0 });
    renderDetail();
    await waitFor(() => expect(document.getElementById('license-checkout-seat-button')).not.toBeNull());
    expect(document.getElementById('license-checkout-seat-button')).toBeDisabled();
    const checkoutTooltip = document.getElementById('license-checkout-seat-button')!.closest('[data-testid="tooltip"]');
    expect(checkoutTooltip?.getAttribute('data-content')).toMatch(/All seats are checked out/);
  });

  it('calls checkOutLicenseSeat with the chosen holder and surfaces engine errors to the dialog', async () => {
    mockCheckOut.mockResolvedValue({ actionError: 'No seats are available for this license' });
    renderDetail();
    await waitFor(() => expect(document.getElementById('license-checkout-seat-button')).not.toBeNull());
    fireEvent.click(document.getElementById('license-checkout-seat-button')!);
    await expect(
      lastCheckOutProps.onConfirm({ holder: { kind: 'contact', id: 'contact-2' }, expectedCheckinAt: null, note: 'x' }),
    ).rejects.toThrow(/No seats are available/);
    expect(mockCheckOut).toHaveBeenCalledWith('lic-1', {
      holder: { kind: 'contact', id: 'contact-2' },
      expected_checkin_at: null,
      checkout_note: 'x',
    });
  });

  it('rejects holder kinds outside contact, user and asset', async () => {
    renderDetail();
    await waitFor(() => expect(document.getElementById('license-checkout-seat-button')).not.toBeNull());
    await expect(
      lastCheckOutProps.onConfirm({ holder: { kind: 'location', id: 'l1' }, expectedCheckinAt: null, note: null }),
    ).rejects.toThrow();
    expect(mockCheckOut).not.toHaveBeenCalled();
  });

  it('offers check-in for reassignable licenses and calls checkInLicenseSeat', async () => {
    renderDetail();
    await waitFor(() => expect(document.getElementById('license-seat-checkin-co-1')).not.toBeNull());
    fireEvent.click(document.getElementById('license-seat-checkin-co-1')!);
    fireEvent.click(document.getElementById('confirm-checkin')!);
    await waitFor(() => expect(mockCheckIn).toHaveBeenCalledWith('lic-1', 'co-1', undefined));
  });

  it('hides check-in and explains consumption for non-reassignable licenses', async () => {
    mockGetLicense.mockResolvedValue({ ...baseLicense, reassignable: false });
    renderDetail();
    await waitFor(() => expect(screen.getByText('Jane Doe')).toBeInTheDocument());
    expect(document.getElementById('license-seat-checkin-co-1')).toBeNull();
    expect(document.getElementById('license-nonreassignable-note')).not.toBeNull();
  });

  it('hides reveal and seat actions without license:update', async () => {
    mockCanUpdate = false;
    renderDetail();
    await waitFor(() => expect(screen.getByText('Jane Doe')).toBeInTheDocument());
    expect(document.getElementById('license-detail-key-reveal')).toBeNull();
    expect(document.getElementById('license-checkout-seat-button')).toBeNull();
    expect(document.getElementById('license-seat-checkin-co-1')).toBeNull();
  });

  it('reveals the key only through revealLicenseProductKey', async () => {
    mockReveal.mockResolvedValue({ license_id: 'lic-1', product_key: 'AAAA-BBBB-ABCD' });
    renderDetail();
    await waitFor(() => expect(document.getElementById('license-detail-key-reveal')).not.toBeNull());
    expect(mockReveal).not.toHaveBeenCalled();
    fireEvent.click(document.getElementById('license-detail-key-reveal')!);
    await waitFor(() => expect(screen.getByText('AAAA-BBBB-ABCD')).toBeInTheDocument());
  });
});
