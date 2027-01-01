// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataTable } from '../components/DataTable';
import { InsideDialogContext } from '../components/ModalityContext';
import { dateFilter, selectFilter, tagsFilter, toggleFilter } from '../components/ListFilters';
import { useListController, type ListRows } from './useListController';

const { push, listeners } = vi.hoisted(() => ({ push: vi.fn(), listeners: new Set<() => void>() }));
vi.mock('next/navigation', async () => {
  const react = await import('react');
  // As in Next.js: useSearchParams follows the address bar.
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return {
    useRouter: () => ({ push }),
    useSearchParams: () => {
      const text = react.useSyncExternalStore(subscribe, () => window.location.search);
      return react.useMemo(() => new URLSearchParams(text), [text]);
    },
  };
});

const replaceState = window.history.replaceState.bind(window.history);
/** A change of the address from outside the list. */
const goTo = (address: string) => {
  replaceState(null, '', address);
  listeners.forEach((listener) => listener());
};

beforeEach(() => {
  vi.useFakeTimers();
  goTo('/msp/items');
  vi.spyOn(window.history, 'replaceState').mockImplementation((_state, _title, url) => goTo(String(url)));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  push.mockReset();
});

type Status = 'all' | 'active' | 'inactive';
interface Item { id: number; name: string; status: Status }
const filters = () => [
  selectFilter({
    key: 'status',
    name: 'Status',
    options: [{ value: 'all', label: 'All' }, { value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }],
    defaultValue: 'active',
  }),
  dateFilter({ key: 'since', name: 'Since' }),
  tagsFilter({ key: 'tags', name: 'Tags', tags: [] }),
] as const;
const base = () => ({
  id: 'items',
  search: { placeholder: 'Search items' },
  filters: filters(),
  defaultSort: { by: 'name', direction: 'asc' as const },
  pageSize: 10,
});
const items: Item[] = Array.from({ length: 30 }, (_, id) => ({ id, name: `item ${id}`, status: id < 25 ? 'active' : 'inactive' }));

describe('state and address', () => {
  it('starts clean and leaves the address alone in a dialog or a drawer', () => {
    goTo('/msp/items?status=inactive');
    const { result } = renderHook(() => useListController(base()), {
      wrapper: ({ children }) => <InsideDialogContext value>{children}</InsideDialogContext>,
    });
    expect(result.current.query.values.status).toBe('active');
    act(() => result.current.setFilter('since', '2026-01-05'));
    expect(window.location.search).toBe('?status=inactive');
  });

  it('opens with a text that its address does not hold', () => {
    const { result } = renderHook(() => useListController({ ...base(), search: { placeholder: 'Search items', initial: 'chrome' }, address: false }));
    expect(result.current.query.search).toBe('chrome');
    expect(result.current.search!.draft).toBe('chrome');
    act(() => result.current.reset());
    expect(result.current.query.search).toBe('');
  });

  const useList = () => useListController(base());

  it('waits for the search to rest, then goes to page 1', () => {
    const { result } = renderHook(useList);
    act(() => result.current.setPage(3));
    expect(window.location.search).toBe('?page=3');
    act(() => result.current.search!.setDraft('rou'));
    act(() => { vi.advanceTimersByTime(300); });
    expect(result.current.query.search).toBe('');
    act(() => { vi.advanceTimersByTime(300); });
    expect(result.current.query).toMatchObject({ search: 'rou', page: 1 });
    expect(window.location.search).toBe('?search=rou');

    act(() => result.current.search!.setDraft('router'));
    act(() => result.current.search!.flush());
    expect(result.current.query.search).toBe('router');
  });

  it('goes to page 1 on a change of filter, sort and size', () => {
    const { result } = renderHook(useList);
    const changes = [
      () => result.current.setFilter('status', 'all'),
      () => result.current.filters[1].onChange('2026-02-03'),
      () => result.current.table.onSortChange('name', 'desc'),
      () => result.current.table.onItemsPerPageChange(25),
    ];
    for (const change of changes) {
      act(() => result.current.setPage(2));
      act(change);
      expect(result.current.query.page).toBe(1);
    }
    expect(window.location.search).toBe('?status=all&since=2026-02-03&sort=name&direction=desc&pageSize=25');
  });

  it('tells the filters of a reset and of a saved view, so that they drop waiting input', () => {
    const { result } = renderHook(useList);
    const count = () => result.current.filters[0].resetCount;
    act(() => result.current.setFilter('status', 'all'));
    expect(count()).toBe(0);
    act(() => result.current.reset());
    expect(count()).toBe(1);
    act(() => result.current.applyView({}));
    expect(count()).toBe(2);
  });

  it('opens as the address says, beside parameters of the page', () => {
    goTo('/msp/items?tab=all&status=inactive&tags=a&tags=b&page=2');
    const { result } = renderHook(useList);
    expect(result.current.query).toMatchObject({ values: { status: 'inactive', since: '', tags: ['a', 'b'] }, page: 2 });
    expect(result.current.isFiltered).toBe(true);
    act(() => result.current.reset());
    expect(window.location.search).toBe('?tab=all');
    expect(result.current.isFiltered).toBe(false);
  });

  it('follows the address when it changes from outside', () => {
    const { result } = renderHook(useList);
    act(() => goTo('/msp/items?search=lan&status=all'));
    expect(result.current.query).toMatchObject({ search: 'lan', values: { status: 'all' } });
    expect(result.current.search!.draft).toBe('lan');
    act(() => goTo('/msp/items'));
    expect(result.current.query).toMatchObject({ search: '', values: { status: 'active' } });
  });

  it('hands its state to a record, and writes nothing once the record opens', () => {
    goTo('/msp/items?view=v1&tab=x');
    const { result } = renderHook(() => useListController({ ...base(), address: { keep: ['view'] } }));
    act(() => result.current.setFilter('status', 'all'));
    const encoded = encodeURIComponent(encodeURIComponent('view=v1&status=all'));
    expect(result.current.recordHref('/msp/items/7')).toBe(`/msp/items/7?returnFilters=${encoded}`);

    act(() => result.current.search!.setDraft('late'));
    act(() => result.current.openRecord('/msp/items/7'));
    expect(push).toHaveBeenCalledWith(`/msp/items/7?returnFilters=${encoded}`);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(window.location.search).toBe('?view=v1&tab=x&status=all');
  });

  it('writes a saved view and its parameter in one step, then only what differs from it', () => {
    const { result } = renderHook(useList);
    act(() => result.current.setFilter('since', '2026-02-03'));
    vi.mocked(window.history.replaceState).mockClear();
    act(() => result.current.applyView(
      { values: { status: 'all', since: '', tags: ['vip'] }, sort: { by: 'name', direction: 'desc' } },
      { view: 'v1' },
    ));
    expect(window.history.replaceState).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?view=v1');
    expect(result.current.query).toMatchObject({ values: { status: 'all', tags: ['vip'] }, sort: { direction: 'desc' } });
    act(() => result.current.setFilter('tags', []));
    expect(window.location.search).toBe('?view=v1&tags=');
    act(() => result.current.applyView({}, { view: null }));
    expect(window.location.search).toBe('');
    expect(result.current.query.values.status).toBe('active');
  });

  it('leaves the address alone in a dialog', () => {
    goTo('/msp/items?status=all');
    const { result } = renderHook(() => useListController({ ...base(), address: false }));
    expect(result.current.query.values.status).toBe('active');
    act(() => result.current.setPage(2));
    expect(window.location.search).toBe('?status=all');
    expect(result.current.recordHref('/msp/items/7')).toBe('/msp/items/7');
  });

  it('takes a page size that is kept elsewhere', () => {
    const onPageSizeChange = vi.fn();
    const { result, rerender } = renderHook(({ pageSize }) => useListController({ ...base(), pageSize, onPageSizeChange }), {
      initialProps: { pageSize: 10 },
    });
    act(() => result.current.table.onItemsPerPageChange(50));
    expect(onPageSizeChange).toHaveBeenCalledWith(50);
    rerender({ pageSize: 50 });
    expect(result.current.query.pageSize).toBe(50);
    expect(window.location.search).toBe('');
  });
});

describe('lists of another shape', () => {
  it('has no search, and leaves the parameter to the page, on a list without a search field', () => {
    goTo('/msp/items?search=lan&status=all');
    const { result } = renderHook(() => useListController({ ...base(), search: undefined }));
    expect(result.current.search).toBeUndefined();
    expect(result.current.query).toMatchObject({ search: '', values: { status: 'all' } });
    act(() => result.current.reset());
    expect(window.location.search).toBe('?search=lan');
    expect(result.current.isFiltered).toBe(false);
  });

  it('keeps a filter that is there in one view only, and its parameter with it', () => {
    const archived = toggleFilter({ key: 'archived', name: 'Archived' });
    const status = filters()[0];
    const { result, rerender } = renderHook(({ both }: { both: boolean }) => useListController({
      ...base(),
      filters: both ? [status, archived] : [status],
    }), { initialProps: { both: false } });
    rerender({ both: true });
    expect(result.current.filters[1]).toMatchObject({ value: false, active: false });
    act(() => result.current.filters[1].onChange(true));
    expect(window.location.search).toBe('?archived=1');
    rerender({ both: false });
    expect(window.location.search).toBe('');
    expect(result.current.isFiltered).toBe(false);
    rerender({ both: true });
    expect(window.location.search).toBe('?archived=1');
    act(() => result.current.reset());
    expect(result.current.filters[1].value).toBe(false);
  });

  it('takes a value from the address before its option is known', () => {
    goTo('/msp/items?board=b2');
    const board = (options: Array<{ value: string; label: string }>) =>
      selectFilter({ key: 'board', name: 'Board', options: [{ value: 'all', label: 'All' }, ...options], all: 'all', optionsLoadLater: true });
    const { result, rerender } = renderHook(({ options }) => useListController({ ...base(), filters: [board(options)] }), {
      initialProps: { options: [] as Array<{ value: string; label: string }> },
    });
    expect(result.current.query.values.board).toBe('b2');
    rerender({ options: [{ value: 'b2', label: 'Projects' }] });
    expect(window.location.search).toBe('?board=b2');
    const { filter, value } = result.current.filters[0];
    expect(filter.valueText(value, { formatDate: String, clientName: String })).toBe('Projects');
  });
});

describe('filters that are kept elsewhere', () => {
  const start = () => ({ search: '', values: { status: 'active' as Status, since: '', tags: [] as string[] } });
  function useKept(saved = start()) {
    const [selection, setSelection] = useState(saved);
    const onAddress = useRef(vi.fn((next: typeof saved | null) => setSelection(next ?? start())));
    const list = useListController({ ...base(), kept: { ...selection, onChange: setSelection, onAddress: onAddress.current } });
    return { list, selection, setSelection, onAddress: onAddress.current };
  }

  it('shows them, hands every change over and writes both to the address', () => {
    const { result } = renderHook(() => useKept({ ...start(), values: { ...start().values, status: 'inactive' } }));
    expect(result.current.list.query.values.status).toBe('inactive');
    expect(window.location.search).toBe('?status=inactive');
    act(() => result.current.list.setPage(3));
    act(() => {
      result.current.list.setFilter('since', '2026-01-02');
      result.current.list.setFilter('tags', ['vip']);
    });
    expect(result.current.selection.values).toEqual({ status: 'inactive', since: '2026-01-02', tags: ['vip'] });
    expect(result.current.list.query.page).toBe(1);
    act(() => result.current.list.reset());
    expect(result.current.selection).toEqual(start());
    expect(window.location.search).toBe('');
  });

  it('tells when a link or the browser changes the address', () => {
    const { result } = renderHook(() => useKept());
    act(() => goTo('/msp/items?status=all&search=lan'));
    expect(result.current.onAddress).toHaveBeenLastCalledWith({ search: 'lan', values: { status: 'all', since: '', tags: [] } });
    act(() => goTo('/msp/items'));
    expect(result.current.onAddress).toHaveBeenLastCalledWith(null);
  });

  it('names a view in the address at once, with what differs from it', () => {
    const { result } = renderHook(() => useKept({ ...start(), values: { ...start().values, status: 'inactive' } }));
    act(() => result.current.list.viewSaved({ values: { ...start().values, status: 'all' } }, { view: 'v1' }));
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({ status: 'inactive', view: 'v1' });
    expect(result.current.selection.values.status).toBe('inactive');
  });
});

describe('links and filters that depend on each other', () => {
  it('takes the parameters of an older link and writes the current ones', () => {
    goTo('/msp/items?tab=all&query=router&state=inactive');
    const upgrade = (address: URLSearchParams) => {
      for (const [older, current] of [['query', 'search'], ['state', 'status']]) {
        const value = address.get(older);
        if (value === null) continue;
        address.delete(older);
        address.set(current, value);
      }
    };
    const { result } = renderHook(() => useListController({ ...base(), address: { upgrade } }));
    expect(result.current.query).toMatchObject({ search: 'router', values: { status: 'inactive' } });
    expect(window.location.search).toBe('?tab=all&search=router&status=inactive');
  });

  it('lets one filter change another', () => {
    const { result } = renderHook(() => useListController({
      ...base(),
      adjust: (next, previous) => (next.status === previous.status ? next : { ...next, tags: [] }),
    }));
    act(() => result.current.setFilter('tags', ['vip']));
    act(() => result.current.setFilter('since', '2026-01-02'));
    expect(result.current.query.values.tags).toEqual(['vip']);
    act(() => result.current.setFilter('status', 'all'));
    expect(result.current.query.values).toEqual({ status: 'all', since: '2026-01-02', tags: [] });
  });
});

describe('loaded rows', () => {
  it('filters them on every key', () => {
    const { result } = renderHook(() => useListController({
      ...base(),
      rows: items,
      match: (item: Item, { search }) => item.name.includes(search),
    }));
    act(() => result.current.search!.setDraft('item 29'));
    expect(result.current.rows).toHaveLength(1);
    expect(window.location.search).toBe('?search=item+29');
  });

  it('filters them, and stays on a page that exists', () => {
    const { result, rerender } = renderHook(({ rows }) => useListController({
      ...base(),
      rows,
      match: (item: Item, { search, values }) =>
        item.name.includes(search) && (values.status === 'all' || item.status === values.status),
    }), { initialProps: { rows: items } });
    expect(result.current.rows).toHaveLength(25);
    act(() => result.current.table.onPageChange(3));
    expect(result.current.table.currentPage).toBe(3);

    const before = result.current.table.data;
    rerender({ rows: [...items] });
    expect(result.current.table.data).toBe(before);

    rerender({ rows: items.slice(0, 12) });
    expect(result.current.table.currentPage).toBe(2);
  });
});

describe('the table of loaded rows', () => {
  const unsorted: Item[] = ['b', 'a', 'c'].map((name, id) => ({ id, name, status: 'active' }));
  const columns = [{ title: 'Name', dataIndex: 'name' }];
  /** Like a settings screen that shows an editor in place of its table. */
  function Screen({ editing }: { editing: boolean }) {
    const list = useListController({ id: 'items', filters: [], rows: unsorted, match: () => true });
    return editing ? null : <DataTable id="items" columns={columns} pagination {...list.table} />;
  }
  const shown = () => [...document.querySelectorAll('tbody tr')].map((row) => row.textContent);

  it('is sorted as the address says after it was away', () => {
    const { rerender } = render(<Screen editing={false} />);
    expect(shown()).toEqual(['b', 'a', 'c']);
    fireEvent.click(screen.getByText('Name'));
    expect(shown()).toEqual(['a', 'b', 'c']);
    expect(window.location.search).toBe('?sort=name&direction=asc');

    rerender(<Screen editing />);
    rerender(<Screen editing={false} />);
    expect(shown()).toEqual(['a', 'b', 'c']);
    fireEvent.click(screen.getByText('Name'));
    expect(shown()).toEqual(['c', 'b', 'a']);
    expect(window.location.search).toBe('?sort=name&direction=desc');
  });
});

describe('fetched rows', () => {
  const page = (name: string, total = 100): ListRows<Item> => ({ rows: [{ id: 1, name, status: 'active' }], total });
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

  it('loads each query once and drops an answer that comes too late', async () => {
    const answers: Array<(value: ListRows<Item>) => void> = [];
    const fetch = vi.fn((_query: unknown) => new Promise<ListRows<Item>>((resolve) => { answers.push(resolve); }));
    const { result } = renderHook(() => useListController({ ...base(), fetch }));
    expect(result.current.loading).toBe(true);
    act(() => result.current.setFilter('status', 'all'));
    expect(fetch).toHaveBeenCalledTimes(2);
    answers[1](page('second'));
    answers[0](page('first'));
    await settle();
    expect(result.current.rows[0].name).toBe('second');
    expect(result.current.loading).toBe(false);
    act(() => result.current.refresh());
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('starts with the page of the server, but only for the query it was loaded for', async () => {
    const fetch = vi.fn(async (_query: unknown) => page('fetched'));
    const query = {
      search: '',
      values: { status: 'active' as const, since: '', tags: [] as string[] },
      sort: { by: 'name', direction: 'asc' as const },
      page: 1,
      pageSize: 10,
    };
    const useList = () => useListController({ ...base(), fetch, initial: { ...page('seeded'), query } });
    const first = renderHook(useList);
    await settle();
    expect(first.result.current.rows[0].name).toBe('seeded');
    expect(fetch).not.toHaveBeenCalled();
    first.unmount();

    goTo('/msp/items?status=all');
    const second = renderHook(useList);
    await settle();
    expect(second.result.current.rows[0].name).toBe('fetched');
  });

  it('shows the last page when the page asked for is gone', async () => {
    goTo('/msp/items?page=9');
    const fetch = vi.fn(async (_query: unknown) => page('row', 15));
    const { result } = renderHook(() => useListController({ ...base(), fetch }));
    await settle();
    expect(fetch).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }), expect.anything());
    expect(result.current.table.currentPage).toBe(2);
  });
});
