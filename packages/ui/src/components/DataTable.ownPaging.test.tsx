// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DataTable } from './DataTable';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; count?: number }) =>
      options?.defaultValue?.replace('{{count}}', String(options.count)) ?? '',
  }),
}));
vi.mock('./CustomSelect', () => ({
  default: ({ value, onValueChange }: { value: string; onValueChange: (value: string) => void }) => (
    <button role="combobox" onClick={() => onValueChange('25')}>{value}</button>
  ),
}));

const makeRows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: String(index), name: `Row ${String(index).padStart(2, '0')}` }));
const columns = [{ title: 'Name', dataIndex: 'name' }];
const rows = makeRows(60);

const firstRow = () => document.querySelector('tbody td')?.textContent;
const openPage = (page: number) => fireEvent.click(screen.getByRole('button', { name: String(page) }));

describe('DataTable paging the table owns', () => {
  it('keeps its page when the parent renders again with an inline size handler', () => {
    const table = () => <DataTable id="own" data={rows} columns={columns} onItemsPerPageChange={() => {}} />;
    const view = render(table());
    openPage(3);
    expect(firstRow()).toBe('Row 20');
    view.rerender(table());
    expect(firstRow()).toBe('Row 20');
  });

  it('applies a new size and goes to page 1', () => {
    render(<DataTable id="own" data={rows} columns={columns} showPageSizeChoice />);
    openPage(3);
    fireEvent.click(screen.getByRole('combobox'));
    expect(firstRow()).toBe('Row 00');
    expect(document.querySelectorAll('tbody tr')).toHaveLength(25);
  });

  it('goes to page 1 when the user sorts', () => {
    render(<DataTable id="own" data={rows} columns={columns} initialSorting={[{ id: 'name', desc: false }]} showPageSizeChoice />);
    openPage(3);
    fireEvent.click(screen.getByText('Name'));
    expect(firstRow()).toBe('Row 59');
  });

  it('stays on the last page when the rows shrink, and waits out a reload', () => {
    const view = render(<DataTable id="own" data={rows} columns={columns} showPageSizeChoice />);
    openPage(6);
    expect(firstRow()).toBe('Row 50');
    view.rerender(<DataTable id="own" data={[]} columns={columns} showPageSizeChoice />);
    view.rerender(<DataTable id="own" data={rows} columns={columns} showPageSizeChoice />);
    expect(firstRow()).toBe('Row 50');
    view.rerender(<DataTable id="own" data={makeRows(25)} columns={columns} showPageSizeChoice />);
    expect(firstRow()).toBe('Row 20');
  });

  it('goes to page 1 when resetPageKey changes', () => {
    const view = render(<DataTable id="own" data={rows} columns={columns} resetPageKey="a" showPageSizeChoice />);
    openPage(3);
    view.rerender(<DataTable id="own" data={rows} columns={columns} resetPageKey="b" showPageSizeChoice />);
    expect(firstRow()).toBe('Row 00');
  });

  it('leaves the page to the caller when currentPage is passed', () => {
    const onPageChange = vi.fn();
    const props = { id: 'server', data: rows.slice(0, 10), columns, totalItems: 60, onPageChange };
    const view = render(<DataTable {...props} currentPage={3} resetPageKey="a" />);
    expect(screen.getByText('Page 3 of 6')).toBeTruthy();
    view.rerender(<DataTable {...props} currentPage={3} resetPageKey="b" />);
    expect(screen.getByText('Page 3 of 6')).toBeTruthy();
    view.rerender(<DataTable {...props} currentPage={2} resetPageKey="b" />);
    expect(screen.getByText('Page 2 of 6')).toBeTruthy();
  });

  it('shows the page-size choice outside the preferences provider only when asked', () => {
    const view = render(<DataTable id="own" data={rows} columns={columns} />);
    expect(screen.getByText('Page 1 of 6')).toBeTruthy();
    view.rerender(<DataTable id="own" data={rows} columns={columns} showPageSizeChoice />);
    expect(screen.queryByText('Page 1 of 6')).toBeNull();
    expect(screen.getByRole('button', { name: '6' })).toBeTruthy();
  });
});
