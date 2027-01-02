import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let secretProvider: { getTenantSecret: (tenant: string, key: string) => Promise<string | null> };
let knexMock: any;

let requestCalls: Array<{ method: string; path: string; params: any }> = [];

let nextAssetId = 0;
let nextMappingId = 0;

type DbState = {
  rmm_integrations: Array<any>;
  rmm_organization_mappings: Array<any>;
  assets: Array<any>;
  asset_statuses?: Array<any>;
  workstation_assets: Array<any>;
  server_assets: Array<any>;
  tenant_external_entity_mappings: Array<any>;
};

function stripAlias(col: string): string {
  return col.includes('.') ? col.split('.').pop()! : col;
}

function applySelect(row: Record<string, any>, cols?: string[]) {
  if (!cols || cols.length === 0) return row;
  const out: any = {};
  for (const c of cols) {
    const k = stripAlias(c);
    out[k] = row[k];
  }
  return out;
}

function createFakeKnex(state: DbState) {
  const now = new Date('2026-02-13T12:00:00.000Z');
  state.asset_statuses ??= [];

  function tableRows(table: string): any[] {
    const key = table.replace(/\s+as\s+\w+$/i, '') as keyof DbState;
    const rows = (state as any)[key];
    if (!rows) throw new Error(`Unknown table: ${table}`);
    return rows;
  }

  function matchesWhere(row: any, where: Record<string, any>) {
    return Object.entries(where).every(([k, v]) => row[stripAlias(k)] === v);
  }

  class SubQB {
    private _table = '';
    private _filters: Array<(inner: any, outer: any) => boolean> = [];

    select() {
      return this;
    }

    from(table: string) {
      this._table = table;
      return this;
    }

    where(colOrObj: string | Record<string, any>, val?: any) {
      if (typeof colOrObj === 'string') {
        const key = stripAlias(colOrObj);
        this._filters.push((inner) => inner[key] === val);
      } else {
        this._filters.push((inner) => matchesWhere(inner, colOrObj));
      }
      return this;
    }

    andWhere(colOrObj: string | Record<string, any>, val?: any) {
      return this.where(colOrObj, val);
    }

    whereNull(col: string) {
      const key = stripAlias(col);
      this._filters.push((inner) => inner[key] === null || typeof inner[key] === 'undefined');
      return this;
    }

    andWhereRaw(sql: string, bindings: any[] = []) {
      if (/^s\.tenant\s*=\s*a\.tenant$/i.test(sql.trim())) {
        this._filters.push((inner, outer) => inner.tenant === outer.tenant);
        return this;
      }
      if (/^s\.slug\s*=\s*a\.status$/i.test(sql.trim())) {
        this._filters.push((inner, outer) => inner.slug === outer.status);
        return this;
      }
      if (/^m\.tenant\s*=\s*a\.tenant$/i.test(sql.trim())) {
        this._filters.push((inner, outer) => inner.tenant === outer.tenant);
        return this;
      }
      if (/^m\.alga_entity_id\s*=\s*a\.asset_id::text$/i.test(sql.trim())) {
        this._filters.push((inner, outer) => String(inner.alga_entity_id) === String(outer.asset_id));
        return this;
      }
      if (/m\.integration_type\s*=\s*\?/i.test(sql)) {
        const target = String(bindings[0] ?? '');
        const known = Array.isArray(bindings[1]) ? bindings[1].map(String) : [];
        this._filters.push((inner) => {
          const t = String(inner.integration_type ?? '');
          return t === target || known.includes(t) || t.startsWith('asset:');
        });
        return this;
      }
      throw new Error(`Unsupported subquery andWhereRaw: ${sql}`);
    }

    matchesOuter(outer: any): boolean {
      const rows = tableRows(this._table);
      return rows.some((inner) => this._filters.every((fn) => fn(inner, outer)));
    }
  }

  class QB {
    private _where: Record<string, any>[] = [];
    private _whereNot: Record<string, any>[] = [];
    private _notIn: Array<{ col: string; vals: any[] }> = [];
    private _notNull: string[] = [];
    private _isNull: string[] = [];
    private _andWhere: Array<{ col: string; val: any }> = [];
    private _rawChecks: Array<(row: any) => boolean> = [];
    private _notExists: SubQB[] = [];
    private _selectCols: string[] | undefined;
    private _orderBy: string | null = null;
    private _limit: number | null = null;

    constructor(private readonly table: string) {}

    where(colOrObj: string | Record<string, any>, val?: any) {
      if (typeof colOrObj === 'string') {
        this._where.push({ [stripAlias(colOrObj)]: val });
      } else {
        this._where.push(colOrObj);
      }
      return this;
    }

    whereNot(where: Record<string, any>) {
      this._whereNot.push(where);
      return this;
    }

    whereNotIn(col: string, vals: any[]) {
      this._notIn.push({ col: stripAlias(col), vals: (vals ?? []).map((v) => String(v)) });
      return this;
    }

    whereNotNull(col: string) {
      this._notNull.push(stripAlias(col));
      return this;
    }

    whereNull(col: string) {
      this._isNull.push(stripAlias(col));
      return this;
    }

    andWhere(colOrObj: string | Record<string, any>, val?: any) {
      if (typeof colOrObj === 'string') {
        this._andWhere.push({ col: stripAlias(colOrObj), val });
      } else {
        this._where.push(colOrObj);
      }
      return this;
    }

    forUpdate() {
      return this;
    }

    orderBy(col: string, _dir?: string) {
      this._orderBy = stripAlias(col);
      return this;
    }

    limit(n: number) {
      this._limit = n;
      return this;
    }

    whereNotExists(cb: (this: SubQB) => void) {
      const sub = new SubQB();
      cb.call(sub);
      this._notExists.push(sub);
      return this;
    }

    whereRaw(sql: string, bindings: any[] = []) {
      if (/assets\.asset_id::text\s*=\s*\?/i.test(sql)) {
        const expected = String(bindings?.[0] ?? '');
        this._rawChecks.push((r) => String(r.asset_id) === expected);
        return this;
      }
      if (/LOWER\(COALESCE\(a\.status,\s*''\)\)\s*<>\s*'retired'/i.test(sql)) {
        this._rawChecks.push((r) => String(r.status ?? '').toLowerCase() !== 'retired');
        return this;
      }
      if (/LOWER\(BTRIM\(a\.serial_number/i.test(sql)) {
        const expected = String(bindings?.[0] ?? '');
        this._rawChecks.push(
          (r) =>
            typeof r.serial_number === 'string' &&
            r.serial_number.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').toLowerCase() === expected,
        );
        return this;
      }
      if (/COALESCE\(external_realm_id,\s*''\)\s*=\s*\?/i.test(sql)) {
        const expected = String(bindings?.[0] ?? '');
        this._rawChecks.push((r) => String(r.external_realm_id ?? '') === expected);
        return this;
      }
      if (/asset_tag_managed/i.test(sql)) {
        const expected = String(bindings?.[0] ?? '');
        this._rawChecks.push((r) => {
          const normalized = r.asset_tag_managed
            ? r.asset_tag_normalized
            : String(r.asset_tag ?? '').replace(/^ +| +$/g, '').replace(/[a-z]/g, (c) => c.toUpperCase());
          return normalized === expected;
        });
        return this;
      }
      throw new Error(`Unsupported whereRaw: ${sql}`);
    }

    private filtered(): any[] {
      let rows = [...tableRows(this.table)];
      for (const w of this._where) rows = rows.filter((r) => matchesWhere(r, w));
      for (const w of this._whereNot) rows = rows.filter((r) => !matchesWhere(r, w));
      for (const ni of this._notIn) rows = rows.filter((r) => !ni.vals.includes(String(r[ni.col])));
      for (const nn of this._notNull) rows = rows.filter((r) => r[nn] !== null && typeof r[nn] !== 'undefined');
      for (const nl of this._isNull) rows = rows.filter((r) => r[nl] === null || typeof r[nl] === 'undefined');
      for (const aw of this._andWhere) rows = rows.filter((r) => r[aw.col] === aw.val);
      for (const check of this._rawChecks) rows = rows.filter(check);
      for (const sub of this._notExists) rows = rows.filter((r) => !sub.matchesOuter(r));
      if (this._orderBy) {
        const col = this._orderBy;
        rows.sort((a, b) => String(a[col] ?? '').localeCompare(String(b[col] ?? '')));
      }
      if (typeof this._limit === 'number') rows = rows.slice(0, this._limit);
      return rows;
    }

    select(cols?: string[] | string) {
      this._selectCols = typeof cols === 'string' ? [cols] : cols;
      return this;
    }

    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      return Promise.resolve(this.filtered().map((r) => applySelect(r, this._selectCols))).then(resolve, reject);
    }

    async first(cols?: string[] | string) {
      const colsArr = typeof cols === 'string' ? [cols] : cols;
      const row = this.filtered()[0];
      if (!row) return undefined;
      return applySelect(row, colsArr);
    }

    insert(row: any) {
      const rows = tableRows(this.table);
      const toInsert = { ...row };

      // Unwrap knex.raw('?::uuid', [id]) used by the sync engine for extension inserts.
      if (toInsert.asset_id && typeof toInsert.asset_id === 'object' && 'bindings' in toInsert.asset_id) {
        toInsert.asset_id = String((toInsert.asset_id as any).bindings?.[0] ?? '');
      }

      if (this.table === 'tenant_external_entity_mappings' && (toInsert.id == null || (typeof toInsert.id === 'object' && '__raw' in toInsert.id))) {
        toInsert.id = `mapping_${++nextMappingId}`;
      }

      if (this.table === 'assets' && !toInsert.asset_id) {
        toInsert.asset_id = `asset_${++nextAssetId}`;
      }

      rows.push(toInsert);

      return {
        onConflict: (_cols: string[]) => ({
          merge: async (mergePatch: any) => {
            if (this.table !== 'workstation_assets' && this.table !== 'server_assets') return;
            const match = rows.find((r) => r.tenant === toInsert.tenant && String(r.asset_id) === String(toInsert.asset_id));
            if (!match) return;
            Object.assign(match, mergePatch);
          },
        }),
        returning: async (cols?: string[] | string) => {
          const colsArr = typeof cols === 'string' ? [cols] : cols;
          return [applySelect(toInsert, colsArr)];
        },
      };
    }

    async update(patch: any) {
      const rows = this.filtered();
      for (const r of rows) Object.assign(r, patch);
      return rows.length;
    }
  }

  const knex = ((table: string) => new QB(table)) as any;
  knex.fn = { now: () => now };
  knex.raw = (sql: string, bindings: any[]) => ({ __raw: sql, bindings });
  knex.transaction = async (callback: (trx: any) => Promise<unknown>) => callback(knex);
  return knex;
}

// This smoke test exercises vendor pagination and sync persistence. Identity allocation
// has its own database-backed coverage; supply its returned identity at this boundary.
vi.mock('@alga-psa/shared/services/assetNumbering', () => ({
  prepareAssetIdentity: vi.fn(async () => {
    const number = ++nextAssetId;
    const tag = String(number).padStart(5, '0');
    return { asset_id: `asset_${number}`, asset_tag: tag, asset_tag_normalized: tag, asset_tag_legacy_exempt: false };
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => fn,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => secretProvider),
}));

vi.mock('@alga-psa/db', () => ({
  registerAfterCommit: vi.fn(),
  withTransaction: vi.fn(async (conn: any, cb: (tx: any) => Promise<any>) =>
    typeof conn?.transaction === 'function' ? conn.transaction(cb) : cb(conn),
  ),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: vi.fn(async () => ({ knex: knexMock })),
}));

vi.mock('@alga-psa/assets/actions/assetActions', () => ({
  createAsset: vi.fn(async (input: any) => {
    const asset_id = `asset_${++nextAssetId}`;
    (knexMock as any)('assets').insert({
      tenant: 'tenant_1',
      asset_id,
      asset_type: input.asset_type,
      name: input.name,
      client_id: input.client_id,
      status: input.status,
      serial_number: input.serial_number,
    });
    return { asset_id };
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/integrations/lib/rmm/tacticalrmm/tacticalApiClient', async () => {
  const actual: any = await vi.importActual(
    '@alga-psa/integrations/lib/rmm/tacticalrmm/tacticalApiClient'
  );

  class TacticalRmmClientMock {
    async request(args: any) {
      requestCalls.push({ method: String(args.method), path: String(args.path), params: args.params || {} });

      const path = String(args.path);
      const page = Number(args?.params?.page || 1);

      if (path === '/beta/v1/site/') {
        if (page === 1) return { results: [{ id: 's1', name: 'HQ' }], next: 'page2' };
        if (page === 2) return { results: [{ id: 's2', name: 'Branch' }], next: null };
        throw new Error(`Unexpected site page: ${page}`);
      }

      if (path === '/beta/v1/agent/') {
        const clientId = String(args?.params?.client_id ?? '');
        if (clientId !== '100') throw new Error(`Unexpected client_id: ${clientId}`);

        if (page === 1) {
          return { results: [
            { agent_id: 'a1', hostname: 'A1', site_id: 's1', last_seen: '2026-02-13T11:59:00.000Z', offline_time: 5, overdue_time: 60 },
            { agent_id: 'a2', hostname: 'A2', site_id: 's1', last_seen: '2026-02-13T11:59:00.000Z', offline_time: 5, overdue_time: 60 },
          ], next: 'page2' };
        }
        if (page === 2) {
          return { results: [
            { agent_id: 'a3', hostname: 'A3', site_id: 's2', last_seen: '2026-02-13T11:59:00.000Z', offline_time: 5, overdue_time: 60 },
            { agent_id: 'a4', hostname: 'A4', site_id: 's2', last_seen: '2026-02-13T11:59:00.000Z', offline_time: 5, overdue_time: 60 },
          ], next: 'page3' };
        }
        if (page === 3) {
          return { results: [
            { agent_id: 'a5', hostname: 'A5', site_id: 's2', last_seen: '2026-02-13T11:59:00.000Z', offline_time: 5, overdue_time: 60 },
          ], next: null };
        }
        throw new Error(`Unexpected agent page: ${page}`);
      }

      throw new Error(`Unexpected Tactical request: ${args.method} ${args.path}`);
    }

    async listAllBeta(args: any) {
      // Use the real paging logic; it should call our request() multiple times.
      return (actual.TacticalRmmClient.prototype.listAllBeta as any).call(this, args);
    }

    async checkCreds() {
      return { totp: false };
    }
    async login() {
      return { token: 'token' };
    }
  }

  return { ...actual, TacticalRmmClient: TacticalRmmClientMock };
});

describe('Tactical device sync paging (smoke)', () => {
  let state: DbState;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-13T12:00:00.000Z'));

    requestCalls = [];
    nextAssetId = 0;
    nextMappingId = 0;

    state = {
      rmm_integrations: [
        {
          tenant: 'tenant_1',
          provider: 'tacticalrmm',
          integration_id: 'integration_1',
          instance_url: 'https://tactical.example',
          settings: { auth_mode: 'api_key' },
        },
      ],
      rmm_organization_mappings: [
        {
          tenant: 'tenant_1',
          integration_id: 'integration_1',
          external_organization_id: '100',
          client_id: 'client_1',
          auto_sync_assets: true,
        },
      ],
      assets: [],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [],
    };
    knexMock = createFakeKnex(state);

    secretProvider = {
      getTenantSecret: vi.fn(async (_tenant: string, key: string) => {
        if (key === 'tacticalrmm_api_key') return 'api_key_1';
        return null;
      }),
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('pages beta endpoints and processes all agents across pages', async () => {
    const { syncTacticalRmmDevices } = await import(
      '@alga-psa/integrations/actions/integrations/tacticalRmmActions'
    );

    const res = await syncTacticalRmmDevices({ user_id: 'u1' } as any, { tenant: 'tenant_1' });
    expect(res.success).toBe(true);
    expect(res.items_processed).toBe(5);
    expect(res.items_created).toBe(5);

    // Ensure we made multiple page requests for both sites and agents, with page_size capped to 1000.
    const siteCalls = requestCalls.filter((c) => c.path === '/beta/v1/site/');
    const agentCalls = requestCalls.filter((c) => c.path === '/beta/v1/agent/');
    expect(siteCalls.map((c) => c.params.page)).toEqual([1, 2]);
    expect(agentCalls.map((c) => c.params.page)).toEqual([1, 2, 3]);
    expect(requestCalls.every((c) => Number(c.params.page_size) === 1000)).toBe(true);

    // Smoke: mappings were created for every agent returned across pages.
    expect(state.tenant_external_entity_mappings).toHaveLength(5);
  });
});

