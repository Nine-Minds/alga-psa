/** @vitest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { push, views, table } = vi.hoisted(() => ({
  push: vi.fn(),
  views: { options: null as any, picker: null as any, save: vi.fn(async () => true) },
  table: { props: null as any },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/clients/actions', () => ({}));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityIds: vi.fn(), isTagActionError: () => false }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/ui', () => ({ DeleteEntityDialog: () => null, handleError: vi.fn(), useClientDrawer: () => undefined }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  usePageCreateShortcut: () => undefined,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: () => null, DialogContent: () => null, DialogFooter: () => null }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }) }));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({ selectedColumns: [], selectedColumnKeys: [], setSelectedColumnKeys: vi.fn(), resetSelectedColumnKeys: vi.fn() }),
}));
vi.mock('@alga-psa/ui/components/PrintableTable', () => ({ PrintableTable: () => null }));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: (key: string) => ({ value: key.includes('page_size') ? 10 : 'list', setValue: vi.fn(), isLoading: false }),
}));
vi.mock('@alga-psa/list-views/hooks', () => ({
  useListViews: (options: any) => {
    views.options = options;
    return { isLoading: false, views: [], saveChanges: views.save, saveAsNew: views.save };
  },
}));
vi.mock('@alga-psa/list-views/components', () => ({
  ListViewPicker: ({ controller }: any) => {
    views.picker = controller;
    return null;
  },
}));
vi.mock('../../hooks/useListTagPermissions', () => ({ useListTagPermissions: () => undefined }));
vi.mock('../../hooks/useListTagChoices', () => ({ useListTagChoices: () => ({ tags: [] }) }));
vi.mock('./QuickAddClient', () => ({ default: () => null }));
vi.mock('./ClientsGrid', () => ({ default: () => null }));
vi.mock('./ClientsList', () => ({
  default: (props: any) => {
    table.props = props;
    return <div data-testid="clients">{props.filteredClients.length}</div>;
  },
}));

import Clients from './Clients';
import { openClientList } from '../../lib/clientListAddress';

const load = vi.fn(async (_query: any, _counts: boolean) => ({ clients: [{ client_id: 'emerald' }], totalCount: 30, rowTags: [] }) as any);
const view = {
  view_id: 'v1',
  list_key: 'clients',
  settings: { filters: { status: 'all', tags: ['vip'] }, sort: { by: 'created_at', direction: 'desc' } },
} as any;
/** What the server returns for `/msp/clients`. */
const initial = () => ({
  userId: 'u1',
  viewMode: 'list',
  gridPageSize: null,
  listPageSize: 10,
  listViews: { collection: { views: [view], defaultViewId: null, canShare: false }, view: null, invalidView: false },
  live: openClientList(null, 10),
  query: {
    page: 1, pageSize: 10, statusFilter: 'active', clientTypeFilter: 'all', lifecycleFilter: 'active',
    selectedTags: [], sortBy: 'client_name', sortDirection: 'asc', searchTerm: undefined,
  },
  page: { clients: [{ client_id: 'emerald' }], totalCount: 30, rowTags: [] },
}) as any;

const open = async (address: string) => {
  window.history.replaceState(null, '', `/msp/clients${address}`);
  render(<Clients initial={initial()} loadPageAction={load} />);
  await screen.findByTestId('clients');
};

describe('client list and its address', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('shows the rows of the server without asking again', async () => {
    await open('');
    expect(load).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
  });

  it('loads what the address says when the rows were loaded for another one', async () => {
    await open('?search=emerald&lifecycle=former&page=2');
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchTerm: 'emerald', lifecycleFilter: 'former', statusFilter: 'active', page: 2 }),
      false,
    ));
  });

  it('opens a client with the way back to this list', async () => {
    await open('?view=v1&lifecycle=former');
    const back = encodeURIComponent(encodeURIComponent('view=v1&lifecycle=former'));
    expect(table.props.recordHref('/msp/clients/emerald')).toBe(`/msp/clients/emerald?returnFilters=${back}`);
    await act(async () => table.props.handleEditClient('emerald'));
    expect(push).toHaveBeenCalledWith(`/msp/clients/emerald?tab=details&returnFilters=${back}`);
  });

  it('opens with the view of the address, also when it was chosen after the first load', async () => {
    await open('?view=v1');
    expect(views.options.initial.view.view_id).toBe('v1');
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(
      expect.objectContaining({ statusFilter: 'all', selectedTags: ['vip'], sortBy: 'created_at', sortDirection: 'desc' }),
      false,
    ));
    expect(window.location.search).toBe('?view=v1');
  });

  it('writes a view and what differs from it, until the change is saved', async () => {
    await open('');
    act(() => views.options.onApply(openClientList(view, 10), { viewId: 'v1' }));
    expect(window.location.search).toBe('?view=v1');
    act(() => table.props.onSortChange('client_name', 'asc'));
    expect(window.location.search).toBe('?view=v1&sort=client_name&direction=asc');

    await act(async () => { await views.picker.saveChanges(); });
    act(() => table.props.onPageChange(2));
    expect(window.location.search).toBe('?view=v1&page=2');
  });

  it('resets the filters and keeps the sort', async () => {
    await open('?status=all&sort=created_at&direction=desc');
    fireEvent.click(document.getElementById('clients-reset')!);
    expect(window.location.search).toBe('?sort=created_at&direction=desc');
  });
});
