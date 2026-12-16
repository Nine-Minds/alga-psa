'use client'

import toast from 'react-hot-toast';
import React, { useState, useEffect, useCallback, useMemo, useRef, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { calendarDisplayDates } from '../../lib/calendarDateDisplay';
import dynamic from 'next/dynamic';
import { momentLocalizer, NavigateAction, View, ToolbarProps } from 'react-big-calendar';
import moment from 'moment';
import CalendarSkeleton from '@alga-psa/ui/components/skeletons/CalendarSkeleton';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

// Dynamic import for react-big-calendar
const DynamicBigCalendar = dynamic(() => import('./DynamicBigCalendar'), {
  loading: () => <CalendarSkeleton height="100%" view="week" showSidebar={false} />,
  ssr: false
});
import { Button } from '@alga-psa/ui/components/Button';
import { usePrintAction } from '@alga-psa/ui/components/PrintButton';
import {
  PrintOptionsDialog,
  type PrintColumnOption,
  usePrintColumnSelection,
} from '@alga-psa/ui/components/PrintOptionsDialog';
import { ShareActionsMenu, type ShareAction } from '@alga-psa/ui/components/ShareActionsMenu';
import { PrintableTable } from '@alga-psa/ui/components/PrintableTable';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import Spinner from '@alga-psa/ui/components/Spinner';
import EntryPopup from './EntryPopup';
import type { ScheduleEntryDeepLink } from '@alga-psa/core';
import { deepLinkFetchId, resolveScheduleDeepLinkTarget } from '../../lib/scheduleEntryDeepLink';
import { CalendarStyleProvider } from './CalendarStyleProvider';
import TechnicianSidebar from './TechnicianSidebar';
import WeeklyScheduleEvent from './WeeklyScheduleEvent';
import MonthScheduleChip from './MonthScheduleChip';
import { ScheduleCalendarEventContext, ScheduleCalendarEventRenderer } from './ScheduleCalendarEventRenderer';
import { workItemFills } from '../../lib/scheduleChipInk';
import { getScheduleEntries, getScheduleEntryById, addScheduleEntry, updateScheduleEntry as updateScheduleEntryAction, deleteScheduleEntry, getAppointmentRequestById, IAppointmentRequest, getCalendarsVisibleToMe, getShareableUsers } from '@alga-psa/scheduling/actions';
import type { ScheduleEntryUrlSelection } from '../../lib/scheduleEntryUrl';
import { IEditScope, IScheduleEntry, DeletionValidationResult, IScheduleViewerCapabilities, IVisibleCalendar, IUser } from '@alga-psa/types';
import ShareCalendarDialog from './sharing/ShareCalendarDialog';
import GroupCalendarDialog from './sharing/GroupCalendarDialog';
import { personalCalendarColor } from '../../lib/calendarColors';
import { produce } from 'immer';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { WorkItemType, IExtendedWorkItem } from '@alga-psa/types';
import { useUsers } from '@alga-psa/user-composition/hooks';
import { getCurrentUser, getCurrentUserPermissions } from '@alga-psa/user-composition/actions';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { IUserWithRoles } from '@alga-psa/types';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { WorkItemDrawer } from '@alga-psa/scheduling/components/time-management/time-entry/time-sheet/WorkItemDrawer';
import { useDrawer } from "@alga-psa/ui";
import { Trash, ChevronLeft, ChevronRight, CalendarDays as CalendarDaysIcon, Layers, Layers2, Printer, Settings2 } from 'lucide-react';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Label } from '@alga-psa/ui/components/Label';
import { isSourceOwnedWorkItemType } from '../../lib/entryOwnedWorkItems';
import { slotFromCalendarSelection } from '../../lib/workItemScheduling';
import { droppedEntryDates, movedEntryUpdate, resizedEntryDates } from '../../lib/entryMoves';

// A local save can succeed while its Teams reschedule fails. Every calendar
// update gesture must surface the server warning without reverting that save.
async function updateScheduleEntry(...args: Parameters<typeof updateScheduleEntryAction>) {
  const result = await updateScheduleEntryAction(...args);
  if (result.success && result.teamsMeetingWarning) {
    toast(result.teamsMeetingWarning, { icon: '⚠️' });
  }
  return result;
}

const localizer = momentLocalizer(moment);

/** Overlay selection persisted per user: people and group calendars shown alongside the focus. */
interface ScheduleOverlayPreference {
  people: string[];
  groups: string[];
}

const EMPTY_OVERLAYS: ScheduleOverlayPreference = { people: [], groups: [] };

function calendarDateKey(value: Date): string {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}

function normalizeOverlayPreference(value: unknown): ScheduleOverlayPreference {
  if (!value || typeof value !== 'object') return EMPTY_OVERLAYS;
  const candidate = value as Partial<ScheduleOverlayPreference>;
  const ids = (list: unknown) => (Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []);
  return { people: ids(candidate.people), groups: ids(candidate.groups) };
}

interface ScheduleCalendarProps {
  headerActionsSlot?: HTMLElement | null;
  /** `?entryId=` deep link: open this entry (or one occurrence of it) on its date. */
  deepLink?: ScheduleEntryDeepLink | null;
  /** Called once the deep link has been acted on, so the page does not replay it. */
  onDeepLinkHandled?: () => void;
  entrySelection?: ScheduleEntryUrlSelection | null;
  onEntrySelectionChange?: (selection: ScheduleEntryUrlSelection | null) => void;
}

const ScheduleCalendar: React.FC<ScheduleCalendarProps> = ({ headerActionsSlot, deepLink = null, onDeepLinkHandled, entrySelection = null, onEntrySelectionChange }): React.ReactElement | null => {
  const { t } = useTranslation('msp/schedule');
  const { formatDate } = useFormatters();
  const {
    value: preferredView,
    setValue: setPreferredView,
  } = useUserPreference<View>(
    'defaultScheduleView',
    {
      defaultValue: 'week',
      localStorageKey: 'defaultScheduleView',
      debounceMs: 300
    }
  );

  // Preferences supply the default; explicit navigation owns this page's view.
  // A late preference load must not replace a URL or a user's view choice.
  const [navigationView, setNavigationView] = useState<View | null>(entrySelection?.view ?? null);
  const view = navigationView ?? preferredView;
  const setView = useCallback((nextView: View) => {
    setNavigationView(nextView);
    setPreferredView(nextView);
  }, [setPreferredView]);
  
  const [events, setEvents] = useState<IScheduleEntry[]>([]);
  const [scheduleCursor, setScheduleCursor] = useState<string | null>(null);
  const [scheduleHasMore, setScheduleHasMore] = useState(false);
  const [isLoadingMoreSchedules, setIsLoadingMoreSchedules] = useState(false);
  const scheduleQueryGeneration = useRef(0);
  const entrySelectionGeneration = useRef(0);
  const previousEntrySelectionKey = useRef('');
  const locallyOpenedEntrySelectionKey = useRef('');
  const locallyDismissedEntrySelectionKey = useRef('');
  const pageRequestInFlight = useRef(false);
  const fetchEventsRef = useRef<() => Promise<void>>(async () => {});
  const [showEntryPopup, setShowEntryPopup] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState<IScheduleEntry | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingPreferences, setIsLoadingPreferences] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [date, setDate] = useState(() => entrySelection ? new Date(`${entrySelection.date}T12:00:00`) : new Date());
  const [focusedTechnicianId, setFocusedTechnicianId] = useState<string | null>(null);
  // Shared calendars: what the viewer can see, computed on the server.
  const [capabilities, setCapabilities] = useState<IScheduleViewerCapabilities | null>(null);
  const [isShareDialogOpen, setIsShareDialogOpen] = useState(false);
  const [groupDialog, setGroupDialog] = useState<{ open: boolean; calendar: IVisibleCalendar | null }>({
    open: false,
    calendar: null,
  });
  const [busyEntry, setBusyEntry] = useState<IScheduleEntry | null>(null);
  // Assignee candidates for the entry popup, fed by the `user_schedule:read`
  // gated action rather than useUsers()/getAllUsers, which needs `user:read`.
  const [popupUsers, setPopupUsers] = useState<IUser[]>([]);
  const [popupUsersLoading, setPopupUsersLoading] = useState(false);
  const {
    value: overlayPreferenceValue,
    setValue: setOverlayPreference,
  } = useUserPreference<ScheduleOverlayPreference>(
    'scheduleCalendarOverlays',
    {
      defaultValue: EMPTY_OVERLAYS,
      localStorageKey: 'scheduleCalendarOverlays',
      debounceMs: 300
    }
  );
  const overlayPreference = useMemo(
    () => normalizeOverlayPreference(overlayPreferenceValue),
    [overlayPreferenceValue]
  );
  const [userPermissions, setUserPermissions] = useState<string[]>([]);
  const [canModifySchedule, setCanModifySchedule] = useState<boolean>(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const { openDrawer, closeDrawer } = useDrawer();
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [selectedAppointmentRequest, setSelectedAppointmentRequest] = useState<IAppointmentRequest | null>(null);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [pendingDeleteScope, setPendingDeleteScope] = useState<IEditScope | undefined>(undefined);
  const [hoveredEventId, setHoveredEventId] = useState<string | null>(null);
  const [showInactiveUsers, setShowInactiveUsers] = useState<boolean>(false);
  const calendarRef = useRef<HTMLDivElement>(null);
  const [hasScrolled, setHasScrolled] = useState(false);
  
  // Add useEffect for auto-scrolling to working hours
  useEffect(() => {
    if (!hasScrolled && calendarRef.current && (view === 'day' || view === 'week')) {
      // Find the time slots container
      const timeSlotContainer = calendarRef.current.querySelector('.rbc-time-content');
      if (timeSlotContainer) {
        const scrollToPosition = 8 * 4 * 15;
        timeSlotContainer.scrollTop = scrollToPosition;
        setHasScrolled(true);
      }
    }
  }, [view, hasScrolled, events]);

  const handleDeleteClick = (event: IScheduleEntry) => {
    setSelectedEvent(event);
    setDeleteValidation(null);
    setPendingDeleteScope(undefined);
    if (event.is_recurring) {
      setShowDeleteDialog(true);
      return;
    }
    setIsDeleteDialogOpen(true);
  };

  useEffect(() => {
    if (!selectedEvent || selectedEvent.work_item_type !== 'appointment_request' || !selectedEvent.work_item_id) {
      setSelectedAppointmentRequest(null);
      return;
    }

    let isCancelled = false;

    const loadAppointmentRequest = async () => {
      const result = await getAppointmentRequestById(selectedEvent.work_item_id!);
      if (!isCancelled) {
        setSelectedAppointmentRequest(result.success && result.data ? result.data : null);
      }
    };

    void loadAppointmentRequest();

    return () => {
      isCancelled = true;
    };
  }, [selectedEvent]);

  const runDeleteValidation = useCallback(async (eventId: string) => {
    setIsDeleteValidating(true);
    try {
      const result = await preCheckDeletion('schedule_entry', eventId);
      setDeleteValidation(result);
    } catch (error) {
      console.error('Failed to validate schedule entry deletion:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('calendar.errors.validateDeletion', {
          defaultValue: 'Failed to validate deletion. Please try again.',
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, [t]);

  const handleDeleteConfirm = (deleteType?: IEditScope) => {
    if (selectedEvent) {
      setPendingDeleteScope(deleteType);
      setShowDeleteDialog(false);
      setIsDeleteDialogOpen(true);
    }
  };

  useEffect(() => {
    if (isDeleteDialogOpen && selectedEvent) {
      void runDeleteValidation(selectedEvent.entry_id);
    }
  }, [isDeleteDialogOpen, runDeleteValidation, selectedEvent]);

  const resetDeleteState = () => {
    setIsDeleteDialogOpen(false);
    setShowDeleteDialog(false);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
    setIsDeleteProcessing(false);
    setPendingDeleteScope(undefined);
    setSelectedEvent(null);
  };

  const getViewLabel = useCallback((calendarView: View) => {
    const fallbackMap: Record<View, string> = {
      month: 'Month',
      week: 'Week',
      day: 'Day',
      agenda: 'Agenda',
      work_week: 'Work week',
    };

    const keyMap: Partial<Record<View, string>> = {
      month: 'month',
      week: 'week',
      day: 'day',
    };

    const key = keyMap[calendarView];
    return key
      ? t(`calendar.toolbar.views.${key}`, { defaultValue: fallbackMap[calendarView] })
      : fallbackMap[calendarView];
  }, [t]);

  const getWorkItemLabel = useCallback((type: WorkItemType) => {
    switch (type) {
      case 'ticket':
        return t('calendar.legend.types.ticket', { defaultValue: 'Ticket' });
      case 'project_task':
        return t('calendar.legend.types.projectTask', { defaultValue: 'Project task' });
      case 'non_billable_category':
        return t('calendar.legend.types.nonBillableCategory', { defaultValue: 'Non-billable category' });
      case 'ad_hoc':
        return t('calendar.legend.types.adHoc', { defaultValue: 'Ad-Hoc Entry' });
      case 'interaction':
        return t('calendar.legend.types.interaction', { defaultValue: 'Interaction' });
      case 'appointment_request':
        return t('calendar.legend.types.appointmentRequest', { defaultValue: 'Appointment Request' });
      case 'opportunity_step':
        return t('calendar.legend.types.opportunityStep', { defaultValue: 'Deal step' });
      default:
        return type;
    }
  }, [t]);

  const Legend = () => (
    <div className="flex justify-between items-center mb-4 p-2 rounded-lg bg-opacity-50">
      <div className="flex justify-center space-x-4 flex-1">
        {Object.entries(workItemFills).map(([type, fill]): React.JSX.Element => (
          <div key={type} className="flex items-center">
            <div
              className="w-4 h-4 mr-2 rounded"
              style={{ backgroundColor: `rgb(var(${fill}))` }}
            ></div>
            <span className="capitalize text-sm font-medium text-[rgb(var(--color-text-900))]">
              {getWorkItemLabel(type as WorkItemType)}
            </span>
          </div>
        ))}
      </div>
      {canViewOthers && (
        <div className="flex items-center">
          <SwitchWithLabel
            label={t('calendar.legend.showInactiveUsers', { defaultValue: 'Show Inactive Users' })}
            checked={showInactiveUsers}
            onCheckedChange={setShowInactiveUsers}
          />
        </div>
      )}
    </div>
  );

  const { users: allTechnicians } = useUsers();

  // Filter technicians based on showInactiveUsers toggle
  const displayedTechnicians = useMemo(() => {
    if (!allTechnicians) return [];
    
    let filteredTechnicians = allTechnicians;
    
    // Filter out inactive users unless showInactiveUsers is true
    if (!showInactiveUsers) {
      filteredTechnicians = filteredTechnicians.filter(user => !user.is_inactive);
    }
    
    // Sort technicians alphabetically by first name, then last name
    return filteredTechnicians.sort((a, b) => {
      // First sort by first name
      const firstNameA = (a.first_name || '').toLowerCase();
      const firstNameB = (b.first_name || '').toLowerCase();
      
      if (firstNameA < firstNameB) return -1;
      if (firstNameA > firstNameB) return 1;
      
      // If first names are the same, sort by last name
      const lastNameA = (a.last_name || '').toLowerCase();
      const lastNameB = (b.last_name || '').toLowerCase();
      
      if (lastNameA < lastNameB) return -1;
      if (lastNameA > lastNameB) return 1;
      
      return 0;
    });
  }, [allTechnicians, showInactiveUsers]);

  const loadCapabilities = useCallback(async () => {
    try {
      const result = await getCalendarsVisibleToMe();
      if (result.success === false) {
        console.error('Failed to load visible calendars:', result.error);
      } else {
        setCapabilities(result.data);
      }
    } catch (err) {
      console.error('Failed to load visible calendars:', err);
    }
  }, []);

  useEffect(() => {
    async function fetchUserDataAndPermissions() {
      const user = await getCurrentUser();
      if (user?.user_id) {
        setCurrentUserId(user.user_id);
        try {
          const fetchedPermissions = await getCurrentUserPermissions();
          setUserPermissions(fetchedPermissions);

          const canUpdate = fetchedPermissions.includes('user_schedule:update');
          setCanModifySchedule(canUpdate);

          setFocusedTechnicianId(user.user_id);
          await loadCapabilities();

          setIsLoadingPreferences(false);
        } catch (err: any) {
           console.error("Failed to fetch user permissions:", err);
           setError(err?.message || t('calendar.errors.loadPermissions', { defaultValue: 'Failed to load permissions.' }));
           setUserPermissions([]);
           setIsLoadingPreferences(false);
        }
      } else {
        setError(t('calendar.errors.loadCurrentUser', { defaultValue: 'Failed to load current user.' }));
        setIsLoadingPreferences(false);
      }
    }
    fetchUserDataAndPermissions();
  }, []);

  const canAssignOthers = useMemo(() => userPermissions.includes('user_schedule:update'), [userPermissions]);
  // Server-provided: user_schedule:update holders see every calendar.
  const canViewOthers = capabilities?.canViewAll ?? false;

  // People whose calendars the viewer can overlay. Admins get every internal
  // user (honouring the inactive toggle); others get what was shared with them.
  const visiblePeople = useMemo<IVisibleCalendar[]>(() => {
    if (!capabilities) return [];
    if (!capabilities.canViewAll) return capabilities.people;
    return displayedTechnicians
      .filter((tech) => tech.user_type === 'internal' && tech.user_id !== capabilities.viewerUserId)
      .map((tech) => ({
        key: tech.user_id,
        calendar_type: 'personal' as const,
        calendar_id: null,
        owner_user_id: tech.user_id,
        name: `${tech.first_name ?? ''} ${tech.last_name ?? ''}`.trim(),
        color: personalCalendarColor(tech.user_id),
        access_level: 'edit' as const,
      }));
  }, [capabilities, displayedTechnicians]);
  const visibleGroups = capabilities?.groups ?? [];
  const inactiveUserIds = useMemo(
    () => new Set((allTechnicians || []).filter((tech) => tech.is_inactive).map((tech) => tech.user_id)),
    [allTechnicians]
  );

  // Restore the persisted overlay selection, dropping calendars no longer visible.
  const comparisonTechnicianIds = useMemo(() => {
    if (!capabilities) return [];
    const visible = new Set(
      capabilities.canViewAll
        ? (allTechnicians || []).map((tech) => tech.user_id)
        : capabilities.people.map((person) => person.key)
    );
    return overlayPreference.people.filter((id) => visible.has(id) && id !== focusedTechnicianId);
  }, [allTechnicians, capabilities, focusedTechnicianId, overlayPreference.people]);
  const selectedGroupCalendarIds = useMemo(() => {
    if (!capabilities) return [];
    const visible = new Set(capabilities.groups.map((group) => group.key));
    return overlayPreference.groups.filter((id) => visible.has(id));
  }, [capabilities, overlayPreference.groups]);

  const setComparisonTechnicianIds = useCallback((update: (prev: string[]) => string[]) => {
    setOverlayPreference({ people: update(comparisonTechnicianIds), groups: selectedGroupCalendarIds });
  }, [comparisonTechnicianIds, selectedGroupCalendarIds, setOverlayPreference]);

  const handleGroupCalendarToggle = useCallback((calendarId: string, add: boolean) => {
    const groups = add
      ? Array.from(new Set([...selectedGroupCalendarIds, calendarId]))
      : selectedGroupCalendarIds.filter((id) => id !== calendarId);
    setOverlayPreference({ people: comparisonTechnicianIds, groups });
  }, [comparisonTechnicianIds, selectedGroupCalendarIds, setOverlayPreference]);

  const calendarColorByKey = useMemo(() => {
    const map = new Map<string, string>();
    visiblePeople.forEach((person) => map.set(person.key, person.color));
    visibleGroups.forEach((group) => map.set(group.key, group.color));
    return map;
  }, [visibleGroups, visiblePeople]);

  // Group calendars the viewer can add entries to, and users they may assign.
  const editableGroupCalendars = useMemo(
    () => visibleGroups.filter((group) => !group.is_archived && (group.access_level === 'edit' || group.access_level === 'manage')),
    [visibleGroups]
  );
  const assignableUserIds = useMemo(() => {
    if (!capabilities || capabilities.canViewAll) return undefined;
    return [
      capabilities.viewerUserId,
      ...capabilities.people.filter((person) => person.access_level === 'edit').map((person) => person.key),
    ];
  }, [capabilities]);

  const canDragEntry = useCallback((entry: IScheduleEntry) => {
    if (!entry || isSourceOwnedWorkItemType(entry.work_item_type) || entry.access === 'busy') return false;
    if (typeof entry.can_edit === 'boolean') return entry.can_edit;
    return focusedTechnicianId !== null && (entry.assigned_user_ids ?? []).includes(focusedTechnicianId);
  }, [focusedTechnicianId]);

  // Busy entries arrive masked; show the translated label rather than the server placeholder.
  const displayEvents = useMemo(
    () => events.map((entry) => entry.access === 'busy'
      ? { ...entry, title: t('calendar.event.busy', { defaultValue: 'Busy' }) }
      : entry),
    [events, t]
  );

  // Get all technician IDs to display (focused + comparison)
  const viewingTechnicianIds = useMemo(() => {
    const techIds = new Set<string>();
    if (focusedTechnicianId) techIds.add(focusedTechnicianId);
    comparisonTechnicianIds.forEach(id => techIds.add(id));
    return Array.from(techIds);
  }, [focusedTechnicianId, comparisonTechnicianIds]);

  const scheduleQueryKey = JSON.stringify([
    date.getTime(), view, [...viewingTechnicianIds].sort(), [...selectedGroupCalendarIds].sort(),
  ]);
  const activeScheduleQueryKey = useRef(scheduleQueryKey);
  activeScheduleQueryKey.current = scheduleQueryKey;

  const fetchEvents = useCallback(async () => {
    const generation = ++scheduleQueryGeneration.current;
    const queryKey = scheduleQueryKey;
    pageRequestInFlight.current = false;
    setIsLoadingMoreSchedules(false);
    if (viewingTechnicianIds.length === 0 && selectedGroupCalendarIds.length === 0) {
      setEvents([]);
      setScheduleCursor(null);
      setScheduleHasMore(false);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setError(null);
    setScheduleCursor(null);
    setScheduleHasMore(false);

    let rangeStart, rangeEnd;
    if (view === 'month') {
      const firstDay = new Date(date.getFullYear(), date.getMonth(), 1);
      const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0);
      rangeStart = new Date(firstDay);
      rangeStart.setDate(1 - firstDay.getDay());
      rangeEnd = new Date(lastDay);
      rangeEnd.setDate(lastDay.getDate() + (6 - lastDay.getDay()));
      rangeStart.setHours(0, 0, 0, 0);
      rangeEnd.setHours(23, 59, 59, 999);
    } else {
      rangeStart = new Date(date);
      rangeEnd = new Date(date);
      if (view === 'week') {
        rangeStart.setDate(date.getDate() - date.getDay());
        rangeEnd.setDate(rangeStart.getDate() + 6);
      }
      rangeStart.setHours(0, 0, 0, 0);
      rangeEnd.setHours(23, 59, 59, 999);
    }

    console.log('Fetching schedule entries for technicians:', viewingTechnicianIds, {
      view,
      rangeStart: rangeStart.toISOString(),
      rangeEnd: rangeEnd.toISOString()
    });

    const result = await getScheduleEntries(
      rangeStart,
      rangeEnd,
      viewingTechnicianIds,
      selectedGroupCalendarIds
    );

    if (generation !== scheduleQueryGeneration.current || queryKey !== activeScheduleQueryKey.current) return;

    if (result.success) {
      console.log('Fetched entries:', {
        count: result.entries.length,
      });
      setEvents(result.entries);
      setScheduleCursor(result.nextCursor ?? null);
      setScheduleHasMore(result.hasMore === true && !!result.nextCursor);
    } else {
      console.error('Failed to fetch schedule entries:', result.error);
      setError(result.error || t('calendar.errors.unknown', { defaultValue: 'An unknown error occurred' }));
      setEvents([]);
      setScheduleCursor(null);
      setScheduleHasMore(false);
    }
    setIsLoading(false);
  }, [date, t, view, viewingTechnicianIds, selectedGroupCalendarIds, scheduleQueryKey]);
  fetchEventsRef.current = fetchEvents;

  const loadMoreSchedules = useCallback(async () => {
    if (!scheduleHasMore || !scheduleCursor || pageRequestInFlight.current) return;
    const generation = scheduleQueryGeneration.current;
    const queryKey = scheduleQueryKey;
    let rangeStart: Date, rangeEnd: Date;
    if (view === 'month') {
      const firstDay = new Date(date.getFullYear(), date.getMonth(), 1);
      const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0);
      rangeStart = new Date(firstDay); rangeStart.setDate(1 - firstDay.getDay());
      rangeEnd = new Date(lastDay); rangeEnd.setDate(lastDay.getDate() + (6 - lastDay.getDay()));
    } else {
      rangeStart = new Date(date); rangeEnd = new Date(date);
      if (view === 'week') { rangeStart.setDate(date.getDate() - date.getDay()); rangeEnd.setDate(rangeStart.getDate() + 6); }
    }
    rangeStart.setHours(0, 0, 0, 0); rangeEnd.setHours(23, 59, 59, 999);
    pageRequestInFlight.current = true;
    setIsLoadingMoreSchedules(true);
    try {
      const result = await getScheduleEntries(rangeStart, rangeEnd, viewingTechnicianIds, selectedGroupCalendarIds, scheduleCursor);
      if (generation !== scheduleQueryGeneration.current || queryKey !== activeScheduleQueryKey.current) return;
      if (result.success) {
        setEvents(current => [...current, ...result.entries]);
        setScheduleCursor(result.nextCursor ?? null);
        setScheduleHasMore(result.hasMore === true && !!result.nextCursor);
      } else {
        setError(result.error || t('calendar.errors.unknown', { defaultValue: 'An unknown error occurred' }));
      }
    } finally {
      if (generation === scheduleQueryGeneration.current) {
        pageRequestInFlight.current = false;
        setIsLoadingMoreSchedules(false);
      }
    }
  }, [date, scheduleCursor, scheduleHasMore, selectedGroupCalendarIds, t, view, viewingTechnicianIds, scheduleQueryKey]);

  useEffect(() => {
    fetchEvents();
  }, [fetchEvents]);

  const entrySelectionKey = entrySelection ? `${entrySelection.entryId}:${entrySelection.occurrenceStart ?? ''}:${entrySelection.date}:${entrySelection.view}` : '';
  useEffect(() => {
    const generation = ++entrySelectionGeneration.current;
    const selectionChanged = previousEntrySelectionKey.current !== entrySelectionKey;
    previousEntrySelectionKey.current = entrySelectionKey;
    if (locallyOpenedEntrySelectionKey.current && locallyOpenedEntrySelectionKey.current !== entrySelectionKey) {
      locallyOpenedEntrySelectionKey.current = '';
    }
    // A calendar click already has the authorized event in memory. Keep that
    // editor mounted when its URL selection arrives; replacing it with a
    // second lookup can discard an in-progress edit or confirmation dialog.
    if (entrySelectionKey && locallyOpenedEntrySelectionKey.current === entrySelectionKey) {
      const selectedDate = new Date(`${entrySelection!.date}T12:00:00`);
      if (Number.isFinite(selectedDate.getTime())) {
        if (calendarDateKey(date) !== entrySelection!.date) setDate(selectedDate);
        if (view !== entrySelection!.view) setNavigationView(entrySelection!.view);
      }
      return;
    }
    if (locallyDismissedEntrySelectionKey.current && locallyDismissedEntrySelectionKey.current !== entrySelectionKey) {
      locallyDismissedEntrySelectionKey.current = '';
    }
    if (selectionChanged) {
      setBusyEntry(null);
      setShowEntryPopup(false);
      setSelectedEvent(null);
    }
    // Local navigation and dismissal can clear the URL asynchronously. Until
    // the parent commits that change, the old props must not restore the
    // selection or allow an in-flight lookup to reopen its dialog.
    if (entrySelectionKey && locallyDismissedEntrySelectionKey.current === entrySelectionKey) return;
    if (!entrySelection) {
      // A query change without URL selection must preserve a manually opened
      // entry (including the legacy deep-link path). Selection removal was
      // already handled above when the key changed.
      return;
    }

    const selectedDate = new Date(`${entrySelection.date}T12:00:00`);
    if (!Number.isFinite(selectedDate.getTime())) {
      onEntrySelectionChange?.(null);
      return;
    }
    const dateNeedsChange = calendarDateKey(date) !== entrySelection.date;
    const viewNeedsChange = view !== entrySelection.view;
    // URL date/view are applied when accepting a new selection. Query changes
    // for the same selection (such as filters) may retry its bounded lookup,
    // but must not undo local navigation while URL replacement is pending.
    if (selectionChanged && dateNeedsChange) setDate(selectedDate);
    if (selectionChanged) setNavigationView(entrySelection.view);
    // Wait for the requested date and view to become the active query before
    // starting the lookup. Otherwise the initial request is immediately stale
    // and can race a second request for the settled query.
    if (dateNeedsChange || viewNeedsChange) return;
    const queryKey = scheduleQueryKey;

    void getScheduleEntryById(entrySelection.entryId, entrySelection.occurrenceStart).then((entry) => {
      if (generation !== entrySelectionGeneration.current || queryKey !== activeScheduleQueryKey.current) return;
      if (!entry || 'success' in entry || 'actionError' in entry || 'permissionError' in entry) {
        toast.error(t('errors.entry.notFound', { defaultValue: 'This schedule entry is unavailable.' }));
        onEntrySelectionChange?.(null);
        return;
      }
      if (entry.access === 'busy') {
        setBusyEntry(entry);
        setShowEntryPopup(false);
        return;
      }
      setSelectedEvent(entry);
      setSelectedSlot(null);
      setShowEntryPopup(true);
    }).catch((error) => {
      if (generation !== entrySelectionGeneration.current || queryKey !== activeScheduleQueryKey.current) return;
      console.error('Failed to load linked schedule entry:', error);
      toast.error(t('errors.entry.notFound', { defaultValue: 'This schedule entry is unavailable.' }));
      onEntrySelectionChange?.(null);
    });

    return () => {
      if (generation === entrySelectionGeneration.current) entrySelectionGeneration.current++;
    };
  }, [entrySelectionKey, scheduleQueryKey]);

  const invalidateCurrentEntrySelection = useCallback(() => {
    if (entrySelectionKey) locallyDismissedEntrySelectionKey.current = entrySelectionKey;
    entrySelectionGeneration.current++;
    setBusyEntry(null);
    setShowEntryPopup(false);
    setSelectedEvent(null);
    setSelectedSlot(null);
  }, [entrySelectionKey]);

  // Load the popup's assignee candidates when it opens. The entry's stored
  // assignees are passed through so their real names resolve even when they are
  // inactive or otherwise outside the viewer's assignable set.
  // LEVERAGE: pattern gated-user-list-self-fetch — ShareCalendarDialog,
  // GroupCalendarDialog and this calendar each load-error-loading-wrap a
  // getShareableUsers() call; a shared gated-user-list hook would collapse them.
  useEffect(() => {
    if (!showEntryPopup) return;
    const assignedIds = selectedEvent?.assigned_user_ids ?? selectedSlot?.assigned_user_ids ?? [];
    let active = true;
    setPopupUsersLoading(true);
    getShareableUsers(assignedIds)
      .then((result) => {
        if (!active) return;
        setPopupUsers(result.success ? result.data : []);
      })
      .catch((err) => {
        if (!active) return;
        console.error('Failed to load assignable users:', err);
        setPopupUsers([]);
      })
      .finally(() => {
        if (active) setPopupUsersLoading(false);
      });
    return () => {
      active = false;
    };
  }, [showEntryPopup, selectedEvent, selectedSlot]);

  const handleSelectSlot = (slotInfo: any) => {
    // A date-only (month) selection is pinned to 8am for one grid step.
    const adjustedSlotInfo = {
      ...slotInfo,
      ...slotFromCalendarSelection(slotInfo, view, { durationMs: 15 * 60 * 1000 }),
    };

    setSelectedSlot({
      ...adjustedSlotInfo,
      defaultAssigneeId: focusedTechnicianId,
      assigned_user_ids: focusedTechnicianId ? [focusedTechnicianId] : [currentUserId]
    });
    setShowEntryPopup(true);
  };

  const handleDeleteEntry = async (entryId: string, deleteType?: IEditScope) => {
    try {
      const result = await deleteScheduleEntry(entryId, deleteType);
      if (result.success) {
        await fetchEvents();
        setError(null);
      } else {
        const message = result.error || result.message || t('calendar.errors.deleteFailed', {
          defaultValue: 'Failed to delete schedule entry',
        });
        console.error('Failed to delete entry:', message);
        setError(message);
      }
      return result;
    } catch (error) {
      console.error('Error deleting schedule entry:', error);
      const fallback: DeletionValidationResult & { success: boolean; error?: string } = {
        success: false,
        error: t('calendar.errors.deleteUnexpected', {
          defaultValue: 'An error occurred while deleting the schedule entry',
        }),
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('calendar.errors.deleteUnexpected', {
          defaultValue: 'An error occurred while deleting the schedule entry',
        }),
        dependencies: [],
        alternatives: []
      };
      setError(fallback.error ?? fallback.message ?? 'An error occurred while deleting the schedule entry');
      return fallback;
    }
  };

  const handleDeleteDialogConfirm = async () => {
    if (!selectedEvent) {
      return;
    }
    setIsDeleteProcessing(true);
    try {
      const result = await handleDeleteEntry(selectedEvent.entry_id, pendingDeleteScope);
      if (result.success) {
        resetDeleteState();
      } else {
        setDeleteValidation(result);
      }
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleSelectEvent = (event: object, e: React.SyntheticEvent<HTMLElement>) => {
    const scheduleEvent = event as IScheduleEntry;
    const target = e.target as HTMLElement;

    if (target.closest('.delete-entry-btn')) {
      e.stopPropagation();
      return;
    }

    const entryId = scheduleEvent.original_entry_id ?? scheduleEvent.entry_id;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entryId)) {
      const selection = {
        entryId,
        ...(scheduleEvent.original_entry_id ? { occurrenceStart: new Date(scheduleEvent.scheduled_start).toISOString() } : {}),
        date: calendarDateKey(new Date(scheduleEvent.scheduled_start)),
        view: view === 'day' || view === 'month' ? view : 'week',
      } satisfies ScheduleEntryUrlSelection;
      locallyOpenedEntrySelectionKey.current = `${selection.entryId}:${selection.occurrenceStart ?? ''}:${selection.date}:${selection.view}`;
      onEntrySelectionChange?.(selection);
    }

    // Busy blocks carry no details: show time only, read-only. Their URL uses
    // the same stable master plus exact occurrence identity as full entries.
    if (scheduleEvent.access === 'busy') {
      setBusyEntry(scheduleEvent);
      return;
    }

    setSelectedEvent(scheduleEvent);
    setShowEntryPopup(true);
  };

  // `?entryId=` deep link. The read goes through getScheduleEntryById, which applies permissions and
  // private-entry masking; a missing or unreadable entry leaves the page as it was, with a toast.
  useEffect(() => {
    if (!deepLink) return;
    let active = true;
    const unavailable = () => toast.error(t('calendar.errors.deepLinkEntryUnavailable', {
      defaultValue: 'That schedule entry could not be opened. It may have been deleted, or you may not have access to it.',
    }));
    (async () => {
      try {
        const result = await getScheduleEntryById(deepLinkFetchId(deepLink.entryId));
        if (!active) return;
        // Null (not found / not visible) and action errors both lack an entry id.
        if (!result || !('entry_id' in result)) {
          unavailable();
        } else {
          const target = resolveScheduleDeepLinkTarget(result, deepLink);
          setDate(target.date);
          if (target.entry.access === 'busy') {
            setBusyEntry(target.entry);
          } else {
            setSelectedEvent(target.entry);
            setShowEntryPopup(true);
          }
        }
      } catch (error) {
        if (!active) return;
        console.error('Failed to open schedule entry from deep link:', error);
        unavailable();
      }
      onDeepLinkHandled?.();
    })();
    return () => {
      active = false;
    };
    // The link is identified by its entry and occurrence, not by object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLink?.entryId, deepLink?.occurrence?.getTime()]);

  const handleEntryPopupClose = () => {
    invalidateCurrentEntrySelection();
    onEntrySelectionChange?.(null);
  };

  const handleBusyEntryClose = () => {
    invalidateCurrentEntrySelection();
    onEntrySelectionChange?.(null);
  };

  const handleTaskUpdate = async (updated: any) => {
    await fetchEvents();
  };

  const handleScheduleUpdate = async (updated: any) => {
    await fetchEvents();
  };

  // Creating a Teams meeting rewrites the entry's notes server-side (and, for
  // a recurring occurrence, materializes it into a new concrete entry), so the
  // events fetched before the call are stale: refetch immediately so closing
  // and reopening the popup binds to the persisted entry instead of
  // resurrecting pre-link notes or a virtual occurrence that no longer exists.
  // Deliberately not routed through onSave — that performs another update
  // using the stale selected event and is unsafe for virtual occurrences.
  const handleTeamsMeetingCreated = async () => {
    await fetchEvents();
  };

  const handleEntryPopupSave = async (entryData: IScheduleEntry) => {
    try {
      console.log('Saving entry:', entryData);
      const scheduleEntryData = entryData;
      let updatedEntry;
      if (selectedEvent) {
        const entryToUpdate = {
          ...scheduleEntryData,
          recurrence_pattern: scheduleEntryData.recurrence_pattern || null,
          assigned_user_ids: scheduleEntryData.assigned_user_ids,
          ...(selectedEvent.entry_id.includes('_') ? { original_entry_id: selectedEvent.original_entry_id } : {})
        };

        const entryId = selectedEvent.entry_id;
        const result = await updateScheduleEntry(entryId, entryToUpdate);
        if (result.success && result.entry) {
          updatedEntry = result.entry;
          console.log('Updated entry:', updatedEntry);
        } else {
          console.error('Failed to update entry:', result.error);
          alert(t('calendar.errors.updateFailed', {
            defaultValue: 'Failed to update schedule entry: {{error}}',
            error: result.error,
          }));
          return;
        }
      } else {
        const result = await addScheduleEntry({
          ...scheduleEntryData,
          recurrence_pattern: scheduleEntryData.recurrence_pattern || null,
        });
        if (result.success && result.entry) {
          updatedEntry = result.entry;
          console.log('Added new entry:', updatedEntry);
        } else {
          console.error('Failed to add entry:', result.error);
          alert(t('calendar.errors.createFailed', {
            defaultValue: 'Failed to add schedule entry: {{error}}',
            error: result.error,
          }));
          return;
        }
      }

      if (updatedEntry) {
        await fetchEvents();
      }

      setShowEntryPopup(false);
      setSelectedEvent(null);
    } catch (error) {
      console.error('Error saving schedule entry:', error);
      alert(t('calendar.errors.saveUnexpected', {
        defaultValue: 'An error occurred while saving the schedule entry',
      }));
    }
  };

  const renderEntryPopup = () => {
    if (!showEntryPopup) return null;
    return (
      <EntryPopup
        event={selectedEvent}
        slot={selectedSlot}
        onClose={handleEntryPopupClose}
        onSave={handleEntryPopupSave}
        onDelete={handleDeleteEntry}
        onTeamsMeetingCreated={handleTeamsMeetingCreated}
        canAssignMultipleAgents={canAssignOthers}
        currentUserId={currentUserId ?? ''}
        canModifySchedule={canModifySchedule}
        focusedTechnicianId={focusedTechnicianId}
        canAssignOthers={canAssignOthers}
        calendarOptions={editableGroupCalendars}
        visibleGroupCalendars={visibleGroups}
        assignableUserIds={assignableUserIds}
        users={popupUsersLoading ? [] : popupUsers}
        loading={popupUsersLoading}
        error={null}
      />
    );
  };

  const handleNavigate = useCallback((newDate: Date, view: View, action: NavigateAction) => {
    if (entrySelectionKey) invalidateCurrentEntrySelection();
    setDate(newDate);
    if (entrySelectionKey) onEntrySelectionChange?.(null);
  }, [entrySelectionKey, invalidateCurrentEntrySelection, onEntrySelectionChange]);

  const goToToday = () => {
    if (entrySelectionKey) invalidateCurrentEntrySelection();
    setDate(new Date());
    if (entrySelection) onEntrySelectionChange?.(null);
  };

  const goBack = () => {
    const newDate = new Date(date);
    if (view === 'month') {
      newDate.setMonth(date.getMonth() - 1);
    } else {
      newDate.setDate(date.getDate() - 7);
    }
    if (entrySelectionKey) invalidateCurrentEntrySelection();
    setDate(newDate);
    if (entrySelection) onEntrySelectionChange?.(null);
  };

  const goNext = () => {
    const newDate = new Date(date);
    if (view === 'month') {
      newDate.setMonth(date.getMonth() + 1);
    } else {
      newDate.setDate(date.getDate() + 7);
    }
    if (entrySelectionKey) invalidateCurrentEntrySelection();
    setDate(newDate);
    if (entrySelection) onEntrySelectionChange?.(null);
  };

  const updateEventLocally = (updatedEvent: IScheduleEntry) => {
    setEvents(produce(draft => {
      const index = draft.findIndex(e => e.entry_id === updatedEvent.entry_id);
      if (index !== -1) {
        draft[index] = updatedEvent;
      }
    }));
  };

  const handleEventResize = async ({ event, start, end }: any) => {
    if (isSourceOwnedWorkItemType(event?.work_item_type)) return;
    const originalStart = new Date(event.scheduled_start);
    const originalEnd = new Date(event.scheduled_end);

    const updatedEvent = movedEntryUpdate(event, resizedEntryDates(event, { start, end }));

    // Update local state immediately for responsive UI
    updateEventLocally(updatedEvent);

    const result = await updateScheduleEntry(event.entry_id, updatedEvent);

    if (!result.success) {
      console.error("Resize failed, reverting UI");
      // Revert to original on failure
      updateEventLocally({
        ...event,
        scheduled_start: originalStart,
        scheduled_end: originalEnd
      });
    }
  };

  const handleEventDrop = async ({ event, start, end, isAllDay }: any) => {
    if (isSourceOwnedWorkItemType(event?.work_item_type)) return;
    const updatedEvent = movedEntryUpdate(event, droppedEntryDates(event, { start, end, isAllDay }));
    const finalStart = updatedEvent.scheduled_start;

    // A drop outside the visible week navigates there first, then saves once
    // the grid has re-rendered.
    if (view === 'week') {
      const currentWeekStart = moment(date).startOf('week').toDate();
      const currentWeekEnd = moment(date).endOf('week').toDate();
      const weekOffset =
        finalStart < currentWeekStart
          ? -Math.ceil((currentWeekStart.getTime() - finalStart.getTime()) / (7 * 24 * 60 * 60 * 1000))
          : finalStart > currentWeekEnd
            ? Math.ceil((finalStart.getTime() - currentWeekEnd.getTime()) / (7 * 24 * 60 * 60 * 1000))
            : 0;

      if (weekOffset !== 0) {
        setDate(moment(date).add(weekOffset, 'weeks').toDate());
        await new Promise<void>(resolve => setTimeout(resolve, 150));
        const result = await updateScheduleEntry(event.entry_id, updatedEvent);
        if (!result.success) {
          console.error("Drop failed:", result.error);
        }
        await fetchEventsRef.current();
        return;
      }
    }

    updateEventLocally(updatedEvent);
    const result = await updateScheduleEntry(event.entry_id, updatedEvent);
    if (result.success && result.entry && (result.entry.recurrence_pattern || event.recurrence_pattern)) {
      await fetchEvents();
    } else if (!result.success) {
      console.error("Drop failed, reverting UI potentially needed or fetchEvents anyway");
      await fetchEvents();
    }
  };



  const handleFocusTechnicianChange = (newFocusId: string) => {
    setFocusedTechnicianId(newFocusId);
  };

  const handleComparisonChange = (technicianId: string, add: boolean) => {
    setComparisonTechnicianIds(prev => {
      if (add) {
        return [...prev, technicianId];
      } else {
        return prev.filter(id => id !== technicianId);
      }
    });
  };

  const handleResetSelections = () => {
    if (currentUserId) {
      setFocusedTechnicianId(currentUserId);
      setOverlayPreference(EMPTY_OVERLAYS);
    }
  };

  const handleSelectAll = () => {
    const techIds = visiblePeople
      .filter(person => person.key !== focusedTechnicianId)
      .map(person => person.key);
    
    setComparisonTechnicianIds(() => techIds);
  };

  // Create a map of technician details for the event display
  const technicianMap = useMemo(() => {
    return (allTechnicians || []).reduce((map, tech) => {
      map[tech.user_id] = {
        first_name: tech.first_name || '',
        last_name: tech.last_name || ''
      };
      return map;
    }, {} as Record<string, { first_name: string; last_name: string }>);
  }, [allTechnicians]);

  const printColumns = useMemo<PrintColumnOption<IScheduleEntry>[]>(() => [
    {
      key: 'title',
      label: t('calendar.print.columns.title', { defaultValue: 'Title' }),
      header: t('calendar.print.columns.title', { defaultValue: 'Title' }),
      render: (event) => event.title,
    },
    {
      key: 'type',
      label: t('calendar.print.columns.type', { defaultValue: 'Type' }),
      header: t('calendar.print.columns.type', { defaultValue: 'Type' }),
      render: (event) => getWorkItemLabel(event.work_item_type),
    },
    {
      key: 'start',
      label: t('calendar.print.columns.start', { defaultValue: 'Start' }),
      header: t('calendar.print.columns.start', { defaultValue: 'Start' }),
      render: (event) => formatDate(new Date(event.scheduled_start), {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    },
    {
      key: 'end',
      label: t('calendar.print.columns.end', { defaultValue: 'End' }),
      header: t('calendar.print.columns.end', { defaultValue: 'End' }),
      render: (event) => formatDate(new Date(event.scheduled_end), {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    },
    {
      key: 'assigned',
      label: t('calendar.print.columns.assigned', { defaultValue: 'Assigned' }),
      header: t('calendar.print.columns.assigned', { defaultValue: 'Assigned' }),
      render: (event) => event.assigned_user_ids
        .map((userId) => {
          const technician = technicianMap[userId];
          return technician
            ? `${technician.first_name} ${technician.last_name}`.trim()
            : userId;
        })
        .join(', ') || t('calendar.print.emptyValue', { defaultValue: '-' }),
    },
    {
      key: 'status',
      label: t('calendar.print.columns.status', { defaultValue: 'Status' }),
      header: t('calendar.print.columns.status', { defaultValue: 'Status' }),
      render: (event) => event.status || t('calendar.print.emptyValue', { defaultValue: '-' }),
    },
  ], [formatDate, getWorkItemLabel, t, technicianMap]);
  const {
    selectedColumnKeys: selectedSchedulePrintColumnKeys,
    selectedColumns: selectedSchedulePrintColumns,
    setSelectedColumnKeys: setSelectedSchedulePrintColumnKeys,
    resetSelectedColumnKeys: resetSelectedSchedulePrintColumnKeys,
  } = usePrintColumnSelection('print-columns:schedule-agenda', printColumns);

  const [isPrintOptionsOpen, setIsPrintOptionsOpen] = useState(false);

  const { triggerPrint: triggerPrintSchedule, isPreparing: isPreparingSchedulePrint } = usePrintAction();

  const CustomToolbar = (toolbar: ToolbarProps) => {
    const { label, onNavigate, onView, view: currentView } = toolbar;

    const navigate = (action: NavigateAction) => {
      onNavigate(action);
    };

    const handleViewChange = (newView: string) => {
      onView(newView as View);
    }

    return (
      <div className="rbc-toolbar flex flex-wrap items-center justify-between p-2 mb-2 bg-[rgb(var(--color-border-100))] rounded-md shadow-sm">
        <div className="rbc-btn-group space-x-1">
          <Button
            id="dispatch-prev-button"
            variant="ghost"
            size="sm"
            onClick={() => navigate('PREV')}
            aria-label={t('calendar.toolbar.previousAria', {
              defaultValue: 'Previous {{view}}',
              view: getViewLabel(currentView),
            })}
            className="px-3 py-1 rounded-none border-r border-[rgb(var(--color-border-200))] text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-border-100))]"
          >
            {t('calendar.toolbar.previous', { defaultValue: '< Prev' })}
          </Button>
          <Button id="schedule-nav-today" variant="outline" size="sm" onClick={() => navigate('TODAY')}>
            {t('calendar.toolbar.today', { defaultValue: 'Today' })}
          </Button>
          <Button
            id="dispatch-next-button"
            variant="ghost"
            size="sm"
            onClick={() => navigate('NEXT')}
            aria-label={t('calendar.toolbar.nextAria', {
              defaultValue: 'Next {{view}}',
              view: getViewLabel(currentView),
            })}
            className="px-3 py-1 rounded-none border-l border-[rgb(var(--color-border-200))] text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-border-100))]"
          >
            {t('calendar.toolbar.next', { defaultValue: 'Next >' })}
          </Button>
        </div>

        <span className="rbc-toolbar-label text-lg font-semibold text-[rgb(var(--color-text-800))]">{label}</span>

        <ViewSwitcher
          currentView={currentView}
          onChange={handleViewChange}
          options={[
            { value: 'month', label: t('calendar.toolbar.views.month', { defaultValue: 'Month' }) },
            { value: 'week', label: t('calendar.toolbar.views.week', { defaultValue: 'Week' }) },
            { value: 'day', label: t('calendar.toolbar.views.day', { defaultValue: 'Day' }) }
          ]}
          className="border-[rgb(var(--color-border-200))]"
        />
      </div>
    );
  };

  // Custom resize handler
  const handleResizeStart = useCallback((e: React.MouseEvent, event: IScheduleEntry, direction: 'top' | 'bottom') => {
    e.stopPropagation();

    // Only allow resize for entries the viewer may edit (own, delegate or group edit access)
    if (!canDragEntry(event)) {
      console.log("Prevented resize of read-only event.");
      return;
    }

    const startY = e.clientY;
    const initialStart = new Date(event.scheduled_start);
    const initialEnd = new Date(event.scheduled_end);

    // Track the last valid times during drag
    let lastValidStart = new Date(initialStart);
    let lastValidEnd = new Date(initialEnd);

    const handleResizeMove = (moveEvent: globalThis.MouseEvent) => {
      moveEvent.preventDefault();

      // Calculate time difference based on vertical movement
      // Assuming 20px = 15 minutes (adjust as needed)
      const deltaY = moveEvent.clientY - startY;
      const deltaMinutes = Math.round(deltaY / 20) * 15;

      let newStart = new Date(initialStart);
      let newEnd = new Date(initialEnd);

      if (direction === 'top') {
        newStart = new Date(initialStart.getTime() + deltaMinutes * 60000);
        if (newEnd.getTime() - newStart.getTime() < 15 * 60000) {
          return; // Prevent events shorter than 15 minutes
        }
      } else {
        newEnd = new Date(initialEnd.getTime() + deltaMinutes * 60000);
        if (newEnd.getTime() - newStart.getTime() < 15 * 60000) {
          return; // Prevent events shorter than 15 minutes
        }
      }

      // Store the last valid times
      lastValidStart = direction === 'top' ? newStart : new Date(event.scheduled_start);
      lastValidEnd = direction === 'bottom' ? newEnd : new Date(event.scheduled_end);

      // Create a temporary updated event for UI update
      const updatedEvent: IScheduleEntry = {
        ...event,
        scheduled_start: lastValidStart,
        scheduled_end: lastValidEnd,
        is_all_day: false,
      };

      // Update the event locally for immediate feedback
      updateEventLocally(updatedEvent);
    };

    const handleResizeEnd = async () => {
      document.removeEventListener('mousemove', handleResizeMove);
      document.removeEventListener('mouseup', handleResizeEnd);

      // Check if there was any valid change
      const hasChanged = lastValidStart.getTime() !== initialStart.getTime() ||
                        lastValidEnd.getTime() !== initialEnd.getTime();

      if (!hasChanged) {
        // No valid change, nothing to save
        return;
      }

      // Save the final changes to the server using last valid times
      const updatedEvent = {
        ...event,
        scheduled_start: lastValidStart,
        scheduled_end: lastValidEnd,
        is_all_day: false,
        assigned_user_ids: event.assigned_user_ids,
        ...(event.entry_id.includes('_') ? { original_entry_id: event.original_entry_id } : {})
      };

      // Update local state immediately for responsive UI
      updateEventLocally(updatedEvent as IScheduleEntry);

      const result = await updateScheduleEntry(event.entry_id, updatedEvent);

      if (!result.success) {
        console.error("Resize failed, reverting UI");
        // Revert to original on failure
        updateEventLocally({
          ...event,
          scheduled_start: initialStart,
          scheduled_end: initialEnd
        });
      }
    };

    document.addEventListener('mousemove', handleResizeMove);
    document.addEventListener('mouseup', handleResizeEnd);
  }, [canDragEntry, events, updateEventLocally, updateScheduleEntry]);

  // State changes refresh event content through context without replacing the
  // component react-big-calendar uses for an in-progress click or drag.
  const renderEvent = useCallback(({ event }: { event: IScheduleEntry }) => {
    const scheduleEvent = event as IScheduleEntry;
    const isPrimary = focusedTechnicianId !== null &&
                     scheduleEvent.assigned_user_ids?.includes(focusedTechnicianId);
    const isComparison = !isPrimary &&
                         comparisonTechnicianIds.length > 0 &&
                         scheduleEvent.assigned_user_ids?.some(id => comparisonTechnicianIds.includes(id));
    
    const isHovered = hoveredEventId === scheduleEvent.entry_id;
    // Overlay entries carry their calendar's color as a stripe.
    const overlayColor = scheduleEvent.calendar_id
      ? calendarColorByKey.get(scheduleEvent.calendar_id)
      : isComparison
        ? calendarColorByKey.get(
            scheduleEvent.assigned_user_ids?.find(id => comparisonTechnicianIds.includes(id)) ?? ''
          )
        : undefined;

    // For month view, use a different component to show more details
    if (view === 'month') {
      const titleParts = scheduleEvent.title?.split(':') || [
        t('calendar.event.fallbacks.untitled', { defaultValue: 'Untitled' }),
      ];
      const mainTitle = titleParts[0];

      const assignedTechnicians = scheduleEvent.assigned_user_ids?.map(userId => {
        const tech = technicianMap[userId];
        return tech
          ? `${tech.first_name} ${tech.last_name}`
          : t('calendar.event.fallbacks.unknownTechnician', { defaultValue: 'Unknown' });
      }).join(', ') || t('calendar.event.fallbacks.unassigned', { defaultValue: 'Unassigned' });

      const startMoment = new Date(scheduleEvent.scheduled_start);
      const endMoment = new Date(scheduleEvent.scheduled_end);
      const isMultiDay = startMoment.toDateString() !== endMoment.toDateString();

      // Format start and end date/time
      const formatDateTime = (date: Date) => {
        return formatDate(date, {
          dateStyle: 'short',
          timeStyle: 'short',
        });
      };

      const tooltipLines = [
        scheduleEvent.title,
        t('calendar.event.tooltip.scheduledFor', {
          defaultValue: 'Scheduled for: {{technicians}}',
          technicians: assignedTechnicians,
        }),
        t('calendar.event.tooltip.start', {
          defaultValue: 'Start: {{dateTime}}',
          dateTime: formatDateTime(startMoment),
        }),
        t('calendar.event.tooltip.end', {
          defaultValue: 'End: {{dateTime}}',
          dateTime: formatDateTime(endMoment),
        }),
      ];

      if (isMultiDay) {
        tooltipLines.push(
          t('calendar.event.tooltip.multiDay', {
            defaultValue: '(Multi-day)',
          })
        );
      }

      const tooltipTitle = tooltipLines.join('\n');

      const opacity = isPrimary ? 1 : (isComparison ? 0.3 : 1);

      return (
        <MonthScheduleChip
          workItemType={scheduleEvent.work_item_type}
          isPrimary={Boolean(isPrimary)}
          opacity={opacity}
          tooltip={tooltipTitle}
          calendarColor={overlayColor}
          onClick={(e) => handleSelectEvent(scheduleEvent as unknown as object, e as unknown as React.SyntheticEvent<HTMLElement>)}
          onMouseEnter={() => setHoveredEventId(scheduleEvent.entry_id)}
          onMouseLeave={() => setHoveredEventId(null)}
        >
          {isMultiDay && (
            <CalendarDaysIcon className="w-3 h-3 mr-1 opacity-70 flex-shrink-0" />
          )}
          <span className="truncate">{mainTitle}</span>
        </MonthScheduleChip>
      );
    }

    return (
      <WeeklyScheduleEvent
        event={scheduleEvent}
        isHovered={isHovered}
        isPrimary={isPrimary}
        isComparison={isComparison}
        onMouseEnter={() => setHoveredEventId(scheduleEvent.entry_id)}
        onMouseLeave={() => setHoveredEventId(null)}
        onSelectEvent={(event: IScheduleEntry, e: React.MouseEvent) => {
          handleSelectEvent(event as unknown as object, e as unknown as React.SyntheticEvent<HTMLElement>);
        }}
        onDeleteEvent={(event: IScheduleEntry) => handleDeleteClick(event)}
        onResizeStart={handleResizeStart}
        technicianMap={technicianMap}
        canEdit={canDragEntry(scheduleEvent)}
        calendarColor={overlayColor}
      />
    );
  }, [calendarColorByKey, canDragEntry, comparisonTechnicianIds, formatDate, focusedTechnicianId, handleResizeStart, handleSelectEvent, hoveredEventId, technicianMap, t, view]);


  // Show loading state until preferences are loaded
  if (isLoadingPreferences) {
    return (
      <div className="h-full flex flex-col bg-[rgb(var(--color-border-50))]">
        <CalendarStyleProvider />
        <div className="flex-grow flex items-center justify-center">
          <div className="text-center">
            <Spinner size="lg" className="mb-4" />
            <div className="text-[rgb(var(--color-text-600))]">
              {t('calendar.loading.initial', { defaultValue: 'Loading schedule...' })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const printActionsMenu = (
    <ShareActionsMenu
      id="schedule-share-actions"
      triggerSize="sm"
      tooltip={t('actions.print', { defaultValue: 'Print' })}
      actions={[
        {
          id: 'schedule-share-print',
          icon: Printer,
          label: t('actions.print', { defaultValue: 'Print' }),
          onSelect: () => { void triggerPrintSchedule(); },
          disabled: isPreparingSchedulePrint,
        },
        {
          id: 'schedule-share-print-options',
          icon: Settings2,
          label: t('actions.printOptions', { defaultValue: 'Print options' }),
          onSelect: () => setIsPrintOptionsOpen(true),
        },
      ] satisfies ShareAction[]}
    />
  );

  return (
    <div className="h-full flex flex-col bg-[rgb(var(--color-border-50))]">
      <CalendarStyleProvider />
      {headerActionsSlot
        ? createPortal(printActionsMenu, headerActionsSlot)
        : (
          <div className="flex justify-end px-3 py-2">
            {printActionsMenu}
          </div>
        )}
      {isPreparingSchedulePrint && (
        <div className="app-print-root app-print-only">
          <PrintableTable
            title={t('calendar.print.title', { defaultValue: 'Schedule Agenda' })}
            subtitle={t('calendar.print.subtitle', {
              defaultValue: '{{count}} scheduled entries',
              count: events.length,
            })}
            rows={[...displayEvents].sort((a, b) => new Date(a.scheduled_start).getTime() - new Date(b.scheduled_start).getTime())}
            columns={selectedSchedulePrintColumns}
            getRowKey={(event) => event.entry_id}
            emptyMessage={t('calendar.print.noEntries', { defaultValue: 'No scheduled entries to print' })}
          />
        </div>
      )}
      <PrintOptionsDialog
        id="schedule-print-options-dialog"
        open={isPrintOptionsOpen}
        onOpenChange={setIsPrintOptionsOpen}
        title={t('calendar.print.optionsDialog.title', { defaultValue: 'Print options' })}
        description={t('calendar.print.optionsDialog.description', {
          defaultValue: 'Choose which columns to include when printing the schedule.',
        })}
        columns={printColumns}
        selectedColumnKeys={selectedSchedulePrintColumnKeys}
        onSelectedColumnKeysChange={setSelectedSchedulePrintColumnKeys}
        onReset={resetSelectedSchedulePrintColumnKeys}
        onPrint={() => triggerPrintSchedule()}
        isPrinting={isPreparingSchedulePrint}
      />

      <Legend />
      {/* Main content with sidebar and calendar */}
      <div className="flex-grow flex overflow-hidden">
        {/* Calendars sidebar: my calendar, shared people, group calendars */}
        {capabilities && (
          <TechnicianSidebar
            me={capabilities.me}
            people={visiblePeople}
            groups={visibleGroups}
            canViewAll={capabilities.canViewAll}
            inactiveUserIds={inactiveUserIds}
            focusedTechnicianId={focusedTechnicianId}
            comparisonTechnicianIds={comparisonTechnicianIds}
            selectedGroupCalendarIds={selectedGroupCalendarIds}
            onSetFocus={handleFocusTechnicianChange}
            onComparisonChange={handleComparisonChange}
            onGroupCalendarToggle={handleGroupCalendarToggle}
            onResetSelections={handleResetSelections}
            onSelectAll={handleSelectAll}
            onShareMyCalendar={() => setIsShareDialogOpen(true)}
            onNewGroupCalendar={() => setGroupDialog({ open: true, calendar: null })}
            onManageGroupCalendar={(calendar) => setGroupDialog({ open: true, calendar })}
          />
        )}
        
        {/* Calendar container */}
        <div className="flex-grow relative" ref={calendarRef}>
          {scheduleHasMore && (
            <div className="absolute right-3 top-3 z-20">
              <Button id="schedule-load-more" size="sm" variant="outline" disabled={isLoading || isLoadingMoreSchedules} onClick={loadMoreSchedules}>
                {isLoadingMoreSchedules ? t('calendar.loading.overlay', { defaultValue: 'Loading...' }) : t('calendar.loadMore', { defaultValue: 'Load more schedules' })}
              </Button>
            </div>
          )}
          {isLoading && (
            <div className="absolute inset-0 bg-[rgb(var(--color-card))] bg-opacity-50 flex items-center justify-center z-10">
              {t('calendar.loading.overlay', { defaultValue: 'Loading...' })}
            </div>
          )}
          {error && <div className="absolute inset-0 bg-red-500/10 text-red-600 dark:text-red-400 flex items-center justify-center z-10 p-4">{error}</div>}
          {/* Create a date object for 8 AM to auto-scroll to working hours */}
          {(() => {
            const scrollToTime = new Date();
            scrollToTime.setHours(8, 0, 0, 0);
            return (
              <Suspense fallback={<CalendarSkeleton height="100%" view={view === 'agenda' ? 'week' : view as 'month' | 'week' | 'day'} showSidebar={false} />}>
                <ScheduleCalendarEventContext.Provider value={renderEvent}>
                  <DynamicBigCalendar
                    localizer={localizer}
                    events={displayEvents}
                    startAccessor={(event: object) => calendarDisplayDates(event as IScheduleEntry).scheduled_start}
                    endAccessor={(event: object) => calendarDisplayDates(event as IScheduleEntry).scheduled_end}
                    allDayAccessor={(event: object) => {
                      const scheduleEvent = event as IScheduleEntry;
                      const start = new Date(scheduleEvent.scheduled_start);
                      const end = new Date(scheduleEvent.scheduled_end);

                      // Check if event spans multiple days
                      const isMultiDay = start.toDateString() !== end.toDateString();

                      // Place multi-day events in the all-day section
                      // They will maintain their visual height of 30px via CSS
                      return isMultiDay;
                    }}
                    eventPropGetter={() => ({
                      style: {
                        backgroundColor: 'transparent',
                        border: 'none',
                        borderRadius: '0px',
                        padding: '0px',
                        boxShadow: 'none',
                        color: 'inherit',
                      }
                    })}
                    style={{ height: '100%' }}
                    view={view}
                    date={date}
                    scrollToTime={scrollToTime}
                    onView={(newView) => {
                      setView(newView);
                      if (entrySelection) {
                        invalidateCurrentEntrySelection();
                        onEntrySelectionChange?.(null);
                      }
                    }}
                    onNavigate={handleNavigate}
                    selectable
                    onSelectSlot={handleSelectSlot}
                    onSelectEvent={handleSelectEvent}
                    // Source-owned entries (deal steps) mirror another record and
                    // busy blocks are read-only; otherwise the server's can_edit decides.
                    resizableAccessor={(event: object) => canDragEntry(event as IScheduleEntry)}
                    draggableAccessor={(event: object) => canDragEntry(event as IScheduleEntry)}
                    onEventResize={handleEventResize}
                    onEventDrop={handleEventDrop}
                    step={15}
                    timeslots={4}
                    components={{
                      toolbar: CustomToolbar,
                      event: ScheduleCalendarEventRenderer
                    }}
                    defaultView="week"
                    views={['month', 'week', 'day']}
                  />
                </ScheduleCalendarEventContext.Provider>
              </Suspense>
            );
          })()}
        </div>
      </div>
      {renderEntryPopup()}

      {currentUserId && isShareDialogOpen && (
        <ShareCalendarDialog
          isOpen={isShareDialogOpen}
          onClose={() => setIsShareDialogOpen(false)}
          currentUserId={currentUserId}
        />
      )}
      {currentUserId && groupDialog.open && (
        <GroupCalendarDialog
          isOpen={groupDialog.open}
          onClose={() => setGroupDialog({ open: false, calendar: null })}
          onSaved={() => {
            void loadCapabilities();
            void fetchEvents();
          }}
          currentUserId={currentUserId}
          calendar={groupDialog.calendar}
        />
      )}
      <Dialog
        id="busy-entry-dialog"
        isOpen={busyEntry !== null}
        onClose={handleBusyEntryClose}
        title={t('calendar.busyDialog.title', { defaultValue: 'Busy' })}
        className="max-w-sm"
        footer={
          <div className="flex justify-end">
            <Button id="busy-entry-close" onClick={handleBusyEntryClose}>
              {t('calendar.busyDialog.close', { defaultValue: 'Close' })}
            </Button>
          </div>
        }
      >
        {busyEntry && (
          <p className="text-sm text-[rgb(var(--color-text-700))]">
            {t('calendar.busyDialog.timeRange', {
              defaultValue: '{{start}} – {{end}}',
              start: formatDate(new Date(busyEntry.scheduled_start), { dateStyle: 'medium', timeStyle: 'short' }),
              end: formatDate(new Date(busyEntry.scheduled_end), { dateStyle: 'medium', timeStyle: 'short' }),
            })}
          </p>
        )}
      </Dialog>

      <ConfirmationDialog
        className="max-w-[450px]"
        isOpen={showDeleteDialog}
        onConfirm={(value) => handleDeleteConfirm(selectedEvent?.is_recurring ? value as IEditScope : undefined)}
        onClose={() => {
          setShowDeleteDialog(false);
          setSelectedEvent(null);
          setPendingDeleteScope(undefined);
        }}
        title={t('calendar.deleteDialog.title', { defaultValue: 'Delete Schedule Entry' })}
        message={selectedEvent?.is_recurring
          ? t('calendar.deleteDialog.messageRecurring', {
              defaultValue: 'Select which events to delete:',
            })
          : t('calendar.deleteDialog.messageSingle', {
              defaultValue: 'Are you sure you want to delete this schedule entry? This action cannot be undone.',
            })}
        options={selectedEvent?.is_recurring ? [
          {
            value: IEditScope.SINGLE,
            label: t('calendar.deleteDialog.options.single', { defaultValue: 'Only this event' }),
          },
          {
            value: IEditScope.FUTURE,
            label: t('calendar.deleteDialog.options.future', { defaultValue: 'This and future events' }),
          },
          {
            value: IEditScope.ALL,
            label: t('calendar.deleteDialog.options.all', { defaultValue: 'All events' }),
          }
        ] : undefined}
        confirmLabel={t('calendar.deleteDialog.confirm', { defaultValue: 'Delete' })}
      />

      <DeleteEntityDialog
        id={selectedEvent ? `delete-schedule-entry-${selectedEvent.entry_id}` : 'delete-schedule-entry-dialog'}
        isOpen={isDeleteDialogOpen}
        onClose={resetDeleteState}
        onConfirmDelete={handleDeleteDialogConfirm}
        entityName={selectedEvent?.title || t('calendar.deleteDialog.entityFallback', {
          defaultValue: 'this schedule entry',
        })}
        confirmationMessage={selectedAppointmentRequest?.online_meeting_url
          ? t('calendar.deleteDialog.messageWithTeamsWarning', {
              defaultValue: 'Are you sure you want to delete this schedule entry? This action cannot be undone. This will also delete the Microsoft Teams meeting.',
            })
          : t('calendar.deleteDialog.messageSingle', {
              defaultValue: 'Are you sure you want to delete this schedule entry? This action cannot be undone.',
            })}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />
    </div>
  );
};

export default ScheduleCalendar;
