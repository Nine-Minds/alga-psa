'use client';

import React, { useCallback, useLayoutEffect, useRef } from 'react';
import BackNav, { type BackToKey } from './BackNav';
import { cn } from '../lib/utils';

export interface ListDetailLayoutProps {
  /** Root element id; children get `${id}-list`, `${id}-detail` and `${id}-back`. */
  id: string;
  list: React.ReactNode;
  /** null/undefined means nothing is selected: only the list renders. */
  detail?: React.ReactNode | null;
  /** Stacked-mode Back control; callers normally pass the same handler as their Close. */
  onBack: () => void;
  backTo: BackToKey;
  className?: string;
}

/**
 * List/detail layout driven by the width of its own container (not the viewport).
 *
 * - Container >= 56rem: list and detail side by side.
 * - Narrower: the detail replaces the list (the list stays mounted, hidden with
 *   display:none) and the back control appears at the start of the detail.
 *
 * Pure CSS; the `@[56rem]` breakpoint below is the single place it is defined.
 */
export function ListDetailLayout({ id, list, detail, onBack, backTo, className }: ListDetailLayoutProps) {
  const hasDetail = detail !== null && detail !== undefined && detail !== false;
  const listRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const returnFocusToList = useRef(false);
  const hadDetail = useRef(false);

  // Focus handling for stacked mode only. Back is visible (offsetParent !== null)
  // exactly when the layout is stacked, so no width measurement is needed.
  useLayoutEffect(() => {
    if (hasDetail && !hadDetail.current) {
      const back = backRef.current;
      if (back && back.offsetParent !== null) {
        back.focus();
      }
    } else if (!hasDetail && hadDetail.current && returnFocusToList.current) {
      listRef.current?.focus();
    }
    if (!hasDetail) {
      returnFocusToList.current = false;
    }
    hadDetail.current = hasDetail;
  }, [hasDetail]);

  const handleBack = useCallback(() => {
    returnFocusToList.current = true;
    onBack();
  }, [onBack]);

  return (
    <div id={id} className={cn('@container h-full min-h-0 min-w-0', className)}>
      <div className="flex h-full min-h-0 gap-block">
        <div
          id={`${id}-list`}
          ref={listRef}
          tabIndex={-1}
          className={cn(
            'min-h-0 min-w-0 flex-1 flex-col outline-none',
            hasDetail ? 'hidden @[56rem]:flex' : 'flex'
          )}
        >
          {list}
        </div>
        {hasDetail && (
          <div
            id={`${id}-detail`}
            className="flex min-h-0 min-w-0 flex-1 gap-3 @[56rem]:w-[clamp(22.5rem,38%,30rem)] @[56rem]:flex-none"
          >
            <BackNav
              id={`${id}-back`}
              ref={backRef}
              onBack={handleBack}
              backTo={backTo}
              className="@[56rem]:hidden"
            />
            <div className="min-h-0 min-w-0 flex-1 space-y-block overflow-y-auto">{detail}</div>
          </div>
        )}
      </div>
    </div>
  );
}

export default ListDetailLayout;
