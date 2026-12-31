/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IStockLocation } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  listStockLocations: vi.fn(),
  createStockLocation: vi.fn(),
  updateStockLocation: vi.fn(),
  deactivateStockLocation: vi.fn(),
  getStockAtLocation: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  useDialogSubmitShortcut: vi.fn<(submit: () => void) => void>(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../actions', () => ({
  listStockLocations: (...args: unknown[]) => mocks.listStockLocations(...args),
  createStockLocation: (...args: unknown[]) => mocks.createStockLocation(...args),
  updateStockLocation: (...args: unknown[]) => mocks.updateStockLocation(...args),
  deactivateStockLocation: (...args: unknown[]) => mocks.deactivateStockLocation(...args),
  getStockAtLocation: (...args: unknown[]) => mocks.getStockAtLocation(...args),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}));

vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageCreateShortcut: vi.fn(),
  useDialogSubmitShortcut: mocks.useDialogSubmitShortcut,
}));

const stableT = (
  _key: string,
  defaultOrOpts?: string | Record<string, unknown>,
  opts?: Record<string, unknown>,
) => {
  const template =
    typeof defaultOrOpts === 'string'
      ? defaultOrOpts
      : String(defaultOrOpts?.defaultValue ?? _key);
  const params = typeof defaultOrOpts === 'object' ? defaultOrOpts : opts ?? {};
  return template.replace(/{{(\w+)}}/g, (_m, k) => String((params as any)[k] ?? ''));
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}>
      <tbody>
        {data.map((row: any, idx: number) => (
          <tr key={row.location_id ?? idx}>
            {columns.map((col: any, cIdx: number) => (
              <td key={cIdx}>
                {col.render ? col.render(row[col.dataIndex], row) : row[col.dataIndex]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ isOpen, children, footer, id, title }: any) =>
    isOpen ? (
      <div id={id} role="dialog" aria-label={title}>
        {children}
        {footer}
      </div>
    ) : null,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ label, ...props }: any) => (
    <div>
      {label ? <label htmlFor={props.id}>{label}</label> : null}
      <input {...props} />
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/SearchInput', () => ({
  SearchInput: ({ id, value, onChange, placeholder }: any) => (
    <input id={id} value={value} onChange={onChange} placeholder={placeholder} />
  ),
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, label, checked, onChange }: any) => (
    <label>
      <input id={id} type="checkbox" checked={checked} onChange={onChange} />
      {label}
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({
  SwitchWithLabel: ({ label, checked, onCheckedChange }: any) => (
    <label>
      <input type="checkbox" checked={checked} onChange={(e) => onCheckedChange(e.target.checked)} />
      {label}
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/EmptyState', () => ({
  EmptyState: ({ title, action }: any) => (
    <div>
      <div>{title}</div>
      {action}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange }: any) => (
    <select id={id} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}>
      {options.map((o: any) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, selectedClientId, onSelect }: any) => (
    <select
      id={id}
      value={selectedClientId ?? ''}
      onChange={(e) => onSelect(e.target.value || null)}
    >
      <option value="">Select client</option>
      <option value="client-acme">Acme Corp</option>
      <option value="client-beta">Beta LLC</option>
    </select>
  ),
}));

import { StockLocationsManager } from './StockLocationsManager';

const CLIENT_SITE_LOCATION: IStockLocation = {
  tenant: 't1',
  location_id: 'loc-client-1',
  name: 'Acme Spare Closet',
  location_type: 'client_site',
  client_id: 'client-acme',
  client_name: 'Acme Corp',
  is_default: false,
  is_active: true,
};

const WAREHOUSE_LOCATION: IStockLocation = {
  tenant: 't1',
  location_id: 'loc-msp-1',
  name: 'Main Warehouse',
  location_type: 'warehouse',
  client_id: null,
  client_name: null,
  is_default: false,
  is_active: true,
};

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('StockLocationsManager client_site UI (F054)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listStockLocations.mockResolvedValue([WAREHOUSE_LOCATION, CLIENT_SITE_LOCATION]);
    mocks.createStockLocation.mockResolvedValue(CLIENT_SITE_LOCATION);
    mocks.updateStockLocation.mockResolvedValue(CLIENT_SITE_LOCATION);
  });

  afterEach(cleanup);

  it('displays client_name (never raw client_id), hides Set default for client_site, and filters by client_name', () => {
    render(
      <StockLocationsManager initialLocations={[WAREHOUSE_LOCATION, CLIENT_SITE_LOCATION]} />,
    );

    const table = document.getElementById('stock-locations-table')!;
    expect(table).toHaveTextContent('Acme Spare Closet');
    expect(table).toHaveTextContent('Client site');
    expect(table).toHaveTextContent('Acme Corp');
    expect(table).not.toHaveTextContent('client-acme');

    // MSP warehouse has Set default; client_site does not
    expect(document.getElementById('set-default-location-loc-msp-1')).not.toBeNull();
    expect(document.getElementById('set-default-location-loc-client-1')).toBeNull();

    // Filtering by client_name matches client_site location
    fireEvent.change(document.getElementById('stock-locations-search')!, {
      target: { value: 'acme corp' },
    });
    expect(table).toHaveTextContent('Acme Spare Closet');
    expect(table).not.toHaveTextContent('Main Warehouse');
  });

  it('clears only the search from the empty state', () => {
    window.history.replaceState(null, '', '/?inactive=1&search=nowhere');
    render(<StockLocationsManager initialLocations={[WAREHOUSE_LOCATION, { ...CLIENT_SITE_LOCATION, is_active: false }]} />);
    fireEvent.click(document.getElementById('stock-locations-clear-search')!);
    expect(document.getElementById('stock-locations-search')).toHaveValue('');
    // The inactive location is still shown.
    expect(document.getElementById('stock-locations-table')).toHaveTextContent('Acme Spare Closet');
  });

  it('checks the active fields on the save shortcut and clears errors for hidden fields', () => {
    render(<StockLocationsManager initialLocations={[WAREHOUSE_LOCATION]} />);
    fireEvent.click(document.getElementById('add-stock-location-button')!);
    const type = document.getElementById('stock-location-type')!;
    fireEvent.change(type, { target: { value: 'client_site' } });

    const [submit] = mocks.useDialogSubmitShortcut.mock.lastCall!;
    act(() => submit());
    expect(screen.getByRole('alert')).toHaveTextContent('Name');
    expect(screen.getByRole('alert')).toHaveTextContent('Client');
    expect(screen.getByText('Location name is required')).toBeInTheDocument();

    fireEvent.change(type, { target: { value: 'warehouse' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Name');
    expect(screen.getByRole('alert')).not.toHaveTextContent('Client');
    expect(mocks.createStockLocation).not.toHaveBeenCalled();
  });

  it('creates a client_site location with ClientPicker, requires a client, and hides default checkbox', async () => {
    render(<StockLocationsManager initialLocations={[WAREHOUSE_LOCATION]} />);

    fireEvent.click(document.getElementById('add-stock-location-button')!);
    expect(document.getElementById('stock-location-client')).toBeNull();
    expect(document.getElementById('stock-location-default')).not.toBeNull();

    fireEvent.change(document.getElementById('stock-location-name')!, {
      target: { value: 'Beta Cage' },
    });
    fireEvent.change(document.getElementById('stock-location-type')!, {
      target: { value: 'client_site' },
    });

    expect(document.getElementById('stock-location-client')).not.toBeNull();
    expect(document.getElementById('stock-location-default')).toBeNull();

    // Attempt save without choosing a client
    fireEvent.click(document.getElementById('stock-location-save')!);
    expect(screen.getByRole('alert')).toHaveTextContent('Client');
    expect(screen.getByText('Select a client for a client-site location')).toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.createStockLocation).not.toHaveBeenCalled();

    // Pick client and save
    fireEvent.change(document.getElementById('stock-location-client')!, {
      target: { value: 'client-beta' },
    });
    fireEvent.click(document.getElementById('stock-location-save')!);

    await waitFor(() => {
      expect(mocks.createStockLocation).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Beta Cage',
          location_type: 'client_site',
          client_id: 'client-beta',
          is_default: false,
        }),
      );
    });
  });

  it('clears client_id when editing a client_site location and switching type to warehouse', async () => {
    render(<StockLocationsManager initialLocations={[CLIENT_SITE_LOCATION]} />);

    fireEvent.click(document.getElementById('edit-location-loc-client-1')!);
    expect((document.getElementById('stock-location-client') as HTMLSelectElement).value).toBe(
      'client-acme',
    );

    fireEvent.change(document.getElementById('stock-location-type')!, {
      target: { value: 'warehouse' },
    });
    expect(document.getElementById('stock-location-client')).toBeNull();

    fireEvent.click(document.getElementById('stock-location-save')!);
    await waitFor(() => {
      expect(mocks.updateStockLocation).toHaveBeenCalledWith(
        'loc-client-1',
        expect.objectContaining({
          location_type: 'warehouse',
          client_id: null,
        }),
      );
    });
  });
});
