/**
 * The Assets list puts its state into the link to a record as `returnFilters`, encoded twice
 * (see `recordHref` in `useListController`). Next hands a page the value decoded once, and
 * `searchParams.get('returnFilters')` on the client does the same; `BackNav` decodes it again into
 * list parameters. The helpers here take that once-decoded value.
 */

/** `href` with the list's `returnFilters` carried on, encoded once more so it stays double-encoded. */
export function withReturnFilters(href: string, returnFilters?: string | null): string {
  if (!returnFilters) return href;
  return `${href}${href.includes('?') ? '&' : '?'}returnFilters=${encodeURIComponent(returnFilters)}`;
}

/** The Assets list as the user left it; the plain list when there is nothing to restore. */
export function assetListHref(returnFilters?: string | null): string {
  if (!returnFilters) return '/msp/assets';
  let query: string;
  try {
    query = decodeURIComponent(returnFilters);
  } catch {
    return '/msp/assets';
  }
  return query ? `/msp/assets?${query}` : '/msp/assets';
}
