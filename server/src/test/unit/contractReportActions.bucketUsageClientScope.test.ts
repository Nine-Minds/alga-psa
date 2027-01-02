import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which client a Bucket Hours row belongs to, and therefore which column narrows it.
 *
 * The report's grain is one row per (client contract assignment x bucket pool), and the weighted
 * `bucket_usage` ledger is keyed per assignment client — so the client predicate for a restricted
 * viewer has to land on `client_contracts.client_id`. Rooting the query at `contracts` instead would
 * narrow on `contracts.owner_client_id`, which is wrong in both directions: a pooled contract shared
 * across clients has no owner at all (NULL, so `IN (...)` drops the viewer's own pools), and an owned
 * contract drags every other client's assignment in through the joins.
 *
 * This runs the REAL narrowing machinery — `clientScopedTenantDb`, the ownership manifest and the
 * adapter it builds — with only the subject's client set stubbed, so the recorded predicate is the one
 * the database would receive.
 */

const createTenantKnex = vi.fn();
const reportAccessRefusal = vi.fn(async () => null);
/** Every root table the report started a query from, in order. */
const roots: string[] = [];
/** Every client predicate the narrowing applied, as the compiler would receive it. */
const predicates: Array<{ clientColumn?: string }> = [];

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: (...args: any[]) => createTenantKnex(...args),
    tenantDb: (conn: any, _tenant: string) => ({
      table: (t: string) => {
        roots.push(t);
        return conn(t);
      },
      subquery: (t: string) => {
        roots.push(t);
        return conn(t);
      },
      unscoped: (t: string) => conn(t),
      tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
        o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    }),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

// The hub's access gate has its own behaviour suite; this one is about the predicate, so it is open.
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({
  reportAccessRefusal: (...args: any[]) => reportAccessRefusal(...args),
}));

// A viewer limited to some clients. Everything downstream of this — the manifest lookup, the
// column/chain adapter, which root gets the predicate — is the real code.
vi.mock('@alga-psa/authorization/clientReadScope', () => ({
  resolveClientReadScope: async () => ({
    narrowed: true,
    subject: { userId: 'user-1' },
    applyWith: (_builder: unknown, adapter: { clientColumn?: string }) => {
      predicates.push(adapter);
    },
  }),
}));

// This fixture isolates the client predicate. Billing resource rules are exercised in the DB suite.
vi.mock('@alga-psa/authorization/readScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/readScope')>()),
  resolveNarrowedReadScope: async () => null,
}));

function buildThenableQuery(result: any[]) {
  const builder: any = {};
  for (const method of [
    'where',
    'whereIn',
    'whereNotIn',
    'whereRaw',
    'whereNull',
    'whereNotNull',
    'orderBy',
    'join',
    'leftJoin',
    'groupBy',
    'select',
    'sum',
    'max',
  ]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.andWhere = vi.fn((arg: any) => {
    if (typeof arg === 'function') arg.call(builder, builder);
    return builder;
  });
  builder.then = (onFulfilled: any, onRejected: any) => Promise.resolve(result).then(onFulfilled, onRejected);
  builder.catch = (onRejected: any) => Promise.resolve(result).catch(onRejected);
  builder.finally = (handler: any) => Promise.resolve(result).finally(handler);
  return builder;
}

describe('bucket usage narrows on the assignment, not the contract owner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roots.length = 0;
    predicates.length = 0;

    const knex: any = vi.fn(() => buildThenableQuery([]));
    knex.raw = vi.fn((sql: string) => sql);
    createTenantKnex.mockResolvedValue({ knex });
  });

  it('roots the query at client_contracts, so the predicate is the row’s own client', async () => {
    const { getBucketUsageReport } = await import('@alga-psa/billing/actions/contractReportActions');
    await getBucketUsageReport();

    expect(roots).toEqual(['client_contracts as cc']);
    // `clientKeyed: { column: 'client_id' }` on client_contracts, resolved through the real manifest.
    expect(predicates).toEqual([{ clientColumn: 'cc.client_id', applyAssignedUsers: expect.any(Function) }]);
  });

  it('does not narrow on contracts.owner_client_id, which a shared pool leaves NULL', async () => {
    const { getBucketUsageReport } = await import('@alga-psa/billing/actions/contractReportActions');
    await getBucketUsageReport();

    // The regression this pins: `contracts` is clientKeyed by `owner_client_id`, so a contracts root
    // would emit `c.owner_client_id IN (...)` and silently drop every pooled contract — the normal
    // shape for pooled hours, where the pool is assigned through client_contracts and owned by nobody.
    expect(roots).not.toContain('contracts as c');
    expect(predicates.map((predicate) => predicate.clientColumn)).not.toContain('c.owner_client_id');
  });
});
