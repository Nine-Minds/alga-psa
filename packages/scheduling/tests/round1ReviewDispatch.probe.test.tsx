/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  getScheduleEntries: vi.fn(),
  checkCurrentUserPermissions: vi.fn(),
  getCurrentUser: vi.fn(),
  session: { data: { user: { id: 'readonly-tech', user_id: 'readonly-tech' } } },
}));

vi.mock('next-auth/react', () => ({ useSession: () => mocks.session }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const translation = { t: (_key: string, options?: any) => options?.defaultValue ?? _key };
  return { useTranslation: () => translation };
});
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ handleError: vi.fn(), getErrorMessage: (error: any) => String(error), isActionMessageError: () => false, isActionPermissionError: () => false }));
vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: vi.fn(async () => true),
  checkCurrentUserPermissions: mocks.checkCurrentUserPermissions,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsersBasic: vi.fn(async () => [{ user_id: 'readonly-tech', first_name: 'Read', last_name: 'Only', is_inactive: false, user_type: 'internal' }]), getCurrentUser: mocks.getCurrentUser }));
vi.mock('@alga-psa/user-composition/hooks', () => ({ useUserPreference: () => ({ value: 'day', setValue: vi.fn(), isLoading: false }) }));
vi.mock('@alga-psa/reference-data/actions', () => ({ getWorkItemStatusOptions: vi.fn(async () => []), isStatusActionError: () => false, statusActionErrorMessage: () => '' }));
vi.mock('@alga-psa/scheduling/actions', () => ({
  searchDispatchWorkItems: vi.fn(async () => ({ items: [], total: 0 })),
  getWorkItemById: vi.fn(async () => null),
  addScheduleEntry: vi.fn(), updateScheduleEntry: vi.fn(), deleteScheduleEntry: vi.fn(),
  getScheduleEntries: mocks.getScheduleEntries,
}));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }) }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <div /> }));
vi.mock('../src/components/technician-dispatch/WorkItemListPanel', () => ({ default: () => <div /> }));
vi.mock('../src/components/technician-dispatch/ScheduleViewPanel', () => ({ default: ({ events, onNavigate }: any) => <div data-testid="dispatch-schedule-view"><span data-testid="dispatch-event-count">{events.length}</span><button onClick={() => onNavigate('next')}>Navigate next</button></div> }));
vi.mock('../src/components/technician-dispatch/WorkItemCard', () => ({ default: () => <div /> }));
vi.mock('../src/components/technician-dispatch/WorkItemDetailsDrawer', () => ({ WorkItemDetailsDrawer: () => null }));
vi.mock('@alga-psa/scheduling/components/schedule/EntryPopup', () => ({ default: () => null }));

import TechnicianDispatchDashboard from '../src/components/technician-dispatch/TechnicianDispatchDashboard';

describe('dispatch behavior for bounded schedule reads', () => {
  beforeEach(() => {
    mocks.getScheduleEntries.mockClear();
    mocks.getCurrentUser.mockResolvedValue({ user_id: 'readonly-tech', roles: [] });
    mocks.checkCurrentUserPermissions.mockResolvedValue([
      { resource: 'technician_dispatch', action: 'read', granted: true },
      { resource: 'technician_dispatch', action: 'update', granted: false },
    ]);
    mocks.getScheduleEntries.mockResolvedValue({ success: true, entries: [], hasMore: true, nextCursor: 'cursor-500' });
  });
  afterEach(cleanup);

  it('exposes a usable continuation action when the bounded page has another page', async () => {
    mocks.getScheduleEntries.mockImplementation(async (_start: Date, _end: Date, _tech?: string[], _calendar?: string[], cursor?: string) =>
      cursor ? { success: true, entries: [{ entry_id: 'next-page', assigned_user_ids: [] }], hasMore: false, nextCursor: null }
        : { success: true, entries: [], hasMore: true, nextCursor: 'cursor-500' });
    render(<TechnicianDispatchDashboard />);
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(mocks.getScheduleEntries.mock.calls.some(call => call[4] === 'cursor-500')).toBe(true));
  });

  it('displays all 501 eligible appointments exactly once through repeated bounded-page requests', async () => {
    const entries = Array.from({ length: 501 }, (_, index) => ({ entry_id: `appointment-${index}`, assigned_user_ids: ['readonly-tech'] }));
    mocks.getScheduleEntries.mockImplementation(async (_start: Date, _end: Date, _tech?: string[], _calendar?: string[], cursor?: string) => cursor
      ? cursor === 'cursor-500'
        ? { success: true, entries: [entries[499], entries[500]], hasMore: false, nextCursor: null }
        : { success: true, entries: [], hasMore: false, nextCursor: null }
      : { success: true, entries: entries.slice(0, 500), hasMore: true, nextCursor: 'cursor-500' });
    render(<TechnicianDispatchDashboard />);
    await waitFor(() => expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('500'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('501'));
    expect(mocks.getScheduleEntries.mock.calls.some(call => call[4] === 'cursor-500')).toBe(true);
    expect(mocks.getScheduleEntries.mock.calls.filter(call => call[4] !== undefined)).toHaveLength(1);
  });

  it('discards delayed initial-page responses after date navigation', async () => {
    const pending: Array<(value: any) => void> = [];
    mocks.getScheduleEntries.mockImplementation((start: Date) => start.getDate() === new Date().getDate()
      ? new Promise(resolve => pending.push(resolve))
      : Promise.resolve({ success: true, entries: [{ entry_id: 'new-date', assigned_user_ids: ['readonly-tech'] }], hasMore: false }));
    render(<TechnicianDispatchDashboard />);
    await waitFor(() => expect(pending.length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Navigate next' }));
    await waitFor(() => expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('1'));
    pending.forEach(resolve => resolve({ success: true, entries: [{ entry_id: 'stale-date', assigned_user_ids: ['readonly-tech'] }], hasMore: false }));
    await waitFor(() => expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('1'));
  });

  it('discards delayed continuation responses after date navigation', async () => {
    let resolveContinuation: ((value: any) => void) | undefined;
    mocks.getScheduleEntries.mockImplementation(async (_start: Date, _end: Date, _tech?: string[], _calendar?: string[], cursor?: string) => cursor
      ? new Promise(resolve => { resolveContinuation = resolve; })
      : { success: true, entries: [{ entry_id: 'current-date', assigned_user_ids: ['readonly-tech'] }], hasMore: true, nextCursor: 'cursor-500' });
    render(<TechnicianDispatchDashboard />);
    await waitFor(() => expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('1'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(resolveContinuation).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: 'Navigate next' }));
    await waitFor(() => expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('1'));
    resolveContinuation?.({ success: true, entries: [{ entry_id: 'stale-continuation', assigned_user_ids: ['readonly-tech'] }], hasMore: false });
    await waitFor(() => expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('1'));
  });

  it('clears the continuation action for a complete page', async () => {
    mocks.getScheduleEntries.mockResolvedValueOnce({ success: true, entries: [], hasMore: false, nextCursor: null });
    const { rerender } = render(<TechnicianDispatchDashboard />);
    await waitFor(() => expect(mocks.getScheduleEntries).toHaveBeenCalled());
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('reports a rejected schedule read without exposing provider details', async () => {
    mocks.getScheduleEntries.mockResolvedValue({ success: false, error: 'Schedule results exceeded the work limit.' });
    render(<TechnicianDispatchDashboard />);
    await waitFor(() => expect(document.body.textContent).toContain('Failed to fetch schedule entries'));
    expect(document.body.textContent).not.toContain('work limit');
  });
});


it('review: navigation while continuation is pending leaves the new date resumable',async()=>{
  let complete: ((value:any)=>void)|undefined;
  let continuationCalls = 0;
  mocks.getCurrentUser.mockResolvedValue({user_id:'readonly-tech',roles:[]});
  mocks.checkCurrentUserPermissions.mockResolvedValue([{resource:'technician_dispatch',action:'read',granted:true},{resource:'technician_dispatch',action:'update',granted:false}]);
  mocks.getScheduleEntries.mockImplementation(async (_start:Date,_end:Date,_tech?:string[],_calendar?:string[],cursor?:string)=>cursor
    ? ++continuationCalls === 1
      ? new Promise(resolve=>{complete=resolve;})
      : {success:true,entries:[{entry_id:'new-date-page',assigned_user_ids:['readonly-tech']}],hasMore:false,nextCursor:null}
    : {success:true,entries:[{entry_id:'current',assigned_user_ids:['readonly-tech']}],hasMore:true,nextCursor:'cursor-500'});
  render(<TechnicianDispatchDashboard/>);
  await screen.findByRole('button',{name:'Load more'});
  fireEvent.click(screen.getByRole('button',{name:'Load more'}));
  await waitFor(()=>expect(complete).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button',{name:'Navigate next'}));
  await waitFor(()=>expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('1'));
  await act(async()=>complete!({success:true,entries:[],hasMore:false}));
  expect((document.getElementById('dispatch-load-more-schedule') as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button',{name:'Load more'}));
  await waitFor(()=>expect(screen.getByTestId('dispatch-event-count')).toHaveTextContent('2'));
  expect(continuationCalls).toBe(2);
  cleanup();
});
