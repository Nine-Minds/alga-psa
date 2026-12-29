/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockListLicenses = vi.fn();
const mockPush = vi.fn();
let mockPermissions = { canCreate: true, canUpdate: true, canDelete: true, isLoading: false };

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../../actions/licenseActions', () => ({
  listLicenses: (...args: unknown[]) => mockListLicenses(...args),
  deleteLicense: vi.fn(),
}));
vi.mock('./useLicensePermissions', () => ({ useLicensePermissions: () => mockPermissions }));
vi.mock('./LicenseFormDialog', () => ({ LicenseFormDialog: () => null }));
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrentDateInUserTimeZone: () => '2026-12-12',
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    let text = String(options?.defaultValue ?? key);
    for (const [name, value] of Object.entries(options ?? {})) text = text.replace(`{{${name}}}`, String(value));
    return text;
  };
  return {
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
  useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => <div data-testid="client-picker" /> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span data-testid="badge">{children}</span> }));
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

import { LicensesList } from './LicensesList';

const license = (overrides: Record<string, unknown>) => ({
  license_id: 'lic-1',
  name: 'Office 365',
  client_id: 'c1',
  client_name: 'Acme Corp',
  software_name: null,
  manufacturer: 'Microsoft',
  seats: 25,
  seats_used: 18,
  seats_available: 7,
  expiration_date: null,
  reassignable: true,
  ...overrides,
});

function renderList() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <LicensesList />
    </SWRConfig>,
  );
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('LicensesList', () => {
  beforeEach(() => {
    mockPermissions = { canCreate: true, canUpdate: true, canDelete: true, isLoading: false };
    mockListLicenses.mockResolvedValue({
      licenses: [
        license({ license_id: 'lic-1' }),
        license({ license_id: 'lic-2', name: 'Old Suite', client_name: null, client_id: null, seats: 5, seats_used: 5, expiration_date: '2026-12-01T00:00:00.000Z' }),
        license({ license_id: 'lic-3', name: 'Soon Suite', seats: 10, seats_used: 1, expiration_date: '2026-12-20T00:00:00.000Z' }),
      ],
      total: 3,
      page: 1,
      limit: 25,
    });
  });
  afterEach(() => cleanup());

  it('renders seats as used / total and the client by name', async () => {
    renderList();
    await waitFor(() => expect(screen.getByText('18 / 25')).toBeInTheDocument());
    expect(screen.getByText('5 / 5')).toBeInTheDocument();
    expect(screen.getAllByText('Acme Corp', { selector: 'td' }).length).toBe(2);
    expect(screen.getByText('MSP-internal')).toBeInTheDocument();
  });

  it('flags expired and expiring-soon licenses', async () => {
    renderList();
    await waitFor(() => expect(screen.getByText('Expired')).toBeInTheDocument());
    expect(screen.getByText('Expiring soon')).toBeInTheDocument();
    expect(screen.getAllByText('No expiry').length).toBe(1);
  });

  it('shows create, edit and delete only with the matching permission', async () => {
    const { unmount } = renderList();
    await waitFor(() => expect(screen.getByText('18 / 25')).toBeInTheDocument());
    expect(document.getElementById('licenses-create-button')).not.toBeNull();
    expect(document.getElementById('license-edit-lic-1')).not.toBeNull();
    expect(document.getElementById('license-delete-lic-1')).not.toBeNull();
    unmount();

    mockPermissions = { canCreate: false, canUpdate: false, canDelete: false, isLoading: false };
    renderList();
    await waitFor(() => expect(screen.getByText('18 / 25')).toBeInTheDocument());
    expect(document.getElementById('licenses-create-button')).toBeNull();
    expect(document.getElementById('license-edit-lic-1')).toBeNull();
    expect(document.getElementById('license-delete-lic-1')).toBeNull();
  });
});
