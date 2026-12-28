'use client';

import { useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';
import { useInsideDialog } from './ModalityContext';

/**
 * How an open page names itself in the top bar's breadcrumb. The top bar and the page sit in
 * different branches of the layout, so the name travels through this small store.
 *
 * `record` is the open record's name, and always becomes the last crumb. `title` is the page's own
 * heading, which the top bar uses only where the menu does not already name the page. `tab` is the
 * open tab, the last crumb while no record is open.
 */
export interface PageCrumb {
  record?: string | null;
  /** The menu link of the list `record` belongs to, when the page's address names another list. */
  under?: string | null;
  title?: string | null;
  tab?: string | null;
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
const latestUnder = () => published.findLast((crumb) => crumb.record)?.under ?? null;
const latestTitle = () => latest('title');
const latestTab = () => latest('tab');
const nothing = () => null;

function usePublishCrumb({ record, under, title, tab }: PageCrumb) {
  // A drawer, quick view or dialog shows a record over a page; the trail belongs to that page.
  const insideOverlay = useInsideDialog();

  // A layout effect, so the name is replaced or cleared in the same paint as the page it belongs to.
  useLayoutEffect(() => {
    if (insideOverlay || (!record && !title && !tab)) return;
    const crumb = { record, under, title, tab };
    publish([...published, crumb]);
    return () => publish(published.filter((other) => other !== crumb));
  }, [insideOverlay, record, under, title, tab]);
}

/**
 * Names the open record in the top bar: "Home > Tickets > All tickets > #TIC001047". Call it from a
 * record page that keeps its own header; a page with `PageHeader` passes `crumb` instead. Pass the
 * record's number or short name, or nothing while it loads. `under` is the menu link of the record's
 * list, for a record that opens on another list's address.
 */
export function useRecordCrumb(label: string | null | undefined, { under }: Pick<PageCrumb, 'under'> = {}): void {
  usePublishCrumb({ record: label, under });
}

/**
 * Names the open tab in the top bar: "Home > Settings > Security > Sessions". Only for a tab kept in
 * the page's address, so that a reload or a shared link opens the same tab. Only plain text is shown.
 */
export function useTabCrumb(label: ReactNode): void {
  usePublishCrumb({ tab: typeof label === 'string' ? label : null });
}

/** `useTabCrumb` for a page that returns early while it loads, before it knows its tabs. */
export function TabCrumb({ label }: { label: ReactNode }) {
  useTabCrumb(label);
  return null;
}

/** `PageHeader`'s client child: lets a server-rendered header hand its title to the top bar. */
export function PageHeaderCrumb(props: PageCrumb) {
  usePublishCrumb(props);
  return null;
}

/** What the open page published, for the top bar. */
export function usePageCrumb(): PageCrumb {
  const record = useSyncExternalStore(subscribe, latestRecord, nothing);
  const under = useSyncExternalStore(subscribe, latestUnder, nothing);
  const title = useSyncExternalStore(subscribe, latestTitle, nothing);
  const tab = useSyncExternalStore(subscribe, latestTab, nothing);
  return { record, under, title, tab };
}
