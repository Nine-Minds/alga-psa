'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { DroppedReferenceCollector } from '@alga-psa/list-views/lib/adapterHelpers';
import { useDroppedReferenceToast } from '@alga-psa/list-views/hooks/useDroppedReferenceToast';
import { findExistingSavedFilterTagIds, isTagActionError } from '@alga-psa/tags/actions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ActivityFilters } from '@alga-psa/types';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { DEFAULT_TABLE_TYPES } from '../components/constants';

export const DEFAULT_ACTIVITY_FILTERS: ActivityFilters = {
  types: DEFAULT_TABLE_TYPES,
  isClosed: false,
};

export interface ActivityFilterState {
  /** Effective filters (override ?? user/saved). */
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
  /** '' = myself; in memory only. */
  targetUserId: string;
  setTargetUserId(id: string): void;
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
 */
export function useActivityFilterState(
  opts: { initialOverride?: ActivityFilters; enabled?: boolean } = {}
): ActivityFilterState {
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
  const [userEdited, setUserEdited] = useState(false);
  const [targetUserId, setTargetUserId] = useState('');

  const { t } = useTranslation('msp/user-activities');
  const notifyDropped = useDroppedReferenceToast();
  const [validation, setValidation] = useState<{
    source: ActivityFilters;
    filters: ActivityFilters;
    dropped: DroppedReferenceCollector['dropped'];
  }>();
  const persistedRepair = useRef<ActivityFilters | undefined>(undefined);
  const needsValidation = opts.enabled !== false && !userEdited && !preferenceError
    && Boolean(savedFilters.ticketTagIds?.length || savedFilters.projectTaskTagIds?.length);

  const validated = needsValidation && (validation?.source === savedFilters || validation?.filters === savedFilters)
    ? validation : undefined;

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
      if (!cancelled) setValidation({ source: savedFilters, filters, dropped: collector.dropped });
    }
    void validateTags();
    return () => { cancelled = true; };
  }, [filtersResolved, needsValidation, savedFilters, validated]);

  useEffect(() => {
    if (!validated?.dropped.length || persistedRepair.current === validated.source) return;
    persistedRepair.current = validated.source;
    setSavedFilters(validated.filters);
    notifyDropped(t('dashboard.allActivitiesTitle', 'All activities'), validated.dropped);
  }, [validated, setSavedFilters, notifyDropped, t]);

  const setFilters = useCallback((next: ActivityFilters) => {
    setUserEdited(true);
    setUserFilters(next);
    setOverride(null);
    setSavedFilters(next);
  }, [setSavedFilters]);

  const setOverrideFilters = useCallback((next: ActivityFilters) => setOverride(next), []);
  const clearOverride = useCallback(() => setOverride(null), []);

  return {
    filters: override ?? (userEdited ? userFilters : validated?.filters ?? savedFilters),
    isReady: override !== null || userEdited || (filtersResolved && (!needsValidation || !!validated)),
    hasOverride: override !== null,
    setFilters,
    setOverrideFilters,
    clearOverride,
    targetUserId,
    setTargetUserId,
  };
}
