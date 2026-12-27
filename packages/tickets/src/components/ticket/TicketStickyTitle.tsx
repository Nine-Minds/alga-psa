'use client';

import React from 'react';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';

/**
 * The page's one `<h1>`, in the sticky row between the ticket's links and the actions. It shows once
 * the title in the card has scrolled away. It asks for no width of its own: it takes what the row has
 * left, is cut with an ellipsis, and under 8rem stays hidden. It is always in the row, so the row
 * keeps its height and its layout, and a screen reader finds the heading at any time.
 */
export function TicketStickyTitle({ title, visible }: { title: string; visible: boolean }) {
  return (
    // The negative margin and the padding cancel out: an empty title costs the row no gap.
    <div className="@container -ml-3 min-w-0 flex-1 pl-3">
      <Tooltip content={title} className="max-w-md break-words">
        <h1
          className={`pointer-events-none truncate text-lg font-bold opacity-0 transition-opacity duration-200 ${
            visible ? '@[8rem]:pointer-events-auto @[8rem]:opacity-100' : ''
          }`}
        >
          {title}
        </h1>
      </Tooltip>
    </div>
  );
}
