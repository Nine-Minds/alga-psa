// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListViewAdapter, ListViewCollection, ListViewSettings, ListViewSummary } from '@alga-psa/types';

const actions = vi.hoisted(() => ({
  listListViews: vi.fn(),
  getListView: vi.fn(),
  createListView: vi.fn(),
  updateListView: vi.fn(),
  deleteListView: vi.fn(),
  setMyDefaultListView: vi.fn(),
}));
vi.mock('../actions/listViewActions', () => actions);

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('react-hot-toast', () => ({ toast: toastMock }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) => {
      if (typeof options === 'string') return options;
      const template = String(options?.defaultValue ?? key);
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
    },
  }),
}));

import { useListViews } from './useListViews';

interface Live {
  status: string;
  tags: string[];
}
type Filters = { status?: string; tags?: string[] };

const KNOWN_TAGS = new Set(['vip', 'onsite']);

const adapter: ListViewAdapter<Live, Filters> = {
  listKey: 'contacts',
  capture: (live) => ({ filters: { status: live.status, tags: live.tags } }),
  apply: (settings, live) => ({
    ...live,
    status: settings?.filters?.status ?? 'active',
    tags: settings?.filters?.tags ?? [],
  }),
  sanitize: (settings) => {
    const tags = settings.filters?.tags ?? [];
    const kept = tags.filter((tag) => KNOWN_TAGS.has(tag));
    return {
      settings: { ...settings, filters: { ...settings.filters, tags: kept } },
      dropped: kept.length === tags.length ? [] : [{ field: 'tags', count: tags.length - kept.length }],
    };
  },
  differs: (live, settings) => {
    const target = adapter.apply(settings, live);
    return target.status !== live.status || target.tags.join() !== live.tags.join();
  },
};

function view(id: string, settings: ListViewSettings<Filters>, extra: Partial<ListViewSummary<Filters>> = {}): ListViewSummary<Filters> {
  return {
    view_id: id,
    list_key: 'contacts',
    name: `View ${id}`,
    visibility: 'private',
    owner_user_id: 'me',
    owner_name: 'Me',
    settings,
    schema_version: 1,
    created_at: '2026-09-22T00:00:00.000Z',
    updated_at: '2026-09-22T00:00:00.000Z',
    isOwner: true,
    canEdit: true,
    isMyDefault: false,
    ...extra,
  };
}

const VIEW_A = '11111111-1111-4111-8111-111111111111';
const VIEW_B = '22222222-2222-4222-8222-222222222222';

function collection(overrides: Partial<ListViewCollection<Filters>> = {}): ListViewCollection<Filters> {
  return {
    views: [
      view(VIEW_A, { filters: { status: 'inactive', tags: ['vip'] } }),
      view(VIEW_B, { filters: { status: 'all', tags: ['vip', 'retired-tag'] } }),
    ],
    defaultViewId: null,
    canShare: false,
    ...overrides,
  };
}

function setUrl(search: string) {
  window.history.replaceState(null, '', `/msp/contacts${search}`);
}

function renderListViews(options: {
  urlHasExplicitState?: boolean;
  initialCollection?: ListViewCollection<Filters> | null;
  initialAppliedView?: ListViewSummary<Filters> | null;
  initialLive?: Live;
  initial?: { collection: ListViewCollection<Filters>; view: ListViewSummary<Filters> | null };
  searchText?: string;
  adapter?: typeof adapter;
  sanitizeOnApply?: Parameters<typeof useListViews<Live, Filters>>[0]['sanitizeOnApply'];
  onDropped?: Parameters<typeof useListViews<Live, Filters>>[0]['onDropped'];
} = {}) {
  const onApply = vi.fn();
  const hook = renderHook(
    ({ live }: { live: Live }) => useListViews<Live, Filters>({
      adapter: options.adapter ?? adapter,
      live,
      onApply,
      sanitizeOnApply: options.sanitizeOnApply,
      onDropped: options.onDropped,
      initial: options.initial,
      searchText: options.searchText,
      urlHasExplicitState: options.urlHasExplicitState,
      initialCollection: options.initialCollection,
      initialAppliedView: options.initialAppliedView,
    }),
    { initialProps: { live: options.initialLive ?? ({ status: 'active', tags: [] } as Live) } },
  );
  return { ...hook, onApply };
}

describe('useListViews', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setUrl('');
  });

  it('applies the view named in ?view= on first load', async () => {
    actions.listListViews.mockResolvedValue(collection({ defaultViewId: VIEW_B }));
    setUrl(`?view=${VIEW_A}`);

    const { result, onApply } = renderListViews();

    // onApply fires inside the resolving effect; activeView commits on the next
    // render, so wait for the settled hook state rather than the callback.
    await waitFor(() => expect(result.current.activeView?.view_id).toBe(VIEW_A));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({ status: 'inactive', tags: ['vip'] }, { viewId: VIEW_A });
    expect(new URLSearchParams(window.location.search).get('view')).toBe(VIEW_A);
  });

  it('falls back to the personal default when the URL names no view', async () => {
    actions.listListViews.mockResolvedValue(collection({ defaultViewId: VIEW_A }));

    const { onApply } = renderListViews();

    await waitFor(() => expect(onApply).toHaveBeenCalledWith({ status: 'inactive', tags: ['vip'] }, { viewId: VIEW_A }));
    expect(new URLSearchParams(window.location.search).get('view')).toBe(VIEW_A);
  });

  it('does not apply the personal default over a URL that already states the list', async () => {
    actions.listListViews.mockResolvedValue(collection({ defaultViewId: VIEW_A }));

    const { result, onApply } = renderListViews({ urlHasExplicitState: true });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(onApply).not.toHaveBeenCalled();
    expect(result.current.activeView).toBeNull();
  });

  it('applies no view, and says nothing, when the URL asks for none', async () => {
    actions.listListViews.mockResolvedValue(collection({ defaultViewId: VIEW_A }));
    setUrl('?view=none');

    const { result, onApply } = renderListViews();

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(onApply).not.toHaveBeenCalled();
    expect(actions.getListView).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?view=none');
  });

  it('falls back to the baseline, with a toast, for an inaccessible ?view= id', async () => {
    actions.listListViews.mockResolvedValue(collection());
    actions.getListView.mockResolvedValue({ actionError: 'This view is private or no longer exists.' });
    setUrl('?view=33333333-3333-4333-8333-333333333333&page=2');

    const { result, onApply } = renderListViews();

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('This view is private or no longer exists.'));
    expect(onApply).not.toHaveBeenCalled();
    expect(result.current.activeView).toBeNull();
    // Only the view param goes; the rest of the URL is the list's own.
    expect(window.location.search).toBe('?page=2');
  });

  it('flags drift from the applied view and discards back to it', async () => {
    actions.listListViews.mockResolvedValue(collection());
    setUrl(`?view=${VIEW_A}`);

    const { result, onApply, rerender } = renderListViews();
    await waitFor(() => expect(result.current.activeView?.view_id).toBe(VIEW_A));

    rerender({ live: { status: 'inactive', tags: ['vip'] } });
    expect(result.current.isChanged).toBe(false);

    rerender({ live: { status: 'active', tags: ['vip'] } });
    expect(result.current.isChanged).toBe(true);

    onApply.mockClear();
    act(() => result.current.discardChanges());
    expect(onApply).toHaveBeenCalledWith({ status: 'inactive', tags: ['vip'] }, { viewId: VIEW_A });
  });

  it('flags drift from the default view and discards back to it, with no view applied', async () => {
    actions.listListViews.mockResolvedValue(collection());
    const { result, onApply, rerender } = renderListViews();
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.isChanged).toBe(false);

    rerender({ live: { status: 'inactive', tags: [] } });
    expect(result.current.isChanged).toBe(true);

    act(() => result.current.discardChanges());
    expect(onApply).toHaveBeenCalledWith({ status: 'active', tags: [] }, { viewId: null });
  });

  it('drops references that no longer resolve, says so, and compares against what was applied', async () => {
    actions.listListViews.mockResolvedValue(collection());

    const { result, onApply, rerender } = renderListViews();
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => result.current.applyView(VIEW_B));
    expect(onApply).toHaveBeenCalledWith({ status: 'all', tags: ['vip'] }, { viewId: VIEW_B });
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('tags'));

    rerender({ live: { status: 'all', tags: ['vip'] } });
    expect(result.current.isChanged).toBe(false);
  });

  it('keeps migration save eligibility through edit and discard, and clears it after saving v2', async () => {
    const settings = { filters: { status: 'all', tags: ['vip', 'retired-tag'] } };
    actions.listListViews.mockResolvedValue(collection({
      views: [view(VIEW_A, settings, {
        settingsMigrated: true,
        migrationDropped: [{ field: 'clientId', count: 1 }, { field: 'tags', count: 1 }],
      })],
    }));
    const restored = { status: 'all', tags: ['vip'] };
    const { result, rerender, onApply, unmount } = renderListViews({ initialLive: restored });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    act(() => result.current.applyView(VIEW_A));
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith(expect.stringMatching(/clientId, tags$/));
    expect(result.current.isChanged).toBe(false);
    expect(result.current.canSaveMigratedSettings).toBe(true);

    rerender({ live: { ...restored, status: 'inactive' } });
    expect(result.current.isChanged).toBe(true);
    act(() => result.current.discardChanges());
    expect(onApply).toHaveBeenLastCalledWith(restored, { viewId: VIEW_A });
    rerender({ live: restored });
    expect(result.current.isChanged).toBe(false);
    expect(result.current.canSaveMigratedSettings).toBe(true);

    const saved = view(VIEW_A, { filters: restored }, { schema_version: 2 });
    actions.updateListView.mockResolvedValue(saved);
    actions.listListViews.mockResolvedValue(collection({ views: [saved] }));
    await act(async () => { expect(await result.current.saveChanges()).toBe(true); });
    expect(actions.updateListView).toHaveBeenCalledWith(VIEW_A, { settings: saved.settings });
    expect(result.current.isChanged).toBe(false);
    expect(result.current.canSaveMigratedSettings).toBe(false);

    unmount();
    toastMock.mockClear();
    const reopened = renderListViews({ initialLive: restored });
    await waitFor(() => expect(reopened.result.current.activeView?.schema_version).toBe(2));
    expect(reopened.result.current.isChanged).toBe(false);
    expect(reopened.result.current.canSaveMigratedSettings).toBe(false);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('reports merged drops only for the latest completed async application while mounted', async () => {
    const older = view(VIEW_A, { filters: { tags: ['retired-tag'] } });
    const newer = view(VIEW_B, { filters: { tags: ['vip', 'retired-tag'] } }, {
      migrationDropped: [{ field: 'clientId', count: 1 }],
    });
    actions.listListViews.mockResolvedValue(collection({ views: [older, newer] }));
    const pending: Array<() => void> = [];
    const onDropped = vi.fn();
    const { result, onApply, unmount } = renderListViews({
      onDropped,
      sanitizeOnApply: (settings) => new Promise((resolve) => {
        pending.push(() => resolve(adapter.sanitize(settings)));
      }),
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.applyView(VIEW_A);
      result.current.applyView(VIEW_B);
    });
    await act(async () => pending[1]());
    await act(async () => pending[0]());
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ status: 'active', tags: ['vip'] }, { viewId: VIEW_B });
    expect(onDropped).toHaveBeenCalledExactlyOnceWith(newer, [
      { field: 'clientId', count: 1 }, { field: 'tags', count: 1 },
    ]);

    act(() => result.current.applyView(VIEW_A));
    unmount();
    await act(async () => pending[2]());
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledTimes(1);
  });

  it('returns to the baseline when the applied view is deleted', async () => {
    actions.listListViews.mockResolvedValue(collection());
    actions.deleteListView.mockResolvedValue({ deleted: true });
    setUrl(`?view=${VIEW_A}`);

    const { result, onApply } = renderListViews();
    await waitFor(() => expect(result.current.activeView?.view_id).toBe(VIEW_A));

    onApply.mockClear();
    await act(async () => {
      await result.current.deleteView(VIEW_A);
    });
    expect(onApply).toHaveBeenCalledWith({ status: 'active', tags: [] }, { viewId: null });
    expect(new URLSearchParams(window.location.search).get('view')).toBeNull();
  });

  it('saves the captured live state as a new view and makes it active', async () => {
    actions.listListViews.mockResolvedValue(collection());
    const created = view('44444444-4444-4444-8444-444444444444', { filters: { status: 'all', tags: [] } }, { name: 'All contacts' });
    actions.createListView.mockResolvedValue(created);

    const { result, rerender } = renderListViews();
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    rerender({ live: { status: 'all', tags: [] } });

    actions.listListViews.mockResolvedValue(collection({ views: [...collection().views, created] }));
    await act(async () => {
      await result.current.saveAsNew({ name: 'All contacts', visibility: 'private' });
    });

    expect(actions.createListView).toHaveBeenCalledWith('contacts', {
      name: 'All contacts',
      visibility: 'private',
      settings: { filters: { status: 'all', tags: [] } },
    });
    expect(result.current.activeView?.view_id).toBe(created.view_id);
    expect(result.current.isChanged).toBe(false);
  });
});

describe('useListViews and what a view keeps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setUrl('');
    actions.listListViews.mockResolvedValue(collection());
  });

  it('exposes the search for display but never saves it', async () => {
    actions.createListView.mockResolvedValue(view(VIEW_A, { filters: { status: 'all', tags: [] } }));
    const { result } = renderListViews({ searchText: '  mict ', initialLive: { status: 'all', tags: [] } });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.currentSearch).toBe('mict');

    await act(async () => {
      await result.current.saveAsNew({ name: 'All', visibility: 'private' });
    });
    expect(actions.createListView).toHaveBeenCalledWith('contacts', {
      name: 'All',
      visibility: 'private',
      settings: { filters: { status: 'all', tags: [] } },
    });
  });

  it('reports the optional parts the list captures', async () => {
    const plain = renderListViews();
    await waitFor(() => expect(plain.result.current.isLoading).toBe(false));
    expect(plain.result.current.keeps).toEqual({ columns: false, density: false });

    const rich = renderListViews({
      adapter: { ...adapter, capture: (live) => ({ ...adapter.capture(live), columns: { order: ['name'] }, density: 0 }) },
    });
    await waitFor(() => expect(rich.result.current.isLoading).toBe(false));
    expect(rich.result.current.keeps).toEqual({ columns: true, density: true });
  });
});

/**
 * A page whose server component has already loaded the list's views and
 * resolved the one to open with (the MSP ticket list): the hook must spend no
 * server action on mount and must not re-apply what is already on screen — the
 * apply is what used to cost that list a second full row fetch.
 */
describe('useListViews seeded by the server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setUrl('');
  });

  it('skips the mount load and opens on the applied view without re-applying it', async () => {
    const { result, onApply } = renderListViews({
      initialCollection: collection({ defaultViewId: VIEW_A }),
      initialAppliedView: collection().views[0],
      // What the server already rendered the list with.
      initialLive: { status: 'inactive', tags: ['vip'] },
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(actions.listListViews).not.toHaveBeenCalled();
    expect(actions.getListView).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
    expect(result.current.activeView?.view_id).toBe(VIEW_A);
    expect(result.current.views).toHaveLength(2);
    expect(result.current.defaultViewId).toBe(VIEW_A);
    // Seeded from the sanitized settings, so drift is measured from what the
    // server applied rather than from nothing.
    expect(result.current.isChanged).toBe(false);
  });

  it('flags drift from a seeded view and discards back to it', async () => {
    const { result, onApply, rerender } = renderListViews({
      initialCollection: collection(),
      initialAppliedView: collection().views[0],
      initialLive: { status: 'inactive', tags: ['vip'] },
    });

    rerender({ live: { status: 'active', tags: ['vip'] } });
    expect(result.current.isChanged).toBe(true);

    act(() => result.current.discardChanges());
    expect(onApply).toHaveBeenCalledWith({ status: 'inactive', tags: ['vip'] }, { viewId: VIEW_A });
  });

  it('still refreshes from the server after a save', async () => {
    const created = view('44444444-4444-4444-8444-444444444444', { filters: { status: 'all', tags: [] } }, { name: 'All contacts' });
    actions.createListView.mockResolvedValue(created);
    actions.listListViews.mockResolvedValue(collection({ views: [...collection().views, created] }));

    const { result } = renderListViews({
      initialCollection: collection(),
      initialAppliedView: null,
      initialLive: { status: 'all', tags: [] },
    });

    await act(async () => {
      await result.current.saveAsNew({ name: 'All contacts', visibility: 'private' });
    });

    expect(actions.listListViews).toHaveBeenCalledTimes(1);
    expect(result.current.views).toHaveLength(3);
    expect(result.current.activeView?.view_id).toBe(created.view_id);
  });

  it('still refreshes from the server after a delete', async () => {
    actions.deleteListView.mockResolvedValue({ deleted: true });
    actions.listListViews.mockResolvedValue(collection({ views: [collection().views[1]] }));

    const { result, onApply } = renderListViews({
      initialCollection: collection(),
      initialAppliedView: collection().views[0],
      initialLive: { status: 'inactive', tags: ['vip'] },
    });

    await act(async () => {
      await result.current.deleteView(VIEW_A);
    });

    expect(actions.listListViews).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({ status: 'active', tags: [] }, { viewId: null });
    expect(result.current.views).toHaveLength(1);
  });

  it('drops references the server could not check and says what it skipped', async () => {
    // VIEW_B names a tag that no longer exists. The server has no way to know
    // that — the live universes are only known here — so arriving on it must
    // still produce the apply the picker would have: the toast, and the view
    // without the dead reference.
    const { result, onApply } = renderListViews({
      initialCollection: collection(),
      initialAppliedView: collection().views[1],
      initialLive: { status: 'all', tags: ['vip', 'retired-tag'] },
    });

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply).toHaveBeenCalledWith({ status: 'all', tags: ['vip'] }, { viewId: VIEW_B });
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('no longer exist'));
    expect(actions.listListViews).not.toHaveBeenCalled();
    expect(result.current.activeView?.view_id).toBe(VIEW_B);
  });

  it('re-applies a route-resolved view once, with the toast, when a reference is gone', async () => {
    const { result, onApply, rerender } = renderListViews({
      initial: { collection: collection(), view: collection().views[1] },
      initialLive: { status: 'all', tags: ['vip'] },
    });

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    rerender({ live: { status: 'all', tags: ['vip'] } });
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({ status: 'all', tags: ['vip'] }, { viewId: VIEW_B });
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('tags'));
    expect(result.current.isChanged).toBe(false);
  });

  it('leaves a seeded view whose references all resolve exactly as it arrived', async () => {
    const { onApply } = renderListViews({
      initialCollection: collection(),
      initialAppliedView: collection().views[0],
      initialLive: { status: 'inactive', tags: ['vip'] },
    });

    await waitFor(() => expect(actions.listListViews).not.toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onApply).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('leaves resolution to the hook when the server passes a collection but no verdict', async () => {
    setUrl(`?view=${VIEW_B}`);

    const { result, onApply } = renderListViews({ initialCollection: collection() });

    await waitFor(() => expect(result.current.activeView?.view_id).toBe(VIEW_B));
    expect(actions.listListViews).not.toHaveBeenCalled();
    expect(onApply).toHaveBeenCalledTimes(1);
  });
});

describe('useListViews after the list is left', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    vi.clearAllMocks();
    setUrl('');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not update React state when the view list arrives after unmount', async () => {
    const pending = deferred<ListViewCollection<Filters>>();
    actions.listListViews.mockReturnValue(pending.promise);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);

    try {
      const { unmount } = renderListViews();
      unmount();

      // A torn-down DOM environment (a finished test file) has no
      // `window`; a state update from the late load would throw inside React.
      vi.stubGlobal('window', undefined);
      pending.resolve(collection({ defaultViewId: VIEW_A }));
      await flush();
      vi.unstubAllGlobals();
      await flush();
    } finally {
      vi.unstubAllGlobals();
      process.off('unhandledRejection', onRejection);
    }

    expect(rejections).toEqual([]);
  });

  it.each(['found', 'missing'] as const)('does not apply, toast, or rewrite the URL when a %s ?view= lookup settles after unmount', async (outcome) => {
    const pending = deferred<ListViewSummary<Filters> | { actionError: string }>();
    actions.listListViews.mockResolvedValue(collection());
    actions.getListView.mockReturnValue(pending.promise);
    setUrl('?view=33333333-3333-4333-8333-333333333333');

    const { unmount, onApply } = renderListViews();
    await waitFor(() => expect(actions.getListView).toHaveBeenCalled());
    unmount();

    // The user has moved on to another screen whose URL is its own.
    window.history.replaceState(null, '', '/msp/tickets?view=55555555-5555-4555-8555-555555555555');
    pending.resolve(outcome === 'found'
      ? view('33333333-3333-4333-8333-333333333333', { filters: { status: 'inactive' } })
      : { actionError: 'This view is private or no longer exists.' });
    await flush();

    expect(onApply).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?view=55555555-5555-4555-8555-555555555555');
  });

  /**
   * The load paths above are not the only ones that outlive the list: every
   * save runs through `withSaving`, whose `finally` clears the saving flag
   * whenever the server action settles. Starring a view and leaving the list
   * before the toast lands is the ordinary way to reach that write with the
   * hook already gone.
   */
  it('does not update React state when a save settles after unmount', async () => {
    const pending = deferred<{ defaultViewId: string | null }>();
    actions.listListViews.mockResolvedValue(collection());
    actions.setMyDefaultListView.mockReturnValue(pending.promise);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);

    try {
      const { result, unmount } = renderListViews();
      await waitFor(() => expect(result.current.views).toHaveLength(2));
      act(() => {
        void result.current.setDefault(VIEW_A);
      });
      await waitFor(() => expect(actions.setMyDefaultListView).toHaveBeenCalled());
      unmount();

      vi.stubGlobal('window', undefined);
      pending.resolve({ defaultViewId: VIEW_A });
      await flush();
      vi.unstubAllGlobals();
      await flush();
    } finally {
      vi.unstubAllGlobals();
      process.off('unhandledRejection', onRejection);
    }

    expect(rejections).toEqual([]);
  });
});

/**
 * In the app router, Next's HistoryUpdater keeps a non-null `history.state`
 * (carrying `__NA`) and re-canonicalises the URL, so a `replaceState` that
 * passes that state does not stick. Only a null-state replaceState survives.
 * These tests emulate that so they fail against the old
 * `replaceState(window.history.state, ...)` code.
 */
describe('useListViews ?view= under the Next router', () => {
  let replaceStateSpy: ReturnType<typeof vi.spyOn> | undefined;

  function setTicketsUrl(search: string) {
    window.history.replaceState(null, '', `/msp/tickets${search}`);
  }

  function emulateNextHistory() {
    const original = window.history.replaceState.bind(window.history);
    original({ __NA: true }, '', window.location.href);
    replaceStateSpy = vi.spyOn(window.history, 'replaceState').mockImplementation((state, _title, url) => {
      const target = url == null
        ? `${window.location.pathname}${window.location.search}${window.location.hash}`
        : String(url);
      if (state === null || state === undefined) {
        original(null, '', target);
        // Next re-adds its internal state after any router-visible write.
        original({ __NA: true }, '', target);
        return;
      }
      // A state-bearing write is Next's own: it re-canonicalises the URL it knew.
    });
    return replaceStateSpy;
  }

  /** onApply that behaves like a list which mirrors its filters into the URL. */
  const listOnApply = vi.fn(() => {
    window.history.replaceState(null, '', '/msp/tickets?boardIds=x');
  });

  function renderTickets(
    onApply: (next: Live, meta: { viewId: string | null }) => void = listOnApply,
    ownsUrl = false,
  ) {
    return renderHook(() => useListViews<Live, Filters>({
      adapter: { ...adapter, listKey: 'tickets' },
      live: { status: 'active', tags: [] } as Live,
      onApply,
      ownsUrl,
    }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    replaceStateSpy?.mockRestore();
    replaceStateSpy = undefined;
  });

  it('writes view= for a list that does not own the URL', async () => {
    actions.listListViews.mockResolvedValue(collection());
    setTicketsUrl('?boardIds=x');
    const replaceState = emulateNextHistory();

    const { result } = renderTickets();
    await waitFor(() => expect(result.current.views).toHaveLength(2));

    act(() => result.current.applyView(VIEW_A));

    // No ownsUrl: the hook appends the view to whatever the list wrote.
    expect(replaceState).toHaveBeenCalledWith(null, '', expect.any(String));
    const search = window.location.search;
    expect(new URLSearchParams(search).get('view')).toBe(VIEW_A);
    expect(new URLSearchParams(search).get('boardIds')).toBe('x');
  });

  it('leaves the single URL write to a list that owns it (ownsUrl)', async () => {
    actions.listListViews.mockResolvedValue(collection());
    setTicketsUrl('?boardIds=x');
    const replaceState = emulateNextHistory();

    // A ticket-like list builds filters + view in one URL and writes it once.
    const owningOnApply = vi.fn((_next: Live, meta: { viewId: string | null }) => {
      const url = new URL(window.location.href);
      if (meta.viewId) url.searchParams.set('view', meta.viewId);
      else url.searchParams.delete('view');
      window.history.replaceState(null, '', `${url.pathname}${url.search}`);
    });

    const { result } = renderTickets(owningOnApply, true);
    await waitFor(() => expect(result.current.views).toHaveLength(2));
    replaceState.mockClear();

    act(() => result.current.applyView(VIEW_A));

    expect(owningOnApply).toHaveBeenCalledWith(expect.anything(), { viewId: VIEW_A });
    // The hook never appends its own `view=` write after the list's.
    expect(replaceState).toHaveBeenCalledTimes(1);
    const search = window.location.search;
    expect(new URLSearchParams(search).get('view')).toBe(VIEW_A);
    expect(new URLSearchParams(search).get('boardIds')).toBe('x');
  });

  it('drops view= after deleting the active view', async () => {
    actions.listListViews.mockResolvedValue(collection());
    actions.deleteListView.mockResolvedValue({ deleted: true });
    setTicketsUrl(`?boardIds=x&view=${VIEW_A}`);
    emulateNextHistory();

    // onApply leaves the URL alone, so writeViewParam(null) is the only writer.
    const { result } = renderTickets(vi.fn());
    await waitFor(() => expect(result.current.activeView?.view_id).toBe(VIEW_A));

    await act(async () => {
      await result.current.deleteView(VIEW_A);
    });

    expect(new URLSearchParams(window.location.search).get('view')).toBeNull();
  });

  it('drops view= when "Default view" is applied', async () => {
    actions.listListViews.mockResolvedValue(collection());
    setTicketsUrl(`?boardIds=x&view=${VIEW_A}`);
    emulateNextHistory();

    const { result } = renderTickets(vi.fn());
    await waitFor(() => expect(result.current.activeView?.view_id).toBe(VIEW_A));

    act(() => result.current.applyView(null));

    expect(new URLSearchParams(window.location.search).get('view')).toBeNull();
  });

  it('writes view= for a personal default applied on a bare list', async () => {
    actions.listListViews.mockResolvedValue(collection({ defaultViewId: VIEW_B }));
    setTicketsUrl('');
    emulateNextHistory();

    const { result } = renderTickets();

    await waitFor(() => expect(result.current.activeView?.view_id).toBe(VIEW_B));
    expect(new URLSearchParams(window.location.search).get('view')).toBe(VIEW_B);
  });
});

it('starts with the server-resolved view without fetching or applying it again', () => {
  const seed = collection({ defaultViewId: VIEW_A });
  const onApply = vi.fn();
  actions.listListViews.mockClear();
  actions.getListView.mockClear();
  setUrl('');
  const { result } = renderHook(() => useListViews<Live, Filters>({
    adapter,
    live: { status: 'inactive', tags: ['vip'] },
    onApply,
    initial: { collection: seed, view: seed.views[0] },
  }));

  expect(result.current.activeView?.view_id).toBe(VIEW_A);
  expect(result.current.isLoading).toBe(false);
  expect(result.current.isChanged).toBe(false);
  expect(onApply).not.toHaveBeenCalled();
  expect(actions.listListViews).not.toHaveBeenCalled();
  expect(actions.getListView).not.toHaveBeenCalled();
  expect(window.location.search).toBe(`?view=${VIEW_A}`);
  setUrl('');
});
