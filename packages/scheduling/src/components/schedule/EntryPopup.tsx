'use client';

import { Skeleton } from '@alga-psa/ui/components/Skeleton';

import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { calendarDisplayDates, calendarStoredDates, moveCalendarStart } from '../../lib/calendarDateDisplay';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { DrawerFooter, DrawerHeader } from '@alga-psa/ui/components/Drawer';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Switch } from '@alga-psa/ui/components/Switch';
import { ExternalLink, Check, X, Download, FileText, Video, Trash2 } from 'lucide-react';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useDrawer, DeleteEntityDialog } from "@alga-psa/ui";
import { WorkItemDrawer } from '@alga-psa/scheduling/components/time-management/time-entry/time-sheet/WorkItemDrawer';
import { IScheduleEntry, IRecurrencePattern, IEditScope, DeletionValidationResult, IVisibleCalendar } from '@alga-psa/types';
import { AddWorkItemDialog } from '@alga-psa/scheduling/components/time-management/time-entry/time-sheet/AddWorkItemDialog';
import { IWorkItem, IExtendedWorkItem } from '@alga-psa/types';
import { getWorkItemById } from '@alga-psa/scheduling/actions';
import { ProjectTaskBasicDetails } from '../shared/ProjectTaskBasicDetails';
import { ENTRY_OWNED_WORK_ITEM_TYPES, isSourceOwnedWorkItemType } from '../../lib/entryOwnedWorkItems';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import SelectedWorkItem from '@alga-psa/scheduling/components/time-management/time-entry/time-sheet/SelectedWorkItem';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { IUser } from '@shared/interfaces/user.interfaces';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import {
  approveAppointmentRequest as approveRequest,
  declineAppointmentRequest as declineRequest,
  getTeamsMeetingCapability,
  getAppointmentRequestById,
  getScheduleEntryTeamsMeeting,
  scheduleTeamsMeeting,
  IAppointmentRequest
} from '@alga-psa/scheduling/actions';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Label } from '@alga-psa/ui/components/Label';
import { useScheduleWorkItemLabel } from './useScheduleWorkItemLabel';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

const EntryPopupContext = React.createContext<EntryPopupProps | null>(null);

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const DEFAULT_ENTRY_DURATION_MS = 60 * 60 * 1000;

function durationBetween(start: Date | string, end: Date | string): number {
  const from = new Date(start).getTime();
  const to = new Date(end).getTime();
  if (isNaN(from) || isNaN(to) || to <= from) return DEFAULT_ENTRY_DURATION_MS;
  return to - from;
}

interface EntryPopupProps {
  event: IScheduleEntry | null;
  slot?: {
    start: Date | string;
    end: Date | string;
    assigned_user_ids?: string[];
    defaultAssigneeId?: string;
  };
  onClose: () => void;
  onSave: (entryData: Omit<IScheduleEntry, 'tenant'> & {
    updateType?: string;
  }) => void;
  onDelete?: (entryId: string, deleteType?: IEditScope) => Promise<DeletionValidationResult & { success: boolean; deleted?: boolean; error?: string; isPrivateError?: boolean }>;
  /**
   * Fired after a Teams meeting is attached to this entry. The server rewrote
   * the entry's notes (and, for a recurring occurrence, materialized it into a
   * new concrete entry), so events the parent fetched before the call are
   * stale — closing and reopening this popup would otherwise resurrect
   * pre-link notes or a virtual occurrence that no longer exists. The parent
   * should refetch its events. Deliberately not routed through onSave: that
   * path performs another update from the parent's stale selected event,
   * which is unsafe for virtual occurrences.
   */
  onTeamsMeetingCreated?: (meeting: { entryId: string; notes?: string }) => void;
  canAssignMultipleAgents: boolean;
  users: IUser[];
  currentUserId: string;
  loading?: boolean;
  isInDrawer?: boolean;
  error?: string | null;
  // New props for multi-user schedule logic
  canModifySchedule: boolean;
  focusedTechnicianId: string | null;
  canAssignOthers: boolean; // Derived from user_schedule:update permission in parent
  viewOnly?: boolean;
  /**
   * Group calendars the viewer can add entries to (edit or manage). When
   * non-empty, a Calendar field lets the entry be placed on one of them.
   */
  calendarOptions?: IVisibleCalendar[];
  /**
   * Every group calendar the viewer may see (including read-only ones), used
   * only to resolve the real name of an entry's calendar in read-only mode.
   */
  visibleGroupCalendars?: IVisibleCalendar[];
  /**
   * Users whose calendars the viewer may assign entries to (self plus edit
   * shares). Undefined means no delegate restriction beyond canAssignOthers.
   */
  assignableUserIds?: string[];
  /**
   * Pre-selects a work item for a NEW entry (the `slot` path), so the editor
   * opens scoped to e.g. a ticket instead of ad-hoc. Ignored when editing an
   * existing `event`.
   */
  initialWorkItem?: Omit<IWorkItem, 'tenant'> | null;
  /**
   * The entry is being edited from its work item's own page, so the work
   * item is shown as a fixed label rather than something to change.
   */
  lockWorkItem?: boolean;
  /**
   * The host already shows the work item (e.g. the agent calendar drawer's
   * header), so the dialog's own work item line would only repeat it.
   */
  hideWorkItemRow?: boolean;
}

// All-day recurrence dates share the entry's UTC calendar-date representation.
// Date pickers work in local calendar dates, so convert only at the UI boundary.
function recurrenceDateForDisplay(value: Date, allDay: boolean): Date {
  const date = new Date(value);
  return allDay ? new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) : date;
}

function recurrenceDateForStorage(value: Date): Date {
  const date = new Date(value);
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
}

const EntryPopup: React.FC<EntryPopupProps> = ({
  event,
  slot,
  onClose,
  onSave,
  onDelete,
  onTeamsMeetingCreated,
  canAssignMultipleAgents,
  users,
  currentUserId,
  loading = false,
  isInDrawer = false,
  error = null,
  // Destructure new props
  canModifySchedule,
  focusedTechnicianId,
  canAssignOthers,
  viewOnly = false,
  calendarOptions = [],
  visibleGroupCalendars = [],
  assignableUserIds,
  lockWorkItem = false,
  hideWorkItemRow = false,
  initialWorkItem = null
}) => {
  const [entryData, setEntryData] = useState<Omit<IScheduleEntry, 'tenant'>>(() => {
    if (event) {
      return {
        ...event,
        ...calendarDisplayDates(event),
        assigned_user_ids: event.assigned_user_ids,
        is_private: event.is_private || false,
      };
    } else if (slot) {
      return {
        entry_id: '',
        title: initialWorkItem?.name || '',
        scheduled_start: new Date(slot.start),
        scheduled_end: new Date(slot.end),
        notes: '',
        created_at: new Date(),
        updated_at: new Date(),
        work_item_id: initialWorkItem?.work_item_id ?? null,
        status: 'scheduled',
        work_item_type: initialWorkItem?.type ?? 'ad_hoc',
        // Use assigned_user_ids from slot if provided, otherwise default to focused technician or current user
        assigned_user_ids: slot.assigned_user_ids || (focusedTechnicianId ? [focusedTechnicianId] : [currentUserId]),
        is_private: false,
      };
    } else {
      return {
        entry_id: '',
        title: initialWorkItem?.name || '',
        scheduled_start: new Date(),
        scheduled_end: new Date(),
        notes: '',
        created_at: new Date(),
        updated_at: new Date(),
        work_item_id: initialWorkItem?.work_item_id ?? null,
        status: 'scheduled',
        work_item_type: initialWorkItem?.type ?? 'ad_hoc',
        // Default to focused technician if available, otherwise current user
        assigned_user_ids: focusedTechnicianId ? [focusedTechnicianId] : [currentUserId],
        is_private: false,
      };
    }
  });
  const [selectedWorkItem, setSelectedWorkItem] = useState<Omit<IWorkItem, 'tenant'> | null>(initialWorkItem ?? null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const [recurrencePattern, setRecurrencePattern] = useState<IRecurrencePattern | null>(null);
  const [isEditingWorkItem, setIsEditingWorkItem] = useState(false);
  const [availableWorkItems, setAvailableWorkItems] = useState<IWorkItem[]>([]);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  // Appointment request specific state
  const [isAppointmentRequest, setIsAppointmentRequest] = useState(false);
  const [appointmentRequestData, setAppointmentRequestData] = useState<IAppointmentRequest | null>(null);
  const [showDeclineForm, setShowDeclineForm] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [assignedTechnicianId, setAssignedTechnicianId] = useState<string>('');
  const [generateTeamsMeeting, setGenerateTeamsMeeting] = useState(true);
  const [teamsMeetingCapability, setTeamsMeetingCapability] = useState<{ available: boolean; reason?: string } | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  // Teams meeting attached directly to this schedule entry (not via an appointment request)
  const [entryTeamsMeeting, setEntryTeamsMeeting] = useState<{ meeting_id: string; join_url: string } | null>(null);
  const [isCreatingTeamsMeeting, setIsCreatingTeamsMeeting] = useState(false);
  // Set when creating a Teams meeting for a recurring occurrence materialized
  // it into a standalone entry: the popup then edits that concrete entry, not
  // the stale virtual occurrence id it was opened with.
  const [materializedEntryId, setMaterializedEntryId] = useState<string | null>(null);
  const { t } = useTranslation('msp/schedule');
  const { t: tTimeEntry } = useTranslation('msp/time-entry');
  const getWorkItemLabel = useScheduleWorkItemLabel();
  const { formatDate } = useFormatters();

  const endsBeforeStart = useMemo(() => {
    const start = new Date(entryData.scheduled_start);
    const end = new Date(entryData.scheduled_end);
    return !isNaN(start.getTime()) && !isNaN(end.getTime()) && end <= start;
  }, [entryData.scheduled_start, entryData.scheduled_end]);

  // The length the user actually asked for. Reading it back off the two fields
  // whenever the start moves picked up half-finished picker states — building
  // 2:35 PM out of hour/minute/period clicks passes through 2:35 AM — and baked
  // that bogus gap into the end time. It is refreshed only when the entry loads
  // or the end is edited outright, never from an in-flight start edit.
  const intendedDurationRef = useRef(
    durationBetween(entryData.scheduled_start, entryData.scheduled_end)
  );

    // Determine mode and permissions
    const isEditing = !!event;
    const isCurrentUserSoleAssignee = isEditing && event.assigned_user_ids?.length === 1 && event.assigned_user_ids[0] === currentUserId;
    const isPrivateEvent = isEditing && event.is_private;
    // Shared calendars: the server tells us whether this viewer may edit the
    // entry (delegate edit share or group calendar edit access).
    const serverAllowsEdit = isEditing && event.can_edit === true;
    // Delegates may assign to themselves and to calendars shared with edit.
    const canDelegateAssign = !canAssignOthers && (assignableUserIds?.length ?? 0) > 1;
    const isGroupCalendarEntry = Boolean(entryData.calendar_id);
    
    const canEditFields = viewOnly ? false : (
      !isEditing ||
      (canModifySchedule && (!isPrivateEvent || isCurrentUserSoleAssignee)) ||
      isCurrentUserSoleAssignee ||
      (serverAllowsEdit && !isPrivateEvent)
    );
    
    // User can modify assignment if they have the specific permission (passed as canAssignOthers)
    // or delegate edit access, AND the entry is not private OR they are the creator
    const canModifyAssignment = viewOnly ? false : (
      (canAssignOthers || canDelegateAssign || (isGroupCalendarEntry && canEditFields)) &&
      (!isPrivateEvent || isCurrentUserSoleAssignee)
    );
    const showAssigneePicker = canAssignMultipleAgents || canDelegateAssign || isGroupCalendarEntry;
    const assigneeOptions = useMemo(() => {
      if (canAssignOthers || !assignableUserIds) return users;
      const allowed = new Set([...assignableUserIds, ...(entryData.assigned_user_ids ?? [])]);
      return users.filter((user) => allowed.has(user.user_id));
    }, [assignableUserIds, canAssignOthers, entryData.assigned_user_ids, users]);
    const calendarSelectOptions = useMemo(() => {
      const options = [
        { value: 'personal', label: t('entryPopup.fields.calendarPersonal', { defaultValue: 'Personal' }) },
        ...calendarOptions.map((calendar) => ({ value: calendar.key, label: calendar.name })),
      ];
      // Keep the entry's current group calendar selectable even if the viewer
      // could not add new entries to it. Read-only viewers see the calendar's
      // real name from the calendars already visible to them; only fall back to
      // the generic label when it truly isn't in their visible set.
      if (entryData.calendar_id && !options.some((option) => option.value === entryData.calendar_id)) {
        const knownCalendar = [...calendarOptions, ...visibleGroupCalendars]
          .find((calendar) => calendar.key === entryData.calendar_id);
        options.push({
          value: entryData.calendar_id,
          label: knownCalendar?.name
            ?? t('entryPopup.fields.calendarUnavailable', { defaultValue: 'Group calendar' }),
        });
      }
      return options;
    }, [calendarOptions, visibleGroupCalendars, entryData.calendar_id, t]);
    
    // Add a message to display when a user can't edit a private event
    const privateEventMessage = isPrivateEvent && !isCurrentUserSoleAssignee
      ? t('entryPopup.alerts.privateEntryOnlyCreator', {
          defaultValue: 'This is a private entry. Only the creator can view or edit details.',
        })
      : null;

    // Detect if this is an appointment request and fetch its data
    useEffect(() => {
    const fetchAppointmentRequest = async () => {
      if (event && event.work_item_type === 'appointment_request' && event.work_item_id) {
        setIsAppointmentRequest(true);

        // Fetch the appointment request data to check its status
        const result = await getAppointmentRequestById(event.work_item_id);
        try {
          const capability = await getTeamsMeetingCapability();
          setTeamsMeetingCapability(capability);
        } catch (error) {
          console.error('Failed to load Teams meeting capability:', error);
          setTeamsMeetingCapability({ available: false, reason: 'not_configured' });
        }
        if (result.success && result.data) {
          setAppointmentRequestData(result.data);
          setGenerateTeamsMeeting(true);

            // Pre-fill assigned technician if one exists
            if (event.assigned_user_ids && event.assigned_user_ids.length > 0) {
              setAssignedTechnicianId(event.assigned_user_ids[0]);
            }

            // Fix title for approved appointment requests if it still has [Pending Request] prefix
            if (result.data.status === 'approved' && event.title.includes('[Pending Request]')) {
              const serviceName = (result.data as any).service_name;
              if (serviceName) {
                const correctedTitle = `Appointment: ${serviceName}`;
                console.log('[EntryPopup] Correcting title for approved appointment request:', {
                  oldTitle: event.title,
                  newTitle: correctedTitle
                });
                setEntryData(prev => ({
                  ...prev,
                  title: correctedTitle
                }));
              }
            }
        } else {
          console.error('Failed to fetch appointment request:', result.error);
          setAppointmentRequestData(null);
        }
    } else {
        setIsAppointmentRequest(false);
        setAppointmentRequestData(null);
        setGenerateTeamsMeeting(false);

        // Existing non-appointment entries can attach a Teams meeting directly
        // (online_meetings.schedule_entry_id). Recurring entries can't — a
        // meeting belongs to one concrete occurrence — but the capability is
        // still loaded so the disabled button can explain itself.
        if (event?.entry_id) {
          try {
            const capability = await getTeamsMeetingCapability();
            setTeamsMeetingCapability(capability);
          } catch (error) {
            console.error('Failed to load Teams meeting capability:', error);
            setTeamsMeetingCapability({ available: false, reason: 'not_configured' });
          }

          if (!event.is_recurring && !event.entry_id.includes('_')) {
            const meetingResult = await getScheduleEntryTeamsMeeting(event.entry_id);
            if (meetingResult.success) {
              setEntryTeamsMeeting(meetingResult.data
                ? { meeting_id: meetingResult.data.meeting_id, join_url: meetingResult.data.join_url }
                : null);
            } else {
              console.error('Failed to load Teams meeting for schedule entry:', meetingResult.error);
              setEntryTeamsMeeting(null);
            }
          } else {
            setEntryTeamsMeeting(null);
          }
        } else {
          setTeamsMeetingCapability(null);
          setEntryTeamsMeeting(null);
        }
      }
    };

      fetchAppointmentRequest();
    }, [event]);

    // Fetch available work items when dialog opens
  useEffect(() => {
    if (isEditingWorkItem) {
      const fetchWorkItems = async () => {
        try {
          // For existing work items, fetch them
          if (selectedWorkItem && selectedWorkItem.work_item_id && selectedWorkItem.type && selectedWorkItem.type !== 'ad_hoc') {
            const items = await getWorkItemById(selectedWorkItem.work_item_id, selectedWorkItem.type);
            if (isReturnedActionError(items)) {
              toast.error(getErrorMessage(items));
              setAvailableWorkItems([]);
            } else if (items) {
              setAvailableWorkItems([items]);
            } else {
              setAvailableWorkItems([]);
            }
          } else if (entryData.work_item_id && entryData.work_item_type && !ENTRY_OWNED_WORK_ITEM_TYPES.has(entryData.work_item_type)) {
            const items = await getWorkItemById(entryData.work_item_id, entryData.work_item_type);
            if (isReturnedActionError(items)) {
              toast.error(getErrorMessage(items));
              setAvailableWorkItems([]);
            } else if (items) {
              setAvailableWorkItems([items]);
            } else {
              setAvailableWorkItems([]);
            }
          } else {
            // For ad-hoc or no work item, clear the list
            setAvailableWorkItems([]);
          }
        } catch (error) {
          console.error('Error fetching work items:', error);
          setAvailableWorkItems([]);
          // Don't set validation errors here as it interrupts the user flow
        }
      };

      fetchWorkItems();
    } else {
      // Clear available work items when not editing to prevent stale data
      setAvailableWorkItems([]);
    }
  }, [isEditingWorkItem, selectedWorkItem, entryData.work_item_id, entryData.work_item_type]);

  // The editor must initialize against the logical target, not a slot object
  // rebuilt by the host on every render. Keyed on the slot's semantic values,
  // so a draft survives rerenders triggered by async users/viewer data while a
  // genuine target change still re-initializes.
  const slotInitializationKey = slot
    ? [
        new Date(slot.start).getTime(),
        new Date(slot.end).getTime(),
        (slot.assigned_user_ids ?? []).join(','),
        slot.defaultAssigneeId ?? '',
      ].join('|')
    : null;

  useEffect(() => {
    const initializeData = () => {
      if (event) {
        setEntryData({
          ...event,
          ...calendarDisplayDates(event),
          assigned_user_ids: event.assigned_user_ids,
          work_item_id: event.work_item_id,
        });
        const displayDates = calendarDisplayDates(event);
        intendedDurationRef.current = durationBetween(displayDates.scheduled_start, displayDates.scheduled_end);

        // Load recurrence pattern if it exists
        if (event.recurrence_pattern) {
          setRecurrencePattern({
            ...event.recurrence_pattern,
            startDate: recurrenceDateForDisplay(event.recurrence_pattern.startDate, displayDates.is_all_day === true),
            endDate: event.recurrence_pattern.endDate
              ? recurrenceDateForDisplay(event.recurrence_pattern.endDate, displayDates.is_all_day === true) : undefined,
          });
        }

        // Fetch work item information if editing an existing entry
        if (event.work_item_id && !ENTRY_OWNED_WORK_ITEM_TYPES.has(event.work_item_type)) {
          getWorkItemById(event.work_item_id, event.work_item_type).then((workItem) => {
            if (isReturnedActionError(workItem)) {
              toast.error(getErrorMessage(workItem));
              return;
            }
            if (workItem) {
              setSelectedWorkItem(workItem);
            }
          }).catch((error) => {
            handleError(error, t('entryPopup.errors.loadWorkItem', { defaultValue: 'Failed to load work item.' }));
          });
        }
      } else if (slot) {
        setEntryData({
          entry_id: '',
          title: initialWorkItem?.name || '',
          scheduled_start: new Date(slot.start),
          scheduled_end: new Date(slot.end),
          notes: '',
          created_at: new Date(),
          updated_at: new Date(),
          work_item_id: initialWorkItem?.work_item_id ?? null,
          status: 'scheduled',
          work_item_type: initialWorkItem?.type ?? 'ad_hoc',
          assigned_user_ids: slot.assigned_user_ids || (focusedTechnicianId ? [focusedTechnicianId] : [currentUserId]),
        });
        intendedDurationRef.current = durationBetween(slot.start, slot.end);
        if (initialWorkItem) {
          setSelectedWorkItem(initialWorkItem);
        }
      }
    };

    initializeData();
  }, [event, slotInitializationKey]);

  const recurrenceOptions = [
    { value: 'none', label: t('entryPopup.recurrence.options.none', { defaultValue: 'None' }) },
    { value: 'daily', label: t('entryPopup.recurrence.options.daily', { defaultValue: 'Daily' }) },
    { value: 'weekly', label: t('entryPopup.recurrence.options.weekly', { defaultValue: 'Weekly' }) },
    { value: 'monthly', label: t('entryPopup.recurrence.options.monthly', { defaultValue: 'Monthly' }) },
    { value: 'yearly', label: t('entryPopup.recurrence.options.yearly', { defaultValue: 'Yearly' }) }
  ];

  const endTypeOptions = [
    { value: 'never', label: t('entryPopup.recurrence.endOptions.never', { defaultValue: 'Never' }) },
    { value: 'date', label: t('entryPopup.recurrence.endOptions.date', { defaultValue: 'On date' }) },
    { value: 'count', label: t('entryPopup.recurrence.endOptions.count', { defaultValue: 'After' }) }
  ];

  // Note: Holidays are now automatically filtered at the backend from the unified
  // holidays table (shared with SLA system). Tenants configure their own holidays
  // in Settings > SLA > Business Hours. No hardcoded holiday list needed here.

  const handleRecurrenceChange = (value: string) => {
    if (value === 'none') {
      setRecurrencePattern(null);
    } else {
      const isDaily = value === 'daily';
      setRecurrencePattern(prev => ({
        frequency: value as IRecurrencePattern['frequency'],
        interval: 1,
        startDate: entryData.scheduled_start,
        endDate: undefined,
        count: undefined,
        workdaysOnly: isDaily ? true : undefined,
        // Holidays are automatically excluded at the backend from the tenant's holidays table
        exceptions: undefined,
        // For daily workday events, set daysOfWeek to Mon-Fri (0-4 since RRule uses 0-based index for weekdays)
        daysOfWeek: isDaily ? [0, 1, 2, 3, 4] : undefined
      }));
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    clearErrorIfSubmitted();
    setEntryData((prev) => ({
      ...prev,
      [name]: name === 'scheduled_start' || name === 'scheduled_end' ? new Date(value) : value,
    }));
  };

  const handleEditWorkItem = (event?: React.MouseEvent) => {
    event?.preventDefault();
    event?.stopPropagation();
    setIsEditingWorkItem(true);
  };

  const handleWorkItemSelect = (workItem: IWorkItem | null) => {
    clearErrorIfSubmitted();
    setSelectedWorkItem(workItem);
    setEntryData(prev => {
      // Only update title if:
      // 1. No title exists yet (empty or undefined), OR
      // 2. Current title matches the previous work item name (user hasn't customized it)
      // Note: selectedWorkItem here refers to the *previous* selection (stale closure) -
      // this is intentional for comparing against the last auto-generated title
      const shouldUpdateTitle = !prev.title?.trim() ||
        (selectedWorkItem && prev.title === selectedWorkItem.name);

      return {
        ...prev,
        work_item_id: workItem ? workItem.work_item_id : null,
        title: workItem && shouldUpdateTitle ? workItem.name : prev.title,
        work_item_type: workItem?.type || 'ad_hoc'
      };
    });
    // Clear available work items to prevent stale data
    setAvailableWorkItems([]);
    setIsEditingWorkItem(false);
  };

  const handleEndTypeChange = (value: string) => {
    setRecurrencePattern(prev => {
      if (prev === null) return null;
      return {
        ...prev,
        endDate: value === 'date' ? new Date() : undefined,
        count: value === 'count' ? 1 : undefined
      };
    });
  };

  const handleAssignedUsersChange = (userIds: string[]) => {
    clearErrorIfSubmitted();
    setEntryData(prev => {
      // If the selected user is not the current user, set is_private to false
      const isPrivate = userIds.length === 1 && userIds[0] === currentUserId ? prev.is_private : false;
      
      return {
        ...prev,
        assigned_user_ids: userIds,
        is_private: isPrivate
      };
    });
  };

  const [showRecurrenceDialog, setShowRecurrenceDialog] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [pendingDeleteScope, setPendingDeleteScope] = useState<IEditScope | undefined>(undefined);
  const [pendingUpdateData, setPendingUpdateData] = useState<Omit<IScheduleEntry, 'tenant'>>();
  const deleteConfirmationMessage = (appointmentRequestData?.online_meeting_url || entryTeamsMeeting)
    ? t('entryPopup.delete.confirmWithTeamsWarning', {
        defaultValue: 'Are you sure you want to delete this schedule entry? This action cannot be undone. This will also delete the Microsoft Teams meeting.',
      })
    : t('entryPopup.delete.confirm', {
        defaultValue: 'Are you sure you want to delete this schedule entry? This action cannot be undone.',
      });

  const renderOnlineMeetingArtifacts = () => {
    const artifacts = appointmentRequestData?.online_meeting_artifacts ?? [];
    if (artifacts.length === 0) {
      return null;
    }

    return (
      <div className="mt-block flex flex-wrap gap-toolbar">
        {artifacts.map((artifact) => {
          if (artifact.artifact_type === 'transcript' && !artifact.document_id && !artifact.download_url) {
            return null;
          }

          const label = artifact.artifact_type === 'transcript'
            ? t('entryPopup.appointmentRequest.approved.viewTranscript', {
                defaultValue: 'View transcript',
              })
            : t('entryPopup.appointmentRequest.approved.downloadRecording', {
                defaultValue: 'Download recording',
              });
          const href = artifact.download_url ?? (artifact.artifact_type === 'transcript'
            ? `/api/documents/${encodeURIComponent(artifact.document_id!)}/download`
            : `/api/online-meetings/recordings/${encodeURIComponent(artifact.artifact_id)}`);

          return (
            <Button
              key={artifact.artifact_id}
              id={`entry-popup-online-meeting-artifact-${artifact.artifact_type}-${artifact.artifact_id}`}
              asChild
              variant="outline"
              size="sm"
            >
              <a href={href} target="_blank" rel="noopener noreferrer">
                {artifact.artifact_type === 'transcript' ? (
                  <FileText className="h-4 w-4 mr-toolbar" />
                ) : (
                  <Download className="h-4 w-4 mr-toolbar" />
                )}
                {label}
              </a>
            </Button>
          );
        })}
      </div>
    );
  };

  useEffect(() => {
    if (!isDeleteDialogOpen || !event) {
      return;
    }

    const runValidation = async () => {
      setIsDeleteValidating(true);
      try {
        const result = await preCheckDeletion('schedule_entry', materializedEntryId ?? event.entry_id);
        setDeleteValidation(result);
      } catch (error) {
        console.error('Failed to validate schedule entry deletion:', error);
        setDeleteValidation({
          canDelete: false,
          code: 'VALIDATION_FAILED',
          message: t('entryPopup.delete.validationFailed', {
            defaultValue: 'Failed to validate deletion. Please try again.',
          }),
          dependencies: [],
          alternatives: []
        });
      } finally {
        setIsDeleteValidating(false);
      }
    };

    void runValidation();
  }, [event, isDeleteDialogOpen, materializedEntryId]);

  const resetDeleteState = () => {
    setShowDeleteDialog(false);
    setIsDeleteDialogOpen(false);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
    setIsDeleteProcessing(false);
    setPendingDeleteScope(undefined);
  };

  const handleDeleteConfirm = (selected?: string) => {
    if (event) {
      setPendingDeleteScope(event.is_recurring ? (selected as IEditScope) : undefined);
      setShowDeleteDialog(false);
      setIsDeleteDialogOpen(true);
    }
  };

  const handleDeleteDialogConfirm = async () => {
    if (!event || !onDelete) {
      resetDeleteState();
      onClose();
      return;
    }
    setIsDeleteProcessing(true);
    try {
      const result = await onDelete(materializedEntryId ?? event.entry_id, pendingDeleteScope);
      if (result.success) {
        resetDeleteState();
        onClose();
      } else {
        setDeleteValidation(result);
      }
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const clearErrorIfSubmitted = () => {
    if (hasAttemptedSubmit) {
      setValidationErrors([]);
    }
  };

  // Handle appointment request approval
  const handleApproveRequest = async () => {
    if (!event || !event.work_item_id) return;

    if (!assignedTechnicianId) {
      toast.error(t('entryPopup.appointmentRequest.toasts.assignTechnicianRequired', {
        defaultValue: 'Please assign a technician',
      }));
      return;
    }

    setIsProcessing(true);
    try {
      // Explicit approval date and time are both interpreted as UTC.
      const startIso = new Date(event.scheduled_start).toISOString();

      const result = await approveRequest({
        appointment_request_id: event.work_item_id,
        assigned_user_id: assignedTechnicianId,
        final_date: startIso.slice(0, 10),
        final_time: startIso.slice(11, 16),
        generate_teams_meeting: Boolean(teamsMeetingCapability?.available && generateTeamsMeeting),
      });

      if (result.success) {
        toast.success(t('entryPopup.appointmentRequest.toasts.approved', {
          defaultValue: 'Appointment request approved',
        }));
        onClose();
        // Trigger calendar refresh by calling onSave with the updated entry
        // Update the title to remove [Pending Request] prefix
        if (onSave) {
          const serviceName = appointmentRequestData ? (appointmentRequestData as any).service_name : null;
          const correctedTitle = serviceName ? `Appointment: ${serviceName}` : entryData.title;

          onSave({
            ...entryData,
            title: correctedTitle,
            assigned_user_ids: [assignedTechnicianId]
          });
        }
      } else {
        toast.error(result.error || t('entryPopup.appointmentRequest.toasts.approveFailed', {
          defaultValue: 'Failed to approve request',
        }));
      }
    } catch (error) {
      handleError(error, t('entryPopup.appointmentRequest.toasts.approveFailed', {
        defaultValue: 'Failed to approve request',
      }));
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle appointment request decline
  const handleDeclineRequest = async () => {
    if (!event || !event.work_item_id) return;

    if (!declineReason.trim()) {
      toast.error(t('entryPopup.appointmentRequest.toasts.declineReasonRequired', {
        defaultValue: 'Please provide a reason for declining',
      }));
      return;
    }

    setIsProcessing(true);
    try {
      const result = await declineRequest({
        appointment_request_id: event.work_item_id,
        decline_reason: declineReason
      });

      if (result.success) {
        toast.success(t('entryPopup.appointmentRequest.toasts.declined', {
          defaultValue: 'Appointment request declined',
        }));
        onClose();
        // Don't call onSave - the schedule entry was deleted by the decline action
        // Just refresh the calendar by calling onDelete if available
        if (onDelete && event.entry_id) {
          onDelete(event.entry_id);
        }
      } else {
        toast.error(result.error || t('entryPopup.appointmentRequest.toasts.declineFailed', {
          defaultValue: 'Failed to decline request',
        }));
      }
    } catch (error) {
      handleError(error, t('entryPopup.appointmentRequest.toasts.declineFailed', {
        defaultValue: 'Failed to decline request',
      }));
    } finally {
      setIsProcessing(false);
    }
  };

  // Attach a Teams meeting to this existing schedule entry. The server reads
  // subject/times/attendees from the saved entry and appends the join link to
  // its notes; the returned notes replace the local ones so a later Save
  // doesn't clobber the link with a stale value. For a recurring occurrence
  // the server materializes it into a standalone entry and links the meeting
  // there — the popup rebinds to that entry so a later Save or Delete targets
  // it instead of re-extracting the occurrence.
  const handleCreateTeamsMeeting = async () => {
    if (!event?.entry_id) return;

    setIsCreatingTeamsMeeting(true);
    try {
      const result = await scheduleTeamsMeeting({ scheduleEntryId: event.entry_id });
      if (result.success) {
        setEntryTeamsMeeting({ meeting_id: result.data.meeting_id, join_url: result.data.join_url });
        const linkedEntryId = result.data.schedule_entry_id;
        if (linkedEntryId && linkedEntryId !== event.entry_id) {
          setMaterializedEntryId(linkedEntryId);
          setEntryData(prev => ({
            ...prev,
            entry_id: linkedEntryId,
            is_recurring: false,
            original_entry_id: undefined,
          }));
          setRecurrencePattern(null);
        }
        if (typeof result.data.schedule_entry_notes === 'string') {
          const nextNotes = result.data.schedule_entry_notes;
          setEntryData(prev => ({ ...prev, notes: nextNotes }));
        }
        onTeamsMeetingCreated?.({
          entryId: linkedEntryId || event.entry_id,
          notes: typeof result.data.schedule_entry_notes === 'string'
            ? result.data.schedule_entry_notes
            : undefined,
        });
        toast.success(t('entryPopup.teamsMeeting.created', {
          defaultValue: 'Microsoft Teams meeting created',
        }));
      } else {
        toast.error(result.error || t('entryPopup.teamsMeeting.createFailed', {
          defaultValue: 'Failed to create Teams meeting',
        }));
      }
    } catch (error) {
      handleError(error, t('entryPopup.teamsMeeting.createFailed', {
        defaultValue: 'Failed to create Teams meeting',
      }));
    } finally {
      setIsCreatingTeamsMeeting(false);
    }
  };

  const handleSave = () => {
    if (!canEditFields && isEditing) return;
    
    setHasAttemptedSubmit(true);
    const errors: string[] = [];
    
    // Validate required fields
    if (!entryData.title?.trim() && entryData.work_item_type === 'ad_hoc') {
      errors.push(t('entryPopup.validation.titleRequiredForAdHoc', {
        defaultValue: 'Title is required for ad-hoc entries',
      }));
    }
    if (!entryData.scheduled_start) {
      errors.push(t('entryPopup.validation.startRequired', { defaultValue: 'Start date/time' }));
    }
    if (!entryData.scheduled_end) {
      errors.push(t('entryPopup.validation.endRequired', { defaultValue: 'End date/time' }));
    }
    // Group calendar entries may be unassigned; personal entries need an assignee.
    if (!entryData.calendar_id && (!entryData.assigned_user_ids || entryData.assigned_user_ids.length === 0)) {
      errors.push(t('entryPopup.validation.assigneeRequired', {
        defaultValue: 'At least one assigned user',
      }));
    }

    // Validate dates
    const startDate = new Date(entryData.scheduled_start);
    const endDate = new Date(entryData.scheduled_end);

    if (isNaN(startDate.getTime())) {
      errors.push(t('entryPopup.validation.startInvalid', { defaultValue: 'Start date is invalid' }));
    }

    if (isNaN(endDate.getTime())) {
      errors.push(t('entryPopup.validation.endInvalid', { defaultValue: 'End date is invalid' }));
    }

    if (!isNaN(startDate.getTime()) && !isNaN(endDate.getTime()) && endDate <= startDate) {
      errors.push(t('entryPopup.validation.endAfterStart', {
        defaultValue: 'End date must be after start date',
      }));
    }
    
    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }
    
    setValidationErrors([]);

    // Validate recurrence pattern dates if present
    if (recurrencePattern) {
      // Validate interval
      if (!Number.isInteger(recurrencePattern.interval) || recurrencePattern.interval < 1) {
        errors.push(t('entryPopup.validation.recurrenceIntervalPositive', {
          defaultValue: 'Recurrence interval must be a positive whole number',
        }));
      }

      // Validate count if specified
      if (recurrencePattern.count !== undefined) {
        if (!Number.isInteger(recurrencePattern.count) || recurrencePattern.count < 1) {
          errors.push(t('entryPopup.validation.recurrenceCountPositive', {
            defaultValue: 'Number of occurrences must be a positive whole number',
          }));
        }
      }

      // Validate end date if specified
      if (recurrencePattern.endDate) {
        const patternEndDate = new Date(recurrencePattern.endDate);
        if (isNaN(patternEndDate.getTime())) {
          errors.push(t('entryPopup.validation.recurrenceEndInvalid', {
            defaultValue: 'Recurrence end date is invalid',
          }));
        } else if (patternEndDate <= startDate) {
          errors.push(t('entryPopup.validation.recurrenceEndAfterStart', {
            defaultValue: 'Recurrence end date must be after start date',
          }));
        }
      }
    }
    
    // Check if we have any recurrence errors
    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }

    // Prepare entry data
    const storedDates = calendarStoredDates(entryData, event);
    const storedPattern = recurrencePattern && storedDates.is_all_day ? {
      ...recurrencePattern,
      startDate: recurrenceDateForStorage(recurrencePattern.startDate),
      endDate: recurrencePattern.endDate ? recurrenceDateForStorage(recurrencePattern.endDate) : undefined,
    } : recurrencePattern;
    const savedEntryData = {
      ...entryData,
      ...storedDates,
      recurrence_pattern: storedPattern || null,
      work_item_id: entryData.work_item_type === 'ad_hoc' ? null : entryData.work_item_id,
      status: entryData.status || 'scheduled',
      assigned_user_ids: Array.isArray(entryData.assigned_user_ids) ? entryData.assigned_user_ids : [],
      calendar_id: entryData.calendar_id || null,
      // Group calendar entries are never private.
      is_private: entryData.calendar_id ? false : entryData.is_private,
    };

    // Show recurrence options only for existing recurring events. A
    // materialized occurrence is a standalone entry now — no scope to pick.
    if (event?.is_recurring && !materializedEntryId) {
      setPendingUpdateData(savedEntryData);
      setShowRecurrenceDialog(true);
    } else {
      onSave(savedEntryData);
    }
  };

  // A new entry for a known work item is titled after it, so the dialog says
  // what is being scheduled rather than the generic "New Entry".
  const popupTitle =
    isAppointmentRequest && appointmentRequestData && appointmentRequestData.status === 'pending'
      ? t('entryPopup.title.appointmentRequest', { defaultValue: 'Appointment request' })
      : viewOnly || (isEditing && !canEditFields)
        ? t('entryPopup.title.view', { defaultValue: 'View entry' })
        : event
          ? t('entryPopup.title.edit', { defaultValue: 'Edit entry' })
          : selectedWorkItem?.name
            ? t('entryPopup.title.newForWorkItem', { defaultValue: 'Schedule {{name}}', name: selectedWorkItem.name })
            : t('entryPopup.title.new', { defaultValue: 'New entry' });

  // The host dialog and drawer both move focus on open (to their container or
  // first control); the field a user came to edit is the title, so take focus
  // after they have finished.
  useEffect(() => {
    // A new entry wants the title. An existing one is opened to read or
    // adjust, so focus rests on the dialog itself rather than ringing the
    // first control the host happened to focus.
    const timer = setTimeout(() => {
      if (!viewOnly && !event) {
        titleInputRef.current?.focus({ preventScroll: true });
        return;
      }
      const dialog = titleInputRef.current?.closest<HTMLElement>('[role="dialog"]');
      dialog?.focus({ preventScroll: true });
    }, 50);
    return () => clearTimeout(timer);
  }, [viewOnly, event]);

  // With assignment locked (the agent calendar drawer), the picker is hidden,
  // so the caption says who the entry is for.
  const lockedAssigneeNames = !canAssignMultipleAgents && !canAssignOthers
    ? (entryData.assigned_user_ids ?? [])
        .map((id) => users.find((user) => user.user_id === id))
        .filter((user): user is IUser => Boolean(user))
        .map((user) => `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim())
        .filter(Boolean)
        .join(', ') || null
    : null;

  const durationLabel = (() => {
    if (!entryData.scheduled_start || !entryData.scheduled_end || endsBeforeStart) return '';
    const minutes = Math.round(durationBetween(entryData.scheduled_start, entryData.scheduled_end) / 60000);
    if (minutes <= 0) return '';
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours === 0) return t('entryPopup.duration.minutes', { defaultValue: '{{count}} min', count: rest });
    if (rest === 0) return t('entryPopup.duration.hours', { defaultValue: '{{count}} h', count: hours });
    return t('entryPopup.duration.hoursMinutes', { defaultValue: '{{hours}} h {{minutes}} min', hours, minutes: rest });
  })();

  // Someone booked on a task who cannot open its project gets the basic details here; there is nothing to open.
  const basicTaskDetails = (selectedWorkItem as IExtendedWorkItem | null)?.basic_details_only
    ? selectedWorkItem as IExtendedWorkItem
    : null;
  const showDetailsButton = Boolean(
    !basicTaskDetails &&
    event && event.work_item_type &&
    (event.work_item_type === 'ticket' || event.work_item_type === 'project_task' || event.work_item_type === 'interaction') &&
    event.work_item_id
  );
  const showDeleteButton = Boolean(
    event && onDelete && !viewOnly && event.can_edit !== false && (!event.is_private || isCurrentUserSoleAssignee)
  );
  const startDelete = () => {
    if (!event) return;
    setDeleteValidation(null);
    setPendingDeleteScope(undefined);
    if (event.is_recurring && !materializedEntryId) {
      setShowDeleteDialog(true);
      return;
    }
    setIsDeleteDialogOpen(true);
  };

  // The pinned button row of whichever overlay holds the form.
  const Footer = isInDrawer ? DrawerFooter : DialogFooter;

  // Create the content of the form
  const content = (
    <form onSubmit={(e) => { e.preventDefault(); handleSave(); }} className="flex flex-col" noValidate>
      {isInDrawer && (
        <DrawerHeader title={popupTitle} />
      )}
      <div className="flex-1 space-y-block overflow-y-auto">
        {hasAttemptedSubmit && validationErrors.length > 0 && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>
              <p className="font-medium mb-head">
                {t('entryPopup.validation.summaryTitle', {
                  defaultValue: 'Please fill in the required fields:',
                })}
              </p>
              <ul className="list-disc list-inside space-y-fact">
                {validationErrors.map((err, index) => (
                  <li key={index}>{err}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
      </div>  
        {/* Display message for private events */}
        {privateEventMessage && (
          <Alert variant="warning" className="mb-block">
            <AlertDescription>{privateEventMessage}</AlertDescription>
          </Alert>
        )}

        {/* Info badge for approved appointment requests */}
        {isAppointmentRequest && event && appointmentRequestData && appointmentRequestData.status === 'approved' && (
          <Alert variant="success" className="mb-block">
            <AlertDescription>
              <p className="font-medium">
                {t('entryPopup.appointmentRequest.approved.title', {
                  defaultValue: 'Approved appointment',
                })}
              </p>
              <p className="text-sm mt-fact">
                {appointmentRequestData.approved_at
                  ? t('entryPopup.appointmentRequest.approved.descriptionWithDate', {
                      defaultValue: 'This appointment originated from a client request and was approved on {{date}}.',
                      date: formatDate(new Date(appointmentRequestData.approved_at), { dateStyle: 'medium' }),
                    })
                  : t('entryPopup.appointmentRequest.approved.description', {
                    defaultValue: 'This appointment originated from a client request.',
                  })}
              </p>
              {appointmentRequestData.online_meeting_url && (
                <div className="mt-block">
                  <Button
                    id="join-teams-meeting-entry-popup"
                    type="button"
                    variant="outline"
                    onClick={() => window.open(appointmentRequestData.online_meeting_url!, '_blank', 'noopener,noreferrer')}
                  >
                    <ExternalLink className="h-4 w-4 mr-toolbar" />
                    {t('entryPopup.appointmentRequest.approved.joinTeamsMeeting', {
                      defaultValue: 'Join Teams meeting',
                    })}
                  </Button>
                  {renderOnlineMeetingArtifacts()}
                </div>
              )}
            </AlertDescription>
          </Alert>
        )}

        {/* Requester info — shown for any appointment-request entry when useful fields are populated */}
        {isAppointmentRequest && appointmentRequestData && (() => {
          const ar = appointmentRequestData as any;
          const companyLabel = ar.is_authenticated ? ar.client_company_name : ar.company_name;
          const contactName = ar.contact_name || (!ar.is_authenticated ? ar.requester_name : null);
          const contactEmail = ar.contact_email || (!ar.is_authenticated ? ar.requester_email : null);
          const contactPhone = !ar.is_authenticated ? ar.requester_phone : null;
          if (!companyLabel && !contactName && !contactEmail && !contactPhone) return null;
          return (
            <div className="mb-block rounded border border-gray-200 bg-gray-50 p-tile">
              <p className="text-sm font-semibold text-gray-700 mb-head">
                {t('entryPopup.appointmentRequest.requesterInfo.title', { defaultValue: 'Requester info' })}
              </p>
              <div className="grid grid-cols-2 gap-x-block gap-y-fact text-sm">
                {companyLabel && (
                  <div>
                    <div className="text-xs text-gray-500">
                      {t('entryPopup.appointmentRequest.requesterInfo.company', { defaultValue: 'Company' })}
                    </div>
                    <div>{companyLabel}</div>
                  </div>
                )}
                {contactName && (
                  <div>
                    <div className="text-xs text-gray-500">
                      {t('entryPopup.appointmentRequest.requesterInfo.name', { defaultValue: 'Name' })}
                    </div>
                    <div>{contactName}</div>
                  </div>
                )}
                {contactEmail && (
                  <div>
                    <div className="text-xs text-gray-500">
                      {t('entryPopup.appointmentRequest.requesterInfo.email', { defaultValue: 'Email' })}
                    </div>
                    <div>
                      <a href={`mailto:${contactEmail}`} className="text-blue-600 hover:underline break-all">
                        {contactEmail}
                      </a>
                    </div>
                  </div>
                )}
                {contactPhone && (
                  <div>
                    <div className="text-xs text-gray-500">
                      {t('entryPopup.appointmentRequest.requesterInfo.phone', { defaultValue: 'Phone' })}
                    </div>
                    <div>
                      <a href={`tel:${contactPhone}`} className="text-blue-600 hover:underline">
                        {contactPhone}
                      </a>
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        {/* Status display for declined/cancelled appointment requests */}
        {isAppointmentRequest && event && appointmentRequestData && (appointmentRequestData.status === 'declined' || appointmentRequestData.status === 'cancelled') && (
          <div className="space-y-field">
            <Alert variant={appointmentRequestData.status === 'declined' ? 'destructive' : 'default'}>
              <AlertDescription>
                <p className="font-medium">
                  {appointmentRequestData.status === 'declined'
                    ? t('entryPopup.appointmentRequest.declined.title', {
                        defaultValue: 'Declined appointment request',
                      })
                    : t('entryPopup.appointmentRequest.cancelled.title', {
                        defaultValue: 'Cancelled appointment request',
                      })}
                </p>
                <p className="text-sm mt-fact">
                  {appointmentRequestData.status === 'declined' && appointmentRequestData.declined_reason
                    ? t('entryPopup.appointmentRequest.declined.descriptionWithReason', {
                        defaultValue: 'This appointment request was declined: {{reason}}',
                        reason: appointmentRequestData.declined_reason,
                      })
                    : appointmentRequestData.status === 'declined'
                      ? t('entryPopup.appointmentRequest.declined.description', {
                          defaultValue: 'This appointment request was declined.',
                        })
                      : null}
                  {appointmentRequestData.status === 'cancelled' &&
                    t('entryPopup.appointmentRequest.cancelled.description', {
                      defaultValue: 'This appointment request was cancelled by the client.',
                    })}
                </p>
              </AlertDescription>
            </Alert>

            <div>
              <Label>
                {t('entryPopup.appointmentRequest.requestedDateTimeLabel', {
                  defaultValue: 'Requested date & time',
                })}
              </Label>
              <div className="text-sm bg-gray-50 p-tile rounded border">
                {formatDate(new Date(event.scheduled_start), { dateStyle: 'medium', timeStyle: 'short' })} - {formatDate(new Date(event.scheduled_end), { timeStyle: 'short' })}
              </div>
            </div>

            {event.notes && (
              <div>
                <Label>{t('entryPopup.fields.notes', { defaultValue: 'Notes' })}</Label>
                <div className="text-sm bg-gray-50 p-tile rounded border whitespace-pre-wrap">
                  {event.notes}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Appointment Request Approval UI - Only for PENDING requests */}
        {isAppointmentRequest && event && appointmentRequestData && appointmentRequestData.status === 'pending' && (
          <div className="space-y-field">
                <Alert className="border-rose-200 bg-rose-50">
                  <AlertDescription>
                    <p className="font-medium text-rose-900">
                      {t('entryPopup.appointmentRequest.pending.title', {
                        defaultValue: 'Pending appointment request',
                      })}
                    </p>
                    <p className="text-sm text-rose-700 mt-fact">
                      {t('entryPopup.appointmentRequest.pending.description', {
                        defaultValue: 'This is an appointment request from a client. You can approve or decline it below.',
                      })}
                    </p>
                  </AlertDescription>
                </Alert>

                <div>
                  <UserPicker
                    id="assign-technician-request"
                    label={t('entryPopup.appointmentRequest.assignTechnicianLabel', {
                      defaultValue: 'Assign technician *',
                    })}
                    users={users}
                    value={assignedTechnicianId}
                    onValueChange={setAssignedTechnicianId}
                    getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                    placeholder={t('entryPopup.appointmentRequest.assignTechnicianPlaceholder', {
                      defaultValue: 'Select technician',
                    })}
                    userTypeFilter="internal"
                    buttonWidth="full"
                  />
                </div>

                {teamsMeetingCapability?.available && (
                  <div>
                    <Switch
                      id="generate-teams-meeting-entry-popup"
                      checked={generateTeamsMeeting}
                      onCheckedChange={setGenerateTeamsMeeting}
                      label={t('entryPopup.appointmentRequest.generateTeamsMeeting', {
                        defaultValue: 'Generate Microsoft Teams meeting link',
                      })}
                    />
                  </div>
                )}

                <div>
                  <Label>
                    {t('entryPopup.appointmentRequest.scheduledDateTimeLabel', {
                      defaultValue: 'Scheduled date & time',
                    })}
                  </Label>
                  <div className="text-sm bg-gray-50 p-tile rounded border">
                    {formatDate(new Date(event.scheduled_start), { dateStyle: 'medium', timeStyle: 'short' })} - {formatDate(new Date(event.scheduled_end), { timeStyle: 'short' })}
                  </div>
                </div>

                <div>
                  <Label>{t('entryPopup.fields.notes', { defaultValue: 'Notes' })}</Label>
                  <div className="text-sm bg-gray-50 p-tile rounded border whitespace-pre-wrap">
                    {event.notes || t('entryPopup.appointmentRequest.noNotes', {
                      defaultValue: 'No notes provided',
                    })}
                  </div>
                </div>

                {!showDeclineForm ? (
                  <div className="flex gap-toolbar">
                    <Button
                      id="approve-appointment-request"
                      onClick={handleApproveRequest}
                      disabled={isProcessing || !assignedTechnicianId}
                      className="flex-1"
                      type="button"
                    >
                      <Check className="h-4 w-4 mr-toolbar" />
                      {t('entryPopup.appointmentRequest.actions.approve', { defaultValue: 'Approve' })}
                    </Button>
                    <Button
                      id="decline-appointment-request-show"
                      variant="outline"
                      onClick={() => setShowDeclineForm(true)}
                      disabled={isProcessing}
                      className="flex-1"
                      type="button"
                    >
                      <X className="h-4 w-4 mr-toolbar" />
                      {t('entryPopup.appointmentRequest.actions.decline', { defaultValue: 'Decline' })}
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-field pt-field border-t">
                    <div>
                      <Label htmlFor="decline-reason">
                        {t('entryPopup.appointmentRequest.declineReasonLabel', {
                          defaultValue: 'Reason for declining *',
                        })}
                      </Label>
                      <TextArea
                        id="decline-reason"
                        value={declineReason}
                        onChange={(e) => setDeclineReason(e.target.value)}
                        placeholder={t('entryPopup.appointmentRequest.declineReasonPlaceholder', {
                          defaultValue: 'Please provide a reason for declining this request...',
                        })}
                        rows={4}
                      />
                    </div>

                    <div className="flex gap-toolbar">
                      <Button
                        id="confirm-decline-request"
                        variant="destructive"
                        onClick={handleDeclineRequest}
                        disabled={isProcessing || !declineReason.trim()}
                        className="flex-1"
                        type="button"
                      >
                        <X className="h-4 w-4 mr-toolbar" />
                        {t('entryPopup.appointmentRequest.actions.confirmDecline', {
                          defaultValue: 'Confirm decline',
                        })}
                      </Button>
                      <Button
                        id="cancel-decline-request"
                        variant="outline"
                        onClick={() => {
                          setShowDeclineForm(false);
                          setDeclineReason('');
                        }}
                        disabled={isProcessing}
                        className="flex-1"
                        type="button"
                      >
                        {t('entryPopup.actions.cancel', { defaultValue: 'Cancel' })}
                      </Button>
                    </div>
                  </div>
                )}
          </div>
        )}

        {/* Regular Edit Form - show if NOT an appointment request OR if it's an approved appointment request */}
        {(!isAppointmentRequest || (appointmentRequestData && appointmentRequestData.status === 'approved')) && (
        <div className="min-w-0 space-y-field">
          <div className="relative">
            {viewOnly || !canEditFields || lockWorkItem || isSourceOwnedWorkItemType(entryData.work_item_type) ? (
              <div className="flex justify-between items-start gap-block">
                {selectedWorkItem ? (
                  <div className="min-w-0 flex-1 text-sm text-gray-500 space-y-0.5">
                    {!hideWorkItemRow && (
                    <div className="flex items-center justify-between gap-toolbar">
                      <div className="min-w-0 truncate">
                        <span>{getWorkItemLabel(selectedWorkItem.type)}</span>
                        <span aria-hidden="true"> · </span>
                        <span className="text-[rgb(var(--color-text-800))]">{selectedWorkItem.name}</span>
                      </div>
                      {showDetailsButton && event && <OpenDrawerButton event={event} />}
                    </div>
                    )}
                    {lockedAssigneeNames && (
                      <div id="entry-popup-technician" className="truncate">
                        {t('entryPopup.fields.technician', { defaultValue: 'Technician' })}
                        <span aria-hidden="true"> · </span>
                        <span className="text-[rgb(var(--color-text-800))]">{lockedAssigneeNames}</span>
                      </div>
                    )}
                  </div>
                ) : isSourceOwnedWorkItemType(entryData.work_item_type) ? (
                  // A deal step's entry is written from the opportunity's plan;
                  // the work item is not swappable here, so a read-only label
                  // stands in for the picker.
                  <div>
                    <div className="font-medium">{entryData.title}</div>
                    <div className="text-sm text-gray-500">
                      {getWorkItemLabel(entryData.work_item_type)}
                    </div>
                  </div>
                ) : entryData.work_item_id && !ENTRY_OWNED_WORK_ITEM_TYPES.has(entryData.work_item_type) ? (
                  // The linked work item is still loading; showing the ad-hoc
                  // label here flashed a wrong answer before the right one.
                  <Skeleton
                    id="entry-popup-work-item-loading"
                    className="h-5 w-48"
                    role="status"
                    aria-label={t('entryPopup.workItem.loading', { defaultValue: 'Loading work item…' })}
                  />
                ) : (
                  <span className="font-bold text-[rgb(var(--color-text-900))]">
                    {t('entryPopup.workItem.adHocFallback', {
                      defaultValue: 'Ad-hoc entry (no work item)',
                    })}
                  </span>
                )}
                {showDetailsButton && event && !selectedWorkItem && <OpenDrawerButton event={event} />}
              </div>
            ) : !selectedWorkItem && entryData.work_item_id && !ENTRY_OWNED_WORK_ITEM_TYPES.has(entryData.work_item_type) ? (
              // Same as the read-only branch: the linked work item is still
              // loading, so don't flash the ad-hoc label in its place.
              <div className="flex items-center">
                <Skeleton
                  id="entry-popup-work-item-loading"
                  className="h-5 w-48"
                  role="status"
                  aria-label={t('entryPopup.workItem.loading', { defaultValue: 'Loading work item…' })}
                />
              </div>
            ) : (
              <div className="flex items-center gap-toolbar">
                <div className="min-w-0 flex-1">
                  {selectedWorkItem ? (
                    <div className="flex justify-between items-center gap-toolbar">
                      <div className="min-w-0">
                        <div className="font-medium">{selectedWorkItem.name}</div>
                        <div className="text-sm text-[rgb(var(--color-text-500))]">
                          {getWorkItemLabel(selectedWorkItem.type)}
                        </div>
                      </div>
                      <Button onClick={handleEditWorkItem} variant="outline" size="sm" id="edit-work-item-button">
                        {tTimeEntry('common.actions.change', { defaultValue: 'Change' })}
                      </Button>
                    </div>
                  ) : (
                    <SelectedWorkItem workItem={null} onEdit={handleEditWorkItem} />
                  )}
                </div>
                {showDetailsButton && event && <OpenDrawerButton event={event} />}
              </div>
            )}
            {isEditingWorkItem && (
              <AddWorkItemDialog
                isOpen={isEditingWorkItem}
                onClose={() => {
                  setIsEditingWorkItem(false);
                  setAvailableWorkItems([]);
                }}
                onAdd={(workItem) => {
                  handleWorkItemSelect(workItem);
                }}
                availableWorkItems={availableWorkItems}
              />
            )}
          </div>

          {basicTaskDetails && (
            <ProjectTaskBasicDetails
              projectName={basicTaskDetails.project_name}
              clientName={basicTaskDetails.client_name}
              startDate={basicTaskDetails.start_date}
              dueDate={basicTaskDetails.due_date}
              statusName={basicTaskDetails.status_name}
            />
          )}

          <div className="space-y-field">
          <div>
            <label htmlFor="title" className="block text-sm font-medium text-gray-700 mb-label">
              {t('entryPopup.fields.title', { defaultValue: 'Title' })}
            </label>
            <Input
              id="title"
              name="title"
              value={entryData.title}
              onChange={handleInputChange}
              ref={titleInputRef}
              className=""
              disabled={!canEditFields} // Disable based on permissions
            />
          </div>
          {(calendarOptions.length > 0 || entryData.calendar_id) && (
            <div>
              <CustomSelect
                id="entry-calendar-select"
                label={t('entryPopup.fields.calendar', { defaultValue: 'Calendar' })}
                options={calendarSelectOptions}
                value={entryData.calendar_id || 'personal'}
                onValueChange={(value) => {
                  clearErrorIfSubmitted();
                  setEntryData(prev => ({
                    ...prev,
                    calendar_id: value === 'personal' ? null : value,
                    is_private: value === 'personal' ? prev.is_private : false,
                  }));
                }}
                disabled={!canEditFields}
              />
            </div>
          )}
          {(showAssigneePicker || (entryData.assigned_user_ids?.length === 1 && entryData.assigned_user_ids[0] === currentUserId)) && (
          <div className="flex flex-col gap-field sm:flex-row sm:items-start">
            {showAssigneePicker && (
              <div className="flex-1">
                <label htmlFor="assigned_users" className="block text-sm font-medium text-gray-700 mb-label">
                  {isGroupCalendarEntry
                    ? t('entryPopup.fields.assignedUsersOptional', { defaultValue: 'Assigned users' })
                    : t('entryPopup.fields.assignedUsers', { defaultValue: 'Assigned users *' })}
                </label>
                <UserPicker
                  value={entryData.assigned_user_ids?.[0] || (isGroupCalendarEntry ? '' : currentUserId)}
                  onValueChange={(userId) => handleAssignedUsersChange(userId ? [userId] : [])}
                  users={assigneeOptions}
                  getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                  // Disable if loading OR if user lacks permission to assign others
                  disabled={loading || !canModifyAssignment}
                />
              </div>
            )}
            {/* Only show private switch for personal entries of the current user */}
            {!isGroupCalendarEntry && entryData.assigned_user_ids?.length === 1 && entryData.assigned_user_ids[0] === currentUserId && (
              <div className="flex-1 flex items-end">
                  <Switch
                    id="is-private"
                    checked={entryData.is_private || false}
                    onCheckedChange={(checked) => {
                      setEntryData(prev => ({
                        ...prev,
                        is_private: checked
                      }));
                    }}
                  label={t('entryPopup.fields.privateEntry', {
                    defaultValue: 'Private entry (not visible to other users)',
                  })}
                  disabled={!canEditFields}
                />
              </div>
            )}
          </div>
          )}
          <div className="flex flex-col gap-field sm:flex-row">
            <div className="flex-1">
              <label className="block text-sm font-medium text-gray-700">
                {t('entryPopup.fields.start', { defaultValue: 'Start *' })}
              </label>
              <DateTimePicker
                id="scheduled_start"
                value={entryData.scheduled_start}
                onChange={(date) => {
                  // Moving the start used to leave an appointment that finishes
                  // before it begins. The end now rides along at the length the
                  // user asked for, which also makes the result independent of
                  // the order the hour/minute/period buttons were clicked in.
                  if (isNaN(date.getTime())) return;
                  setEntryData(prev => ({
                    ...prev,
                    scheduled_start: date,
                    scheduled_end: moveCalendarStart(date, prev, event, intendedDurationRef.current)
                  }));
                }}
                className="mt-label"
                disabled={!canEditFields} // Disable based on permissions
              />
            </div>
            <div className="flex-1">
              <label className="block text-sm font-medium text-gray-700">
                {t('entryPopup.fields.end', { defaultValue: 'End *' })}
                {/* Always rendered: letting this appear and disappear resized the
                    dialog under an open time popover, moving the rows mid-click. */}
                <span
                  id="schedule-time-hint"
                  className={`ml-2 text-xs font-normal ${endsBeforeStart ? 'text-red-500' : 'text-gray-500'}`}
                >
                  {endsBeforeStart
                    ? t('entryPopup.validation.endAfterStart', {
                        defaultValue: 'End date must be after start date',
                      })
                    : durationLabel}
                </span>
              </label>
              <DateTimePicker
                id="scheduled_end"
                value={entryData.scheduled_end}
                onChange={(date) => {
                  // Editing the end outright is the only thing that redefines
                  // how long the entry is meant to be; an end that lands before
                  // the start is flagged inline instead of poisoning the length.
                  if (!isNaN(date.getTime()) && date > new Date(entryData.scheduled_start)) {
                    intendedDurationRef.current = durationBetween(entryData.scheduled_start, date);
                  }
                  setEntryData(prev => ({
                    ...prev,
                    scheduled_end: date
                  }));
                }}
                className="mt-label"
                minDate={entryData.scheduled_start}
                disabled={!canEditFields} // Disable based on permissions
              />
            </div>
          </div>
          <div>
            <label htmlFor="notes" className="block text-sm font-medium text-gray-700 mb-label">
              {t('entryPopup.fields.notes', { defaultValue: 'Notes' })}
            </label>
            <TextArea
              id="notes"
              name="notes"
              value={entryData.notes}
              onChange={handleInputChange}
              placeholder={t('entryPopup.fields.notesPlaceholder', { defaultValue: 'Anything the technician should know before starting' })}
              rows={3}
              className=""
              disabled={!canEditFields} // Disable based on permissions
            />
          </div>
          {/* Teams meeting attached directly to this entry */}
          {isEditing && !isAppointmentRequest && (
            entryTeamsMeeting ? (
              <div>
                <Button
                  id="join-entry-teams-meeting-button"
                  type="button"
                  variant="outline"
                  onClick={() => window.open(entryTeamsMeeting.join_url, '_blank', 'noopener,noreferrer')}
                >
                  <ExternalLink className="h-4 w-4 mr-toolbar" />
                  {t('entryPopup.teamsMeeting.join', { defaultValue: 'Join Teams meeting' })}
                </Button>
              </div>
            ) : teamsMeetingCapability?.available && event?.is_recurring && !event.entry_id.includes('_') ? (
              <div>
                <Tooltip
                  content={t('entryPopup.teamsMeeting.recurringUnsupported', {
                    defaultValue: 'Teams meetings can only be added to standalone entries, not recurring series.',
                  })}
                >
                  <span className="inline-block">
                    <Button
                      id="create-teams-meeting-button"
                      type="button"
                      variant="outline"
                      disabled
                    >
                      <Video className="h-4 w-4 mr-toolbar" />
                      {t('entryPopup.teamsMeeting.create', { defaultValue: 'Create Teams meeting' })}
                    </Button>
                  </span>
                </Tooltip>
              </div>
            ) : teamsMeetingCapability?.available && canEditFields ? (
              <div>
                <Button
                  id="create-teams-meeting-button"
                  type="button"
                  variant="outline"
                  onClick={handleCreateTeamsMeeting}
                  disabled={isCreatingTeamsMeeting}
                >
                  <Video className="h-4 w-4 mr-toolbar" />
                  {isCreatingTeamsMeeting
                    ? t('entryPopup.teamsMeeting.creating', { defaultValue: 'Creating Teams meeting…' })
                    : t('entryPopup.teamsMeeting.create', { defaultValue: 'Create Teams meeting' })}
                </Button>
              </div>
            ) : null
          )}
        </div>
        {/* LEVERAGE: pattern recurrence-engine — inline recurrence UI should move onto RecurrenceRuleEditor / shared/lib/recurrence */}
        <div className="relative z-10">
          <CustomSelect
            label={t('entryPopup.recurrence.label', { defaultValue: 'Recurrence' })}
            value={recurrencePattern?.frequency || 'none'}
            onValueChange={handleRecurrenceChange}
            options={recurrenceOptions}
            containerClassName="mb-0"
            disabled={!canEditFields} // Disable based on permissions
          />
        </div>
        {recurrencePattern && (
          <div className="space-y-field">
            <div className="flex gap-field">
              <div className="flex-1">
                <label htmlFor="interval" className="block text-sm font-medium text-gray-700 mb-label">
                  {t('entryPopup.recurrence.intervalLabel', { defaultValue: 'Interval' })}
                </label>
                <NumericInput
                  id="interval"
                  maxDecimals={0}
                  value={recurrencePattern.interval}
                  onChange={(value) => {
                    // An emptied field keeps the last number
                    if (!value) return;
                    setRecurrencePattern(prev => {
                      if (prev === null) return null;
                      return { ...prev, interval: value };
                    });
                  }}
                  min={1}
                  max={100}
                  className=""
                  disabled={!canEditFields} // Disable based on permissions
                />
              </div>
              <div className="flex-1">
                <CustomSelect
                  label={t('entryPopup.recurrence.endLabel', { defaultValue: 'End' })}
                  value={recurrencePattern.endDate ? 'date' : recurrencePattern.count ? 'count' : 'never'}
                  onValueChange={handleEndTypeChange}
                  options={endTypeOptions}
                  containerClassName="mb-0"
                  disabled={!canEditFields} // Disable based on permissions
                />
              </div>
            </div>
            {recurrencePattern.endDate && (
              <div>
                <label htmlFor="endDate" className="block text-sm font-medium text-gray-700 mb-label">
                  {t('entryPopup.recurrence.endDateLabel', { defaultValue: 'End date' })}
                </label>
                <DatePicker
                  id="endDate"
                  value={recurrencePattern.endDate instanceof Date ? recurrencePattern.endDate : new Date(recurrencePattern.endDate)}
                  onChange={(date: Date) => setRecurrencePattern(prev => {
                    if (prev === null) return null;
                    return { ...prev, endDate: date };
                  })}
                  disabled={!canEditFields}
                />
              </div>
            )}
            {recurrencePattern.count && (
              <div>
                <label htmlFor="count" className="block text-sm font-medium text-gray-700 mb-label">
                  {t('entryPopup.recurrence.occurrencesLabel', { defaultValue: 'Occurrences' })}
                </label>
                <NumericInput
                  id="count"
                  maxDecimals={0}
                  value={recurrencePattern.count}
                  onChange={(value) => {
                    // An emptied field keeps the last number
                    if (!value) return;
                    setRecurrencePattern(prev => {
                      if (prev === null) return null;
                      return { ...prev, count: value };
                    });
                  }}
                  min={1}
                  max={100}
                  className=""
                  disabled={!canEditFields} // Disable based on permissions
                />
              </div>
            )}
            {recurrencePattern.frequency === 'daily' && (
              <div className="flex items-center gap-toolbar">
                <Switch
                  id="workdays-only"
                  checked={recurrencePattern.workdaysOnly ?? true}
                  onCheckedChange={(checked) => setRecurrencePattern(prev => {
                    if (prev === null) return null;
                    return {
                      ...prev,
                      workdaysOnly: checked,
                      // Update daysOfWeek based on the switch
                      // Holidays are automatically excluded at the backend from the tenant's holidays table
                      daysOfWeek: checked ? [0, 1, 2, 3, 4] : undefined
                    };
                  })}
                  label={t('entryPopup.recurrence.workdaysOnly', {
                    defaultValue: 'Workdays only (Mon-Fri, excluding holidays)',
                  })}
                  disabled={!canEditFields} // Disable based on permissions
                />
              </div>
            )}
          </div>
        )}
        </div>
        )}

      <Footer className="items-center">
        {/* Destructive action sits apart from the primary pair, styled as a quiet action. */}
        {showDeleteButton && (
          <Button
            id="delete-entry-btn"
            type="button"
            variant="ghost"
            className="mr-auto gap-1 text-red-500 hover:text-red-600 hover:bg-red-500/10"
            onClick={startDelete}
          >
            <Trash2 className="w-4 h-4" />
            {t('entryPopup.actions.delete', { defaultValue: 'Delete entry' })}
          </Button>
        )}
        {/* Only show Cancel/Close button if not in a drawer, since the drawer will have its own close button */}
        {!isInDrawer && (
          <Button id="cancel-entry-btn" onClick={onClose} variant="outline">
            {t('entryPopup.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
        )}

        {/* Buttons section - different for appointment requests vs regular entries */}
        {viewOnly || (isAppointmentRequest && appointmentRequestData && appointmentRequestData.status !== 'approved') ? (
          <Button
            id="close-entry-btn"
            onClick={onClose}
          >
            {t('entryPopup.actions.close', { defaultValue: 'Close' })}
          </Button>
        ) : (
          <FormActions
            id="schedule-entry"
            saveId="save-entry-btn"
            mode={isEditing ? 'edit' : 'create'}
            saveDisabled={isEditing && !canEditFields}
          />
        )}
      </Footer>
    </form>
  );

  // Provide the context value to child components
  const contextValue: EntryPopupProps = {
    event,
    slot,
    onClose,
    onSave,
    onDelete,
    onTeamsMeetingCreated,
    canAssignMultipleAgents,
    users,
    currentUserId,
    loading,
    isInDrawer,
    error,
    canModifySchedule,
    focusedTechnicianId,
    canAssignOthers,
    viewOnly
  };

  // When already in a drawer or dialog context, don't wrap in another Dialog
  const shouldWrapInDialog = !isInDrawer;

  if (!shouldWrapInDialog) {
    return (
      <EntryPopupContext value={contextValue}>
        {content}
      </EntryPopupContext>
    );
  }

  return (
    <Dialog
      isOpen={true}
      onClose={onClose}
      hideCloseButton={false}
      className="max-w-[640px]"
      title={popupTitle}
    >
      <EntryPopupContext value={contextValue}>
        {content}
      </EntryPopupContext>
      
      <ConfirmationDialog
        className="max-w-[450px]"
        isOpen={showDeleteDialog}
        onConfirm={handleDeleteConfirm}
        onClose={() => setShowDeleteDialog(false)}
        title={t('entryPopup.delete.scopeDialog.title', { defaultValue: 'Delete schedule entry' })}
        message={t('entryPopup.delete.scopeDialog.message', { defaultValue: 'Select which events to delete:' })}
        options={[
          { value: IEditScope.SINGLE, label: t('entryPopup.scopeOptions.single', { defaultValue: 'Only this event' }) },
          { value: IEditScope.FUTURE, label: t('entryPopup.scopeOptions.future', { defaultValue: 'This and future events' }) },
          { value: IEditScope.ALL, label: t('entryPopup.scopeOptions.all', { defaultValue: 'All events' }) }
        ]}
        confirmLabel={t('entryPopup.delete.scopeDialog.confirm', { defaultValue: 'Continue' })}
      />

      <DeleteEntityDialog
        id={event ? `delete-entry-${event.entry_id}` : 'delete-entry-dialog'}
        isOpen={isDeleteDialogOpen}
        onClose={resetDeleteState}
        onConfirmDelete={handleDeleteDialogConfirm}
        entityName={event?.title || t('entryPopup.delete.entityFallback', { defaultValue: 'this schedule entry' })}
        confirmationMessage={deleteConfirmationMessage}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />

      <ConfirmationDialog
        className="max-w-[450px]"
        isOpen={showRecurrenceDialog}
        onClose={() => setShowRecurrenceDialog(false)}
        onConfirm={async (updateType) => {
          if (pendingUpdateData) {
            onSave({...pendingUpdateData, updateType: updateType as IEditScope});
            setShowRecurrenceDialog(false);
          }
        }}
        title={t('entryPopup.recurrence.applyDialog.title', { defaultValue: 'Apply changes to' })}
        message={t('entryPopup.recurrence.applyDialog.message', { defaultValue: 'Select which events to update:' })}
        options={[
          { value: IEditScope.SINGLE, label: t('entryPopup.scopeOptions.single', { defaultValue: 'Only this event' }) },
          { value: IEditScope.FUTURE, label: t('entryPopup.scopeOptions.future', { defaultValue: 'This and future events' }) },
          { value: IEditScope.ALL, label: t('entryPopup.scopeOptions.all', { defaultValue: 'All events' }) }
        ]}
        id="recurrence-edit-dialog"
      />
    </Dialog>
  );
};

// Component for the Open Drawer button
const OpenDrawerButton = ({ event }: { event: IScheduleEntry }) => {
  const { openDrawer, closeDrawer } = useDrawer();
  const { t } = useTranslation('msp/schedule');
  // Get access to the parent component's props
  const parentProps = React.useContext(EntryPopupContext);

  const handleOpenDrawer = () => {
    const workItem = {
      work_item_id: event.work_item_id || '',
      type: event.work_item_type,
      name: event.title,
      title: event.title,
      description: event.notes || '',
      startTime: new Date(event.scheduled_start),
      endTime: new Date(event.scheduled_end),
      scheduled_start: new Date(event.scheduled_start).toISOString(),
      scheduled_end: new Date(event.scheduled_end).toISOString(),
      users: event.assigned_user_ids.map(id => ({ user_id: id })),
      tenant: event.tenant,
      is_billable: true
    } as IExtendedWorkItem;

    // Close the current popup first if not in a drawer
    if (parentProps && !parentProps.isInDrawer) {
      parentProps.onClose();
    }
    
    openDrawer(
      <div className="h-full">
        <WorkItemDrawer
          workItem={workItem}
          onClose={closeDrawer}
          onTaskUpdate={async () => {}}
          onScheduleUpdate={async () => {}}
        />
      </div>
    );
  };

  return (
    <Button
      id="open-drawer-btn"
      onClick={handleOpenDrawer}
      variant="ghost"
      size="sm"
      className="flex items-center gap-1 -my-1 text-[rgb(var(--color-primary-600))]"
    >
      <ExternalLink className="w-4 h-4" />
      <span>
        {event.work_item_type === 'ticket'
          ? t('entryPopup.workItem.openTicket', { defaultValue: 'Open ticket' })
          : event.work_item_type === 'project_task'
            ? t('entryPopup.workItem.openTask', { defaultValue: 'Open task' })
            : event.work_item_type === 'interaction'
              ? t('entryPopup.workItem.openInteraction', { defaultValue: 'Open interaction' })
              : t('entryPopup.workItem.openDetails', { defaultValue: 'Details' })}
      </span>
    </Button>
  );
};

export default EntryPopup;
