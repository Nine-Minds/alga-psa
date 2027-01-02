/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockCreateAsset = vi.fn();
const mockGetTenantOwnClient = vi.fn();
const mockGetLocations = vi.fn();
const mockGetContacts = vi.fn();
const mockPreviewAssetNumber = vi.fn();
const mockToastError = vi.fn();
const mockToastSuccess = vi.fn();

const mockUseFeatureFlag = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true })));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('./custody/custodyClient', () => ({ useCustodyUsers: () => [] }));
vi.mock('../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: vi.fn(async () => ({ open_checkout: null, checkouts: [] })),
  checkOutAsset: vi.fn(),
  checkInAsset: vi.fn(),
}));

vi.mock('../actions/assetActions', () => ({
  createAsset: (...args: unknown[]) => mockCreateAsset(...args),
  getAsset: vi.fn(),
  updateAsset: vi.fn(),
}));

vi.mock('../actions/assetNumberingActions', () => ({
  previewAssetNumber: (...args: unknown[]) => mockPreviewAssetNumber(...args),
}));

vi.mock('../actions/clientLookupActions', () => ({
  getClientLocationsForAssets: (...args: unknown[]) => mockGetLocations(...args),
  getClientContactsForAssets: (...args: unknown[]) => mockGetContacts(...args),
  getClientBillingProfilesForAssets: vi.fn(async () => []),
  getVendorOptionsForAssets: vi.fn(async () => []),
  getTenantOwnClientForAssets: (...args: unknown[]) => mockGetTenantOwnClient(...args),
}));

vi.mock('../actions/assetTypeRegistryActions', () => ({
  getAssetTypes: vi.fn(async () => []),
}));

vi.mock('../actions/assetStatusActions', () => ({
  listAssetStatuses: vi.fn(async () => [
    {
      tenant: 't',
      status_id: 'st-active',
      slug: 'active',
      label: 'Active',
      kind: 'deployable',
      is_builtin: true,
      is_active: true,
      display_order: 0,
      created_at: '',
      updated_at: '',
    },
  ]),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, id }: any) => <a id={id} href={href}>{children}</a>,
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));


vi.mock('@alga-psa/ui', () => ({
  useClientDrawer: () => null,
}));

vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({
  useRegisterUIComponent: () => ({}),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    let result = String(options?.defaultValue ?? key);
    for (const [k, v] of Object.entries(options ?? {})) {
      if (k !== 'defaultValue') result = result.replace(`{{${k}}}`, String(v));
    }
    return result;
  };
  return { useOptionalI18n: () => undefined, useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, id }: any) => <div id={id}>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, name, value, onChange, required }: any) => (
    <input id={id} name={name} value={value ?? ''} onChange={onChange} required={required} />
  ),
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, label, checked, onChange }: any) => (
    <label>
      <input id={id} type="checkbox" checked={Boolean(checked)} onChange={onChange} />
      {label}
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id }: any) => <input id={id} type="date" readOnly />,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ id, children, role }: any) => <div id={id} role={role}>{children}</div>,
  AlertDescription: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/Spinner', () => ({
  __esModule: true,
  default: () => <div data-testid="spinner" />,
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, selectedClientId, onSelect, disabled, knownClients = [] }: any) => (
    <select
      id={id}
      value={selectedClientId ?? ''}
      disabled={disabled}
      onChange={(e) => onSelect(e.target.value || null)}
    >
      <option value="">Select client</option>
      <option value="cust-client-1">Acme Customer</option>
      {knownClients.map((c: any) => (
        <option key={c.client_id} value={c.client_id}>
          {c.client_name}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options = [], value, onValueChange, disabled }: any) => (
    <select
      id={id}
      value={value ?? ''}
      disabled={disabled}
      onChange={(e) => onValueChange(e.target.value)}
    >
      <option value="">Select option</option>
      {options.map((o: any) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, contacts = [], value, onValueChange, disabled }: any) => (
    <select
      id={id}
      value={value ?? ''}
      disabled={disabled}
      onChange={(e) => onValueChange(e.target.value)}
    >
      <option value="">Select contact</option>
      {contacts.map((c: any) => (
        <option key={c.contact_name_id} value={c.contact_name_id}>
          {c.full_name}
        </option>
      ))}
    </select>
  ),
}));

import AssetForm from './AssetForm';

const OWN_CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_CLIENT_ID = 'cust-client-1';

describe('AssetForm MSP ownership binding (F087)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetTenantOwnClient.mockResolvedValue({
      client_id: OWN_CLIENT_ID,
      client_name: 'Nine Minds MSP',
    });
    mockGetLocations.mockResolvedValue([]);
    mockGetContacts.mockResolvedValue([]);
    mockPreviewAssetNumber.mockResolvedValue({ tag: 'MSP-0001' });
    mockCreateAsset.mockResolvedValue({ asset_id: 'new-asset-1', asset_tag: 'MSP-0001' });
  });

  afterEach(cleanup);

  it('auto-binds and locks client to tenant own company on ownership=msp, loads tag preview/lookups, and restores on client', async () => {
    render(<AssetForm createMode />);

    const clientSelect = document.getElementById('asset-client-select') as HTMLSelectElement;
    const ownershipSelect = document.getElementById('ownership-select') as HTMLSelectElement;

    // Pick a customer client first
    fireEvent.change(clientSelect, { target: { value: CUSTOMER_CLIENT_ID } });
    expect(clientSelect.value).toBe(CUSTOMER_CLIENT_ID);

    // Switch ownership to MSP
    fireEvent.change(ownershipSelect, { target: { value: 'msp' } });

    await waitFor(() => {
      expect(mockGetTenantOwnClient).toHaveBeenCalled();
      expect(clientSelect.value).toBe(OWN_CLIENT_ID);
      expect(clientSelect).toBeDisabled();
      expect(document.getElementById('asset-msp-client-hint')).toHaveTextContent(
        'MSP-owned assets belong to your own company (Nine Minds MSP).'
      );
      expect(mockGetLocations).toHaveBeenCalledWith(OWN_CLIENT_ID);
      expect(mockGetContacts).toHaveBeenCalledWith(OWN_CLIENT_ID, null);
      expect(mockPreviewAssetNumber).toHaveBeenCalledWith(OWN_CLIENT_ID);
    });

    // Fill name and submit
    fireEvent.change(document.getElementById('name')!, { target: { value: 'Loaner ThinkPad' } });
    fireEvent.submit(document.getElementById('asset-edit-form')!);

    await waitFor(() => {
      expect(mockCreateAsset).toHaveBeenCalledWith(
        expect.objectContaining({
          ownership: 'msp',
          client_id: OWN_CLIENT_ID,
          name: 'Loaner ThinkPad',
        })
      );
    });

    // Switching ownership back to client unlocks picker and restores prior customer client
    fireEvent.change(ownershipSelect, { target: { value: 'client' } });
    await waitFor(() => {
      expect(clientSelect).not.toBeDisabled();
      expect(clientSelect.value).toBe(CUSTOMER_CLIENT_ID);
    });
  });

  it('shows an actionable inline error and blocks submit when tenant has no default company', async () => {
    mockGetTenantOwnClient.mockResolvedValue(null);
    render(<AssetForm createMode />);

    const ownershipSelect = document.getElementById('ownership-select') as HTMLSelectElement;
    fireEvent.change(ownershipSelect, { target: { value: 'msp' } });

    const errorEl = await screen.findByRole('alert');
    expect(errorEl).toHaveAttribute('id', 'asset-msp-client-error');
    expect(errorEl).toHaveTextContent(/No default company is configured/i);

    fireEvent.change(document.getElementById('name')!, { target: { value: 'Loaner ThinkPad' } });
    fireEvent.submit(document.getElementById('asset-edit-form')!);

    await waitFor(() => {
      expect(mockCreateAsset).not.toHaveBeenCalled();
      expect(mockToastError).toHaveBeenCalled();
    });
  });

  it.each([
    ['a refusal', () => Promise.resolve({ permissionError: 'Permission denied: Cannot create assets' }), 'You do not have permission to create assets for this client.'],
    ['another failure', () => Promise.reject(new Error('digest only')), 'The next tag could not be loaded.'],
    ['a pending preview', () => new Promise(() => {}), 'Loading the next tag…'],
  ])('explains the asset form tag preview for %s instead of asking for a client', async (_case, answer, message) => {
    mockPreviewAssetNumber.mockImplementation(answer);
    render(<AssetForm createMode />);
    fireEvent.change(document.getElementById('asset-client-select')!, { target: { value: CUSTOMER_CLIENT_ID } });
    expect(await screen.findByText(message, { exact: false })).toBeTruthy();
    expect(screen.queryByText(/Select a client to preview/)).toBeNull();
  });
});
