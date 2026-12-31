// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DataTable } from './DataTable';
import type { ColumnDefinition } from '@alga-psa/types';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '' }),
}));

type Row = { id: string; sku: string; due: string };

const columns: ColumnDefinition<Row>[] = [
  { title: 'SKU', dataIndex: 'sku' },
  { title: 'Due', dataIndex: 'due' },
];

function columnValues(column: 'sku' | 'due'): string[] {
  const index = column === 'sku' ? 0 : 1;
  return screen
    .getAllByRole('row')
    .slice(1) // drop the header row
    .map((row) => row.querySelectorAll('td')[index]?.textContent?.trim() ?? '');
}

function sortBy(title: string): void {
  fireEvent.click(screen.getByText(title));
}

describe('DataTable client-side sorting', () => {
  // 'FTS-00049' parses as the year 2049 and 'FTS-00050' as 1950, so comparing
  // these as timestamps ordered SKUs backwards.
  it('orders SKU-shaped text as text, not as half-parsed dates', () => {
    const data: Row[] = [
      { id: '1', sku: 'FTS-00050', due: '2026-01-01' },
      { id: '2', sku: 'FTS-00049', due: '2026-01-02' },
    ];
    render(<DataTable id="skus" data={data} columns={columns} pagination={false} />);

    sortBy('SKU');
    expect(columnValues('sku')).toEqual(['FTS-00049', 'FTS-00050']);

    sortBy('SKU');
    expect(columnValues('sku')).toEqual(['FTS-00050', 'FTS-00049']);
  });

  // Guarding the date path must not be so strict that real formatted dates
  // fall back to alphabetical ordering ('Apr ...' before 'Jan ...').
  it('orders month-name dates chronologically rather than alphabetically', () => {
    const data: Row[] = [
      { id: '1', sku: 'A', due: 'Jan 30, 2026' },
      { id: '2', sku: 'B', due: 'Apr 2, 2026' },
      { id: '3', sku: 'C', due: 'Feb 11, 2026' },
    ];
    render(<DataTable id="dates" data={data} columns={columns} pagination={false} />);

    sortBy('Due');
    expect(columnValues('due')).toEqual(['Jan 30, 2026', 'Feb 11, 2026', 'Apr 2, 2026']);

    sortBy('Due');
    expect(columnValues('due')).toEqual(['Apr 2, 2026', 'Feb 11, 2026', 'Jan 30, 2026']);
  });

  it('orders ISO timestamps chronologically', () => {
    const data: Row[] = [
      { id: '1', sku: 'A', due: '2026-03-01T09:00:00Z' },
      { id: '2', sku: 'B', due: '2026-01-15T22:30:00Z' },
      { id: '3', sku: 'C', due: '2026-01-15T08:00:00Z' },
    ];
    render(<DataTable id="iso" data={data} columns={columns} pagination={false} />);

    sortBy('Due');
    expect(columnValues('due')).toEqual([
      '2026-01-15T08:00:00Z',
      '2026-01-15T22:30:00Z',
      '2026-03-01T09:00:00Z',
    ]);
  });
});
