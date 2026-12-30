'use client'; // Added directive

import React, { useMemo, useRef, useEffect, useLayoutEffect, useState } from 'react';
import { useRegisterUIComponent } from '../ui-reflection/useRegisterUIComponent';
import { DataTableComponent, AutomationProps, TextComponent } from '../ui-reflection/types';
import { useRegisterChild } from '../ui-reflection/useRegisterChild';
import {
  useReactTable,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  getPaginationRowModel,
  flexRender,
  ColumnDef,
  ColumnSizingInfoState,
  ColumnSizingState,
  Row,
  SortingFn,
  SortingState,
} from '@tanstack/react-table';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { ColumnDefinition, DataTableProps } from '@alga-psa/types';
import {
  ColumnLayoutContext,
  MIN_COLUMN_WIDTH,
  computeColumnFit,
  getColumnId,
  getColumnKinds,
  getColumnLayout,
  getColumnSizeConfig,
  withUniqueColumnIds,
} from './dataTableColumnFit';
import { applyColumnVisibilityAndOrder } from './dataTableColumnState';
import { ReflectionContainer } from '../ui-reflection/ReflectionContainer';
import { cn } from '../lib/utils';
import Pagination from './Pagination';
import { Button } from './Button';
import { Tooltip } from './Tooltip';
import { useTranslation } from '../lib/i18n/client';
import { useDataTablePageSizePreference } from './DataTablePreferences';
import { usePersistedTableState } from './usePersistedTableState';
import { useColumnContentWidths } from './useColumnContentWidths';
import { useTableCard } from './useTableCard';
import '../styles/data-table.css';

// A header cell narrower than this has no room for its label beside the hidden-columns button.
const MIN_LABELLED_HEADER_WIDTH = 104;

const NOT_RESIZING: ColumnSizingInfoState = {
  columnSizingStart: [],
  deltaOffset: null,
  deltaPercentage: null,
  isResizingColumn: false,
  startOffset: null,
  startSize: null,
};

const DEFAULT_ITEMS_PER_PAGE_VALUES = ['10', '25', '50', '100'];

const isValidPageSizePreference = (
  value: unknown,
  options?: Array<{ value: string }>
): value is number => Number.isInteger(value) && (value as number) > 0 &&
  (options || DEFAULT_ITEMS_PER_PAGE_VALUES.map(value => ({ value })))
    .some(option => Number(option.value) === value);

// Helper function to get nested property value
const getNestedValue = (obj: unknown, path: string | string[]): unknown => {
  if (typeof obj !== 'object' || obj === null) {
    return undefined;
  }

  // If path is a string and doesn't contain dots, access directly
  if (typeof path === 'string' && !path.includes('.')) {
    return (obj as Record<string, unknown>)[path];
  }

  // For dot notation or array paths
  const keys = Array.isArray(path) ? path : path.split('.');
  return keys.reduce((acc: unknown, key: string) => {
    if (acc && typeof acc === 'object' && key in acc) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
};

const extractTextFromReactNode = (node: React.ReactNode): string => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }

  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }

  if (Array.isArray(node)) {
    return node.map(extractTextFromReactNode).filter(Boolean).join(' ');
  }

  if (React.isValidElement(node)) {
    const resultProps = node.props as { children?: React.ReactNode };
    return extractTextFromReactNode(resultProps.children);
  }

  return '';
};

// Helper function to extract display text from column render function
const getDisplayText = (columnDef: ColumnDefinition<any> | undefined, cellValue: unknown, rowData: any): string => {
  if (!columnDef || !columnDef.render) {
    // No custom render, use the raw value
    return typeof cellValue === 'string' ? cellValue : String(cellValue || '');
  }

  // For columns with render functions, simulate what the render would show
  const renderResult = columnDef.render(cellValue, rowData, 0);
  
  // If render returns a string, use it directly
  if (typeof renderResult === 'string') {
    return renderResult;
  }
  
  const renderedText = extractTextFromReactNode(renderResult);
  if (renderedText) {
    return renderedText;
  }
  
  // Fallback: use the original value with N/A handling
  if (cellValue === null || cellValue === undefined || cellValue === '') {
    return 'N/A';
  }
  
  return String(cellValue);
};

// The date shapes that actually reach this table: ISO dates/timestamps,
// plain M/D/YYYY, and month-name dates ('Jan 30, 2026', 'January 30 2026',
// 'Mon, Jan 30, 2026'), which is how most date columns here are formatted.
const MONTH_NAME =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?' +
  '|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAY_NAME =
  '(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?' +
  '|fri(?:day)?|sat(?:urday)?|sun(?:day)?)';
const DATE_LIKE_VALUE = new RegExp(
  [
    `^\\d{4}-\\d{2}-\\d{2}([T ]|$)`,
    `^\\d{1,2}\\/\\d{1,2}\\/\\d{4}\\b`,
    `^(?:${WEEKDAY_NAME},?\\s+)?${MONTH_NAME}\\.?\\s+\\d{1,2},?\\s+\\d{4}\\b`,
    `^\\d{1,2}\\s+${MONTH_NAME}\\.?,?\\s+\\d{4}\\b`,
  ].join('|'),
  'i',
);

// Custom case-insensitive sorting function for all columns
const caseInsensitiveSort: SortingFn<any> = (rowA, rowB, columnId) => {
  const a = rowA.getValue(columnId);
  const b = rowB.getValue(columnId);

  // Try to parse as dates - if both are valid dates, compare as timestamps.
  // Strings only qualify when they actually look like a date: V8 half-parses
  // plenty of ordinary text ('FTS-00049' becomes the year 2049, 'FTS-00050'
  // the year 1950), which gave text columns an order nobody asked for. The
  // gate has to stay wide enough for real formatted dates, or date columns
  // silently fall back to alphabetical ('Apr' before 'Jan').
  const parseDate = (val: unknown): Date | null => {
    if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
    if (typeof val === 'number') {
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof val === 'string' && DATE_LIKE_VALUE.test(val.trim())) {
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d;
    }
    return null;
  };
  const aDate = parseDate(a);
  const bDate = parseDate(b);

  if (aDate && !isNaN(aDate.getTime()) && bDate && !isNaN(bDate.getTime())) {
    return aDate.getTime() - bDate.getTime();
  }

  return String(a ?? '').toLowerCase().localeCompare(String(b ?? '').toLowerCase());
};

interface OverflowTooltipProps {
  text?: string;
  children: React.ReactNode;
  className?: string;
}

const isElementOverflowing = (element: HTMLElement): boolean => (
  element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1
);

const hasOverflow = (element: HTMLElement): boolean => {
  if (isElementOverflowing(element)) {
    return true;
  }

  // sr-only labels are clipped 1px boxes by design, not truncated content.
  return Array.from(element.querySelectorAll<HTMLElement>('*'))
    .some((child) => !child.closest('.sr-only') && isElementOverflowing(child));
};

const isEditableElement = (element: HTMLElement): boolean => (
  element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.isContentEditable
);

// Shows the custom Tooltip only when the content is actually truncated. The open state is
// controlled and vetoed in onOpenChange so overflow is measured lazily (on hover) — no tooltip
// is shown for content that fits.
const OverflowTooltip = ({ text, children, className }: OverflowTooltipProps) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    const element = contentRef.current;
    if (!text || !element) {
      return;
    }
    // A cell the user is typing in owns its surface: never cover the field.
    const active = document.activeElement as HTMLElement | null;
    if (active && element.contains(active) && isEditableElement(active)) {
      return;
    }
    if (hasOverflow(element)) {
      setOpen(true);
    }
  };

  // The wrapper is unconditional, even with nothing to show. Swapping between a
  // bare div and a Tooltip-wrapped one when the text appears or disappears is a
  // change of element type at that slot, so React remounts the cell's children:
  // an editable cell lost its input — and the caret with it — on the keystroke
  // that first gave the cell any text.
  return (
    <Tooltip content={text ?? ''} open={open} onOpenChange={handleOpenChange}>
      <div ref={contentRef} className={className}>
        {children}
      </div>
    </Tooltip>
  );
};

const OverflowTooltipSpan = ({ text, children, className }: OverflowTooltipProps) => {
  const contentRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    const element = contentRef.current;
    if (text && element && hasOverflow(element)) {
      setOpen(true);
    }
  };

  const content = (
    <span ref={contentRef} className={className}>
      {children}
    </span>
  );

  if (!text) {
    return content;
  }

  return (
    <Tooltip content={text} open={open} onOpenChange={handleOpenChange}>
      {content}
    </Tooltip>
  );
};

// Component to register table cell content with UI reflection system
interface ReflectedTableCellProps {
  id: string;
  content: string;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

const ReflectedTableCell = ({ 
  id, 
  content, 
  children, 
  className, 
  style 
}: ReflectedTableCellProps) => {
  // Register the cell with UI reflection system
  const updateCellMetadata = useRegisterChild<TextComponent>({
    id: id || '__skip_registration_cell',
    type: 'text',
    text: content
  });
  
  // Only update metadata when content changes
  useEffect(() => {
    if (updateCellMetadata && content) {
      updateCellMetadata({ text: content });
    }
  }, [content, updateCellMetadata]);
  
  const tooltipText = content && content !== 'N/A' ? content : undefined;

  return (
    <td
      className={className}
      style={style}
      data-automation-id={id}
    >
      <OverflowTooltip
        text={tooltipText}
        className="min-w-0 overflow-hidden whitespace-nowrap [&_.break-all]:![overflow-wrap:normal] [&_.break-all]:![word-break:normal] [&_.break-words]:![overflow-wrap:normal] [&_.flex-wrap]:!flex-nowrap [&_a]:block [&_a]:max-w-full [&_a]:overflow-hidden [&_a]:text-ellipsis [&_a]:!text-[rgb(var(--color-text-800))] [&_a]:!whitespace-nowrap [&_a]:![overflow-wrap:normal] [&_a]:![word-break:normal] [&_a:hover]:!text-[rgb(var(--color-primary-700))] [&_button]:max-w-full [&_button]:overflow-hidden [&_button]:text-ellipsis [&_button]:!whitespace-nowrap"
      >
        {children}
      </OverflowTooltip>
    </td>
  );
};

export interface ExtendedDataTableProps<T extends object> extends DataTableProps<T> {
  /** Unique identifier for UI reflection system */
  id?: string;
  /** False when totalItems is only a bounded lower bound. */
  totalItemsExact?: boolean;
  /** Whether the server has a continuation for the current page. */
  hasMorePages?: boolean;
  /** Set false for tables whose id is not a stable table identity. */
  persistPageSize?: boolean;
  /** Show the pager with its page-size choice also where sizes are not remembered (client portal). */
  showPageSizeChoice?: boolean;
}

export const DataTable = <T extends object>(props: ExtendedDataTableProps<T>): React.ReactElement => {
  const {
    id,
    data,
    columns: rawColumns,
    pagination = true,
    onRowClick,
    currentPage: controlledPage,
    onPageChange,
    pageSize = 10,
    resetPageKey,
    totalItems,
    totalItemsExact = true,
    hasMorePages,
    editableConfig,
    manualSorting = false,
    sortBy,
    sortDirection,
    onSortChange,
    rowClassName,
    rowProps,
    initialSorting,
    onVisibleRowsChange,
    onItemsPerPageChange,
    itemsPerPageOptions,
    expandedRowRender,
    cellsLoading = false,
    persistPageSize = true,
    showPageSizeChoice = false,
    columnSizing: controlledColumnSizing,
    onColumnSizingChange,
    showAllColumns: controlledShowAllColumns,
    onShowAllColumnsChange,
    columnVisibility,
    columnOrder,
  } = props;
  // Paging has two modes. Without `currentPage` the table owns the page and the size: the caller
  // passes rows and nothing else. With `currentPage` the caller owns them, as server paging needs.
  const ownsPage = controlledPage === undefined;
  const currentPage = controlledPage ?? 1;
  // Every downstream lookup (cells, sizing, sorting, visibility) is keyed by column id.
  const inputColumns = useMemo(() => withUniqueColumnIds(rawColumns), [rawColumns]);
  // Caller-controlled visibility and order are applied first, so everything
  // below (auto-fit, sizing, reflection) sees only the columns the caller wants.
  const columns = useMemo(
    () => applyColumnVisibilityAndOrder(inputColumns, columnVisibility, columnOrder),
    [inputColumns, columnVisibility, columnOrder]
  );
  const { t } = useTranslation('common');
  const defaultItemsPerPageOptions = useMemo(() => [
    { value: '10', label: t('pagination.itemsPerPageOption', { count: 10, defaultValue: '{{count}} items/page' }) },
    { value: '25', label: t('pagination.itemsPerPageOption', { count: 25, defaultValue: '{{count}} items/page' }) },
    { value: '50', label: t('pagination.itemsPerPageOption', { count: 50, defaultValue: '{{count}} items/page' }) },
    { value: '100', label: t('pagination.itemsPerPageOption', { count: 100, defaultValue: '{{count}} items/page' }) },
  ], [t]);
  const pageSizeOptions = useMemo(() => {
    const options = [...(itemsPerPageOptions || defaultItemsPerPageOptions)];
    if (!options.some(option => Number(option.value) === pageSize)) {
      options.push({
        value: String(pageSize),
        label: t('pagination.itemsPerPageOption', { count: pageSize, defaultValue: '{{count}} items/page' }),
      });
    }
    return options.sort((a, b) => Number(a.value) - Number(b.value));
  }, [itemsPerPageOptions, defaultItemsPerPageOptions, pageSize, t]);
  const safeData = useMemo(() => (Array.isArray(data) ? data : []), [data]);
  const generatedTableId = React.useId();
  // LEVERAGE: pattern datatable-page-size-state — callers with legacy per-table persistence opt out here to keep one source of truth.
  const supportsPageSizeChange = totalItems === undefined || !!onItemsPerPageChange;
  const pageSizePreference = useDataTablePageSizePreference(persistPageSize && supportsPageSizeChange ? id : undefined);
  const offersPageSize = !!onItemsPerPageChange || pageSizePreference.enabled || showPageSizeChoice;

  // Reference to the table container for measuring available width
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const pagingRef = useRef<HTMLDivElement>(null);
  const suppressNextHeaderSortClickRef = useRef(false);
  const suppressHeaderSortClickTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const suppressNextHeaderSortClick = () => {
    suppressNextHeaderSortClickRef.current = true;
    if (suppressHeaderSortClickTimeoutRef.current) {
      clearTimeout(suppressHeaderSortClickTimeoutRef.current);
    }
    suppressHeaderSortClickTimeoutRef.current = setTimeout(() => {
      suppressNextHeaderSortClickRef.current = false;
      suppressHeaderSortClickTimeoutRef.current = null;
    }, 500);
  };

  useEffect(() => () => {
    if (suppressHeaderSortClickTimeoutRef.current) {
      clearTimeout(suppressHeaderSortClickTimeoutRef.current);
    }
  }, []);
  
  // When true, every column renders and the table scrolls horizontally; otherwise only the
  // columns that fully fit the container are shown (no horizontal overflow).
  // Saved per table id (datatable-show-all-columns:<id>); may be controlled via props.
  // LEVERAGE: pattern datatable-persisted-view-state — column sizing below does the same
  // localStorage + controlled-mirror dance by hand (with column-id filtering); could share usePersistedTableState.
  const [showAllColumns, setShowAllColumns] = usePersistedTableState<boolean>(
    id ? `datatable-show-all-columns:${id}` : null,
    false,
    (raw) => raw === true,
    { controlled: controlledShowAllColumns, onChange: onShowAllColumnsChange }
  );
  // Every column the caller defined, hidden or not: a width remembered for a
  // column a view hides must survive until the column is shown again.
  const columnIds = useMemo(() => inputColumns.map(col => getColumnId(col)), [inputColumns]);

  // Duplicates are suffixed by withUniqueColumnIds, but those ids shift when columns are
  // reordered (and saved widths with them), so callers should still set a unique id.
  const declaredColumnIdsKey = rawColumns.map(col => getColumnId(col)).join('\u0000');
  useEffect(() => {
    if (process.env.NODE_ENV === 'production') return;
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const columnId of declaredColumnIdsKey.split('\u0000')) {
      if (seen.has(columnId)) duplicates.add(columnId);
      seen.add(columnId);
    }
    if (duplicates.size > 0) {
      console.warn(
        `DataTable${id ? ` "${id}"` : ''}: multiple columns share the same column id (dataIndex): ${[...duplicates].map((d) => `"${d}"`).join(', ')}. ` +
        'Give each column a unique id (or dataIndex).'
      );
    }
  }, [declaredColumnIdsKey, id]);
  // LEVERAGE: pattern datatable-persisted-view-state — see showAllColumns above
  const columnSizingStorageKey = id ? `datatable-column-sizing:${id}` : null;
  const [columnSizing, setColumnSizing] = useState<ColumnSizingState>({});
  const [hasLoadedColumnSizing, setHasLoadedColumnSizing] = useState(false);

  // Before paint, like the container width: remembered widths take part in the first fit.
  useLayoutEffect(() => {
    if (!columnSizingStorageKey || typeof window === 'undefined' || !window.localStorage?.getItem) {
      setColumnSizing({});
      setHasLoadedColumnSizing(true);
      return;
    }

    try {
      const stored = window.localStorage.getItem(columnSizingStorageKey);
      const parsed = stored ? JSON.parse(stored) as Record<string, unknown> : {};
      const validColumnIds = new Set(columnIds);
      const nextSizing = Object.fromEntries(
        Object.entries(parsed).filter(([key, value]) => validColumnIds.has(key) && typeof value === 'number' && Number.isFinite(value))
      ) as ColumnSizingState;
      setColumnSizing(nextSizing);
    } catch {
      setColumnSizing({});
    } finally {
      setHasLoadedColumnSizing(true);
    }
  }, [columnIds, columnSizingStorageKey]);

  useEffect(() => {
    if (!hasLoadedColumnSizing || !columnSizingStorageKey || typeof window === 'undefined' || !window.localStorage?.setItem) return;

    window.localStorage.setItem(columnSizingStorageKey, JSON.stringify(columnSizing));
  }, [columnSizing, columnSizingStorageKey, hasLoadedColumnSizing]);

  // Controlled widths win while they are given, and are mirrored into the
  // remembered state so that dropping back to uncontrolled keeps the last
  // widths on screen (and in localStorage) instead of jumping.
  useEffect(() => {
    if (controlledColumnSizing !== undefined) {
      setColumnSizing(controlledColumnSizing);
    }
  }, [controlledColumnSizing]);

  const effectiveColumnSizing: ColumnSizingState = controlledColumnSizing ?? columnSizing;
  const effectiveColumnSizingRef = useRef(effectiveColumnSizing);
  effectiveColumnSizingRef.current = effectiveColumnSizing;
  const onColumnSizingChangeRef = useRef(onColumnSizingChange);
  onColumnSizingChangeRef.current = onColumnSizingChange;

  const [columnSizingInfo, setColumnSizingInfo] = useState<ColumnSizingInfoState>(NOT_RESIZING);
  const columnSizingInfoRef = useRef(columnSizingInfo);
  const handleColumnSizingInfoChange = React.useCallback(
    (updater: ColumnSizingInfoState | ((old: ColumnSizingInfoState) => ColumnSizingInfoState)) => {
      const next = typeof updater === 'function' ? updater(columnSizingInfoRef.current) : updater;
      columnSizingInfoRef.current = next;
      setColumnSizingInfo(next);
    },
    []
  );

  const handleColumnSizingChange = React.useCallback(
    (updater: ColumnSizingState | ((old: ColumnSizingState) => ColumnSizingState)) => {
      const next = typeof updater === 'function' ? updater(effectiveColumnSizingRef.current) : updater;
      // Pressing a column edge without moving it is not a width the person chose.
      const { isResizingColumn, deltaOffset } = columnSizingInfoRef.current;
      if (isResizingColumn && !deltaOffset && !(isResizingColumn in effectiveColumnSizingRef.current)) return;
      effectiveColumnSizingRef.current = next;
      setColumnSizing(next);
      onColumnSizingChangeRef.current?.(next);
    },
    []
  );

  // LEVERAGE: friction datatable-client-paging — half-controlled paging: the table keeps its own
  // page/size state AND syncs from controlled props, and renders the items-per-page selector but
  // delegates the size change back to the parent. So every client-side consumer must re-derive
  // page/size state + a reset-to-page-1 handler just to use built-in pagination (see ~13 sites).
  const [{ pageIndex, pageSize: currentPageSize }, setPagination] = React.useState({
    pageIndex: currentPage - 1,
    pageSize,
  });

  // While a column edge is dragged the other columns stand still; the fit runs on release.
  const heldColumnSizingRef = useRef(effectiveColumnSizing);
  if (!columnSizingInfo.isResizingColumn) heldColumnSizingRef.current = effectiveColumnSizing;
  const heldColumnSizing = heldColumnSizingRef.current;

  const actionsTitle = t('common.actions', 'Actions');
  const actionTitles = useMemo(() => (actionsTitle ? [actionsTitle] : []), [actionsTitle]);
  const columnKinds = useMemo(() => getColumnKinds(columns, actionTitles), [columns, actionTitles]);

  // Before the fit: the page the table shows says how wide its paging row can get.
  const total = totalItems ?? safeData.length;
  const totalPages = Math.ceil(total / currentPageSize);
  const isResizingColumn = !!columnSizingInfo.isResizingColumn;
  // The room is read before paint, so the first thing on screen is already fitted.
  const { room, width: frameWidth, floor, surplus, read: readCard, endCard } = useTableCard({
    frameRef: tableContainerRef,
    pagingRef,
    pages: totalPages,
    missingDigits: 2 * String(total).length
      - String(pageIndex * currentPageSize + 1).length
      - String(Math.min((pageIndex + 1) * currentPageSize, total)).length,
    hold: isResizingColumn,
  });
  const columnLayout = useMemo<ColumnLayoutContext>(() => getColumnLayout(columns, room), [columns, room]);
  const { measured, measuring, remeasureColumn } = useColumnContentWidths({
    tableRef,
    id,
    columns,
    kinds: columnKinds,
    ready: room > 0,
    hasRows: safeData.length > 0,
    cellsLoading,
  });

  // Which columns fit the container and how wide each one is (see computeColumnFit for the
  // algorithm). Null until the table is measured, e.g. while it is rendered inside a hidden tab.
  // `showAllColumns` renders the columns that do not fit too, with horizontal scroll.
  const columnFit = useMemo(
    () => room && !measuring
      ? computeColumnFit(columns, room, columnLayout, {
        actionTitles,
        measured,
        remembered: heldColumnSizing,
        showAll: showAllColumns,
        floor: frameWidth,
      })
      : null,
    [columns, room, frameWidth, columnLayout, actionTitles, measuring, measured, heldColumnSizing, showAllColumns]
  );
  // The card ends with the table when both the table and the rows around it need less than there is.
  const cardWidth = columnFit ? Math.max(columnFit.neededWidth, floor) : room;
  const cardEnds = cardWidth < room;
  const visibleColumnIds = useMemo(
    () => columnFit?.visibleColumnIds ?? columns.map(col => getColumnId(col)),
    [columnFit, columns]
  );

  // The hidden-columns button stands in the header row, and only while columns do not fit.
  const hiddenColumnCount = columnFit?.hiddenCount ?? 0;
  const hasColumnsToggle = hiddenColumnCount > 0;
  const columnsStatus = !hasColumnsToggle
    ? ''
    : showAllColumns
      ? t('dataTable.showingAllColumns', 'Showing all columns; scroll horizontally to see them.')
      : t('dataTable.columnsHidden', {
        count: hiddenColumnCount,
        defaultValue: hiddenColumnCount === 1
          ? '{{count}} column hidden.'
          : '{{count}} columns hidden.',
      });
  const ColumnsToggleArrow = showAllColumns ? ArrowLeft : ArrowRight;
  const columnsToggleLabel = `${columnsStatus} ${showAllColumns
    ? t('dataTable.showLess', 'Show less')
    : t('dataTable.showAll', 'Show all')}`;

  // Memoize the initial column configuration to prevent loops
  const columnConfig = useMemo(() => {
    return columns.map((col): { id: string; title: string; dataIndex: string | string[]; hasCustomRender: boolean; visible: boolean } => {
      const colId = getColumnId(col);
      return {
        id: colId,
        title: String(col.title), // Convert ReactNode to string
        dataIndex: col.dataIndex,
        hasCustomRender: !!col.render,
        visible: visibleColumnIds.includes(colId)
      };
    });
  }, [columns, visibleColumnIds]);

  // Register with UI reflection system with stable references
  const updateMetadata = useRegisterUIComponent<DataTableComponent>({
    id: id ? `${id}-table` : '__skip_registration_table',
    type: 'dataTable',
    columns: columnConfig,
    pagination: {
      enabled: pagination,
      currentPage,
      pageSize,
      totalItems: totalItems ?? safeData.length,
      totalItemsExact,
      totalPages: totalItemsExact ? Math.ceil((totalItems ?? safeData.length) / pageSize) : -1
    },
    rowCount: safeData.length,
    visibleRows: safeData.slice(0, pageSize).map((row): { id: string; values: Record<string, unknown> } => ({
      id: ('id' in row) ? (row as { id: string }).id : '',
      values: row as Record<string, unknown>
    })),
    isEditable: !!editableConfig
  });

  // Create stable column definitions, filtering out columns that shouldn't be visible
  const tableColumns = useMemo<ColumnDef<T>[]>(
    () =>
      columns
        .filter(col => {
          const colId = getColumnId(col);
          return visibleColumnIds.includes(colId);
        })
        .map((col): ColumnDef<T> => {
          const colId = getColumnId(col);
          return {
            id: colId,
            accessorFn: (row) => getNestedValue(row, col.dataIndex),
            header: () => col.title,
            sortingFn: caseInsensitiveSort,
            enableSorting: col.sortable !== false,
            enableResizing: true,
            size: columnFit?.widths[colId] ?? getColumnSizeConfig(col, columnLayout).size,
            // The limits of the kind bind the table, not a person dragging a column edge.
            minSize: MIN_COLUMN_WIDTH,
          };
        }),
    [columns, visibleColumnIds, columnLayout, columnFit]
  );

  const callerHandlesPageSize = !!onItemsPerPageChange;
  const pageSizeChangedRef = useRef(false);
  const appliedSavedSizeRef = useRef(false);

  React.useEffect(() => {
    const savedPageSize = pageSizePreference.pageSize;
    if (!pageSizePreference.hasLoaded || pageSizeChangedRef.current || appliedSavedSizeRef.current || !isValidPageSizePreference(savedPageSize, pageSizeOptions)) return;
    appliedSavedSizeRef.current = true;
    if (onItemsPerPageChange && savedPageSize !== pageSize) {
      onItemsPerPageChange(savedPageSize);
      if (currentPage !== 1) onPageChange?.(1);
    } else if (!onItemsPerPageChange) {
      setPagination(prev => ({ ...prev, pageIndex: 0, pageSize: savedPageSize }));
    }
  }, [pageSizePreference.hasLoaded, pageSizePreference.pageSize, pageSizeOptions, onItemsPerPageChange, onPageChange, pageSize, currentPage]);

  // Keep internal pagination state synced with props
  const previousPageSizePropRef = useRef(pageSize);
  React.useEffect(() => {
    const pageSizePropChanged = previousPageSizePropRef.current !== pageSize;
    previousPageSizePropRef.current = pageSize;
    setPagination(prev => ({
      ...prev,
      pageIndex: ownsPage ? (pageSizePropChanged ? 0 : prev.pageIndex) : currentPage - 1,
      pageSize: callerHandlesPageSize || pageSizePropChanged ? pageSize : prev.pageSize
    }));
  }, [ownsPage, currentPage, pageSize, callerHandlesPageSize]);

  // A table that owns its page never stays past the last row, nor on a page of the previous filter.
  // No rows at all is usually a reload, so the page waits for them.
  const [appliedResetPageKey, setAppliedResetPageKey] = useState(resetPageKey);
  if (appliedResetPageKey !== resetPageKey) {
    setAppliedResetPageKey(resetPageKey);
    if (ownsPage) setPagination(prev => ({ ...prev, pageIndex: 0 }));
  } else if (ownsPage && totalItems === undefined && totalPages > 0 && pageIndex >= totalPages) {
    setPagination(prev => ({ ...prev, pageIndex: totalPages - 1 }));
  }

  // Manage sorting state - filter to only include columns that exist
  const [sorting, setSorting] = React.useState<SortingState>(() => {
    if (manualSorting && sortBy) {
      return [{
        id: sortBy,
        desc: sortDirection === 'desc'
      }];
    }
    if (initialSorting && initialSorting.length > 0) {
      // Filter to only include sorting for columns that exist
      return initialSorting.filter(sort =>
        visibleColumnIds.includes(sort.id)
      );
    }
    return [];
  });

  // Update sorting state when props change (for manual sorting)
  React.useEffect(() => {
    if (!manualSorting) return;
    if (sortBy) {
      setSorting([
        {
          id: sortBy,
          desc: sortDirection === 'desc'
        }
      ]);
    } else {
      // The caller went back to its own order.
      setSorting(prev => (prev.length > 0 ? [] : prev));
    }
  }, [manualSorting, sortBy, sortDirection]);

  React.useEffect(() => {
    if (!manualSorting) {
      // Always filter sorting to only include visible columns
      setSorting(prev => {
        const filteredSorting = prev.filter(sort => visibleColumnIds.includes(sort.id));
        // If current sorting became invalid, try to use initialSorting
        if (filteredSorting.length === 0 && initialSorting && initialSorting.length > 0) {
          return initialSorting.filter(sort => visibleColumnIds.includes(sort.id));
        }
        return filteredSorting;
      });
    }
  }, [initialSorting, manualSorting, visibleColumnIds]);

  // Filter sorting to only include columns that exist in visibleColumnIds
  // This prevents TanStack Table errors when columns are hidden due to responsive layout
  const validSorting = useMemo(
    () => sorting.filter(sort => visibleColumnIds.includes(sort.id)),
    [sorting, visibleColumnIds]
  );

  const table = useReactTable({
    data: safeData,
    columns: tableColumns,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: manualSorting ? undefined : getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    pageCount: totalItemsExact ? totalPages : -1,
    enableSortingRemoval: false,
    manualSorting,
    state: {
      pagination: {
        pageIndex,
        pageSize: currentPageSize,
      },
      sorting: validSorting,
      columnSizing: effectiveColumnSizing,
      columnSizingInfo,
    },
    enableColumnResizing: true,
    columnResizeMode: 'onChange',
    onColumnSizingChange: handleColumnSizingChange,
    onColumnSizingInfoChange: handleColumnSizingInfoChange,
    onPaginationChange: setPagination,
    onSortingChange: (updater) => {
      if (manualSorting && onSortChange) {
        const newSorting = typeof updater === 'function' ? updater(sorting) : updater;
        if (newSorting.length > 0) {
          const { id, desc } = newSorting[0];
          onSortChange(id, desc ? 'desc' : 'asc');
        }
      } else {
        const newSorting = typeof updater === 'function' ? updater(sorting) : updater;
        setSorting(newSorting);
        if (ownsPage) setPagination(prev => ({ ...prev, pageIndex: 0 }));
        // Client-side sorting stays the table's; the callback only reports it
        // (e.g. so a saved list view can capture the sort).
        if (onSortChange && newSorting.length > 0) {
          const { id, desc } = newSorting[0];
          onSortChange(id, desc ? 'desc' : 'asc');
        }
      }
    },
    manualPagination: totalItems !== undefined,
    // Prevent react-table from auto-resetting page index when data changes
    // This is important for client-side pagination where data reference may change
    // but we want to maintain the current page position
    autoResetPageIndex: false,
    meta: {
      editableConfig: props.editableConfig,
    },
  });

  React.useEffect(() => {
    if (!onVisibleRowsChange) {
      return;
    }
    const visibleRows = table.getPaginationRowModel().rows.map(row => row.original as T);
    onVisibleRowsChange(visibleRows);
  }, [
    onVisibleRowsChange,
    table,
    pageIndex,
    currentPageSize,
    safeData,
    sorting,
    visibleColumnIds,
  ]);

  const handleRowClick = (e: React.MouseEvent, row: Row<T>) => {
    // Prevent row click when clicking on interactive elements like dropdowns, buttons, etc.
    const target = e.target as HTMLElement;
    if (
      target.closest('[role="menu"]') ||
      target.closest('[role="menuitem"]') ||
      target.closest('[data-radix-collection-item]') ||
      target.closest('button') ||
      target.closest('input') ||
      target.closest('a')
    ) {
      return;
    }
    if (onRowClick) {
      onRowClick(row.original);
    }
  };

  // Notify parent component of page changes only when the page actually changes
  const lastEmittedPageRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    if (!onPageChange) {
      return;
    }

    const nextPage = pageIndex + 1;
    if (lastEmittedPageRef.current === nextPage) {
      return;
    }

    // Skip emitting on first run; parent already has the initial page data
    if (lastEmittedPageRef.current === null) {
      lastEmittedPageRef.current = nextPage;
      return;
    }

    lastEmittedPageRef.current = nextPage;
    onPageChange(nextPage);
  }, [pageIndex, onPageChange]);

  // Update reflection metadata with debouncing to prevent loops
  React.useEffect(() => {
    if (!updateMetadata) return;

    const timeoutId = setTimeout(() => {
      const paginationRowModel = table.getPaginationRowModel();
      const sortingState = table.getState().sorting;
      
      updateMetadata({
        pagination: {
          enabled: pagination,
          currentPage: pageIndex + 1,
          pageSize: currentPageSize,
          totalItems: totalItems ?? safeData.length,
          totalItemsExact,
          totalPages: totalItemsExact ? Math.ceil((totalItems ?? safeData.length) / currentPageSize) : -1
        },
        rowCount: safeData.length,
        visibleRows: paginationRowModel.rows.slice(0, 10).map((row): { id: string; values: Record<string, unknown> } => ({
          id: ('id' in row.original) ? (row.original as { id: string }).id : '',
          values: row.original as Record<string, unknown>
        })),
        sortedBy: sortingState[0] ? {
          column: sortingState[0].id,
          direction: sortingState[0].desc ? 'desc' : 'asc'
        } : undefined,
        columns: columnConfig
      });
    }, 100); // Debounce updates by 100ms

    return () => clearTimeout(timeoutId);
  }, [pageIndex, currentPageSize, safeData.length, totalItems, totalItemsExact, pagination, updateMetadata, columnConfig]);

  const tableWidth = table.getTotalSize();

  // The card follows a column edge while it is dragged.
  const frameEnd = isResizingColumn ? Math.min(room, Math.max(floor, tableWidth)) : cardWidth;
  useLayoutEffect(() => {
    if (room > 0) endCard(cardEnds ? frameEnd + surplus : Infinity);
  }, [endCard, room, cardEnds, frameEnd, surplus]);
  // How wide the card really is, once it has taken that width.
  useLayoutEffect(readCard, [readCard, cardWidth, cardEnds, isResizingColumn, pageIndex, currentPageSize, total, t]);

  return (
    // isolate: the layers inside the table never paint over a sticky bar of the page.
    <div
      className="datatable-container relative isolate overflow-hidden rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] card-elevated"
      data-automation-id={id}
      ref={tableContainerRef}
    >
        <div role="status" aria-live="polite" className="sr-only">{columnsStatus}</div>
        {hasColumnsToggle && (
          // One pixel shorter than the header row, so the line under the row stays whole.
          // z-30: above the header cells a screen pins (z-20).
          // `right`: while a column edge is dragged the table may end before its card does.
          <div
            className="absolute top-0 z-30 flex h-[calc(2rem-1px)] w-14 items-center justify-center bg-[rgb(var(--color-table-row-alt))]"
            style={{ right: Math.max(0, frameWidth - tableWidth) }}
          >
            <Tooltip content={columnsToggleLabel}>
              <Button
                id={`${id ?? generatedTableId}-columns-toggle`}
                variant="soft"
                size="xs"
                label={columnsToggleLabel}
                aria-label={columnsToggleLabel}
                onClick={() => setShowAllColumns(!showAllColumns)}
              >
                {`${showAllColumns ? '−' : '+'}${hiddenColumnCount}`}
                <ColumnsToggleArrow className="ml-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>
        )}
        <div className="overflow-x-auto supports-[not_selector(::-webkit-scrollbar)]:[scrollbar-color:rgb(var(--color-border-300))_transparent] supports-[not_selector(::-webkit-scrollbar)]:[scrollbar-width:thin] [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[rgb(var(--color-border-300)/0.65)] [&::-webkit-scrollbar-thumb:hover]:bg-[rgb(var(--color-border-400)/0.8)]">
          <table
            ref={tableRef}
            className="table-fixed border-collapse text-[13px]"
            style={{ width: tableWidth }}
          >
            <thead className="bg-[rgb(var(--color-table-row-alt))]">
              {table.getHeaderGroups().map((headerGroup): React.JSX.Element => (
                <tr key={`headergroup_${headerGroup.id}`}>
                  {headerGroup.headers.map((header, headerIndex): React.JSX.Element => {
                    const columnId = header.column.columnDef.id || header.id;
                  const colDef = columns.find(col => {
                    const colId = getColumnId(col);
                    return colId === header.column.id;
                  });
                  const isSortable = header.column.getCanSort();
                  const headerTitle = typeof colDef?.title === 'string' ? colDef.title : undefined;
                  // The last header cell makes room for the hidden-columns button.
                  const besideToggle = hasColumnsToggle && headerIndex === headerGroup.headers.length - 1;
                  const labelBesideToggle = besideToggle && header.getSize() >= MIN_LABELLED_HEADER_WIDTH;
                  return (
                    <th
                      key={`header_${columnId}_${headerIndex}`}
                      id={id ? `${id}-header-${columnId}` : `header-${columnId}`}
                      data-column-id={columnId}
                      onClick={isSortable ? (event) => {
                        if (suppressNextHeaderSortClickRef.current) {
                          event.preventDefault();
                          event.stopPropagation();
                          suppressNextHeaderSortClickRef.current = false;
                          if (suppressHeaderSortClickTimeoutRef.current) {
                            clearTimeout(suppressHeaderSortClickTimeoutRef.current);
                            suppressHeaderSortClickTimeoutRef.current = null;
                          }
                          return;
                        }
                        header.column.getToggleSortingHandler()?.(event);
                      } : undefined}
                      className={cn(
                        'group relative h-8 whitespace-nowrap border-b border-r border-[rgb(var(--color-border-200)/0.7)] px-3 py-1.5 text-[12px] font-medium text-[rgb(var(--color-text-500))] transition-colors first:pl-4 last:border-r-0 last:pr-4',
                        isSortable && 'cursor-pointer hover:bg-[rgb(var(--color-border-200)/0.2)] hover:text-[rgb(var(--color-text-700))]',
                        colDef?.headerClassName?.includes('text-center')
                          ? 'text-center'
                          : colDef?.headerClassName?.includes('text-right')
                            ? 'text-right'
                            : 'text-left',
                        colDef?.headerClassName ?? '',
                        labelBesideToggle && 'last:pr-14'
                      )}
                      style={{ width: header.getSize() }}
                    >
                        {/* The header is a flex row, so text-align alone cannot
                            move it — it needs a matching justify. text-center was
                            handled and text-right was not, which left numeric
                            columns with right-aligned values under a
                            left-aligned label. */}
                        <div
                          className={cn(
                            'flex min-w-0 items-center gap-1.5',
                            // Zero intrinsic width: the label must not widen the column.
                            besideToggle && (labelBesideToggle ? 'w-0 min-w-full' : 'sr-only'),
                            colDef?.headerClassName?.includes('text-center') && 'justify-center',
                            colDef?.headerClassName?.includes('text-right') && 'justify-end'
                          )}
                        >
                          <OverflowTooltipSpan className="min-w-0 overflow-hidden text-ellipsis" text={headerTitle}>{flexRender(header.column.columnDef.header, header.getContext())}</OverflowTooltipSpan>
                          {isSortable && (
                            // The arrow's place is always kept, so sorting never changes what a header needs.
                            // Before a right-aligned label, which stays flush with its values.
                            <span
                              className={cn(
                                'w-2.5 shrink-0 text-[rgb(var(--color-text-400))]',
                                colDef?.headerClassName?.includes('text-right') && 'order-first'
                              )}
                            >
                              {{
                                asc: '↑',
                                desc: '↓',
                              }[header.column.getIsSorted() as string] ?? null}
                            </span>
                          )}
                        </div>
                        {header.column.getCanResize() && headerIndex < headerGroup.headers.length - 1 && (
                          <div
                            role="separator"
                            aria-orientation="vertical"
                            aria-label={t('dataTable.resizeColumn', {
                              defaultValue: 'Resize {{column}} column',
                              column: typeof colDef?.title === 'string' ? colDef.title : columnId,
                            })}
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                            }}
                            onMouseDown={(event) => {
                              event.stopPropagation();
                              suppressNextHeaderSortClick();
                              header.getResizeHandler(document)(event);
                            }}
                            onTouchStart={(event) => {
                              event.stopPropagation();
                              suppressNextHeaderSortClick();
                              header.getResizeHandler(document)(event);
                            }}
                            onDoubleClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              // Forget the dragged width and fit the column to the rows on screen.
                              header.column.resetSize();
                              remeasureColumn(header.column.id);
                            }}
                            className={cn(
                              'absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize touch-none select-none',
                              'after:absolute after:right-1 after:top-1 after:h-[calc(100%-0.5rem)] after:w-px after:rounded-full after:bg-transparent after:transition-colors',
                              'hover:after:bg-[rgb(var(--color-primary-400))] group-hover:after:bg-[rgb(var(--color-border-300)/0.9)]',
                              header.column.getIsResizing() && 'after:bg-[rgb(var(--color-primary-500))]'
                            )}
                          />
                        )}
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>
            <tbody className="divide-y divide-[rgb(var(--color-border-200)/0.7)] bg-[rgb(var(--color-card))]">
              {table.getPaginationRowModel().rows.map((row, rowIndex): React.JSX.Element => {
                // Use the id property if it exists in the data, otherwise use row.id
                const rowId = ('id' in row.original) ? (row.original as { id: string }).id : row.id;
                const extraRowClass = typeof rowClassName === 'function' ? rowClassName(row.original as any) : '';
                const extraRowProps = typeof rowProps === 'function' ? rowProps(row.original as any, rowIndex) : undefined;
                const expanded = expandedRowRender
                  ? expandedRowRender(row.original as T, rowIndex)
                  : null;
                const visibleCellCount = row.getVisibleCells().length;
                return (
                  <React.Fragment key={`row_group_${rowId}`}>
                  <tr
                    {...extraRowProps}
                    onClick={(e) => handleRowClick(e, row)}
                    className={`
                    bg-[rgb(var(--color-card))]
                    ${onRowClick ? 'hover:bg-[rgb(var(--color-border-50)/0.82)] cursor-pointer' : 'cursor-default'}
                    transition-colors duration-150
                    ${extraRowClass}
                  `}
                  >
                    {row.getVisibleCells().map((cell, cellIndex): React.JSX.Element => {
                      const columnId = cell.column.columnDef.id || cell.column.id;
                      const cellValue = cell.getValue();
                      
                      // For columns with custom renders, use the raw value; for others, convert to string
                      const columnIndex = columns.findIndex(col => getColumnId(col) === columnId);
                      const columnDef = columns[columnIndex];
                      const cellKind = columnKinds[columnIndex];
                      
                      // Extract the display text that would actually be shown to the user
                      const cellContent = getDisplayText(columnDef, cellValue, row.original);
                      
                      const cellId = `${id}-cell-${rowId}-${columnId}`;
                      
                      return (
                        <ReflectedTableCell
                          key={`cell_${rowId}_${columnId}_${cellIndex}`}
                          id={cellId}
                          content={cellContent}
                          className={`h-8 max-w-0 overflow-hidden border-r border-[rgb(var(--color-border-200)/0.7)] px-3 py-1.5 text-[13px] leading-4 text-[rgb(var(--color-text-700))] align-middle first:pl-4 last:border-r-0 last:pr-4 ${columnDef?.cellClassName ?? ''}`}
                          style={{ width: cell.column.getSize() }}
                        >
                          {/* A value that is too long ends in "…"; buttons are never replaced by one.
                              Right-aligned groups lose their end too, not the first digits. */}
                          <div className={cn('min-w-0', cellKind !== 'actions' && 'overflow-hidden text-ellipsis [&_.justify-end]:![justify-content:safe_flex-end]')}>
                            {/* Render callbacks produce nodes, not component types. Wrapping
                                them in a fresh TanStack cell function remounts interactive
                                children whenever column definitions or sizing change. */}
                            {columnDef?.render
                              ? columnDef.render(cellValue, row.original, row.index)
                              : cellValue as React.ReactNode}
                          </div>
                        </ReflectedTableCell>
                      );
                    })}
                  </tr>
                  {expanded ? (
                    /* `!border-t-0` beats the tbody's divide-y, which would
                       otherwise draw a line between a row and its own detail —
                       separating the two things that belong together. The left
                       rule does the opposite job: it ties the panel to the row
                       above it. */
                    <tr
                      key={`row_detail_${rowId}`}
                      className="!border-t-0 bg-[rgb(var(--color-border-50)/0.4)]"
                      data-row-detail=""
                      data-automation-id={id ? `${id}-expanded-${rowId}` : undefined}
                    >
                      <td colSpan={visibleCellCount} className="p-0">
                        <div className="border-l-2 border-[rgb(var(--color-primary-400))] px-4 py-3">
                          {expanded}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {pagination && (safeData.length > 0 || pageIndex > 0 || hasMorePages) && (pageIndex > 0 || hasMorePages || totalPages > 1 || offersPageSize) && (
          <div ref={pagingRef} className="border-t border-[rgb(var(--color-border-200)/0.7)]">
            <Pagination
              id={`${id || generatedTableId}-pagination`}
              currentPage={pageIndex + 1}
              totalItems={total}
              totalItemsExact={totalItemsExact}
              hasMorePages={hasMorePages}
              itemsPerPage={currentPageSize}
              onPageChange={(page) => {
                // Update internal state immediately for responsive UI
                // (the useEffect sync from currentPage prop has a 1-render delay)
                setPagination(prev => ({
                  ...prev,
                  pageIndex: page - 1,
                }));
                // Notify parent
                if (onPageChange) {
                  onPageChange(page);
                }
              }}
              onItemsPerPageChange={(nextSize) => {
                pageSizeChangedRef.current = true;
                if (supportsPageSizeChange) pageSizePreference.savePageSize(nextSize);
                setPagination(prev => ({ ...prev, pageIndex: 0, pageSize: nextSize }));
                onItemsPerPageChange?.(nextSize);
                if (currentPage !== 1) onPageChange?.(1);
              }}
              showItemsPerPage={supportsPageSizeChange && (!pageSizePreference.enabled || total > Math.max(10, Math.min(...pageSizeOptions.map(option => Number(option.value)))))}
              itemsPerPageOptions={pageSizeOptions}
              variant={offersPageSize ? "clients" : "compact"}
              className="px-4 py-3"
            />
          </div>
        )}
    </div>
  );
};
