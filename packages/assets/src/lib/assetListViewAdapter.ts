import type { ListColumnCatalog, ListViewAdapter, ListViewSort } from '@alga-psa/types';
import {
  createTableListViewAdapter,
  type AssetListViewFilters,
  type TableListLiveState,
} from '@alga-psa/list-views';
import { ASSET_LIST_COLUMNS } from './assetListColumns';

/**
 * Named views for the Assets list: its filter chips, sort, page size, column
 * widths and columns (which ones show, in which order).
 */

export type AssetListLiveState = TableListLiveState<AssetListViewFilters>;

export const DEFAULT_ASSET_LIST_SORT: ListViewSort = { by: 'created_at', direction: 'desc' };

export function createAssetListViewAdapter(context: {
  defaultPageSize: number;
  /** The columns the list has now. Left out, every column a view can name. */
  columnCatalog?: ListColumnCatalog;
  /** Undefined while clients are loading: nothing is dropped. */
  knownClientIds?: ReadonlySet<string>;
}): ListViewAdapter<AssetListLiveState, AssetListViewFilters> {
  return createTableListViewAdapter<AssetListViewFilters>({
    listKey: 'assets',
    filterKeys: ['statuses', 'types', 'clientIds', 'agentStatuses', 'rmmManaged'],
    defaults: {
      filters: {},
      sort: DEFAULT_ASSET_LIST_SORT,
      pageSize: context.defaultPageSize,
    },
    columnCatalog: context.columnCatalog ?? ASSET_LIST_COLUMNS,
    sanitizeFilters: (filters, collector) => ({
      ...filters,
      clientIds: collector.keepList('clientIds', filters.clientIds, context.knownClientIds),
    }),
  });
}
