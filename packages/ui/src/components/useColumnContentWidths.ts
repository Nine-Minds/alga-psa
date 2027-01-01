import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import type { ColumnDefinition, ColumnKind } from '@alga-psa/types';
import { getColumnId } from './dataTableColumnFit';

type Widths = Record<string, number>;

/** Only the header, rows whose cells still load, or everything. */
enum Content { Header, LoadingRows, Rows }

interface Measurement {
  /** The column set these widths belong to. */
  signature: string;
  /** How much there was to measure. */
  content: Content;
  widths: Widths;
  /** The page they were taken on. */
  path: string;
}

/**
 * Measurements by table id. They outlive the table, because some lists build a new one for every
 * page or show a skeleton in between; leaving the page drops them.
 */
const measurements = new Map<string, Measurement>();

/** What each column needs for its header and the rows on screen, from one layout pass. */
const readWidths = (table: HTMLTableElement): Widths => {
  const widths: Widths = {};
  table.setAttribute('data-measuring', '');
  for (const cell of Array.from(table.tHead?.rows[0]?.cells ?? [])) {
    const { width } = cell.getBoundingClientRect();
    // 0: nothing is laid out (jsdom). One pixel more keeps a rounded width from cutting the text.
    if (cell.dataset.columnId && width > 0) widths[cell.dataset.columnId] = Math.ceil(width) + 1;
  }
  table.removeAttribute('data-measuring');
  return widths;
};

interface Input {
  tableRef: RefObject<HTMLTableElement | null>;
  /** Table id; without one the widths live only as long as the table. */
  id?: string;
  columns: ColumnDefinition<any>[];
  kinds: ColumnKind[];
  /** Whether the table is laid out, so there is something to measure. */
  ready: boolean;
  hasRows: boolean;
  /** Whether cells of these rows still wait for their data. */
  cellsLoading: boolean;
}

/**
 * How wide the content of each column is. Measured once, when the first rows are complete, and again
 * only when the set of columns or the language changes: paging, sorting, filters and live updates
 * keep the widths, so columns do not move while a person works.
 */
export function useColumnContentWidths({ tableRef, id, columns, kinds, ready, hasRows, cellsLoading }: Input) {
  const [own, setOwn] = useState<Measurement | null>(null);

  const signature = JSON.stringify([id, columns.map((column, index) => (
    [getColumnId(column), kinds[index], typeof column.title === 'string' ? column.title : '']
  ))]);
  const content = !hasRows ? Content.Header : cellsLoading ? Content.LoadingRows : Content.Rows;
  const stored = id ? measurements.get(id) : undefined;
  const current = [stored, own].find(entry => entry?.signature === signature);
  // While true the table renders every column, so the ones that will hide are measured too.
  const measuring = ready && (!current || current.content < content);

  const store = useCallback((measurement: Measurement) => {
    if (id && measurement.content === Content.Rows) measurements.set(id, measurement);
    setOwn(measurement);
  }, [id]);

  const forget = useCallback((measurement: Measurement) => {
    if (id && measurements.get(id) === measurement) measurements.delete(id);
    setOwn(previous => (previous === measurement ? null : previous));
  }, [id]);

  // A table with the same id on another page (the tickets of the next client) starts over.
  useLayoutEffect(() => {
    const kept = id ? measurements.get(id) : undefined;
    if (id && kept && kept.path !== window.location.pathname) {
      measurements.delete(id);
      setOwn({ ...kept, signature: '' });
    }
  }, [id]);

  useEffect(() => {
    if (!id) return;
    const path = window.location.pathname;
    return () => {
      if (window.location.pathname !== path) measurements.delete(id);
    };
  }, [id]);

  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!measuring || !table) return;
    const measurement = { signature, content, widths: readWidths(table), path: window.location.pathname };
    store(measurement);
    // Text measured in the fallback font is a few pixels off: measure once more when fonts are in.
    if (document.fonts?.status === 'loading') void document.fonts.ready.then(() => forget(measurement));
  }, [tableRef, measuring, signature, content, store, forget]);

  /** Fit one column to the rows now on screen. */
  const remeasureColumn = (columnId: string) => {
    const table = tableRef.current;
    if (!table || !current) return;
    const width = readWidths(table)[columnId];
    if (width) store({ ...current, widths: { ...current.widths, [columnId]: width } });
  };

  return { measured: current?.widths, measuring, remeasureColumn };
}
