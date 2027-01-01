'use client';

import React from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { cn } from '../lib/utils';
import { useTranslation } from '../lib/i18n/client';
import { Button } from './Button';
import { Tooltip } from './Tooltip';

/** A header cell narrower than this has no room for its label beside the button. */
export const MIN_LABELLED_HEADER_WIDTH = 104;

export interface HiddenColumnsToggleProps {
  id: string;
  /** How many columns do not fit, also while all of them are shown. The button is there only above 0. */
  hiddenCount: number;
  showAll: boolean;
  onShowAllChange: (showAll: boolean) => void;
  /** Height and fill of the slot, for a header row that differs from the one of `DataTable`. */
  className?: string;
  style?: React.CSSProperties;
}

/**
 * The hidden-columns button ("+6 →") at the right end of a table's header row. Render it beside
 * the element that scrolls sideways, in a `relative isolate` parent whose top is the header row.
 * The last header cell keeps `pr-14` free for it, or hides its label under MIN_LABELLED_HEADER_WIDTH.
 */
export function HiddenColumnsToggle({
  id,
  hiddenCount,
  showAll,
  onShowAllChange,
  className,
  style,
}: HiddenColumnsToggleProps) {
  const { t } = useTranslation('common');
  const isShown = hiddenCount > 0;
  const status = !isShown
    ? ''
    : showAll
      ? t('dataTable.showingAllColumns', 'Showing all columns; scroll horizontally to see them.')
      : t('dataTable.columnsHidden', {
        count: hiddenCount,
        defaultValue: hiddenCount === 1
          ? '{{count}} column hidden.'
          : '{{count}} columns hidden.',
      });
  const label = `${status} ${showAll
    ? t('dataTable.showLess', 'Show less')
    : t('dataTable.showAll', 'Show all')}`;
  const Arrow = showAll ? ArrowLeft : ArrowRight;

  return (
    <>
      <div role="status" aria-live="polite" className="sr-only">{status}</div>
      {isShown && (
        // One pixel shorter than the header row, so the line under the row stays whole.
        // z-30: above the header cells a screen pins (z-20).
        <div
          className={cn(
            'absolute right-0 top-0 z-30 flex h-[calc(2rem-1px)] w-14 items-center justify-center bg-[rgb(var(--color-table-row-alt))]',
            className
          )}
          style={style}
        >
          <Tooltip content={label}>
            <Button
              id={id}
              variant="soft"
              size="xs"
              label={label}
              aria-label={label}
              onClick={() => onShowAllChange(!showAll)}
            >
              {`${showAll ? '−' : '+'}${hiddenCount}`}
              <Arrow className="ml-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      )}
    </>
  );
}
