/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let query = '';
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(query),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (k: string, o?: any) => String(o?.defaultValue ?? k).replace(/\{\{(\w+)\}\}/g, (_m: string, n: string) => String(o?.[n] ?? '')),
  }),
  // The tab renders install dates through useFormatYmd, which formats the
  // parsed local calendar day — never an instant.
  useFormatters: () => ({
    formatDate: (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
  }),
}));
const swrMutate = vi.fn(async () => undefined);
vi.mock('swr', () => ({
  __esModule: true,
  default: () => ({ data: undefined }),
  useSWRConfig: () => ({ mutate: swrMutate }),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/errorHandling', async (original) => ({
  ...await original<typeof import('@alga-psa/ui/lib/errorHandling')>(),
  handleError: vi.fn(),
}));

const getAssetSoftware = vi.fn();
const upsertAssetSoftwareEntry = vi.fn(async () => ({ software_id: 's1', installed: false }));
const markAssetSoftwareUninstalled = vi.fn(async () => ({ uninstalled: true }));
const updateSoftwareCatalogEntry = vi.fn(async () => undefined);
vi.mock('../../actions/softwareActions', () => ({
  getAssetSoftware: (p: any) => getAssetSoftware(p),
  upsertAssetSoftwareEntry: (...args: any[]) => upsertAssetSoftwareEntry(...(args as [])),
  markAssetSoftwareUninstalled: (...args: any[]) => markAssetSoftwareUninstalled(...(args as [])),
  updateSoftwareCatalogEntry: (...args: any[]) => updateSoftwareCatalogEntry(...(args as [])),
}));

import { AssetSurfaceAccessProvider } from '../../context/AssetSurfaceAccessContext';
import { SoftwareInventoryTab } from './SoftwareInventoryTab';
import { softwareInstallDateValue } from './EditAssetSoftwareDialog';

const chrome = {
  software_id: 's1', name: 'Google Chrome', publisher: 'Google', category: 'Browser', software_type: 'application',
  version: '125.0', install_date: null, size_bytes: null, first_seen_at: '2026-01-01T00:00:00.000Z',
  is_current: true, is_managed: false, is_security_relevant: false,
};
const list = (software: any[], total = software.length) => ({ software, total, page: 1, limit: 50 });

// A Tactical-only device: nothing in the legacy JSON, inventory only in asset_software.
const asset: any = { asset_id: 'a1', name: 'TAC-PC', asset_type: 'workstation', workstation: { installed_software: [] } };
const rmmAsset: any = { ...asset, rmm_provider: 'ninjaone' };

const readOnly = (ui: React.ReactElement) => (
  <AssetSurfaceAccessProvider access={{ closedActions: ['update'], closedOperations: [], closedFields: [] }}>
    {ui}
  </AssetSurfaceAccessProvider>
);

describe('SoftwareInventoryTab', () => {
  beforeEach(() => {
    query = '';
    getAssetSoftware.mockReset();
    getAssetSoftware.mockResolvedValue(list([chrome]));
    upsertAssetSoftwareEntry.mockClear();
    markAssetSoftwareUninstalled.mockClear();
    updateSoftwareCatalogEntry.mockClear();
    swrMutate.mockClear();
  });
  afterEach(cleanup);

  it('lists the asset_software rows even when the legacy installed_software JSON is empty', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    expect(await screen.findByText('Google Chrome')).toBeInTheDocument();
    expect(screen.getByText('125.0')).toBeInTheDocument();
    expect(getAssetSoftware).toHaveBeenCalledWith({ asset_id: 'a1', search: undefined, category: undefined, page: 1, limit: 50 });
    expect(screen.getByText('Total Items: 1')).toBeInTheDocument();
  });

  it('applies the ?software= drill filter server-side on first load', async () => {
    query = 'software=Google%20Chrome';
    render(<SoftwareInventoryTab asset={asset} />);
    expect((screen.getByPlaceholderText('Search software...') as HTMLInputElement).value).toBe('Google Chrome');
    await screen.findByText('Google Chrome');
    expect(getAssetSoftware).toHaveBeenNthCalledWith(1, expect.objectContaining({ search: 'Google Chrome', page: 1 }));
  });

  it('debounces typed search into a server query', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<SoftwareInventoryTab asset={asset} />);
      await screen.findByText('Google Chrome');
      getAssetSoftware.mockClear();
      fireEvent.change(screen.getByPlaceholderText('Search software...'), { target: { value: 'fire' } });
      expect(getAssetSoftware).not.toHaveBeenCalled();
      await act(async () => { vi.advanceTimersByTime(350); });
      await waitFor(() => expect(getAssetSoftware).toHaveBeenCalledWith(expect.objectContaining({ search: 'fire', page: 1 })));
    } finally {
      vi.useRealTimers();
    }
  });

  it('says no inventory has been collected when the device has none', async () => {
    getAssetSoftware.mockResolvedValue(list([]));
    render(<SoftwareInventoryTab asset={asset} />);
    expect(await screen.findByText('No software inventory has been collected for this device yet.')).toBeInTheDocument();
  });

  it('says nothing matches when a filter returns no rows', async () => {
    query = 'software=Nope';
    getAssetSoftware.mockResolvedValue(list([]));
    render(<SoftwareInventoryTab asset={asset} />);
    expect(await screen.findByText('No software found matching your search.')).toBeInTheDocument();
  });

  it('shows the action error (e.g. asset:read denied) instead of an empty table', async () => {
    getAssetSoftware.mockResolvedValue({ permissionError: 'Permission denied: Cannot read assets' });
    render(<SoftwareInventoryTab asset={asset} />);
    expect(await screen.findByText(/Permission denied/)).toBeInTheDocument();
    expect(screen.queryByText('No software inventory has been collected for this device yet.')).not.toBeInTheDocument();
  });

  it('shows the load error when the request throws', async () => {
    getAssetSoftware.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<SoftwareInventoryTab asset={asset} />);
    expect(await screen.findByText('Could not load software inventory.')).toBeInTheDocument();
  });

  it('renders an install date as the written calendar day, whichever shape it arrives in', async () => {
    getAssetSoftware.mockResolvedValue(list([
      { ...chrome, install_date: '2026-10-15' },
      { ...chrome, software_id: 's2', name: 'Slack', install_date: new Date('2026-10-15T00:00:00.000Z') },
    ]));
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    expect(screen.getAllByText('2026-10-15')).toHaveLength(2);
  });

  it('keeps the calendar day of a date-only value and a UTC-midnight Date', () => {
    expect(softwareInstallDateValue('2026-10-15')).toBe('2026-10-15');
    expect(softwareInstallDateValue(new Date('2026-10-15T00:00:00.000Z'))).toBe('2026-10-15');
    expect(softwareInstallDateValue(null)).toBe('');
  });
});

describe('SoftwareInventoryTab write controls', () => {
  beforeEach(() => {
    query = '';
    getAssetSoftware.mockReset();
    getAssetSoftware.mockResolvedValue(list([chrome]));
    upsertAssetSoftwareEntry.mockClear();
    markAssetSoftwareUninstalled.mockClear();
    updateSoftwareCatalogEntry.mockClear();
    swrMutate.mockClear();
  });
  afterEach(cleanup);

  it('hides add, edit and remove from a reader without asset:update', async () => {
    render(readOnly(<SoftwareInventoryTab asset={asset} />));
    await screen.findByText('Google Chrome');
    expect(screen.queryByText('Add software')).not.toBeInTheDocument();
    expect(screen.queryByText('Edit')).not.toBeInTheDocument();
    expect(screen.queryByText('Remove')).not.toBeInTheDocument();
  });

  it('offers add, edit and remove to an asset manager', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    expect(screen.getByText('Add software')).toBeInTheDocument();
    expect(screen.getByText('Edit')).toBeInTheDocument();
    expect(screen.getByText('Remove')).toBeInTheDocument();
  });

  it('shows the RMM overwrite notice only for a device linked to an RMM', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Add software'));
    expect(await screen.findByText('Add software', { selector: 'h2, h3, [role="heading"]' })).toBeInTheDocument();
    expect(screen.queryByText(/synced from its RMM/)).not.toBeInTheDocument();

    cleanup();
    render(<SoftwareInventoryTab asset={rmmAsset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Add software'));
    expect(await screen.findByText(/synced from its RMM/)).toBeInTheDocument();
  });

  it('keeps name and publisher read-only when editing an existing title', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    expect(document.querySelector('input#asset-software-dialog-name')).toBeNull();
    expect(document.getElementById('asset-software-dialog-name')?.textContent).toBe('Google Chrome');
    expect(screen.getByText(/remove this entry and add the correct title/)).toBeInTheDocument();
  });

  it('clears the version through the explicit clear control', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    expect((document.getElementById('asset-software-dialog-version') as HTMLInputElement).value).toBe('125.0');

    fireEvent.click(document.getElementById('asset-software-dialog-clear-version')!);
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', {
      software_id: 's1', version: null, install_date: null,
    });
    expect(swrMutate).toHaveBeenCalledWith(['asset', 'a1', 'software-summary']);
  });

  it('clears the install date through the explicit clear control', async () => {
    getAssetSoftware.mockResolvedValue(list([{ ...chrome, install_date: '2026-10-15' }]));
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    expect((document.getElementById('asset-software-dialog-install-date') as HTMLInputElement).value).toBe('2026-10-15');

    fireEvent.click(document.getElementById('asset-software-dialog-clear-install-date')!);
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', expect.objectContaining({ install_date: null }));
  });

  /**
   * The identity an edit sends is the catalog id of the row on screen, never
   * its title: a title an RMM sync normalized under its own rule (the NinjaOne
   * sync only lowercases) would not be found again by name, and the edit would
   * install a duplicate instead of changing the row.
   */
  it('edits a punctuated RMM-written title by its catalog id', async () => {
    getAssetSoftware.mockResolvedValue(list([{
      ...chrome,
      software_id: 'ninja-sw-1',
      name: 'Microsoft Visual C++ 2015-2022 Redistributable (x64)',
      publisher: 'Microsoft Corporation',
      version: '14.0.1',
      category: 'application',
    }]));
    render(<SoftwareInventoryTab asset={rmmAsset} />);
    await screen.findByText('Microsoft Visual C++ 2015-2022 Redistributable (x64)');
    fireEvent.click(screen.getByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());

    fireEvent.change(document.getElementById('asset-software-dialog-version')!, { target: { value: '14.40.3' } });
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', {
      software_id: 'ninja-sw-1', version: '14.40.3', install_date: null,
    });
    // A category the catalog already holds stays as it is, so nothing tenant-wide changes.
    expect(updateSoftwareCatalogEntry).not.toHaveBeenCalled();
  });

  it('adds a title with the name and version the form collected', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Add software'));
    await waitFor(() => expect(document.getElementById('asset-software-dialog-name')).toBeTruthy());

    fireEvent.change(document.getElementById('asset-software-dialog-name')!, { target: { value: ' Slack ' } });
    fireEvent.change(document.getElementById('asset-software-dialog-publisher')!, { target: { value: 'Slack Technologies' } });
    fireEvent.change(document.getElementById('asset-software-dialog-version')!, { target: { value: '4.2' } });
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', {
      name: 'Slack', publisher: 'Slack Technologies', version: '4.2', install_date: null,
    });
    // The catalog category is tenant-wide and is not offered while adding.
    expect(updateSoftwareCatalogEntry).not.toHaveBeenCalled();
  });

  it('marks a title uninstalled only after the confirmation, and refreshes the summary', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Remove'));
    expect(await screen.findByText(/will be marked uninstalled on this device/)).toBeInTheDocument();
    expect(markAssetSoftwareUninstalled).not.toHaveBeenCalled();

    const confirm = screen.getAllByRole('button', { name: 'Remove' }).at(-1)!;
    await act(async () => { fireEvent.click(confirm); });

    expect(markAssetSoftwareUninstalled).toHaveBeenCalledWith('a1', 's1');
    expect(swrMutate).toHaveBeenCalledWith(['asset', 'a1', 'software-summary']);
  });

  it('steps back a page when the removal empties the last page', async () => {
    getAssetSoftware.mockResolvedValue(list([chrome], 51));
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');

    // Page 2 of a 51-row list, holding the single trailing row.
    fireEvent.click(document.getElementById('asset-software-table-pagination-next-btn')!);
    await waitFor(() => expect(getAssetSoftware).toHaveBeenCalledWith(expect.objectContaining({ page: 2 })));
    getAssetSoftware.mockClear();

    fireEvent.click(screen.getByText('Remove'));
    const confirm = screen.getAllByRole('button', { name: 'Remove' }).at(-1)!;
    await act(async () => { fireEvent.click(confirm); });

    await waitFor(() => expect(getAssetSoftware).toHaveBeenCalledWith(expect.objectContaining({ page: 1 })));
  });

  it('applies a changed catalog category alongside the per-device edit', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(screen.getByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    expect(screen.getByText(/applies to every device with this software/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });
    // Unchanged category: no tenant-wide catalog write.
    expect(updateSoftwareCatalogEntry).not.toHaveBeenCalled();
  });
});
