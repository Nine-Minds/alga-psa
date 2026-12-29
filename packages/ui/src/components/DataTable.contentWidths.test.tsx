// @vitest-environment jsdom
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataTable } from './DataTable';
import type { ColumnDefinition } from '@alga-psa/types';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: string | { defaultValue?: string }) =>
      typeof options === 'string' ? options : options?.defaultValue ?? '',
  }),
}));

interface Row { id: string; name: string; status: string; due: string }
const page = (n: number): Row[] => [{ id: `${n}`, name: `Row ${n}`, status: 'Open', due: 'Today' }];
const COLUMNS: ColumnDefinition<Row>[] = [
  { title: 'Name', dataIndex: 'name', kind: 'name' },
  { title: 'Status', dataIndex: 'status', kind: 'status', keep: 1 },
  { title: 'Due', dataIndex: 'due', kind: 'date', keep: 2 },
];

/** What the browser would answer while the table measures itself. */
let content: Record<string, number>;
/** Column ids of every measuring pass. */
let passes: string[][];
let container = 800;

const widths = () => Object.fromEntries(
  Array.from(document.querySelectorAll<HTMLElement>('thead th')).map(th => [th.dataset.columnId, Number.parseFloat(th.style.width)])
);
const edge = (title: string) => Array.from(document.querySelectorAll<HTMLElement>('thead th'))
  .find(th => th.textContent?.includes(title))!.querySelector('[role="separator"]')!;

let nextId = 0;
let id: string;

describe('DataTable content widths', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/list');
    id = `widths-${nextId++}`;
    content = { name: 250, status: 99, due: 119 };
    passes = [];
    container = 800;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => container);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const measuring = this.closest('table')?.hasAttribute('data-measuring');
      if (measuring && this.dataset.columnId) {
        if (this === this.parentElement?.firstElementChild) passes.push([]);
        passes[passes.length - 1].push(this.dataset.columnId);
      }
      return { width: measuring ? content[this.dataset.columnId ?? ''] ?? 0 : 0 } as DOMRect;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  const ui = (props: Partial<React.ComponentProps<typeof DataTable<Row>>> & React.Attributes = {}) => (
    <DataTable<Row> id={id} data={page(1)} columns={COLUMNS} pagination={false} {...props} />
  );

  it('sizes columns by their content and ends the table there', () => {
    render(ui());
    expect(widths()).toEqual({ name: 480, status: 100, due: 120 });
    const table = document.querySelector('table')!;
    expect(table.style.width).toBe('700px');
    expect(table.style.minWidth).toBe('');
    expect(table.hasAttribute('data-measuring')).toBe(false);
  });

  it('measures the columns that end up hidden too', () => {
    container = 350;
    render(ui());
    expect(passes).toEqual([['name', 'status', 'due']]);
    expect(widths()).toEqual({ name: 250, status: 100 });
  });

  it('keeps the widths when the page, the sort or the rows change', () => {
    const paged = { totalItems: 30, pagination: true, manualSorting: true } as const;
    const { rerender } = render(ui({ ...paged, currentPage: 1, sortBy: 'name', sortDirection: 'asc' }));
    const before = widths();
    content = { name: 400, status: 180, due: 190 };
    rerender(ui({ ...paged, data: page(2), currentPage: 2, sortBy: 'due', sortDirection: 'desc' }));
    rerender(ui({ ...paged, data: [], currentPage: 1 }));
    rerender(ui({ ...paged, data: page(3), currentPage: 1 }));
    expect(widths()).toEqual(before);
    expect(passes).toHaveLength(1);
  });

  it('only shares the room again when the container changes', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    render(ui());
    container = 400;
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(widths()).toEqual({ name: 300, status: 100 });
    expect(passes).toHaveLength(1);
  });

  it('takes the header alone while there are no rows, then the first rows', () => {
    content = { name: 60, status: 81, due: 97 };
    const { rerender } = render(ui({ data: [] }));
    expect(widths()).toEqual({ name: 480, status: 82, due: 98 });
    content = { name: 250, status: 99, due: 119 };
    rerender(ui({ data: page(1) }));
    expect(widths()).toEqual({ name: 480, status: 100, due: 120 });
    expect(passes).toHaveLength(2);
  });

  it('measures the first rows once more when their cells have loaded, and never again', () => {
    const { rerender } = render(ui({ cellsLoading: true }));
    expect(widths().status).toBe(100);
    content.status = 149;
    rerender(ui());
    expect(widths().status).toBe(150);
    content.status = 180;
    rerender(ui({ data: page(2), cellsLoading: true }));
    rerender(ui({ data: page(2) }));
    expect(widths().status).toBe(150);
    expect(passes).toHaveLength(2);
  });

  it('measures again when the set of columns or a title changes', () => {
    const { rerender } = render(ui());
    rerender(ui({ columnVisibility: { due: false } }));
    expect(passes).toHaveLength(2);
    // New column objects with the same content are the same set.
    rerender(ui({ columns: COLUMNS.map(column => ({ ...column })), columnVisibility: { due: false } }));
    expect(passes).toHaveLength(2);
    content.status = 149;
    rerender(ui({ columns: COLUMNS.map(column => ({ ...column, title: `${column.title} (de)` })) }));
    expect(passes).toHaveLength(3);
    expect(widths().status).toBe(150);
  });

  it('reuses the widths when a list builds a new table for the next page', () => {
    const first = render(ui({ key: 'page-1' }));
    content.status = 180;
    first.rerender(ui({ key: 'page-2', data: page(2) }));
    expect(widths().status).toBe(100);
    first.unmount();
    render(ui({ data: page(3) }));
    expect(widths().status).toBe(100);
    expect(passes).toHaveLength(1);
  });

  it('starts over after the person has left the page', () => {
    const first = render(ui());
    window.history.replaceState(null, '', '/elsewhere');
    first.unmount();
    window.history.replaceState(null, '', '/list');
    content.status = 149;
    render(ui());
    expect(widths().status).toBe(150);
  });

  it('starts over for the same table id on another page', () => {
    const first = render(ui({ key: 'a' }));
    window.history.replaceState(null, '', '/list/other');
    content.status = 149;
    first.rerender(ui({ key: 'b' }));
    expect(widths().status).toBe(150);
  });

  it('holds the other columns while an edge is dragged and fits them on release', () => {
    container = 700;
    render(ui());
    expect(widths()).toEqual({ name: 480, status: 100, due: 120 });
    fireEvent.mouseDown(edge('Status'), { clientX: 100 });
    fireEvent.mouseMove(document, { clientX: 180 });
    expect(widths()).toEqual({ name: 480, status: 180, due: 120 });
    fireEvent.mouseUp(document, { clientX: 180 });
    expect(widths()).toEqual({ name: 400, status: 180, due: 120 });
    expect(JSON.parse(window.localStorage.getItem(`datatable-column-sizing:${id}`)!)).toEqual({ status: 180 });
  });

  it('does not remember a width when an edge is pressed without moving', () => {
    render(ui());
    fireEvent.mouseDown(edge('Status'), { clientX: 100 });
    fireEvent.mouseUp(document, { clientX: 100 });
    expect(JSON.parse(window.localStorage.getItem(`datatable-column-sizing:${id}`)!)).toEqual({});
  });

  it('fits one column to the rows on screen on a double-click, and forgets its dragged width', () => {
    window.localStorage.setItem(`datatable-column-sizing:${id}`, JSON.stringify({ status: 300 }));
    render(ui());
    expect(widths().status).toBe(300);
    content = { name: 480, status: 139, due: 190 };
    fireEvent.doubleClick(edge('Status'));
    expect(widths()).toMatchObject({ status: 140, due: 120 });
    expect(JSON.parse(window.localStorage.getItem(`datatable-column-sizing:${id}`)!)).toEqual({});
  });

  it('always keeps the place of the sort arrow', () => {
    render(ui());
    const arrow = () => document.querySelector('thead th span.w-2\\.5');
    expect(arrow()).not.toBeNull();
    fireEvent.click(document.querySelector('thead th')!);
    expect(arrow()?.textContent).toBe('↑');
  });
});
