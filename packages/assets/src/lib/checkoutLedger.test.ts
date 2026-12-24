import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  lightRows: [] as any[],
  assetRows: [] as any[],
  checkoutRows: [] as any[],
  readableAssets: new Set<string>(),
  permittedClients: new Set<string>(),
  filterCalls: [] as any[],
  tables: {} as Record<string, any[]>,
}));

vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: vi.fn(async () => ({})),
  projectReadableAssets: vi.fn(async (_t: unknown, _tenant: string, _ctx: unknown, assets: any[]) =>
    assets.filter((a) => h.readableAssets.has(a.asset_id))),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => ({ permits: async (_r: string, id: string) => h.permittedClients.has(id) })),
}));
vi.mock('@alga-psa/shared/models/assetCheckoutModel', async () => {
  const filters = await import('../../../../shared/models/checkoutLedgerFilters');
  return {
    CHECKOUT_ITEM_KINDS: ['asset', 'license', 'product'],
    CHECKOUT_HOLDER_KINDS: ['contact', 'user', 'location', 'asset', 'client'],
    CHECKOUT_LIST_STATUSES: filters.CHECKOUT_LIST_STATUSES,
    CHECKOUT_ACCEPTANCE_FILTER_STATES: filters.CHECKOUT_ACCEPTANCE_FILTER_STATES,
    applyCheckoutLedgerFilters: (q: any, f: any, kinds: any, tz: string) => { h.filterCalls.push({ f, kinds, tz }); return q; },
    isCheckoutOverdue: (row: any) => row.state === 'open' && !row.checked_in_at && Boolean(row.expected_checkin_at) && new Date(row.expected_checkin_at) < new Date(),
    resolveCheckoutTimezone: vi.fn(async () => 'UTC'),
  };
});
vi.mock('./assetHolderDisplay', () => ({
  resolveAssetHolderDisplays: vi.fn(async (_t: unknown, _tenant: string, _u: unknown, refs: any[]) =>
    new Map(refs.map((r) => [r.asset_id, { holder_name: `${r.holder_kind} holder`, holder_client_id: null }]))),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => {
      const chain: any = {
        select: (..._cols: string[]) => chain,
        orderByRaw: () => chain,
        orderBy: () => chain,
        whereIn: (_c: string, ids: string[]) => { chain._ids = ids; return chain; },
        then: (resolve: any) => {
          const base = name === 'checkouts as co' ? h.lightRows
            : name === 'checkouts' ? h.checkoutRows.filter((r) => chain._ids?.includes(r.checkout_id))
            : name === 'assets' ? h.assetRows.filter((r) => chain._ids?.includes(r.asset_id))
            : (h.tables[name] ?? []);
          resolve(base);
        },
      };
      return chain;
    },
  }),
}));

import { loadCheckoutLedgerExport, loadCheckoutLedgerPage, normalizeCheckoutLedgerQuery, CHECKOUT_LEDGER_EXPORT_ROW_CAP } from './checkoutLedger';

const USER = { user_id: 'u1', user_type: 'internal' } as any;
const ALL_PERMS = { asset: true, license: true, product: true };
const C1 = '11111111-1111-4111-8111-111111111111';

function seed() {
  h.lightRows = [
    { checkout_id: 'co-a1', item_kind: 'asset', item_id: 'as-1', client_id: C1 },
    { checkout_id: 'co-a2', item_kind: 'asset', item_id: 'as-hidden', client_id: C1 },
    { checkout_id: 'co-l1', item_kind: 'license', item_id: 'li-1', client_id: C1 },
    { checkout_id: 'co-p1', item_kind: 'product', item_id: 'pr-1', client_id: 'c-out-of-scope' },
    { checkout_id: 'co-p2', item_kind: 'product', item_id: 'pr-1', client_id: C1 },
  ];
  h.assetRows = [
    { asset_id: 'as-1', client_id: C1, name: 'Laptop 14', asset_tag: 'T-1' },
    { asset_id: 'as-hidden', client_id: C1, name: 'Secret box', asset_tag: 'T-2' },
  ];
  const base = { quantity: 1, client_id: C1, checked_out_at: new Date('2026-11-01T00:00:00Z'), checked_out_by: 'u1', checked_in_at: null, state: 'open', source: 'manual', acceptance_state: 'not_required', checkout_note: null, expected_checkin_at: null };
  h.checkoutRows = [
    { ...base, checkout_id: 'co-a1', item_kind: 'asset', item_id: 'as-1', holder_kind: 'contact', holder_id: 'h1', expected_checkin_at: new Date('2026-11-05T00:00:00Z') },
    { ...base, checkout_id: 'co-a2', item_kind: 'asset', item_id: 'as-hidden', holder_kind: 'user', holder_id: 'h2' },
    { ...base, checkout_id: 'co-l1', item_kind: 'license', item_id: 'li-1', holder_kind: 'user', holder_id: 'h2' },
    { ...base, checkout_id: 'co-p1', item_kind: 'product', item_id: 'pr-1', holder_kind: 'location', holder_id: 'h3', client_id: 'c-out-of-scope' },
    { ...base, checkout_id: 'co-p2', item_kind: 'product', item_id: 'pr-1', holder_kind: 'location', holder_id: 'h3', quantity: 3 },
  ];
  h.tables = {
    software_licenses: [{ license_id: 'li-1', name: 'Office 365' }],
    service_catalog: [{ service_id: 'pr-1', service_name: 'USB-C Dock' }],
    clients: [{ client_id: C1, client_name: 'Acme Corp' }, { client_id: 'c-out-of-scope', client_name: 'Hidden Co' }],
    users: [{ user_id: 'u1', first_name: 'Dee', last_name: 'Dispatcher' }],
  };
  h.readableAssets = new Set(['as-1']);
  h.permittedClients = new Set([C1]);
  h.filterCalls = [];
}

describe('checkout ledger read model (F068)', () => {
  beforeEach(seed);

  it('excludes rows the user cannot read from the table and the count', async () => {
    const page = await loadCheckoutLedgerPage({} as any, 't1', USER, ALL_PERMS, {});
    expect(page.rows.map((r) => r.checkout_id)).toEqual(['co-a1', 'co-l1', 'co-p2']);
    expect(page.total).toBe(3);
    expect(JSON.stringify(page)).not.toContain('Secret box');
    expect(JSON.stringify(page)).not.toContain('Hidden Co');
  });

  it('excludes the same rows from the export', async () => {
    const out = await loadCheckoutLedgerExport({} as any, 't1', USER, ALL_PERMS, {});
    expect(out.rows).toHaveLength(3);
    expect(out.total).toBe(3);
    expect(out.truncated).toBe(false);
    expect(out.cap).toBe(CHECKOUT_LEDGER_EXPORT_ROW_CAP);
    expect(JSON.stringify(out)).not.toContain('Secret box');
  });

  it('resolves display names for item, holder, client and actor, and export rows carry no ids', async () => {
    const page = await loadCheckoutLedgerPage({} as any, 't1', USER, ALL_PERMS, {});
    const byId = Object.fromEntries(page.rows.map((r) => [r.checkout_id, r]));
    expect(byId['co-a1']).toMatchObject({ item_name: 'Laptop 14', holder_name: 'contact holder', client_name: 'Acme Corp', checked_out_by_name: 'Dee Dispatcher', is_overdue: true });
    expect(byId['co-l1'].item_name).toBe('Office 365');
    expect(byId['co-p2']).toMatchObject({ item_name: 'USB-C Dock', quantity: 3 });

    const out = await loadCheckoutLedgerExport({} as any, 't1', USER, ALL_PERMS, {});
    for (const row of out.rows) {
      expect(Object.keys(row).filter((k) => k.endsWith('_id') || k === 'id')).toEqual([]);
    }
  });

  it('lists only the item kinds the caller holds a read permission for', async () => {
    await loadCheckoutLedgerPage({} as any, 't1', USER, { asset: true, license: false, product: false }, {});
    expect(h.filterCalls[0].kinds).toEqual(['asset']);
  });

  it('passes the filters through to the shared S35 filter builder and pages server-side', async () => {
    const page = await loadCheckoutLedgerPage({} as any, 't1', USER, ALL_PERMS, {
      item_kind: 'asset', holder_kind: 'contact', client_id: C1, status: 'overdue', acceptance: 'pending', from: '2026-11-01', to: '2026-11-30', page: 2, limit: 2,
    });
    expect(h.filterCalls[0].f).toMatchObject({ item_kind: 'asset', holder_kind: 'contact', client_id: C1, status: 'overdue', acceptance: 'pending', from: '2026-11-01', to: '2026-11-30' });
    expect(page.rows.map((r) => r.checkout_id)).toEqual(['co-p2']);
    expect(page.total).toBe(3);
  });
});

describe('normalizeCheckoutLedgerQuery', () => {
  it('drops invalid filters, clamps paging and whitelists the sort', () => {
    const q = normalizeCheckoutLedgerQuery({
      item_kind: 'bogus' as any, client_id: 'not-a-uuid', status: 'nope' as any, from: 'yesterday', to: '2026-12-01',
      page: -3, limit: 5000, sort_by: 'drop table' as any, sort_dir: 'sideways' as any,
    });
    expect(q).toEqual({ to: '2026-12-01', page: 1, limit: 100, sort_by: 'checked_out_at', sort_dir: 'desc' });
  });
});
