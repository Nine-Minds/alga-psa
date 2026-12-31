import { describe, expect, it } from 'vitest';
import type { ListColumn } from '@alga-psa/types';
import { moveListColumn, normalizeListColumns, setListColumnShown, splitListColumns } from './listColumns';

const column = (id: string, more: Partial<ListColumn> = {}): ListColumn => ({ id, labelKey: id, label: id, ...more });

const CATALOG = [
  column('select', { fixed: 'first' }),
  column('name', { required: true }),
  column('email'),
  column('phone'),
  column('city', { hiddenByDefault: true }),
  column('due', { addedLater: true }),
  column('actions', { fixed: 'last' }),
];
const ids = (columns: readonly ListColumn[]) => columns.map(({ id }) => id);

describe('normalizeListColumns', () => {
  it('gives the default columns without a choice', () => {
    const { columnVisibility, columnOrder } = normalizeListColumns(CATALOG);
    expect(columnOrder).toEqual(['select', 'name', 'email', 'phone', 'due', 'actions']);
    expect(columnVisibility).toMatchObject({ city: false, due: true });
  });

  it('keeps a stored order, with new columns behind it and the fixed ones at their ends', () => {
    expect(normalizeListColumns(CATALOG, { columnOrder: ['actions', 'phone', 'gone', 'phone', 'name', 'select'] }).columnOrder)
      .toEqual(['select', 'phone', 'name', 'email', 'due', 'actions']);
  });

  it('shows what can not be hidden, the record name first when the order does not know it', () => {
    const stored = { columnVisibility: { select: false, name: false, actions: false, email: false }, columnOrder: ['phone'] };
    expect(normalizeListColumns(CATALOG, stored).columnOrder).toEqual(['select', 'name', 'phone', 'actions']);
  });

  it('keeps a column hidden that joined after the choice was stored', () => {
    expect(normalizeListColumns(CATALOG, { columnVisibility: { email: true } }).columnVisibility.due).toBe(false);
    expect(normalizeListColumns(CATALOG, { columnVisibility: { due: true } }).columnVisibility.due).toBe(true);
  });
});

describe('changing the columns', () => {
  const start = normalizeListColumns(CATALOG);

  it('lists the shown columns in table order and never the fixed ones', () => {
    const { shown, hidden } = splitListColumns(CATALOG, { ...start, columnOrder: ['phone', 'name', 'email', 'due'] });
    expect(ids(shown)).toEqual(['phone', 'name', 'email', 'due']);
    expect(ids(hidden)).toEqual(['city']);
  });

  it('puts a column that comes back last, before the row menu', () => {
    const { columnVisibility, columnOrder } = setListColumnShown(CATALOG, start, 'city', true);
    expect(columnVisibility.city).toBe(true);
    expect(columnOrder).toEqual(['select', 'name', 'email', 'phone', 'due', 'city', 'actions']);
  });

  it('gives a column its old place back where the order keeps hidden columns', () => {
    const ordered = { ...start, columnOrder: ['name', 'city', 'email', 'phone', 'due'] };
    expect(setListColumnShown(CATALOG, ordered, 'city', true).columnOrder).toEqual(ordered.columnOrder);
  });

  it('moves a column among the shown ones and leaves every other one in place', () => {
    expect(moveListColumn(CATALOG, start, 'due', 1).columnOrder).toEqual(['select', 'name', 'due', 'email', 'phone', 'actions']);
    const withHidden = { ...start, columnOrder: ['number', 'name', 'email', 'city', 'phone', 'due'] };
    expect(moveListColumn(CATALOG, withHidden, 'email', 2).columnOrder).toEqual(['number', 'name', 'phone', 'city', 'email', 'due']);
  });

  it('moves the record name, and lets another column stand before it', () => {
    expect(moveListColumn(CATALOG, start, 'name', 2).columnOrder).toEqual(['select', 'email', 'phone', 'name', 'due', 'actions']);
    const dueFirst = moveListColumn(CATALOG, start, 'due', 0);
    expect(dueFirst.columnOrder).toEqual(['select', 'due', 'name', 'email', 'phone', 'actions']);
    // What a view stores is what it opens with.
    expect(normalizeListColumns(CATALOG, dueFirst)).toEqual(dueFirst);
  });

  it('does not move a fixed column, or a column past an end', () => {
    expect(moveListColumn(CATALOG, start, 'select', 1)).toBe(start);
    expect(moveListColumn(CATALOG, start, 'name', -1)).toBe(start);
    expect(moveListColumn(CATALOG, start, 'due', 4)).toBe(start);
  });
});
