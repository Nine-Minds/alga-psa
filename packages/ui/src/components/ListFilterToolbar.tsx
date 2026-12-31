'use client';

import * as React from 'react';
import { useClientPickerSearch } from '../context/ClientPickerSearchContext';
import { useClientNames } from '../hooks/useClientNames';
import type { ListToolbarController } from '../hooks/useListController';
import { useFormatters, useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';
import { LIST_SEARCH_MIN_WIDTH, LIST_SEARCH_WIDTH, listFiltersFit, listFiltersWidth } from './listFilterFit';
import { ListFilterCell, ListFilterWidth, type BoundListFilter } from './ListFilters';
import {
  ListFilterChips,
  type ListFilterChip,
  ListFilterPanel,
  ListFilterRow,
  ListToolbarFiltersToggle,
  ListToolbarResetButton,
  ListToolbarRow,
  ListToolbarSearchInput,
  type ListFilterDensity,
} from './ListToolbar';

/**
 * The filter row of a list: search, filters, Reset and the view controls. It measures itself: while
 * every filter fits on the line all of them stand in it, otherwise all of them go behind the Filters
 * button, with a count on the button and a chip for each active one. The screen decides neither.
 * A filter that only a link sets has no control and always gets its chip.
 */
export function ListFilterToolbar({ controller, start, afterSearch, end, density, className }: {
  controller: ListToolbarController;
  /** Before search: select-all of a list of cards. */
  start?: React.ReactNode;
  /** Beside the search field: a button that uses its text, such as smart search. */
  afterSearch?: React.ReactNode;
  /** At the right edge: the controls that change the look of the list, not its rows. */
  end?: React.ReactNode;
  /** Only for a list with a density setting: the size of the filters and the gap between them. */
  density?: Pick<ListFilterDensity, 'filterGap' | 'filterControlClass'>;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const { formatDate } = useFormatters();
  const { searchClients } = useClientPickerSearch();
  const { id, search } = controller;
  const filters = controller.filters.filter(({ filter }) => !filter.linkOnly);
  const hasSearch = Boolean(search);
  const [open, setOpen] = React.useState(false);

  // Null until the first measurement, which happens before the browser paints.
  const [inRow, setInRow] = React.useState<boolean | null>(null);
  const placed = React.useRef({ inRow, rowWidth: 0 });
  const rowRef = React.useRef<HTMLDivElement>(null);
  const startRef = React.useRef<HTMLDivElement>(null);
  const afterSearchRef = React.useRef<HTMLDivElement>(null);
  const filtersRef = React.useRef<HTMLDivElement>(null);
  const resetRef = React.useRef<HTMLDivElement>(null);
  const endRef = React.useRef<HTMLDivElement>(null);

  const measure = React.useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    const rowWidth = row.clientWidth;
    const { inRow: before, rowWidth: widthBefore } = placed.current;
    // Something beside the filters grew, such as the number of selected rows: search gives way first.
    const searchGivesWay = before === true && rowWidth === widthBefore;
    const parts = {
      gap: parseFloat(getComputedStyle(row).columnGap) || 0,
      parts: [startRef, afterSearchRef, filtersRef, resetRef, endRef].map((part) => part.current?.offsetWidth ?? 0),
    };
    const fits = rowWidth === 0 ? before ?? true : listFiltersFit({
      ...parts,
      rowWidth,
      searchWidth: !hasSearch ? 0 : searchGivesWay ? LIST_SEARCH_MIN_WIDTH : LIST_SEARCH_WIDTH,
    });
    // A card that ends with its table keeps this much room for the row (useTableCard).
    if (rowWidth > 0) row.dataset.rowWidth = String(Math.ceil(listFiltersWidth({ ...parts, searchWidth: hasSearch ? LIST_SEARCH_WIDTH : 0 })));
    placed.current = { inRow: fits, rowWidth };
    setInRow(fits);
  }, [hasSearch]);

  React.useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const part of [rowRef, startRef, afterSearchRef, filtersRef, resetRef, endRef]) {
      if (part.current) observer.observe(part.current);
    }
    return () => observer.disconnect();
  }, [measure]);

  const behindButton = inRow === false && filters.length > 0;
  const active = behindButton ? filters.filter((filter) => filter.active) : [];
  const chips = [...active, ...controller.filters.filter(({ filter, active: isActive }) => filter.linkOnly && isActive)];
  const { clients } = useClientNames(chips.flatMap(({ filter, value }) => filter.clientIds?.(value) ?? []), searchClients);
  const text = { formatDate, clientName: (clientId: string) => clients[clientId]?.client_name ?? '' };
  const chipsOf = ({ id: filterId, filter, value, onChange, clear }: BoundListFilter): ListFilterChip[] => {
    const chip = (key: string, label: string, onRemove: () => void, removeId: string) =>
      ({ key, label, onRemove, removeId, removeLabel: t('listToolbar.removeFilter', { label, defaultValue: 'Remove filter: {{label}}' }) });
    if (!filter.chips) return [chip(filter.key, filter.chipText?.(value, text) ?? `${filter.name}: ${filter.valueText(value, text)}`, clear, `${filterId}-remove`)];
    return filter.chips(value, text).map(({ key, label, without }, index) =>
      chip(`${filter.key}:${key}`, label, () => onChange(without), `${filterId}-remove-${index + 1}`));
  };
  const cells = filters.map((filter) => <ListFilterCell key={filter.filter.key} {...filter} />);

  // A list that only links filter has chips and nothing to put in a row.
  const hasRow = hasSearch || filters.length > 0 || Boolean(start || afterSearch || end);

  return (
    <div className={cn('space-y-head', className)} data-list-toolbar={hasRow ? '' : undefined}>
      {hasRow && <ListToolbarRow ref={rowRef} data-filters-in-row={!behindButton} className={cn('relative', inRow !== false && 'flex-nowrap', inRow === null && 'overflow-hidden')}>
        <div ref={startRef} className="shrink-0 empty:hidden">{start}</div>
        {search && (
          <ListToolbarSearchInput
            id={`${id}-search`}
            className="w-full text-ellipsis text-sm"
            containerClassName={cn('list-filter-search flex-1 max-w-[460px]', behindButton ? 'min-w-[150px]' : 'min-w-[180px]')}
            placeholder={search.placeholder}
            aria-label={search.placeholder}
            value={search.draft}
            onChange={(event) => search.setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                if (search.enterApplies !== false) search.flush();
                search.onEnter?.(search.draft);
              } else if (event.key === 'Escape') {
                search.onEscape?.();
              }
            }}
          />
        )}
        <div ref={afterSearchRef} className="shrink-0 empty:hidden">{afterSearch}</div>
        {behindButton ? (
          <ListToolbarFiltersToggle
            id={`${id}-filters-toggle`}
            open={open}
            activeCount={active.length}
            label={t('listToolbar.filters', { defaultValue: 'Filters' })}
            onToggle={() => setOpen(!open)}
            aria-expanded={open}
            aria-controls={open ? `${id}-filters` : undefined}
          />
        ) : (
          // No control before it is known where it stands: some load their options once they are there.
          filters.length > 0 && <div className="min-h-control shrink-0">{inRow && <ListFilterRow density={density}>{cells}</ListFilterRow>}</div>
        )}
        {/* The filters are measured with Reset beside them. Behind the button it takes room only while it shows. */}
        <div ref={resetRef} className={cn('shrink-0', behindButton && !controller.isFiltered && 'absolute start-0 top-0')}>
          <ListToolbarResetButton
            id={`${id}-reset`}
            active={controller.isFiltered}
            label={t('actions.reset', { defaultValue: 'Reset' })}
            onClick={controller.reset}
          />
        </div>
        <div ref={endRef} className="ml-auto flex max-w-full shrink-0 flex-wrap items-center gap-toolbar empty:hidden">{end}</div>
        <div aria-hidden="true" className="invisible absolute start-0 top-0 h-0 max-w-full overflow-hidden">
          <div ref={filtersRef} className={cn('flex w-max', density?.filterGap ?? 'gap-toolbar')}>
            {filters.map(({ filter }) => <ListFilterWidth key={filter.key} filter={filter} />)}
          </div>
        </div>
      </ListToolbarRow>}

      <ListFilterChips chips={chips.flatMap(chipsOf)} />

      {behindButton && open && (
        <div id={`${id}-filters`}>
          <ListFilterPanel><ListFilterRow density={density}>{cells}</ListFilterRow></ListFilterPanel>
        </div>
      )}
    </div>
  );
}
