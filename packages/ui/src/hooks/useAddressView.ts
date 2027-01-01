'use client';

import { useCallback, useState } from 'react';
import { useSearchParams } from 'next/navigation';

/**
 * Which of its views a screen shows, e.g. staff or client portal users, kept in the page address
 * next to the filters of `useListController`. A filter often belongs to one view, so an address
 * with the filter alone would open the wrong list. The first view is the one without a parameter.
 */
export function useAddressView<const V extends string>(
  param: string,
  views: readonly [V, ...V[]],
): [view: V, showView: (view: V) => void] {
  const asked = useSearchParams()?.get(param);
  const addressed = views.find((view) => view === asked) ?? views[0];
  const [view, setView] = useState(addressed);

  // A link from this page to another of its views. That view opens with its own filters clear.
  const [followed, setFollowed] = useState(addressed);
  if (followed !== addressed) {
    setFollowed(addressed);
    setView(addressed);
  }

  const home = views[0];
  const showView = useCallback((next: V) => {
    setView(next);
    const params = new URLSearchParams(window.location.search);
    if (next === home) params.delete(param);
    else params.set(param, next);
    const query = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  }, [home, param]);

  return [view, showView];
}
