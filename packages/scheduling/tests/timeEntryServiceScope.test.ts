import { beforeEach, describe, expect, it, vi } from 'vitest';

type ScopeState = {
  blocks: Array<{ block_id: string }>;
  scopes: Array<{ block_id: string; service_id: string }>;
  lineRows: Array<{ service_id: string }>;
  fail?: boolean;
};

const state: ScopeState = { blocks: [], scopes: [], lineRows: [] };

const calls: string[] = [];

function makeBuilder(table: string) {
  const filters: Record<string, unknown>[] = [];
  const builder: any = {
    where(next: unknown) {
      filters.push({ type: 'where', next });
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
      if (table === 'hour_blocks') return Promise.resolve(state.blocks);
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
  tenantDb: () => ({
    table: (name: string) => makeBuilder(name),
    tenantJoin: (query: unknown) => query,
  }),
}));

const { fetchTimeEntryServiceScope } = await import('../src/lib/timeEntryServiceScope');

describe('fetchTimeEntryServiceScope', () => {
  beforeEach(() => {
    state.blocks = [];
    state.scopes = [];
    state.lineRows = [];
    state.fail = undefined;
    calls.length = 0;
  });

  it('returns an empty scope without a client', async () => {
    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: '' });
    expect(scope).toEqual({ coversAllLabor: false, inScopeServiceIds: new Set(), orderedCandidateServiceIds: [] });
  });

  it('orders block-covered services FIFO before deduped contract-line services', async () => {
    state.blocks = [{ block_id: 'b1' }, { block_id: 'b2' }];
    state.scopes = [
      { block_id: 'b1', service_id: 'svc-block-1' },
      { block_id: 'b2', service_id: 'svc-block-2' },
      { block_id: 'b2', service_id: 'svc-both' },
    ];
    state.lineRows = [{ service_id: 'svc-line' }, { service_id: 'svc-both' }];

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope.coversAllLabor).toBe(false);
    expect(scope.orderedCandidateServiceIds).toEqual(['svc-block-1', 'svc-block-2', 'svc-both', 'svc-line']);
    expect([...scope.inScopeServiceIds].sort()).toEqual(['svc-block-1', 'svc-block-2', 'svc-both', 'svc-line']);
  });

  it('flags coversAllLabor when a drawable block has no scope rows', async () => {
    state.blocks = [{ block_id: 'b1' }, { block_id: 'b2' }];
    state.scopes = [{ block_id: 'b1', service_id: 'svc-block-1' }];

    const scope = await fetchTimeEntryServiceScope({ knex: {} as any, tenant: 't', clientId: 'client-1' });

    expect(scope.coversAllLabor).toBe(true);
    expect(scope.orderedCandidateServiceIds).toEqual(['svc-block-1']);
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
