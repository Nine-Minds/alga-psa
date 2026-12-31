/**
 * @vitest-environment jsdom
 */
// Exercise the existing feature behavior with the release flag enabled.
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

import React from 'react';
import toast from 'react-hot-toast';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ScheduleCalendar from '../src/components/schedule/ScheduleCalendar';
import SchedulePage from '../src/components/schedule/SchedulePage';
import { parseScheduleEntryUrl, writeScheduleEntryUrl } from '../src/lib/scheduleEntryUrl';

/**
 * Behavioral coverage of ScheduleCalendar's side of the Teams-meeting refresh
 * wiring: the real ScheduleCalendar renders the real EntryPopup, the calendar
 * grid is stubbed down to clickable event buttons, and every entry the fake
 * server hands out is a fresh object — the calendar's fetched events can only
 * reflect post-link state if ScheduleCalendar actually refetches after
 * onTeamsMeetingCreated fires. The refresh must happen through the fetch
 * action, never through the save path: onSave issues another update from the
 * stale selected event, which clobbers rewritten notes and is unsafe for
 * virtual occurrences that no longer exist server-side.
 */

const {
  getScheduleEntries,
  getScheduleEntryById,
  addScheduleEntry,
  updateScheduleEntry,
  deleteScheduleEntry,
  getAppointmentRequestById,
  getTeamsMeetingCapability,
  getScheduleEntryTeamsMeeting,
  scheduleTeamsMeeting,
  getWorkItemById,
  approveAppointmentRequest,
  declineAppointmentRequest,
  getCurrentUser,
  getCurrentUserPermissions,
  getUserAvatarUrlsBatchAction,
  getShareableUsers,
} = vi.hoisted(() => ({
  getScheduleEntries: vi.fn(),
  getScheduleEntryById: vi.fn(),
  addScheduleEntry: vi.fn(),
  updateScheduleEntry: vi.fn(),
  deleteScheduleEntry: vi.fn(),
  getAppointmentRequestById: vi.fn(),
  getTeamsMeetingCapability: vi.fn(),
  getScheduleEntryTeamsMeeting: vi.fn(),
  scheduleTeamsMeeting: vi.fn(),
  getWorkItemById: vi.fn(),
  approveAppointmentRequest: vi.fn(),
  declineAppointmentRequest: vi.fn(),
  getCurrentUser: vi.fn(),
  getCurrentUserPermissions: vi.fn(),
  getUserAvatarUrlsBatchAction: vi.fn(),
  getShareableUsers: vi.fn(),
}));

vi.mock('@alga-psa/scheduling/actions', () => ({
  // Shared calendars: the viewer sees every calendar (user_schedule:update).
  getCalendarsVisibleToMe: vi.fn(async () => ({
    success: true,
    data: {
      viewerUserId: 'tech-1',
      canViewAll: true,
      me: {
        key: 'tech-1', calendar_type: 'personal', calendar_id: null, owner_user_id: 'tech-1',
        name: 'Tess Tech', color: '#2563eb', access_level: 'edit',
      },
      people: [],
      groups: [],
    },
  })),
  getMyCalendarShares: vi.fn(async () => ({ success: true, data: [] })),
  setMyCalendarShares: vi.fn(async () => ({ success: true, data: [] })),
  getShareableTeams: vi.fn(async () => ({ success: true, data: [] })),
  getAppointmentRequests: vi.fn(async () => ({ success: true, data: [] })),
  getAvailabilitySettingsAccess: vi.fn(async () => ({ success: true, data: {} })),
  getShareableUsers,
  createGroupCalendar: vi.fn(),
  updateGroupCalendar: vi.fn(),
  getGroupCalendarShares: vi.fn(async () => ({ success: true, data: [] })),
  setGroupCalendarShares: vi.fn(),
  archiveGroupCalendar: vi.fn(),
  restoreGroupCalendar: vi.fn(),
  getScheduleEntries,
  getScheduleEntryById,
  addScheduleEntry,
  updateScheduleEntry,
  deleteScheduleEntry,
  getAppointmentRequestById,
  getTeamsMeetingCapability,
  getScheduleEntryTeamsMeeting,
  scheduleTeamsMeeting,
  getWorkItemById,
  approveAppointmentRequest,
  declineAppointmentRequest,
}));

const preferenceActions = vi.hoisted(() => ({
  getUserPreference: vi.fn(),
  setUserPreference: vi.fn(),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  ...preferenceActions,
  getCurrentUser,
  getCurrentUserPermissions,
  getUserAvatarUrlsBatchAction,
}));

vi.mock('@alga-psa/user-composition/hooks', async () => {
  // Stable references: ScheduleCalendar feeds hook results into memo/effect
  // dependency chains (fetchEvents depends on them transitively), so a mock
  // returning fresh objects per render would refetch in an infinite loop.
  const usersResult = {
    users: [
      { user_id: 'tech-1', first_name: 'Tess', last_name: 'Tech', is_inactive: false },
    ],
    loading: false,
    error: null,
  };
  return {
    useUsers: () => usersResult,
    useUserPreference: (await import('../../user-composition/src/hooks/useUserPreference')).useUserPreference,
  };
});

// The calendar grid itself is not under test: stand it in with one button per
// event, wired to the real onSelectEvent, so clicking an event opens the real
// EntryPopup through ScheduleCalendar's own handleSelectEvent.
const calendarSurface = vi.hoisted(() => ({ props: null as any }));
vi.mock('next/dynamic', () => ({
  default: () => (props: any) => {
    calendarSurface.props = props;
    return (
    <div>
      {props.events.map((ev: any) => (
        <button
          key={ev.entry_id}
          type="button"
          data-testid={`calendar-event-${ev.entry_id}`}
          onClick={(event) => props.onSelectEvent(ev, event)}
        >
          {ev.title}
        </button>
      ))}
    </div>
  ); },
}));

vi.mock('react-big-calendar', () => ({
  momentLocalizer: () => ({}),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Stable references: fetchEvents lists `t` in its dependency array — a
  // fresh `t` per render would re-run the fetch effect in an infinite loop.
  const translation = {
    t: (key: string, options?: string | Record<string, any>) => {
      if (typeof options === 'string') return options;
      const template = options?.defaultValue ?? key;
      return template.replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) =>
        String(options?.[name] ?? ''),
      );
    },
  };
  const formatters = {
    formatDate: (value: Date | string) =>
      new Date(value).toISOString().slice(11, 16),
  };
  return {
    useTranslation: () => translation,
    useFormatters: () => formatters,
  };
});

vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: vi.fn(),
  getErrorMessage: (value: unknown) => String(value),
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }),
  DeleteEntityDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ children, footer, isOpen, onClose }: any) => isOpen ? (
    <div>
      {children}
      {footer}
      <button type="button" aria-label="Close" onClick={onClose} />
    </div>
  ) : null,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  // The real Button defaults type to 'button'; without that, every mocked
  // button inside the form (Cancel included) would submit it.
  Button: ({ children, onClick, type = 'button', ...props }: any) => (
    <button type={type} onClick={onClick} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: (props: any) => <input type="date" {...props} />,
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: (props: any) => <textarea {...props} />,
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, checked, onCheckedChange, label }: any) => (
    <label htmlFor={id}>
      {label}
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({
  SwitchWithLabel: () => null,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: any) => <>{children}</>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options = [], value, onValueChange }: any) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  // Expose the option set so a test can prove ScheduleCalendar fed the popup
  // the gated getShareableUsers list rather than useUsers/displayedTechnicians.
  default: ({ value, users, placeholder = 'Not assigned' }: any) => {
    const current = (users ?? []).find((user: any) => user.user_id === value);
    const name = (user: any) => `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim();
    return (
      <div data-testid="user-picker">
        <span data-testid="user-picker-value">{current ? name(current) : placeholder}</span>
        <ul data-testid="user-picker-options">
          {(users ?? []).map((user: any) => (
            <li key={user.user_id} data-testid={`user-option-${user.user_id}`}>
              {name(user)}
            </li>
          ))}
        </ul>
      </div>
    );
  },
}));

vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({
  DateTimePicker: ({ id, value, onChange, disabled }: any) => (
    <input
      id={id}
      data-testid={id}
      type="text"
      disabled={disabled}
      value={value ? new Date(value).toISOString() : ''}
      onChange={(event) => onChange(new Date(event.target.value))}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children }: any) => <label>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/Spinner', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/skeletons/CalendarSkeleton', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }),
}));

vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: () => ({
    selectedColumnKeys: [],
    selectedColumns: [],
    setSelectedColumnKeys: vi.fn(),
    resetSelectedColumnKeys: vi.fn(),
  }),
}));

vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({
  ShareActionsMenu: () => null,
}));

vi.mock('@alga-psa/ui/components/PrintableTable', () => ({
  PrintableTable: () => null,
}));

vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({
  preCheckDeletion: vi.fn(),
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/WorkItemDrawer', () => ({
  WorkItemDrawer: () => null,
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/AddWorkItemDialog', () => ({
  AddWorkItemDialog: () => null,
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/SelectedWorkItem', () => ({
  default: () => null,
}));

vi.mock('../src/components/schedule/CalendarStyleProvider', () => ({
  CalendarStyleProvider: () => null,
}));

vi.mock('../src/components/schedule/TechnicianSidebar', () => ({
  default: (props: any) => <button data-testid="test-calendar-filter" onClick={() => props.onSetFocus('tech-2')}>Filter</button>,
}));

vi.mock('../src/components/schedule/WeeklyScheduleEvent', () => ({
  default: () => null,
}));
vi.mock('../src/components/schedule/AppointmentRequestsPanel', () => ({ default: () => null }));
vi.mock('../src/components/schedule/AvailabilitySettings', () => ({ default: () => null }));

// Like Next.js, search params follow native history calls.
vi.mock('next/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  const listeners = new Set<() => void>();
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = window.history[method].bind(window.history);
    window.history[method] = (...args) => { original(...args); listeners.forEach(notify => notify()); };
  }
  const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
  // A router navigation commits its URL only after a server round trip.
  const router = { push: vi.fn(), replace: vi.fn() };
  return {
    useRouter: () => router,
    usePathname: () => '/msp/schedule',
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, () => window.location.search)),
  };
});

const JOIN_URL = 'https://teams.example.test/join/abc';

const baseEntry = (overrides: Record<string, any>) => ({
  title: 'Kickoff',
  scheduled_start: '2026-09-04T14:00:00.000Z',
  scheduled_end: '2026-09-04T15:00:00.000Z',
  notes: 'Agenda',
  created_at: '2026-09-01T00:00:00.000Z',
  updated_at: '2026-09-01T00:00:00.000Z',
  work_item_id: null,
  status: 'scheduled',
  work_item_type: 'ad_hoc',
  assigned_user_ids: ['tech-1'],
  is_private: false,
  is_recurring: false,
  ...overrides,
});

// The fake server. Every fetch hands out fresh copies of fresh objects and
// scheduleTeamsMeeting REPLACES entries rather than mutating them in place, so
// the calendar's events state cannot see post-link data through shared object
// references — only an actual refetch surfaces it.
let serverEvents: any[] = [];
let serverMeetings: Record<string, { meeting_id: string; join_url: string }> = {};

const openEntry = (entryId: string) =>
  fireEvent.click(screen.getByTestId(`calendar-event-${entryId}`));

const closePopup = () =>
  fireEvent.click(document.getElementById('cancel-entry-btn') as HTMLButtonElement);

const clickSave = () =>
  fireEvent.click(document.getElementById('save-entry-btn') as HTMLButtonElement);

// The grid mounts only after the user and permissions load, which can finish
// after the first entry fetch. Wait for it before driving its handlers.
const calendarMounted = () => waitFor(() => expect(calendarSurface.props).not.toBeNull());

const notesField = () => document.getElementById('notes') as HTMLTextAreaElement;

describe('ScheduleCalendar refreshes its events after a Teams meeting is created', () => {
  beforeEach(() => {
    // Never let a test drive the unmounted calendar of the previous one.
    calendarSurface.props = null;
    window.localStorage.clear();
    preferenceActions.getUserPreference.mockReset().mockResolvedValue(null);
    preferenceActions.setUserPreference.mockReset().mockResolvedValue(undefined);
    serverEvents = [];
    serverMeetings = {};
    getCurrentUser.mockResolvedValue({ user_id: 'tech-1' });
    getCurrentUserPermissions.mockResolvedValue(['user_schedule:update', 'user_schedule:read:all']);
    getScheduleEntries.mockImplementation(async () => ({
      success: true,
      entries: serverEvents.map((ev) => ({ ...ev })),
    }));
    getScheduleEntryById.mockResolvedValue(null);
    updateScheduleEntry.mockImplementation(async (entryId: string, data: any) => {
      const index = serverEvents.findIndex((ev) => ev.entry_id === entryId);
      if (index >= 0) {
        serverEvents[index] = { ...serverEvents[index], ...data, entry_id: entryId };
      }
      return { success: true, entry: { ...data, entry_id: entryId } };
    });
    getTeamsMeetingCapability.mockResolvedValue({ available: true });
    getAppointmentRequestById.mockResolvedValue({ success: false });
    getWorkItemById.mockResolvedValue(null);
    getUserAvatarUrlsBatchAction.mockResolvedValue({});
    getShareableUsers.mockResolvedValue({ success: true, data: [] });
    getScheduleEntryTeamsMeeting.mockImplementation(async (entryId: string) => ({
      success: true,
      data: serverMeetings[entryId] ?? null,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('continues an empty authorization-filtered page with the same calendar filters and cursor', async () => {
    getScheduleEntries
      .mockResolvedValueOnce({ success: true, entries: [], hasMore: true, nextCursor: 'cursor-500' })
      .mockResolvedValueOnce({ success: true, entries: [], hasMore: false, nextCursor: null });
    render(<ScheduleCalendar />);
    const loadMore = await screen.findByRole('button', { name: 'Load more schedules' });
    fireEvent.click(loadMore);
    await waitFor(() => expect(getScheduleEntries).toHaveBeenCalledTimes(2));
    expect(getScheduleEntries.mock.calls[1].slice(0, 4)).toEqual(getScheduleEntries.mock.calls[0].slice(0, 4));
    expect(getScheduleEntries.mock.calls[1][4]).toBe('cursor-500');
    expect(screen.queryByRole('button', { name: 'Load more schedules' })).toBeNull();
  });


  it('waits for an out-of-week drop to persist and refresh before resolving', async () => {
    const entry = baseEntry({ entry_id: 'outside-week' });
    serverEvents = [entry];
    render(<ScheduleCalendar />);
    await screen.findByTestId('calendar-event-outside-week');
    await waitFor(() => expect(calendarSurface.props.view).toBe('week'));
    const dropStart = new Date(calendarSurface.props.date);
    dropStart.setDate(dropStart.getDate() + 21);
    dropStart.setHours(14, 30, 0, 0);
    const dropEnd = new Date(dropStart.getTime() + 3600000);
    await act(async () => {
      await calendarSurface.props.onEventDrop({ event: entry, start: dropStart, end: dropEnd, isAllDay: false });
      expect(updateScheduleEntry).toHaveBeenCalledTimes(1);
      expect(getScheduleEntries).toHaveBeenCalledTimes(2);
    });
  });

  it.each(['save', 'resize', 'drop'] as const)('surfaces a provider warning after a successful local %s without reverting it', async (gesture) => {
    const warning = 'Entry moved, but the Microsoft Teams meeting could not be rescheduled. Please update it manually in Teams.';
    const entry = baseEntry({ entry_id: 'entry-warning', notes: `Join Teams Meeting: ${JOIN_URL}` });
    serverEvents = [entry];
    serverMeetings['entry-warning'] = { meeting_id: 'meeting-warning', join_url: JOIN_URL };
    updateScheduleEntry.mockImplementation(async (entryId, data) => {
      const updated = { ...entry, ...data, entry_id: entryId };
      serverEvents = [updated];
      return { success: true, entry: updated, teamsMeetingWarning: warning };
    });
    render(<ScheduleCalendar />);
    await screen.findByTestId('calendar-event-entry-warning');
    if (gesture === 'save') {
      openEntry('entry-warning');
      await screen.findByRole('button', { name: 'Join Teams meeting' });
      fireEvent.change(screen.getByTestId('scheduled_start'), { target: { value: '2026-09-04T14:30:00.000Z' } });
      clickSave();
    } else {
      const props = calendarSurface.props;
      const args = { event: entry, start: new Date('2026-09-04T14:30:00Z'), end: new Date('2026-09-04T15:30:00Z'), isAllDay: false };
      await act(async () => gesture === 'resize' ? props.onEventResize(args) : props.onEventDrop(args));
    }
    await waitFor(() => expect(toast).toHaveBeenCalledWith(warning, { icon: '⚠️' }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(updateScheduleEntry).toHaveBeenCalledTimes(1);
    expect(new Date(serverEvents[0].scheduled_start).toISOString()).toBe('2026-09-04T14:30:00.000Z');
    openEntry('entry-warning');
    await screen.findByRole('button', { name: 'Join Teams meeting' });
    expect(notesField().value).toContain(JOIN_URL);
    expect((screen.getByTestId('scheduled_start') as HTMLInputElement).value).toBe('2026-09-04T14:30:00.000Z');
  });

  it('rolls back a rejected resize and does not announce its supplied success warning', async () => {
    const entry = baseEntry({ entry_id: 'entry-rejected' });
    serverEvents = [entry];
    updateScheduleEntry.mockResolvedValue({ success: false, error: 'Schedule update rejected', teamsMeetingWarning: 'Do not announce this failed save' });
    render(<ScheduleCalendar />);
    await screen.findByTestId('calendar-event-entry-rejected');
    await act(async () => calendarSurface.props.onEventResize({ event: entry,
      start: new Date('2026-09-04T14:30:00Z'), end: new Date('2026-09-04T15:30:00Z') }));
    expect(updateScheduleEntry).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
    openEntry('entry-rejected');
    await screen.findByRole('button', { name: 'Create Teams meeting' });
    expect((screen.getByTestId('scheduled_start') as HTMLInputElement).value).toBe('2026-09-04T14:00:00.000Z');
  });

  it('supplies local all-day grid dates and persists exclusive UTC dates after resize and drop', async () => {
    const entry = baseEntry({ entry_id: 'all-day-grid', is_all_day: true, scheduled_start: new Date('2026-10-25T00:00:00Z'),
      scheduled_end: new Date('2026-10-26T00:00:00Z') });
    serverEvents = [entry];
    render(<ScheduleCalendar />);
    await screen.findByTestId('calendar-event-all-day-grid');
    const props = calendarSurface.props;
    expect(props.startAccessor(entry)).toEqual(new Date(2026, 9, 25));
    expect(props.endAccessor(entry)).toEqual(new Date(2026, 9, 26));
    expect(props.allDayAccessor(entry)).toBe(true);
    await act(async () => props.onEventResize({ event: entry, start: new Date(2026, 9, 25), end: new Date(2026, 9, 27) }));
    expect(updateScheduleEntry.mock.calls[0][1]).toMatchObject({ scheduled_start: new Date('2026-10-25T00:00:00Z'),
      scheduled_end: new Date('2026-10-27T00:00:00Z') });
    updateScheduleEntry.mockClear();
    await act(async () => props.onEventDrop({ event: entry, start: new Date(2026, 9, 26), end: new Date(2026, 9, 27), isAllDay: true }));
    await waitFor(() => expect(updateScheduleEntry).toHaveBeenCalledTimes(1));
    expect(updateScheduleEntry.mock.calls[0][1]).toMatchObject({ scheduled_start: new Date('2026-10-26T00:00:00Z'),
      scheduled_end: new Date('2026-10-27T00:00:00Z') });
  });

  it('standalone entry: creating a meeting refetches events (not via save) so reopen binds the persisted entry', async () => {
    serverEvents = [baseEntry({ entry_id: 'entry-standalone' })];
    scheduleTeamsMeeting.mockImplementation(async ({ scheduleEntryId }: any) => {
      const entry = serverEvents.find((ev) => ev.entry_id === scheduleEntryId);
      const rewrittenNotes = `${entry.notes}\n\nJoin Teams Meeting: ${JOIN_URL}`;
      serverEvents = serverEvents.map((ev) =>
        ev.entry_id === scheduleEntryId ? { ...ev, notes: rewrittenNotes } : ev,
      );
      serverMeetings[scheduleEntryId] = { meeting_id: 'meeting-1', join_url: JOIN_URL };
      return {
        success: true,
        data: {
          meeting_id: 'meeting-1',
          join_url: JOIN_URL,
          schedule_entry_id: scheduleEntryId,
          schedule_entry_notes: rewrittenNotes,
        },
      };
    });

    render(<ScheduleCalendar />);
    await screen.findByTestId('calendar-event-entry-standalone');
    const fetchesBeforeCreate = getScheduleEntries.mock.calls.length;

    openEntry('entry-standalone');
    fireEvent.click(await screen.findByRole('button', { name: 'Create Teams meeting' }));
    await screen.findByRole('button', { name: 'Join Teams meeting' });

    // ScheduleCalendar answered onTeamsMeetingCreated with a refetch...
    await waitFor(() =>
      expect(getScheduleEntries.mock.calls.length).toBeGreaterThan(fetchesBeforeCreate),
    );
    // ...and never through the save path: no update was issued by the refresh.
    expect(updateScheduleEntry).not.toHaveBeenCalled();
    expect(addScheduleEntry).not.toHaveBeenCalled();

    closePopup();
    openEntry('entry-standalone');

    // The reopened popup binds the refetched entry — persisted notes, Join not
    // Create. The fake server only exposed these via the refetch.
    await screen.findByRole('button', { name: 'Join Teams meeting' });
    expect(screen.queryByRole('button', { name: 'Create Teams meeting' })).toBeNull();
    expect(notesField().value).toContain(JOIN_URL);

    // An explicit Save after reopen persists the join link instead of
    // clobbering it with pre-link notes.
    clickSave();
    await waitFor(() => expect(updateScheduleEntry).toHaveBeenCalledTimes(1));
    const [savedEntryId, savedData] = updateScheduleEntry.mock.calls[0];
    expect(savedEntryId).toBe('entry-standalone');
    expect(savedData.notes).toContain(JOIN_URL);
  });

  it('recurring occurrence: the refetch replaces the dead virtual event with the materialized entry and save targets it', async () => {
    const VIRTUAL_ID = 'master-recurring_1757000000000';
    serverEvents = [
      baseEntry({
        entry_id: VIRTUAL_ID,
        title: 'Standup',
        notes: 'Series notes',
        is_recurring: true,
        original_entry_id: 'master-recurring',
      }),
    ];
    scheduleTeamsMeeting.mockImplementation(async () => {
      // The server materializes the occurrence: the virtual event is no longer
      // generated and a concrete entry carries the meeting.
      const materializedNotes = `Series notes\n\nJoin Teams Meeting: ${JOIN_URL}`;
      serverEvents = [
        baseEntry({
          entry_id: 'entry-materialized',
          title: 'Standup',
          notes: materializedNotes,
          is_recurring: false,
        }),
      ];
      serverMeetings['entry-materialized'] = { meeting_id: 'meeting-2', join_url: JOIN_URL };
      return {
        success: true,
        data: {
          meeting_id: 'meeting-2',
          join_url: JOIN_URL,
          schedule_entry_id: 'entry-materialized',
          schedule_entry_notes: materializedNotes,
        },
      };
    });

    render(<ScheduleCalendar />);
    await screen.findByTestId(`calendar-event-${VIRTUAL_ID}`);

    openEntry(VIRTUAL_ID);
    fireEvent.click(await screen.findByRole('button', { name: 'Create Teams meeting' }));

    // The refetched calendar dropped the stale virtual occurrence and shows
    // the materialized concrete entry instead.
    await waitFor(() =>
      expect(screen.queryByTestId(`calendar-event-${VIRTUAL_ID}`)).toBeNull(),
    );
    screen.getByTestId('calendar-event-entry-materialized');
    // The refresh never went through the save path — nothing tried to update
    // the virtual occurrence that no longer exists server-side.
    expect(updateScheduleEntry).not.toHaveBeenCalled();

    closePopup();
    openEntry('entry-materialized');

    await screen.findByRole('button', { name: 'Join Teams meeting' });
    expect(screen.queryByRole('button', { name: 'Create Teams meeting' })).toBeNull();
    expect(notesField().value).toContain(JOIN_URL);

    // Saving the reopened entry updates the materialized entry, never the
    // virtual id, and keeps the join link.
    clickSave();
    await waitFor(() => expect(updateScheduleEntry).toHaveBeenCalledTimes(1));
    const [savedEntryId, savedData] = updateScheduleEntry.mock.calls[0];
    expect(savedEntryId).toBe('entry-materialized');
    expect(savedData.notes).toContain(JOIN_URL);
    expect(savedData.recurrence_pattern).toBeNull();
  });

  it('loads gated assignee options after the entry popup opens and preserves the draft', async () => {
    const tech = { user_id: 'tech-1', first_name: 'Tess', last_name: 'Tech', user_type: 'internal', is_inactive: false };
    const alice = { user_id: 'alice', first_name: 'Alice', last_name: 'Adams', user_type: 'internal', is_inactive: false };
    serverEvents = [baseEntry({ entry_id: 'entry-assignees' })];
    let resolveUsers!: (result: { success: true; data: typeof tech[] }) => void;
    const usersResponse = new Promise<{ success: true; data: typeof tech[] }>((resolve) => {
      resolveUsers = resolve;
    });
    getShareableUsers.mockReturnValue(usersResponse);

    render(<ScheduleCalendar />);
    await screen.findByTestId('calendar-event-entry-assignees');

    openEntry('entry-assignees');

    expect(await screen.findByTestId('user-picker')).toBeInTheDocument();
    // The stored assignee is passed to the gated action so an inactive or
    // out-of-scope assignee can still resolve to a name.
    expect(getShareableUsers).toHaveBeenCalledWith(['tech-1']);
    // The picker mounts before its options arrive. Keep the request pending
    // explicitly so this coverage cannot depend on React/microtask timing.
    expect(screen.queryByTestId('user-option-alice')).not.toBeInTheDocument();
    fireEvent.change(notesField(), { target: { value: 'Draft while assignees load' } });

    await act(async () => {
      resolveUsers({ success: true, data: [tech, alice] });
      await usersResponse;
    });

    // Alice is not in useUsers() (which only has tech-1); her presence proves the
    // popup is fed the gated list, not the getAllUsers-derived technicians.
    expect(await screen.findByTestId('user-option-alice')).toBeInTheDocument();
    expect(screen.getByTestId('user-picker-value')).toHaveTextContent('Tess Tech');
    expect(notesField().value).toBe('Draft while assignees load');

    clickSave();
    await waitFor(() => expect(updateScheduleEntry).toHaveBeenCalledTimes(1));
    expect(updateScheduleEntry.mock.calls[0]).toEqual([
      'entry-assignees',
      expect.objectContaining({
        assigned_user_ids: ['tech-1'],
        notes: 'Draft while assignees load',
      }),
    ]);
  });
  it.each(['navigation', 'filter', 'refresh'] as const)('discards a pending page after %s changes the query', async (change) => {
    let resolveOldPage!: (value: any) => void;
    const oldPage = new Promise<any>(resolve => { resolveOldPage = resolve; });
    let pageCall = 0;
    getScheduleEntries.mockImplementation(async (...args: any[]) => {
      if (args[4]) return oldPage;
      pageCall++;
      return { success: true, entries: change === 'refresh' ? [baseEntry({ entry_id: 'refresh-trigger', is_recurring: true, recurrence_pattern: { frequency: 'daily', interval: 1, startDate: new Date('2026-09-04') } })] : [], hasMore: pageCall === 1, nextCursor: pageCall === 1 ? 'page-a' : null };
    });
    render(<ScheduleCalendar />);
    const loadMore = await screen.findByRole('button', { name: 'Load more schedules' });
    fireEvent.click(loadMore);
    // A filter update can start its replacement request before React flushes
    // the pending page request. Wait for the cursor request itself rather than
    // relying on the total number of fetches.
    await waitFor(() => expect(getScheduleEntries.mock.calls.some(args => args[4] === 'page-a')).toBe(true));

    if (change === 'navigation') await act(async () => calendarSurface.props.onNavigate(new Date('2026-11-15T00:00:00Z'), calendarSurface.props.view, 'NEXT'));
    else if (change === 'filter') fireEvent.click(screen.getByTestId('test-calendar-filter'));
    else await act(async () => calendarSurface.props.onEventDrop({ event: calendarSurface.props.events[0], start: new Date('2026-09-04T15:00:00Z'), end: new Date('2026-09-04T16:00:00Z') }));

    // An out-of-week drop can read once for navigation and again after its
    // save. Both are replacement reads; neither may admit the pending page.
    await waitFor(() => expect(getScheduleEntries.mock.calls.filter(args => !args[4]).length).toBeGreaterThanOrEqual(2));
    await act(async () => {
      resolveOldPage({ success: true, entries: [baseEntry({ entry_id: 'stale-page-a' })], hasMore: true, nextCursor: 'stale-cursor' });
      await oldPage;
    });
    expect(screen.queryByTestId('calendar-event-stale-page-a')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load more schedules' })).toBeNull();
  });

  it('discards a pending URL selection after navigation changes the date', async () => {
    let resolveSelection!: (value: any) => void;
    const pendingSelection = new Promise<any>(resolve => { resolveSelection = resolve; });
    getScheduleEntryById.mockReturnValue(pendingSelection);
    const selection = {
      entryId: '00000000-0000-4000-8000-000000000123',
      date: '2026-09-04',
      view: 'week' as const,
    };
    const onEntrySelectionChange = vi.fn();
    // Load the user last, so the entry fetch always starts before the grid mounts.
    let resolveUser!: (value: any) => void;
    getCurrentUser.mockReturnValue(new Promise<any>(resolve => { resolveUser = resolve; }));
    render(<ScheduleCalendar entrySelection={selection} onEntrySelectionChange={onEntrySelectionChange} />);
    await waitFor(() => expect(getScheduleEntryById).toHaveBeenCalledWith(selection.entryId, undefined));
    expect(calendarSurface.props).toBeNull();
    resolveUser({ user_id: 'tech-1' });
    await calendarMounted();

    await act(async () => calendarSurface.props.onNavigate(new Date('2026-09-11T00:00:00Z'), calendarSurface.props.view, 'NEXT'));
    expect(onEntrySelectionChange).toHaveBeenCalledWith(null);
    await act(async () => {
      resolveSelection(baseEntry({ entry_id: selection.entryId }));
      await pendingSelection;
    });

    // Keep the old URL props through both navigation and resolution: the
    // parent has not committed the replaceState yet.
    expect(calendarSurface.props.date.toISOString().slice(0, 10)).toBe('2026-09-11');
    expect(document.getElementById('save-entry-btn')).toBeNull();
  });

  it.each(['before', 'after'] as const)('keeps the linked day when saved preferences arrive %s the entry response', async (preferenceOrder) => {
    const selection = {
      entryId: '00000000-0000-4000-8000-000000000306',
      date: '2026-09-04',
      view: 'day' as const,
    };
    let resolvePreference!: (value: string) => void;
    const pendingPreference = new Promise<string>(resolve => { resolvePreference = resolve; });
    preferenceActions.getUserPreference.mockImplementation((_userId: string, key: string) =>
      key === 'defaultScheduleView' ? pendingPreference : Promise.resolve(null));
    let resolveEntry!: (value: any) => void;
    const pendingEntry = new Promise(resolve => { resolveEntry = resolve; });
    getScheduleEntryById.mockReturnValue(pendingEntry);

    render(<ScheduleCalendar entrySelection={selection} onEntrySelectionChange={vi.fn()} />);
    await waitFor(() => expect(getScheduleEntryById).toHaveBeenCalledWith(selection.entryId, undefined));
    await waitFor(() => expect(preferenceActions.getUserPreference).toHaveBeenCalledWith('tech-1', 'defaultScheduleView'));
    await calendarMounted();

    const finishPreference = () => act(async () => { resolvePreference('week'); await pendingPreference; });
    const finishEntry = () => act(async () => {
      resolveEntry(baseEntry({ entry_id: selection.entryId, title: 'Linked day appointment' }));
      await pendingEntry;
    });
    if (preferenceOrder === 'before') {
      await finishPreference();
      await finishEntry();
    } else {
      await finishEntry();
      await finishPreference();
    }

    expect(calendarSurface.props.view).toBe('day');
    expect(calendarSurface.props.date.toISOString().slice(0, 10)).toBe(selection.date);
    await screen.findByDisplayValue('Linked day appointment');
    expect(preferenceActions.setUserPreference).not.toHaveBeenCalled();
  });

  it('uses the saved view when there is no explicit navigation', async () => {
    preferenceActions.getUserPreference.mockImplementation(async (_userId: string, key: string) =>
      key === 'defaultScheduleView' ? 'month' : null);

    render(<ScheduleCalendar />);

    await waitFor(() => expect(calendarSurface.props?.view).toBe('month'));
  });

  it('keeps an explicit view change when the saved preference arrives later', async () => {
    let resolvePreference!: (value: string) => void;
    const pendingPreference = new Promise<string>(resolve => { resolvePreference = resolve; });
    preferenceActions.getUserPreference.mockImplementation((_userId: string, key: string) =>
      key === 'defaultScheduleView' ? pendingPreference : Promise.resolve(null));
    render(<ScheduleCalendar />);
    await waitFor(() => expect(preferenceActions.getUserPreference).toHaveBeenCalledWith('tech-1', 'defaultScheduleView'));
    await calendarMounted();

    act(() => calendarSurface.props.onView('day'));
    await act(async () => { resolvePreference('week'); await pendingPreference; });

    expect(calendarSurface.props.view).toBe('day');
  });

  it.each([
    ['ordinary', { entryId: '00000000-0000-4000-8000-000000000301', date: '2026-09-04', view: 'week' as const }, undefined],
    ['recurring occurrence', { entryId: '00000000-0000-4000-8000-000000000302', occurrenceStart: '2026-09-04T14:00:00.000Z', date: '2026-09-04', view: 'week' as const }, '2026-09-04T14:00:00.000Z'],
  ])('restores a real calendar popup from %s URL state', async (_label, selection, occurrenceStart) => {
    const entryId = selection.entryId;
    const resultEntry = baseEntry({
      entry_id: occurrenceStart ? `${entryId}_${Date.parse(occurrenceStart)}` : entryId,
      ...(occurrenceStart ? { original_entry_id: entryId, scheduled_start: occurrenceStart, scheduled_end: '2026-09-04T15:00:00.000Z', is_recurring: true } : {}),
      title: `Restored ${_label}`,
    });
    getScheduleEntryById.mockResolvedValue(resultEntry);

    render(<ScheduleCalendar entrySelection={selection} onEntrySelectionChange={vi.fn()} />);

    await waitFor(() => expect(getScheduleEntryById).toHaveBeenCalledWith(entryId, occurrenceStart));
    await screen.findByDisplayValue(`Restored ${_label}`);
    expect(document.getElementById('save-entry-btn')).not.toBeNull();
  });

  it('closes a busy URL selection when URL state disappears and clears selection on dismissal', async () => {
    const selection = {
      entryId: '00000000-0000-4000-8000-000000000303',
      date: '2026-09-04',
      view: 'week' as const,
    };
    getScheduleEntryById.mockResolvedValue(baseEntry({ entry_id: selection.entryId, access: 'busy' }));
    const onEntrySelectionChange = vi.fn();
    const { rerender } = render(<ScheduleCalendar entrySelection={selection} onEntrySelectionChange={onEntrySelectionChange} />);

    await screen.findByText('14:00 – 15:00');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onEntrySelectionChange).toHaveBeenCalledWith(null);
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    rerender(<ScheduleCalendar entrySelection={null} onEntrySelectionChange={onEntrySelectionChange} />);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Close' })).toBeNull());
  });

  it.each(['full', 'busy'] as const)('does not reopen a dismissed %s selection when a filter lookup resolves before URL props update', async (access) => {
    const selection = {
      entryId: '00000000-0000-4000-8000-000000000304',
      date: '2026-09-04',
      view: 'week' as const,
    };
    let resolveSelection!: (value: any) => void;
    const pending = new Promise<any>(resolve => { resolveSelection = resolve; });
    const initialEntry = baseEntry({ entry_id: selection.entryId, access: access === 'busy' ? 'busy' : undefined });
    let filterStarted = false;
    getScheduleEntryById.mockImplementation(() => filterStarted ? pending : Promise.resolve(initialEntry));
    const onEntrySelectionChange = vi.fn();
    const { rerender } = render(<ScheduleCalendar entrySelection={selection} onEntrySelectionChange={onEntrySelectionChange} />);
    if (access === 'busy') await screen.findByText('14:00 – 15:00');
    else await screen.findByDisplayValue('Kickoff');

    const lookupsBeforeFilter = getScheduleEntryById.mock.calls.length;
    filterStarted = true;
    fireEvent.click(screen.getByTestId('test-calendar-filter'));
    await waitFor(() => expect(getScheduleEntryById.mock.calls.length).toBeGreaterThan(lookupsBeforeFilter));
    if (access === 'busy') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    else fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await act(async () => {
      resolveSelection(baseEntry({ entry_id: selection.entryId, access: access === 'busy' ? 'busy' : undefined }));
      await pending;
    });
    // A later URL update is intentionally delayed until after the old response.
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    expect(document.getElementById('save-entry-btn')).toBeNull();
    rerender(<ScheduleCalendar entrySelection={null} onEntrySelectionChange={onEntrySelectionChange} />);
  });

  it('supports browser Back and Forward for entry selection using the real calendar', async () => {
    const entryId = '00000000-0000-4000-8000-000000000305';
    serverEvents = [baseEntry({ entry_id: entryId, title: 'History appointment' })];
    getScheduleEntryById.mockResolvedValue(baseEntry({ entry_id: entryId, title: 'History appointment' }));

    function CalendarWithBrowserUrl() {
      const [selection, setSelection] = React.useState(() => parseScheduleEntryUrl(new URLSearchParams(window.location.search)));
      React.useEffect(() => {
        const onPopState = () => setSelection(parseScheduleEntryUrl(new URLSearchParams(window.location.search)));
        window.addEventListener('popstate', onPopState);
        return () => window.removeEventListener('popstate', onPopState);
      }, []);
      const changeSelection = (next: any) => {
        const params = writeScheduleEntryUrl(new URLSearchParams(window.location.search), next);
        const query = params.toString();
        window.history.pushState({}, '', `/msp/schedule${query ? `?${query}` : ''}`);
        setSelection(next);
      };
      return <ScheduleCalendar entrySelection={selection} onEntrySelectionChange={changeSelection} />;
    }

    window.history.replaceState({}, '', '/msp/schedule');
    const { unmount } = render(<CalendarWithBrowserUrl />);
    await screen.findByTestId(`calendar-event-${entryId}`);
    openEntry(entryId);
    await screen.findByDisplayValue('History appointment');
    expect(window.location.search).toContain(`entryId=${entryId}`);

    window.history.back();
    await waitFor(() => expect(window.location.search).toBe(''));
    await waitFor(() => expect(document.getElementById('save-entry-btn')).toBeNull());

    window.history.forward();
    await waitFor(() => expect(window.location.search).toContain(`entryId=${entryId}`));
    await screen.findByDisplayValue('History appointment');
    unmount();
  });

  it('clears the URL selection after a save so a reload does not reopen the entry', async () => {
    const entryId = '00000000-0000-4000-8000-000000000306';
    serverEvents = [baseEntry({ entry_id: entryId })];
    getScheduleEntryById.mockResolvedValue(baseEntry({ entry_id: entryId }));

    // The real page owns the URL; its search params follow native history.
    window.history.replaceState(null, '', '/msp/schedule?tab=mine');
    const first = render(<SchedulePage />);
    await screen.findByTestId(`calendar-event-${entryId}`);
    openEntry(entryId);
    await screen.findByDisplayValue('Kickoff');
    expect(window.location.search).toContain(`entryId=${entryId}`);

    clickSave();
    await waitFor(() => expect(document.getElementById('save-entry-btn')).toBeNull());
    expect(updateScheduleEntry).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?tab=mine');

    first.unmount();
    render(<SchedulePage />);
    await screen.findByTestId(`calendar-event-${entryId}`);
    await act(async () => {});
    expect(document.getElementById('save-entry-btn')).toBeNull();
    window.history.replaceState(null, '', '/');
  });

  it('uses generic unavailable behavior when a linked record no longer resolves', async () => {
    const selection = {
      entryId: '00000000-0000-4000-8000-000000000124',
      date: '2026-09-04',
      view: 'week' as const,
    };
    getScheduleEntryById.mockResolvedValue(null);

    render(<ScheduleCalendar entrySelection={selection} onEntrySelectionChange={vi.fn()} />);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Schedule entry not found.'));
    expect(document.body.textContent).not.toContain(selection.entryId);
  });

  it('writes stable entry and exact occurrence identities when calendar records are selected', async () => {
    const ordinaryId = '00000000-0000-4000-8000-000000000201';
    const recurringId = '00000000-0000-4000-8000-000000000202';
    const occurrenceStart = '2026-09-04T14:00:00.000Z';
    serverEvents = [
      baseEntry({ entry_id: ordinaryId, title: 'Ordinary review link' }),
      baseEntry({ entry_id: `${recurringId}_${Date.parse(occurrenceStart)}`, original_entry_id: recurringId,
        title: 'Recurring review link', scheduled_start: occurrenceStart, scheduled_end: '2026-09-04T15:00:00.000Z', is_recurring: true }),
    ];
    const onEntrySelectionChange = vi.fn();
    render(<ScheduleCalendar onEntrySelectionChange={onEntrySelectionChange} />);

    await screen.findByTestId(`calendar-event-${ordinaryId}`);
    openEntry(ordinaryId);
    await waitFor(() => expect(onEntrySelectionChange).toHaveBeenLastCalledWith({
      entryId: ordinaryId, date: expect.any(String), view: 'week',
    }));
    closePopup();
    openEntry(`${recurringId}_${Date.parse(occurrenceStart)}`);
    await waitFor(() => expect(onEntrySelectionChange).toHaveBeenLastCalledWith({
      entryId: recurringId, occurrenceStart, date: expect.any(String), view: 'week',
    }));
  });


});
