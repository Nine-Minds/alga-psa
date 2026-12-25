import React from 'react';
import { Skeleton } from './Skeleton';

/**
 * The measures of the side menu, shared by the MSP app and the client portal so that the
 * two can't drift apart. Rules in docs/ui/design_guidelines.md ("Side menus").
 *
 * This is a .tsx file because Tailwind only scans .tsx in this package.
 */

const entryBox = (open: boolean) =>
  open
    ? 'flex items-center h-nav-item px-2 mx-2'
    : 'flex items-center justify-center h-nav-item w-10 mx-auto';

export const sideMenu = {
  width: (open: boolean) => (open ? 'w-64' : 'w-16'),
  /** As tall as the top bar without its border. */
  brandRow: 'flex-none h-[calc(var(--ui-topbar-height)-1px)] px-4 flex items-center space-x-2',
  wideLogo: 'h-[calc(var(--ui-topbar-height)-9px)] w-auto max-w-full object-contain object-left',
  /** Between the block above the entries and the entries. */
  navTop: 'mt-1',
  nav: 'flex-grow min-h-0 overflow-y-auto overscroll-contain sidebar-nav',
  /**
   * The top margin keeps the entries of an untitled section in step with the ones before it. Under a
   * section label or divider it collapses into that margin.
   */
  section: 'px-2 mt-1 first:mt-0',
  sectionLabel: (first: boolean) =>
    `text-xs uppercase tracking-wide text-sidebar-text/60 px-2 mb-2 ${first ? 'mt-0' : 'mt-6'}`,
  /** Stands in for the section label in the collapsed menu. */
  sectionDivider: (first: boolean) => `h-px bg-sidebar-text/20 ${first ? 'mt-0 mb-3' : 'my-3'}`,
  list: 'space-y-1',
  entry: (open: boolean) =>
    `${entryBox(open)} ${open ? 'rounded' : 'rounded-md'} hover:bg-sidebar-hover`,
  /** The gap between an entry's icon and its label; collapsed there is no label. */
  iconGap: (open: boolean) => (open ? 'mr-2' : ''),
  /** Entries that stand at the end of the menu: holds a `section`, one entry gap under the scrolling list. */
  bottom: 'mt-auto pt-1',
  footer: 'py-3 border-t border-sidebar-text/20',
  /** For text in the footer. An entry brings its own side margin. */
  footerText: 'px-4',
  collapseToggle: 'absolute -right-3 top-[calc(var(--ui-topbar-height)-13px)] z-10',
} as const;

/** Entries that are still loading, in the same box as the real ones. */
export function SideMenuSkeleton({ open, count }: { open: boolean; count: number }) {
  return (
    <ul className={sideMenu.list}>
      {Array.from({ length: count }, (_, i) => (
        <li key={i} className={entryBox(open)} data-automation-id="side-menu-skeleton-row">
          <Skeleton className={`h-5 w-5 flex-shrink-0 ${sideMenu.iconGap(open)}`} />
          {open && <Skeleton className="h-4 w-24" />}
        </li>
      ))}
    </ul>
  );
}
