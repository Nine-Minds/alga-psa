import { beforeEach, describe, expect, it, vi } from 'vitest';
import knex from 'knex';

/**
 * Several resources, one scope: the answers are ANDed. The kernel is stubbed so each resource admits a
 * known set of clients; what is under test is how those answers are combined.
 */

const allowed = vi.hoisted(() => new Map<string, string[] | null>());
const probeCaches = vi.hoisted(() => new Set<unknown>());

vi.mock('@alga-psa/authorization/subject', () => ({
  probeTenantAuthorizationScope: async (_conn: unknown, _tenant: string, requestCache: unknown) => {
    probeCaches.add(requestCache);
    return { hasPublishedBundleAssignments: true };
  },
}));
vi.mock('@alga-psa/authorization/clientReadScope', () => ({
  resolveClientReadScope: async (_conn: unknown, input: { resourceType: string; requestCache: unknown }) => {
    probeCaches.add(input.requestCache);
    const clients = allowed.get(input.resourceType);
    return clients
      ? {
          narrowed: true,
          subject: { userId: 'user-1' },
          applyWith: (builder: any, adapter: { clientColumn: string }) => builder.whereIn(adapter.clientColumn, clients),
        }
      : { narrowed: false, subject: null };
  },
}));
vi.mock('@alga-psa/authorization/readScope', () => ({
  resolveNarrowedReadScope: async (_conn: unknown, input: { resourceType: string; requestCache: unknown }) => {
    probeCaches.add(input.requestCache);
    const clients = allowed.get(input.resourceType);
    return clients ? { subject: { userId: 'user-1' }, bundleRules: [], clients } : null;
  },
  applyReadScope: (builder: any, scope: { clients: string[] }, options: { adapter: { clientColumn: string } }) =>
    builder.whereIn(options.adapter.clientColumn, scope.clients),
}));

const { resolveReportClientScope } = await import('./reportClientScope');

const pg = knex({ client: 'pg' });
const conn = {} as never;
const input = { tenant: 'tenant-1', user: { user_id: 'user-1' } as never, dataResources: { tickets: ['client'] as const } };
const both = { ...input, dataResources: { tickets: ['client', 'billing'] as const } };

const bindingsOf = (apply: (builder: any) => void) => {
  const builder = pg.queryBuilder().from('tickets as t');
  apply(builder);
  return builder.toSQL().bindings;
};

beforeEach(() => {
  allowed.clear();
  probeCaches.clear();
});

describe('resolveReportClientScope over several resources', () => {
  beforeEach(() => {
    allowed.set('client', ['client-a']);
    allowed.set('billing', ['client-b']);
  });

  it('applies every narrowing resource to anchors and tables', async () => {
    const scope = await resolveReportClientScope(conn, both);

    expect(scope.narrowed).toBe(true);
    expect(bindingsOf((b) => scope.narrowAnchors(b, [{ table: 'tickets', alias: 't' }]))).toEqual([
      'client-a',
      'client-b',
    ]);
    expect(bindingsOf((b) => scope.narrowTable(b, 'tickets as t'))).toEqual(['client-a', 'client-b']);
    expect(probeCaches.size).toBe(1);
  });

  it('asks only about `client` unless told otherwise', async () => {
    const scope = await resolveReportClientScope(conn, input);

    expect(bindingsOf((b) => scope.narrowTable(b, 'tickets as t'))).toEqual(['client-a']);
  });

  it('is narrowed when only one resource narrows', async () => {
    allowed.delete('client');
    const scope = await resolveReportClientScope(conn, both);

    expect(scope.narrowed).toBe(true);
    expect(bindingsOf((b) => scope.narrowTable(b, 'tickets as t'))).toEqual(['client-b']);
  });

  it('is unnarrowed when no resource narrows', async () => {
    allowed.clear();

    expect((await resolveReportClientScope(conn, both)).narrowed).toBe(false);
  });
});
