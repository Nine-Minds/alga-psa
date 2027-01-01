import React from 'react';
import { MENU_MUTED } from './listViewMenuClasses';

/** Heading of a part of `ListViewMenu`, with room for a control at its right. */
export function ListViewMenuHeading({ children, end }: { children: React.ReactNode; end?: React.ReactNode }) {
  return (
    <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-2 px-3 pt-1">
      <span className={`text-xs font-semibold uppercase tracking-wide ${MENU_MUTED}`}>{children}</span>
      {end}
    </div>
  );
}
