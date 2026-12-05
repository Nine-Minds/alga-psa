'use client';

import { useEffect, useSyncExternalStore } from 'react';

/**
 * A page-supplied last breadcrumb item for state the route table cannot name (for example the record
 * open on a list page: "Co-managed archive > Emerald City"). The header appends it only while the
 * path it was set for is the current one, so a stale leaf can never leak onto another page.
 */
type Leaf = { pathname: string; name: string } | null;

let current: Leaf = null;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function usePageBreadcrumbLeaf(pathname: string | null | undefined): string | null {
  const leaf = useSyncExternalStore(subscribe, () => current, () => null);
  return leaf && pathname && leaf.pathname === pathname ? leaf.name : null;
}

/** Set the leaf for `pathname` while `name` is non-empty; cleared on change or unmount. */
export function useSetPageBreadcrumbLeaf(pathname: string | null | undefined, name: string | null | undefined): void {
  useEffect(() => {
    if (!pathname || !name) return;
    const leaf = { pathname, name };
    current = leaf; emit();
    return () => { if (current === leaf) { current = null; emit(); } };
  }, [pathname, name]);
}
