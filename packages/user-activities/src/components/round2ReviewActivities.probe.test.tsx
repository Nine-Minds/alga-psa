/* @vitest-environment jsdom */
/**
 * Deep link `?activity=<type>:<id>` handling in ActivitiesDataTableSection:
 *  - forces grouped mode for this visit only (no preference is ever written),
 *  - waits for activities / saved filters / my groups before resolving,
 *  - hands the key to the grouped view only when the item is in the loaded set,
 *  - otherwise shows a "not in your current view" alert (with Clear filters) and consumes the param,
 *  - Clear filters retries without writing saved filters.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DataTable } from '@alga-psa/ui/components/DataTable';

const mocks = vi.hoisted(() => ({
  fetchActivities: vi.fn(),
  flatProps: null as any,
  setListViewMode: vi.fn(),
  setSavedFilters: vi.fn(),
  getActivities: vi.fn(),
  myGroups: { groups: [] as any[], status: 'ready', refresh: vi.fn(async () => []) } as any,
  groupedProps: null as any,
  prefs: { filtersLoaded: true },
}));

// Stable `t`, like the real hook: the section's loader depends on it.
const stableT = (k: string, o: any) => o?.defaultValue ?? k;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: stableT }),
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: (key: string, opts: any) => {
    if (key === 'activitiesListViewMode') {
      return { value: 'flat', setValue: mocks.setListViewMode, hasLoadedInitial: true };
    }
    if (key === 'activitiesTableFilters') {
      return { value: opts.defaultValue, setValue: mocks.setSavedFilters, hasLoadedInitial: mocks.prefs.filtersLoaded };
    }
    return { value: opts.defaultValue, setValue: vi.fn(), hasLoadedInitial: true };
  },
}));
vi.mock('../hooks/useActivitiesCache', () => ({
  useActivitiesCache: () => ({
    getActivities: mocks.getActivities,
    invalidateCache: vi.fn(),
    isLoading: false,
    isInitialLoad: false,
  }),
}));
vi.mock('./MyActivityGroupsProvider', () => ({ useMyActivityGroups: () => mocks.myGroups }));
vi.mock('./ActivityDrawerProvider', () => ({ useActivityDrawer: () => ({ openActivityDrawer: vi.fn() }) }));
vi.mock('@alga-psa/ui/context', () => ({
  useActivityCrossFeature: () => ({
    getAllClients: async () => [],
    getProjectsWithPhases: async () => [],
  }),
}));
vi.mock('@alga-psa/user-activities/actions', () => ({
  fetchActivities: (...args:any[])=>mocks.fetchActivities(...args),
  getUserActivityGroups: vi.fn(async () => []),
  createAdHocActivity: vi.fn(),
  getActivityViewableUsers: vi.fn(async () => ({ canViewOthers: false, users: [] })),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/reference-data/actions', () => ({
  getAllPriorities: vi.fn(async () => []),
  getStatuses: vi.fn(async () => []),
  getAllBoards: vi.fn(async () => []),
}));
vi.mock('@alga-psa/tags/actions', () => ({
  findAllTagsByType: vi.fn(async () => []),
  isTagActionError: () => false,
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ isActionPermissionError: () => false }));
vi.mock('./userActivitiesPrint.css', () => ({}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <h2>{children}</h2>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...p }: any) => <button {...p}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, id }: any) => <div id={id} role="alert">{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }) }));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({ selectedColumns: [], toggleColumn: vi.fn(), columns: [], selectedKeys: [], setSelectedKeys: vi.fn(), resetColumns: vi.fn() }),
}));
vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({ ShareActionsMenu: () => null }));
vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({ default: () => <div data-testid="view-switcher" /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (p: any) => <input {...p} /> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: ({ children }: any) => <label>{children}</label> }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('./ActivitiesDataTable', () => ({
  ActivitiesDataTable: (props: any) => {
    mocks.flatProps = props;
    return (
      <div data-testid="flat-table">
        <DataTable
          id="activities-paging-test"
          data={props.activities}
          columns={[{ title: 'Activity', dataIndex: 'title' }]}
          currentPage={props.currentPage}
          pageSize={props.pageSize}
          totalItems={props.totalItems}
          onPageChange={props.onPageChange}
          onItemsPerPageChange={props.onItemsPerPageChange}
          persistPageSize={false}
        />
        <button onClick={() => props.onPageChange(2)}>Next table page</button>
        <button onClick={() => props.onPageChange(201)}>Last table page</button>
      </div>
    );
  },
}));
vi.mock('./GroupedActivitiesView', () => ({
  GroupedActivitiesView: (props: any) => {
    mocks.groupedProps = props;
    return <div data-testid="grouped-view" data-focus={props.focusActivityKey ?? ''} />;
  },
}));
vi.mock('./PrintableActivitiesView', () => ({ PrintableActivitiesView: () => null }));
vi.mock('./filters/ActivitiesTableFilters', () => ({ ActivitiesTableFilters: () => null }));
vi.mock('./ActivitiesTableSkeleton', () => ({ ActivitiesTableSkeleton: () => <div data-testid="skeleton" /> }));

import { ActivitiesDataTableSection } from './ActivitiesDataTableSection';

const activity = (type: string, id: string) => ({ type, id, title: id, status: 'open', priority: 'low' } as any);

beforeEach(() => {
  mocks.setListViewMode.mockReset();
  mocks.setSavedFilters.mockReset();
  mocks.groupedProps = null;
  mocks.prefs.filtersLoaded = true;
  mocks.myGroups = { groups: [], status: 'ready', refresh: vi.fn(async () => []) };
  mocks.getActivities.mockReset().mockResolvedValue({ activities: [activity('ticket', 't1'), activity('projectTask', 'p1')], totalCount: 2 });
});
afterEach(cleanup);

describe('round two independent Activities consumer checks',()=>{
  const item=(i:number)=>({...activity('schedule',`appointment-${i}`),workItemType:'ticket',isRecurring:false});
  function setup(){
    mocks.fetchActivities.mockReset();
    mocks.getActivities.mockResolvedValue({activities:Array.from({length:10},(_,i)=>item(i)),totalCount:2000,scheduleHasMore:true,scheduleSourceComplete:false,adHocSourceComplete:true});
    const state={filters:{types:['schedule']},targetUserId:'',isReady:true,setFilters:vi.fn(),setTargetUserId:vi.fn(),setOverrideFilters:vi.fn()} as any;
    return state;
  }
  const base=()=>({activities:Array.from({length:2000},(_,i)=>item(i)),totalCount:2000,scheduleHasMore:true,scheduleContinuation:'next-schedule',scheduleSourceComplete:false,adHocSourceComplete:true});
  it('round2: flat table keeps ten-row pages distinct through continuation and sorting',async()=>{
    const state=setup();
    mocks.getActivities.mockImplementation(async(filters:any)=>filters.sortBy==='title'
      ? {activities:Array.from({length:10},(_,i)=>item(1999-i)),totalCount:2000,scheduleHasMore:true,scheduleSourceComplete:false,adHocSourceComplete:true}
      : {activities:[item(0)],totalCount:2000,scheduleHasMore:true,scheduleSourceComplete:false,adHocSourceComplete:true});
    mocks.fetchActivities.mockResolvedValueOnce(base()).mockResolvedValueOnce({activities:[item(2000)],totalCount:2001,scheduleHasMore:false,scheduleContinuation:null,scheduleSourceComplete:true,adHocSourceComplete:true});
    render(<ActivitiesDataTableSection filterState={state} filterOptions={{} as any}/>);
    await screen.findByTestId('flat-table');
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(mocks.fetchActivities).toHaveBeenCalledTimes(1));
    await act(async()=>{await Promise.resolve();});
    expect(mocks.flatProps.activities).toHaveLength(10);
    fireEvent.click(screen.getByRole('button',{name:'Next table page'}));
    await waitFor(()=>expect(mocks.flatProps.currentPage).toBe(2));
    expect(mocks.flatProps.activities[0].id).toBe('appointment-10');
    expect(mocks.flatProps.activities).toHaveLength(10);
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(mocks.fetchActivities).toHaveBeenCalledTimes(2));
    expect(mocks.flatProps.activities.map((a:any)=>a.id)).toEqual(Array.from({length:10},(_,i)=>`appointment-${i+10}`));
    await act(async()=>mocks.flatProps.onSortChange('title','desc'));
    await waitFor(()=>expect(mocks.getActivities.mock.calls.some((call:any[])=>call[0].sortBy==='title')).toBe(true));
    expect(mocks.flatProps.activities).toHaveLength(10);
    expect(mocks.flatProps.activities[0].id).toBe('appointment-1999');
  });
  it('round2: Refresh and mutation invalidation refetch fresh data and reject an obsolete continuation',async()=>{
    const state=setup();let complete:((r:any)=>void)|undefined;
    mocks.fetchActivities.mockResolvedValueOnce(base()).mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}));
    render(<ActivitiesDataTableSection filterState={state} filterOptions={{} as any}/>);
    await screen.findByTestId('flat-table');
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(mocks.fetchActivities).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(complete).toBeTypeOf('function'));
    const updated={...item(99),title:'Updated after refresh'};
    mocks.getActivities.mockResolvedValue({activities:[updated],totalCount:1});
    fireEvent.click(screen.getByRole('button',{name:'Refresh'}));
    await waitFor(()=>expect(mocks.flatProps.activities.map((a:any)=>a.title)).toEqual(['Updated after refresh']));
    await act(async()=>complete!({activities:[item(2001)],totalCount:2001,scheduleHasMore:false,scheduleContinuation:null,adHocHasMore:false}));
    expect(mocks.flatProps.activities.map((a:any)=>a.id)).toEqual(['appointment-99']);
    mocks.getActivities.mockResolvedValue({activities:[],totalCount:0});
    await act(async()=>mocks.flatProps.onActionComplete());
    await waitFor(()=>expect(mocks.getActivities).toHaveBeenCalledTimes(3));
    await waitFor(()=>expect(screen.getByText('No activities found')).toBeTruthy());
  });
  it('round2: table page navigation does not leave stale continuation loading stuck',async()=>{
    const state=setup();let complete:((r:any)=>void)|undefined;
    mocks.fetchActivities.mockResolvedValueOnce(base()).mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}))
      .mockResolvedValueOnce({activities:[item(2002)],totalCount:2002,scheduleHasMore:false,scheduleContinuation:null,adHocHasMore:false});
    render(<ActivitiesDataTableSection filterState={state} filterOptions={{} as any}/>);
    await screen.findByTestId('flat-table');
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(mocks.fetchActivities).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(complete).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button',{name:'Next table page'}));
    await waitFor(()=>expect(mocks.flatProps.currentPage).toBe(2));
    await act(async()=>complete!({activities:[item(2001)],totalCount:2001,scheduleHasMore:true,scheduleContinuation:'next-schedule-2',adHocHasMore:false}));
    expect((document.getElementById('activities-data-table-section-load-more-schedule') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(mocks.fetchActivities).toHaveBeenCalledTimes(3));
    expect(mocks.fetchActivities.mock.calls[2][0].scheduleContinuation).toBe('next-schedule-2');
  });
  it('round2: completing another source page increases the total count by unique appended activities',async()=>{
    const state=setup();mocks.fetchActivities.mockResolvedValueOnce(base()).mockResolvedValueOnce({activities:[item(2000)],totalCount:1,scheduleHasMore:false,scheduleSourceComplete:true,adHocSourceComplete:true});
    render(<ActivitiesDataTableSection filterState={state} filterOptions={{} as any}/>);
    await screen.findByTestId('flat-table');
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(mocks.fetchActivities).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button',{name:'Load more schedule activities'}));
    await waitFor(()=>expect(mocks.fetchActivities).toHaveBeenCalledTimes(2));
    await act(async()=>{await Promise.resolve();});
    expect(mocks.flatProps.totalItems).toBe(2001);
  });
});

describe('ordinary Activities table pagination', () => {
  const item = (index: number) => activity('ticket', `ticket-${index}`);

  function setup() {
    mocks.fetchActivities.mockReset();
    mocks.getActivities.mockImplementation(async (_filters: any, page: number, size: number) => ({
      activities: Array.from({ length: Math.min(size, 35 - (page - 1) * size) }, (_, index) =>
        item((page - 1) * size + index)),
      totalCount: 35,
      scheduleHasMore: false,
      adHocHasMore: false,
    }));
    return {
      filters: { types: ['ticket'] },
      targetUserId: '',
      isReady: true,
      setFilters: vi.fn(),
      setTargetUserId: vi.fn(),
      setOverrideFilters: vi.fn(),
    } as any;
  }

  function renderedTitles() {
    return Array.from(document.querySelectorAll('[data-testid="flat-table"] tbody tr'), row => row.textContent);
  }

  it.each([2, 3, 4])('renders the server-returned rows on page %i', async (page) => {
    render(<ActivitiesDataTableSection filterState={setup()} filterOptions={{} as any} />);
    await screen.findByTestId('flat-table');
    await waitFor(() => expect(renderedTitles()).toHaveLength(10));

    await act(async () => mocks.flatProps.onPageChange(page));

    const count = Math.min(10, 35 - (page - 1) * 10);
    await waitFor(() => expect(renderedTitles()).toEqual(
      Array.from({ length: count }, (_, index) => `ticket-${(page - 1) * 10 + index}`)
    ));
  });

  it('keeps page two visible after refresh, mutation completion, and a page-size change', async () => {
    render(<ActivitiesDataTableSection filterState={setup()} filterOptions={{} as any} />);
    await screen.findByTestId('flat-table');
    await act(async () => mocks.flatProps.onPageChange(2));
    await waitFor(() => expect(renderedTitles()[0]).toBe('ticket-10'));

    const updated = { ...item(10), title: 'Updated ticket' };
    mocks.getActivities.mockResolvedValueOnce({ activities: [updated], totalCount: 35 });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(renderedTitles()).toEqual(['Updated ticket']));

    mocks.getActivities.mockResolvedValueOnce({ activities: [item(11)], totalCount: 34 });
    await act(async () => mocks.flatProps.onActionComplete());
    await waitFor(() => expect(renderedTitles()).toEqual(['ticket-11']));

    await act(async () => mocks.flatProps.onItemsPerPageChange(20));
    await waitFor(() => expect(renderedTitles()).toHaveLength(20));
    await act(async () => mocks.flatProps.onPageChange(2));
    await waitFor(() => expect(renderedTitles()).toEqual(
      Array.from({ length: 15 }, (_, index) => `ticket-${20 + index}`)
    ));
  });
});
