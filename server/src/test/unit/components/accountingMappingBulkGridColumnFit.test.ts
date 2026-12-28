// @vitest-environment node

import { describe, expect, it } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { computeColumnFit, getColumnLayout } from '@alga-psa/ui/components/dataTableColumnFit';

// Same order, ids, dataIndexes, marks, sizes and (Xero) titles as the grid's `columns` useMemo.
const columns: ColumnDefinition<any>[] = [
  { title: 'Save', dataIndex: 'selected', keep: 'always', width: '72px', minWidth: '72px' },
  { title: 'Alga service', dataIndex: 'name', keep: 'always', minWidth: '120px' },
  { title: 'Map to', dataIndex: 'kindId', keep: 2, minWidth: '140px' },
  { title: 'Xero target', dataIndex: 'externalId', keep: 1, minWidth: '200px' },
  { title: 'Ignore', dataIndex: 'ignored', keep: 'always', width: '72px', minWidth: '72px' },
  { title: 'Status', dataIndex: 'id', keep: 'always', minWidth: '110px' },
];

const visible = (width: number) => computeColumnFit(columns, width, getColumnLayout(columns, width)).visibleColumnIds;

describe('bulk mapping grid column fit', () => {
  it.each([786, 966, 1134, 1510])('keeps all six columns visible at %ipx', (width) => {
    expect(visible(width)).toEqual(['selected', 'name', 'kindId', 'externalId', 'ignored', 'id']);
  });

  it('hides Map to first, then the target', () => {
    expect(visible(640)).toEqual(['selected', 'name', 'externalId', 'ignored', 'id']);
    expect(visible(500)).toEqual(['selected', 'name', 'ignored', 'id']);
  });

  // Status is the only place that shows a row's save error, so it scrolls rather than hides.
  it.each([400, 278])('keeps Save, the service, Ignore and Status at %ipx, with Ignore in view', (width) => {
    const { visibleColumnIds, sizeOverrides } = computeColumnFit(columns, width, getColumnLayout(columns, width));
    expect(visibleColumnIds).toEqual(['selected', 'name', 'ignored', 'id']);
    expect(144 + (sizeOverrides.name ?? 0)).toBeLessThanOrEqual(width);
  });
});
