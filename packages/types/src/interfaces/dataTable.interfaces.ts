import { HTMLAttributes, ReactNode } from 'react';

/**
 * What a table column holds. The kind sets how narrow and how wide the column may get and
 * whether it takes spare room (COLUMN_KINDS in @alga-psa/ui, docs/ui/design_guidelines.md).
 */
export type ColumnKind =
  | 'selection'
  | 'actions'
  | 'name'
  | 'longText'
  | 'text'
  | 'identifier'
  | 'person'
  | 'status'
  | 'date'
  | 'number'
  | 'tags'
  | 'control';

export interface BaseColumnDefinition<T> {
  title: string | ReactNode;
  dataIndex: string | string[];
  /**
   * Column id; defaults to the dataIndex (joined with '_'). Must be unique per table — set it
   * when two columns read the same field (e.g. an actions column keyed by the row id).
   */
  id?: string;
  /**
   * What the column holds. The table measures the content and keeps the width inside the
   * limits of the kind. Declare it on every column (lint: ui-table-column-kind); the guess for
   * a column without one is only a fallback.
   */
  kind?: ColumnKind;
  /**
   * Width in px or rem; wins over the kind. Only for row buttons that need more than the kind
   * gives, with the reason beside it. No percent (lint: ui-table-column-percent).
   */
  width?: string;
  /**
   * Narrowest width (px or rem) the table may give this column when space is short, in place
   * of the kind's own. A column that declares one shrinks toward it before any column is hidden.
   */
  minWidth?: string;
  /**
   * Which columns stay when the table is too narrow for all of them.
   * `'always'`: never hidden (row actions, selection, the column that names the record).
   * A number: place in the keep order; 1 stays longest, the highest number leaves first.
   * Unset: leaves before every numbered column, rightmost first. A selection column, the
   * first data column and a trailing actions column are kept without a mark.
   */
  keep?: 'always' | number;
  /** Optional class for header th */
  headerClassName?: string;
  /** Optional class for body td */
  cellClassName?: string;
  /** Whether this column is sortable (default: true) */
  sortable?: boolean;
}

export interface RenderColumnDefinition<T, V> extends BaseColumnDefinition<T> {
  render: (value: V, record: T, index: number) => ReactNode;
}

export interface SimpleColumnDefinition<T> extends BaseColumnDefinition<T> {
  render?: never;
}

export type ColumnDefinition<T> = SimpleColumnDefinition<T> | RenderColumnDefinition<T, any>;

export interface EditableConfig {
  editing: boolean;
  onEdit?: (value: string) => void;
}

export interface DataTableProps<T> {
  data: T[];
  columns: ColumnDefinition<T>[];
  pagination?: boolean;
  onRowClick?: (record: T) => void;
  /**
   * The page, held by the caller (server paging). Leave it out and the table owns page and size:
   * it goes to page 1 on a size or sort change and never stays past the last row.
   */
  currentPage?: number;
  onPageChange?: (page: number) => void;
  pageSize?: number;
  /** A table that owns its page goes to page 1 when this changes, e.g. the filter of the rows. */
  resetPageKey?: string | number;
  totalItems?: number;
  editableConfig?: EditableConfig;
  /** Custom class name for table rows */
  rowClassName?: (record: T) => string;
  /**
   * Extra attributes spread onto each row's `<tr>` — drag handlers for a
   * reorderable table, for instance. The table keeps its own `className` and
   * row click handler; use `rowClassName` for classes.
   */
  rowProps?: (record: T, index: number) => Omit<HTMLAttributes<HTMLTableRowElement>, 'className' | 'onClick'>;
  /** Callback invoked when the set of visible rows (current page) changes */
  onVisibleRowsChange?: (rows: T[]) => void;
  /** Initial sorting configuration */
  initialSorting?: { id: string; desc: boolean }[];
  /** Enable manual (server-side) sorting */
  manualSorting?: boolean;
  /** Current sort column identifier for server-side sorting */
  sortBy?: string;
  /** Current sort direction for server-side sorting */
  sortDirection?: 'asc' | 'desc';
  /**
   * Callback invoked when sort configuration changes. With `manualSorting` the
   * caller owns the sort; without it the table sorts itself and this only reports.
   */
  onSortChange?: (sortBy: string, sortDirection: 'asc' | 'desc') => void;
  /**
   * Controlled column widths in px, keyed by column id. When provided it wins
   * over the widths the table remembers per `id` in localStorage (which still
   * record the last-used widths). Omit it to leave widths to the table.
   */
  columnSizing?: Record<string, number>;
  /** Reports every column width change, controlled or not. */
  onColumnSizingChange?: (columnSizing: Record<string, number>) => void;
  /** Controlled state of the hidden-columns button ("Show all"). Wins over the saved per-id value while passed. */
  showAllColumns?: boolean;
  /** Called when the user clicks the hidden-columns button in the header row. */
  onShowAllColumnsChange?: (showAll: boolean) => void;
  /**
   * Controlled column visibility by column id. `false` removes the column
   * before the auto-fit runs; columns absent from the map stay visible.
   */
  columnVisibility?: Record<string, boolean>;
  /**
   * Controlled column order by column id. Sparse: listed columns come first in
   * the given order, unlisted ones follow in their `columns` order.
   */
  columnOrder?: string[];
  /**
   * True while cells of the first rows still wait for data of their own (tags, a sync state).
   * Column widths are measured from the content once; this says when the content is there.
   */
  cellsLoading?: boolean;
  /** Callback invoked when items per page changes */
  onItemsPerPageChange?: (itemsPerPage: number) => void;
  /**
   * Options for items per page dropdown.
   * Defaults to [10, 25, 50, 100] for list/table views if not provided.
   * Use custom options for grid views (e.g., [9, 18, 27, 36]) or special cases.
   */
  itemsPerPageOptions?: Array<{ value: string; label: string }>;
  /**
   * Render detail beneath a row, in a cell spanning the full width.
   *
   * Return `null` for rows with nothing to show — which is the normal case, since
   * expansion is usually driven by a selection the caller holds. The table does
   * not own the open/closed state: whatever decides which row is expanded
   * (a toggle button in a cell, a route param, a fetch that has resolved) already
   * lives with the caller, and duplicating it here would mean two sources of
   * truth for one piece of UI state.
   */
  expandedRowRender?: (record: T, index: number) => ReactNode;
}
