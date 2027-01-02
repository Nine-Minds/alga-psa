/* @vitest-environment jsdom */
/**
 * Saved views on User activities: what a visit opens with, and what it remembers. Real dashboard,
 * filter row, view button and hooks; only the data, the preferences and the table are stand-ins.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { ActivityType } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  prefs: {} as Record<string, any>,
  saved: [] as Array<[string, any]>,
  table: null as any,
  cards: {} as Record<string, any>,
  options: { priorities: [], projects: [], boards: [], ticketStatuses: [], ticketTags: [], projectTaskTags: [] } as any,
  /** When true the option hook is the real one, reading the shared reference-list cache (alga-2026-0003109). */
  realOptions: false,
  loadReferenceLists: vi.fn(),
  lookupTags: vi.fn(),
  actions: { listListViews: vi.fn(), createListView: vi.fn(), updateListView: vi.fn(), deleteListView: vi.fn(), getListView: vi.fn(), setMyDefaultListView: vi.fn() },
  t: (key: string, options?: any) => {
    const text = String((typeof options === 'string' ? options : options?.defaultValue) ?? key);
    return text.replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) => String(options?.[name] ?? ''));
  },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/msp/user-activities',
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: mocks.t }),
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10) }),
  useOptionalI18n: () => null,
}));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
// Resolved a moment after the first render, as from the server.
vi.mock('@alga-psa/user-composition/hooks', async () => {
  const React = await import('react');
  return {
    useUserPreference: (key: string, opts: any) => {
      const [state, setState] = React.useState({ value: opts.defaultValue, hasResolved: false });
      React.useEffect(() => {
        const timer = setTimeout(() => setState({ value: mocks.prefs[key] ?? opts.defaultValue, hasResolved: true }), key === 'activitiesAppliedListView' ? 15 : 5);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      const setValue = React.useCallback((value: any) => {
        mocks.saved.push([key, value]);
        setState((previous) => ({ ...previous, value }));
      }, [key]);
      return { ...state, setValue, hasLoadedInitial: true };
    },
  };
});
vi.mock('../../../list-views/src/actions/listViewActions', () => mocks.actions);
vi.mock('@alga-psa/tags/actions', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findExistingSavedFilterTagIds: mocks.lookupTags,
}));
vi.mock('../actions/activityServerActions', () => ({ fetchActivities: mocks.fetch }));
vi.mock('@alga-psa/user-activities/actions', () => ({ fetchActivities: mocks.fetch, getUserActivityGroups: vi.fn(async () => []), createAdHocActivity: vi.fn() }));
vi.mock('../hooks/useActivityFilterOptions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useActivityFilterOptions')>();
  return {
    useActivityFilterOptions: (types: any) => {
      // Always call the real hook (stable hook order); use its result only when a test asks for it.
      const real = actual.useActivityFilterOptions(types);
      return mocks.realOptions ? real : mocks.options;
    },
  };
});
vi.mock('../hooks/useViewableUsers', () => ({ useViewableUsers: () => ({ canViewOthers: false, viewableUsers: [] }) }));
vi.mock('./ActivityDrawerProvider', () => ({ useActivityDrawer: () => ({ openActivityDrawer: vi.fn() }) }));
vi.mock('./MyActivityGroupsProvider', () => ({ useMyActivityGroups: () => ({ groups: [], status: 'ready', refresh: vi.fn(async () => []) }) }));
vi.mock('./ActivitiesDataTable', () => ({ ActivitiesDataTable: (props: any) => { mocks.table = props; return <div id="flat-table" />; } }));
vi.mock('./GroupedActivitiesView', () => ({ GroupedActivitiesView: () => <div id="groups" /> }));
vi.mock('./PrintableActivitiesView', () => ({ PrintableActivitiesView: () => null }));
vi.mock('./NotificationsSection', () => ({ NotificationsSection: () => null }));
vi.mock('./TicketsSection', () => ({ TicketsSection: (props: any) => { mocks.cards = props; return <button id="view-all-tickets" onClick={props.onViewAll} />; } }));
vi.mock('./ScheduleSection', () => ({ ScheduleSection: () => null }));
vi.mock('./ProjectsSection', () => ({ ProjectsSection: () => null }));
vi.mock('./WorkflowTasksSection', () => ({ WorkflowTasksSection: () => null }));
vi.mock('./userActivitiesPrint.css', () => ({}));
vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({ ShareActionsMenu: () => null }));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({ selectedColumnKeys: [], selectedColumns: [], setSelectedColumnKeys: vi.fn(), resetSelectedColumnKeys: vi.fn() }),
}));
vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({
  default: ({ options, onChange }: any) => options.map(({ value }: any) => <button key={value} id={`show-${value}`} onClick={() => onChange(value)} />),
}));
vi.mock('@alga-psa/ui/components/AsyncClientPicker', () => ({
  AsyncClientPicker: ({ id, selectedClientIds, onSelectedClientIdsChange }: any) => (
    <button id={id} data-selected={selectedClientIds.join()} onClick={() => onSelectedClientIdsChange([...selectedClientIds, 'c9'])} />
  ),
}));

import { toast } from 'react-hot-toast';
import { ClientPickerSearchProvider } from '@alga-psa/ui/context';
import { SWRConfig } from 'swr';
import { ReferenceDataProvider } from '@alga-psa/ui/lib/referenceData';
import { UserActivitiesDashboard } from './UserActivitiesDashboard';
import { DEFAULT_TABLE_TYPES } from './constants';

const viewOf = (view_id: string, filters: object, rest: object = {}) => ({
  view_id, list_key: 'user_activities', name: `View ${view_id}`, visibility: 'private', isOwner: true, canEdit: true,
  settings: { filters: { types: ['ticket'], ...filters }, pageSize: 25, ...rest },
});
const two = viewOf('two', { clientIds: ['c1', 'c2'] }, { sort: { by: 'clientName', direction: 'desc' }, columns: { visibility: { clientName: true }, order: ['clientName', 'title'] } });
const closed = viewOf('closed', { closed: true });
const TWO = { types: ['ticket'], isClosed: false, clientIds: ['c1', 'c2'] };
const CLOSED = { types: ['ticket'], isClosed: true };
const LEFT = { types: [ActivityType.SCHEDULE], isClosed: false };

let existingClients = ['c1', 'c2', 'c9'];
const searchClients = vi.fn(async ({ ids = [] }: any) => {
  const clients = ids.filter((id: string) => existingClients.includes(id)).map((id: string) => ({ client_id: id, client_name: id }));
  return { clients, total: clients.length };
});

let container: HTMLElement;
let rerender: () => void;
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const button = () => $('#user-activities-view-picker-trigger')!;
const isDotted = () => Boolean($('[data-automation-id="user-activities-view-picker-dirty-dot"]'));
const address = () => new URLSearchParams(window.location.search);
const loadedFilters = () => mocks.fetch.mock.calls.map(([filters]) => {
  const { sortBy: _by, sortDirection: _direction, targetUserId: _user, includeAssigneeNames: _names, ...rest } = filters;
  return rest;
});
const savedOf = (key: string) => mocks.saved.filter(([name]) => name === key).map(([, value]) => value);
const remembered = () => savedOf('activitiesTableFilters').at(-1);
const applied = () => savedOf('activitiesAppliedListView').at(-1);
const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 60); }));

async function open(search: string, { views = [two, closed] as any[], start = null as string | null, asked = undefined as any, mayUse = true } = {}) {
  window.history.replaceState(null, '', `/msp/user-activities${search}`);
  mocks.actions.listListViews.mockResolvedValue({ views, defaultViewId: start, canShare: true });
  const id = new URLSearchParams(search).get('view');
  const view = views.find((candidate) => candidate.view_id === id) ?? null;
  const loaded = { collection: { views, defaultViewId: start, canShare: true }, view, invalidView: Boolean(id && id !== 'none' && !view), ...asked };
  // A new element on every call: a re-render must reach the dashboard, which reads the address.
  const dashboard = () => (
    <ClientPickerSearchProvider value={{ searchClients: searchClients as any }}>
      <UserActivitiesDashboard initialListViews={mayUse ? loaded : undefined} />
    </ClientPickerSearchProvider>
  );
  const cache = new Map();
  const page = () => mocks.realOptions ? (
    <SWRConfig value={{ provider: () => cache as Map<string, never> }}>
      <ReferenceDataProvider load={mocks.loadReferenceLists} scope="tenant-1:user-1">{dashboard()}</ReferenceDataProvider>
    </SWRConfig>
  ) : dashboard();
  const rendered = render(page());
  container = rendered.container;
  rerender = () => rendered.rerender(page());
  await settle();
}
/** The menu item of the page, while the page is open. */
async function followBareLink() {
  window.history.replaceState(null, '', '/msp/user-activities');
  rerender();
  await settle();
}
const pick = async (selector: string) => {
  fireEvent.click(button());
  fireEvent.click(await waitFor(() => $(selector)!));
  await settle();
};

beforeEach(() => {
  mocks.realOptions = false;
  mocks.loadReferenceLists.mockReset();
  // Every tag exists but 'gone'.
  mocks.lookupTags.mockReset().mockImplementation(async (requested: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(requested).map(([type, ids]) => [type, (ids ?? []).filter((id) => id !== 'gone')])));
  mocks.prefs = {};
  mocks.saved = [];
  mocks.table = null;
  mocks.options = { priorities: [], projects: [], boards: [], ticketStatuses: [], ticketTags: [], projectTaskTags: [] };
  existingClients = ['c1', 'c2', 'c9'];
  Object.values(mocks.actions).forEach((action) => action.mockReset());
  mocks.fetch.mockReset().mockResolvedValue({ activities: [{ id: 't1', type: 'ticket', title: 'T', createdAt: '2026-12-01T00:00:00Z' }], totalCount: 1 });
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(cleanup);

describe('what a visit opens with', () => {
  it('opens the start view with one request, and remembers nothing', async () => {
    await open('', { start: 'two' });
    expect(loadedFilters()).toEqual([TWO]);
    expect(mocks.fetch.mock.calls[0]).toEqual([expect.objectContaining({ sortBy: 'clientName', sortDirection: 'desc' }), 1, 25]);
    expect(button().textContent).toBe('View two');
    expect(isDotted()).toBe(false);
    expect(address().toString()).toBe('view=two');
    expect(mocks.table.columnState.columnOrder).toEqual(expect.arrayContaining(['clientName', 'title']));
    // The size of the view, not the one the table remembers.
    expect(mocks.table).toMatchObject({ pageSize: 25, persistPageSize: false });
    expect(mocks.saved).toEqual([]);
  });

  it('puts filters that were left changed before the start view, with the view they came from', async () => {
    mocks.prefs = { activitiesTableFilters: { ...TWO, isClosed: true, search: 'vpn' }, activitiesAppliedListView: { viewId: 'two', changed: true } };
    await open('', { start: 'closed' });
    expect(loadedFilters()).toEqual([{ ...TWO, isClosed: true, search: 'vpn' }]);
    expect(mocks.fetch.mock.calls[0][0]).toMatchObject({ sortBy: 'clientName' });
    expect(button().textContent).toBe('View two');
    expect(isDotted()).toBe(true);
    expect(Object.fromEntries(address())).toEqual({ view: 'two', closed: '1', search: 'vpn' });
    expect(mocks.saved).toEqual([]);
  });

  it('takes filters remembered before there were views for changed ones', async () => {
    mocks.prefs = { activitiesTableFilters: LEFT };
    await open('', { start: 'two' });
    expect(loadedFilters()).toEqual([LEFT]);
    expect(button().textContent).toBe('Default view');
    expect(isDotted()).toBe(true);
  });

  it('without a start view opens the last view, as it is saved now', async () => {
    mocks.prefs = { activitiesTableFilters: { types: ['ticket'], isClosed: false, clientIds: ['c1'] }, activitiesAppliedListView: { viewId: 'two', changed: false } };
    await open('');
    expect(loadedFilters()).toEqual([TWO]);
    expect(button().textContent).toBe('View two');
    expect(isDotted()).toBe(false);
  });

  it('opens the remembered filters when their view is gone', async () => {
    mocks.prefs = { activitiesTableFilters: LEFT, activitiesAppliedListView: { viewId: 'deleted', changed: true } };
    await open('', { start: 'two' });
    expect(loadedFilters()).toEqual([LEFT]);
    expect(button().textContent).toBe('Default view');
  });

  it('opens the page itself without any of them', async () => {
    await open('');
    expect(loadedFilters()).toEqual([{ types: DEFAULT_TABLE_TYPES, isClosed: false }]);
    expect(isDotted()).toBe(false);
    expect(address().toString()).toBe('');
  });
});

// #4217 on the list-controller bar. The guarantee: the first data request carries the saved filter or
// view and never waits for a reference list. (Whether the list batch is requested before or after that
// request depends on how the page was opened, so the order is not asserted.)
describe('option lists never gate the first request', () => {
  beforeEach(() => {
    mocks.realOptions = true;
    // The batched load never settles, so every list control is still loading.
    mocks.loadReferenceLists.mockImplementation(() => new Promise(() => {}));
  });

  /** The lists were asked for once, in one combined call; priorities may follow for a single prioritized type. */
  const expectListsRequestedButPending = () => {
    const [first, ...later] = mocks.loadReferenceLists.mock.calls.map(([keys]) => keys);
    expect(first).toEqual(['boards', 'ticketStatuses', 'ticketTags', 'projectTaskTags', 'projectsWithPhases']);
    for (const keys of later) expect(keys).toEqual(['priorities:ticket']);
  };

  it('a saved filter is in the single first request while every list is pending', async () => {
    mocks.prefs = { activitiesTableFilters: { types: ['ticket'], isClosed: false, clientIds: ['c1'], ticketStatusIds: ['s9'] } };
    await open('');
    expect(loadedFilters()).toEqual([{ types: ['ticket'], isClosed: false, clientIds: ['c1'], ticketStatusIds: ['s9'] }]);
    expectListsRequestedButPending();
    expect(mocks.saved).toEqual([]);
  });

  it('the start view is in the single first request while every list is pending', async () => {
    await open('', { start: 'two' });
    expect(loadedFilters()).toEqual([TWO]);
    expect(mocks.fetch.mock.calls[0]).toEqual([expect.objectContaining({ sortBy: 'clientName', sortDirection: 'desc' }), 1, 25]);
    expect(button().textContent).toBe('View two');
    expectListsRequestedButPending();
  });

  it('a saved view opened by address is in the single first request while every list is pending', async () => {
    mocks.prefs = { activitiesTableFilters: LEFT, activitiesAppliedListView: { viewId: null, changed: true } };
    await open('?view=two', { start: 'closed' });
    expect(loadedFilters()).toEqual([TWO]);
    expect(mocks.fetch.mock.calls[0]).toEqual([expect.objectContaining({ sortBy: 'clientName', sortDirection: 'desc' }), 1, 25]);
    expect(button().textContent).toBe('View two');
    expect(mocks.loadReferenceLists).toHaveBeenCalled();
    expect(mocks.saved).toEqual([]);
  });

  it('the list controls of the bar are loading meanwhile, and the view button stays usable', async () => {
    await open('', { start: 'two' });
    expect($('[data-list-filter="boards"] button')!.textContent).toContain('Loading…');
    expect($('[data-list-filter="boards"] button')!.hasAttribute('disabled')).toBe(true);
    expect(button().hasAttribute('disabled')).toBe(false);
  });
});

describe('a link wins for its visit', () => {
  beforeEach(() => { mocks.prefs = { activitiesTableFilters: LEFT, activitiesAppliedListView: { viewId: null, changed: true } }; });

  it('to a view: nothing is remembered until a filter changes', async () => {
    await open('?view=two', { start: 'closed' });
    expect(loadedFilters()).toEqual([TWO]);
    expect(button().textContent).toBe('View two');
    act(() => mocks.table.onSortChange('title', 'asc'));
    await settle();
    expect(mocks.saved).toEqual([]);

    fireEvent.click($('#activities-filter-client-ids')!);
    await settle();
    expect(remembered()).toEqual({ ...TWO, clientIds: ['c1', 'c2', 'c9'] });
    expect(applied()).toEqual({ viewId: 'two', changed: true });
    expect(isDotted()).toBe(true);
    expect(address().getAll('clientIds')).toEqual(['c1', 'c2', 'c9']);
  });

  it('to a view with a change', async () => {
    await open('?view=two&closed=1');
    expect(loadedFilters()).toEqual([{ ...TWO, isClosed: true }]);
    expect(isDotted()).toBe(true);
    expect(Object.fromEntries(address())).toEqual({ view: 'two', closed: '1' });
  });

  it('with filters, also an older one with a single client', async () => {
    await open('?types=ticket&clientId=c1', { start: 'closed' });
    expect(loadedFilters()).toEqual([{ types: ['ticket'], isClosed: false, clientIds: ['c1'] }]);
    expect(button().textContent).toBe('Default view');
    expect(address().getAll('clientIds')).toEqual(['c1']);
    expect(mocks.saved).toEqual([]);
  });

  it('to no view, or to one activity: the page as it was left', async () => {
    mocks.prefs = { activitiesAppliedListView: { viewId: null, changed: false } };
    await open('?view=none', { start: 'closed' });
    expect(loadedFilters()).toEqual([{ types: DEFAULT_TABLE_TYPES, isClosed: false }]);
    cleanup();
    mocks.fetch.mockClear();
    await open('?activity=ticket:t1', { start: 'closed' });
    expect(loadedFilters()).toEqual([{ types: DEFAULT_TABLE_TYPES, isClosed: false }]);
  });

  it('to a view that is private or gone: says so and opens as without a link', async () => {
    mocks.prefs = {};
    await open('?view=gone', { start: 'closed' });
    expect(toast.error).toHaveBeenCalledWith('This view is private or no longer exists.');
    expect(loadedFilters()).toEqual([CLOSED]);
    expect(address().get('view')).toBe('closed');
  });

  it('to a view saved after the page was loaded, as the Back button brings it', async () => {
    window.history.replaceState(null, '', '/');
    await open('?view=two&closed=1', { views: [two], asked: { collection: { views: [], defaultViewId: null, canShare: true }, view: null, invalidView: false } });
    expect(loadedFilters()).toEqual([{ ...TWO, isClosed: true }]);
    expect(button().textContent).toBe('View two');
  });
});

describe('the menu item of the page, while it is open', () => {
  it('keeps the view and its changes, on the screen and in the address', async () => {
    await open('?view=two', { start: 'closed' });
    fireEvent.click($('#activities-filter-client-ids')!);
    await settle();
    await followBareLink();
    expect(button().textContent).toBe('View two');
    expect(isDotted()).toBe(true);
    expect(loadedFilters().at(-1)).toEqual({ ...TWO, clientIds: ['c1', 'c2', 'c9'] });
    expect(address().get('view')).toBe('two');
    expect(address().getAll('clientIds')).toEqual(['c1', 'c2', 'c9']);
    expect([...address().keys()].sort()).toEqual(['clientIds', 'clientIds', 'clientIds', 'view']);

    // What is left there opens the same list.
    const link = window.location.search;
    cleanup();
    mocks.fetch.mockClear();
    await open(link, { start: 'closed' });
    expect(loadedFilters()).toEqual([{ ...TWO, clientIds: ['c1', 'c2', 'c9'] }]);
    expect(button().textContent).toBe('View two');
  });

  it('keeps a view without changes, and the default view beside a start view', async () => {
    await open('?view=two', { start: 'closed' });
    await followBareLink();
    expect(button().textContent).toBe('View two');
    expect(address().toString()).toBe('view=two');

    await pick('#user-activities-view-picker-apply-default-view-button');
    expect(address().toString()).toBe('view=none');
    await followBareLink();
    expect(button().textContent).toBe('Default view');
    expect(address().toString()).toBe('view=none');
  });

  it('leaves the address alone without any view', async () => {
    await open('');
    await followBareLink();
    expect(address().toString()).toBe('');
  });
});

describe('using the view button', () => {
  it('remembers a view the person applies, and the way back to the default view', async () => {
    await open('');
    await pick('[data-view-id="closed"][id*="apply"]');
    expect(loadedFilters().at(-1)).toEqual(CLOSED);
    expect([remembered(), applied()]).toEqual([CLOSED, { viewId: 'closed', changed: false }]);
    expect(address().toString()).toBe('view=closed');

    fireEvent.click($('#activities-filter-client-ids')!);
    await settle();
    expect(applied()).toEqual({ viewId: 'closed', changed: true });
    await pick('#user-activities-view-picker-discard-changes-button');
    expect([remembered(), applied()]).toEqual([CLOSED, { viewId: 'closed', changed: false }]);

    await pick('#user-activities-view-picker-apply-default-view-button');
    expect([remembered(), applied()]).toEqual([{ types: DEFAULT_TABLE_TYPES, isClosed: false }, { viewId: null, changed: false }]);
    expect(address().toString()).toBe('');
  });

  it('goes back to the first page, also for a view with the filters already shown', async () => {
    const sorted = viewOf('sorted', { clientIds: ['c1', 'c2'] }, { sort: { by: 'title', direction: 'asc' } });
    await open('?view=two', { views: [two, sorted] });
    act(() => mocks.table.onPageChange(3));
    await settle();
    expect(mocks.fetch.mock.calls.at(-1)![1]).toBe(3);
    await pick('[data-view-id="sorted"][id*="apply"]');
    expect(mocks.fetch.mock.calls.at(-1)).toEqual([expect.objectContaining({ sortBy: 'title' }), 1, 25]);
  });

  it('saves filters from a link as a view of its own, and remembers it', async () => {
    await open('?types=ticket&clientIds=c1&clientIds=c2');
    const created = viewOf('new', { clientIds: ['c1', 'c2'] });
    mocks.actions.createListView.mockResolvedValue(created);
    mocks.actions.listListViews.mockResolvedValue({ views: [two, created], defaultViewId: null, canShare: true });
    await pick('#user-activities-view-picker-save-as-new-button');
    fireEvent.change($('#user-activities-view-picker-name-input')!, { target: { value: 'New' } });
    fireEvent.submit($('#user-activities-view-picker-name-input')!.closest('form')!);
    await settle();
    expect(mocks.actions.createListView).toHaveBeenCalledWith('user_activities', expect.objectContaining({
      name: 'New', settings: expect.objectContaining({ filters: { types: ['ticket'], clientIds: ['c1', 'c2'] } }),
    }));
    expect(button().textContent).toBe('View new');
    expect([remembered(), applied()]).toEqual([TWO, { viewId: 'new', changed: false }]);
  });

  it('skips a client and a board that no longer exist, once that is known', async () => {
    existingClients = ['c2'];
    const view = viewOf('two', { clientIds: ['c1', 'c2'], boards: ['b1', 'gone'] });
    mocks.options = { ...mocks.options, boards: [{ board_id: 'b1', board_name: 'Service desk' }] };
    await open('?view=two', { views: [view] });
    expect(loadedFilters().at(-1)).toEqual({ types: ['ticket'], isClosed: false, clientIds: ['c2'], ticketBoardIds: ['b1'] });
    expect(vi.mocked(toast).mock.calls.at(-1)![0]).toMatch(/clientIds.*boards|boards.*clientIds/);
    expect(isDotted()).toBe(false);
    expect(mocks.saved).toEqual([]);
  });
});

describe('table, groups and cards', () => {
  it('has the button at the end of the filter row, with columns in the flat table only', async () => {
    await open('?view=two');
    const row = $('#activities-search')!.closest('.pb-head')!;
    expect(row.contains(button())).toBe(true);
    expect($('#activities-reset')!.compareDocumentPosition(button()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(button());
    expect($('#user-activities-view-picker-columns')).not.toBeNull();
    fireEvent.click($('[data-automation-id="user-activities-view-picker-columns-shown"] [data-column-id="status"] input')!);
    await settle();
    expect(mocks.table.columnState.columnVisibility.status).toBe(false);
    expect(isDotted()).toBe(true);
    fireEvent.click(button());

    fireEvent.click($('#show-grouped')!);
    await settle();
    fireEvent.click(button());
    expect($('#user-activities-view-picker-columns')).toBeNull();
  });

  it('gives the cards the filters and the sort of the view', async () => {
    mocks.prefs = { activitiesDashboardViewMode: 'cards' };
    await open('', { start: 'two' });
    expect(mocks.cards).toMatchObject({ filtersReady: true, filters: { ...TWO, sortBy: 'clientName', sortDirection: 'desc' } });
    // The cards would show the names of the assignees, which only the table has a column for.
    expect(mocks.cards.filters).not.toHaveProperty('includeAssigneeNames');
    expect(button().textContent).toBe('View two');
    fireEvent.click(button());
    expect($('#user-activities-view-picker-columns')).toBeNull();
    fireEvent.click(button());

    // "View all" narrows the view for this visit and remembers nothing.
    fireEvent.click($('#view-all-tickets')!);
    await settle();
    expect(mocks.saved.filter(([key]) => key !== 'activitiesDashboardViewMode')).toEqual([]);
    expect(address().toString()).toBe('view=two');
  });

  it('offers a person without the permission only the columns', async () => {
    mocks.prefs = { activitiesTableFilters: LEFT };
    await open('', { mayUse: false });
    expect(loadedFilters()).toEqual([LEFT]);
    expect(button().textContent).toBe('View');
    fireEvent.click(button());
    expect($('#user-activities-view-picker-columns')).not.toBeNull();
    expect($('#user-activities-view-picker-save-as-new-button')).toBeNull();
    fireEvent.click($('#activities-filter-client-ids')!);
    await settle();
    expect(applied()).toBeUndefined();
    expect(mocks.actions.listListViews).not.toHaveBeenCalled();
  });
});

describe('a view that names a deleted tag', () => {
  const tagged = viewOf('tagged', { ticketTags: ['kept', 'gone'], closed: true });
  const KEPT = { types: ['ticket'], isClosed: true, ticketTagIds: ['kept'] };
  const messages = () => vi.mocked(toast).mock.calls.map(([message]) => message);
  const skipped = (name: string) => `Some items in "${name}" no longer exist and were skipped: Ticket tags`;

  it('opens without it, asking about the ids views name, not about the picker lists', async () => {
    await open('', { start: 'tagged', views: [tagged] });

    expect(mocks.lookupTags).toHaveBeenCalledExactlyOnceWith({ ticket: ['kept', 'gone'], project_task: [] });
    expect(loadedFilters().at(-1)).toEqual(KEPT);
    expect(messages()).toEqual([skipped('View tagged')]);
    expect(isDotted()).toBe(false);
  });

  it('offers no save to somebody who may not edit the shared view', async () => {
    const shared = { ...tagged, visibility: 'shared', isOwner: false, canEdit: false };
    await open('?view=tagged', { views: [shared] });

    expect(loadedFilters().at(-1)).toEqual(KEPT);
    expect(messages()).toEqual([skipped('View tagged')]);
    fireEvent.click(button());
    await waitFor(() => expect($('#user-activities-view-picker-save-as-new-button')).not.toBeNull());
    expect($('#user-activities-view-picker-save-changes-button')).toBeNull();
    expect(mocks.actions.updateListView).not.toHaveBeenCalled();
  });

  it('says it once when the remembered filters name it too', async () => {
    mocks.prefs = {
      activitiesTableFilters: { types: ['ticket'], isClosed: true, ticketTagIds: ['kept', 'gone'] },
      activitiesAppliedListView: { viewId: 'tagged', changed: false },
    };
    await open('', { views: [tagged] });

    expect(loadedFilters().at(-1)).toEqual(KEPT);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain('skipped: Ticket tags');
    expect(remembered()).toEqual(KEPT);

    await pick('#user-activities-view-picker-apply-default-view-button');
    await pick('#user-activities-view-picker-apply-mine-view-button[data-view-id="tagged"]');
    // Asked for again, it is said again.
    expect(messages()).toHaveLength(2);
  });

  it('keeps the link\'s own changes on top of the view', async () => {
    await open('?view=tagged&clientIds=c1', { views: [tagged] });

    expect(loadedFilters().at(-1)).toEqual({ ...KEPT, clientIds: ['c1'] });
    expect(messages()).toEqual([skipped('View tagged')]);
    expect(address().get('clientIds')).toBe('c1');
  });

  it('leaves the tags a link states itself', async () => {
    await open('?ticketTags=gone');

    expect(loadedFilters().at(-1)).toEqual({ types: DEFAULT_TABLE_TYPES, isClosed: false, ticketTagIds: ['gone'] });
    expect(messages()).toEqual([]);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('lookup failed'))],
    ['is refused', async () => ({ permissionError: 'no' })],
  ])('keeps every id when the check %s', async (_name, answer) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.lookupTags.mockImplementation(answer);
    await open('', { start: 'tagged', views: [tagged] });

    expect(loadedFilters().at(-1)).toEqual({ ...KEPT, ticketTagIds: ['kept', 'gone'] });
    expect(messages()).toEqual([]);
    errorLog.mockRestore();
  });
});

describe('accounting-exceptions deep link bypasses saved filters and default views', () => {
  it('loads the exact scoped workflow tasks immediately without touching saved preferences, and clearing restores the saved view', async () => {
    mocks.prefs = {
      activitiesDashboardViewMode: 'cards',
      activitiesListViewMode: 'grouped',
      activitiesTableFilters: {
        types: [ActivityType.TICKET],
        clientIds: ['c1'],
        isClosed: true,
        search: 'unrelated',
      },
      activitiesAppliedListView: { viewId: 'two', changed: false },
    };

    await open('?scope=accounting-exceptions&provider=quickbooks_online&realm=r1', { start: 'two' });

    expect($('#flat-table')).toBeTruthy();
    expect($('#all-activities-table-section-accounting-exceptions-banner')).toBeTruthy();
    expect(loadedFilters()).toEqual([
      {
        types: [ActivityType.WORKFLOW_TASK],
        isClosed: false,
        taskScope: 'accounting_exceptions',
        accountingProvider: 'quickbooks_online',
        accountingRealm: 'r1',
      },
    ]);
    // Saved preferences must remain completely untouched.
    expect(savedOf('activitiesTableFilters')).toEqual([]);
    expect(savedOf('activitiesAppliedListView')).toEqual([]);
    expect(savedOf('activitiesDashboardViewMode')).toEqual([]);
    expect(savedOf('activitiesListViewMode')).toEqual([]);

    // Clearing the accounting-exception scope restores the user's saved view/filters.
    fireEvent.click($('#all-activities-table-section-clear-accounting-exception-scope')!);
    await settle();

    expect(savedOf('activitiesTableFilters')).toEqual([]);
    expect(savedOf('activitiesAppliedListView')).toEqual([]);
    expect(savedOf('activitiesDashboardViewMode')).toEqual([]);
  });
});
