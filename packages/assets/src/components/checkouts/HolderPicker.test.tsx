/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCheckOutAsset = vi.fn();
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
  getClientByIdForAssets: (...args: unknown[]) => mockGetClientById(...args),
  getClientContactsForAssets: (...args: unknown[]) => mockGetClientContacts(...args),
  getClientLocationsForAssets: (...args: unknown[]) => mockGetClientLocations(...args),
}));

vi.mock('../custody/custodyClient', () => ({
  useCustodyUsers: () => mockListInternalUsers(),
}));

const stableT = (key: string, options?: Record<string, unknown>) =>
  String(options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options?.[name] ?? ''));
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


const SELF_ASSET_ID = 'asset-self-1';
const OTHER_ASSET_ID = 'asset-other-2';
const CLIENT_ID = 'client-1';

import { HolderPicker, type HolderPickerValue } from './HolderPicker';

function ControlledPicker({ initial, onChangeSpy }: { initial: HolderPickerValue; onChangeSpy: (v: HolderPickerValue) => void }) {
  const [value, setValue] = React.useState(initial);
  return (
    <HolderPicker
      id="asset-holder-field"
      value={value}
      onChange={(next) => {
        onChangeSpy(next);
        setValue(next);
      }}
      clientId="client-1"
      clientName="Emerald City"
      kindHeading="Held by"
    />
  );
}

describe('HolderPicker client kind for a client-owned asset (S37 asset form)', () => {
  beforeEach(() => {
    mockListAssets.mockResolvedValue({ assets: [], total: 0 });
    mockGetClientContacts.mockResolvedValue([]);
    mockGetClientLocations.mockResolvedValue([]);
    mockListInternalUsers.mockReturnValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows the own client as the holder while it is selected', () => {
    render(<ControlledPicker initial={{ kind: 'client', id: 'client-1' }} onChangeSpy={vi.fn()} />);
    expect(document.getElementById('asset-holder-field-locked-client')).toHaveTextContent('Emerald City');
    expect(document.getElementById('asset-holder-field-locked-client-select')).toBeNull();
  });

  it('does not show the own client as held once the holder is cleared, and lets the user pick it again', () => {
    const onChangeSpy = vi.fn();
    render(<ControlledPicker initial={{ kind: 'client', id: '' }} onChangeSpy={onChangeSpy} />);

    expect(document.getElementById('asset-holder-field-locked-client')).toBeNull();
    const reselect = document.getElementById('asset-holder-field-locked-client-select');
    expect(reselect).toHaveTextContent('Check out to Emerald City');

    fireEvent.click(reselect!);
    expect(onChangeSpy).toHaveBeenCalledWith({ kind: 'client', id: 'client-1' });
    expect(document.getElementById('asset-holder-field-locked-client')).toHaveTextContent('Emerald City');
  });
});
