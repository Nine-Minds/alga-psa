/**
 * @vitest-environment jsdom
 *
 * The full Contacts list pages on the server (getContactsListPage). The real DataTable and Pagination must be
 * able to leave page 1: the table is controlled by the page the user asked for, not by the page of the result
 * still on screen while the next page loads. A page the server clamps (a request past the last page) is adopted.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IContact } from '@alga-psa/types';

const hoisted = vi.hoisted(() => ({
  getContactsListPage: vi.fn(),
  useListViews: vi.fn((_options: any): any => ({ isLoading: false, views: [] })),
  searchClients: vi.fn(),
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getContactsListPage: hoisted.getContactsListPage,
  getAllContacts: vi.fn(async () => []),
  getContactsByClient: vi.fn(async () => []),
  getContactListOutput: vi.fn(),
  exportContactsList: vi.fn(),
  searchContactListIds: vi.fn(async () => []),
  exportContactsToCSV: vi.fn(),
  deleteContact: vi.fn(),
  updateContact: vi.fn(),
  getContactLastUsagePhoneTypes: vi.fn(),
  deleteOrphanedPhoneTypes: vi.fn(),
}));

vi.mock('@alga-psa/tags/actions', () => ({
  checkTagPermissions: vi.fn(async () => undefined),
  findTagsByEntityIds: vi.fn(async () => []),
  findAllTagsByType: vi.fn(async () => []),
  isTagActionError: () => false,
}));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useListTagPermissions: () => ({ permissions: undefined, loading: false }) }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatDate: String }) };
});

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), replaceDrawer: vi.fn(), closeDrawer: vi.fn() }),
  useClientDrawer: () => ({ openClientDrawer: vi.fn() }),
  getUniqueTagTexts: () => [],
  DeleteEntityDialog: () => null,
}));
vi.mock('@alga-psa/ui/components', () => ({ TagFilter: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({ ShareActionsMenu: () => null }));
vi.mock('@radix-ui/react-dropdown-menu', () => ({
  Group: ({ children }: any) => <>{children}</>,
  Portal: ({ children }: any) => <>{children}</>,
  Sub: ({ children }: any) => <>{children}</>,
  RadioGroup: ({ children }: any) => <>{children}</>,
  Root: ({ children }: any) => <div>{children}</div>,
  Trigger: ({ children }: any) => <>{children}</>,
  Content: ({ children }: any) => <div>{children}</div>,
  Item: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }),
}));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({
    selectedColumns: [],
    selectedColumnKeys: [],
    setSelectedColumnKeys: vi.fn(),
    resetSelectedColumnKeys: vi.fn(),
  }),
}));
vi.mock('@alga-psa/ui/components/PrintableTable', () => ({ PrintableTable: () => null }));
vi.mock('@alga-psa/ui/context', () => ({
  useClientPickerSearch: () => ({ searchClients: hoisted.searchClients }),
}));
vi.mock('@alga-psa/ui/components/AsyncClientPicker', () => ({
  AsyncClientPicker: ({ id, selectedClientIds, onSelectedClientIdsChange }: any) => (
    <button type="button" id={id} data-selected={selectedClientIds.join(',')} onClick={() => onSelectedClientIdsChange(['client-a'])} />
  ),
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/PhoneText', () => ({ PhoneText: () => null }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: any) => <div>{children}</div>,
  usePageCreateShortcut: () => undefined,
}));
vi.mock('@alga-psa/list-views/hooks', async (original) => ({ ...(await original<object>()), useListViews: hoisted.useListViews }));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewMenu: () => null }));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: 10, setValue: vi.fn() }),
}));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ getDocumentsByEntity: vi.fn() }),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

vi.mock('../../lib/usersHelpers', () => ({ getCurrentUserAsync: vi.fn(async () => ({ user_id: 'user-1' })) }));
vi.mock('./QuickAddContact', () => ({ default: () => null }));
vi.mock('./bento/ContactQuickView', () => ({ default: () => null }));
vi.mock('../clients/ClientQuickView', () => ({ default: () => null }));
vi.mock('./EntraContactBadge', () => ({ EntraContactBadge: () => null }));
vi.mock('./ContactsSkeleton', () => ({ default: () => <div data-testid="contacts-skeleton" /> }));
vi.mock('./ContactsImportDialog', () => ({ default: () => null }));

import Contacts, { type ContactsPageData } from './Contacts';

const TOTAL = 23;
const people: IContact[] = Array.from({ length: TOTAL }, (_, index) => ({
  contact_name_id: `c${String(index + 1).padStart(2, '0')}`,
  full_name: `Person ${String(index + 1).padStart(2, '0')}`,
  email: `p${index + 1}@example.com`,
  client_id: null,
  is_inactive: false,
  phone_numbers: [],
  additional_email_addresses: [],
} as unknown as IContact));

function pageOf(page: number, totalCount = TOTAL) {
  const last = Math.max(1, Math.ceil(totalCount / 10));
  const served = Math.min(page, last);
  return { contacts: people.slice(0, totalCount).slice((served - 1) * 10, served * 10), tags: {}, totalCount, page: served };
}

const query = { status: 'active' as const, sortBy: 'full_name', sortDirection: 'asc' as const, search: '', tags: [], clientIds: [], page: 1, pageSize: 10 };
const initialPage = {
  page: pageOf(1),
  query,
  pageSize: 10,
  listViews: { collection: { views: [], defaultViewId: null, canShare: false }, view: null, invalidView: false },
  live: { filters: { status: 'active', tags: [] }, sort: { by: 'full_name', direction: 'asc' }, pageSize: 10 },
  userId: 'user-1',
  tagPermissions: Promise.resolve(undefined),
  verifiedClientIds: [],
} as unknown as ContactsPageData;

const shown = () => screen.queryAllByText(/^Person \d\d$/).map((cell) => cell.textContent);

describe('Contacts — server paging with the real DataTable', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/msp/contacts');
    hoisted.getContactsListPage.mockReset();
    // Answer after a network-like delay, as the server action does.
    hoisted.getContactsListPage.mockImplementation((q: { page: number }) =>
      new Promise((resolve) => setTimeout(() => resolve(pageOf(q.page)), 20)));
  });

  it('renders the seeded view columns on first paint and updates the table when a view is applied', () => {
    render(<Contacts initialContacts={people.slice(0, 10)} initialPage={{
      ...initialPage,
      live: {
        ...initialPage.live,
        columnOrder: ['email', 'full_name'],
        columnVisibility: { created_at: false },
      },
    }} />);
    const headings = () => screen.getAllByRole('columnheader').map((header) => header.textContent?.replace(/[↑↓]$/, ''));
    expect(headings()).toEqual(['Email', 'Name', 'Phone number', 'Location', 'Client', 'Tags', 'Actions']);

    const { adapter, live, onApply } = hoisted.useListViews.mock.lastCall![0];
    act(() => onApply(adapter.apply({ columns: { order: ['client_name'], visibility: { email: false } } }, live), { viewId: 'v1' }));
    expect(headings()).toEqual(['Client', 'Name', 'Created', 'Phone number', 'Location', 'Tags', 'Actions']);
  });

  it('moves to page 2 and stays there once its rows arrive', async () => {
    render(<Contacts initialContacts={people.slice(0, 10)} initialPage={initialPage} />);
    expect(shown()[0]).toBe('Person 01');

    fireEvent.click(document.getElementById('contacts-table-pagination-next-btn')!);
    await waitFor(() => expect(shown()[0]).toBe('Person 11'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

    expect(shown()[0]).toBe('Person 11');
    expect(hoisted.getContactsListPage).toHaveBeenCalledTimes(1);
    expect(hoisted.getContactsListPage.mock.calls[0][0]).toMatchObject({ page: 2, pageSize: 10 });
  });

  it('reaches the last page and serves a revisited page from the session cache', async () => {
    render(<Contacts initialContacts={people.slice(0, 10)} initialPage={initialPage} />);
    const next = () => fireEvent.click(document.getElementById('contacts-table-pagination-next-btn')!);
    const prev = () => fireEvent.click(document.getElementById('contacts-table-pagination-prev-btn')!);

    next();
    await waitFor(() => expect(shown()[0]).toBe('Person 11'));
    next();
    await waitFor(() => expect(shown()).toEqual(['Person 21', 'Person 22', 'Person 23']));
    prev();
    await waitFor(() => expect(shown()[0]).toBe('Person 11'));
    prev();
    await waitFor(() => expect(shown()[0]).toBe('Person 01'));

    expect(hoisted.getContactsListPage.mock.calls.map(([q]) => q.page)).toEqual([2, 3]);
  });

  it('adopts the page the server clamps to without a second request', async () => {
    // The list shrinks to 12 contacts while the user is moving to page 3: the server answers with page 2.
    hoisted.getContactsListPage.mockImplementation((q: { page: number }) =>
      new Promise((resolve) => setTimeout(() => resolve(pageOf(q.page, q.page === 3 ? 12 : TOTAL)), 20)));
    render(<Contacts initialContacts={people.slice(0, 10)} initialPage={initialPage} />);

    fireEvent.click(document.getElementById('contacts-table-pagination-next-btn')!);
    await waitFor(() => expect(shown()[0]).toBe('Person 11'));
    fireEvent.click(document.getElementById('contacts-table-pagination-next-btn')!);
    await waitFor(() => expect(hoisted.getContactsListPage).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });

    expect(shown()).toEqual(['Person 11', 'Person 12']);
    expect(document.querySelector('#contacts-table-pagination-next-btn')).toBeDisabled();
    expect(hoisted.getContactsListPage).toHaveBeenCalledTimes(2);
  });

  const clientFilter = () => document.getElementById('contacts-filter-client-ids')!;
  const resetButton = () => document.getElementById('contacts-reset') as HTMLButtonElement;
  const lastQuery = () => hoisted.getContactsListPage.mock.calls.at(-1)![0];
  const lastListViewOptions = () => hoisted.useListViews.mock.calls.at(-1)![0];

  it('sends the picked client from page 1, and reset clears it', async () => {
    render(<Contacts initialContacts={people.slice(0, 10)} initialPage={initialPage} />);
    expect(resetButton()).toBeDisabled();
    fireEvent.click(document.getElementById('contacts-table-pagination-next-btn')!);
    await waitFor(() => expect(shown()[0]).toBe('Person 11'));

    fireEvent.click(clientFilter());
    await waitFor(() => expect(lastQuery()).toMatchObject({ clientIds: ['client-a'], page: 1 }));
    expect(lastListViewOptions().live.filters.clientIds).toEqual(['client-a']);
    expect(resetButton()).toBeEnabled();

    fireEvent.click(resetButton());
    await waitFor(() => expect(clientFilter().dataset.selected).toBe(''));
    expect(resetButton()).toBeDisabled();
    expect(lastListViewOptions().live.filters.clientIds).toEqual([]);
  });

  it('applies the clients of a view and clears the search', async () => {
    render(<Contacts initialContacts={people.slice(0, 10)} initialPage={initialPage} />);
    fireEvent.change(document.getElementById('contacts-search')!, { target: { value: 'mict' } });
    expect(lastListViewOptions().searchText).toBe('mict');

    act(() => lastListViewOptions().onApply({
      filters: { status: 'active', clientIds: ['client-b'] }, sort: { by: 'full_name', direction: 'asc' }, pageSize: 10,
    }, { viewId: 'v1' }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ clientIds: ['client-b'], search: '', page: 1 }));
    expect(clientFilter().dataset.selected).toBe('client-b');
    expect(lastListViewOptions().searchText).toBe('');
  });

  it('keeps its filters in the address, and opens with the ones it finds there', async () => {
    const first = render(<Contacts initialContacts={people.slice(0, 10)} initialPage={initialPage} />);
    fireEvent.click(clientFilter());
    fireEvent.click(document.getElementById('contacts-table-pagination-next-btn')!);
    await waitFor(() => expect(shown()[0]).toBe('Person 11'));
    expect(window.location.search).toBe('?clientIds=client-a&page=2');
    expect(document.getElementById('contact-name-link-c11')!.getAttribute('href'))
      .toBe(`/msp/contacts/c11?returnFilters=${encodeURIComponent(encodeURIComponent('clientIds=client-a&page=2'))}`);
    first.unmount();

    hoisted.getContactsListPage.mockClear();
    render(<Contacts initialContacts={people.slice(0, 10)} initialPage={initialPage} />);
    await waitFor(() => expect(shown()[0]).toBe('Person 11'));
    expect(lastQuery()).toMatchObject({ clientIds: ['client-a'], page: 2 });
  });

  it('drops a client the lookup does not find, and keeps every reference until it has answered or when it fails', async () => {
    const views = [{ view_id: 'v1', settings: { filters: { clientIds: ['client-live', 'client-gone'] } } }];
    hoisted.useListViews.mockReturnValue({ isLoading: false, views });
    const page = {
      ...initialPage, listViews: { ...initialPage.listViews, collection: { views, defaultViewId: null, canShare: false } },
    } as unknown as ContactsPageData;
    const sanitized = () => lastListViewOptions().adapter.sanitize(views[0].settings);
    try {
      let answer!: (value: unknown) => void;
      hoisted.searchClients.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const first = render(<Contacts initialContacts={[]} initialPage={page} />);
      expect(hoisted.searchClients).toHaveBeenCalledWith({ ids: ['client-live', 'client-gone'] });
      expect(sanitized().dropped).toEqual([]);
      await act(async () => answer({ clients: [{ client_id: 'client-live' }], total: 1 }));
      expect(sanitized().dropped).toEqual([{ field: 'clientIds', count: 1 }]);
      first.unmount();

      hoisted.searchClients.mockRejectedValueOnce(new Error('offline'));
      render(<Contacts initialContacts={[]} initialPage={page} />);
      await act(async () => undefined);
      expect(sanitized().dropped).toEqual([]);
    } finally {
      hoisted.useListViews.mockImplementation(() => ({ isLoading: false, views: [] }));
    }
  });
});
