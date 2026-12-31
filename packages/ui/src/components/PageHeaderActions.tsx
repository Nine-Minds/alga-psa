'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';

/** `undefined`: no scope around. `null`: a scope whose outlet is not mounted yet. */
const OutletContext = React.createContext<HTMLElement | null | undefined>(undefined);
const SetOutletContext = React.createContext<((node: HTMLElement | null) => void) | undefined>(undefined);

/**
 * For a page whose heading belongs to the page and whose buttons belong to the open tab. The page
 * wraps itself in the scope and passes `<PageHeaderActionsOutlet />` as the header's `actions`; the
 * tab renders `<PageHeaderActions>` anywhere inside.
 */
export function PageHeaderActionsScope({ children }: { children: React.ReactNode }) {
  const [outlet, setOutlet] = React.useState<HTMLElement | null>(null);
  return (
    <SetOutletContext.Provider value={setOutlet}>
      <OutletContext.Provider value={outlet}>{children}</OutletContext.Provider>
    </SetOutletContext.Provider>
  );
}

export function PageHeaderActionsOutlet() {
  return <div ref={React.useContext(SetOutletContext)} className="contents" />;
}

/** Shows its children in the page header of the scope around it; without a scope, where it stands. */
export function PageHeaderActions({ children }: { children: React.ReactNode }) {
  const outlet = React.useContext(OutletContext);
  if (outlet === undefined) return <div className="mb-page-head flex flex-wrap items-center justify-end gap-toolbar" data-action-row>{children}</div>;
  return outlet ? createPortal(children, outlet) : null;
}
