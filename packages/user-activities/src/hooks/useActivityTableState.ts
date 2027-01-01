'use client';

import { useState } from 'react';
import type { ListViewSort } from '@alga-psa/types';
import { useListColumns, type ListColumnsController } from '@alga-psa/list-views/hooks';
import { ACTIVITY_LIST_COLUMNS } from '../lib/activityListColumns';
import { DEFAULT_ACTIVITY_PAGE_SIZE, type ActivityListLiveState } from '../lib/activityListViewAdapter';

/** What a saved view keeps besides the filters. Without a view it lasts until the page is left. */
export interface ActivityTableState {
  /** None is the order of the page itself: priority, then due date. */
  sort: ListViewSort | undefined;
  setSort: (sort: ListViewSort | undefined) => void;
  pageSize: number;
  setPageSize: (pageSize: number) => void;
  /** Undefined while the table remembers its widths itself. */
  columnSizing: Record<string, number> | undefined;
  setColumnSizing: (sizing: Record<string, number> | undefined) => void;
  columns: ListColumnsController;
}

export function useActivityTableState(initial?: ActivityListLiveState): ActivityTableState {
  const [sort, setSort] = useState(initial?.sort);
  const [pageSize, setPageSize] = useState(initial?.pageSize ?? DEFAULT_ACTIVITY_PAGE_SIZE);
  const [columnSizing, setColumnSizing] = useState(initial?.columnSizing);
  const columns = useListColumns(ACTIVITY_LIST_COLUMNS, initial);
  return { sort, setSort, pageSize, setPageSize, columnSizing, setColumnSizing, columns };
}
