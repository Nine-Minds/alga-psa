'use client'

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
    ITimeEntry,
    ITimeSheet,
    ITimeSheetView,
    ITimeSheetComment,
    ITimeEntryWithWorkItemString,
    ITimeEntryWithWorkItem,
    ITimePeriodView
} from '@alga-psa/types';
import { IExtendedWorkItem } from '@alga-psa/types';
import TimeEntryDialog from './TimeEntryDialog';
import { TimeEntrySaveRejectedError } from '../../../../lib/timeEntrySaveAdapter';
import { AddWorkItemDialog } from './AddWorkItemDialog';
import { fetchTimeEntriesForTimeSheet, fetchWorkItemsForTimeSheet, submitTimeSheet, deleteWorkItem } from '../../../../actions/timeEntryActions';
import { updateScheduleEntry } from '@alga-psa/scheduling/actions';
import { toast } from 'react-hot-toast';
import {
    getErrorMessage,
    handleError,
    isActionMessageError,
    isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { fetchTimeSheet, fetchTimeSheetComments, addCommentToTimeSheet } from '../../../../actions/timeSheetActions';
import { useDrawer } from "@alga-psa/ui";
import { formatISO, parseISO, format } from 'date-fns';
import { TimeSheetTable } from './TimeSheetTable';
import { TimeSheetListView } from './TimeSheetListView';
import { TimeSheetHeader, TimeSheetViewMode } from './TimeSheetHeader';
import {
    TimeEntrySelectionRequest,
    TimeSheetDateNavigatorState,
    TimeSheetInteractionState,
    TimeSheetListFocusFilter,
    TimeSheetQuickAddState,
} from './types';
import { isRestrictedWorkItemType } from '../../../../lib/restrictedTimeEntry';
import { TimeSheetComments } from '../../approvals/TimeSheetComments';
import { WorkItemDrawer } from './WorkItemDrawer';
import { SuggestedEntriesSection } from './SuggestedEntriesSection';
import {
    dismissAllTimeEntrySuggestionsForDay,
    dismissTimeEntrySuggestion,
    getTimeEntrySuggestions,
} from '../../../../actions/workTrailActions';
import type { TimeEntrySuggestion } from '../../../../lib/workTrail/deriveSuggestions';
import { suggestedEntryTimes } from '../../../../lib/workTrail/suggestionTimes';
import { periodLastInclusiveDay } from '../../../../lib/timeEntryPeriodSelection';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { resolveQuickAddBehavior } from './quickAddUtils';
import { contractLineFieldsForWrite, getTimeEntryWorkDate } from './utils';

const TIMESHEET_VIEW_MODE_SETTING = 'timesheet_view_mode';

interface TimeSheetProps {
    timeSheet: ITimeSheetView;
    initialEntries: ITimeEntryWithWorkItem[];
    initialWorkItems: IExtendedWorkItem[];
    initialComments: ITimeSheetComment[];
    onSaveTimeEntry: (timeEntry: Omit<ITimeEntry, 'approval_status'>) => Promise<void>;
    isManager?: boolean;
    subjectName?: string;
    actorName?: string;
    isDelegated?: boolean;
    allowDelegatedEditing?: boolean;
    canReopenForEdits?: boolean;
    onReopenForEdits?: () => Promise<void>;
    onSubmitTimeSheet: () => Promise<void>;
    initialWorkItem?: IExtendedWorkItem;
    initialDate?: string;
    initialDuration?: number;
    onBack: () => void;
}

import { Temporal } from '@js-temporal/polyfill';
import { RecordPage } from '@alga-psa/ui/components/RecordPage';

function toDateOnlyString(dateValue: unknown): string {
    if (typeof dateValue === 'string') {
        return dateValue.slice(0, 10);
    }

    if (dateValue instanceof Date) {
        return formatISO(dateValue, { representation: 'date' });
    }

    if (dateValue && typeof dateValue === 'object') {
        const temporalLike = dateValue as { year?: unknown; month?: unknown; day?: unknown; toString?: () => string };
        if (
            typeof temporalLike.year === 'number' &&
            typeof temporalLike.month === 'number' &&
            typeof temporalLike.day === 'number'
        ) {
            const y = String(temporalLike.year).padStart(4, '0');
            const m = String(temporalLike.month).padStart(2, '0');
            const d = String(temporalLike.day).padStart(2, '0');
            return `${y}-${m}-${d}`;
        }

        if (typeof temporalLike.toString === 'function') {
            const value = temporalLike.toString();
            if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
                return value.slice(0, 10);
            }
        }
    }

    throw new Error(`Invalid date value: ${String(dateValue)}`);
}

function parseLocalDate(dateValue: unknown): Date {
    const dateStr = toDateOnlyString(dateValue);
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day);
}

function normalizeOptionalDateInput(dateValue?: unknown): string | null {
    if (dateValue == null) {
        return null;
    }

    try {
        return toDateOnlyString(dateValue);
    } catch {
        return null;
    }
}

function getDatesInPeriod(timePeriod: ITimePeriodView): Date[] {
    const dates: Date[] = [];
    let currentDate = Temporal.PlainDate.from(timePeriod.start_date);
    const endDate = Temporal.PlainDate.from(timePeriod.end_date);

    while (Temporal.PlainDate.compare(currentDate, endDate) < 0) {
        // Convert PlainDate to a local Date at midnight to avoid UTC offset drift in the UI.
        dates.push(new Date(currentDate.year, currentDate.month - 1, currentDate.day));
        currentDate = currentDate.add({ days: 1 });
    }
    return dates;
}

function getWorkItemDisplayName(workItem: IExtendedWorkItem): string {
    if (workItem.type === 'ticket') {
        return workItem.ticket_number
            ? `${workItem.ticket_number} - ${workItem.title || workItem.name}`
            : (workItem.title || workItem.name);
    }

    return workItem.name;
}

function groupWorkItemsByType(items: IExtendedWorkItem[]): Record<string, IExtendedWorkItem[]> {
    return items.reduce((acc: Record<string, IExtendedWorkItem[]>, item) => {
        if (!acc[item.type]) {
            acc[item.type] = [];
        }
        acc[item.type].push(item);
        return acc;
    }, {});
}

function groupEntriesByWorkItem(
    entries: ITimeEntryWithWorkItem[],
    workItemsMap?: Record<string, IExtendedWorkItem[]>,
): Record<string, ITimeEntryWithWorkItemString[]> {
    const grouped = entries.reduce((acc: Record<string, ITimeEntryWithWorkItemString[]>, entry: ITimeEntryWithWorkItem) => {
        const key = `${entry.work_item_id}`;
        if (!acc[key]) {
            acc[key] = [];
        }
        acc[key].push({
            ...entry,
            start_time: typeof entry.start_time === 'string' ? entry.start_time : formatISO(entry.start_time),
            end_time: typeof entry.end_time === 'string' ? entry.end_time : formatISO(entry.end_time)
        });
        return acc;
    }, {});

    if (workItemsMap) {
        Object.values(workItemsMap).forEach((items) => {
            items.forEach((workItem) => {
                if (!grouped[workItem.work_item_id]) {
                    grouped[workItem.work_item_id] = [];
                }
            });
        });
    }

    return grouped;
}

function parseQuickAddDurationToMinutes(value: string): number {
    const trimmedValue = value.trim();
    if (!trimmedValue) {
        return 0;
    }

    const colonMatch = trimmedValue.match(/^(\d{1,2}):(\d{1,2})$/);
    if (colonMatch) {
        const hours = parseInt(colonMatch[1], 10);
        const minutes = parseInt(colonMatch[2], 10);
        return Number.isFinite(hours) && Number.isFinite(minutes)
            ? (hours * 60) + minutes
            : 0;
    }

    if (/^(\d+\.?\d*)$/.test(trimmedValue)) {
        const hours = parseFloat(trimmedValue);
        return Number.isFinite(hours) ? Math.round(hours * 60) : 0;
    }

    return 0;
}

export function TimeSheet({
    timeSheet: initialTimeSheet,
    initialEntries,
    initialWorkItems,
    initialComments,
    onSaveTimeEntry,
    isManager = false,
    subjectName,
    actorName,
    isDelegated = false,
    allowDelegatedEditing = true,
    canReopenForEdits = false,
    onReopenForEdits,
    onSubmitTimeSheet,
    initialWorkItem,
    initialDate,
    initialDuration,
    onBack
}: TimeSheetProps): React.JSX.Element {
    const { t } = useTranslation('msp/time-entry');
    const [showSuggestions, setShowSuggestions] = useState(false);
    const [suggestions, setSuggestions] = useState<TimeEntrySuggestion[]>([]);
    const [suggestionsLoading, setSuggestionsLoading] = useState(false);
    const [suggestionsBusy, setSuggestionsBusy] = useState(false);
    const [dateNavigator, setDateNavigator] = useState<TimeSheetDateNavigatorState | null>(null);
    const isLoadingTimeSheetData = false;
    const [timeSheet, setTimeSheet] = useState<ITimeSheetView>(initialTimeSheet);
    const [workItemsByType, setWorkItemsByType] = useState<Record<string, IExtendedWorkItem[]>>(() =>
        groupWorkItemsByType(initialWorkItems)
    );
    const [groupedTimeEntries, setGroupedTimeEntries] = useState<Record<string, ITimeEntryWithWorkItemString[]>>(() =>
        groupEntriesByWorkItem(initialEntries, groupWorkItemsByType(initialWorkItems))
    );
    const [isAddWorkItemDialogOpen, setIsAddWorkItemDialogOpen] = useState(false);
    const [addWorkItemDate, setAddWorkItemDate] = useState<string | null>(null);
    const [localWorkItems, setLocalWorkItems] = useState<IExtendedWorkItem[]>([]);
    const [comments, setComments] = useState<ITimeSheetComment[]>(initialComments);
    const [isLoadingComments, setIsLoadingComments] = useState(false);
    const { openDrawer, closeDrawer } = useDrawer();

    // View mode preference (grid or list)
    const {
        value: viewMode,
        setValue: setViewMode,
        isLoading: isViewModeLoading
    } = useUserPreference<TimeSheetViewMode>(
        TIMESHEET_VIEW_MODE_SETTING,
        {
            defaultValue: 'grid',
            localStorageKey: TIMESHEET_VIEW_MODE_SETTING,
            debounceMs: 300,
            skipServerFetch: true,
        }
    );

    const [interactionState, setInteractionState] = useState<TimeSheetInteractionState>({ type: 'idle' });
    const [persistedListFocusFilter, setPersistedListFocusFilter] = useState<TimeSheetListFocusFilter | null>(null);

    useEffect(() => {
        setTimeSheet(initialTimeSheet);
    }, [initialTimeSheet]);

    const selectedCell = interactionState.type === 'dialog'
        ? interactionState.selection
        : null;
    const listFocusFilter = persistedListFocusFilter;
    const activeQuickAdd = interactionState.type === 'quick-add'
        ? interactionState.quickAdd
        : null;

    const handleViewModeChange = useCallback((newMode: TimeSheetViewMode) => {
        setInteractionState((currentInteraction) => {
            if (currentInteraction.type === 'quick-add') {
                return { type: 'idle' };
            }

            if (newMode === 'grid' && currentInteraction.type === 'list-focus') {
                return { type: 'idle' };
            }

            return currentInteraction;
        });

        if (newMode === 'grid') {
            setPersistedListFocusFilter(null);
        }

        setViewMode(newMode);
    }, [setViewMode]);

    const handleClearListFocusFilter = useCallback(() => {
        setPersistedListFocusFilter(null);
        setInteractionState((currentInteraction) =>
            currentInteraction.type === 'list-focus' ? { type: 'idle' } : currentInteraction
        );
    }, []);

    const handleBackToGrid = useCallback(() => {
        setPersistedListFocusFilter(null);
        setInteractionState((currentInteraction) =>
            currentInteraction.type === 'list-focus' ? { type: 'idle' } : currentInteraction
        );
        setViewMode('grid');
    }, [setViewMode]);

    const handleTimeEntrySelection = useCallback((selection: TimeEntrySelectionRequest) => {
        const normalizedDate = toDateOnlyString(selection.date);

        if (selection.entries.length > 1) {
            const nextFilter = {
                workItemId: selection.workItem.work_item_id,
                workItemLabel: getWorkItemDisplayName(selection.workItem),
                date: normalizedDate,
                dateLabel: format(parseLocalDate(normalizedDate), 'MMM d'),
                entryIds: selection.entries
                    .map((entry) => entry.entry_id)
                    .filter((entryId): entryId is string => Boolean(entryId)),
                entryCount: selection.entries.length,
            } satisfies TimeSheetListFocusFilter;

            setPersistedListFocusFilter(nextFilter);
            setInteractionState({
                type: 'list-focus',
                filter: nextFilter,
            });
            setViewMode('list');
            return;
        }

        setInteractionState({
            type: 'dialog',
            selection: {
                ...selection,
                date: normalizedDate,
                entries: selection.entries.slice(0, 1),
            },
        });
    }, [setViewMode]);

    const handleAddEntryForCell = useCallback((selection: TimeEntrySelectionRequest) => {
        const normalizedDate = toDateOnlyString(selection.date);

        setInteractionState({
            type: 'dialog',
            selection: {
                ...selection,
                date: normalizedDate,
                entries: [],
            },
        });
    }, []);

    const initialDateObj = useMemo(() => {
        if (!initialDate) {
            return undefined;
        }

        const parsedDate = parseISO(initialDate);
        parsedDate.setHours(0, 0, 0, 0);
        return parsedDate;
    }, [initialDate]);

    const syncListFocusFilter = useCallback((entries: ITimeEntryWithWorkItem[]) => {
        setPersistedListFocusFilter((currentFilter) => {
            if (!currentFilter) {
                return currentFilter;
            }

            const matchingEntries = entries.filter((entry) => {
                const entryDate = getTimeEntryWorkDate(entry);
                return entry.work_item_id === currentFilter.workItemId &&
                    entryDate === currentFilter.date &&
                    typeof entry.entry_id === 'string' &&
                    currentFilter.entryIds.includes(entry.entry_id);
            });

            if (matchingEntries.length === 0) {
                setInteractionState((currentInteraction) =>
                    currentInteraction.type === 'list-focus' ? { type: 'idle' } : currentInteraction
                );
                return null;
            }

            const nextFilter = {
                ...currentFilter,
                entryIds: matchingEntries
                    .map((entry) => entry.entry_id)
                    .filter((entryId): entryId is string => Boolean(entryId)),
                entryCount: matchingEntries.length,
            };

            setInteractionState((currentInteraction) =>
                currentInteraction.type === 'list-focus'
                    ? {
                        type: 'list-focus',
                        filter: nextFilter,
                    }
                    : currentInteraction
            );

            return nextFilter;
        });
    }, []);

    const applyTimeEntryUpdates = useCallback((entries: ITimeEntryWithWorkItem[], workItemsMap?: Record<string, IExtendedWorkItem[]>) => {
        setGroupedTimeEntries(groupEntriesByWorkItem(entries, workItemsMap));
        syncListFocusFilter(entries);
    }, [syncListFocusFilter]);

    const activateQuickAdd = useCallback((quickAddTarget: Omit<TimeSheetQuickAddState, 'value'>) => {
        setInteractionState((currentInteraction) => {
            if (
                currentInteraction.type === 'quick-add' &&
                currentInteraction.quickAdd.workItem.work_item_id === quickAddTarget.workItem.work_item_id &&
                currentInteraction.quickAdd.date === quickAddTarget.date
            ) {
                return currentInteraction;
            }

            return {
                type: 'quick-add',
                quickAdd: {
                    ...quickAddTarget,
                    value: '',
                },
            };
        });
    }, []);

    const updateQuickAddValue = useCallback((value: string) => {
        setInteractionState((currentInteraction) =>
            currentInteraction.type === 'quick-add'
                ? {
                    type: 'quick-add',
                    quickAdd: {
                        ...currentInteraction.quickAdd,
                        value,
                    },
                }
                : currentInteraction
        );
    }, []);

    const cancelQuickAdd = useCallback(() => {
        setInteractionState((currentInteraction) =>
            currentInteraction.type === 'quick-add' ? { type: 'idle' } : currentInteraction
        );
    }, []);

    useEffect(() => {
        if (!initialWorkItem || !initialDateObj || !initialDuration) {
            return;
        }

        let endTime = new Date();
        const durationInMilliseconds = Math.ceil(initialDuration / 60) * 60 * 1000;
        let startTime = new Date(endTime.getTime() - durationInMilliseconds);

        startTime.setFullYear(initialDateObj.getFullYear(), initialDateObj.getMonth(), initialDateObj.getDate());
        endTime.setFullYear(initialDateObj.getFullYear(), initialDateObj.getMonth(), initialDateObj.getDate());

        if (startTime < initialDateObj) {
            startTime = new Date(initialDateObj);
            startTime.setHours(0, 0, 0, 0);
            endTime = new Date(startTime.getTime() + durationInMilliseconds);
        }

        const endOfDay = new Date(initialDateObj);
        endOfDay.setHours(23, 59, 59, 999);
        if (endTime > endOfDay) {
            endTime = new Date(endOfDay);
            startTime = new Date(endTime.getTime() - durationInMilliseconds);

            if (startTime < initialDateObj) {
                startTime = new Date(initialDateObj);
                startTime.setHours(0, 0, 0, 0);
            }
        }

        setInteractionState({
            type: 'dialog',
            selection: {
                workItem: initialWorkItem,
                date: formatISO(initialDateObj, { representation: 'date' }),
                entries: [],
                defaultStartTime: formatISO(startTime),
                defaultEndTime: formatISO(endTime)
            },
        });
    }, [initialWorkItem, initialDateObj, initialDuration]);

    const handleQuickAddTimeEntry = async (params: {
        workItem: IExtendedWorkItem;
        date: string;
        durationInMinutes: number;
        existingEntry?: ITimeEntryWithWorkItemString;
    }): Promise<'saved' | 'dialog'> => {
        const { workItem, date, durationInMinutes, existingEntry } = params;

        const workDate = date.slice(0, 10);

        // Set start time to 8 AM on the selected date (local time)
        const startTime = parseLocalDate(workDate);
        startTime.setHours(8, 0, 0, 0);

        // Calculate end time based on duration
        const endTime = new Date(startTime.getTime() + durationInMinutes * 60 * 1000);

        // Get entries for this date to check for overlaps
        const entriesForDate = (groupedTimeEntries[workItem.work_item_id] || [])
            .filter(entry => {
                return getTimeEntryWorkDate(entry) === workDate;
            });

        // If there are existing entries for this date, start after the last one
        if (entriesForDate.length > 0) {
            const sortedEntries = [...entriesForDate].sort((a, b) =>
                parseISO(b.end_time).getTime() - parseISO(a.end_time).getTime()
            );
            const lastEndTime = parseISO(sortedEntries[0].end_time);
            startTime.setTime(lastEndTime.getTime());
            endTime.setTime(startTime.getTime() + durationInMinutes * 60 * 1000);
        }

        const quickAddBehavior = resolveQuickAddBehavior(workItem, existingEntry);
        if (quickAddBehavior.mode === 'dialog') {
            setInteractionState({
                type: 'dialog',
                selection: {
                    workItem,
                    date: workDate,
                    entries: [],
                    defaultStartTime: formatISO(startTime),
                    defaultEndTime: formatISO(endTime),
                },
            });
            return 'dialog';
        }

        // Create the time entry, copying settings from existing entry if available
        const timeEntry: Omit<ITimeEntry, 'approval_status'> = {
            entry_id: '',
            work_item_id: workItem.work_item_id,
            user_id: timeSheet.user_id,
            start_time: formatISO(startTime),
            end_time: formatISO(endTime),
            billable_duration: existingEntry ?
                (existingEntry.billable_duration > 0 ? durationInMinutes : 0) :
                durationInMinutes,
            work_item_type: workItem.type,
            notes: existingEntry?.notes || '',
            created_at: formatISO(new Date()),
            updated_at: formatISO(new Date()),
            time_sheet_id: timeSheet.id,
            service_id: quickAddBehavior.serviceId,
            tax_region: existingEntry?.tax_region || undefined,
            ...(existingEntry ? contractLineFieldsForWrite(existingEntry, 'copy-to-new-entry') : {})
        };

        await handleSaveTimeEntry(timeEntry);
        return 'saved';
    };

    // Suggestions are only offered to a viewer who may edit the sheet (owner or allowed delegate).
    const suggestionsEnabled =
        (timeSheet.approval_status === 'DRAFT' || timeSheet.approval_status === 'CHANGES_REQUESTED') &&
        !(isDelegated && !allowDelegatedEditing);
    const suggestionPeriodStart = timeSheet.time_period?.start_date;
    const suggestionPeriodEnd = timeSheet.time_period?.end_date;
    const suggestionUserId = timeSheet.user_id;

    const loadSuggestions = useCallback(async () => {
        if (!suggestionsEnabled || !suggestionPeriodStart || !suggestionPeriodEnd) {
            setSuggestions([]);
            return;
        }
        try {
            const result = await getTimeEntrySuggestions({
                userId: suggestionUserId,
                startDate: suggestionPeriodStart.slice(0, 10),
                endDate: periodLastInclusiveDay(suggestionPeriodEnd),
            });
            if (isActionMessageError(result) || isActionPermissionError(result)) {
                // Suggestions are a convenience; a denial just means there is nothing to offer.
                setSuggestions([]);
                return;
            }
            setSuggestions(result);
        } catch (error) {
            console.error('Failed to load time entry suggestions:', error);
            setSuggestions([]);
        }
    }, [suggestionsEnabled, suggestionPeriodStart, suggestionPeriodEnd, suggestionUserId]);

    useEffect(() => {
        let cancelled = false;
        setSuggestionsLoading(true);
        loadSuggestions().finally(() => {
            if (!cancelled) setSuggestionsLoading(false);
        });
        return () => { cancelled = true; };
    }, [loadSuggestions]);

    const handleLogSuggestion = useCallback((suggestion: TimeEntrySuggestion) => {
        const { start, end } = suggestedEntryTimes(suggestion);
        handleAddEntryForCell({
            workItem: {
                work_item_id: suggestion.ticket_id,
                type: 'ticket',
                name: suggestion.title,
                title: suggestion.title,
                description: '',
                ticket_number: suggestion.ticket_number,
                client_name: suggestion.client_name,
            } as IExtendedWorkItem,
            date: suggestion.work_date,
            entries: [],
            defaultStartTime: formatISO(start),
            defaultEndTime: formatISO(end),
            notice: t('suggestions.estimatedNotice', {
                defaultValue: 'These times are estimated from your activity on this ticket. Adjust them to match the time you actually worked.',
            }),
        });
    }, [handleAddEntryForCell, t]);

    const handleDismissSuggestion = useCallback(async (suggestion: TimeEntrySuggestion) => {
        setSuggestionsBusy(true);
        try {
            const result = await dismissTimeEntrySuggestion({
                userId: suggestionUserId,
                ticketId: suggestion.ticket_id,
                workDate: suggestion.work_date,
            });
            if (isActionMessageError(result) || isActionPermissionError(result)) {
                toast.error(getErrorMessage(result));
            }
            await loadSuggestions();
        } catch (error) {
            handleError(error, t('suggestions.dismissFailed', { defaultValue: 'Failed to dismiss suggestion' }));
        } finally {
            setSuggestionsBusy(false);
        }
    }, [loadSuggestions, suggestionUserId, t]);

    const handleDismissSuggestionDay = useCallback(async (workDate: string) => {
        setSuggestionsBusy(true);
        try {
            const result = await dismissAllTimeEntrySuggestionsForDay({ userId: suggestionUserId, workDate });
            if (isActionMessageError(result) || isActionPermissionError(result)) {
                toast.error(getErrorMessage(result));
            }
            await loadSuggestions();
        } catch (error) {
            handleError(error, t('suggestions.dismissFailed', { defaultValue: 'Failed to dismiss suggestion' }));
        } finally {
            setSuggestionsBusy(false);
        }
    }, [loadSuggestions, suggestionUserId, t]);

    const refreshTimeSheetData = useCallback(async () => {
        const [fetchedTimeEntries, fetchedWorkItems] = await Promise.all([
            fetchTimeEntriesForTimeSheet(timeSheet.id),
            fetchWorkItemsForTimeSheet(timeSheet.id)
        ]);
        if (isActionMessageError(fetchedTimeEntries) || isActionPermissionError(fetchedTimeEntries)) {
            throw fetchedTimeEntries;
        }
        if (isActionMessageError(fetchedWorkItems) || isActionPermissionError(fetchedWorkItems)) {
            throw fetchedWorkItems;
        }

        const fetchedWorkItemsByType = groupWorkItemsByType(fetchedWorkItems);
        setWorkItemsByType(fetchedWorkItemsByType);
        applyTimeEntryUpdates(fetchedTimeEntries, fetchedWorkItemsByType);
        // A saved or deleted entry changes which suggestions still apply.
        void loadSuggestions();

        return {
            fetchedTimeEntries,
            fetchedWorkItems,
            fetchedWorkItemsByType,
        };
    }, [applyTimeEntryUpdates, loadSuggestions, timeSheet.id]);

    const submitQuickAdd = useCallback(async () => {
        if (!activeQuickAdd) {
            return;
        }

        const durationInMinutes = parseQuickAddDurationToMinutes(activeQuickAdd.value);
        if (durationInMinutes <= 0) {
            return;
        }

        const allEntriesForWorkItem = groupedTimeEntries[activeQuickAdd.workItem.work_item_id] || [];
        const existingEntry = allEntriesForWorkItem.length > 0 ? allEntriesForWorkItem[0] : undefined;

        try {
            const quickAddResult = await handleQuickAddTimeEntry({
                workItem: activeQuickAdd.workItem,
                date: activeQuickAdd.date,
                durationInMinutes,
                existingEntry,
            });

            if (quickAddResult === 'saved') {
                setInteractionState({ type: 'idle' });
            }
        } catch {
            // Error handling/toast is already performed downstream in handleSaveTimeEntry.
        }
    }, [activeQuickAdd, groupedTimeEntries, handleQuickAddTimeEntry]);

    // Saves and refreshes without any toast. The entry dialog reports success and failure itself,
    // so it gets this directly; toasting here as well showed every outcome twice.
    const persistTimeEntry = async (timeEntry: Omit<ITimeEntry, 'approval_status'>) => {
        // Ensure timeEntry has all required fields
        const completeTimeEntry = {
            ...timeEntry,
            time_sheet_id: timeSheet.id,
            user_id: timeSheet.user_id,
            created_at: timeEntry.created_at || formatISO(new Date()),
            updated_at: formatISO(new Date())
        };

        // Save the time entry and get the response
        await onSaveTimeEntry(completeTimeEntry);

        await refreshTimeSheetData();

        if (localWorkItems.length > 0) {
            setLocalWorkItems([]);
        }
    };

    /** Quick-add path: no dialog to report the outcome, so this one toasts. */
    const handleSaveTimeEntry = async (timeEntry: Omit<ITimeEntry, 'approval_status'>) => {
        try {
            await persistTimeEntry(timeEntry);
            toast.success(t('messages.entrySavedSuccess'));
        } catch (error) {
            // A server refusal already says what to do; only unexpected failures get the generic text.
            handleError(
                error,
                error instanceof TimeEntrySaveRejectedError
                    ? undefined
                    : t('messages.saveEntryFailed', { defaultValue: 'Failed to save time entry' }),
            );
            throw error;
        }
    };

    const handleSubmitTimeSheet = async () => {
        try {
            const result = await submitTimeSheet(timeSheet.id);
            if (isActionMessageError(result) || isActionPermissionError(result)) {
                toast.error(getErrorMessage(result));
                return;
            }
            const updatedTimeSheet = await fetchTimeSheet(timeSheet.id);
            if (isActionMessageError(updatedTimeSheet) || isActionPermissionError(updatedTimeSheet)) {
                toast.error(getErrorMessage(updatedTimeSheet));
                return;
            }
            setTimeSheet(updatedTimeSheet);
            if (onSubmitTimeSheet) {
                await onSubmitTimeSheet();
            }
        } catch (error) {
            console.error('Error submitting time sheet:', error);
            handleError(error, t('messages.submitFailed', { defaultValue: 'Failed to submit time sheet' }));
        }
    };

  const openAddWorkItemDialog = useCallback((date?: string) => {
    setInteractionState((currentInteraction) =>
      currentInteraction.type === 'quick-add' ? { type: 'idle' } : currentInteraction
    );
    setAddWorkItemDate(normalizeOptionalDateInput(date));
    setIsAddWorkItemDialogOpen(true);
  }, []);

  const handleAddWorkItem = async (workItem: IExtendedWorkItem) => {
    console.log('Selected work item for time entry:', workItem);
    
    // Close the add work item dialog
    setIsAddWorkItemDialogOpen(false);
    
    // Set up for creating a new time entry
    let defaultStartTime: Date | undefined;
    let defaultEndTime: Date | undefined;
    const selectedDate = addWorkItemDate ? parseLocalDate(addWorkItemDate) : undefined;
    let currentDate: Date;
    
    // For ad_hoc items, use their scheduled times as defaults
    if (workItem.type === 'ad_hoc' && workItem.scheduled_start && workItem.scheduled_end) {
      const scheduledStart = new Date(workItem.scheduled_start);
      const scheduledEnd = new Date(workItem.scheduled_end);
      const adjustedScheduledEnd = new Date(scheduledEnd);

      if (adjustedScheduledEnd < scheduledStart) {
        adjustedScheduledEnd.setDate(adjustedScheduledEnd.getDate() + 1);
      }

      if (selectedDate) {
        defaultStartTime = new Date(selectedDate);
        defaultStartTime.setHours(
          scheduledStart.getHours(),
          scheduledStart.getMinutes(),
          scheduledStart.getSeconds(),
          scheduledStart.getMilliseconds()
        );
        defaultEndTime = new Date(defaultStartTime.getTime() + (adjustedScheduledEnd.getTime() - scheduledStart.getTime()));
        currentDate = selectedDate;
      } else {
        defaultStartTime = scheduledStart;
        defaultEndTime = adjustedScheduledEnd;
        currentDate = timeSheet.time_period ?
          parseLocalDate(timeSheet.time_period.start_date) :
          new Date();
      }
    } else {
      // For other work items, set reasonable defaults
      currentDate = selectedDate || (timeSheet.time_period ?
        parseLocalDate(timeSheet.time_period.start_date) :
        new Date());
      defaultStartTime = new Date(currentDate);
      defaultStartTime.setHours(8, 0, 0, 0); // 8:00 AM
      defaultEndTime = new Date(defaultStartTime);
      defaultEndTime.setHours(9, 0, 0, 0); // 9:00 AM (1 hour duration)
    }

    // Open the time entry dialog for the selected work item.
    // The work item will be added to the time sheet only when the time entry is saved.
    handleTimeEntrySelection({
      workItem,
      date: formatISO(currentDate, { representation: 'date' }),
      entries: [],
      defaultStartTime: defaultStartTime ? formatISO(defaultStartTime) : undefined,
      defaultEndTime: defaultEndTime ? formatISO(defaultEndTime) : undefined
    });
    setAddWorkItemDate(null);
  };

    const handleAddComment = async (comment: string) => {
        try {
            const addedComment = await addCommentToTimeSheet(timeSheet.id, comment);
            if (isActionMessageError(addedComment) || isActionPermissionError(addedComment)) {
                toast.error(getErrorMessage(addedComment));
                return;
            }
            const fetchedComments = await fetchTimeSheetComments(timeSheet.id);
            if (isActionMessageError(fetchedComments) || isActionPermissionError(fetchedComments)) {
                toast.error(getErrorMessage(fetchedComments));
                return;
            }
            setComments(fetchedComments);
        } catch (error) {
            console.error('Failed to add comment:', error);
            throw error;
        }
    };

    const handleTaskUpdate = useCallback(async (_updated: any) => {
        try {
            await refreshTimeSheetData();
            toast.success(t('messages.taskUpdated'));
            closeDrawer();
        } catch (error) {
            handleError(error, t('messages.updateTaskFailed', { defaultValue: 'Failed to update task' }));
        }
    }, [closeDrawer, refreshTimeSheetData]);

    const handleScheduleUpdate = useCallback(async (updated: any) => {
        try {
            const result = await updateScheduleEntry(updated.entry_id, {
                title: updated.title,
                notes: updated.notes,
                scheduled_start: updated.scheduled_start,
                scheduled_end: updated.scheduled_end,
                assigned_user_ids: updated.assigned_user_ids,
                status: updated.status
            });

            if (!result.success) {
                toast.error(result.error || t('messages.saveChangesFailed'));
                return;
            }

            await refreshTimeSheetData();
            toast.success(t('messages.changesSaved'));
            closeDrawer();
        } catch (error) {
            handleError(error, t('messages.saveChangesFailed', { defaultValue: 'Failed to save changes' }));
        }
    }, [closeDrawer, refreshTimeSheetData]);

    const handleDeleteWorkItem = useCallback(async (workItemId: string, workItemType?: string) => {
        try {
            const selectedWorkItemType = workItemType ?? Object.values(workItemsByType)
                .flat()
                .find((workItem) => workItem.work_item_id === workItemId)?.type;
            if (!selectedWorkItemType) {
                throw new Error(`Could not determine the type for work item ${workItemId}`);
            }
            const result = await deleteWorkItem(workItemId, timeSheet.id, selectedWorkItemType);
            if (isActionMessageError(result) || isActionPermissionError(result)) {
                toast.error(getErrorMessage(result));
                return;
            }
            await refreshTimeSheetData();
            setPersistedListFocusFilter((currentFilter) =>
                currentFilter?.workItemId === workItemId ? null : currentFilter
            );
            setInteractionState((currentInteraction) => {
                if (currentInteraction.type === 'quick-add' && currentInteraction.quickAdd.workItem.work_item_id === workItemId) {
                    return { type: 'idle' };
                }

                if (currentInteraction.type === 'dialog' && currentInteraction.selection.workItem.work_item_id === workItemId) {
                    return { type: 'idle' };
                }

                if (currentInteraction.type === 'list-focus' && currentInteraction.filter.workItemId === workItemId) {
                    return { type: 'idle' };
                }

                return currentInteraction;
            });
            toast.success(t('messages.workItemDeleted'));
        } catch (error) {
            handleError(error, t('messages.deleteWorkItemFailed', { defaultValue: 'Failed to delete work item' }));
        }
    }, [refreshTimeSheetData, timeSheet.id, workItemsByType]);

    const handleWorkItemClick = useCallback((workItem: IExtendedWorkItem) => {
        openDrawer(
            <WorkItemDrawer
                workItem={workItem}
                onClose={closeDrawer}
                onTaskUpdate={handleTaskUpdate}
                onScheduleUpdate={handleScheduleUpdate}
            />
        );
    }, [openDrawer, closeDrawer, handleTaskUpdate, handleScheduleUpdate]);

    const dates = timeSheet.time_period ? getDatesInPeriod({
        period_id: timeSheet.time_period.period_id,
        start_date: timeSheet.time_period.start_date,
        end_date: timeSheet.time_period.end_date
    }) : [];

    // For list view, show the full time period range (no pagination)
    const listViewDateNavigator = useMemo((): TimeSheetDateNavigatorState | null => {
        if (!timeSheet.time_period || dates.length === 0) return null;

        const startDate = dates[0];
        const endDate = dates[dates.length - 1];

        // Format: "Mon, Dec 16 - Sun, Dec 22"
        const dateRangeDisplay = `${format(startDate, 'EEE, MMM d')} - ${format(endDate, 'EEE, MMM d')}`;

        return {
            dateRangeDisplay,
            canGoBack: false,
            canGoForward: false,
            hasMultiplePages: false,
            currentPage: 0,
            totalPages: 1,
            isAnimating: false,
            goToPreviousPage: () => {},
            goToNextPage: () => {}
        };
    }, [timeSheet.time_period, dates]);

    // Use the appropriate date navigator based on view mode
    // Fall back to dateNavigator if listViewDateNavigator is null (e.g., no time period)
    const effectiveDateNavigator = viewMode === 'list'
        ? (listViewDateNavigator ?? dateNavigator)
        : dateNavigator;

    const isEditable = timeSheet.approval_status === 'DRAFT' || timeSheet.approval_status === 'CHANGES_REQUESTED';
    const delegatedEditingBlocked = isDelegated && !allowDelegatedEditing;
    const effectiveIsEditable = isEditable && !delegatedEditingBlocked;

    const timeSheetAutomationProps = {
        id: 'timesheet-main',
        'data-automation-id': 'timesheet-main',
        'data-automation-type': 'container',
    } as const;

    return (
        <ReflectionContainer id="timesheet-main" label={t('timeSheet.reflectionLabel', { defaultValue: 'Time sheet management' })}>
            <RecordPage>
            <div {...timeSheetAutomationProps}>
                {delegatedEditingBlocked && (
                    <Alert variant="warning" className="mb-block">
                        <AlertDescription>
                            {t('timeSheet.delegationDisabledPrefix', { defaultValue: 'Delegated time entry is currently disabled. Enable the' })} <span className="font-identifier">delegated-time-entry</span> {t('timeSheet.delegationDisabledSuffix', { defaultValue: "feature flag to edit other users' time sheets." })}
                        </AlertDescription>
                    </Alert>
                )}
                <TimeSheetHeader
                status={timeSheet.approval_status}
                isEditable={effectiveIsEditable}
                subjectName={subjectName}
                actorName={actorName}
                isDelegated={isDelegated}
                allowDelegatedEditing={allowDelegatedEditing}
                canReopenForEdits={canReopenForEdits}
                onReopenForEdits={onReopenForEdits}
                onSubmit={handleSubmitTimeSheet}
                onBack={onBack}
                showSuggestions={showSuggestions}
                onToggleSuggestions={suggestionsEnabled ? () => setShowSuggestions(!showSuggestions) : undefined}
                suggestionCount={suggestions.length}
                dateNavigator={effectiveDateNavigator}
                viewMode={viewMode}
                onViewModeChange={handleViewModeChange}
            />

            {(timeSheet.approval_status === 'CHANGES_REQUESTED' || comments.length > 0) && (
                <div className="mb-block">
                    {isLoadingComments ? (
                        <div>{t('comments.loading', { defaultValue: 'Loading comments...' })}</div>
                    ) : (
                        <TimeSheetComments 
                            comments={comments} 
                            onAddComment={handleAddComment}
                            timeSheetStatus={timeSheet.approval_status}
                            timeSheetId={timeSheet.id}
                            onCommentsUpdate={setComments}
                        />
                    )}
                </div>
            )}
            
            {/* Work-trail suggestions, shown only to a viewer who may edit this sheet */}
            {showSuggestions && suggestionsEnabled && timeSheet.time_period && (
                <div className="mb-block">
                    <SuggestedEntriesSection
                        suggestions={suggestions}
                        isLoading={suggestionsLoading}
                        isBusy={suggestionsBusy}
                        onLogTime={handleLogSuggestion}
                        onDismiss={handleDismissSuggestion}
                        onDismissDay={handleDismissSuggestionDay}
                    />
                </div>
            )}

            {viewMode === 'grid' ? (
                <TimeSheetTable
                    dates={dates}
                    workItemsByType={workItemsByType}
                    groupedTimeEntries={groupedTimeEntries}
                    isEditable={effectiveIsEditable}
                    isLoading={isLoadingTimeSheetData || isViewModeLoading}
                    onCellClick={handleTimeEntrySelection}
                    onAddEntryForCell={handleAddEntryForCell}
                    onAddWorkItem={openAddWorkItemDialog}
                    activeQuickAdd={activeQuickAdd}
                    onActivateQuickAdd={activateQuickAdd}
                    onQuickAddValueChange={updateQuickAddValue}
                    onQuickAddCancel={cancelQuickAdd}
                    onQuickAddSubmit={submitQuickAdd}
                    onDateNavigatorChange={setDateNavigator}
                    onWorkItemClick={handleWorkItemClick}
                    onDeleteWorkItem={handleDeleteWorkItem}
                />
            ) : (
                <TimeSheetListView
                    dates={dates}
                    workItemsByType={workItemsByType}
                    groupedTimeEntries={groupedTimeEntries}
                    isEditable={effectiveIsEditable}
                    isLoading={isLoadingTimeSheetData || isViewModeLoading}
                    onCellClick={handleTimeEntrySelection}
                    onAddWorkItem={openAddWorkItemDialog}
                    onWorkItemClick={handleWorkItemClick}
                    onDeleteWorkItem={handleDeleteWorkItem}
                    focusFilter={listFocusFilter}
                    onClearFocusFilter={handleClearListFocusFilter}
                    onBackToGrid={handleBackToGrid}
                />
            )}

            {selectedCell && timeSheet.time_period && (
                <TimeEntryDialog
                    id="time-entry-dialog"
                    isOpen={true}
                    onClose={() => setInteractionState({ type: 'idle' })}
                    onSave={persistTimeEntry}
                    workItem={selectedCell.workItem}
                    date={parseLocalDate(selectedCell.date)}
                    existingEntries={selectedCell.entries.map((entry): ITimeEntryWithWorkItem => ({
                        ...entry,
                    }))}
                    timePeriod={timeSheet.time_period}
                    isEditable={effectiveIsEditable}
                    defaultEndTime={selectedCell.defaultEndTime ? parseISO(selectedCell.defaultEndTime) : undefined}
                    defaultStartTime={selectedCell.defaultStartTime ? parseISO(selectedCell.defaultStartTime) : undefined}
                    timeSheetId={timeSheet.id}
                    inDrawer={false}
                    notice={selectedCell.notice}
                    onTimeEntriesUpdate={(entries) => {
                        applyTimeEntryUpdates(entries as ITimeEntryWithWorkItem[]);
                    }}
                />
            )}

            {timeSheet.time_period && isAddWorkItemDialogOpen && (
                <AddWorkItemDialog
                    isOpen={true}
                    onClose={() => {
                        setIsAddWorkItemDialogOpen(false);
                        setAddWorkItemDate(null);
                    }}
                    onAdd={handleAddWorkItem}
                    availableWorkItems={Object.values(workItemsByType).flat().filter((workItem) => !isRestrictedWorkItemType(workItem.type))}
                    initialWorkItemId={listFocusFilter?.workItemId ?? null}
                    timePeriod={timeSheet.time_period}
                />
            )}
            </div>
            </RecordPage>
        </ReflectionContainer>
    );
}
