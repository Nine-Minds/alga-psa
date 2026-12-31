/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockCreateAsset = vi.fn();
const mockToastError = vi.hoisted(() => vi.fn());
const mockGetTenantOwnClient = vi.fn();
const mockGetLocations = vi.fn();
const mockGetContacts = vi.fn();
const mockPreviewAssetNumber = vi.fn();

const mockUseFeatureFlag = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true })));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('./custody/custodyClient', () => ({ useCustodyUsers: () => [] }));
const mockCheckOutAsset = vi.hoisted(() => vi.fn());
vi.mock('../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: vi.fn(async () => ({ open_checkout: null, checkouts: [] })),
  checkOutAsset: (...args: unknown[]) => mockCheckOutAsset(...args),
  checkInAsset: vi.fn(),
}));
vi.mock('./checkouts/AssetHolderField', () => ({
  AssetHolderField: ({ value, onChange, clientId }: any) => (
    <div id="quick-add-asset-holder" data-kind={value.kind} data-id={value.id} data-client={clientId}>
      <button type="button" id="pick-asset-holder" onClick={() => onChange({ kind: 'asset', id: 'dock-asset-id' })}>pick</button>
    </div>
  ),
}));

vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: (...args: unknown[]) => mockToastError(...args) } }));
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

const CLIENT_ID = '22222222-2222-4222-8222-222222222222';

async function fillAndSubmit() {
  await waitFor(() => expect(mockPreviewAssetNumber).toHaveBeenCalledWith(CLIENT_ID));
  fireEvent.change(document.getElementById('asset-name-input')!, { target: { value: 'Spare Dock' } });
  fireEvent.change(document.getElementById('asset-type-select')!, { target: { value: 'workstation' } });
  fireEvent.submit(document.getElementById('quick-add-asset-form')!);
}

describe('QuickAddAsset holder field (asset-checkout flag, S37 F024)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
    mockGetTenantOwnClient.mockResolvedValue({ client_id: 'own', client_name: 'MSP' });
    mockGetLocations.mockResolvedValue([]);
    mockGetContacts.mockResolvedValue([{ contact_name_id: 'contact-1', full_name: 'Hannah Holder' }]);
    mockPreviewAssetNumber.mockResolvedValue({ tag: 'CA-0001' });
    mockCreateAsset.mockResolvedValue({ asset_id: 'created-1', asset_tag: 'CA-0001' });
    mockCheckOutAsset.mockResolvedValue({ checkout: { checkout_id: 'co-1' } });
  });
  afterEach(cleanup);

  it('flag off: keeps the contact picker and writes contact_name_id; no holder field, no engine call', async () => {
    render(<QuickAddAsset clientId={CLIENT_ID} defaultOpen onAssetAdded={vi.fn()} />);
    expect(document.getElementById('asset-contact-picker')).not.toBeNull();
    expect(document.getElementById('quick-add-asset-holder')).toBeNull();
    await waitFor(() => expect(mockGetContacts).toHaveBeenCalled());
    // Wait for the resolved contacts to actually land in the select before
    // choosing one: firing change with a value that has no matching
    // <option> yet silently resets the native select to "" (flaky race).
    await waitFor(() => {
      const picker = document.getElementById('asset-contact-picker') as HTMLSelectElement | null;
      expect(picker?.querySelector('option[value="contact-1"]')).not.toBeNull();
    });
    fireEvent.change(document.getElementById('asset-contact-picker')!, { target: { value: 'contact-1' } });
    await fillAndSubmit();
    await waitFor(() => expect(mockCreateAsset).toHaveBeenCalled());
    expect(mockCreateAsset.mock.calls[0][0]).toHaveProperty('contact_name_id', 'contact-1');
    expect(mockCheckOutAsset).not.toHaveBeenCalled();
  });

  it('flag on: shows the holder field instead of the contact picker', () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    render(<QuickAddAsset clientId={CLIENT_ID} defaultOpen onAssetAdded={vi.fn()} />);
    expect(document.getElementById('quick-add-asset-holder')).not.toBeNull();
    expect(document.getElementById('asset-contact-picker')).toBeNull();
  });

  it('flag on: creates the asset first, then checks it out to the chosen holder (source manual)', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    const onAssetAdded = vi.fn();
    render(<QuickAddAsset clientId={CLIENT_ID} defaultOpen onAssetAdded={onAssetAdded} />);
    fireEvent.click(document.getElementById('pick-asset-holder')!);
    await fillAndSubmit();
    await waitFor(() => expect(mockCheckOutAsset).toHaveBeenCalledTimes(1));
    expect(mockCreateAsset.mock.calls[0][0].contact_name_id).toBeNull();
    expect(mockCheckOutAsset).toHaveBeenCalledWith(
      'created-1',
      { kind: 'asset', id: 'dock-asset-id' },
      { source: 'manual', transfer: false },
    );
    expect(mockCreateAsset.mock.invocationCallOrder[0]).toBeLessThan(mockCheckOutAsset.mock.invocationCallOrder[0]);
    await waitFor(() => expect(onAssetAdded).toHaveBeenCalled());
  });

  it('flag on, no holder chosen: creates the asset with no checkout call', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    render(<QuickAddAsset clientId={CLIENT_ID} defaultOpen onAssetAdded={vi.fn()} />);
    await fillAndSubmit();
    await waitFor(() => expect(mockCreateAsset).toHaveBeenCalled());
    expect(mockCheckOutAsset).not.toHaveBeenCalled();
  });

  it('flag on: a refused checkout is reported but the created asset is kept', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    mockCheckOutAsset.mockResolvedValue({ actionError: 'Asset holder must belong to the same client' });
    const onAssetAdded = vi.fn();
    render(<QuickAddAsset clientId={CLIENT_ID} defaultOpen onAssetAdded={onAssetAdded} />);
    fireEvent.click(document.getElementById('pick-asset-holder')!);
    await fillAndSubmit();
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(String(mockToastError.mock.calls[0][0])).toContain('Asset holder must belong to the same client');
    await waitFor(() => expect(onAssetAdded).toHaveBeenCalled());
  });
});
