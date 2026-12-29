// @vitest-environment node

import { describe, expect, it } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { computeColumnFit, getColumnLayout } from '@alga-psa/ui/components/dataTableColumnFit';

// Same order, ids, dataIndexes, marks, kinds and (Xero) titles as the grid's `columns` useMemo.
const columns: ColumnDefinition<any>[] = [
  { title: 'Save', dataIndex: 'selected', kind: 'selection', keep: 'always' },
  { title: 'Alga service', dataIndex: 'name', kind: 'name', keep: 'always' },
  { title: 'Map to', dataIndex: 'kindId', kind: 'control', keep: 2 },
  { title: 'Xero target', dataIndex: 'externalId', kind: 'control', keep: 1 },
  { title: 'Ignore', dataIndex: 'ignored', kind: 'selection', keep: 'always' },
  { title: 'Status', dataIndex: 'id', kind: 'status', keep: 'always' },
];
// What the browser measures for the two checkbox columns, whose header is the widest part.
const measured = { selected: 56, ignored: 66 };
const fit = (width: number) => computeColumnFit(columns, width, getColumnLayout(columns, width), { measured });

const visible = (width: number) => fit(width).visibleColumnIds;

describe('bulk mapping grid column fit', () => {
  it.each([786, 966, 1134, 1510])('keeps all six columns visible at %ipx', (width) => {
    expect(visible(width)).toEqual(['selected', 'name', 'kindId', 'externalId', 'ignored', 'id']);
  });

  it('hides Map to first, then the target', () => {
    expect(visible(640)).toEqual(['selected', 'name', 'externalId', 'ignored', 'id']);
    expect(visible(590)).toEqual(['selected', 'name', 'ignored', 'id']);
  });

  // Status is the only place that shows a row's save error, so it scrolls rather than hides.
  it.each([400, 278])('keeps Save, the service, Ignore and Status at %ipx, with Ignore in view', (width) => {
    const { visibleColumnIds, widths } = fit(width);
    expect(visibleColumnIds).toEqual(['selected', 'name', 'ignored', 'id']);
    expect(widths.selected + widths.name + widths.ignored).toBeLessThanOrEqual(width);
  });
});
