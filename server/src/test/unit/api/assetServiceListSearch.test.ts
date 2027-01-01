/**
 * REST asset list free-text search (mobile 2.0 FR11/FR12).
 *
 * `AssetService.list` is a complete override that never reaches
 * BaseService.applyFilters, so the `search` param has to be applied by the
 * override itself. Without it the Assets tab's search box returned the whole
 * unfiltered list. The same clause must reach the count query or the paginated
 * total disagrees with the rows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const state: Record<string, Row[]> = { assets: [], asset_custody: [] };

  type Predicate = (row: Row) => boolean;

  class QB {
    // Top-level clauses are ANDed; a grouped where(cb) contributes one
    // predicate that ORs its own ILIKE legs, exactly as knex does.
    private predicates: Predicate[] = [];
    private orLegs: Predicate[] | null = null;

    constructor(private readonly table: string) {}

    private add(predicate: Predicate) {
      if (this.orLegs) this.orLegs.push(predicate);
      else this.predicates.push(predicate);
      return this;
    }

    where(arg: any, op?: any, value?: any) {
      if (typeof arg === 'function') {
        const outer = this.orLegs;
        const legs: Predicate[] = [];
        this.orLegs = legs;
        arg.call(this, this);
        this.orLegs = outer;
        return this.add((row) => legs.some((leg) => leg(row)));
      }
      if (typeof arg === 'string') {
        const col = arg.split('.').pop()!;
        if (op === 'ilike') {
          const needle = String(value).replace(/%/g, '').toLowerCase();
          return this.add((row) => String(row[col] ?? '').toLowerCase().includes(needle));
        }
        const expected = value === undefined ? op : value;
        return this.add((row) => row[col] === expected);
      }
      if (arg && typeof arg === 'object') {
        const entries = Object.entries(arg).map(([k, v]) => [k.split('.').pop()!, v] as const);
        return this.add((row) => entries.every(([k, v]) => row[k] === v));
      }
      return this;
    }
    whereILike(col: string, pattern: string) {
      return this.where(col, 'ilike', pattern);
    }
    orWhereILike(col: string, pattern: string) {
      return this.where(col, 'ilike', pattern);
    }
    orWhere(arg: any, op?: any, value?: any) {
      return this.where(arg, op, value);
    }
    clone() {
      const copy = new QB(this.table);
      copy.predicates = [...this.predicates];
      copy.orLegs = this.orLegs ? [...this.orLegs] : null;
      return copy;
    }
    clearSelect() {
      return this;
    }
    clearOrder() {
      return this;
    }
    whereIn(col: string, values: unknown[]) {
      const key = col.split('.').pop()!;
      const allowed = new Set(values);
      return this.add((row) => allowed.has(row[key]));
    }
    first() {
      return Promise.resolve(this.rows()[0] ? { ...this.rows()[0] } : undefined);
    }
    whereNull(col: string) {
      const key = col.split('.').pop()!;
      return this.add((row) => row[key] === null || row[key] === undefined);
    }
    whereNotNull(col: string) {
      const key = col.split('.').pop()!;
      return this.add((row) => row[key] !== null && row[key] !== undefined);
    }
    whereRaw(sql: string) {
      if (sql !== '1 = 0') throw new Error(`Unsupported test predicate: ${sql}`);
      return this.add(() => false);
    }
    join() {
      return this;
    }
    leftJoin() {
      return this;
    }
    select(..._cols: any[]) {
      return this;
    }
    orderBy() {
      return this;
    }
    limit() {
      return this;
    }
    offset() {
      return this;
    }
    count(expression: string) {
      const alias = expression.includes(' as ') ? expression.split(' as ')[1] : 'count';
      const rows = this.rows();
      const result: any = Promise.resolve([{ [alias]: String(rows.length) }]);
      result.first = () => Promise.resolve({ [alias]: String(rows.length) });
      return result;
    }
    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      return Promise.resolve(this.rows().map((row) => ({ ...row }))).then(resolve, reject);
    }
    private rows() {
      return (state[this.table] ?? []).filter((row) => this.predicates.every((p) => p(row)));
    }
  }

  const knex: any = (table: string) => new QB(table);
  knex.raw = (sql: string) => sql;
  knex.fn = { now: () => '2026-10-16T12:00:00.000Z' };
  return { state, knex };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    tenantDb: (conn: any, tenant: string) => ({
      table: (table: string) => conn(table.split(' as ')[0]).where({ tenant }),
      scoped: (table: string) => actual.tenantDb(conn, tenant).scoped(table),
      tenantJoin: (query: any) => query,
    }),
  };
});

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  // No resolver closes anything for the users these tests act as.
  assetClosedFields: () => [],
  assetColumnsOpenTo: async () => null,
  resolveAuthorizationSubjectForUser: vi.fn(async (_knex, tenant, user) => ({
    tenant, userId: user.user_id, userType: 'internal',
  })),
}));

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => []),
}));

import { AssetService } from '../../../lib/api/services/AssetService';

const TENANT = 'tenant-1';
const OTHER_TENANT = 'tenant-2';
const context = {
  tenant: TENANT, userId: 'user-1', user: { user_id: 'user-1', user_type: 'internal' }, db: h.knex,
} as any;

let service: AssetService;

beforeEach(() => {
  h.state.assets = [
    {
      tenant: TENANT, asset_id: 'a-1', client_id: 'client-a', asset_tag: 'WS-0042',
      name: 'Reception PC', serial_number: 'SN-ALPHA', location: 'Front desk',
      manufacturer: 'Dell', model: 'OptiPlex', status: 'active', asset_type: 'workstation',
    },
    {
      tenant: TENANT, asset_id: 'a-2', client_id: 'client-a', asset_tag: 'PR-0001',
      name: 'Hallway printer', serial_number: 'SN-BETA', location: 'Hallway',
      manufacturer: 'HP', model: 'LaserJet', status: 'active', asset_type: 'printer',
    },
    {
      tenant: TENANT, asset_id: 'a-3', client_id: 'client-b', asset_tag: 'SRV-0001',
      name: 'File server', serial_number: 'SN-GAMMA', location: 'Rack 2',
      manufacturer: 'Lenovo', model: 'ThinkSystem', status: 'inactive', asset_type: 'server',
    },
    {
      tenant: OTHER_TENANT, asset_id: 'a-4', client_id: 'client-z', asset_tag: 'WS-0042',
      name: 'Reception PC', serial_number: 'SN-ALPHA', location: 'Front desk',
      manufacturer: 'Dell', model: 'OptiPlex', status: 'active', asset_type: 'workstation',
    },
  ];
  h.state.asset_custody = [];
  service = new AssetService();
});

describe('AssetService.list search (T137)', () => {
  it('returns no rows or total without an authenticated principal', async () => {
    const result = await service.list({ page: 1, limit: 25 }, { ...context, user: undefined });
    expect(result.data).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('narrows on the asset tag and reports the narrowed total', async () => {
    const result = await service.list({ page: 1, limit: 25 }, context, { search: 'WS-00' } as any);
    expect(result.data.map((row: Row) => row.asset_id)).toEqual(['a-1']);
    expect(result.total).toBe(1);
  });

  it('matches the name, serial number, location, manufacturer and model', async () => {
    const hits = async (search: string) => {
      const result = await service.list({ page: 1, limit: 25 }, context, { search } as any);
      return result.data.map((row: Row) => row.asset_id);
    };
    expect(await hits('printer')).toEqual(['a-2']);
    expect(await hits('sn-gamma')).toEqual(['a-3']);
    expect(await hits('hallway')).toEqual(['a-2']);
    expect(await hits('lenovo')).toEqual(['a-3']);
    expect(await hits('optiplex')).toEqual(['a-1']);
  });

  it('stays inside the tenant and composes with the other filters', async () => {
    const sameTag = await service.list({ page: 1, limit: 25 }, context, { search: 'WS-0042' } as any);
    expect(sameTag.data.map((row: Row) => row.asset_id)).toEqual(['a-1']);

    const scoped = await service.list({ page: 1, limit: 25 }, context, {
      search: 'SN-', client_id: 'client-a',
    } as any);
    expect(scoped.data.map((row: Row) => row.asset_id)).toEqual(['a-1', 'a-2']);
    expect(scoped.total).toBe(2);
  });

  it('returns nothing when the search matches nothing', async () => {
    const result = await service.list({ page: 1, limit: 25 }, context, { search: 'nosuchdevice' } as any);
    expect(result.data).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('leaves the list untouched when no search is given', async () => {
    const result = await service.list({ page: 1, limit: 25 }, context, {} as any);
    expect(result.data.map((row: Row) => row.asset_id)).toEqual(['a-1', 'a-2', 'a-3']);
    expect(result.total).toBe(3);
  });

  it('returns the derived physical location on searched rows (F094)', async () => {
    h.state.asset_custody = [
      {
        tenant: TENANT, custody_id: 'cu-1', asset_id: 'a-1', state: 'in_office',
        location_id: 'stock-1', bin: 'B-07', closed_at: null,
      },
      {
        tenant: TENANT, custody_id: 'cu-0', asset_id: 'a-2', state: 'in_office',
        location_id: 'stock-1', bin: 'B-01', closed_at: '2026-10-01T00:00:00.000Z',
      },
    ];

    const result = await service.list({ page: 1, limit: 25 }, context, { search: 'SN-' } as any);
    const byId = new Map(result.data.map((row: Row) => [row.asset_id, row]));

    // Open custody episode wins over the asset's own location.
    expect(byId.get('a-1')?.physical_location).toMatchObject({
      source: 'custody', custody_id: 'cu-1', custody_state: 'in_office', bin: 'B-07',
    });
    // A closed episode is ignored; the asset's own location text is used.
    expect(byId.get('a-2')?.physical_location).toMatchObject({ source: 'asset', label: 'Hallway' });
    expect(result.total).toBe(3);
  });
});
