'use client';


import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Activity,
  ActivityFilters,
  ActivitySortBy,
  ActivityType,
} from '@alga-psa/types';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { usePrintAction } from '@alga-psa/ui/components/PrintButton';
import {
  PrintOptionsDialog,
  type PrintColumnOption,
  usePrintColumnSelection,
} from '@alga-psa/ui/components/PrintOptionsDialog';
import { ShareActionsMenu, type ShareAction } from '@alga-psa/ui/components/ShareActionsMenu';
import { RefreshCw, List, LayoutList, Printer, Settings2 } from 'lucide-react';
import ViewSwitcher, { ViewSwitcherOption } from '@alga-psa/ui/components/ViewSwitcher';
import './userActivitiesPrint.css';
import {
  fetchActivities,
  getUserActivityGroups,
  createAdHocActivity,
  type ActivityGroup,
} from '@alga-psa/user-activities/actions';
import { Input } from '@alga-psa/ui/components/Input';
import { ActivitiesDataTable } from './ActivitiesDataTable';
import { GroupedActivitiesView } from './GroupedActivitiesView';
import { PrintableActivitiesView } from './PrintableActivitiesView';
import { ActivitiesTableFilters } from './filters/ActivitiesTableFilters';
import { ViewingUserPicker } from './ViewingUserPicker';
import { useActivityFilterState, type ActivityFilterState } from '../hooks/useActivityFilterState';
import { useActivityFilterOptions, type ActivityFilterOptions } from '../hooks/useActivityFilterOptions';
import type { ActivityListViews } from '../hooks/useActivityListViews';
import { useActivityTableState, type ActivityTableState } from '../hooks/useActivityTableState';
import { useViewableUsers } from '../hooks/useViewableUsers';
import { useActivityDrawer } from './ActivityDrawerProvider';
import { useMyActivityGroups } from './MyActivityGroupsProvider';
import { ActivityGroupMenuScope } from './ActivityGroupMenuScope';
import { useActivitiesCache } from '../hooks/useActivitiesCache';
import { useActivitiesInvalidationSignal } from '../hooks/ActivitiesCacheProvider';
import { useUserPreference } from '@alga-psa/user-composition/hooks';

import { ActivitiesTableSkeleton } from './ActivitiesTableSkeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { DEFAULT_TABLE_TYPES } from './constants';
import { collapseRecurringSeries } from '../lib/recurringSeries';
import { sortActivityResults } from '../lib/activityOrdering';
import {
  ACCOUNTING_EXCEPTIONS_TASK_SCOPE,
  accountingProviderLabel,
} from '@alga-psa/shared/workflow/persistence/accountingExceptionLinks';

interface ActivitiesDataTableSectionProps {
  title?: string;
  initialFilters?: ActivityFilters;
  id?: string;
  /**
   * Deep link target (`${type}:${id}`, from `?activity=`). Forces myself + grouped mode for THIS
   * VISIT ONLY (nothing is written to saved preferences), then scrolls to and highlights the
   * item. See `onFocusConsumed`.
   */
  focusActivityKey?: string | null;
  /** Called once the deep link has been resolved (found + highlighted, or reported not found). */
  onFocusConsumed?: () => void;
  /** Called when the operator clears the accounting-exceptions deep-link scope. */
  onClearAccountingExceptionScope?: () => void;
  /**
   * Lifted filter state (the dashboard owns it so the cards and table views share one model).
   * When omitted — together with `filterOptions` — the section manages its own.
   */
  filterState?: ActivityFilterState;
  /** Lifted filter option data. See `filterState`. */
  filterOptions?: ActivityFilterOptions;
  /** Lifted sort, page size and columns, which a saved view keeps too. See `filterState`. */
  table?: ActivityTableState;
  views?: ActivityListViews;
}

type ListViewMode = 'flat' | 'grouped';

const PRINT_FALLBACK_PAGE_SIZE = 500;
const MAX_SCHEDULE_RESULTS = 2000;

// Single source for the loaded/current key comparison that gates deep-link focus.
function buildLoadedKey(filters: ActivityFilters, viewMode: string): string {
  return JSON.stringify([filters, viewMode]);
}
const NO_GROUPS: ActivityGroup[] = [];

type ControlledProps = Omit<ActivitiesDataTableSectionProps, 'filterState' | 'filterOptions'> & {
  filterState: ActivityFilterState;
  filterOptions: ActivityFilterOptions;
};

/** Standalone use: owns its filter state and option data. */
function SelfManagedActivitiesDataTableSection(props: ActivitiesDataTableSectionProps) {
  const { initialFilters = {} } = props;
  // Explicit "View All"-style filters count as an override for this visit.
  const hasExplicitFilters = !!initialFilters.types && initialFilters.types.length > 0;
  const ownState = useActivityFilterState({
    enabled: props.filterState === undefined,
    initialOverride: hasExplicitFilters ? initialFilters : undefined,
  });
  const filterState = props.filterState ?? ownState;
  const ownOptions = useActivityFilterOptions(filterState.filters.types);
  return (
    <ControlledActivitiesDataTableSection
      {...props}
      filterState={filterState}
      filterOptions={props.filterOptions ?? ownOptions}
    />
  );
}

export function ActivitiesDataTableSection(props: ActivitiesDataTableSectionProps) {
  if (props.filterState && props.filterOptions) {
    return <ControlledActivitiesDataTableSection {...(props as ControlledProps)} />;
  }
  return <SelfManagedActivitiesDataTableSection {...props} />;
}

function ControlledActivitiesDataTableSection({
  title,
  id = "activities-data-table-section",
  focusActivityKey = null,
  onFocusConsumed,
  onClearAccountingExceptionScope,
  filterState,
  filterOptions,
  table: liftedTable,
  views,
}: ControlledProps) {
  const { t } = useTranslation('msp/user-activities');
  const effectiveTitle = title ?? t('table.title.all', { defaultValue: 'All activities' });
const LIST_VIEW_OPTIONS: ViewSwitcherOption<ListViewMode>[] = [
    { value: 'flat', label: t('table.viewSwitcher.flat', { defaultValue: 'Flat' }), icon: List },
    { value: 'grouped', label: t('table.viewSwitcher.grouped', { defaultValue: 'Grouped' }), icon: LayoutList },
];

function formatActivityPrintDate(dateString?: string): string {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString();
}
  const [activities, setActivities] = useState<Activity[]>([]);
  const activitiesRef = useRef<Activity[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adHocTitle, setAdHocTitle] = useState('');
  const [isAddingAdHoc, setIsAddingAdHoc] = useState(false);
  const { openActivityDrawer } = useActivityDrawer();
  const myGroups = useMyActivityGroups();
  const { refresh: refreshMyGroups } = myGroups;

  // "Viewing": whose activities to show. Empty string = the current user. Other values
  // require the caller to hold the schedule "view others" permission (resolved server-side).
  const { filters, targetUserId, setTargetUserId } = filterState;
  const { viewableUsers, canViewOthers } = useViewableUsers();

  const viewingOther = canViewOthers && targetUserId !== '';

  // Flat vs grouped mode (persisted per user)
  // LEVERAGE: friction preference-lane — each useUserPreference runs two serial server actions (getCurrentUser, then getUserPreference) on the one serial server-action lane, so this page's preferences queue behind each other; useUserPreferencesBatch would collapse them.
  const { value: savedListViewMode, setValue: setListViewMode } = useUserPreference<ListViewMode>(
    'activitiesListViewMode',
    {
      defaultValue: 'flat',
      localStorageKey: 'activitiesListViewMode',
      debounceMs: 300,
    }
  );
  const isAccountingExceptionScope = filters.taskScope === ACCOUNTING_EXCEPTIONS_TASK_SCOPE;
  // Deep link: grouped mode for activity focus, flat table mode for accounting exceptions.
  // Never written to the saved preference; an explicit ViewSwitcher choice replaces it.
  const [ephemeralListViewMode, setEphemeralListViewMode] = useState<ListViewMode | null>(
    focusActivityKey ? 'grouped' : isAccountingExceptionScope ? 'flat' : null
  );
  const listViewMode: ListViewMode =
    ephemeralListViewMode ?? (isAccountingExceptionScope ? 'flat' : savedListViewMode);

  // Deep-link focus: the key waiting to be scrolled to, and the "not in view" alert state.
  const [pendingFocusKey, setPendingFocusKey] = useState<string | null>(focusActivityKey);
  const [focusAlert, setFocusAlert] = useState<'notInView' | 'notOnList' | null>(null);
  const [focusFiltersCleared, setFocusFiltersCleared] = useState(false);
  // The effective filters/mode the current `activities` were loaded for.
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  // A new deep link (re)targets myself in grouped mode, for this visit only.
  useEffect(() => {
    if (!focusActivityKey) return;
    setPendingFocusKey(focusActivityKey);
    setEphemeralListViewMode('grouped');
    setTargetUserId('');
    setFocusAlert(null);
    setFocusFiltersCleared(false);
  }, [focusActivityKey, setTargetUserId]);

  // Use the enhanced cache hook with loading state
  const {
    getActivities,
    invalidateCache,
    isLoading,
    isInitialLoad
  } = useActivitiesCache();

  // Ungrouped collapse state (read here for print view, owned by UngroupedSection)
  // LEVERAGE: friction preference-lane — each useUserPreference runs two serial server actions (getCurrentUser, then getUserPreference) on the one serial server-action lane, so this page's preferences queue behind each other; useUserPreferencesBatch would collapse them.
  const { value: ungroupedCollapsed } = useUserPreference<boolean>(
    'activitiesUngroupedCollapsed',
    { defaultValue: false, localStorageKey: 'activitiesUngroupedCollapsed' }
  );

  // User-defined activity groups (shared between GroupedActivitiesView + PrintableActivitiesView).
  // Myself: the workspace-wide store (shared with the ticket/task "My group" control and the
  // action menu, so changes made anywhere show here immediately). Another user: a read-only
  // direct fetch that never touches the store.
  const [otherUserGroups, setOtherUserGroups] = useState<ActivityGroup[]>([]);
  const activityGroups = viewingOther ? otherUserGroups : (myGroups.groups ?? NO_GROUPS);
  const [printActivities, setPrintActivities] = useState<Activity[] | null>(null);

  // Groups belong to whoever is being viewed (self by default). Passing the
  // selected user id makes the grouped view show that user's groups instead of
  // the caller's. Depends on targetUserId so switching users reloads groups.
  const loadActivityGroups = useCallback(async (): Promise<ActivityGroup[]> => {
    if (!viewingOther) {
      return refreshMyGroups();
    }
    try {
      const groups = await getUserActivityGroups(targetUserId || undefined);
      setOtherUserGroups(groups);
      return groups;
    } catch (err) {
      console.error('Error loading activity groups:', err);
      setOtherUserGroups([]);
      return [];
    }
  }, [viewingOther, targetUserId, refreshMyGroups]);

  // Load groups when grouped mode is active (and reload when the viewed user changes)
  useEffect(() => {
    if (listViewMode === 'grouped') {
      loadActivityGroups();
    }
  }, [listViewMode, loadActivityGroups]);

  // Pagination State
  const [currentPage, setCurrentPage] = useState(1);
  const ownTable = useActivityTableState();
  const table = liftedTable ?? ownTable;
  const { pageSize, setPageSize } = table;
  const [totalItems, setTotalItems] = useState(0);
  const [scheduleContinuation, setScheduleContinuation] = useState<string | null>(null);
  const [adHocContinuation, setAdHocContinuation] = useState<string | null>(null);
  const [scheduleHasMore, setScheduleHasMore] = useState(false);
  const [adHocHasMore, setAdHocHasMore] = useState(false);
  const [scheduleSourceComplete, setScheduleSourceComplete] = useState(true);
  const [adHocSourceComplete, setAdHocSourceComplete] = useState(true);
  const [scheduleRangeStart, setScheduleRangeStart] = useState<string | undefined>();
  const [scheduleRangeEnd, setScheduleRangeEnd] = useState<string | undefined>();
  const [loadingScheduleContinuation, setLoadingScheduleContinuation] = useState(false);
  const [scheduleBaseLoaded, setScheduleBaseLoaded] = useState(false);
  const activityRequestGeneration = useRef(0);
  const previousActivityQueryKey = useRef<string | null>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const scheduleBaseLoadedRef = useRef(false);

  // Sort state (server-side)
  const { setSort } = table;
  const sortBy = table.sort?.by as ActivitySortBy | undefined;
  const sortDirection = table.sort?.direction ?? 'asc';

  const handleSortChange = useCallback((nextSortBy: string, nextDirection: 'asc' | 'desc') => {
    setSort({ by: nextSortBy, direction: nextDirection });
    setCurrentPage(1); // reset to first page on sort change
  }, [setSort]);

  // Use useCallback to memoize loadActivities with cache.
  // In grouped mode, we load ALL activities (no pagination) so DnD works across
  // the full set. Uses a large page size as a practical upper bound.
  const getEffectiveFilters = useCallback((): ActivityFilters => ({
    ...filters,
    types: filters.types && filters.types.length > 0
      ? filters.types
      : Object.values(ActivityType),
    sortBy,
    sortDirection,
    targetUserId: targetUserId || undefined,
    includeAssigneeNames: true,
  }), [filters, sortBy, sortDirection, targetUserId]);

  const activityQueryKey = useMemo(() => buildLoadedKey(getEffectiveFilters(), listViewMode), [getEffectiveFilters, listViewMode]);

  const loadActivities = useCallback(async () => {
    let requestId: number | undefined;
    try {
      const effectiveFilters = getEffectiveFilters();

      const effectivePage = listViewMode === 'grouped' ? 1 : currentPage;
      const effectivePageSize = listViewMode === 'grouped' ? MAX_SCHEDULE_RESULTS : pageSize;

      // Compute the key before awaiting so it reflects exactly what was requested.
      const requestKey = buildLoadedKey(effectiveFilters, listViewMode);
      if (listViewMode !== 'grouped' && scheduleBaseLoadedRef.current && loadedKeyRef.current === requestKey) {
        // Once continuation mode has loaded a bounded base, ordinary table pages
        // still read the remaining rows from that aggregation before schedule
        // continuation advances its source cursor.
        const requiredCount = effectivePage * effectivePageSize;
        // A page change covered by the local buffer is a presentation-only
        // transition. It must not invalidate a concurrent schedule continuation.
        if (activitiesRef.current.length >= requiredCount) return;
        requestId = ++activityRequestGeneration.current;
        if (activitiesRef.current.length < requiredCount) {
          const result = await getActivities(effectiveFilters, effectivePage, effectivePageSize);
          if (requestId !== activityRequestGeneration.current) return;
          const known = new Set(activitiesRef.current.map(activity => activity.id));
          const combined = sortActivityResults([
            ...activitiesRef.current,
            ...result.activities.filter(activity => !known.has(activity.id)),
          ], sortBy, sortDirection);
          activitiesRef.current = combined;
          setActivities(combined);
          setTotalItems(result.totalCount);
          if (result.scheduleContinuation !== undefined) setScheduleContinuation(result.scheduleContinuation ?? null);
          if (result.adHocContinuation !== undefined) setAdHocContinuation(result.adHocContinuation ?? null);
          if (result.scheduleRangeStart) setScheduleRangeStart(result.scheduleRangeStart);
          if (result.scheduleRangeEnd) setScheduleRangeEnd(result.scheduleRangeEnd);
          return;
        }
        return;
      }
      requestId = ++activityRequestGeneration.current;
      scheduleBaseLoadedRef.current = false;
      setScheduleBaseLoaded(false);
      setScheduleContinuation(null);
      setAdHocContinuation(null);
      setScheduleHasMore(false);
      setAdHocHasMore(false);
      setLoadingScheduleContinuation(false);

      const result = await getActivities(
        effectiveFilters,
        effectivePage,
        effectivePageSize
      );

      if (requestId !== activityRequestGeneration.current) return;

      activitiesRef.current = result.activities;
      setActivities(result.activities);
      setTotalItems(result.totalCount);
      setScheduleContinuation(result.scheduleContinuation ?? null);
      setAdHocContinuation(result.adHocContinuation ?? null);
      setScheduleRangeStart(result.scheduleRangeStart);
      setScheduleRangeEnd(result.scheduleRangeEnd);
      setScheduleHasMore(result.scheduleHasMore ?? !!result.scheduleContinuation);
      setAdHocHasMore(result.adHocHasMore ?? !!result.adHocContinuation);
      setScheduleSourceComplete(result.scheduleSourceComplete ?? !result.scheduleHasMore);
      setAdHocSourceComplete(result.adHocSourceComplete ?? !result.adHocHasMore);
      loadedKeyRef.current = requestKey;
      setLoadedKey(requestKey);
      setError(null);
    } catch (err) {
      if (requestId !== undefined && requestId !== activityRequestGeneration.current) return;
      console.error(`Error loading activities:`, err);
      setError(t('table.errors.loadFailed', { defaultValue: 'Failed to load activities. Please try again later.' }));
    }
  }, [currentPage, pageSize, getActivities, getEffectiveFilters, listViewMode, t]);

  const resetBufferedScheduleRead = useCallback(() => {
    // Invalidate any in-flight base or continuation response before clearing the
    // buffer. A late completion must not restore data from before a mutation.
    activityRequestGeneration.current++;
    scheduleBaseLoadedRef.current = false;
    loadedKeyRef.current = null;
    activitiesRef.current = [];
    setActivities([]);
    setTotalItems(0);
    setScheduleBaseLoaded(false);
    setScheduleContinuation(null);
    setAdHocContinuation(null);
    setScheduleHasMore(false);
    setAdHocHasMore(false);
    setScheduleSourceComplete(true);
    setAdHocSourceComplete(true);
    setScheduleRangeStart(undefined);
    setScheduleRangeEnd(undefined);
    setLoadingScheduleContinuation(false);
  }, []);

  const loadMoreScheduleActivities = useCallback(async () => {
    if (loadingScheduleContinuation || (!scheduleHasMore && !adHocHasMore && !scheduleContinuation && !adHocContinuation)) return;
    const requestId = activityRequestGeneration.current;
    setLoadingScheduleContinuation(true);
    try {
      if (scheduleBaseLoaded && !scheduleContinuation && !adHocContinuation && activitiesRef.current.length < totalItems) {
        // Finish ordinary aggregation pages before advancing the schedule source
        // cursor; otherwise a schedule cursor could skip later ticket/task rows.
        const aggregationPage = Math.floor(activitiesRef.current.length / MAX_SCHEDULE_RESULTS) + 1;
        const page = await fetchActivities(getEffectiveFilters(), aggregationPage, MAX_SCHEDULE_RESULTS);
        if (requestId !== activityRequestGeneration.current) return;
        const seen = new Set(activitiesRef.current.map(activity => activity.id));
        const combined = sortActivityResults([
          ...activitiesRef.current,
          ...page.activities.filter(activity => !seen.has(activity.id)),
        ], sortBy, sortDirection);
        activitiesRef.current = combined;
        setActivities(combined);
        setTotalItems(page.totalCount);
        setScheduleContinuation(page.scheduleContinuation ?? null);
        setAdHocContinuation(page.adHocContinuation ?? null);
        setScheduleRangeStart(page.scheduleRangeStart ?? scheduleRangeStart);
        setScheduleRangeEnd(page.scheduleRangeEnd ?? scheduleRangeEnd);
        setScheduleHasMore(page.scheduleHasMore ?? !!page.scheduleContinuation);
        setAdHocHasMore(page.adHocHasMore ?? !!page.adHocContinuation);
        setScheduleSourceComplete(page.scheduleSourceComplete ?? !page.scheduleHasMore);
        setAdHocSourceComplete(page.adHocSourceComplete ?? !page.adHocHasMore);
        return;
      }
      if (!scheduleBaseLoaded) {
        // Load one bounded aggregation page, retaining the other activity
        // types and the current table page while exposing any source cursors.
        const base = await fetchActivities(getEffectiveFilters(), 1, MAX_SCHEDULE_RESULTS);
        if (requestId !== activityRequestGeneration.current) return;
        activitiesRef.current = base.activities;
        setActivities(base.activities);
        setTotalItems(base.totalCount);
        setScheduleContinuation(base.scheduleContinuation ?? null);
        setAdHocContinuation(base.adHocContinuation ?? null);
        setScheduleRangeStart(base.scheduleRangeStart);
        setScheduleRangeEnd(base.scheduleRangeEnd);
        setScheduleHasMore(base.scheduleHasMore ?? !!base.scheduleContinuation);
        setAdHocHasMore(base.adHocHasMore ?? !!base.adHocContinuation);
        setScheduleSourceComplete(base.scheduleSourceComplete ?? !base.scheduleHasMore);
        setAdHocSourceComplete(base.adHocSourceComplete ?? !base.adHocHasMore);
        scheduleBaseLoadedRef.current = true;
        setScheduleBaseLoaded(true);
        return;
      }
      const result = await fetchActivities({
        ...getEffectiveFilters(),
        types: [ActivityType.SCHEDULE],
        scheduleRangeStart,
        scheduleRangeEnd,
        scheduleSourceComplete,
        adHocSourceComplete,
        scheduleContinuation: scheduleContinuation ?? undefined,
        adHocContinuation: adHocContinuation ?? undefined,
      }, 1, MAX_SCHEDULE_RESULTS);
      if (requestId !== activityRequestGeneration.current) return;
      let addedCount = 0;
      setActivities(previous => {
        const seen = new Set(previous.map(activity => activity.id));
        const newActivities = result.activities.filter(activity => !seen.has(activity.id));
        addedCount = newActivities.length;
        const combined = sortActivityResults([...previous, ...newActivities], sortBy, sortDirection);
        activitiesRef.current = combined;
        return combined;
      });
      setScheduleContinuation(result.scheduleContinuation ?? null);
      setAdHocContinuation(result.adHocContinuation ?? null);
      setScheduleRangeStart(result.scheduleRangeStart ?? scheduleRangeStart);
      setScheduleRangeEnd(result.scheduleRangeEnd ?? scheduleRangeEnd);
      setScheduleHasMore(result.scheduleHasMore ?? !!result.scheduleContinuation);
      setAdHocHasMore(result.adHocHasMore ?? !!result.adHocContinuation);
      setScheduleSourceComplete(result.scheduleSourceComplete ?? !result.scheduleHasMore);
      setAdHocSourceComplete(result.adHocSourceComplete ?? !result.adHocHasMore);
      setTotalItems(previous => previous + addedCount);
    } catch (err) {
      if (requestId !== activityRequestGeneration.current) return;
      console.error('Error continuing schedule activities:', err);
      setError(t('table.errors.loadFailed', { defaultValue: 'Failed to load activities. Please try again later.' }));
    } finally {
      if (requestId === activityRequestGeneration.current) setLoadingScheduleContinuation(false);
    }
  }, [loadingScheduleContinuation, scheduleHasMore, adHocHasMore, scheduleContinuation, adHocContinuation, scheduleBaseLoaded,
    getEffectiveFilters, scheduleRangeStart, scheduleRangeEnd, scheduleSourceComplete, adHocSourceComplete, sortBy, sortDirection, t]);

  // useEffect to trigger loadActivities when filters or pagination changes
  useEffect(() => {
    // Saved filters resolve in stages. Do not query with defaults while the
    // authoritative preference is still loading; overrides are already ready.
    if (!filterState.isReady) return;
    const queryChanged = previousActivityQueryKey.current !== activityQueryKey;
    previousActivityQueryKey.current = activityQueryKey;
    if (queryChanged || !scheduleBaseLoaded) loadActivities();
  }, [loadActivities, activityQueryKey, filterState.isReady]);

  useEffect(() => () => { activityRequestGeneration.current++; }, []);

  // Memoize event handlers to prevent unnecessary re-renders
  const handleViewDetails = useCallback((activity: Activity) => {
    openActivityDrawer(activity);
  }, [openActivityDrawer]);

  const handleRefresh = useCallback(() => {
    // Invalidate cache to ensure fresh data
    resetBufferedScheduleRead();
    invalidateCache();
    loadActivities();
  }, [loadActivities, invalidateCache, resetBufferedScheduleRead]);

  // Refetch when another consumer of the shared cache (the activity drawer) reports a change.
  // Skip the initial value so mounting doesn't trigger a duplicate load.
  const { version: invalidationVersion } = useActivitiesInvalidationSignal();
  const lastHandledInvalidationVersion = useRef(invalidationVersion);
  useEffect(() => {
    if (invalidationVersion === lastHandledInvalidationVersion.current) return;
    lastHandledInvalidationVersion.current = invalidationVersion;
    handleRefresh();
  }, [invalidationVersion, handleRefresh]);

  const handleAddAdHoc = useCallback(async () => {
    const title = adHocTitle.trim();
    if (!title || isAddingAdHoc) return;
    setIsAddingAdHoc(true);
    try {
      await createAdHocActivity({ title });
      setAdHocTitle('');
      resetBufferedScheduleRead();
      invalidateCache();
      await loadActivities();
    } catch (err) {
      console.error('Error creating ad-hoc item:', err);
      setError(t('table.errors.addAdHocFailed', { defaultValue: 'Failed to add ad-hoc item. Please try again.' }));
    } finally {
      setIsAddingAdHoc(false);
    }
  }, [adHocTitle, isAddingAdHoc, invalidateCache, loadActivities, resetBufferedScheduleRead, t]);

  const accountingScopeOrganisation = useMemo(() => {
    if (!isAccountingExceptionScope) return null;
    for (const item of activities) {
      if (item.type === ActivityType.WORKFLOW_TASK) {
        const orgName = (item as { contextData?: Record<string, unknown> }).contextData?.organisation_name;
        if (typeof orgName === 'string' && orgName.trim()) {
          return orgName.trim();
        }
      }
    }
    return filters.accountingRealm ?? null;
  }, [activities, filters.accountingRealm, isAccountingExceptionScope]);

  const handleClearAccountingScope = useCallback(() => {
    setEphemeralListViewMode(null);
    if (onClearAccountingExceptionScope) {
      onClearAccountingExceptionScope();
    } else {
      filterState.clearOverride();
    }
    setCurrentPage(1);
  }, [filterState, onClearAccountingExceptionScope]);

  const handleFilterChange = useCallback((newFilters: ActivityFilters) => {
    if (isAccountingExceptionScope) {
      const { taskScope: _ts, accountingProvider: _ap, accountingRealm: _ar, ...cleaned } = newFilters;
      filterState.setFilters(cleaned);
    } else {
      filterState.setFilters(newFilters);
    }
    setCurrentPage(1);
  }, [filterState, isAccountingExceptionScope]);

  const handleAddressFilters = useCallback((addressFilters: ActivityFilters | null) => {
    filterState.setAddressFilters(addressFilters);
    setCurrentPage(1);
  }, [filterState]);

  const currentKey = useMemo(
    () => buildLoadedKey(getEffectiveFilters(), listViewMode),
    [getEffectiveFilters, listViewMode]
  );

  const handleTargetUserChange = useCallback((value: string) => {
    setTargetUserId(value);
    setCurrentPage(1);
  }, [setTargetUserId]);

  const preparePrintActivities = useCallback(async () => {
    if (listViewMode === 'grouped') {
      await loadActivityGroups();
    }

    const effectiveFilters = getEffectiveFilters();
    const printPageSize = Math.max(
      totalItems,
      activities.length,
      pageSize,
      PRINT_FALLBACK_PAGE_SIZE
    );

    const result = await fetchActivities(effectiveFilters, 1, printPageSize);
    setPrintActivities(collapseRecurringSeries(result.activities));
  }, [activities.length, getEffectiveFilters, listViewMode, loadActivityGroups, pageSize, totalItems]);

  const cleanupPrintActivities = useCallback(() => {
    setPrintActivities(null);
  }, []);

  const handlePageChange = useCallback((newPage: number) => {
    setCurrentPage(newPage);
  }, []);

  const handlePageSizeChange = useCallback((newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1); // Reset to first page when changing page size
  }, [setPageSize]);

  // LEVERAGE: friction recurring-collapse-per-page — the table collapses recurring series
  // client-side per page, so totalCount counts occurrences and pages can come up short; the
  // server-side `collapseRecurringSeries` filter key fixes both but changes table pagination.
  const filteredActivitiesForTable = useMemo(() => (
    collapseRecurringSeries(activities)
  ), [activities]);
  const visibleActivitiesForTable = useMemo(() => {
    // Server reads already return the requested page. Only the accumulated
    // continuation buffer needs an offset for the visible table page.
    if (!scheduleBaseLoaded) return filteredActivitiesForTable;
    const start = (currentPage - 1) * pageSize;
    return filteredActivitiesForTable.slice(start, start + pageSize);
  }, [filteredActivitiesForTable, currentPage, pageSize, scheduleBaseLoaded]);

  // ---- Deep-link focus ------------------------------------------------------------------
  // Resolve only once everything the answer depends on is current: the activities for the
  // present filters/mode, the (late-arriving) saved filters, and my groups.
  const groupsReady = viewingOther || myGroups.status === 'ready' || myGroups.status === 'error';
  const focusReady =
    pendingFocusKey !== null &&
    listViewMode === 'grouped' &&
    !viewingOther &&
    !error &&
    (filterState.isReady || focusFiltersCleared) &&
    groupsReady &&
    loadedKey === currentKey;
  const focusFound = focusReady && filteredActivitiesForTable.some((a) => `${a.type}:${a.id}` === pendingFocusKey);

  useEffect(() => {
    if (!focusReady) return;
    if (focusFound) {
      setFocusAlert(null);
      return;
    }
    setFocusAlert(focusFiltersCleared ? 'notOnList' : 'notInView');
    // Reported: drop the URL param so a refresh doesn't repeat this. The alert's retry button
    // keeps working off the section's own pending key.
    onFocusConsumed?.();
  }, [focusReady, focusFound, focusFiltersCleared, onFocusConsumed]);

  const handleFocusHandled = useCallback(() => {
    setPendingFocusKey(null);
    setFocusAlert(null);
    onFocusConsumed?.();
  }, [onFocusConsumed]);

  // "Clear filters": for this visit only (saved filters are NOT written), show every table type
  // and drop the closed restriction, then retry the focus.
  const handleClearFiltersForFocus = useCallback(() => {
    filterState.setOverrideFilters({ types: DEFAULT_TABLE_TYPES });
    setCurrentPage(1);
    setFocusFiltersCleared(true);
    setFocusAlert(null);
  }, [filterState]);

  const activityPrintColumns = useMemo<PrintColumnOption<Activity>[]>(() => [
    {
      key: 'type',
      label: t('table.columns.type', { defaultValue: 'Type' }),
      header: t('table.columns.type', { defaultValue: 'Type' }),
      render: (activity) => t(`table.activityTypes.${activity.type}`, {
        defaultValue: activity.type,
      }),
      className: 'ua-print-type-column',
    },
    {
      key: 'title',
      label: t('table.columns.title', { defaultValue: 'Title' }),
      header: t('table.columns.title', { defaultValue: 'Title' }),
      render: (activity) => activity.title,
      className: 'ua-print-title-column',
    },
    {
      key: 'status',
      label: t('table.columns.status', { defaultValue: 'Status' }),
      header: t('table.columns.status', { defaultValue: 'Status' }),
      render: (activity) => activity.status || t('table.values.emDash', { defaultValue: '—' }),
    },
    {
      key: 'priority',
      label: t('table.columns.priority', { defaultValue: 'Priority' }),
      header: t('table.columns.priority', { defaultValue: 'Priority' }),
      render: (activity) => activity.priorityName || activity.priority || t('table.values.emDash', { defaultValue: '—' }),
    },
    {
      key: 'dueDate',
      label: t('table.columns.dueDate', { defaultValue: 'Due date' }),
      header: t('table.columns.dueDate', { defaultValue: 'Due date' }),
      render: (activity) => formatActivityPrintDate(activity.dueDate) || t('table.values.noDueDate', { defaultValue: 'No due date' }),
      className: 'ua-print-date-column',
    },
  ], [t]);
  const {
    selectedColumnKeys: selectedActivityPrintColumnKeys,
    selectedColumns: selectedActivityPrintColumns,
    setSelectedColumnKeys: setSelectedActivityPrintColumnKeys,
    resetSelectedColumnKeys: resetSelectedActivityPrintColumnKeys,
  } = usePrintColumnSelection('print-columns:user-activities', activityPrintColumns);

  const [isPrintOptionsOpen, setIsPrintOptionsOpen] = useState(false);

  const { triggerPrint: triggerPrintActivities, isPreparing: isPreparingActivityPrint } = usePrintAction({
    onBeforePrint: preparePrintActivities,
    onAfterPrint: cleanupPrintActivities,
  });

  return (
    <>
    {/* The groups take the whole width; only the table ends its card. */}
    <Card data-card={listViewMode === 'grouped' ? undefined : ''} id={id} className="ua-print-hide">
      <CardHeader className="flex flex-row items-center justify-between pb-head">
        <CardTitle>{effectiveTitle}</CardTitle>
        <div className="flex items-center gap-toolbar">
          <ViewSwitcher<ListViewMode>
            options={LIST_VIEW_OPTIONS}
            currentView={listViewMode}
            onChange={(v) => {
              // An explicit choice wins over the deep-link override and is the only thing that
              // writes the saved preference.
              setEphemeralListViewMode(v);
              setListViewMode(v);
            }}
          />
          <Button
            id={`${id}-refresh-button`}
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            disabled={isLoading}
          >
            <RefreshCw className="h-4 w-4 mr-toolbar" />
            {t('table.actions.refresh', { defaultValue: 'Refresh' })}
          </Button>
          <div className="w-px h-6 bg-border" />
          <ShareActionsMenu
            id={`${id}-share-actions`}
            triggerSize="sm"
            tooltip={t('actions.print', { defaultValue: 'Print' })}
            disabled={isLoading || activities.length === 0}
            actions={[
              {
                id: `${id}-share-print`,
                icon: Printer,
                label: t('table.actions.print', { defaultValue: 'Print' }),
                onSelect: () => { void triggerPrintActivities(); },
                disabled: isPreparingActivityPrint,
              },
              {
                id: `${id}-share-print-options`,
                icon: Settings2,
                label: t('actions.printOptions', { defaultValue: 'Print options' }),
                onSelect: () => setIsPrintOptionsOpen(true),
              },
            ] satisfies ShareAction[]}
          />
        </div>
      </CardHeader>
      <CardContent>
        <ActivityGroupMenuScope enabled={!viewingOther}>
        {(canViewOthers || !viewingOther) && (
          <div className="mb-head flex flex-wrap items-center gap-toolbar">
            {!viewingOther && (
              <>
                <Input
                  id={`${id}-add-adhoc-input`}
                  value={adHocTitle}
                  onChange={(e) => setAdHocTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleAddAdHoc();
                    }
                  }}
                  placeholder={t('table.adHoc.addPlaceholder', { defaultValue: 'Add activity' })}
                  className="max-w-sm text-sm"
                  disabled={isAddingAdHoc}
                />
                <CreateButton
                  id={`${id}-add-adhoc-button`}
                  variant="default"
                  size="sm"
                  onClick={() => void handleAddAdHoc()}
                  disabled={isAddingAdHoc || adHocTitle.trim().length === 0}
                  label={t('table.adHoc.addButton', { defaultValue: 'Add activity' })}
                />
              </>
            )}
            {canViewOthers && (
              <ViewingUserPicker
                id={`${id}-viewing-user`}
                className="ml-auto flex items-center gap-toolbar"
                value={targetUserId}
                onChange={handleTargetUserChange}
                users={viewableUsers}
              />
            )}
          </div>
        )}
        {isAccountingExceptionScope && (
          <Alert id={`${id}-accounting-exceptions-banner`} variant="info" className="mb-block">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-block">
              <span>
                {accountingScopeOrganisation
                  ? t('accountingExceptions.banner', {
                      provider: accountingProviderLabel(filters.accountingProvider),
                      organisation: accountingScopeOrganisation,
                      defaultValue:
                        'Showing open {{provider}} sync exceptions for {{organisation}}. Your saved activity filters and views are temporarily bypassed.',
                    })
                  : t('accountingExceptions.bannerNoOrg', {
                      provider: accountingProviderLabel(filters.accountingProvider),
                      defaultValue:
                        'Showing open {{provider}} sync exceptions. Your saved activity filters and views are temporarily bypassed.',
                    })}
              </span>
              <Button
                id={`${id}-clear-accounting-exception-scope`}
                type="button"
                size="sm"
                variant="outline"
                onClick={handleClearAccountingScope}
              >
                {t('accountingExceptions.showAllActivities', { defaultValue: 'Show all activities' })}
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {focusAlert && (
          <Alert id={`${id}-deep-link-alert`} variant="info" className="mb-block">
            <AlertDescription className="flex flex-wrap items-center gap-block">
              <span>
                {focusAlert === 'notInView'
                  ? t('deepLink.notInView', { defaultValue: "This item isn't in your current view." })
                  : t('deepLink.notOnList', { defaultValue: 'This item is no longer on your activities list.' })}
              </span>
              {focusAlert === 'notInView' && (
                <Button
                  id={`${id}-deep-link-clear-filters`}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleClearFiltersForFocus}
                >
                  {t('deepLink.clearFilters', { defaultValue: 'Clear filters' })}
                </Button>
              )}
            </AlertDescription>
          </Alert>
        )}
        <ActivitiesTableFilters
          filters={filters}
          onChange={handleFilterChange}
          onAddress={handleAddressFilters}
          inAddress={!filterState.hasOverride}
          views={views}
          columns={listViewMode === 'flat' ? table.columns : undefined}
          {...filterOptions}
        />
        {isInitialLoad || (isLoading && activities.length === 0) ? (
          <ActivitiesTableSkeleton rowCount={pageSize} />
        ) : error ? (
          <div className="flex justify-center items-center h-40">
            <p className="text-destructive">{error}</p>
          </div>
        ) : activities.length === 0 ? (
          <div className="flex justify-center items-center h-40">
            <p className="text-gray-500">{t('table.states.noActivities', { defaultValue: 'No activities found' })}</p>
          </div>
        ) : filteredActivitiesForTable.length === 0 ? (
          <div className="flex justify-center items-center h-40">
            <p className="text-gray-500">{t('table.states.noMatching', { defaultValue: 'No activities found matching filters' })}</p>
          </div>
        ) : listViewMode === 'grouped' ? (
          <GroupedActivitiesView
            focusActivityKey={focusFound ? pendingFocusKey : null}
            onFocusHandled={handleFocusHandled}
            activities={filteredActivitiesForTable}
            serverGroups={activityGroups}
            onGroupsChange={async () => {
              await loadActivityGroups();
            }}
            onActionComplete={handleRefresh}
            readOnly={viewingOther}
          />
        ) : (
          <ActivitiesDataTable
            activities={visibleActivitiesForTable}
            onViewDetails={handleViewDetails}
            onActionComplete={handleRefresh}
            isLoading={isLoading}
            currentPage={currentPage}
            pageSize={pageSize}
            totalItems={totalItems}
            onPageChange={handlePageChange}
            onItemsPerPageChange={handlePageSizeChange}
            sortBy={sortBy}
            sortDirection={sortDirection}
            onSortChange={handleSortChange}
            columnState={table.columns.value}
            columnSizing={table.columnSizing}
            onColumnSizingChange={table.setColumnSizing}
            persistPageSize={!views?.controller.activeView}
          />
        )}
        {(scheduleHasMore || adHocHasMore || scheduleContinuation || adHocContinuation ||
          (scheduleBaseLoaded && activities.length < totalItems)) && (
          <div className="flex justify-center pt-block">
            <Button id={`${id}-load-more-schedule`} variant="outline" onClick={loadMoreScheduleActivities} disabled={loadingScheduleContinuation}>
              {loadingScheduleContinuation ? t('table.actions.loadingMore', { defaultValue: 'Loading…' }) : t('table.actions.loadMoreSchedule', { defaultValue: 'Load more schedule activities' })}
            </Button>
          </div>
        )}
        </ActivityGroupMenuScope>
      </CardContent>
    </Card>
    <PrintableActivitiesView
      activities={printActivities ?? filteredActivitiesForTable}
      grouped={listViewMode === 'grouped'}
      serverGroups={activityGroups}
      ungroupedCollapsed={ungroupedCollapsed}
      title={effectiveTitle}
      columns={selectedActivityPrintColumns}
    />
    <PrintOptionsDialog
      id={`${id}-print-options-dialog`}
      open={isPrintOptionsOpen}
      onOpenChange={setIsPrintOptionsOpen}
      title={t('table.print.optionsDialog.title', { defaultValue: 'Print options' })}
      description={t('table.print.optionsDialog.description', {
        defaultValue: 'Choose which columns to include when printing activities.',
      })}
      columns={activityPrintColumns}
      selectedColumnKeys={selectedActivityPrintColumnKeys}
      onSelectedColumnKeysChange={setSelectedActivityPrintColumnKeys}
      onReset={resetSelectedActivityPrintColumnKeys}
      onPrint={() => triggerPrintActivities()}
      isPrinting={isPreparingActivityPrint}
    />
    </>
  );
}
