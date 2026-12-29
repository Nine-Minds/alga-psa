/**
 * How the state of a list travels in the page address. Pure and free of React, so a server page can
 * read the same address to load the first page of rows.
 *
 * The address holds only what differs from `baseline`, the state the list opens with when the
 * address says nothing. Parameters the list does not know are never touched.
 */

export interface ListSort {
  by: string;
  direction: 'asc' | 'desc';
}

export interface ListState<V> {
  search: string;
  values: V;
  sort?: ListSort;
  page: number;
  pageSize: number;
}

/** One filter value as address parameters. `parse` returns undefined for a value it does not accept. */
export interface ListParam<V> {
  parse: (raw: string[]) => V | undefined;
  serialize: (value: V) => string[];
}

export type ListParams<V> = { [K in keyof V]: ListParam<V[K]> };

export interface ListAddressOptions {
  /** Put before every parameter, when two lists share one page. */
  prefix?: string;
  /** False when the page size is kept elsewhere, e.g. in the user's preferences. */
  pageSize?: boolean;
  /** False for a list without a search field. */
  search?: boolean;
  /** The parameter of the search, taken without the prefix, for a list whose links have one already. */
  searchKey?: string;
  /**
   * Renames the parameters of older links to the current ones, in the address it is given. The list
   * then writes the new address in place of the old one.
   */
  upgrade?: (address: URLSearchParams) => void;
}

export function choiceParam<const V extends string>(choices: readonly V[]): ListParam<V> {
  return {
    parse: ([raw]) => choices.find((choice) => choice === raw),
    serialize: (value) => [value],
  };
}

export const textParam: ListParam<string> = {
  parse: ([raw]) => raw,
  serialize: (value) => [value],
};

/** On or off, as `1` and `0`. */
export const flagParam: ListParam<boolean> = {
  parse: ([raw]) => (raw === '1' ? true : raw === '0' ? false : undefined),
  serialize: (value) => [value ? '1' : '0'],
};

/** `yyyy-MM-dd`, or empty for no date. */
export const dateParam: ListParam<string> = {
  parse: ([raw]) => {
    if (raw === '') return raw;
    // Rejects shapes other than a date, and days such as 31 February that would roll over.
    const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00Z`) : undefined;
    return date && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(raw) ? raw : undefined;
  },
  serialize: (value) => [value],
};

/** Several texts, one parameter each. One empty parameter says "none", where the baseline has some. */
export const textListParam: ListParam<string[]> = {
  parse: (raw) => raw.filter((value) => value !== ''),
  serialize: (value) => (value.length > 0 ? value : ['']),
};

const SEARCH = 'search';
const SORT = 'sort';
const DIRECTION = 'direction';
const PAGE = 'page';
const PAGE_SIZE = 'pageSize';

const sameTexts = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

/** Whether two values of a filter are the same, as the address sees them. */
export function sameListValue<V>(param: ListParam<V>, a: V, b: V): boolean {
  return sameTexts(param.serialize(a), param.serialize(b));
}

function listAddressKeys(params: object, { prefix = '', pageSize = true, search = true, searchKey = prefix + SEARCH }: ListAddressOptions): string[] {
  const keys = [...Object.keys(params), SORT, DIRECTION, PAGE, ...(pageSize ? [PAGE_SIZE] : [])].map((key) => prefix + key);
  return search ? [searchKey, ...keys] : keys;
}

/** The address with current parameters; the same object when there was nothing to rename. */
export function upgradeListAddress(address: URLSearchParams, { upgrade }: Pick<ListAddressOptions, 'upgrade'>): URLSearchParams {
  if (!upgrade) return address;
  const current = new URLSearchParams(address);
  upgrade(current);
  return current.toString() === address.toString() ? address : current;
}

/** The part of an address that belongs to the list. */
export function pickListAddress(address: URLSearchParams, params: object, options: ListAddressOptions = {}): string {
  const own = new URLSearchParams();
  for (const key of listAddressKeys(params, options)) {
    for (const value of address.getAll(key)) own.append(key, value);
  }
  return own.toString();
}

/** The state an address describes. What it leaves out, or states wrongly, comes from `baseline`. */
export function readListAddress<V extends object>(
  given: URLSearchParams,
  params: ListParams<V>,
  baseline: ListState<V>,
  { prefix = '', pageSize = true, search = true, searchKey = prefix + SEARCH, upgrade }: ListAddressOptions = {},
): ListState<V> {
  const address = upgradeListAddress(given, { upgrade });
  const values = { ...baseline.values };
  for (const key of Object.keys(params) as Array<keyof V & string>) {
    const raw = address.getAll(prefix + key);
    const parsed = raw.length > 0 ? params[key].parse(raw) : undefined;
    if (parsed !== undefined) values[key] = parsed;
  }
  const positive = (key: string, fallback: number) => {
    const value = Number(address.get(prefix + key));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  };
  const by = address.get(prefix + SORT);
  const direction = address.get(prefix + DIRECTION) === 'desc' ? 'desc' : 'asc';
  return {
    search: (search ? address.get(searchKey) : null) ?? baseline.search,
    values,
    sort: by ? { by, direction } : baseline.sort,
    page: positive(PAGE, 1),
    pageSize: pageSize ? positive(PAGE_SIZE, baseline.pageSize) : baseline.pageSize,
  };
}

/** `address` with the list's own parameters replaced by what `state` changes in `baseline`. */
export function writeListAddress<V extends object>(
  address: URLSearchParams,
  params: ListParams<V>,
  state: ListState<V>,
  baseline: ListState<V>,
  options: ListAddressOptions = {},
): URLSearchParams {
  const { prefix = '', pageSize = true, search = true, searchKey = prefix + SEARCH } = options;
  const next = new URLSearchParams(address);
  for (const key of listAddressKeys(params, options)) next.delete(key);

  if (search && state.search !== baseline.search) next.set(searchKey, state.search);
  for (const key of Object.keys(params) as Array<keyof V & string>) {
    if (sameListValue(params[key], state.values[key], baseline.values[key])) continue;
    for (const value of params[key].serialize(state.values[key])) next.append(prefix + key, value);
  }
  if (state.sort && (state.sort.by !== baseline.sort?.by || state.sort.direction !== baseline.sort.direction)) {
    next.set(prefix + SORT, state.sort.by);
    next.set(prefix + DIRECTION, state.sort.direction);
  }
  if (state.page > 1) next.set(prefix + PAGE, String(state.page));
  if (pageSize && state.pageSize !== baseline.pageSize) next.set(prefix + PAGE_SIZE, String(state.pageSize));
  return next;
}

/** The `searchParams` of a server page as an address. */
export function toListAddress(searchParams: Record<string, string | string[] | undefined>): URLSearchParams {
  return new URLSearchParams(
    Object.entries(searchParams).flatMap(([key, value]) => [value ?? []].flat().map((text) => [key, text])),
  );
}
