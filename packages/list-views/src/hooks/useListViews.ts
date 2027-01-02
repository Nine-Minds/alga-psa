'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type {
  ListViewAdapter,
  ListViewCollection,
  ListViewDroppedReference,
  ListViewSettings,
  ListViewSummary,
  ListViewVisibility,
} from '@alga-psa/types';
import {
  createListView,
  deleteListView,
  getListView,
  listListViews,
  setMyDefaultListView,
  updateListView,
} from '../actions/listViewActions';
import { LIST_VIEW_URL_PARAM, NO_LIST_VIEW } from '../lib/registry';
import { DroppedReferenceCollector } from '../lib/adapterHelpers';
import { useDroppedReferenceToast } from './useDroppedReferenceToast';

/**
 * Everything a list screen needs to support named views, so that screens
 * provide only their live state and a setter and never re-implement any of it:
 *
 *  - loading the list's views (the caller's private ones + every shared one);
 *  - resolving the view to open with, once: `?view=<id>` → the user's default
 *    (unless the URL already states the list's filters) → the baseline;
 *  - apply (sanitize → toast what was dropped → adapter.apply), save changes,
 *    save as new, rename / re-scope, delete, set/clear the personal default,
 *    discard;
 *  - whether the list has changed since, via adapter.differs;
 *  - keeping `?view=<id>` in the address bar in step with the applied view.
 */

export interface UseListViewsOptions<TLive, F> {
  adapter: ListViewAdapter<TLive, F>;
  /** The list's live state, as the adapter understands it. */
  live: TLive;
  /**
   * Replaces the list's live state (a view, or the baseline when `viewId` is
   * null). When `ownsUrl` is set, the list is also the URL writer: it must
   * write one URL — the applied filters plus `?view=<meta.viewId>` — here.
   */
  onApply: (next: TLive, meta: { viewId: string | null }) => void;
  /**
   * The URL the list was opened with already expresses the list's state
   * (explicit filter params). A personal default must not override a link.
   */
  urlHasExplicitState?: boolean;
  /**
   * The list mirrors its full state (filters and `?view=`) into the address bar
   * itself, so it must be the only writer. When true, the hook never rewrites
   * `?view=` on an apply: `onApply` receives the `viewId` and writes the single,
   * router-authoritative URL. This matters because the patched `history`
   * `replaceState` turns every null-state call into a router action, and a
   * filter write immediately followed by a second view write races itself and
   * can settle on the older URL. Lists that carry only `?view=` (Contacts, Assets)
   * leave this off and the hook writes the parameter for them.
   */
  // LEVERAGE: friction list-view-url-ownership — URL ownership is split between
  // this hook and each list (lists that mirror filters opt into `ownsUrl` and
  // write `?view=` themselves; the rest let the hook append it). Two writers for
  // one address bar race Next's action queue. Collapse to a single list-URL
  // writer once the list-query state machine has one home.
  ownsUrl?: boolean;
  /** Resolve data needed to sanitize the specific view before applying it. */
  sanitizeOnApply?: (settings: ListViewSettings<F>) => Promise<ReturnType<ListViewAdapter<TLive, F>['sanitize']>>;
  /**
   * The list's current search text. Display only: search is never view state, so
   * the hook never captures it; the view menu and save dialog use it to say so.
   */
  searchText?: string;
  /** Hold off first-load resolution until the list can apply a view (e.g. options loaded). */
  ready?: boolean;
  /** When the route resolves the initial view, the screen also seeds its live state. */
  initial?: {
    collection: ListViewCollection<F>;
    view: ListViewSummary<F> | null;
    invalidView?: boolean;
  };
  /**
   * The list's views, already loaded by the page's server component. Given one,
   * the hook skips its mount load — and, with `initialAppliedView`, its
   * first-load resolution: the server has already resolved `?view=` / the
   * personal default and rendered the list through it, so re-resolving here
   * would only re-apply (and refetch) what is on screen. Every later refresh,
   * apply, save and delete is unchanged. A list that passes nothing behaves
   * exactly as it did before.
   */
  initialCollection?: ListViewCollection<F> | null;
  /**
   * The view the server applied, or null when it resolved none (the baseline).
   * Seeds the active view and its applied settings — `isChanged` included —
   * without calling `onApply`. It is still checked against the list's live ids
   * once they are known here, which the server could not do.
   */
  initialAppliedView?: ListViewSummary<F> | null;
  /** Reports what an applied view could not keep, instead of the default message. */
  onDropped?: (view: ListViewSummary<F>, dropped: ListViewDroppedReference[]) => void;
}

export interface ListViewsController<F = Record<string, unknown>> {
  isLoading: boolean;
  views: ListViewSummary<F>[];
  myViews: ListViewSummary<F>[];
  sharedViews: ListViewSummary<F>[];
  activeView: ListViewSummary<F> | null;
  defaultViewId: string | null;
  canShare: boolean;
  /** The live list differs from the applied view, or from the default view when none is applied. */
  isChanged: boolean;
  /** An editable view has migrated settings that can be saved without a live edit. */
  canSaveMigratedSettings: boolean;
  isSaving: boolean;
  /** The list's current search, trimmed; a view never keeps it. */
  currentSearch: string;
  /** The optional parts a view of this list keeps, besides filters, sort, page size and column widths. */
  keeps: { columns: boolean; density: boolean };
  applyView: (viewId: string | null) => void;
  /** Back to the applied view, or to the default view when none is applied. */
  discardChanges: () => void;
  saveChanges: () => Promise<boolean>;
  saveAsNew: (input: { name: string; visibility: ListViewVisibility }) => Promise<boolean>;
  updateView: (viewId: string, patch: { name?: string; visibility?: ListViewVisibility }) => Promise<boolean>;
  deleteView: (viewId: string) => Promise<boolean>;
  setDefault: (viewId: string | null) => Promise<boolean>;
  /** Absolute link that opens the list with a view applied. */
  linkFor: (viewId: string) => string;
}

type ActionResult<T> = T | { actionError: string } | { permissionError: string };

function isFailure(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function readViewParam(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get(LIST_VIEW_URL_PARAM);
}

/**
 * Rewrite only the `view` parameter, preserving whatever else the list keeps
 * in the address bar (tickets and projects mirror their filters there).
 */
export function writeViewParam(viewId: string | null): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (viewId) {
    url.searchParams.set(LIST_VIEW_URL_PARAM, viewId);
  } else {
    url.searchParams.delete(LIST_VIEW_URL_PARAM);
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== current) {
    window.history.replaceState(null, '', next);
  }
}

export function useListViews<TLive, F = Record<string, unknown>>({
  adapter,
  live,
  onApply,
  urlHasExplicitState = false,
  ownsUrl = false,
  sanitizeOnApply,
  searchText = '',
  ready = true,
  initial,
  initialCollection,
  initialAppliedView,
  onDropped,
}: UseListViewsOptions<TLive, F>): ListViewsController<F> {
  const { t } = useTranslation('common');
  const seededCollection = initial?.collection ?? initialCollection ?? null;
  const hasSeededView = initial !== undefined || initialAppliedView !== undefined;
  const seededView = initial !== undefined ? initial.view : (initialAppliedView ?? null);
  const [collection, setCollection] = useState<ListViewCollection<F> | null>(seededCollection);
  const [isLoading, setIsLoading] = useState(!seededCollection);
  const [isSaving, setIsSaving] = useState(false);
  const [activeViewId, setActiveViewId] = useState<string | null>(seededView?.view_id ?? null);
  /** The settings actually applied (post-sanitize) — what `isChanged` compares against. */
  const [appliedSettings, setAppliedSettings] = useState<ListViewSettings<F> | null>(
    // Sanitized the same way applySummary does, so a seeded view's `isChanged`
    // means what it means after any other apply. Pure: nothing is fetched.
    () => (seededView ? adapter.sanitize(seededView.settings).settings : null)
  );

  const liveRef = useRef(live);
  liveRef.current = live;
  const toastDropped = useDroppedReferenceToast();
  const onDroppedRef = useRef(onDropped);
  onDroppedRef.current = onDropped;
  const onApplyRef = useRef(onApply);
  onApplyRef.current = onApply;
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  // The server resolved the opening view (and the list was rendered through it),
  // so first-load resolution has nothing left to decide.
  const resolvedInitialRef = useRef(Boolean(seededCollection) && hasSeededView);
  const initialRef = useRef(initial);
  /** Opened by a server-loaded view whose address states filters of its own. */
  const openedWithChangesRef = useRef(initial !== undefined && urlHasExplicitState);
  /** The seeded collection stands in for the mount load. */
  const skipMountLoadRef = useRef(Boolean(seededCollection));
  /**
   * A server-applied view, until it has been held against the list's live ids.
   * The page could not do that — which boards, statuses, categories, tags,
   * assignees and teams still exist is only known here, once the list's options
   * are loaded — so the one thing a browser apply does that a server resolution
   * cannot is still owed on arrival.
   */
  const seededViewToCheckRef = useRef<ListViewSummary<F> | null>(seededView);
  const urlHasExplicitStateRef = useRef(urlHasExplicitState);
  const sanitizeOnApplyRef = useRef(sanitizeOnApply);
  sanitizeOnApplyRef.current = sanitizeOnApply;
  const applySequence = useRef(0);
  const ownsUrlRef = useRef(ownsUrl);
  ownsUrlRef.current = ownsUrl;
  /**
   * Views load through server actions that can settle after the list has been
   * left. A late result must not apply a view, toast, or rewrite the address bar
   * of whatever screen is showing now, nor update state of an unmounted hook.
   */
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reportFailure = useCallback((result: unknown, fallbackKey: string, fallback: string) => {
    const message = isFailure(result) ? getErrorMessage(result) : null;
    toast.error(message || t(fallbackKey, fallback));
  }, [t]);

  const refresh = useCallback(async (): Promise<ListViewCollection<F> | null> => {
    let loaded: ListViewCollection<F> | null = null;
    try {
      const result = (await listListViews(adapterRef.current.listKey)) as ActionResult<ListViewCollection<F>>;
      // No access to views on this list: the menu simply has none to show.
      loaded = isFailure(result) ? null : result;
    } catch (error) {
      console.error('[listViews] failed to load views', error);
    }
    if (!mountedRef.current) return null;
    setCollection(loaded ?? { views: [], defaultViewId: null, canShare: false });
    setIsLoading(false);
    return loaded;
  }, []);

  useEffect(() => {
    if (skipMountLoadRef.current) return;
    void refresh();
  }, [refresh]);

  /** What a view names that is gone, including what its upgrade on read already removed. */
  const reportDropped = useCallback((view: ListViewSummary<F>, dropped: ListViewDroppedReference[]) => {
    const collector = new DroppedReferenceCollector();
    collector.add(view.migrationDropped ?? []);
    collector.add(dropped);
    if (collector.dropped.length === 0) return;
    if (onDroppedRef.current) onDroppedRef.current(view, collector.dropped);
    else toastDropped(view.name, collector.dropped);
  }, [toastDropped]);

  const applySummary = useCallback((view: ListViewSummary<F> | null) => {
    const sequence = ++applySequence.current;
    const currentAdapter = adapterRef.current;
    // A list that owns its URL writes the applied filters and `view=` together in
    // onApply; writing here too would be the second, racing history write this
    // option exists to remove.
    const listWritesUrl = ownsUrlRef.current;
    if (!view) {
      onApplyRef.current(currentAdapter.apply(null, liveRef.current), { viewId: null });
      setActiveViewId(null);
      setAppliedSettings(null);
      if (!listWritesUrl) writeViewParam(null);
      return;
    }
    const apply = ({ settings, dropped }: ReturnType<typeof currentAdapter.sanitize>) => {
      if (!mountedRef.current || sequence !== applySequence.current) return;
      reportDropped(view, dropped);
      onApplyRef.current(currentAdapter.apply(settings, liveRef.current), { viewId: view.view_id });
      setActiveViewId(view.view_id);
      setAppliedSettings(settings);
      if (!listWritesUrl) writeViewParam(view.view_id);
    };
    const sanitize = sanitizeOnApplyRef.current;
    if (sanitize) {
      void sanitize(view.settings).then(apply).catch((error) => {
        console.error('[listViews] failed to validate view references', error);
      });
    } else {
      apply(currentAdapter.sanitize(view.settings));
    }
  }, [reportDropped]);

  useEffect(() => {
    const seed = initialRef.current;
    if (!seed) return;
    if (seed.invalidView) {
      toast.error(t('listViews.errors.notFound', 'This view is private or no longer exists.'));
      writeViewParam(null);
    } else if (seed.view) {
      writeViewParam(seed.view.view_id);
    }
    initialRef.current = undefined;
  }, [t]);

  // First-load resolution: `?view=` → personal default → baseline. Runs once.
  useEffect(() => {
    if (resolvedInitialRef.current || !collection || !ready) return;
    resolvedInitialRef.current = true;

    const requested = readViewParam();
    if (requested === NO_LIST_VIEW) return;
    if (requested) {
      const listed = collection.views.find((view) => view.view_id === requested);
      if (listed) {
        applySummary(listed);
        return;
      }
      const sequence = applySequence.current;
      void (async () => {
        const result = (await getListView(requested)) as ActionResult<ListViewSummary<F>>;
        if (!mountedRef.current || sequence !== applySequence.current) return;
        if (!isFailure(result) && result.list_key === adapterRef.current.listKey) {
          applySummary(result);
          return;
        }
        toast.error(t('listViews.errors.notFound', 'This view is private or no longer exists.'));
        writeViewParam(null);
      })();
      return;
    }

    if (collection.defaultViewId && !urlHasExplicitStateRef.current) {
      const fallback = collection.views.find((view) => view.view_id === collection.defaultViewId);
      if (fallback) applySummary(fallback);
    }
  }, [collection, ready, applySummary, t]);

  // A view the server applied still has to be sanitized against the live ids,
  // because a saved view can name a category, status, board, tag, assignee or
  // team that has since gone away. Nothing to drop (the ordinary case) and this
  // costs nothing; something to drop and the view is applied here properly —
  // the user is told what was skipped and the list stops showing a filter that
  // can no longer match, exactly as applying the view in the menu does.
  useEffect(() => {
    const seeded = seededViewToCheckRef.current;
    if (!seeded || !ready) return;
    seededViewToCheckRef.current = null;
    const { settings, dropped } = adapterRef.current.sanitize(seeded.settings);
    if (!seeded.migrationDropped?.length && dropped.length === 0) return;
    // Filters the address states on top of the view stay: applying the view again would lose them.
    if (openedWithChangesRef.current
      && adapterRef.current.differs(liveRef.current, settings)
      && adapterRef.current.differs(liveRef.current, seeded.settings)) {
      reportDropped(seeded, dropped);
      setAppliedSettings(settings);
      return;
    }
    applySummary(seeded);
  }, [ready, applySummary, reportDropped]);

  const views = useMemo(() => collection?.views ?? [], [collection]);
  const activeView = useMemo(
    () => views.find((view) => view.view_id === activeViewId) ?? null,
    [views, activeViewId]
  );
  const myViews = useMemo(() => views.filter((view) => view.isOwner && view.visibility === 'private'), [views]);
  const sharedViews = useMemo(() => views.filter((view) => view.visibility === 'shared'), [views]);

  const isChanged = useMemo(
    () => adapter.differs(live, activeViewId === null ? null : appliedSettings),
    [adapter, live, activeViewId, appliedSettings]
  );

  const canSaveMigratedSettings = Boolean(activeView?.settingsMigrated && activeView.canEdit);

  const keeps = useMemo(() => {
    const captured = adapter.capture(live);
    return {
      columns: Boolean(captured.columns?.visibility || captured.columns?.order),
      density: captured.density !== undefined,
    };
  }, [adapter, live]);

  const applyView = useCallback((viewId: string | null) => {
    if (viewId === null) {
      applySummary(null);
      return;
    }
    const view = views.find((candidate) => candidate.view_id === viewId);
    if (view) applySummary(view);
  }, [applySummary, views]);

  const discardChanges = useCallback(() => {
    applySummary(activeView);
  }, [activeView, applySummary]);

  const withSaving = useCallback(async (run: () => Promise<boolean>): Promise<boolean> => {
    setIsSaving(true);
    try {
      return await run();
    } catch (error) {
      console.error('[listViews] action failed', error);
      toast.error(t('listViews.errors.saveFailed', 'The view could not be saved.'));
      return false;
    } finally {
      if (mountedRef.current) setIsSaving(false);
    }
  }, [t]);

  const saveChanges = useCallback(() => withSaving(async () => {
    if (!activeView) return false;
    const settings = adapterRef.current.capture(liveRef.current);
    const result = (await updateListView(activeView.view_id, {
      settings: settings as ListViewSettings,
    })) as ActionResult<ListViewSummary<F>>;
    if (isFailure(result)) {
      reportFailure(result, 'listViews.errors.saveFailed', 'The view could not be saved.');
      return false;
    }
    setAppliedSettings(result.settings);
    await refresh();
    toast.success(t('listViews.toasts.saved', { defaultValue: 'Saved "{{name}}"', name: result.name }));
    return true;
  }), [activeView, refresh, reportFailure, t, withSaving]);

  const saveAsNew = useCallback((input: { name: string; visibility: ListViewVisibility }) => withSaving(async () => {
    const settings = adapterRef.current.capture(liveRef.current);
    const result = (await createListView(adapterRef.current.listKey, {
      name: input.name,
      visibility: input.visibility,
      settings: settings as ListViewSettings,
    })) as ActionResult<ListViewSummary<F>>;
    if (isFailure(result)) {
      reportFailure(result, 'listViews.errors.saveFailed', 'The view could not be saved.');
      return false;
    }
    await refresh();
    setActiveViewId(result.view_id);
    setAppliedSettings(result.settings);
    writeViewParam(result.view_id);
    toast.success(t('listViews.toasts.saved', { defaultValue: 'Saved "{{name}}"', name: result.name }));
    return true;
  }), [refresh, reportFailure, t, withSaving]);

  const updateView = useCallback((viewId: string, patch: { name?: string; visibility?: ListViewVisibility }) => withSaving(async () => {
    const result = (await updateListView(viewId, patch)) as ActionResult<ListViewSummary<F>>;
    if (isFailure(result)) {
      reportFailure(result, 'listViews.errors.saveFailed', 'The view could not be saved.');
      return false;
    }
    await refresh();
    toast.success(t('listViews.toasts.updated', { defaultValue: 'Updated "{{name}}"', name: result.name }));
    return true;
  }), [refresh, reportFailure, t, withSaving]);

  const deleteView = useCallback((viewId: string) => withSaving(async () => {
    const result = (await deleteListView(viewId)) as ActionResult<{ deleted: true }>;
    if (isFailure(result)) {
      reportFailure(result, 'listViews.errors.deleteFailed', 'The view could not be deleted.');
      return false;
    }
    if (viewId === activeViewId) {
      // The list was showing the view that just went away: back to the baseline.
      applySummary(null);
    }
    await refresh();
    toast.success(t('listViews.toasts.deleted', 'View deleted'));
    return true;
  }), [activeViewId, applySummary, refresh, reportFailure, t, withSaving]);

  const setDefault = useCallback((viewId: string | null) => withSaving(async () => {
    const result = (await setMyDefaultListView(adapterRef.current.listKey, viewId)) as ActionResult<{ defaultViewId: string | null }>;
    if (isFailure(result)) {
      reportFailure(result, 'listViews.errors.startViewFailed', 'Your start view could not be changed.');
      return false;
    }
    await refresh();
    toast.success(viewId
      ? t('listViews.toasts.startViewSet', 'Start view set')
      : t('listViews.toasts.startViewCleared', 'Start view cleared'));
    return true;
  }), [refresh, reportFailure, t, withSaving]);

  const linkFor = useCallback((viewId: string) => {
    if (typeof window === 'undefined') return '';
    const url = new URL(window.location.pathname, window.location.origin);
    url.searchParams.set(LIST_VIEW_URL_PARAM, viewId);
    return url.toString();
  }, []);

  return {
    isLoading,
    views,
    myViews,
    sharedViews,
    activeView,
    defaultViewId: collection?.defaultViewId ?? null,
    canShare: collection?.canShare ?? false,
    isChanged,
    canSaveMigratedSettings,
    isSaving,
    currentSearch: searchText.trim(),
    keeps,
    applyView,
    discardChanges,
    saveChanges,
    saveAsNew,
    updateView,
    deleteView,
    setDefault,
    linkFor,
  };
}
