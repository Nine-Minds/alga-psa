/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCheckOutAsset = vi.fn();
const mockListAssets = vi.fn();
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

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

vi.mock('../../actions/assetCheckoutActions', () => ({
  checkOutAsset: (...args: unknown[]) => mockCheckOutAsset(...args),
}));

vi.mock('../../actions/assetActions', () => ({
  listAssets: (...args: unknown[]) => mockListAssets(...args),
}));

vi.mock('../../actions/clientLookupActions', () => ({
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

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, contacts, value, onValueChange }: any) => (
    <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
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
  default: ({ id, options, value, onValueChange }: any) => (
    <select id={id} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}>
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
    mockCheckOutAsset.mockReset();
    mockListAssets.mockReset();
    mockGetClientContacts.mockReset();
    mockGetClientLocations.mockReset();
    mockListInternalUsers.mockReset();
    mockMutate.mockReset();
    mockToastSuccess.mockReset();
    mockToastError.mockReset();

    mockGetClientContacts.mockResolvedValue([
      { contact_name_id: 'contact-1', full_name: 'Jane Contact' },
    ]);
    mockGetClientLocations.mockResolvedValue([
      { location_id: 'loc-1', location_name: 'HQ Conference Room' },
    ]);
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

  it('offers only the 4 S13 holder kinds and excludes out-of-scope controls', () => {
    render(
      <CheckOutDialog isOpen={true} onClose={vi.fn()} assetId={SELF_ASSET_ID} clientId={CLIENT_ID} />
    );

    expect(document.getElementById('asset-checkout-dialog-kind-contact')).not.toBeNull();
    expect(document.getElementById('asset-checkout-dialog-kind-user')).not.toBeNull();
    expect(document.getElementById('asset-checkout-dialog-kind-location')).not.toBeNull();
    expect(document.getElementById('asset-checkout-dialog-kind-asset')).not.toBeNull();
    // Visible label for Expected check-in date (DatePicker does not render a visible <label>)
    expect(screen.getByLabelText('Expected check-in date')).toHaveAttribute(
      'id',
      'asset-checkout-dialog-expected-checkin'
    );
    // Out-of-scope controls must not exist in S13
    expect(document.getElementById('asset-checkout-dialog-kind-client')).toBeNull();
    expect(screen.queryByText(/requires acceptance/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/email the holder/i)).not.toBeInTheDocument();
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
    const summary = document.getElementById('asset-checkout-dialog-client-summary');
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

  it('falls back to "This client" when clientName is omitted and honors isSubmitDisabled', () => {
    render(
      <CheckOutDialog
        isOpen={true}
        onClose={vi.fn()}
        clientId={CLIENT_ID}
        allowedHolderKinds={['client']}
        defaultHolderKind="client"
        isSubmitDisabled={true}
      />
    );

    const summary = document.getElementById('asset-checkout-dialog-client-summary');
    expect(summary).toHaveTextContent('This client');
    expect(summary).not.toHaveTextContent(CLIENT_ID);
    expect(document.getElementById('asset-checkout-dialog-submit')).toBeDisabled();
  });
});
