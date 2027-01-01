'use client';

import { useEffect, useRef, useState } from 'react';
import { getContactsListPage } from '@alga-psa/clients/actions';
import type { ContactListPage, ContactListQuery } from '../lib/contactListQuery';

const MAX_CACHED_PAGES = 12;

export function useContactsListPage(
  initial: { query: ContactListQuery; page: ContactListPage } | undefined,
  query: ContactListQuery,
  refreshKey: number,
) {
  const [result, setResult] = useState<ContactListPage | undefined>(() => initial?.page);
  // The query `result` answers. The server clamps a page past the end to the last page, so callers compare
  // result.page with the page they asked for only once the result is for their current query.
  const [resultKey, setResultKey] = useState<string | undefined>(() => initial && JSON.stringify(initial.query));
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const cache = useRef(new Map<string, ContactListPage>());
  const generation = useRef(refreshKey);
  const seed = useRef(initial);
  const key = JSON.stringify(query);

  useEffect(() => {
    if (!seed.current) return;
    if (generation.current !== refreshKey) {
      cache.current.clear();
      generation.current = refreshKey;
    } else if (refreshKey === 0 && key === JSON.stringify(seed.current.query) && cache.current.size === 0) {
      cache.current.set(key, seed.current.page);
    }

    const cached = cache.current.get(key);
    if (cached) {
      setResult(cached);
      setResultKey(key);
      setLoading(false);
      setLoadError(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    void getContactsListPage(JSON.parse(key) as ContactListQuery).then((response) => {
      if (cancelled) return;
      if (cache.current.size >= MAX_CACHED_PAGES) {
        const oldest = cache.current.keys().next();
        if (!oldest.done) cache.current.delete(oldest.value);
      }
      cache.current.set(key, response);
      const requested = JSON.parse(key) as ContactListQuery;
      if (response.page !== requested.page) {
        cache.current.set(JSON.stringify({ ...requested, page: response.page }), response);
      }
      setResult(response);
      setResultKey(key);
    }).catch((error) => {
      if (cancelled) return;
      console.error('Error loading Contacts page:', error);
      setLoadError(true);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [key, refreshKey]);

  return { result, current: resultKey === key, loading, loadError };
}
