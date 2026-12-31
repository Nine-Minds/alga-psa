import { describe, expect, it } from 'vitest';
import { assetListViewFiltersSchema, buildListViewSettingsSchema, normalizeListColumns } from '@alga-psa/list-views';
import { assetListColumns } from './assetListColumns';
import { createAssetListViewAdapter, DEFAULT_ASSET_LIST_SORT } from './assetListViewAdapter';

const CLIENT = 'c0000000-0000-4000-8000-000000000001';

const adapterFor = (checkoutEnabled: boolean) => createAssetListViewAdapter({
  defaultPageSize: 10,
  columnCatalog: assetListColumns(checkoutEnabled),
  knownClientIds: new Set([CLIENT]),
});
const adapter = adapterFor(false);
const schema = buildListViewSettingsSchema(assetListViewFiltersSchema);
const start = { filters: {}, sort: DEFAULT_ASSET_LIST_SORT, pageSize: 10 };

describe('asset list view adapter', () => {
  it('round-trips filter chips, sort, page size and columns', () => {
    const live = {
      filters: { statuses: ['active'], types: ['server'], clientIds: [CLIENT], agentStatuses: ['offline'], rmmManaged: ['managed'] },
      sort: { by: 'name', direction: 'asc' as const },
      pageSize: 25,
      columnSizing: { name: 260 },
      ...normalizeListColumns(assetListColumns(false).columns, {
        columnVisibility: { agent: false, patching: false, coverage: false, client_name: false, location: false, status: true, asset_tag: true },
        columnOrder: ['name', 'status', 'asset_tag'],
      }),
    };
    const captured = adapter.capture(live);
    expect(schema.safeParse(captured).success).toBe(true);

    const applied = adapter.apply(captured, start);
    expect(applied.filters).toEqual(live.filters);
    expect(applied.columnOrder).toEqual(['select', 'name', 'status', 'asset_tag', 'actions']);
    expect(adapter.differs(applied, captured)).toBe(false);
    expect(adapter.differs({ ...applied, columnOrder: ['name', 'asset_tag', 'status'] }, captured)).toBe(true);
  });

  it.each([
    [false, ['select', 'name', 'agent', 'patching', 'coverage', 'client_name', 'location', 'actions']],
    [true, ['select', 'name', 'agent', 'patching', 'coverage', 'client_name', 'held_by', 'due', 'location', 'actions']],
  ])('opens with the default columns and unchanged, with asset checkout %s', (checkoutEnabled, order) => {
    const baseline = adapterFor(checkoutEnabled).apply(null, { ...start, filters: { statuses: ['active'] } });
    expect(baseline.filters).toEqual({});
    expect(baseline.columnOrder).toEqual(order);
    expect(adapterFor(checkoutEnabled).differs(start, null)).toBe(false);
  });

  it('ignores retired columns, and always shows the name, the checkbox and the row menu', () => {
    const settings = { columns: { visibility: { retired: true, name: false, status: true }, order: ['retired', 'status'] } };
    expect(adapter.apply(settings, start).columnOrder?.slice(0, 3)).toEqual(['select', 'name', 'status']);
    expect(adapter.apply(settings, start).columnOrder?.at(-1)).toBe('actions');
  });

  it('does not add Held by and Due to a view saved before asset checkout', () => {
    const settings = { columns: { visibility: { name: true, contact_name: true }, order: ['name', 'contact_name'] } };
    const { columnVisibility } = adapterFor(true).apply(settings, start);
    expect(columnVisibility).toMatchObject({ held_by: false, due: false });
    expect(columnVisibility).not.toHaveProperty('contact_name');
  });

  it('drops clients that no longer exist', () => {
    const { settings, dropped } = adapter.sanitize({ filters: { clientIds: [CLIENT, 'c-gone'] } });
    expect(settings.filters).toEqual({ clientIds: [CLIENT] });
    expect(dropped).toEqual([{ field: 'clientIds', count: 1 }]);
  });
});
