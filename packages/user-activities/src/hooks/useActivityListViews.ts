'use client';

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useSearchParams } from 'next/navigation';
import type { ActivityFilters, ListViewCollection } from '@alga-psa/types';
import { ActivityType } from '@alga-psa/types';
import {
  addressedListView,
  LIST_VIEW_URL_PARAM,
  listViewParam,
  listViewsAtAddress,
  type LoadedListViews,
  type UserActivityListViewFilters,
} from '@alga-psa/list-views';
import { useListViews, writeViewParam, type ListViewsController } from '@alga-psa/list-views/hooks';
import { findExistingSavedFilterTagIds, isTagActionError } from '@alga-psa/tags/actions';
import { useClientPickerSearch } from '@alga-psa/ui/context';
import { pickListAddress, upgradeListAddress } from '@alga-psa/ui/lib/listAddress';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { ACTIVITY_BOARD_PARAM, parseActivityKey } from '../lib/activityBoardLink';
import {
  ACTIVITY_LIST_ADDRESS,
  ACTIVITY_LIST_PARAMS,
  activityFiltersFromAddress,
  buildAccountingExceptionOverrideFilters,
  LEFT_OUT,
  parseAccountingExceptionAddress,
  toActivityFilterValues,
  type ActivityFilterValues,
} from '../lib/activityFilterValues';
import {
  activityFiltersChanged,
  activityViewFilters,
  createActivityListViewAdapter,
  DEFAULT_ACTIVITY_PAGE_SIZE,
  type ActivityListLiveState,
} from '../lib/activityListViewAdapter';
import { useActivityFilterOptions, type ActivityFilterOptions } from './useActivityFilterOptions';
import { useActivityFilterState, type ActivityFilterState } from './useActivityFilterState';
import { useActivityTableState, type ActivityTableState } from './useActivityTableState';
import { useDroppedActivityReport } from './useDroppedActivityReport';

export type LoadedActivityListViews = LoadedListViews<UserActivityListViewFilters>;

/** The filter row, which writes the page address. */
export interface ActivityFilterRow {
  applyView(preset: { values: ActivityFilterValues }, params?: Record<string, string | null>): void;
  viewSaved(preset: { values: ActivityFilterValues }, params?: Record<string, string | null>): void;
}

/** What the filter row needs to show and keep the saved views. */
export interface ActivityListViews {
  controller: ListViewsController<UserActivityListViewFilters>;
  /** The filters of the applied view. The page address holds what differs from them. */
  appliedValues: ActivityFilterValues;
  /** False until it is decided what the page opens with. The address waits for it. */
  isSettled: boolean;
  row: RefObject<ActivityFilterRow | null>;
}

export interface ActivityList {
  filterState: ActivityFilterState;
  filterOptions: ActivityFilterOptions;
  table: ActivityTableState;
  /** Undefined for a person who may not use saved views. */
  views?: ActivityListViews;
}

/** The view that went with the remembered filters, and whether they had left it. */
interface AppliedListView {
  viewId: string | null;
  changed: boolean;
}

const NO_VIEWS: ListViewCollection<UserActivityListViewFilters> = { views: [], defaultViewId: null, canShare: false };
const NO_IDS: ReadonlySet<string> = new Set();
/** The tag filters, as a view and as `ActivityFilters` name them. */
const TAG_FILTERS = [
  { field: 'ticketTags', filterKey: 'ticketTagIds' },
  { field: 'taskTags', filterKey: 'projectTaskTagIds' },
] as const;

const PRIORITY_TYPES = { ticket: ActivityType.TICKET, project_task: ActivityType.PROJECT_TASK };

/** How the page was opened. `initial` is undefined for a view that has to be loaded first. */
function readOpening(loaded: LoadedActivityListViews | undefined, given: URLSearchParams) {
  const address = upgradeListAddress(given, ACTIVITY_LIST_ADDRESS);
  const accountingException = parseAccountingExceptionAddress(address);
  const accountingOverride = accountingException
    ? buildAccountingExceptionOverrideFilters(accountingException)
    : undefined;
  const asked = accountingException
    ? undefined
    : addressedListView(address, ACTIVITY_LIST_PARAMS, ACTIVITY_LIST_ADDRESS);
  const collection = loaded?.collection ?? NO_VIEWS;
  const initial: LoadedActivityListViews | undefined = loaded && asked
    ? listViewsAtAddress(loaded, address, ACTIVITY_LIST_PARAMS, ACTIVITY_LIST_ADDRESS)
    : { collection, view: null, invalidView: Boolean(asked) };
  const settings = initial?.view ? createActivityListViewAdapter().sanitize(initial.view.settings).settings : null;
  const viewFilters = activityViewFilters(settings);
  return {
    address,
    accountingOverride,
    initial,
    live: settings && createActivityListViewAdapter().apply(settings, { filters: viewFilters, pageSize: DEFAULT_ACTIVITY_PAGE_SIZE }),
    filters: accountingException
      ? undefined
      : (settings ? activityFiltersFromAddress(address, viewFilters) ?? viewFilters : undefined),
    // The links to one activity and to the notifications open the page as it was left.
    // Note: accounting-exception links hold `base.hasOverride = true` while active (so start
    // view is skipped until cleared), and once cleared the user's saved view restores cleanly.
    skipsStartView: Boolean(parseActivityKey(address.get(ACTIVITY_BOARD_PARAM))) || address.has('focus'),
    isDecided: Boolean(initial) && !accountingException && (
      collection.views.length === 0 || asked === null || Boolean(settings)
      || pickListAddress(address, ACTIVITY_LIST_PARAMS, ACTIVITY_LIST_ADDRESS) !== ''
    ),
  };
}

/**
 * Filters, table state and saved views of User activities, one for the table and the cards.
 *
 * Filters are remembered here, so a visit ranks them against the views:
 * 1. a link, for that visit: to a view, with filters, or to one activity;
 * 2. filters the person left changed, with the view they came from;
 * 3. the start view;
 * 4. the page as it was left.
 * Opening remembers nothing. The first change of a filter does, and with it the applied view.
 */
export function useActivityListViews(loaded?: LoadedActivityListViews): ActivityList {
  const searchParams = useSearchParams();
  const [opened] = useState(() => readOpening(loaded, new URLSearchParams(searchParams?.toString())));
  const report = useDroppedActivityReport();
  const base = useActivityFilterState({
    initialOverride: opened.accountingOverride,
    initialAddressFilters: opened.filters,
    onDropped: report,
  });
  const filterOptions = useActivityFilterOptions(base.filters.types);
  const table = useActivityTableState(opened.live ?? undefined);
  const { value: remembered, setValue: remember, hasResolved: isRememberedResolved } = useUserPreference<AppliedListView | null>(
    'activitiesAppliedListView',
    { defaultValue: null, localStorageKey: 'activitiesAppliedListView', debounceMs: 1000, skipServerFetch: !loaded },
  );

  const [isDecided, setIsDecided] = useState(opened.isDecided);
  const isSettled = isDecided || base.isEdited;
  const isReady = base.hasOverride || (isSettled && base.isReady);

  // ── What the views may name ───────────────────────────────────────────────
  const [missingClientIds, setMissingClientIds] = useState(NO_IDS);
  // Tags are looked up by id below: the picker lists leave out tags that exist.
  const [missingTagIds, setMissingTagIds] = useState(NO_IDS);
  const { boards, ticketStatuses, projects, priorities } = filterOptions;
  const adapter = useMemo(() => {
    // Empty may mean "not loaded" or "not allowed": then nothing is known.
    const known = (ids: Array<string | undefined>) => (ids.length > 0 ? ids.filter((id): id is string => !!id) : undefined);
    return createActivityListViewAdapter({
      missingClientIds,
      boardIds: known(boards.map((board) => board.board_id)),
      ticketStatusIds: known(ticketStatuses.map((status) => status.status_id)),
      missingTagIds,
      projectNodes: known(projects.flatMap((project) => [
        `project:${project.project_id}`,
        ...project.phases.flatMap((phase) => [`phase:${phase.phase_id}`, ...(phase.statuses ?? []).map((status) => `status:${status.mapping_id}`)]),
      ])),
      priorities: priorities[0] && { type: PRIORITY_TYPES[priorities[0].item_type], ids: priorities.map((priority) => priority.priority_id) },
    });
  }, [missingClientIds, missingTagIds, boards, ticketStatuses, projects, priorities]);

  // ── The views ─────────────────────────────────────────────────────────────
  const { sort, pageSize, columnSizing } = table;
  const columnState = table.columns.value;
  const live = useMemo<ActivityListLiveState>(
    () => ({ filters: base.filters, sort, pageSize, columnSizing, ...columnState }),
    [base.filters, sort, pageSize, columnSizing, columnState],
  );

  const row = useRef<ActivityFilterRow | null>(null);
  /**
   * What applying a view does to the filters: they are remembered (`person`), used for this visit
   * (`page`), or stay as they were left while the view is named beside them (`keep`).
   */
  const applyMode = useRef<'person' | 'page' | 'keep'>('page');
  const applyAs = <R,>(mode: typeof applyMode.current, run: () => R): R => {
    applyMode.current = mode;
    const result = run();
    const end = () => { applyMode.current = 'page'; };
    if (result instanceof Promise) void result.finally(end);
    else end();
    return result;
  };
  /** The row reports a view it was given as a change of the filters. */
  const isRowQuiet = useRef(false);

  const handleApply = (next: ActivityListLiveState, { viewId }: { viewId: string | null }) => {
    const preset = { values: toActivityFilterValues(next.filters) };
    const params = listViewParam(viewId, listViews.defaultViewId);
    if (applyMode.current === 'keep') {
      row.current?.viewSaved(preset);
      writeViewParam(params[LIST_VIEW_URL_PARAM]);
    } else {
      isRowQuiet.current = applyMode.current === 'page';
      if (row.current) row.current.applyView(preset, params);
      else writeViewParam(params[LIST_VIEW_URL_PARAM]);
      isRowQuiet.current = false;
      if (applyMode.current === 'person') base.setFilters(next.filters);
      else base.setAddressFilters((!isDecided && activityFiltersFromAddress(opened.address, next.filters)) || next.filters);
    }
    table.setSort(next.sort);
    table.setPageSize(next.pageSize);
    table.setColumnSizing(next.columnSizing);
    table.columns.onChange(next);
  };

  /** Set while the person opens a view, from the menu or by a link. */
  const isChosen = useRef(false);
  const chosen = <R,>(run: () => R): R => {
    isChosen.current = true;
    try {
      return run();
    } finally {
      isChosen.current = false;
    }
  };

  const listViews = useListViews({
    adapter,
    live,
    searchText: base.filters.search ?? '',
    onApply: handleApply,
    // The filter row writes the address, `?view=` included.
    ownsUrl: true,
    initial: opened.initial,
    onDropped: (view, dropped) => {
      const kept = adapter.sanitize(view.settings).settings.filters;
      const idsOf = (value: unknown) => [value ?? []].flat() as string[];
      report(view.name, dropped.map(({ field }) => {
        const key = field as keyof UserActivityListViewFilters;
        const left = new Set(idsOf(kept?.[key]));
        const gone = idsOf(view.settings.filters?.[key]).filter((id) => !left.has(id));
        return { field, ids: gone.map((id) => (id.startsWith(LEFT_OUT) ? id.slice(LEFT_OUT.length) : id)) };
      }), { again: isChosen.current });
    },
  });
  const { activeView, views, defaultViewId, isLoading, isChanged } = listViews;
  const appliedSettings = useMemo(() => (activeView ? adapter.sanitize(activeView.settings).settings : null), [activeView, adapter]);

  // ── What the page opens with ──────────────────────────────────────────────
  useEffect(() => {
    if (isDecided || isLoading || base.hasOverride) return;
    if (!base.isEdited && !activeView && base.layer !== 'address') {
      const visible = (viewId: string | null | undefined) => views.find((view) => view.view_id === viewId);
      const asked = opened.initial ? undefined : visible(opened.address.get(LIST_VIEW_URL_PARAM));
      // `useListViews` is about to apply it.
      if (asked) return;
      if (!base.isSavedResolved || !isRememberedResolved) return;
      const last = visible(remembered?.viewId);
      const isLeftChanged = remembered ? remembered.changed : activityFiltersChanged(base.savedFilters, null);
      const start = opened.skipsStartView ? undefined : visible(defaultViewId);
      const view = isLeftChanged ? last : start ?? last;
      if (view) applyAs(isLeftChanged ? 'keep' : 'page', () => listViews.applyView(view.view_id));
    }
    setIsDecided(true);
  });

  // The boards, tags and clients a view names load after it was applied.
  useEffect(() => {
    if (!isDecided || !activeView || !appliedSettings || base.hasOverride) return;
    if (isChanged) {
      // A link's own filters stay on top of its view. A deleted tag the view brought still goes.
      if (base.layer !== 'address') return;
      const address = new URLSearchParams(window.location.search);
      const gone = TAG_FILTERS.filter(({ field }) => !address.has(field)).map(({ field, filterKey }) => ({
        field,
        filterKey,
        ids: (base.filters[filterKey] ?? []).filter((id) => missingTagIds.has(id)),
      })).filter(({ ids }) => ids.length > 0);
      if (gone.length === 0) return;
      const filters: ActivityFilters = { ...base.filters };
      for (const { filterKey, ids } of gone) {
        const left = filters[filterKey]!.filter((id) => !ids.includes(id));
        if (left.length > 0) filters[filterKey] = left;
        else delete filters[filterKey];
      }
      base.setAddressFilters(filters);
      report(activeView.name, gone);
      return;
    }
    if (adapter.differs(live, appliedSettings)) {
      applyAs(base.isEdited && base.layer === 'own' ? 'person' : 'page', () => listViews.applyView(activeView.view_id));
    }
    // Only new knowledge calls for a second look.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter, isDecided]);

  const { searchClients } = useClientPickerSearch();
  const lookedUpClientIds = useRef(new Set<string>());
  useEffect(() => {
    if (!searchClients) return;
    const ids = [...new Set(views.flatMap((view) => view.settings.filters?.clientIds ?? []))].filter((id) => !lookedUpClientIds.current.has(id));
    if (ids.length === 0) return;
    ids.forEach((id) => lookedUpClientIds.current.add(id));
    void (async () => {
      try {
        const missing = new Set(ids);
        // The `ids` lookup takes at most 100 per call.
        for (let i = 0; i < ids.length; i += 100) {
          const { clients } = await searchClients({ ids: ids.slice(i, i + 100) });
          clients.forEach((client) => missing.delete(client.client_id));
        }
        if (missing.size > 0) setMissingClientIds((previous) => new Set([...previous, ...missing]));
      } catch (error) {
        console.error('Error checking the clients named by saved views:', error);
      }
    })();
  }, [views, searchClients]);

  const checkedTagIds = useRef(new Set<string>());
  useEffect(() => {
    const named = [...views, ...(opened.initial?.view ? [opened.initial.view] : [])];
    const unchecked = (field: 'ticketTags' | 'taskTags') => [...new Set(named.flatMap((view) => view.settings.filters?.[field] ?? []))]
      .filter((id) => !checkedTagIds.current.has(id));
    const requested = { ticket: unchecked('ticketTags'), project_task: unchecked('taskTags') };
    const ids = [...requested.ticket, ...requested.project_task];
    if (ids.length === 0) return;
    ids.forEach((id) => checkedTagIds.current.add(id));
    void (async () => {
      try {
        const found = await findExistingSavedFilterTagIds(requested);
        // A refused or partial answer is no evidence of deletion.
        if (isTagActionError(found)) return;
        const missing = (['ticket', 'project_task'] as const).flatMap((type) => {
          const existing = found[type];
          return existing ? requested[type].filter((id) => !existing.includes(id)) : [];
        });
        if (missing.length > 0) setMissingTagIds((previous) => new Set([...previous, ...missing]));
      } catch (error) {
        console.error('Error checking the tags named by saved views:', error);
      }
    })();
  }, [views, opened]);

  // ── What is remembered ────────────────────────────────────────────────────
  const viewId = activeView?.view_id ?? null;
  const changed = useMemo(() => activityFiltersChanged(base.filters, appliedSettings), [base.filters, appliedSettings]);
  useEffect(() => {
    if (!loaded || !base.isEdited || base.layer !== 'own') return;
    if (remembered?.viewId === viewId && remembered.changed === changed) return;
    remember({ viewId, changed });
  }, [loaded, base.isEdited, base.layer, remembered, remember, viewId, changed]);

  const latest = useRef(base);
  latest.current = base;
  /** A save is the person's own act, also where the filters came with a link. */
  const andRemember = <Args extends unknown[]>(save: (...args: Args) => Promise<boolean>) => async (...args: Args) => {
    const saved = await save(...args);
    if (saved) latest.current.setFilters(latest.current.filters);
    return saved;
  };
  const asPerson = <Args extends unknown[], R>(run: (...args: Args) => R) => (...args: Args) =>
    chosen(() => applyAs('person', () => run(...args)));

  // ── The address, changed by a link to this page ───────────────────────────
  const readAddress = (filters: ActivityFilters | null) => {
    if (!loaded) {
      base.setAddressFilters(filters);
      return;
    }
    const address = new URLSearchParams(window.location.search);
    const asked = addressedListView(upgradeListAddress(address, ACTIVITY_LIST_ADDRESS), ACTIVITY_LIST_PARAMS, ACTIVITY_LIST_ADDRESS);
    if (asked === undefined) {
      // It says nothing about the list: a view that came with a link stays.
      base.setAddressFilters(base.layer === 'address' && activeView ? activityViewFilters(appliedSettings) : null);
      return;
    }
    const view = views.find((candidate) => candidate.view_id === asked);
    if ((view?.view_id ?? null) !== viewId) chosen(() => listViews.applyView(view?.view_id ?? null));
    const viewFilters = activityViewFilters(view ? adapter.sanitize(view.settings).settings : null);
    base.setAddressFilters(activityFiltersFromAddress(address, viewFilters) ?? (view ? viewFilters : null));
  };

  // The menu's link to this page says nothing about the list, which stays as it is. So the address
  // names its view again: without it, the filters written there would mean another list.
  const appliedValues = toActivityFilterValues(activityViewFilters(appliedSettings));
  const addressText = searchParams?.toString() ?? '';
  useEffect(() => {
    const target = parseAccountingExceptionAddress(new URLSearchParams(addressText));
    if (target) {
      const next = buildAccountingExceptionOverrideFilters(target);
      if (
        latest.current.filters.taskScope !== next.taskScope ||
        latest.current.filters.accountingProvider !== next.accountingProvider ||
        latest.current.filters.accountingRealm !== next.accountingRealm
      ) {
        latest.current.setOverrideFilters(next);
      }
      return;
    }
    if (!loaded || !isSettled || latest.current.hasOverride) return;
    const asked = addressedListView(new URLSearchParams(window.location.search), ACTIVITY_LIST_PARAMS, ACTIVITY_LIST_ADDRESS);
    const params = listViewParam(viewId, defaultViewId);
    if (asked === undefined && params[LIST_VIEW_URL_PARAM]) row.current?.viewSaved({ values: appliedValues }, params);
    // Only a change of the address calls for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addressText]);

  return {
    filterState: {
      ...base,
      isReady,
      setFilters: (filters) => { if (!isRowQuiet.current) base.setFilters(filters); },
      setAddressFilters: readAddress,
    },
    filterOptions,
    table,
    views: loaded && {
      controller: {
        ...listViews,
        isChanged: isReady && isChanged,
        applyView: asPerson(listViews.applyView),
        discardChanges: asPerson(listViews.discardChanges),
        deleteView: asPerson(listViews.deleteView),
        saveChanges: andRemember(listViews.saveChanges),
        saveAsNew: andRemember(listViews.saveAsNew),
      },
      appliedValues,
      isSettled,
      row,
    },
  };
}
