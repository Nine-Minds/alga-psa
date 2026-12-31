import { describe, expect, it } from 'vitest';
import {
  buildListViewSettingsSchema,
  clientListViewFiltersSchema,
  contactListViewFiltersSchema,
  normalizeListColumns,
} from '@alga-psa/list-views';
import { createClientListViewAdapter, createContactListViewAdapter } from './clientListViewAdapters';
import { CLIENT_LIST_COLUMNS, CONTACT_LIST_COLUMNS } from './clientListColumns';

describe('client list view adapter', () => {
  const adapter = createClientListViewAdapter({ defaultPageSize: 10, knownTags: new Set(['vip', 'msp']) });
  const schema = buildListViewSettingsSchema(clientListViewFiltersSchema);

  it('round-trips filters, sort, page size and widths', () => {
    const live = {
      filters: { status: 'all' as const, clientType: 'company' as const, lifecycle: 'prospect' as const, tags: ['vip'] },
      sort: { by: 'created_at', direction: 'desc' as const },
      pageSize: 50,
      columnSizing: { client_name: 280 },
    };
    const captured = adapter.capture(live);
    expect(schema.safeParse(captured).success).toBe(true);
    const applied = adapter.apply(captured, { ...live, filters: {}, pageSize: 10, columnSizing: undefined });
    expect(applied).toEqual({ ...live, ...normalizeListColumns(CLIENT_LIST_COLUMNS.columns) });
    expect(adapter.differs(applied, captured)).toBe(false);
    expect(adapter.differs({ ...applied, filters: { ...applied.filters, lifecycle: 'former' } }, captured)).toBe(true);
  });

  it('drops tags that no longer exist but keeps them while tags are still loading', () => {
    expect(adapter.sanitize({ filters: { tags: ['vip', 'gone'] } }).settings.filters).toEqual({ tags: ['vip'] });
    const loading = createClientListViewAdapter({ defaultPageSize: 10 });
    expect(loading.sanitize({ filters: { tags: ['vip', 'gone'] } }).dropped).toEqual([]);
  });

  it('gives older widths-only views the original layout and keeps the optional columns hidden', () => {
    const stored = { columns: { sizing: { client_name: 280 } } };
    const applied = adapter.apply(stored, { filters: {}, sort: { by: 'client_name', direction: 'asc' }, pageSize: 10 });
    expect(applied.columnOrder).toEqual([
      'checkbox', 'client_name', 'created_at', 'client_type', 'phone_no', 'address',
      'account_manager_full_name', 'url', 'tags', 'actions',
    ]);
    expect(applied.columnVisibility).toMatchObject({
      location_email: false, city: false, state_province: false, country_name: false,
    });
    expect(applied.columnSizing).toEqual({ client_name: 280 });
    expect(adapter.differs(applied, stored)).toBe(false);
  });

  it('restores saved column changes and only flags meaningful visibility and order differences', () => {
    const stored = {
      columns: {
        visibility: { location_email: true, phone_no: false, checkbox: false, actions: false, retired: true },
        order: ['actions', 'retired', 'phone_no', 'location_email', 'location_email', 'client_name', 'checkbox'],
      },
    };
    const live = adapter.apply(stored, { filters: {}, sort: { by: 'client_name', direction: 'asc' }, pageSize: 10 });
    expect(live.columnOrder).toEqual([
      'checkbox', 'location_email', 'client_name', 'created_at', 'client_type',
      'address', 'account_manager_full_name', 'url', 'tags', 'actions',
    ]);
    expect(live.columnVisibility).toMatchObject({ location_email: true, phone_no: false, checkbox: true, actions: true });
    expect(live.columnVisibility).not.toHaveProperty('retired');
    expect(adapter.differs(live, stored)).toBe(false);
    const equivalent = { ...live, columnVisibility: stored.columns.visibility, columnOrder: stored.columns.order };
    expect(adapter.differs(equivalent, stored)).toBe(false);
    expect(adapter.capture(equivalent).columns).toEqual(adapter.capture(live).columns);
    expect(adapter.differs({ ...live, columnOrder: ['client_name', 'location_email'] }, stored)).toBe(true);
    expect(adapter.differs({ ...live, columnVisibility: { ...live.columnVisibility, city: true } }, stored)).toBe(true);
  });
});

describe('contact list view adapter', () => {
  const adapter = createContactListViewAdapter({ defaultPageSize: 10, knownTags: new Set(['vip']) });
  const schema = buildListViewSettingsSchema(contactListViewFiltersSchema);

  it('round-trips and flags drift; the baseline is active contacts by name', () => {
    const live = {
      filters: { status: 'inactive' as const, tags: ['vip'] },
      sort: { by: 'email', direction: 'desc' as const },
      pageSize: 25,
    };
    const captured = adapter.capture(live);
    expect(schema.safeParse(captured).success).toBe(true);
    const applied = adapter.apply(captured, { ...live, filters: {} });
    expect(adapter.differs(applied, captured)).toBe(false);
    expect(adapter.differs({ ...applied, sort: { by: 'full_name', direction: 'asc' } }, captured)).toBe(true);

    const baseline = adapter.apply(null, live);
    expect(baseline.filters).toEqual({ status: 'active' });
    expect(baseline.sort).toEqual({ by: 'full_name', direction: 'asc' });
    expect(baseline.columnOrder).toEqual([
      'full_name', 'created_at', 'email', 'default_phone_number', 'primaryLocation', 'client_name', 'tags', 'actions',
    ]);
  });

  it('round-trips the Contacts layout and restores defaults when leaving the saved view', () => {
    const initial = adapter.apply(null, { filters: {}, sort: { by: 'full_name', direction: 'asc' }, pageSize: 10 });
    const settings = { columns: {
      visibility: { full_name: false, created_at: false, actions: false },
      order: ['actions', 'email', 'full_name'],
    } };
    const live = adapter.apply(settings, initial);
    expect(live.columnOrder).toEqual([
      'email', 'full_name', 'default_phone_number', 'primaryLocation', 'client_name', 'tags', 'actions',
    ]);
    expect(live.columnVisibility).toMatchObject({ full_name: true, created_at: false, actions: true });
    const captured = schema.parse(adapter.capture(live)) as ReturnType<typeof adapter.capture>;
    expect(adapter.apply(captured, initial)).toEqual(live);
    expect(adapter.differs(live, settings)).toBe(false);
    expect(adapter.apply(null, live)).toMatchObject(normalizeListColumns(CONTACT_LIST_COLUMNS.columns));
  });

  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  it('round-trips the client filter and flags a changed client', () => {
    const live = {
      filters: { status: 'active' as const, clientIds: [A, B] },
      sort: { by: 'full_name', direction: 'asc' as const },
      pageSize: 25,
    };
    const stored = schema.parse(adapter.capture(live)) as ReturnType<typeof adapter.capture>;
    expect(stored.filters).toEqual(live.filters);
    const applied = adapter.apply(stored, { ...live, filters: {} });
    expect(applied.filters.clientIds).toEqual([A, B]);
    expect(adapter.differs(applied, stored)).toBe(false);
    expect(adapter.differs({ ...applied, filters: { ...applied.filters, clientIds: [A] } }, stored)).toBe(true);
  });

  it('drops a client that is not known, but keeps it while clients are unverified', () => {
    const settings = { filters: { clientIds: [A, B] } };
    const verified = createContactListViewAdapter({ defaultPageSize: 10, knownClientIds: new Set([A]) });
    expect(verified.sanitize(settings)).toEqual({
      settings: { filters: { clientIds: [A] } },
      dropped: [{ field: 'clientIds', count: 1 }],
    });
    expect(adapter.sanitize(settings)).toEqual({ settings, dropped: [] });
  });

  it.each([{ filters: { status: 'inactive', tags: ['vip'] } }, {}])('still applies a view stored before the client filter: %j', (stored) => {
    const parsed = schema.parse(stored) as ReturnType<typeof adapter.capture>;
    const applied = adapter.apply(adapter.sanitize(parsed).settings, {
      filters: { clientIds: [A] }, sort: { by: 'email', direction: 'desc' }, pageSize: 25,
    });
    expect(applied.filters).toEqual({ status: 'active', ...stored.filters });
  });
});
