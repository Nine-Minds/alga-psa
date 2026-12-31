'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useInsideDialog } from '../components/ModalityContext';
import { isListFilterActive, type BoundListFilter, type ListFilter, type ListFilterValues } from '../components/ListFilters';
import { useDebouncedSearchField } from '../components/ListToolbar';
import { handleError } from '../lib/errorHandling';
import {
  pickListAddress,
  readListAddress,
  upgradeListAddress,
  writeListAddress,
  type ListAddressOptions,
  type ListParams,
  type ListSort,
  type ListState,
} from '../lib/listAddress';

/**
 * The state of a filtered list: search, filters, sort, page and page size. It waits for the search
 * to rest (loaded rows are filtered on every key), goes to page 1 on every change of search, filter, sort or size, and keeps all of it in
 * the page address, so that coming back from a record shows the same list.
 *
 * `<ListFilterToolbar controller={list} />` and `<DataTable {...list.table} />` take it from there.
 * The rows come from one of three places:
 * - `rows` and `match`: the rows are loaded and the browser filters them;
 * - `fetch`: the server filters, sorts and pages;
 * - neither: the screen has its own loader and reads `list.query`.
 */

/** What to load: the state of the list as a server query. */
export type ListQuery<F extends readonly ListFilter[]> = ListState<ListFilterValues<F>>;

/** The state a list opens with instead of its defaults, e.g. from a saved view. */
export type ListPreset<F extends readonly ListFilter[]> = Partial<Pick<ListQuery<F>, 'values' | 'sort' | 'pageSize'>>;

export interface ListAddress extends Pick<ListAddressOptions, 'prefix' | 'searchKey' | 'upgrade'> {
  /** Other parameters of the page that belong to the list, e.g. `view`: a link to a record takes them along. */
  keep?: readonly string[];
}

/** The search and the filters alone, for a list that keeps them outside the controller. */
export type ListSelection<F extends readonly ListFilter[]> = Pick<ListQuery<F>, 'search' | 'values'>;

/** A second use of the search field, beside the search that applies as you type. */
interface ListSearchKeys {
  /** Enter was pressed; the text is applied already, unless `enterApplies` is false. */
  onEnter?: (text: string) => void;
  /** False where `onEnter` uses the text for something else, so that it must not filter the list too. */
  enterApplies?: boolean;
  onEscape?: () => void;
}

interface ListOptions<F extends readonly ListFilter[]> {
  /** Prefix of every control id of the toolbar. */
  id: string;
  /**
   * Left out for a list without a search field. `initial` is a text to open with that the address of
   * the list does not hold, e.g. in a drawer that a link opened. `onEveryKey` is for a screen that
   * filters loaded rows itself, e.g. in three views at once: like `rows`, it does not wait.
   */
  search?: { placeholder: string; initial?: string; onEveryKey?: boolean } & ListSearchKeys;
  /**
   * Each filter once, in the order they stand in the row. A list with two views may leave a filter
   * out in one of them; the filter keeps its value until it is back.
   */
  filters: F;
  defaultSort?: ListSort;
  pageSize?: number;
  /** Given when the page size is kept elsewhere. `pageSize` is then the current size, not the first one. */
  onPageSizeChange?: (pageSize: number) => void;
  /** Read once, on mount. */
  preset?: ListPreset<F>;
  /**
   * What one filter does to another, e.g. a new board clears the status of the old one. Gets the
   * values after and before the change and returns the ones to use.
   */
  adjust?: (next: ListFilterValues<F>, previous: ListFilterValues<F>) => ListFilterValues<F>;
  /**
   * Given when the search and the filters are kept elsewhere, e.g. remembered for the user. They are
   * then the current ones and the screen takes every change. The address holds them as well. A
   * screen that opens with filters in its address starts from those, and does not remember them.
   */
  kept?: ListSelection<F> & {
    onChange: (next: ListSelection<F>) => void;
    /** The address was changed from outside, by a link or the browser. Null: it says nothing now. Not needed with `address: false`. */
    onAddress?: (next: ListSelection<F> | null) => void;
  };
  /**
   * False for a list that starts clean and leaves the address alone. A list in a dialog or a drawer
   * does so by itself, so a screen that also opens in a drawer needs no switch.
   */
  address?: false | ListAddress;
}

export interface ListRows<Row> {
  rows: Row[];
  total: number;
}

interface LoadedRows<F extends readonly ListFilter[], Row> {
  rows: readonly Row[];
  match: (row: Row, query: Pick<ListQuery<F>, 'search' | 'values'>) => boolean;
}

interface FetchedRows<F extends readonly ListFilter[], Row> {
  fetch: (query: ListQuery<F>, options: { signal: AbortSignal }) => Promise<ListRows<Row>>;
  /**
   * The page the server already loaded, with the query it loaded. It is used only while that is what
   * the list asks for: a page restored from the router cache can be older than the address.
   */
  initial?: ListRows<Row> & { query: ListQuery<F> };
}

/** What the toolbar needs. */
export interface ListToolbarController {
  id: string;
  /** Undefined for a list without a search field. */
  search?: { placeholder: string; draft: string; setDraft: (value: string) => void; flush: () => void } & ListSearchKeys;
  filters: BoundListFilter[];
  /** A search or a filter is active. */
  isFiltered: boolean;
  /** Clears the search and every filter; sort and page size stay. */
  reset: () => void;
}

export interface ListTableProps {
  currentPage: number;
  onPageChange: (page: number) => void;
  pageSize: number;
  onItemsPerPageChange: (pageSize: number) => void;
  onSortChange: (sortBy: string, sortDirection: 'asc' | 'desc') => void;
}

/** Paging alone, for rows that arrive in an order of their own: the table then sorts the page it shows. */
export type ListPagingProps = Omit<ListTableProps, 'onSortChange'>;

interface ServerSortProps {
  manualSorting: true;
  sortBy?: string;
  sortDirection?: 'asc' | 'desc';
}

export interface ListController<F extends readonly ListFilter[]> extends ListToolbarController {
  query: ListQuery<F>;
  /** Instead of `table`, where neither the server nor the address keeps the sort. */
  paging: ListPagingProps;
  /** Like `setPage` and `refresh`, the same function on every render: a loader may depend on it. */
  setFilter: <K extends keyof ListFilterValues<F>>(key: K, value: ListFilterValues<F>[K]) => void;
  setPage: (page: number) => void;
  /**
   * Shows a saved view: its filters and sort, no search, page 1. The address then holds only what
   * differs from the view, and `params`, written in the same step (`null` removes one).
   */
  applyView: (preset: ListPreset<F>, params?: Record<string, string | null>) => void;
  /**
   * Tells that a view now holds this state. From the next change on, the address holds what differs
   * from it. With `params`, written like those of `applyView`, it does so at once.
   */
  viewSaved: (preset: ListPreset<F>, params?: Record<string, string | null>) => void;
  /** A link to a record that `BackNav` turns into the way back to this list as it is now. */
  recordHref: (href: string) => string;
  /** Opens a record through `recordHref`. */
  openRecord: (href: string) => void;
}

type Loaded<F extends readonly ListFilter[], Row> = ListController<F> & {
  /** Every row that matches, not only the page. */
  rows: Row[];
  table: ListTableProps & { data: Row[]; initialSorting?: Array<{ id: string; desc: boolean }> };
};
type Fetched<F extends readonly ListFilter[], Row> = ListController<F> & {
  rows: Row[];
  total: number;
  loading: boolean;
  /** Loads the same page again. */
  refresh: () => void;
  table: ListTableProps & ServerSortProps & { data: Row[]; totalItems: number };
};
type OwnLoader<F extends readonly ListFilter[]> = ListController<F> & { table: ListTableProps & ServerSortProps };

const sameRows = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((row, index) => row === b[index]);

const lastPageOf = (total: number, pageSize: number) => Math.max(1, Math.ceil(total / pageSize));

export function useListController<const F extends readonly ListFilter[], Row extends object>(
  options: ListOptions<F> & LoadedRows<F, Row>,
): Loaded<F, Row>;
export function useListController<const F extends readonly ListFilter[], Row extends object>(
  options: ListOptions<F> & FetchedRows<F, Row>,
): Fetched<F, Row>;
export function useListController<const F extends readonly ListFilter[]>(options: ListOptions<F>): OwnLoader<F>;
export function useListController<const F extends readonly ListFilter[], Row extends object>(
  options: ListOptions<F> & Partial<LoadedRows<F, Row>> & Partial<FetchedRows<F, Row>>,
): Loaded<F, Row> | Fetched<F, Row> | OwnLoader<F> {
  type Values = ListFilterValues<F>;
  type State = ListState<Values>;

  const { id, search, filters, rows, match, fetch, initial, onPageSizeChange, adjust, kept } = options;
  const inDialog = useInsideDialog();
  const address = inDialog ? false : options.address ?? {};
  const keepsPageSize = !onPageSizeChange;
  const addressOptions: ListAddressOptions = {
    prefix: address ? address.prefix : undefined,
    searchKey: address ? address.searchKey : undefined,
    upgrade: address ? address.upgrade : undefined,
    pageSize: keepsPageSize,
    search: Boolean(search),
  };
  const params = Object.fromEntries(filters.map((filter) => [filter.key, filter])) as unknown as ListParams<Values>;
  const defaultValues = Object.fromEntries(filters.map((filter) => [filter.key, filter.defaultValue])) as Values;

  const presetState = (preset: ListPreset<F> = {}): State => ({
    search: '',
    values: { ...defaultValues, ...preset.values },
    sort: preset.sort ?? options.defaultSort,
    page: 1,
    pageSize: preset.pageSize ?? options.pageSize ?? 10,
  });

  // A filter that was not there when the list opened has no value yet.
  const complete = (some: State): State => ({ ...some, values: { ...defaultValues, ...some.values } });

  const router = useRouter();
  const searchParams = useSearchParams();
  const addressText = searchParams?.toString() ?? '';
  const [baseline, setBaseline] = useState(() => presetState(options.preset));
  const [ownState, setOwnState] = useState(() => {
    const opened = address ? readListAddress(new URLSearchParams(addressText), params, baseline, addressOptions) : baseline;
    return search?.initial && !opened.search ? { ...opened, search: search.initial } : opened;
  });
  const state = kept ? { ...ownState, search: kept.search, values: kept.values } : ownState;

  // The latest of everything an effect or a callback reads. Filters are described anew on every
  // render, because their texts are translated, so they must not be a dependency.
  const latest = useRef({ params, addressOptions, fetch, baseline, state, complete, adjust, kept });
  latest.current = { params, addressOptions, fetch, baseline, state, complete, adjust, kept };

  const setState = useCallback((update: (previous: State) => State) => {
    const { kept: keeper, state: before } = latest.current;
    if (!keeper) {
      setOwnState(update);
      return;
    }
    const next = update(before);
    // Several changes in one step build on each other.
    latest.current = { ...latest.current, state: next };
    setOwnState(next);
    if (next.search !== before.search || next.values !== before.values) keeper.onChange({ search: next.search, values: next.values });
  }, []);

  const [resetCount, setResetCount] = useState(0);

  // Set while a record opens: the list is still mounted then, and a late write would replace its address.
  const leaving = useRef(false);
  const change = useCallback((update: (previous: State) => Partial<State>) => {
    leaving.current = false;
    setState((previous) => ({ ...previous, ...update(previous), page: 1 }));
  }, [setState]);
  const setValue = useCallback((key: keyof Values, value: Values[keyof Values]) =>
    change((previous) => {
      const values = { ...previous.values, [key]: value };
      return { values: latest.current.adjust?.(values, previous.values) ?? values };
    }), [change]);

  const setPage = useCallback((page: number) =>
    setState((previous) => (previous.page === page ? previous : { ...previous, page })), [setState]);

  const { draft, setDraft, flush } = useDebouncedSearchField(state.search, (value) =>
    setState((previous) => ({ ...previous, search: value, page: 1 })), rows || search?.onEveryKey ? 0 : undefined);

  // ── Page address ──────────────────────────────────────────────────────────
  const pathname = useRef<string | null>(null);
  const written = useRef('');
  const pendingParams = useRef<Record<string, string | null>>({});
  const [paramsCount, setParamsCount] = useState(0);
  const onAddress = Boolean(address);
  // With `kept` the search and the values are not in the state, so both are named here.
  const { search: shownSearch, values: shownValues } = state;
  const filterKeys = filters.map((filter) => filter.key).join();
  const writtenKeys = useRef<string[]>([]);

  useEffect(() => {
    if (!onAddress) return;
    pathname.current ??= window.location.pathname;
    if (leaving.current || window.location.pathname !== pathname.current) return;
    const { params: known, addressOptions: names, baseline: base } = latest.current;
    const raw = new URLSearchParams(window.location.search);
    const current = upgradeListAddress(raw, names);
    const next = writeListAddress(current, known, latest.current.complete(latest.current.state), latest.current.complete(base), names);
    // A filter that left with its view takes its parameter along.
    const gone = writtenKeys.current.filter((key) => !(key in known)).map((key) => `${names.prefix ?? ''}${key}`);
    writtenKeys.current = Object.keys(known);
    const extra: Array<[string, string | null]> = [
      ...gone.map((key): [string, null] => [key, null]),
      ...Object.entries(pendingParams.current),
    ];
    for (const [key, value] of extra) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    pendingParams.current = {};
    written.current = pickListAddress(next, known, names);
    // The order of the parameters alone is no reason to write.
    if (current === raw && written.current === pickListAddress(current, known, names)
      && extra.every(([key]) => next.get(key) === current.get(key))) return;
    // The state of the router stays out of it: with `null` Next.js takes the new address as its own.
    const query = next.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  }, [onAddress, ownState, shownSearch, shownValues, filterKeys, paramsCount]);

  // The browser's own steps, and links to this page with other filters. `useSearchParams` only says
  // that something changed; the address bar is what counts, also while writes are still on their way.
  useEffect(() => {
    if (!onAddress || window.location.pathname !== pathname.current) return;
    const { params: known, addressOptions: names, baseline: base, state: shown } = latest.current;
    const current = upgradeListAddress(new URLSearchParams(window.location.search), names);
    const own = pickListAddress(current, known, names);
    if (own === written.current) return;
    written.current = own;
    const next = { ...readListAddress(current, known, latest.current.complete(base), names), ...(names.pageSize ? {} : { pageSize: shown.pageSize }) };
    setOwnState(next);
    latest.current.kept?.onAddress?.(own === '' ? null : { search: next.search, values: next.values });
  }, [onAddress, addressText]);

  const returnQuery = useMemo(() => {
    if (!onAddress) return '';
    const kept = new URLSearchParams();
    const current = new URLSearchParams(addressText);
    for (const key of (address && address.keep) || []) {
      const value = current.get(key);
      if (value !== null) kept.set(key, value);
    }
    return writeListAddress(kept, params, complete(state), complete(baseline), addressOptions).toString();
    // Params and options only change with the texts and the shape of the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onAddress, addressText, ownState, shownSearch, shownValues, baseline, filterKeys]);
  const recordHref = useCallback((href: string) => {
    if (!returnQuery) return href;
    // Encoded twice, as the ticket list does: the way back is itself a query inside a query.
    return `${href}${href.includes('?') ? '&' : '?'}returnFilters=${encodeURIComponent(encodeURIComponent(returnQuery))}`;
  }, [returnQuery]);
  const openRecord = useCallback((href: string) => {
    leaving.current = true;
    router.push(recordHref(href));
  }, [router, recordHref]);

  // ── Rows ──────────────────────────────────────────────────────────────────
  const matching = useRef<Row[]>([]);
  const shown = complete(state);
  if (rows) {
    const next = match ? rows.filter((row) => match(row, shown)) : [...rows];
    // The same rows stay the same array, so the table is not rebuilt on every render.
    if (!sameRows(matching.current, next)) matching.current = next;
  }

  const pageSize = keepsPageSize ? state.pageSize : options.pageSize ?? state.pageSize;
  const keyOf = (asked: State) => JSON.stringify([
    asked.search,
    filters.map((filter) => filter.serialize(asked.values[filter.key as keyof Values])),
    asked.sort?.by,
    asked.sort?.direction,
    asked.page,
    asked.pageSize,
  ]);
  const queryKey = keyOf({ ...shown, pageSize });
  const query = useMemo<State>(
    () => ({ search: shown.search, values: shown.values, sort: shown.sort, page: shown.page, pageSize }),
    // The key holds every value of the query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryKey],
  );

  const fetches = Boolean(fetch);
  // A page past the end is loaded again: the answer then leads to the page that is the last.
  const [seed] = useState(() =>
    initial && keyOf(initial.query) === queryKey && state.page <= lastPageOf(initial.total, pageSize) ? initial : undefined);
  const [result, setResult] = useState<ListRows<Row>>(seed ?? { rows: [], total: 0 });
  const [loading, setLoading] = useState(fetches && !seed);
  const [refreshCount, setRefreshCount] = useState(0);
  const refresh = useCallback(() => setRefreshCount((count) => count + 1), []);
  const seededQuery = useRef(seed ? queryKey : null);
  useEffect(() => {
    const load = latest.current.fetch;
    if (!fetches || !load) return;
    if (seededQuery.current === queryKey && refreshCount === 0) return;
    seededQuery.current = null;
    const request = new AbortController();
    setLoading(true);
    load(query, { signal: request.signal })
      .then((page) => {
        if (request.signal.aborted) return;
        setResult(page);
        // The last rows of the last page are gone: show the page that is now the last.
        const lastPage = lastPageOf(page.total, query.pageSize);
        if (query.page > lastPage) setState((previous) => ({ ...previous, page: lastPage }));
      })
      .catch((error) => { if (!request.signal.aborted) handleError(error); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [fetches, query, queryKey, refreshCount, setState]);

  // ── What the screen gets ──────────────────────────────────────────────────
  const bound = filters.map((filter): BoundListFilter => {
    const key = filter.key as keyof Values;
    return {
      filter,
      id: `${id}-filter-${filter.key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
      value: shown.values[key],
      active: isListFilterActive(filter, shown.values[key]),
      onChange: (value) => setValue(key, value),
      clear: () => setValue(key, filter.defaultValue),
      resetCount,
      values: shown.values,
    };
  });

  // Loaded rows can become fewer than the page needs; while none are loaded yet the page only waits.
  const paging: ListPagingProps = {
    currentPage: rows ? Math.min(state.page, lastPageOf(matching.current.length, pageSize)) : state.page,
    onPageChange: setPage,
    pageSize,
    onItemsPerPageChange: (size) => {
      change(() => ({ pageSize: size }));
      onPageSizeChange?.(size);
    },
  };

  const controller: ListController<F> = {
    id,
    search: search && { ...search, draft, setDraft, flush },
    filters: bound,
    isFiltered: state.search !== '' || bound.some((filter) => filter.active),
    reset: () => {
      setDraft('');
      setResetCount((count) => count + 1);
      change(() => ({ search: '', values: defaultValues }));
    },
    query,
    paging,
    setFilter: setValue,
    setPage,
    applyView: (preset, extra = {}) => {
      pendingParams.current = extra;
      const next = presetState(preset);
      setDraft('');
      setResetCount((count) => count + 1);
      setBaseline(next);
      change((previous) => ({ search: next.search, values: next.values, sort: next.sort, pageSize: preset.pageSize ?? previous.pageSize }));
    },
    viewSaved: (preset, extra) => {
      setBaseline(presetState(preset));
      if (!extra) return;
      pendingParams.current = extra;
      setParamsCount((count) => count + 1);
    },
    recordHref,
    openRecord,
  };

  const table: ListTableProps = {
    ...paging,
    onSortChange: (by, direction) => change(() => ({ sort: { by, direction } })),
  };

  // The current sort, not the first one: a screen may take the table away, e.g. for an editor, and bring it back.
  const { by: sortBy, direction: sortDirection } = state.sort ?? {};
  const initialSorting = useMemo(() => (sortBy ? [{ id: sortBy, desc: sortDirection === 'desc' }] : undefined), [sortBy, sortDirection]);
  if (rows) return { ...controller, rows: matching.current, table: { ...table, data: matching.current, initialSorting } };

  const serverTable = { ...table, manualSorting: true as const, sortBy: state.sort?.by, sortDirection: state.sort?.direction };
  if (!fetch) return { ...controller, table: serverTable };
  return {
    ...controller,
    rows: result.rows,
    total: result.total,
    loading,
    refresh,
    table: { ...serverTable, data: result.rows, totalItems: result.total },
  };
}
