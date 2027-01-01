'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { DroppedReferenceCollector } from '@alga-psa/list-views/lib/adapterHelpers';
import { findExistingSavedFilterTagIds, isTagActionError } from '@alga-psa/tags/actions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ActivityFilters } from '@alga-psa/types';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { activityFiltersFromAddress, DEFAULT_ACTIVITY_FILTERS } from '../lib/activityFilterValues';
import { useDroppedActivityReport, type DroppedActivityReport } from './useDroppedActivityReport';

export { DEFAULT_ACTIVITY_FILTERS };

export interface ActivityFilterState {
  /** Effective filters (override ?? address ?? user/saved). */
  filters: ActivityFilters;
  /**
   * The saved preference and any tag validation have settled, the user has edited,
   * or an override is active.
   * Consumers must not fetch before this: the localStorage stage alone can still be overwritten
   * by the server value, which would show unfiltered rows and then refetch.
   */
  isReady: boolean;
  /** A View All / deep-link override is in effect. */
  hasOverride: boolean;
  /** User edit: persists, takes over from the saved preference, clears any override. */
  setFilters(filters: ActivityFilters): void;
  /** This visit only, never persisted (View All, deep-link "Clear filters"). */
  setOverrideFilters(filters: ActivityFilters): void;
  clearOverride(): void;
  /**
   * The page address was changed from outside: its filters are used, not persisted. Null when it has
   * none any more: the saved ones are back.
   */
  setAddressFilters(filters: ActivityFilters | null): void;
  /** '' = myself; in memory only. */
  targetUserId: string;
  setTargetUserId(id: string): void;
}

/** What `useActivityListViews` needs besides, to rank a saved view against the filters. */
export interface ActivityFilterSource extends ActivityFilterState {
  /** Where the filters come from. `own`: the person's, edited now or remembered. */
  layer: 'override' | 'address' | 'own';
  /** The person changed a filter in this visit. */
  isEdited: boolean;
  /** The remembered filters, without deleted tags, and whether they are final. */
  savedFilters: ActivityFilters;
  isSavedResolved: boolean;
}

/**
 * The activities filter model shared by the table and cards views.
 *
 * Until the user makes their own edit the saved filters (the `activitiesTableFilters`
 * preference) ARE the filters — read straight from the preference rather than mirrored into
 * local state through an effect. useUserPreference resolves in two stages (localStorage, then
 * the authoritative server value), so a mirror would always be one commit behind the value
 * `isReady` reports on, and consumers would fire their first query with the previous stage's
 * filters. Reading it directly keeps the two in step and still picks up the late server value,
 * instead of latching the initial default and silently dropping saved filters (due/created
 * dates, client, tags…) on reload.
 *
 * A page address with filters comes before the saved ones, for that visit: a link shows what it
 * says. They are persisted with the first edit, like any other.
 */
export function useActivityFilterState(
  opts: {
    initialOverride?: ActivityFilters;
    /** Instead of the filters in the address, for an address that names a saved view. */
    initialAddressFilters?: ActivityFilters;
    /** False where another instance holds the state: this one neither loads nor repairs it. */
    enabled?: boolean;
    /** Reports the tags the saved filters lost, instead of the message of this hook. */
    onDropped?: DroppedActivityReport;
  } = {}
): ActivityFilterSource {
  // LEVERAGE: friction preference-lane — each useUserPreference runs two serial server actions (getCurrentUser, then getUserPreference) on the one serial server-action lane, so this page's preferences queue behind each other; useUserPreferencesBatch would collapse them.
  const {
    value: savedFilters,
    setValue: setSavedFilters,
    hasResolved: filtersResolved,
    error: preferenceError,
  } = useUserPreference<ActivityFilters>('activitiesTableFilters', {
    defaultValue: DEFAULT_ACTIVITY_FILTERS,
    localStorageKey: 'activitiesTableFilters',
    debounceMs: 1000,
    skipServerFetch: opts.enabled === false,
  });

  const [userFilters, setUserFilters] = useState<ActivityFilters>(DEFAULT_ACTIVITY_FILTERS);
  const [override, setOverride] = useState<ActivityFilters | null>(opts.initialOverride ?? null);
  const searchParams = useSearchParams();
  const [addressFilters, setAddressFilters] = useState(() =>
    opts.initialAddressFilters ?? activityFiltersFromAddress(new URLSearchParams(searchParams?.toString())));
  const [userEdited, setUserEdited] = useState(false);
  const [targetUserId, setTargetUserId] = useState('');

  const { t } = useTranslation('msp/user-activities');
  const ownReport = useDroppedActivityReport();
  const report = opts.onDropped ?? ownReport;
  const [validation, setValidation] = useState<{
    source: ActivityFilters;
    filters: ActivityFilters;
    dropped: Array<{ field: string; ids: string[] }>;
  }>();
  const persistedRepair = useRef<ActivityFilters | undefined>(undefined);
  const needsValidation = opts.enabled !== false && !userEdited && !preferenceError
    && Boolean(savedFilters.ticketTagIds?.length || savedFilters.projectTaskTagIds?.length);

  const validated = needsValidation && (validation?.source === savedFilters || validation?.filters === savedFilters)
    ? validation : undefined;

  // Only the preference is repaired: an override or an address says what it says, and waits for nothing.
  const ownFilters = validated?.filters ?? savedFilters;
  const isSavedResolved = filtersResolved && (!needsValidation || !!validated);

  useEffect(() => {
    if (!filtersResolved || !needsValidation || validated) return;
    let cancelled = false;
    async function validateTags() {
      const requested = {
        ticket: savedFilters.ticketTagIds,
        project_task: savedFilters.projectTaskTagIds,
      };
      const collector = new DroppedReferenceCollector();
      let filters = savedFilters;
      try {
        const found = await findExistingSavedFilterTagIds(requested);
        if (!isTagActionError(found)
          && (!requested.ticket?.length || Array.isArray(found.ticket))
          && (!requested.project_task?.length || Array.isArray(found.project_task))) {
          const ticketTagIds = collector.keepList('ticketTagIds', requested.ticket, found.ticket && new Set(found.ticket));
          const projectTaskTagIds = collector.keepList('projectTaskTagIds', requested.project_task, found.project_task && new Set(found.project_task));
          if (collector.dropped.length > 0) {
            filters = { ...savedFilters, ticketTagIds, projectTaskTagIds };
            if (!ticketTagIds) delete filters.ticketTagIds;
            if (!projectTaskTagIds) delete filters.projectTaskTagIds;
          }
        }
      } catch (error) {
        console.error('[activities] failed to verify saved tags', error);
      }
      const gone = (before: string[] | undefined, after: string[] | undefined) =>
        (before ?? []).filter((id) => !after?.includes(id));
      const dropped = [
        { field: 'ticketTags', ids: gone(savedFilters.ticketTagIds, filters.ticketTagIds) },
        { field: 'taskTags', ids: gone(savedFilters.projectTaskTagIds, filters.projectTaskTagIds) },
      ].filter(({ ids }) => ids.length > 0);
      if (!cancelled) setValidation({ source: savedFilters, filters, dropped });
    }
    void validateTags();
    return () => { cancelled = true; };
  }, [filtersResolved, needsValidation, savedFilters, validated]);

  useEffect(() => {
    if (!validated?.dropped.length || persistedRepair.current === validated.source) return;
    persistedRepair.current = validated.source;
    setSavedFilters(validated.filters);
    report(t('dashboard.allActivitiesTitle', 'All activities'), validated.dropped);
  }, [validated, setSavedFilters, report, t]);

  const setFilters = useCallback((next: ActivityFilters) => {
    setUserEdited(true);
    setUserFilters(next);
    setOverride(null);
    setAddressFilters(null);
    setSavedFilters(next);
  }, [setSavedFilters]);

  const setOverrideFilters = useCallback((next: ActivityFilters) => setOverride(next), []);
  const clearOverride = useCallback(() => setOverride(null), []);

  return {
    filters: override ?? addressFilters ?? (userEdited ? userFilters : ownFilters),
    isReady: override !== null || addressFilters !== null || userEdited || isSavedResolved,
    hasOverride: override !== null,
    layer: override ? 'override' : addressFilters ? 'address' : 'own',
    isEdited: userEdited,
    savedFilters: ownFilters,
    isSavedResolved,
    setFilters,
    setOverrideFilters,
    clearOverride,
    setAddressFilters,
    targetUserId,
    setTargetUserId,
  };
}
