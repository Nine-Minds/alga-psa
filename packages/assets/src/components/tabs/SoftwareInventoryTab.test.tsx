/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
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
  // The shared DatePicker reads the active locale from this context to name the
  // months; with no provider above it there is none, as on any drawer.
  useOptionalI18n: () => null,
}));
const swrMutate = vi.fn(async () => undefined);
// A miniature SWR, so the tab's real write-access probe runs instead of being
// stubbed out: a null key fetches nothing, any other key resolves once.
vi.mock('swr', async () => {
  const react: any = await import('react');
  const React = react.default ?? react;
  // Named with a "use" prefix (rather than left anonymous under the `default`
  // key) so ESLint's rules-of-hooks recognizes this as the hook it actually is.
  function useMockSWR(key: any, fetcher: any) {
    const [data, setData] = React.useState(undefined);
    const serialized = key === null || key === undefined ? null : JSON.stringify(key);
    React.useEffect(() => {
      if (serialized === null || !fetcher) {
        setData(undefined);
        return;
      }
      let live = true;
      Promise.resolve(fetcher())
        .then((value: unknown) => { if (live) setData(value); })
        .catch(() => { if (live) setData(undefined); });
      return () => { live = false; };
    }, [serialized]);
    return { data };
  }
  return {
    __esModule: true,
    default: useMockSWR,
    useSWRConfig: () => ({ mutate: swrMutate }),
  };
});
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/errorHandling', async (original) => ({
  ...await original<typeof import('@alga-psa/ui/lib/errorHandling')>(),
  handleError: vi.fn(),
}));

// A native <select> stands in for the Radix-backed CustomSelect, as elsewhere in
// this package, so the tenant-wide category can actually be changed in a test.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options = [], value, onValueChange, placeholder }: any) => (
    <select data-testid={id} aria-label={id ?? placeholder} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

const getAssetSoftware = vi.fn();
const upsertAssetSoftwareEntry = vi.fn(async () => ({ software_id: 's1', installed: false }));
const markAssetSoftwareUninstalled = vi.fn(async () => ({ uninstalled: true }));
const updateSoftwareCatalogEntry = vi.fn(async () => undefined);
const canWriteAssetSoftware = vi.fn(async () => ({ can_update: true }));
vi.mock('../../actions/softwareActions', () => ({
  getAssetSoftware: (p: any) => getAssetSoftware(p),
  canWriteAssetSoftware: (...args: any[]) => canWriteAssetSoftware(...(args as [])),
  upsertAssetSoftwareEntry: (...args: any[]) => upsertAssetSoftwareEntry(...(args as [])),
  markAssetSoftwareUninstalled: (...args: any[]) => markAssetSoftwareUninstalled(...(args as [])),
  updateSoftwareCatalogEntry: (...args: any[]) => updateSoftwareCatalogEntry(...(args as [])),
}));

import { toast } from 'react-hot-toast';

import { AssetSurfaceAccessProvider } from '../../context/AssetSurfaceAccessContext';
import { SoftwareInventoryTab } from './SoftwareInventoryTab';
import { softwareInstallDateValue } from './EditAssetSoftwareDialog';

const chrome = {
  software_id: 's1', install_id: 'i1', name: 'Google Chrome', publisher: 'Google', category: 'Browser', software_type: 'application',
  version: '125.0', install_date: null, size_bytes: null, first_seen_at: '2026-01-01T00:00:00.000Z',
  is_current: true, is_managed: false, is_security_relevant: false,
};
const list = (software: any[], total = software.length) => ({ software, total, page: 1, limit: 50 });

// A Tactical-only device: nothing in the legacy JSON, inventory only in asset_software.
const asset: any = { asset_id: 'a1', name: 'TAC-PC', asset_type: 'workstation', workstation: { installed_software: [] } };
const rmmAsset: any = { ...asset, rmm_provider: 'ninjaone' };

// The DataTable only shows the columns it measures as fitting, and jsdom reports
// every element 0 wide; without a width the Actions column the write probe adds
// would be counted as hidden.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1200 });
});

const readOnly = (ui: React.ReactElement) => (
  <AssetSurfaceAccessProvider access={{ closedActions: ['update'], closedOperations: [], closedFields: [] }}>
    {ui}
  </AssetSurfaceAccessProvider>
);

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('SoftwareInventoryTab', () => {
  beforeEach(() => {
    getAssetSoftware.mockReset();
    getAssetSoftware.mockResolvedValue(list([chrome]));
    upsertAssetSoftwareEntry.mockClear();
    markAssetSoftwareUninstalled.mockClear();
    updateSoftwareCatalogEntry.mockClear();
    upsertAssetSoftwareEntry.mockResolvedValue({ software_id: 's1', installed: false });
    markAssetSoftwareUninstalled.mockResolvedValue({ uninstalled: true });
    canWriteAssetSoftware.mockClear();
    canWriteAssetSoftware.mockResolvedValue({ can_update: true });
    vi.mocked(toast.success).mockClear();
    swrMutate.mockClear();
  });
  afterEach(cleanup);

  it('lists the asset_software rows even when the legacy installed_software JSON is empty', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    expect(await screen.findByText('Google Chrome')).toBeInTheDocument();
    expect(screen.getByText('125.0')).toBeInTheDocument();
    expect(getAssetSoftware).toHaveBeenCalledWith({ asset_id: 'a1', search: undefined, category: undefined, page: 1, limit: 50 });
    expect(screen.getByText('Total items: 1')).toBeInTheDocument();
  });

  it('applies the ?software= drill filter server-side on first load', async () => {
    window.history.replaceState(null, '', '/?software=Google%20Chrome');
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
      await act(async () => { vi.advanceTimersByTime(550); });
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
    window.history.replaceState(null, '', '/?software=Nope');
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
    getAssetSoftware.mockReset();
    getAssetSoftware.mockResolvedValue(list([chrome]));
    upsertAssetSoftwareEntry.mockClear();
    markAssetSoftwareUninstalled.mockClear();
    updateSoftwareCatalogEntry.mockClear();
    upsertAssetSoftwareEntry.mockResolvedValue({ software_id: 's1', installed: false });
    markAssetSoftwareUninstalled.mockResolvedValue({ uninstalled: true });
    canWriteAssetSoftware.mockClear();
    canWriteAssetSoftware.mockResolvedValue({ can_update: true });
    vi.mocked(toast.success).mockClear();
    swrMutate.mockClear();
  });
  afterEach(cleanup);

  it('hides add, edit and remove from a seat whose update action is closed', async () => {
    render(readOnly(<SoftwareInventoryTab asset={asset} />));
    await screen.findByText('Google Chrome');
    expect(screen.queryByText('Add software')).not.toBeInTheDocument();
    expect(screen.queryByText('Edit')).not.toBeInTheDocument();
    expect(screen.queryByText('Remove')).not.toBeInTheDocument();
    // A closed seat action is answer enough; the server is not asked.
    expect(canWriteAssetSoftware).not.toHaveBeenCalled();
  });

  /**
   * The seat authority and the asset:update permission are different questions.
   * Dispatcher, Finance and Project Manager hold asset:read without asset:update
   * and nothing closes their update action, so only the server's own write
   * decision keeps the controls away from them.
   */
  it('hides add, edit and remove from a role without asset:update on the record', async () => {
    canWriteAssetSoftware.mockResolvedValue({ can_update: false });
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    await waitFor(() => expect(canWriteAssetSoftware).toHaveBeenCalledWith('a1'));
    expect(screen.queryByText('Add software')).not.toBeInTheDocument();
    expect(screen.queryByText('Edit')).not.toBeInTheDocument();
    expect(screen.queryByText('Remove')).not.toBeInTheDocument();
  });

  it('keeps the controls hidden while the write decision is unknown', async () => {
    canWriteAssetSoftware.mockRejectedValue(new Error('probe unavailable'));
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    await waitFor(() => expect(canWriteAssetSoftware).toHaveBeenCalled());
    expect(screen.queryByText('Add software')).not.toBeInTheDocument();
  });

  it('offers add, edit and remove to an asset manager', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    expect(await screen.findByText('Add software')).toBeInTheDocument();
    expect(await screen.findByText('Edit')).toBeInTheDocument();
    expect(screen.getByText('Remove')).toBeInTheDocument();
    expect(canWriteAssetSoftware).toHaveBeenCalledWith('a1');
  });

  it('shows the RMM overwrite notice only for a device linked to an RMM', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Add software'));
    expect(await screen.findByText('Add software', { selector: 'h2, h3, [role="heading"]' })).toBeInTheDocument();
    expect(screen.queryByText(/synced from its RMM/)).not.toBeInTheDocument();

    cleanup();
    render(<SoftwareInventoryTab asset={rmmAsset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Add software'));
    expect(await screen.findByText(/synced from its RMM/)).toBeInTheDocument();
  });

  it('keeps name and publisher read-only when editing an existing title', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    expect(document.querySelector('input#asset-software-dialog-name')).toBeNull();
    expect(document.getElementById('asset-software-dialog-name')?.textContent).toBe('Google Chrome');
    expect(screen.getByText(/remove this entry and add the correct title/)).toBeInTheDocument();
  });

  it('clears the version through the explicit clear control', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    expect((document.getElementById('asset-software-dialog-version') as HTMLInputElement).value).toBe('125.0');

    fireEvent.click(document.getElementById('asset-software-dialog-clear-version')!);
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', {
      software_id: 's1', install_id: 'i1', version: null, install_date: null,
    });
    expect(swrMutate).toHaveBeenCalledWith(['asset', 'a1', 'software-summary']);
  });

  /**
   * The install date is the shared DatePicker, not a bare `<input type="date">`:
   * it shows the stored day in the tenant's own date shape (the unset-country
   * default is US-style) rather than whatever the browser's native control
   * decides, and it is typeable over a calendar panel like every other date
   * field in this package.
   */
  it('shows the stored install date in the shared picker', async () => {
    getAssetSoftware.mockResolvedValue(list([{ ...chrome, install_date: '2026-10-15' }]));
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());

    const field = document.getElementById('asset-software-dialog-install-date') as HTMLInputElement;
    expect(field.getAttribute('type')).toBe('text');
    expect(field).toHaveAttribute('aria-haspopup', 'dialog');
    expect(field.value).toBe('10/15/2026');
  });

  it('clears the install date by emptying the picker', async () => {
    getAssetSoftware.mockResolvedValue(list([{ ...chrome, install_date: '2026-10-15' }]));
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());

    const field = document.getElementById('asset-software-dialog-install-date') as HTMLInputElement;
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', expect.objectContaining({ install_date: null }));
  });

  /**
   * The day the user picks is the day that is stored. The picker speaks `Date`,
   * so a careless `toISOString()` on either side of it would send the previous
   * day from any zone west of UTC (alga0002283); the calendar-string helpers
   * this dialog uses read and write local calendar parts instead.
   */
  it('stores the picked day without shifting it by timezone', async () => {
    getAssetSoftware.mockResolvedValue(list([{ ...chrome, install_date: '2026-10-15' }]));
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());

    const field = document.getElementById('asset-software-dialog-install-date') as HTMLInputElement;
    fireEvent.change(field, { target: { value: '01/01/2026' } });
    fireEvent.blur(field);
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', expect.objectContaining({ install_date: '2026-01-01' }));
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
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());

    fireEvent.change(document.getElementById('asset-software-dialog-version')!, { target: { value: '14.40.3' } });
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', {
      software_id: 'ninja-sw-1', install_id: 'i1', version: '14.40.3', install_date: null,
    });
    // A category the catalog already holds stays as it is, so nothing tenant-wide changes.
    expect(updateSoftwareCatalogEntry).not.toHaveBeenCalled();
  });

  it('submits all three versions as independent Adds for the same title', async () => {
    upsertAssetSoftwareEntry.mockResolvedValue({ software_id: 's9', installed: true });
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');

    for (const version of ['1', '2', '3']) {
      fireEvent.click(await screen.findByText('Add software'));
      await waitFor(() => expect(document.getElementById('asset-software-dialog-name')).toBeTruthy());
      fireEvent.change(document.getElementById('asset-software-dialog-name')!, { target: { value: ' Compiler ' } });
      fireEvent.change(document.getElementById('asset-software-dialog-publisher')!, { target: { value: 'Example Org' } });
      fireEvent.change(document.getElementById('asset-software-dialog-version')!, { target: { value: version } });
      await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });
    }

    expect(upsertAssetSoftwareEntry.mock.calls).toEqual(['1', '2', '3'].map(version => [
      'a1', { intent: 'add', name: 'Compiler', publisher: 'Example Org', version },
    ]));
    expect(updateSoftwareCatalogEntry).not.toHaveBeenCalled();
  });

  it('renders matching versions separately and removes only the chosen installation', async () => {
    const sibling = { ...chrome, install_id: 'i2', install_path: '/opt/example/second' };
    getAssetSoftware.mockResolvedValue(list([{ ...chrome, install_path: '/opt/example/first' }, sibling]));
    render(<SoftwareInventoryTab asset={asset} />);
    expect(await screen.findByText('/opt/example/first')).toBeInTheDocument();
    expect(screen.getByText('/opt/example/second')).toBeInTheDocument();
    fireEvent.click(document.getElementById('asset-software-remove-i2')!);
    const confirm = screen.getAllByRole('button', { name: 'Remove' }).at(-1)!;
    await act(async () => { fireEvent.click(confirm); });
    expect(markAssetSoftwareUninstalled).toHaveBeenCalledWith('a1', 's1', 'i2');
  });

  it('marks a title uninstalled only after the confirmation, and refreshes the summary', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Remove'));
    expect(await screen.findByText(/will be marked uninstalled on this device/)).toBeInTheDocument();
    expect(markAssetSoftwareUninstalled).not.toHaveBeenCalled();

    const confirm = screen.getAllByRole('button', { name: 'Remove' }).at(-1)!;
    await act(async () => { fireEvent.click(confirm); });

    expect(markAssetSoftwareUninstalled).toHaveBeenCalledWith('a1', 's1', 'i1');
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

    fireEvent.click(await screen.findByText('Remove'));
    const confirm = screen.getAllByRole('button', { name: 'Remove' }).at(-1)!;
    await act(async () => { fireEvent.click(confirm); });

    await waitFor(() => expect(getAssetSoftware).toHaveBeenCalledWith(expect.objectContaining({ page: 1 })));
  });

  it('leaves the tenant-wide category alone when the edit did not touch it', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    expect(screen.getByText(/applies to every device with this software/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });
    // Unchanged category: no tenant-wide catalog write.
    expect(updateSoftwareCatalogEntry).not.toHaveBeenCalled();
  });

  it('writes the catalog category once the edit changes it, beside the per-device fields', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('asset-software-dialog-category'), { target: { value: 'Security' } });
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', {
      software_id: 's1', install_id: 'i1', version: '125.0', install_date: null,
    });
    expect(updateSoftwareCatalogEntry).toHaveBeenCalledWith('s1', { category: 'Security' });
  });

  it('clears the catalog category when the edit picks uncategorized', async () => {
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('asset-software-dialog-category'), { target: { value: '__none__' } });
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(updateSoftwareCatalogEntry).toHaveBeenCalledWith('s1', { category: null });
  });

  it('shows the duplicate notice for an explicit Add of a punctuated NinjaOne title', async () => {
    const title = { name: 'Tool (x64)', publisher: 'Example Org', version: '1' };
    getAssetSoftware.mockResolvedValue(list([{ ...chrome, ...title }]));
    upsertAssetSoftwareEntry.mockResolvedValue({ software_id: 's1', installed: false });
    render(<SoftwareInventoryTab asset={rmmAsset} />);
    await screen.findByText(title.name);
    fireEvent.click(await screen.findByText('Add software'));
    await waitFor(() => expect(document.getElementById('asset-software-dialog-name')).toBeTruthy());

    for (const [field, value] of Object.entries(title)) {
      fireEvent.change(document.getElementById(`asset-software-dialog-${field}`)!, { target: { value } });
    }
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(upsertAssetSoftwareEntry).toHaveBeenCalledWith('a1', { intent: 'add', ...title });
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith('This installation is already listed');
  });

  it('reports a newly added title as added', async () => {
    upsertAssetSoftwareEntry.mockResolvedValue({ software_id: 's9', installed: true });
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Add software'));
    await waitFor(() => expect(document.getElementById('asset-software-dialog-name')).toBeTruthy());

    fireEvent.change(document.getElementById('asset-software-dialog-name')!, { target: { value: 'Slack' } });
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });

    expect(vi.mocked(toast.success)).toHaveBeenCalledWith('Software added');
  });

  /**
   * A refusal that slipped past the hidden controls (a role changed under an
   * open page) must not put an English sentence in a translated dialog: only a
   * message the boundary localized is shown as it stands.
   */
  it('shows the localized refusal, and its own copy for an unlocalized one', async () => {
    upsertAssetSoftwareEntry.mockResolvedValue({
      permissionError: 'Keine Berechtigung, die Software dieses Geräts zu ändern.',
      messageKey: 'msp/assets:softwareInventoryTab.errors.updateDenied',
    } as any);
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });
    expect(await screen.findByText('Keine Berechtigung, die Software dieses Geräts zu ändern.')).toBeInTheDocument();

    cleanup();
    upsertAssetSoftwareEntry.mockResolvedValue({ actionError: 'version must be at most 100 characters' } as any);
    render(<SoftwareInventoryTab asset={asset} />);
    await screen.findByText('Google Chrome');
    fireEvent.click(await screen.findByText('Edit'));
    await waitFor(() => expect(screen.getByText('Edit software')).toBeInTheDocument());
    await act(async () => { fireEvent.click(document.getElementById('asset-software-dialog-save')!); });
    expect(await screen.findByText('Could not save this software entry.')).toBeInTheDocument();
    expect(screen.queryByText('version must be at most 100 characters')).not.toBeInTheDocument();
  });
});
