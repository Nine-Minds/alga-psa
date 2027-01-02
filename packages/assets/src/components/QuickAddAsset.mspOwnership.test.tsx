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
}));

vi.mock('../actions/assetNumberingActions', () => ({
  previewAssetNumber: (...args: unknown[]) => mockPreviewAssetNumber(...args),
}));

vi.mock('../actions/clientLookupActions', () => ({
  getVendorOptionsForAssets: vi.fn(async () => []),
  getClientLocationsForAssets: (...args: unknown[]) => mockGetLocations(...args),
  getClientContactsForAssets: (...args: unknown[]) => mockGetContacts(...args),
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

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id, 'data-automation-id': id }),
}));

vi.mock('@alga-psa/ui/context', () => ({
  useQuickAddClient: () => ({ renderQuickAddClient: () => null }),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) =>
    isOpen ? (
      <div role="dialog" aria-label={title}>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, value, onChange, placeholder }: any) => (
    <input id={id} value={value ?? ''} onChange={onChange} placeholder={placeholder} />
  ),
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ id, children, role }: any) => <div id={id} role={role}>{children}</div>,
  AlertDescription: ({ children }: any) => <span>{children}</span>,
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
      {knownClients.map((c: any) => (
        <option key={c.client_id} value={c.client_id}>
          {c.client_name}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, contacts = [], value, onValueChange, disabled }: any) => (
    <select id={id} value={value ?? ''} disabled={disabled} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select contact</option>
      {contacts.map((c: any) => (
        <option key={c.contact_name_id} value={c.contact_name_id}>
          {c.full_name}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options = [], value, onValueChange, disabled }: any) => (
    <select id={id} value={value ?? ''} disabled={disabled} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select option</option>
      {options.map((o: any) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/BuiltinAssetSpecFields', () => ({
  AssetSpecSelect: ({ id, value, onValueChange }: any) => (
    <input id={id} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)} />
  ),
}));

import { QuickAddAsset } from './QuickAddAsset';

const OWN_CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_CLIENT_ID = '22222222-2222-4222-8222-222222222222';

describe('QuickAddAsset MSP ownership binding (F087)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetTenantOwnClient.mockResolvedValue({
      client_id: OWN_CLIENT_ID,
      client_name: 'Nine Minds MSP',
    });
    mockGetLocations.mockResolvedValue([]);
    mockGetContacts.mockResolvedValue([]);
    mockPreviewAssetNumber.mockResolvedValue({ tag: 'MSP-0009' });
    mockCreateAsset.mockResolvedValue({ asset_id: 'created-1', asset_tag: 'MSP-0009' });
  });

  afterEach(cleanup);

  it('switches effectiveClientId away from customer clientId prop to tenant own client on ownership=msp and restores on client', async () => {
    render(<QuickAddAsset clientId={CUSTOMER_CLIENT_ID} defaultOpen onAssetAdded={vi.fn()} />);

    await waitFor(() => {
      expect(mockPreviewAssetNumber).toHaveBeenCalledWith(CUSTOMER_CLIENT_ID);
    });

    const ownershipSelect = document.getElementById('asset-ownership-select') as HTMLSelectElement;
    fireEvent.change(ownershipSelect, { target: { value: 'msp' } });

    await waitFor(() => {
      const lockedPicker = document.getElementById('client-picker') as HTMLSelectElement;
      expect(lockedPicker).not.toBeNull();
      expect(lockedPicker).toBeDisabled();
      expect(lockedPicker.value).toBe(OWN_CLIENT_ID);
      expect(document.getElementById('quick-add-asset-msp-client-hint')).toHaveTextContent(
        'MSP-owned assets belong to your own company (Nine Minds MSP).'
      );
      expect(mockPreviewAssetNumber).toHaveBeenCalledWith(OWN_CLIENT_ID);
      expect(mockGetLocations).toHaveBeenCalledWith(OWN_CLIENT_ID);
      expect(mockGetContacts).toHaveBeenCalledWith(OWN_CLIENT_ID);
    });

    // Fill required fields and submit
    fireEvent.change(document.getElementById('asset-name-input')!, { target: { value: 'MSP Spare Laptop' } });
    fireEvent.change(document.getElementById('asset-type-select')!, { target: { value: 'workstation' } });
    fireEvent.submit(document.getElementById('quick-add-asset-form')!);

    await waitFor(() => {
      expect(mockCreateAsset).toHaveBeenCalledWith(
        expect.objectContaining({
          ownership: 'msp',
          client_id: OWN_CLIENT_ID,
          name: 'MSP Spare Laptop',
        })
      );
    });
  });

  it('restores customer clientId prop when toggling msp back to client', async () => {
    render(<QuickAddAsset clientId={CUSTOMER_CLIENT_ID} defaultOpen onAssetAdded={vi.fn()} />);

    const ownershipSelect = document.getElementById('asset-ownership-select') as HTMLSelectElement;
    fireEvent.change(ownershipSelect, { target: { value: 'msp' } });
    await waitFor(() => expect(mockPreviewAssetNumber).toHaveBeenCalledWith(OWN_CLIENT_ID));

    mockPreviewAssetNumber.mockClear();
    fireEvent.change(ownershipSelect, { target: { value: 'client' } });

    await waitFor(() => {
      expect(document.getElementById('client-picker')).toBeNull();
      expect(mockPreviewAssetNumber).toHaveBeenCalledWith(CUSTOMER_CLIENT_ID);
    });
  });

  it('shows inline error when tenant has no default company configured', async () => {
    mockGetTenantOwnClient.mockResolvedValue(null);
    render(<QuickAddAsset defaultOpen onAssetAdded={vi.fn()} />);

    fireEvent.change(document.getElementById('asset-ownership-select')!, { target: { value: 'msp' } });

    const errorEl = await screen.findByRole('alert');
    expect(errorEl).toHaveAttribute('id', 'quick-add-asset-msp-client-error');
    expect(errorEl).toHaveTextContent(/No default company is configured/i);
  });

  it.each([
    ['a refusal', () => Promise.resolve({ permissionError: 'Permission denied: Cannot create assets' }), 'You do not have permission to create assets for this client.'],
    ['another failure', () => Promise.reject(new Error('digest only')), 'The next tag could not be loaded.'],
    ['a pending preview', () => new Promise(() => {}), 'Loading the next tag…'],
  ])('explains the quick add tag preview for %s instead of asking for a client', async (_case, answer, message) => {
    mockPreviewAssetNumber.mockImplementation(answer);
    render(<QuickAddAsset clientId={CUSTOMER_CLIENT_ID} defaultOpen onAssetAdded={vi.fn()} />);
    expect(await screen.findByText(message, { exact: false })).toBeTruthy();
    expect(screen.queryByText(/Select a client to preview/)).toBeNull();
  });
});
