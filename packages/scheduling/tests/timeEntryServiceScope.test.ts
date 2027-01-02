import { beforeEach, describe, expect, it, vi } from 'vitest';

type ScopeState = {
  blocks: Array<{ block_id: string }>;
  scopes: Array<{
    block_id: string;
    service_id: string;
    item_kind?: string | null;
    billing_method?: string | null;
    is_active?: boolean | null;
  }>;
  lineRows: Array<{ service_id: string }>;
  fail?: boolean;
  futureBlocks?: boolean;
};

const state: ScopeState = { blocks: [], scopes: [], lineRows: [] };

const calls: string[] = [];
const queryFilters: Array<Record<string, unknown>[]> = [];
const tenantJoins: Array<{ table: string; options?: Record<string, unknown> }> = [];

function makeBuilder(table: string) {
  const filters: Record<string, unknown>[] = [];
  const builder: any = {
    where(next: unknown) {
      filters.push({ type: 'where', next });
      if (typeof next === 'function') next.call(builder);
      return builder;
    },
    whereNull(column: string) {
      filters.push({ type: 'whereNull', column });
      return builder;
    },
    orWhere(column: string, operator: string, value: unknown) {
      filters.push({ type: 'orWhere', column, operator, value });
      return builder;
    },
    whereIn(_column: string, values: string[]) {
      filters.push({ type: 'whereIn', values });
      return builder;
    },
    whereRaw() {
      return builder;
    },
    orderBy() {
      return builder;
    },
    select() {
      if (state.fail) return Promise.reject(new Error('db offline'));
      calls.push(table);
      queryFilters.push(filters);
      if (table === 'hour_blocks') {
        return Promise.resolve(state.futureBlocks ? [] : state.blocks);
      }
      if (table.startsWith('hour_block_service_scopes')) {
        const scoped = filters.find((f) => f.type === 'whereIn');
        const blockIds = new Set((scoped?.values as string[]) ?? []);
        return Promise.resolve(state.scopes.filter((row) => blockIds.has(row.block_id)));
      }
      if (table === 'client_contracts as cc') return Promise.resolve(state.lineRows);
      return Promise.resolve([]);
    },
  };
  return builder;
}

vi.mock('@alga-psa/db', () => ({
  resolveTenantToday: vi.fn(async () => ({ toString: () => '2026-12-28' })),
  tenantDb: () => ({
    table: (name: string) => makeBuilder(name),
    tenantJoin: (_query: unknown, table: string, _left: string, _right: string, options?: Record<string, unknown>) => {
      tenantJoins.push({ table, options });
    },
  }),
}));

const { fetchTimeEntryServiceScope } = await import('../src/lib/timeEntryServiceScope');

describe('fetchTimeEntryServiceScope', () => {
  beforeEach(() => {
    state.blocks = [];
    state.scopes = [];
    state.lineRows = [];
    state.fail = undefined;
    state.futureBlocks = false;
    calls.length = 0;
    queryFilters.length = 0;
    tenantJoins.length = 0;
  });

  it('returns an empty scope without a client', async () => {
    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: '' });
    expect(scope).toEqual({ coversAllLabor: false, inScopeServiceIds: new Set(), orderedCandidateServiceIds: [] });
  });

  it('orders block-covered services FIFO before deduped contract-line services', async () => {
    state.blocks = [{ block_id: 'b1' }, { block_id: 'b2' }];
    state.scopes = [
      { block_id: 'b1', service_id: 'svc-block-1', item_kind: 'service', billing_method: 'hourly', is_active: true },
      { block_id: 'b2', service_id: 'svc-block-2', item_kind: 'service', billing_method: 'hourly', is_active: true },
      { block_id: 'b2', service_id: 'svc-both', item_kind: 'service', billing_method: 'hourly', is_active: true },
    ];
    state.lineRows = [{ service_id: 'svc-line' }, { service_id: 'svc-both' }];

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope.coversAllLabor).toBe(false);
    expect(scope.orderedCandidateServiceIds).toEqual(['svc-block-1', 'svc-block-2', 'svc-both', 'svc-line']);
    expect([...scope.inScopeServiceIds].sort()).toEqual(['svc-block-1', 'svc-block-2', 'svc-both', 'svc-line']);
  });

  it('flags coversAllLabor when a drawable block has no scope rows', async () => {
    state.blocks = [{ block_id: 'b1' }, { block_id: 'b2' }];
    state.scopes = [
      { block_id: 'b1', service_id: 'svc-block-1', item_kind: 'service', billing_method: 'hourly', is_active: true },
    ];

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope.coversAllLabor).toBe(true);
    expect(scope.orderedCandidateServiceIds).toEqual(['svc-block-1']);
  });

  it('uses the tenant-local date and excludes blocks that are not yet valid', async () => {
    state.blocks = [{ block_id: 'future-block' }];
    state.futureBlocks = true;

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope.coversAllLabor).toBe(false);
    const hourBlockFilters = queryFilters[0];
    expect(hourBlockFilters).toContainEqual({ type: 'orWhere', column: 'valid_from', operator: '<=', value: '2026-12-28' });
    expect(hourBlockFilters).toContainEqual({ type: 'orWhere', column: 'expiration_date', operator: '>=', value: '2026-12-28' });
  });

  it('requires active contract lines', async () => {
    await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    const lineFilters = queryFilters.find((filters) => filters.some((filter) => {
      return filter.type === 'where' && (filter.next as Record<string, unknown>)?.['cl.is_active'] === true;
    }));
    expect(lineFilters).toBeDefined();
  });

  it('does not treat inactive or non-hourly scope rows as unscoped blocks', async () => {
    state.blocks = [{ block_id: 'b1' }, { block_id: 'b2' }];
    state.scopes = [
      { block_id: 'b1', service_id: 'retired-service', item_kind: 'service', billing_method: 'hourly', is_active: false },
      { block_id: 'b2', service_id: 'fixed-service', item_kind: 'service', billing_method: 'fixed', is_active: true },
    ];

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope.coversAllLabor).toBe(false);
    expect(scope.orderedCandidateServiceIds).toEqual([]);
  });

  it('keeps active hourly scope services while excluding invalid catalog rows', async () => {
    state.blocks = [{ block_id: 'b1' }];
    state.scopes = [
      { block_id: 'b1', service_id: 'active-service', item_kind: 'service', billing_method: 'hourly', is_active: true },
      { block_id: 'b1', service_id: 'inactive-service', item_kind: 'service', billing_method: 'hourly', is_active: false },
      { block_id: 'b1', service_id: 'missing-service', item_kind: null, billing_method: null, is_active: null },
    ];

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope.coversAllLabor).toBe(false);
    expect(scope.orderedCandidateServiceIds).toEqual(['active-service']);
  });

  it('scopes every catalog join to the scope row tenant', async () => {
    state.blocks = [{ block_id: 'b1' }];
    state.scopes = [{ block_id: 'b1', service_id: 'svc-1' }];

    await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(tenantJoins).toContainEqual({
      table: 'service_catalog as sc',
      options: { type: 'left', rootTenantColumn: 'hbss.tenant' },
    });
  });

  it('degrades to an empty scope when the queries fail', async () => {
    state.fail = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope).toEqual({ coversAllLabor: false, inScopeServiceIds: new Set(), orderedCandidateServiceIds: [] });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
