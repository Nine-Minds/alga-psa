import React from 'react';
import { MENU_MUTED } from './listViewMenuClasses';

/** Heading of a part of `ListViewMenu`, with room for a control at its right. */
export function ListViewMenuHeading({ children, end }: { children: React.ReactNode; end?: React.ReactNode }) {
  return (
    <div className="flex min-h-control flex-wrap items-center justify-between gap-x-toolbar px-inset-x pt-fact">
      <span className={`text-xs font-semibold uppercase tracking-wide ${MENU_MUTED}`}>{children}</span>
      {end}
    </div>
  );
}
