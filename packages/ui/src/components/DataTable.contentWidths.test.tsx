// @vitest-environment jsdom
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Card } from './Card';
import { CustomTabs } from './CustomTabs';
import { DataTable } from './DataTable';
import { ListCard, ListCardBody, ListToolbarRow, ListToolbarSurface } from './ListToolbar';
import { SettingsList, SettingsSection } from './SettingsSection';
import { Tabs, TabsContent } from './Tabs';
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
/** Width of the search field in the toolbar, and of the paging row on one line without its digits. */
let toolbar = 0;
let paging = 0;

const CARDS = '[data-list-card], [data-card], .datatable-container';
/** What a card is told to be wide; none when it takes all the room. */
const askedWidth = (card: HTMLElement) => card.style.getPropertyValue('--table-card-width');
/** What styles/data-table.css does: a card that ends with its table is as wide as that table asks. */
const frameWidth = (frame: HTMLElement): number => {
  const ending = [frame, frame.parentElement?.closest<HTMLElement>(CARDS)].find(each => each && askedWidth(each));
  return Math.min(container, Number.parseFloat(ending ? askedWidth(ending) : '') || container);
};
const frame = () => document.querySelector<HTMLElement>('.datatable-container')!;
const tableWidth = () => Number.parseFloat(document.querySelector('table')!.style.width);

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
    toolbar = 0;
    paging = 0;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('datatable-container') ? frameWidth(this) : container;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.clientWidth; });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const measuring = this.closest('table')?.hasAttribute('data-measuring');
      if (measuring && this.dataset.columnId) {
        if (this === this.parentElement?.firstElementChild) passes.push([]);
        passes[passes.length - 1].push(this.dataset.columnId);
      }
      if (this.dataset.testid === 'search') return { width: toolbar } as DOMRect;
      if (this.style.width === 'max-content') {
        const digits = this.querySelector('p')?.textContent?.match(/\d/g)?.length ?? 0;
        return { width: paging + digits * 7 } as DOMRect;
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

  it('sizes columns by their content and ends the card with the table', () => {
    render(ui());
    expect(askedWidth(frame())).toBe('700px');
    expect(frame().clientWidth).toBe(700);
    expect(widths()).toEqual({ name: 480, status: 100, due: 120 });
    const table = document.querySelector('table')!;
    expect(table.style.width).toBe('700px');
    expect(table.style.minWidth).toBe('');
    expect(table.hasAttribute('data-measuring')).toBe(false);
  });

  const inList = (table: React.ReactNode) => (
    <ListCard>
      <ListToolbarSurface><ListToolbarRow><div data-testid="search" /></ListToolbarRow></ListToolbarSurface>
      <ListCardBody>{table}</ListCardBody>
    </ListCard>
  );
  const card = () => document.querySelector<HTMLElement>('[data-list-card]')!;

  it('ends the list card with the table, toolbar included', () => {
    toolbar = 300;
    render(inList(ui()));
    expect(askedWidth(card())).toBe('700px');
    expect(askedWidth(frame())).toBe('');
    expect(frame().clientWidth).toBe(700);
    expect(tableWidth()).toBe(700);
  });

  it('ends a plain card with the table, its paddings included', () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation(element => ({
      width: `${(element as HTMLElement).clientWidth + ((element as HTMLElement).dataset.card === undefined ? 0 : 32)}px`,
    }) as CSSStyleDeclaration);
    render(<Card><h3>Seat holders</h3>{ui()}</Card>);
    expect(askedWidth(document.querySelector<HTMLElement>('[data-card]')!)).toBe('732px');
  });

  it('counts a row of controls in a plain card, not the text around it', () => {
    toolbar = 740;
    render(<Card><p>Overview</p><ListToolbarRow><div data-testid="search" /></ListToolbarRow>{ui()}</Card>);
    expect(tableWidth()).toBe(740);
  });

  it('ends a card of several tables with the widest, and the others fill it', () => {
    const small = ui({ id: `${id}-small`, columnVisibility: { due: false } });
    const { rerender } = render(<Card>{ui()}{small}</Card>);
    const card = document.querySelector<HTMLElement>('[data-card]')!;
    expect(askedWidth(card)).toBe('700px');
    rerender(<Card>{null}{small}</Card>);
    return Promise.resolve().then(() => expect(askedWidth(card)).toBe('580px'));
  });

  it('ends only the frame in a settings group', () => {
    render(<SettingsSection title="Cost rates">{ui()}</SettingsSection>);
    expect(askedWidth(frame())).toBe('700px');
    expect(document.querySelector('[data-card]')).toBeNull();
  });

  it('ends the filter row of a settings list with its table', () => {
    toolbar = 300;
    render(
      <SettingsSection title="Boards">
        <SettingsList><ListToolbarRow><div data-testid="search" /></ListToolbarRow>{ui()}</SettingsList>
      </SettingsSection>
    );
    expect(askedWidth(card())).toBe('700px');
    expect(card().querySelector('[data-testid="search"]')).not.toBeNull();
    expect(tableWidth()).toBe(700);
  });

  it('keeps the card as wide as its toolbar row, and the columns fill it', () => {
    toolbar = 740;
    render(inList(ui()));
    expect(frame().clientWidth).toBe(740);
    expect(tableWidth()).toBe(740);
    expect(widths()).toEqual({ name: 520, status: 100, due: 120 });
  });

  it('takes the whole room when the toolbar needs more than there is', () => {
    toolbar = 1200;
    render(inList(ui()));
    expect(askedWidth(card())).toBe('');
    expect(tableWidth()).toBe(800);
  });

  const inFilteredList = (row: Record<string, string>) => (
    <ListCard>
      <ListToolbarSurface>
        <ListToolbarRow {...row}>
          <div data-testid="search" />
          <div data-testid="search" style={{ position: 'absolute' }} />
        </ListToolbarRow>
      </ListToolbarSurface>
      <ListCardBody>{ui()}</ListCardBody>
    </ListCard>
  );

  it('keeps room for filters that went behind their button, and opens again when they need more', async () => {
    toolbar = 300;
    const { rerender } = render(inFilteredList({ 'data-row-width': '740' }));
    expect(askedWidth(card())).toBe('740px');
    await act(async () => { rerender(inFilteredList({ 'data-row-width': '760' })); });
    expect(askedWidth(card())).toBe('760px');
  });

  it('counts what stands in the row when the filters fit nowhere, without the copy they are measured on', () => {
    toolbar = 720;
    render(inFilteredList({ 'data-row-width': '900' }));
    expect(askedWidth(card())).toBe('720px');
  });

  it('leaves a card alone that its table fills', () => {
    container = 700;
    render(inList(ui()));
    expect(askedWidth(card())).toBe('');
    expect(widths()).toEqual({ name: 480, status: 100, due: 120 });
  });

  it('keeps the card at its width while something else stands in for the table', async () => {
    const { rerender } = render(inList(ui()));
    rerender(inList(<p>Loading</p>));
    await Promise.resolve();
    expect(askedWidth(card())).toBe('700px');
  });

  const tabbed = {
    Tabs: (tab: string, brackets: React.ReactNode) => (
      <Tabs value={tab} onValueChange={() => {}}>
        <TabsContent value="details"><p>Details</p></TabsContent>
        <TabsContent value="brackets">{brackets}</TabsContent>
      </Tabs>
    ),
    CustomTabs: (tab: string, brackets: React.ReactNode) => (
      <CustomTabs value={tab} tabs={[
        { id: 'details', label: 'Details', content: <p>Details</p> },
        { id: 'brackets', label: 'Brackets', content: brackets },
      ]} />
    ),
  };
  it.each(Object.entries(tabbed))('opens the card again on a tab without a table (%s)', async (_name, tabs) => {
    const { rerender } = render(<Card>{tabs('details', ui())}</Card>);
    const card = document.querySelector<HTMLElement>('[data-card]')!;
    const show = async (tab: string, brackets: React.ReactNode) => {
      rerender(<Card>{tabs(tab, brackets)}</Card>);
      await Promise.resolve();
      return askedWidth(card);
    };
    expect(askedWidth(card)).toBe('');
    expect(await show('brackets', ui())).toBe('700px');
    expect(await show('details', ui())).toBe('');
    expect(await show('brackets', ui())).toBe('700px');
    // The last row is deleted, then the tab is left.
    expect(await show('brackets', <p>No brackets</p>)).toBe('700px');
    expect(await show('details', <p>No brackets</p>)).toBe('');
  });

  it('keeps the width on another tab when the table stands outside the tabs', async () => {
    const { rerender } = render(<Card>{ui()}{tabbed.Tabs('brackets', null)}</Card>);
    rerender(<Card>{ui()}{tabbed.Tabs('details', null)}</Card>);
    await Promise.resolve();
    expect(askedWidth(document.querySelector<HTMLElement>('[data-card]')!)).toBe('700px');
  });

  it('keeps room for the widest paging row, so turning the page moves no column', () => {
    paging = 720;
    const paged = { totalItems: 95, pagination: true } as const;
    const { rerender } = render(ui({ ...paged, currentPage: 1 }));
    const before = tableWidth();
    expect(before).toBeGreaterThanOrEqual(720);
    rerender(ui({ ...paged, data: page(4), currentPage: 4 }));
    expect(tableWidth()).toBe(before);
  });

  it('gives a table in the detail row of another a card of its own', () => {
    render(inList(ui({ expandedRowRender: () => ui({ id: `${id}-inner` }) })));
    expect(Array.from(document.querySelectorAll<HTMLElement>('.datatable-container'), askedWidth)).toEqual(['', '700px']);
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
