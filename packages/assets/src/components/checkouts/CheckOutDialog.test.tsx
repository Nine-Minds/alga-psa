/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { FormField } from '@alga-psa/ui/components/FormField';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCheckOutAsset = vi.fn();
const mockGetAssetCheckoutSettings = vi.fn();
const mockListAssets = vi.fn();
const mockGetClientById = vi.fn();
const mockGetClientContacts = vi.fn();
const mockGetClientLocations = vi.fn();
const mockListInternalUsers = vi.fn();
const mockMutate = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();

vi.mock('swr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('swr')>();
  return {
    ...actual,
    useSWRConfig: () => ({ mutate: mockMutate }),
  };
});

const featureFlag = vi.hoisted(() => ({ enabled: false }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: featureFlag.enabled, loading: false }),
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, label, checked, onCheckedChange, disabled }: any) => (
    <label>
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={Boolean(checked)}
        disabled={disabled}
        onChange={(e) => onCheckedChange(e.target.checked)}
      />
      {label}
    </label>
  ),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

vi.mock('../../actions/assetCheckoutActions', () => ({
  checkOutAsset: (...args: unknown[]) => mockCheckOutAsset(...args),
}));

vi.mock('../../actions/assetCheckoutSettingsActions', () => ({
  getAssetCheckoutSettings: (...args: unknown[]) => mockGetAssetCheckoutSettings(...args),
}));

vi.mock('../../actions/assetActions', () => ({
  listAssets: (...args: unknown[]) => mockListAssets(...args),
}));

vi.mock('../../actions/clientLookupActions', () => ({
  getClientByIdForAssets: (...args: unknown[]) => mockGetClientById(...args),
  getClientContactsForAssets: (...args: unknown[]) => mockGetClientContacts(...args),
  getClientLocationsForAssets: (...args: unknown[]) => mockGetClientLocations(...args),
}));

vi.mock('../custody/custodyClient', () => ({
  useCustodyUsers: () => mockListInternalUsers(),
}));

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

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, selectedClientId, onSelect, disabled, modal }: any) => (
    <select
      id={id}
      value={selectedClientId ?? ''}
      disabled={disabled}
      data-modal={String(Boolean(modal))}
      onChange={(e) => onSelect(e.target.value || null)}
    >
      <option value="">Select client</option>
      <option value="client-1">Own MSP Co</option>
      <option value="client-2">Acme Corp</option>
      <option value="client-3">Beta LLC</option>
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, contacts, value, onValueChange, disabled }: any) => (
    <select id={id} value={value} disabled={disabled} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select contact</option>
      {contacts.map((c: any) => (
        <option key={c.contact_name_id} value={c.contact_name_id}>
          {c.full_name}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: ({ id, users, value, onValueChange }: any) => (
    <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select user</option>
      {users.map((u: any) => (
        <option key={u.user_id} value={u.user_id}>
          {[u.first_name, u.last_name].filter(Boolean).join(' ') || u.username}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange, disabled }: any) => (
    <select id={id} value={value ?? ''} disabled={disabled} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select option</option>
      {options.map((opt: any) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', () => ({
  AsyncSearchableSelect: ({ id, value, onChange, loadOptions }: any) => {
    const [opts, setOpts] = React.useState<any[]>([]);
    React.useEffect(() => {
      void loadOptions({ search: '', page: 1, limit: 15 }).then((res: any) => setOpts(res.options));
    }, [loadOptions]);
    return (
      <select
        id={id}
        value={value}
        onChange={(e) => {
          const picked = opts.find((o) => o.value === e.target.value);
          onChange(e.target.value, picked);
        }}
      >
        <option value="">Select asset</option>
        {opts.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label} {opt.secondaryLabel}
          </option>
        ))}
      </select>
    );
  },
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, value, onChange }: any) => (
    <input
      id={id}
      type="date"
      value={value ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}` : ''}
      onChange={(e) => {
        if (!e.target.value) {
          onChange(undefined);
          return;
        }
        const [y, m, d] = e.target.value.split('-').map(Number);
        onChange(new Date(y, m - 1, d));
      }}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ id, value, onChange, label: _l, ...props }: any) => (
    <textarea id={id} value={value} onChange={onChange} {...props} />
  ),
}));

import { CheckOutDialog } from './CheckOutDialog';

const SELF_ASSET_ID = 'asset-self-1';
const OTHER_ASSET_ID = 'asset-other-2';
const CLIENT_ID = 'client-1';

describe('CheckOutDialog (F019)', () => {
  beforeEach(() => {
    featureFlag.enabled = false;
    mockCheckOutAsset.mockReset();
    mockGetAssetCheckoutSettings.mockReset();
    mockListAssets.mockReset();
    mockGetClientById.mockReset();
    mockGetClientContacts.mockReset();
    mockGetClientLocations.mockReset();
    mockListInternalUsers.mockReset();
    mockMutate.mockReset();
    mockToastSuccess.mockReset();
    mockToastError.mockReset();

    mockGetAssetCheckoutSettings.mockResolvedValue({
      tenant: 'tenant-1',
      default_checkout_period_days: null,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_text_hash: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      agreement_updated_at: null,
      updated_by: null,
      created_at: null,
      updated_at: null,
    });
    mockGetClientById.mockResolvedValue({ client_id: CLIENT_ID, client_name: 'Acme Customer' });
    mockGetClientContacts.mockImplementation(async (cid: string) => {
      if (cid === 'client-2') {
        return [{ contact_name_id: 'contact-acme', full_name: 'Alice Acme' }];
      }
      if (cid === 'client-3') {
        return [{ contact_name_id: 'contact-beta', full_name: 'Bob Beta' }];
      }
      return [{ contact_name_id: 'contact-1', full_name: 'Jane Contact' }];
    });
    mockGetClientLocations.mockImplementation(async (cid: string) => {
      if (cid === 'client-2') {
        return [{ location_id: 'loc-acme', location_name: 'Acme West Office' }];
      }
      if (cid === 'client-3') {
        return [{ location_id: 'loc-beta', location_name: 'Beta Warehouse' }];
      }
      return [{ location_id: 'loc-1', location_name: 'HQ Conference Room' }];
    });
    mockListInternalUsers.mockReturnValue([
      { user_id: 'user-active', first_name: 'Alex', last_name: 'Tech', user_type: 'internal', is_inactive: false },
      { user_id: 'user-inactive', first_name: 'Old', last_name: 'User', user_type: 'internal', is_inactive: true },
      { user_id: 'user-portal', first_name: 'Portal', last_name: 'Contact', user_type: 'client_portal', is_inactive: false },
    ]);
    mockListAssets.mockResolvedValue({
      assets: [
        { asset_id: SELF_ASSET_ID, name: 'Dock-Self', asset_tag: 'TAG-SELF' },
        { asset_id: OTHER_ASSET_ID, name: 'Laptop-Host', asset_tag: 'TAG-HOST' },
      ],
      total: 2,
    });
  });

  afterEach(cleanup);

  it('offers all 5 holder kinds by default (including client) and excludes out-of-scope controls', () => {
    render(
      <CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    expect(document.getElementById('asset-checkout-dialog-kind-contact')).not.toBeNull();
    expect(document.getElementById('asset-checkout-dialog-kind-user')).not.toBeNull();
    expect(document.getElementById('asset-checkout-dialog-kind-location')).not.toBeNull();
    expect(document.getElementById('asset-checkout-dialog-kind-asset')).not.toBeNull();
    expect(document.getElementById('asset-checkout-dialog-kind-client')).not.toBeNull();
    // Visible label for Expected check-in date (DatePicker does not render a visible <label>)
    expect(screen.getByRole('group', { name: 'Expected check-in date' })).toContainElement(
      document.getElementById('asset-checkout-dialog-expected-checkin')
    );
    // Out-of-scope controls must not exist in S22
    expect(screen.queryByText(/requires acceptance/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/email the holder/i)).not.toBeInTheDocument();
  });

  it('locks client-owned client-holder checkout to the asset client with resolved display name (no UUID)', async () => {
    const onClose = vi.fn();
    mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-client' }, previousCheckout: null });

    render(
      <CheckOutDialog
        isOpen={true}
        onClose={onClose}
        assetId={SELF_ASSET_ID}
        clientId={CLIENT_ID}
        ownership="client"
      />
    );

    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-client')!);

    await waitFor(() => {
      const lockedBox = document.getElementById('asset-checkout-dialog-locked-client');
      expect(lockedBox).not.toBeNull();
      expect(lockedBox?.textContent).toContain('Acme Customer');
      expect(lockedBox?.textContent).not.toContain(CLIENT_ID);
    });
    expect(document.getElementById('asset-checkout-dialog-client-picker')).toBeNull();

    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckOutAsset).toHaveBeenCalledWith(
        SELF_ASSET_ID,
        { kind: 'client', id: CLIENT_ID },
        expect.objectContaining({ source: 'manual', transfer: false })
      );
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('offers cross-client pickers for MSP-owned assets across client, contact, and location while keeping asset same-client', async () => {
    const onClose = vi.fn();
    mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-msp' }, previousCheckout: null });

    render(
      <CheckOutDialog
        isOpen={true}
        onClose={onClose}
        assetId={SELF_ASSET_ID}
        clientId={CLIENT_ID}
        ownership="msp"
      />
    );

    // Contact kind on MSP-owned asset: target ClientPicker above disabled ContactPicker until client chosen
    const contactSelect = document.getElementById('asset-checkout-dialog-contact-picker') as HTMLSelectElement;
    expect(contactSelect).toBeDisabled();

    const targetClientSelect = document.getElementById('asset-checkout-dialog-target-client-picker') as HTMLSelectElement;
    expect(targetClientSelect).toHaveAttribute('data-modal', 'true');
    fireEvent.change(targetClientSelect, { target: { value: 'client-2' } });

    await waitFor(() => {
      expect(mockGetClientContacts).toHaveBeenCalledWith('client-2');
      expect(Array.from(contactSelect.options).map((o) => o.value)).toContain('contact-acme');
    });

    fireEvent.change(contactSelect, { target: { value: 'contact-acme' } });
    expect(contactSelect.value).toBe('contact-acme');

    // Switching target client clears the previously selected contact holder
    fireEvent.change(targetClientSelect, { target: { value: 'client-3' } });
    await waitFor(() => {
      expect(contactSelect.value).toBe('');
      expect(Array.from(contactSelect.options).map((o) => o.value)).toContain('contact-beta');
    });

    // Location kind on MSP-owned asset: cross-client target ClientPicker + location CustomSelect
    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-location')!);
    const locSelect = document.getElementById('asset-checkout-dialog-location-picker') as HTMLSelectElement;
    expect(locSelect).toBeDisabled();
    fireEvent.change(document.getElementById('asset-checkout-dialog-target-client-picker')!, {
      target: { value: 'client-2' },
    });
    await waitFor(() => {
      expect(mockGetClientLocations).toHaveBeenCalledWith('client-2');
      expect(Array.from(locSelect.options).map((o) => o.value)).toContain('loc-acme');
    });

    // Asset kind stays strictly scoped to the MSP asset's own clientId
    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-asset')!);
    await waitFor(() => {
      expect(mockListAssets).toHaveBeenCalledWith(expect.objectContaining({ client_id: CLIENT_ID }));
    });
    expect(document.getElementById('asset-checkout-dialog-target-client-picker')).toBeNull();

    // Client kind on MSP-owned asset: allows picking any client
    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-client')!);
    const clientPicker = document.getElementById('asset-checkout-dialog-client-picker') as HTMLSelectElement;
    expect(clientPicker).not.toBeNull();
    expect(clientPicker).toHaveAttribute('data-modal', 'true');
    fireEvent.change(clientPicker, { target: { value: 'client-2' } });
    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckOutAsset).toHaveBeenCalledWith(
        SELF_ASSET_ID,
        { kind: 'client', id: 'client-2' },
        expect.objectContaining({ source: 'manual', transfer: false })
      );
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('submits atomic transfer when transfer={true} with transfer dialog copy', async () => {
    const onClose = vi.fn();
    mockCheckOutAsset.mockResolvedValue({
      checkout: { checkout_id: 'co-2' },
      previousCheckout: { checkout_id: 'co-1' },
    });

    render(
      <CheckOutDialog
        isOpen={true}
        onClose={onClose}
        assetId={SELF_ASSET_ID}
        clientId={CLIENT_ID}
        ownership="msp"
        transfer={true}
      />
    );

    expect(screen.getByRole('dialog')).toHaveAttribute('aria-label', 'Transfer asset');
    expect(document.getElementById('asset-checkout-dialog-submit')).toHaveTextContent('Transfer');

    fireEvent.change(document.getElementById('asset-checkout-dialog-target-client-picker')!, {
      target: { value: 'client-2' },
    });
    await waitFor(() => {
      const contactSelect = document.getElementById('asset-checkout-dialog-contact-picker') as HTMLSelectElement;
      expect(Array.from(contactSelect.options).map((o) => o.value)).toContain('contact-acme');
    });
    fireEvent.change(document.getElementById('asset-checkout-dialog-contact-picker')!, {
      target: { value: 'contact-acme' },
    });
    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckOutAsset).toHaveBeenCalledWith(
        SELF_ASSET_ID,
        { kind: 'contact', id: 'contact-acme' },
        {
          expectedCheckinAt: null,
          note: null,
          source: 'manual',
          transfer: true,
        }
      );
    });
    expect(mockToastSuccess).toHaveBeenCalledWith('Asset transferred');
    expect(onClose).toHaveBeenCalled();
  });

  it('filters user picker to active licensed MSP users and submits user checkout with due date and note', async () => {
    const onClose = vi.fn();
    mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, previousCheckout: null });

    render(
      <CheckOutDialog isOpen={true} onClose={onClose} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-user')!);

    const userSelect = document.getElementById('asset-checkout-dialog-user-picker') as HTMLSelectElement;
    const optionValues = Array.from(userSelect.options).map((o) => o.value);
    expect(optionValues).toContain('user-active');
    expect(optionValues).not.toContain('user-inactive');
    expect(optionValues).not.toContain('user-portal');

    fireEvent.change(userSelect, { target: { value: 'user-active' } });
    fireEvent.change(document.getElementById('asset-checkout-dialog-expected-checkin')!, {
      target: { value: '2026-12-31' },
    });
    fireEvent.change(document.getElementById('asset-checkout-dialog-note')!, {
      target: { value: 'Field kit loaner' },
    });

    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckOutAsset).toHaveBeenCalledWith(
        SELF_ASSET_ID,
        { kind: 'user', id: 'user-active' },
        {
          expectedCheckinAt: '2026-12-31',
          note: 'Field kit loaner',
          source: 'manual',
          transfer: false,
        }
      );
    });

    expect(mockMutate).toHaveBeenCalledTimes(1);
    const matcher = mockMutate.mock.calls[0][0] as (key: unknown) => boolean;
    expect(matcher(['asset', SELF_ASSET_ID, 'checkouts'])).toBe(true);
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    ['requested', 'Checkout requested — awaiting approval', 'Asset checked out'],
    ['open', 'Asset checked out', 'Checkout requested — awaiting approval'],
  ])('shows the right toast when checkout state is %s', async (state, expected, unexpected) => {
    mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1', state }, previousCheckout: null });
    const onClose = vi.fn();

    render(
      <CheckOutDialog isOpen={true} onClose={onClose} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-user')!);
    fireEvent.change(document.getElementById('asset-checkout-dialog-user-picker')!, {
      target: { value: 'user-active' },
    });
    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith(expected));
    expect(mockToastSuccess).not.toHaveBeenCalledWith(unexpected);
    expect(onClose).toHaveBeenCalled();
  });

  it('switches across location and asset kinds and excludes self from asset-holder options', async () => {
    render(
      <CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    // Location kind
    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-location')!);
    await waitFor(() => {
      const locSelect = document.getElementById('asset-checkout-dialog-location-picker') as HTMLSelectElement;
      expect(Array.from(locSelect.options).map((o) => o.textContent)).toContain('HQ Conference Room');
    });

    // Asset kind
    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-asset')!);
    await waitFor(() => {
      const assetSelect = document.getElementById('asset-checkout-dialog-asset-picker') as HTMLSelectElement;
      const values = Array.from(assetSelect.options).map((o) => o.value);
      expect(values).toContain(OTHER_ASSET_ID);
      expect(values).not.toContain(SELF_ASSET_ID);
      expect(assetSelect.textContent).toContain('Laptop-Host');
      expect(assetSelect.textContent).toContain('TAG-HOST');
      expect(assetSelect.textContent).not.toContain(OTHER_ASSET_ID);
    });
  });

  it('surfaces AssetActionError cleanly without closing the dialog', async () => {
    const onClose = vi.fn();
    mockCheckOutAsset.mockResolvedValue({ actionError: 'Asset is already checked out' });

    render(
      <CheckOutDialog isOpen={true} onClose={onClose} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    await waitFor(() => {
      const select = document.getElementById('asset-checkout-dialog-contact-picker') as HTMLSelectElement;
      expect(select.options.length).toBeGreaterThan(1);
    });

    fireEvent.change(document.getElementById('asset-checkout-dialog-contact-picker')!, {
      target: { value: 'contact-1' },
    });
    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    expect(await screen.findByRole('alert')).toHaveTextContent('Asset is already checked out');
    expect(mockToastError).toHaveBeenCalledWith('Asset is already checked out');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('prefills expectedCheckinDate from tenant default_checkout_period_days and submits null when cleared', async () => {
    const today = new Date();
    const expectedDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 14);
    const expectedIsoDate = `${expectedDate.getFullYear()}-${String(expectedDate.getMonth() + 1).padStart(2, '0')}-${String(expectedDate.getDate()).padStart(2, '0')}`;

    mockGetAssetCheckoutSettings.mockResolvedValue({
      tenant: 'tenant-1',
      default_checkout_period_days: 14,
      reminder_lead_days: 3,
      default_requires_acceptance: true,
      email_holders_on_checkout: true,
      email_holders_on_checkin: true,
      notify_effective_holder: false,
      agreement_text: 'Policy',
      agreement_version: 2,
      agreement_text_hash: 'sha256:abc',
      agreement_updated_at: '2026-12-01T00:00:00.000Z',
      updated_by: null,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });
    mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-2' }, previousCheckout: null });

    const { rerender } = render(
      <CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    const dateInput = document.getElementById('asset-checkout-dialog-expected-checkin') as HTMLInputElement;
    await waitFor(() => {
      expect(dateInput.value).toBe(expectedIsoDate);
    });

    // S31 control is still excluded; the S32 receipt checkbox now shows for the default contact holder.
    expect(screen.queryByText(/requires acceptance/i)).not.toBeInTheDocument();
    expect(screen.getByText(/email the holder/i)).toBeInTheDocument();

    // Clearing the prefilled date submits explicit null so engine creates an open-ended checkout
    fireEvent.change(dateInput, { target: { value: '' } });
    expect(dateInput.value).toBe('');

    await waitFor(() => {
      const select = document.getElementById('asset-checkout-dialog-contact-picker') as HTMLSelectElement;
      expect(select.options.length).toBeGreaterThan(1);
    });
    fireEvent.change(document.getElementById('asset-checkout-dialog-contact-picker')!, {
      target: { value: 'contact-1' },
    });
    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckOutAsset).toHaveBeenCalledWith(
        SELF_ASSET_ID,
        { kind: 'contact', id: 'contact-1' },
        {
          expectedCheckinAt: null,
          note: null,
          source: 'manual',
          transfer: false,
          notifyHolder: true,
        }
      );
    });

    // Re-opening after close prefills again cleanly
    rerender(
      <CheckOutDialog isOpen={false} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );
    rerender(
      <CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );
    await waitFor(() => {
      const reopenedInput = document.getElementById('asset-checkout-dialog-expected-checkin') as HTMLInputElement;
      expect(reopenedInput.value).toBe(expectedIsoDate);
    });
  });

  it('leaves expectedCheckinDate blank when tenant default is null or settings fetch fails without blocking checkout', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetAssetCheckoutSettings.mockRejectedValue(new Error('network glitch'));
    mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-3' }, previousCheckout: null });

    render(
      <CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    await waitFor(() => {
      const select = document.getElementById('asset-checkout-dialog-contact-picker') as HTMLSelectElement;
      expect(select.options.length).toBeGreaterThan(1);
    });

    const dateInput = document.getElementById('asset-checkout-dialog-expected-checkin') as HTMLInputElement;
    expect(dateInput.value).toBe('');

    fireEvent.change(document.getElementById('asset-checkout-dialog-contact-picker')!, {
      target: { value: 'contact-1' },
    });
    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

    await waitFor(() => {
      expect(mockCheckOutAsset).toHaveBeenCalledWith(
        SELF_ASSET_ID,
        { kind: 'contact', id: 'contact-1' },
        {
          expectedCheckinAt: null,
          note: null,
          source: 'manual',
          transfer: false,
        }
      );
    });
    consoleSpy.mockRestore();
  });

  it('does not overwrite a manual date change if settings resolve afterwards', async () => {
    let resolveSettings!: (value: unknown) => void;
    mockGetAssetCheckoutSettings.mockImplementation(
      () => new Promise((resolve) => { resolveSettings = resolve; })
    );

    render(
      <CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    const dateInput = document.getElementById('asset-checkout-dialog-expected-checkin') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2027-03-15' } });
    expect(dateInput.value).toBe('2027-03-15');

    resolveSettings({
      tenant: 'tenant-1',
      default_checkout_period_days: 7,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_text_hash: 'sha256:abc',
      agreement_updated_at: null,
      updated_by: null,
      created_at: null,
      updated_at: null,
    });

    await waitFor(() => {
      expect(dateInput.value).toBe('2027-03-15');
    });
  });

  it('supports client holder kind (showing clientName, never raw clientId) and optional product checkout props', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <CheckOutDialog
        isOpen={true}
        onClose={onClose}
        clientId={CLIENT_ID}
        clientName="Acme Corp"
        allowedHolderKinds={['contact', 'user', 'location', 'client']}
        defaultHolderKind="contact"
        submitLabel="Issue"
        submittingLabel="Issuing..."
        showExpectedCheckin={false}
        onConfirm={onConfirm}
      />
    );

    // Expected check-in date picker is hidden for consumables
    expect(document.getElementById('asset-checkout-dialog-expected-checkin')).toBeNull();
    expect(document.getElementById('asset-checkout-dialog-submit')).toHaveTextContent('Issue');

    // Switch to client holder tab -> auto-selects clientId and displays clientName (never raw UUID)
    fireEvent.click(document.getElementById('asset-checkout-dialog-kind-client')!);
    const summary = document.getElementById('asset-checkout-dialog-locked-client');
    expect(summary).not.toBeNull();
    expect(summary).toHaveTextContent('Acme Corp');
    expect(summary).not.toHaveTextContent(CLIENT_ID);

    fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith({
        holder: { kind: 'client', id: CLIENT_ID },
        expectedCheckinAt: null,
        note: null,
      });
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('falls back to "This client" when clientName is omitted and checks injected fields on submit', () => {
    render(
      <CheckOutDialog
        isOpen={true}
        onClose={vi.fn()}
        clientId={CLIENT_ID}
        allowedHolderKinds={['client']}
        defaultHolderKind="client"
        extraFields={<FormField label="Quantity" error="Enter a quantity."><input /></FormField>}
      />
    );

    const summary = document.getElementById('asset-checkout-dialog-locked-client');
    expect(summary).toHaveTextContent('This client');
    expect(summary).not.toHaveTextContent(CLIENT_ID);
    const submit = document.getElementById('asset-checkout-dialog-submit')!;
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(screen.getByText('Enter a quantity.')).toBeInTheDocument();
  });
  describe('Email the holder (F039)', () => {
    const settingsWith = (patch: Record<string, unknown>) =>
      mockGetAssetCheckoutSettings.mockResolvedValue({
        tenant: 'tenant-1',
        default_checkout_period_days: null,
        reminder_lead_days: 3,
        default_requires_acceptance: false,
        email_holders_on_checkout: true,
        email_holders_on_checkin: true,
        notify_effective_holder: false,
        agreement_text: '',
        agreement_version: 1,
        ...patch,
      });
    const checkbox = () => document.getElementById('asset-checkout-dialog-email-holder') as HTMLInputElement | null;

    it('shows the checkbox for a contact holder, defaults it on, and sends notifyHolder', async () => {
      settingsWith({});
      mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, previousCheckout: null });
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} defaultHolderKind="contact" />);

      await waitFor(() => expect(checkbox()).not.toBeNull());
      expect(checkbox()!.checked).toBe(true);

      fireEvent.change(document.getElementById('asset-checkout-dialog-contact-picker')!, { target: { value: 'contact-1' } });
      fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

      await waitFor(() => {
        expect(mockCheckOutAsset).toHaveBeenCalledWith(
          SELF_ASSET_ID,
          { kind: 'contact', id: 'contact-1' },
          expect.objectContaining({ notifyHolder: true })
        );
      });
    });

    it('omits notifyHolder when the technician unticks the box', async () => {
      settingsWith({});
      mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, previousCheckout: null });
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} defaultHolderKind="contact" />);

      await waitFor(() => expect(checkbox()).not.toBeNull());
      fireEvent.click(checkbox()!);
      expect(checkbox()!.checked).toBe(false);

      fireEvent.change(document.getElementById('asset-checkout-dialog-contact-picker')!, { target: { value: 'contact-1' } });
      fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);

      await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalled());
      expect(mockCheckOutAsset.mock.calls[0][2]).not.toHaveProperty('notifyHolder');
    });

    it('shows it unchecked for a user holder (opt-in)', async () => {
      settingsWith({});
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />);
      fireEvent.click(document.getElementById('asset-checkout-dialog-kind-user')!);
      await waitFor(() => expect(checkbox()).not.toBeNull());
      expect(checkbox()!.checked).toBe(false);
    });

    it('is hidden when the tenant setting is off', async () => {
      settingsWith({ email_holders_on_checkout: false });
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} defaultHolderKind="contact" />);
      await waitFor(() => expect(mockGetAssetCheckoutSettings).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(checkbox()).toBeNull();
    });

    it('is hidden for location, asset and client holders unless notify_effective_holder is on, and never for location or client', async () => {
      settingsWith({});
      const { unmount } = render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />);
      await waitFor(() => expect(mockGetAssetCheckoutSettings).toHaveBeenCalled());
      for (const kind of ['location', 'asset', 'client']) {
        fireEvent.click(document.getElementById(`asset-checkout-dialog-kind-${kind}`)!);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(checkbox()).toBeNull();
      }
      unmount();

      settingsWith({ notify_effective_holder: true });
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />);
      await waitFor(() => expect(mockGetAssetCheckoutSettings).toHaveBeenCalledTimes(2));
      // A location has no effective contact, so no box even with the setting on.
      fireEvent.click(document.getElementById('asset-checkout-dialog-kind-location')!);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(checkbox()).toBeNull();
      // An asset holder resolves to its effective contact, so the box shows.
      fireEvent.click(document.getElementById('asset-checkout-dialog-kind-asset')!);
      await waitFor(() => expect(checkbox()).not.toBeNull());
      fireEvent.click(document.getElementById('asset-checkout-dialog-kind-client')!);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(checkbox()).toBeNull();
    });

    it('is hidden for custom onConfirm flows', async () => {
      settingsWith({});
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} clientId={CLIENT_ID} defaultHolderKind="contact" onConfirm={vi.fn()} />);
      await waitFor(() => expect(mockGetAssetCheckoutSettings).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(checkbox()).toBeNull();
    });
  });

  describe('requires-acceptance switch (S31 / F033)', () => {
    const SWITCH_ID = 'asset-checkout-dialog-requires-acceptance';

    it('is absent with the asset-checkout flag off, even for a contact holder', async () => {
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />);
      await waitFor(() => expect(mockGetAssetCheckoutSettings).toHaveBeenCalled());
      expect(document.getElementById(SWITCH_ID)).toBeNull();
    });

    it('defaults from the tenant setting, shows only for contact and user holders, and is sent when on', async () => {
      featureFlag.enabled = true;
      mockGetAssetCheckoutSettings.mockResolvedValue({
        ...(await mockGetAssetCheckoutSettings()),
        default_requires_acceptance: true,
      });
      mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1', state: 'open' }, previousCheckout: null });

      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />);

      // Contact is the default kind: the switch appears, on by default from settings.
      await waitFor(() => {
        const input = document.getElementById(SWITCH_ID) as HTMLInputElement | null;
        expect(input).not.toBeNull();
        expect(input!.checked).toBe(true);
      });

      // Location and asset holders hide it.
      fireEvent.click(document.getElementById('asset-checkout-dialog-kind-location')!);
      expect(document.getElementById(SWITCH_ID)).toBeNull();
      fireEvent.click(document.getElementById('asset-checkout-dialog-kind-asset')!);
      expect(document.getElementById(SWITCH_ID)).toBeNull();

      // User holder shows it again; submit sends requiresAcceptance.
      fireEvent.click(document.getElementById('asset-checkout-dialog-kind-user')!);
      expect((document.getElementById(SWITCH_ID) as HTMLInputElement).checked).toBe(true);
      fireEvent.change(document.getElementById('asset-checkout-dialog-user-picker')!, { target: { value: 'user-active' } });
      fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);
      await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
      expect(mockCheckOutAsset.mock.calls[0][2]).toMatchObject({ requiresAcceptance: true });

      // Turning it off sends nothing for acceptance.
      mockCheckOutAsset.mockClear();
      fireEvent.click(document.getElementById(SWITCH_ID)!);
      expect((document.getElementById(SWITCH_ID) as HTMLInputElement).checked).toBe(false);
      fireEvent.click(document.getElementById('asset-checkout-dialog-submit')!);
      await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
      expect(mockCheckOutAsset.mock.calls[0][2]).not.toHaveProperty('requiresAcceptance');
    });

    it('defaults off when the tenant setting is off and is not offered on custom-confirm flows', async () => {
      featureFlag.enabled = true;
      render(<CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />);
      await waitFor(() => expect(document.getElementById(SWITCH_ID)).not.toBeNull());
      expect((document.getElementById(SWITCH_ID) as HTMLInputElement).checked).toBe(false);
      cleanup();

      render(
        <CheckOutDialog isOpen={true} onClose={vi.fn()} clientId={CLIENT_ID} onConfirm={vi.fn(async () => undefined)} />
      );
      await waitFor(() => expect(mockGetAssetCheckoutSettings).toHaveBeenCalled());
      expect(document.getElementById(SWITCH_ID)).toBeNull();
    });
  });
});
