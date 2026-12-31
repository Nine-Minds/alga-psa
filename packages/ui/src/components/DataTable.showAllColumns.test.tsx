// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataTable } from './DataTable';
import type { ColumnDefinition } from '@alga-psa/types';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: string | { defaultValue?: string }) =>
      typeof options === 'string' ? options : options?.defaultValue ?? '',
  }),
}));

interface Row { id: string; a: string; b: string; c: string; d: string }
const ROWS: Row[] = [{ id: '1', a: 'a1', b: 'b1', c: 'c1', d: 'd1' }];
const COLUMNS: ColumnDefinition<Row>[] = ['a', 'b', 'c', 'd'].map((k) => ({
  title: k.toUpperCase(),
  dataIndex: k,
  width: '400px',
}));

const KEY = 'datatable-show-all-columns:t';
const toggle = (action: 'Show all' | 'Show less') => screen.getByRole('button', { name: new RegExp(`${action}$`) });
const headers = () => Array.from(document.querySelectorAll('thead th')).map((th) => th.textContent?.trim());

describe('DataTable "Show all" persistence', () => {
  beforeEach(() => {
    window.localStorage.clear();
    // Narrow container so not every column fits.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  const ui = (props: Partial<React.ComponentProps<typeof DataTable>> = {}) => (
    <DataTable id="t" data={ROWS} columns={COLUMNS} pagination={false} {...(props as object)} />
  );

  it('starts fit-to-width when nothing is stored', () => {
    render(ui());
    expect(headers().length).toBeLessThan(4);
    expect(toggle('Show all')).toBeTruthy();
  });

  it('keeps Show all across a remount and stores true', () => {
    const first = render(ui());
    fireEvent.click(toggle('Show all'));
    expect(headers()).toEqual(['A', 'B', 'C', 'D']);
    expect(window.localStorage.getItem(KEY)).toBe('true');
    first.unmount();
    render(ui());
    expect(headers()).toEqual(['A', 'B', 'C', 'D']);
    expect(toggle('Show less')).toBeTruthy();
  });

  it('Show less stores false and stays fit-to-width after a remount', () => {
    window.localStorage.setItem(KEY, 'true');
    const first = render(ui());
    fireEvent.click(toggle('Show less'));
    expect(window.localStorage.getItem(KEY)).toBe('false');
    first.unmount();
    render(ui());
    expect(headers().length).toBeLessThan(4);
  });

  it('writes nothing without an id', () => {
    render(<DataTable data={ROWS} columns={COLUMNS} pagination={false} />);
    fireEvent.click(toggle('Show all'));
    expect(headers()).toEqual(['A', 'B', 'C', 'D']);
    expect(window.localStorage.length).toBe(0);
  });

  it.each(['"yes"', '1', 'null', '{not json', '{"a":1}'])('treats stored %s as false', (raw) => {
    window.localStorage.setItem(KEY, raw);
    render(ui());
    expect(headers().length).toBeLessThan(4);
  });

  it('controlled prop wins and buttons call the callback', () => {
    const onChange = vi.fn();
    const { rerender } = render(ui({ showAllColumns: false, onShowAllColumnsChange: onChange }));
    fireEvent.click(toggle('Show all'));
    expect(onChange).toHaveBeenCalledWith(true);
    expect(headers().length).toBeLessThan(4); // parent has not accepted the change
    rerender(ui({ showAllColumns: true, onShowAllColumnsChange: onChange }));
    expect(headers()).toEqual(['A', 'B', 'C', 'D']);
    fireEvent.click(toggle('Show less'));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('survives data, sort and page props changing on a mounted table', () => {
    const props = { manualSorting: true, pagination: true, totalItems: 50, pageSize: 10 } as const;
    const { rerender } = render(ui({ ...props, currentPage: 1, sortBy: 'a', sortDirection: 'asc' }));
    fireEvent.click(toggle('Show all'));
    const table = document.querySelector('table');
    rerender(ui({ ...props, currentPage: 2, pageSize: 25, sortBy: 'd', sortDirection: 'desc', data: [{ ...ROWS[0], id: '2' }] }));
    expect(document.querySelector('table')).toBe(table);
    // all columns still rendered, and the sort indicator moved to the sorted column
    expect(headers()).toEqual(['A', 'B', 'C', 'D↓']);
    // The caller has no sort any more.
    rerender(ui({ ...props, currentPage: 1 }));
    expect(headers()).toEqual(['A', 'B', 'C', 'D']);
  });

  it('puts the control in the header row instead of a row above the table', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
    render(ui());
    const button = toggle('Show all');
    expect(button.textContent).toBe('+2');
    expect(button.getAttribute('data-automation-id')).toBe('t-columns-toggle');
    // Out of the flow: the table is the only thing in the container that takes height.
    expect(button.parentElement?.className).toContain('absolute');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    // Still a tab stop, and the last label makes room for it.
    expect(button.tabIndex).toBe(0);
    expect(document.querySelector('thead th:last-child')?.className).toContain('last:pr-14');
  });

  it('keeps the control under the sticky bars of the page and above pinned header cells', () => {
    const columns = COLUMNS.map((column) => ({ ...column, headerClassName: 'sticky right-0 z-20' }));
    render(ui({ columns: columns as never }));
    const slot = toggle('Show all').parentElement;
    const container = slot?.closest('.datatable-container');
    // Its own stacking context: no z-index in the table competes with the page.
    expect(container?.className).toMatch(/(^|\s)isolate(\s|$)/);
    expect(container?.className).not.toMatch(/(^|\s)z-/);
    const layer = (element?: Element | null) => Number(element?.className.match(/(?:^|\s)z-(\d+)/)?.[1]);
    expect(layer(slot)).toBeGreaterThan(layer(document.querySelector('thead th:last-child')));
  });

  it('points right to show the columns and left to fold them, on a fill that is always there', () => {
    render(ui());
    expect(toggle('Show all').querySelector('svg')?.getAttribute('class')).toContain('lucide-arrow-right');
    expect(toggle('Show all').className).toMatch(/(^|\s)bg-\[rgb\(var\(--color-primary-500\)/);
    fireEvent.click(toggle('Show all'));
    expect(toggle('Show less').querySelector('svg')?.getAttribute('class')).toContain('lucide-arrow-left');
    expect(toggle('Show less').className).toMatch(/(^|\s)bg-\[rgb\(var\(--color-primary-500\)/);
  });

  it('names the state on the button and announces the change', () => {
    render(ui());
    const status = screen.getByRole('status');
    expect(toggle('Show all').getAttribute('aria-label')).toBe('{{count}} columns hidden. Show all');
    expect(status.textContent).toBe('{{count}} columns hidden.');
    fireEvent.click(toggle('Show all'));
    expect(toggle('Show less').textContent).toBe('−2');
    expect(status.textContent).toBe('Showing all columns; scroll horizontally to see them.');
  });

  it('shows no control when every column fits, also while Show all is saved', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(2000);
    window.localStorage.setItem(KEY, 'true');
    render(ui());
    expect(headers()).toEqual(['A', 'B', 'C', 'D']);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('keeps the word of a narrow actions column for screen readers only while the control is shown', () => {
    const columns: ColumnDefinition<Row>[] = [
      ...COLUMNS,
      { title: 'Actions', dataIndex: 'actions', width: '5%', render: () => null },
    ];
    render(ui({ columns: columns as never }));
    const last = document.querySelector('thead th:last-child');
    expect(last?.textContent?.trim()).toBe('Actions');
    expect(last?.querySelector('.sr-only')).not.toBeNull();
    // No room is kept for a label that is not drawn: it would widen the column.
    expect(last?.className).not.toContain('last:pr-14');
  });
});
