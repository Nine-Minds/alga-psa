'use client';

import { useLayoutEffect, useSyncExternalStore } from 'react';
import { useInsideDialog } from './ModalityContext';

/**
 * How an open page names itself in the top bar's breadcrumb. The top bar and the page sit in
 * different branches of the layout, so the name travels through this small store.
 *
 * `record` is the open record's name, and always becomes the last crumb. `title` is the page's own
 * heading, which the top bar uses only where the menu does not already name the page.
 */
export interface PageCrumb {
  record?: string | null;
  title?: string | null;
}

let published: readonly PageCrumb[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly PageCrumb[]) {
  published = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const latest = (field: keyof PageCrumb) => published.findLast((crumb) => crumb[field])?.[field] ?? null;
const latestRecord = () => latest('record');
const latestTitle = () => latest('title');
const nothing = () => null;

function usePublishCrumb({ record, title }: PageCrumb) {
  // A drawer, quick view or dialog shows a record over a page; the trail belongs to that page.
  const insideOverlay = useInsideDialog();

  // A layout effect, so the name is replaced or cleared in the same paint as the page it belongs to.
  useLayoutEffect(() => {
    if (insideOverlay || (!record && !title)) return;
    const crumb = { record, title };
    publish([...published, crumb]);
    return () => publish(published.filter((other) => other !== crumb));
  }, [insideOverlay, record, title]);
}

/**
 * Names the open record in the top bar: "Home > Tickets > All Tickets > #TIC001047". Call it from a
 * record page that keeps its own header; a page with `PageHeader` passes `crumb` instead. Pass the
 * record's number or short name, or nothing while it loads.
 */
export function useRecordCrumb(label: string | null | undefined): void {
  usePublishCrumb({ record: label });
}

/** `PageHeader`'s client child: lets a server-rendered header hand its title to the top bar. */
export function PageHeaderCrumb(props: PageCrumb) {
  usePublishCrumb(props);
  return null;
}

/** What the open page published, for the top bar. */
export function usePageCrumb(): PageCrumb {
  const record = useSyncExternalStore(subscribe, latestRecord, nothing);
  const title = useSyncExternalStore(subscribe, latestTitle, nothing);
  return { record, title };
}
