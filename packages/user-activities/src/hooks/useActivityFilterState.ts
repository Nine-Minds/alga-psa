'use client';

import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { ActivityFilters } from '@alga-psa/types';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { DEFAULT_TABLE_TYPES } from '../components/constants';
import { activityFiltersFromAddress, DEFAULT_ACTIVITY_FILTERS } from '../lib/activityFilterValues';

export { DEFAULT_ACTIVITY_FILTERS };

/**
 * A stored preference is untrusted input (it is plain JSON in a user-writable row). Anything
 * that is not an object falls back to the defaults, and the array-valued fields the UI calls
 * array methods on (`.includes`, `.length`) are coerced to arrays of strings so a poisoned
 * value cannot crash the activities views.
 */
export function normalizeStoredActivityFilters(value: unknown): ActivityFilters {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_ACTIVITY_FILTERS;
  const raw = { ...(value as Record<string, unknown>) };
  for (const key of ['types', 'status', 'priority', 'priorityIds', 'assignedTo', 'projectIds', 'phaseIds'] as const) {
    if (key in raw) {
      const v = raw[key];
      raw[key] = Array.isArray(v) ? v.filter((x) => typeof x === 'string') : key === 'types' ? DEFAULT_TABLE_TYPES : undefined;
    }
  }
  if (!('types' in raw)) raw.types = DEFAULT_TABLE_TYPES;
  return raw as unknown as ActivityFilters;
}

export interface ActivityFilterState {
  /** Effective filters (override ?? address ?? user/saved). */
  filters: ActivityFilters;
  /**
   * The authoritative saved prefs have resolved, the user has edited, or an override is active.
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
  /** The remembered filters, and whether they are final. */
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
  } = {}
): ActivityFilterSource {
  // LEVERAGE: friction preference-lane — each useUserPreference runs two serial server actions (getCurrentUser, then getUserPreference) on the one serial server-action lane, so this page's preferences queue behind each other; useUserPreferencesBatch would collapse them.
  const {
    value: rawSavedFilters,
    setValue: setSavedFilters,
    hasResolved: filtersResolved,
  } = useUserPreference<ActivityFilters>('activitiesTableFilters', {
    defaultValue: DEFAULT_ACTIVITY_FILTERS,
    localStorageKey: 'activitiesTableFilters',
    debounceMs: 1000,
  });

  const savedFilters = useMemo(() => normalizeStoredActivityFilters(rawSavedFilters), [rawSavedFilters]);
  const [userFilters, setUserFilters] = useState<ActivityFilters>(DEFAULT_ACTIVITY_FILTERS);
  const [override, setOverride] = useState<ActivityFilters | null>(opts.initialOverride ?? null);
  const searchParams = useSearchParams();
  const [addressFilters, setAddressFilters] = useState(() =>
    opts.initialAddressFilters ?? activityFiltersFromAddress(new URLSearchParams(searchParams?.toString())));
  const [userEdited, setUserEdited] = useState(false);
  const [targetUserId, setTargetUserId] = useState('');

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
    filters: override ?? addressFilters ?? (userEdited ? userFilters : savedFilters),
    isReady: override !== null || addressFilters !== null || filtersResolved || userEdited,
    hasOverride: override !== null,
    layer: override ? 'override' : addressFilters ? 'address' : 'own',
    isEdited: userEdited,
    savedFilters,
    isSavedResolved: filtersResolved,
    setFilters,
    setOverrideFilters,
    clearOverride,
    setAddressFilters,
    targetUserId,
    setTargetUserId,
  };
}
