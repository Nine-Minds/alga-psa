/**
 * Record-level asset authorization regression tests for AssetAuditService.
 *
 * Exercises the real `@alga-psa/authorization/assetReadAuthorization` kernel
 * with stubbed bundle narrowing rules matching the `restricted-asset-operator`
 * starter bundle (`asset:read` = `selected_clients`, `asset:update` = `same_team`,
 * `asset:delete` = `same_team`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAssetReadContext,
  isAssetActionAllowed,
  isAssetReadAllowed,
} from '@alga-psa/authorization/assetReadAuthorization';
import { AssetAuditError } from './errors';

type Row = Record<string, any>;

const TENANT = 'tenant-1';
const CLIENT_IN_SCOPE = 'client-in-scope';
const CLIENT_OUT_OF_SCOPE = 'client-out-of-scope';
const LOC_MIXED = 'loc-mixed';
const LOC_UPDATABLE_ONLY = 'loc-updatable-only';
const LOC_EMPTY = 'loc-empty';
const TEAM_OPS = 'team-ops';
const TEAM_OTHER = 'team-other';

const h = vi.hoisted(() => {
  const state = {
    restricted: true,
    rows: {} as Record<string, Row[]>,
    nextId: 0,
  };

  class QB {
    private wheres: Array<Record<string, any>> = [];
    private inWheres: Array<{ col: string; values: any[] }> = [];
    private nullWheres: string[] = [];
    private cmpWheres: Array<{ col: string; op: string; value: any }> = [];
    private orders: Array<{ col: string; dir: 'asc' | 'desc' }> = [];
    private limitVal: number | null = null;
    private offsetVal = 0;

    constructor(private readonly table: string) {}

    where(arg: any, op?: any, value?: any) {
      if (typeof arg === 'string') {
        const col = arg.split('.').pop()!;
        if (typeof op === 'string' && ['>=', '<=', '>', '<'].includes(op)) {
          this.cmpWheres.push({ col, op, value });
          return this;
        }
        this.wheres.push({ [col]: value === undefined ? op : value });
      } else if (arg && typeof arg === 'object') {
        this.wheres.push(
          Object.fromEntries(Object.entries(arg).map(([key, val]) => [key.split('.').pop()!, val])),
        );
      }
      return this;
    }

    whereIn(col: string, values: any[]) {
      this.inWheres.push({ col: col.split('.').pop()!, values });
      return this;
    }

    whereNull(col: string) {
      this.nullWheres.push(col.split('.').pop()!);
      return this;
    }

    leftJoin() {
      return this;
    }

    join() {
      return this;
    }

    select(..._cols: any[]) {
      return this;
    }

    orderBy(col: string, dir: 'asc' | 'desc' = 'asc') {
      this.orders.push({ col: col.split('.').pop()!, dir: dir === 'desc' ? 'desc' : 'asc' });
      return this;
    }

    limit(n: number) {
      this.limitVal = n;
      return this;
    }

    offset(n: number) {
      this.offsetVal = n;
      return this;
    }

    count(expression: string) {
      const alias = expression.includes(' as ') ? expression.split(' as ')[1] : 'count';
      const count = String(this.matchedRows().length);
      const result: any = Promise.resolve([{ [alias]: count }]);
      result.first = () => Promise.resolve({ [alias]: count });
      return result;
    }

    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      return Promise.resolve(this.pagedRows().map((row) => ({ ...row }))).then(resolve, reject);
    }

    async first(..._cols: string[]) {
      const row = this.pagedRows()[0];
      return row ? { ...row } : undefined;
    }

    update(patch: Row) {
      const rows = this.matchedRows();
      rows.forEach((row) => Object.assign(row, patch));
      const result: any = Promise.resolve(rows.length);
      result.returning = () => Promise.resolve(rows.map((row) => ({ ...row })));
      return result;
    }

    delete() {
      const doomed = new Set(this.matchedRows());
      state.rows[this.table] = (state.rows[this.table] ?? []).filter((row) => !doomed.has(row));
      return Promise.resolve(doomed.size);
    }

    insert(row: Row | Row[]) {
      const incoming = Array.isArray(row) ? row : [row];
      const stored = incoming.map((entry) => {
        state.nextId += 1;
        const copy: Row = { ...entry };
        if (this.table === 'asset_audits' && !copy.audit_id) copy.audit_id = `audit-created-${state.nextId}`;
        (state.rows[this.table] ??= []).push(copy);
        return copy;
      });
      const result: any = Promise.resolve(stored);
      result.returning = () => Promise.resolve(stored.map((entry) => ({ ...entry })));
      result.onConflict = () => ({
        merge: (patch: Row) => {
          const [entry] = stored;
          const existing = (state.rows[this.table] ?? []).filter(
            (candidate) =>
              candidate !== entry &&
              candidate.tenant === entry.tenant &&
              candidate.audit_id === entry.audit_id &&
              candidate.asset_id === entry.asset_id,
          );
          if (existing.length > 0) {
            state.rows[this.table] = (state.rows[this.table] ?? []).filter((candidate) => candidate !== entry);
            existing.forEach((candidate) => Object.assign(candidate, patch));
          }
          return Promise.resolve(1);
        },
        ignore: () => Promise.resolve(0),
      });
      return result;
    }

    private matchedRows() {
      const matched = (state.rows[this.table] ?? []).filter(
        (row) =>
          this.wheres.every((w) => Object.entries(w).every(([k, v]) => row[k] === v)) &&
          this.inWheres.every(({ col, values }) => values.includes(row[col])) &&
          this.nullWheres.every((col) => row[col] === null || row[col] === undefined) &&
          this.cmpWheres.every(({ col, op, value }) => {
            const left = row[col];
            if (left === null || left === undefined) return false;
            if (op === '>=') return left >= value;
            if (op === '<=') return left <= value;
            if (op === '>') return left > value;
            return left < value;
          }),
      );
      if (this.orders.length === 0) return matched;
      return [...matched].sort((a, b) => {
        for (const { col, dir } of this.orders) {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          if (av === bv) continue;
          const cmp = av < bv ? -1 : 1;
          return dir === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }

    private pagedRows() {
      const rows = this.matchedRows();
      if (this.limitVal === null) {
        return this.offsetVal > 0 ? rows.slice(this.offsetVal) : rows;
      }
      return rows.slice(this.offsetVal, this.offsetVal + this.limitVal);
    }
  }

  const knex: any = (table: string) => new QB(table);
  knex.raw = (sql: string, bindings: unknown) => ({ sql, bindings });
  knex.fn = { now: () => ({ sql: 'CURRENT_TIMESTAMP' }) };
  knex.transaction = async (callback: (trx: any) => Promise<any>) => callback(knex);

  return { state, knex };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    tenantDb: (conn: any, tenant: string) => ({
      table: (table: string) => conn(table.split(' as ')[0]).where({ tenant }),
      tenantJoin: () => undefined,
      unscoped: (table: string) => conn(table.split(' as ')[0]),
    }),
    withTransaction: async (conn: any, callback: (trx: any) => Promise<any>) => callback(conn),
  };
});

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: vi.fn(async (_conn: unknown, input: { resource: { type: string } }) => {
    if (!h.state.restricted || input.resource.type !== 'asset') {
      return [];
    }
    return [
      {
        id: 'rao-asset-read',
        resource: 'asset',
        action: 'read',
        templateKey: 'selected_clients',
        selectedClientIds: [CLIENT_IN_SCOPE],
      },
      {
        id: 'rao-asset-update',
        resource: 'asset',
        action: 'update',
        templateKey: 'same_team',
      },
      {
        id: 'rao-asset-delete',
        resource: 'asset',
        action: 'delete',
        templateKey: 'same_team',
      },
    ];
  }),
}));

const { AssetAuditService } = await import('./service');

const operatorUser = {
  user_id: 'user-operator',
  user_type: 'internal' as const,
  client_id: null,
  roles: [],
};

function makeContext(overrides: Record<string, any> = {}) {
  return {
    tenant: TENANT,
    userId: operatorUser.user_id,
    user: operatorUser,
    db: h.knex,
    ...overrides,
  } as any;
}

async function expectAuditError(promise: Promise<unknown>, code: string) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AssetAuditError);
  expect((caught as AssetAuditError).code).toBe(code);
  return caught as AssetAuditError;
}

let service: InstanceType<typeof AssetAuditService>;

beforeEach(() => {
  h.state.restricted = true;
  h.state.nextId = 0;
  h.state.rows = {
    users: [
      { tenant: TENANT, user_id: 'user-operator', user_type: 'internal', client_id: null, reports_to: null },
    ],
    user_roles: [],
    team_members: [
      { tenant: TENANT, user_id: 'user-operator', team_id: TEAM_OPS },
    ],
    user_client_portfolios: [],
    assets: [
      // Readable (client-in-scope) AND updatable (team-ops)
      {
        tenant: TENANT,
        asset_id: 'asset-updatable-1',
        client_id: CLIENT_IN_SCOPE,
        location_id: LOC_UPDATABLE_ONLY,
        status: 'active',
        name: 'Updatable 1',
      },
      {
        tenant: TENANT,
        asset_id: 'asset-updatable-2',
        client_id: CLIENT_IN_SCOPE,
        location_id: LOC_MIXED,
        status: 'active',
        name: 'Updatable 2',
      },
      // Readable (client-in-scope) but NOT updatable (different team)
      {
        tenant: TENANT,
        asset_id: 'asset-readonly-1',
        client_id: CLIENT_IN_SCOPE,
        location_id: LOC_MIXED,
        status: 'active',
        name: 'Readonly 1',
      },
      // Unreadable (client-out-of-scope) even though on team-ops
      {
        tenant: TENANT,
        asset_id: 'asset-out-of-scope-same-team',
        client_id: CLIENT_OUT_OF_SCOPE,
        location_id: LOC_UPDATABLE_ONLY,
        status: 'active',
        name: 'Out of scope same team',
      },
      // Unreadable (client-out-of-scope) and different team
      {
        tenant: TENANT,
        asset_id: 'asset-out-of-scope-1',
        client_id: CLIENT_OUT_OF_SCOPE,
        location_id: LOC_MIXED,
        status: 'active',
        name: 'Out of scope 1',
      },
    ],
    asset_associations: [
      { tenant: TENANT, asset_id: 'asset-updatable-1', entity_type: 'team', entity_id: TEAM_OPS },
      { tenant: TENANT, asset_id: 'asset-updatable-2', entity_type: 'team', entity_id: TEAM_OPS },
      { tenant: TENANT, asset_id: 'asset-readonly-1', entity_type: 'team', entity_id: TEAM_OTHER },
      { tenant: TENANT, asset_id: 'asset-out-of-scope-same-team', entity_type: 'team', entity_id: TEAM_OPS },
      { tenant: TENANT, asset_id: 'asset-out-of-scope-1', entity_type: 'team', entity_id: TEAM_OTHER },
    ],
    asset_audits: [
      // Fully readable AND fully updatable
      {
        tenant: TENANT,
        audit_id: 'audit-readable-updatable',
        client_id: CLIENT_IN_SCOPE,
        location_id: LOC_UPDATABLE_ONLY,
        status: 'in_progress',
        started_by: 'user-operator',
        started_at: '2026-04-05T10:00:00.000Z',
        expected_count: 1,
        present_count: 0,
        missing_count: 0,
        unexpected_count: 0,
      },
      // Readable (all items in client-in-scope) but contains one non-updatable item
      {
        tenant: TENANT,
        audit_id: 'audit-readable-readonly',
        client_id: CLIENT_IN_SCOPE,
        location_id: LOC_MIXED,
        status: 'in_progress',
        started_by: 'user-operator',
        started_at: '2026-04-04T10:00:00.000Z',
        expected_count: 2,
        present_count: 0,
        missing_count: 0,
        unexpected_count: 0,
      },
      // Zero-item audit for in-scope client (readable)
      {
        tenant: TENANT,
        audit_id: 'audit-empty-in-scope',
        client_id: CLIENT_IN_SCOPE,
        location_id: LOC_EMPTY,
        status: 'in_progress',
        started_by: 'user-operator',
        started_at: '2026-04-03T10:00:00.000Z',
        expected_count: 0,
        present_count: 0,
        missing_count: 0,
        unexpected_count: 0,
      },
      // Contains one unreadable unexpected item despite audit.client_id being in-scope
      {
        tenant: TENANT,
        audit_id: 'audit-mixed-unreadable-item',
        client_id: CLIENT_IN_SCOPE,
        location_id: LOC_UPDATABLE_ONLY,
        status: 'in_progress',
        started_by: 'user-operator',
        started_at: '2026-04-06T10:00:00.000Z',
        expected_count: 1,
        present_count: 0,
        missing_count: 0,
        unexpected_count: 1,
      },
      // Out-of-scope client audit (in progress)
      {
        tenant: TENANT,
        audit_id: 'audit-out-of-scope',
        client_id: CLIENT_OUT_OF_SCOPE,
        location_id: LOC_MIXED,
        status: 'in_progress',
        started_by: 'user-other',
        started_at: '2026-04-07T10:00:00.000Z',
        expected_count: 1,
        present_count: 0,
        missing_count: 0,
        unexpected_count: 0,
      },
      // Out-of-scope client audit (completed — used to test no 409 conflict oracle)
      {
        tenant: TENANT,
        audit_id: 'audit-out-of-scope-completed',
        client_id: CLIENT_OUT_OF_SCOPE,
        location_id: LOC_MIXED,
        status: 'completed',
        started_by: 'user-other',
        started_at: '2026-04-02T10:00:00.000Z',
        expected_count: 1,
        present_count: 1,
        missing_count: 0,
        unexpected_count: 0,
      },
      // Zero-item audit for out-of-scope client (unreadable)
      {
        tenant: TENANT,
        audit_id: 'audit-empty-out-of-scope',
        client_id: CLIENT_OUT_OF_SCOPE,
        location_id: LOC_EMPTY,
        status: 'in_progress',
        started_by: 'user-other',
        started_at: '2026-04-01T10:00:00.000Z',
        expected_count: 0,
        present_count: 0,
        missing_count: 0,
        unexpected_count: 0,
      },
    ],
    asset_audit_items: [
      { tenant: TENANT, audit_id: 'audit-readable-updatable', asset_id: 'asset-updatable-1', result: 'expected' },
      { tenant: TENANT, audit_id: 'audit-readable-readonly', asset_id: 'asset-updatable-2', result: 'expected' },
      { tenant: TENANT, audit_id: 'audit-readable-readonly', asset_id: 'asset-readonly-1', result: 'expected' },
      { tenant: TENANT, audit_id: 'audit-mixed-unreadable-item', asset_id: 'asset-updatable-1', result: 'expected' },
      {
        tenant: TENANT,
        audit_id: 'audit-mixed-unreadable-item',
        asset_id: 'asset-out-of-scope-1',
        result: 'unexpected',
      },
      { tenant: TENANT, audit_id: 'audit-out-of-scope', asset_id: 'asset-out-of-scope-1', result: 'expected' },
      {
        tenant: TENANT,
        audit_id: 'audit-out-of-scope-completed',
        asset_id: 'asset-out-of-scope-1',
        result: 'present',
      },
    ],
    asset_history: [],
  };
  service = new AssetAuditService();
});

describe('AssetAuditService record-level asset authorization', () => {
  it('exercises the real Restricted Asset Operator kernel rules on the fixture assets', async () => {
    const authCtx = await createAssetReadContext(h.knex, TENANT, operatorUser);

    expect(
      await isAssetReadAllowed(h.knex, TENANT, authCtx, { asset_id: 'asset-updatable-1', client_id: CLIENT_IN_SCOPE }),
    ).toBe(true);
    expect(
      await isAssetActionAllowed(
        h.knex,
        TENANT,
        authCtx,
        { asset_id: 'asset-updatable-1', client_id: CLIENT_IN_SCOPE },
        'update',
      ),
    ).toBe(true);

    expect(
      await isAssetReadAllowed(h.knex, TENANT, authCtx, { asset_id: 'asset-readonly-1', client_id: CLIENT_IN_SCOPE }),
    ).toBe(true);
    expect(
      await isAssetActionAllowed(
        h.knex,
        TENANT,
        authCtx,
        { asset_id: 'asset-readonly-1', client_id: CLIENT_IN_SCOPE },
        'update',
      ),
    ).toBe(false);

    expect(
      await isAssetReadAllowed(h.knex, TENANT, authCtx, {
        asset_id: 'asset-out-of-scope-same-team',
        client_id: CLIENT_OUT_OF_SCOPE,
      }),
    ).toBe(false);
    expect(
      await isAssetActionAllowed(
        h.knex,
        TENANT,
        authCtx,
        { asset_id: 'asset-out-of-scope-same-team', client_id: CLIENT_OUT_OF_SCOPE },
        'update',
      ),
    ).toBe(false);
  });

  describe('1. list', () => {
    it('drops audits containing even one unreadable asset and zero-item out-of-scope audits, with matching total and pagination', async () => {
      const page1 = await service.list({ page: 1, limit: 2 }, makeContext());
      const page2 = await service.list({ page: 2, limit: 2 }, makeContext());

      // Visible set ordered by started_at desc:
      // 1. audit-readable-updatable (2026-04-05)
      // 2. audit-readable-readonly (2026-04-04)
      // 3. audit-empty-in-scope (2026-04-03)
      // Dropped: audit-out-of-scope, audit-mixed-unreadable-item, audit-out-of-scope-completed, audit-empty-out-of-scope
      expect(page1.total).toBe(3);
      expect(page1.data.map((a) => a.audit_id)).toEqual([
        'audit-readable-updatable',
        'audit-readable-readonly',
      ]);

      expect(page2.total).toBe(3);
      expect(page2.data.map((a) => a.audit_id)).toEqual(['audit-empty-in-scope']);
    });
  });

  describe('2. get', () => {
    it('throws not_found for an unreadable audit ID without exposing details or items', async () => {
      await expectAuditError(service.get('audit-out-of-scope', makeContext()), 'not_found');
      await expectAuditError(service.get('audit-mixed-unreadable-item', makeContext()), 'not_found');
      await expectAuditError(service.get('audit-empty-out-of-scope', makeContext()), 'not_found');
    });

    it('returns a readable audit including read-only assets in scope', async () => {
      const audit = await service.get('audit-readable-readonly', makeContext());
      expect(audit.audit_id).toBe('audit-readable-readonly');
      expect(audit.items).toHaveLength(2);
    });
  });

  describe('3. start', () => {
    it('rejects a scope containing even one non-updatable asset with permission_denied and zero writes', async () => {
      const beforeAudits = h.state.rows.asset_audits.length;
      const beforeItems = h.state.rows.asset_audit_items.length;

      await expectAuditError(
        service.start({ client_id: CLIENT_IN_SCOPE, location_id: LOC_MIXED, statuses: ['active'] }, makeContext()),
        'permission_denied',
      );

      expect(h.state.rows.asset_audits).toHaveLength(beforeAudits);
      expect(h.state.rows.asset_audit_items).toHaveLength(beforeItems);
    });

    it('rejects an out-of-scope client (even when empty or same-team) with permission_denied and zero writes', async () => {
      const beforeAudits = h.state.rows.asset_audits.length;
      const beforeItems = h.state.rows.asset_audit_items.length;

      await expectAuditError(
        service.start({ client_id: CLIENT_OUT_OF_SCOPE, location_id: LOC_EMPTY }, makeContext()),
        'permission_denied',
      );
      await expectAuditError(
        service.start({ client_id: CLIENT_OUT_OF_SCOPE, location_id: LOC_UPDATABLE_ONLY }, makeContext()),
        'permission_denied',
      );

      expect(h.state.rows.asset_audits).toHaveLength(beforeAudits);
      expect(h.state.rows.asset_audit_items).toHaveLength(beforeItems);
    });

    it('succeeds when every asset in scope is readable and updatable', async () => {
      const created = await service.start(
        { client_id: CLIENT_IN_SCOPE, location_id: LOC_UPDATABLE_ONLY, statuses: ['active'] },
        makeContext(),
      );
      expect(created.expected_count).toBe(1);
      expect(created.items.map((i) => i.asset_id)).toEqual(['asset-updatable-1']);
    });
  });

  describe('4. previewScope', () => {
    it('refuses with permission_denied when any asset in scope is non-updatable or client is out of scope', async () => {
      await expectAuditError(
        service.previewScope(
          { client_id: CLIENT_IN_SCOPE, location_id: LOC_MIXED, statuses: ['active'] },
          makeContext(),
        ),
        'permission_denied',
      );
      await expectAuditError(
        service.previewScope({ client_id: CLIENT_OUT_OF_SCOPE, location_id: LOC_EMPTY }, makeContext()),
        'permission_denied',
      );
      await expectAuditError(
        service.previewScope({ client_id: CLIENT_OUT_OF_SCOPE, location_id: LOC_UPDATABLE_ONLY }, makeContext()),
        'permission_denied',
      );
    });

    it('returns the count when the scope is fully updatable', async () => {
      const count = await service.previewScope(
        { client_id: CLIENT_IN_SCOPE, location_id: LOC_UPDATABLE_ONLY, statuses: ['active'] },
        makeContext(),
      );
      expect(count).toBe(1);
    });
  });

  describe('5. markItem & unmarkItem', () => {
    it('throws not_found with zero writes when marking a readable-but-non-updatable or unreadable asset', async () => {
      const beforeItems = JSON.stringify(h.state.rows.asset_audit_items);

      await expectAuditError(
        service.markItem('audit-readable-readonly', { asset_id: 'asset-readonly-1', method: 'scan' }, makeContext()),
        'not_found',
      );
      await expectAuditError(
        service.markItem(
          'audit-readable-updatable',
          { asset_id: 'asset-out-of-scope-same-team', method: 'scan' },
          makeContext(),
        ),
        'not_found',
      );

      expect(JSON.stringify(h.state.rows.asset_audit_items)).toBe(beforeItems);
    });

    it('throws not_found with zero writes when unmarking a non-updatable asset', async () => {
      h.state.rows.asset_audit_items.find(
        (item) => item.audit_id === 'audit-readable-readonly' && item.asset_id === 'asset-readonly-1',
      )!.result = 'present';
      const beforeItems = JSON.stringify(h.state.rows.asset_audit_items);

      await expectAuditError(
        service.unmarkItem('audit-readable-readonly', 'asset-readonly-1', makeContext()),
        'not_found',
      );

      expect(JSON.stringify(h.state.rows.asset_audit_items)).toBe(beforeItems);
    });

    it('throws not_found (never conflict) on an unreadable audit, including a completed unreadable audit', async () => {
      await expectAuditError(
        service.markItem('audit-out-of-scope', { asset_id: 'asset-updatable-1' }, makeContext()),
        'not_found',
      );
      await expectAuditError(
        service.markItem('audit-out-of-scope-completed', { asset_id: 'asset-updatable-1' }, makeContext()),
        'not_found',
      );
      await expectAuditError(
        service.unmarkItem('audit-out-of-scope-completed', 'asset-out-of-scope-1', makeContext()),
        'not_found',
      );
    });
  });

  describe('6. complete', () => {
    it('refuses atomically with permission_denied when a readable audit has any non-updatable item', async () => {
      const beforeAudits = JSON.stringify(h.state.rows.asset_audits);
      const beforeItems = JSON.stringify(h.state.rows.asset_audit_items);
      const beforeAssets = JSON.stringify(h.state.rows.assets);

      await expectAuditError(service.complete('audit-readable-readonly', makeContext()), 'permission_denied');

      expect(h.state.rows.asset_history).toHaveLength(0);
      expect(JSON.stringify(h.state.rows.assets)).toBe(beforeAssets);
      expect(JSON.stringify(h.state.rows.asset_audits)).toBe(beforeAudits);
      expect(JSON.stringify(h.state.rows.asset_audit_items)).toBe(beforeItems);
    });

    it('throws not_found (never permission_denied or conflict) for an unreadable audit', async () => {
      await expectAuditError(service.complete('audit-out-of-scope', makeContext()), 'not_found');
      await expectAuditError(service.complete('audit-out-of-scope-completed', makeContext()), 'not_found');
      await expectAuditError(service.complete('audit-mixed-unreadable-item', makeContext()), 'not_found');
      expect(h.state.rows.asset_history).toHaveLength(0);
    });

    it('completes when every item in the audit is readable and updatable', async () => {
      const completed = await service.complete('audit-readable-updatable', makeContext());
      expect(completed.status).toBe('completed');
      expect(h.state.rows.asset_history).toHaveLength(1);
      expect(h.state.rows.assets.find((a) => a.asset_id === 'asset-updatable-1')?.last_audit_result).toBe('missing');
    });
  });

  describe('7. cancel', () => {
    it('throws not_found (never permission_denied or conflict) for an unreadable audit with zero writes', async () => {
      const beforeAudits = JSON.stringify(h.state.rows.asset_audits);
      const beforeItems = JSON.stringify(h.state.rows.asset_audit_items);
      const beforeAssets = JSON.stringify(h.state.rows.assets);

      await expectAuditError(service.cancel('audit-out-of-scope', makeContext()), 'not_found');
      await expectAuditError(service.cancel('audit-out-of-scope-completed', makeContext()), 'not_found');
      await expectAuditError(service.cancel('audit-mixed-unreadable-item', makeContext()), 'not_found');

      expect(h.state.rows.asset_history).toHaveLength(0);
      expect(JSON.stringify(h.state.rows.asset_audits)).toBe(beforeAudits);
      expect(JSON.stringify(h.state.rows.asset_audit_items)).toBe(beforeItems);
      expect(JSON.stringify(h.state.rows.assets)).toBe(beforeAssets);
    });

    it('refuses atomically with permission_denied when a readable audit has any non-updatable item', async () => {
      const beforeAudits = JSON.stringify(h.state.rows.asset_audits);
      const beforeItems = JSON.stringify(h.state.rows.asset_audit_items);
      const beforeAssets = JSON.stringify(h.state.rows.assets);

      await expectAuditError(service.cancel('audit-readable-readonly', makeContext()), 'permission_denied');

      expect(h.state.rows.asset_audits.find((a) => a.audit_id === 'audit-readable-readonly')?.status).toBe(
        'in_progress',
      );
      expect(h.state.rows.asset_history).toHaveLength(0);
      expect(JSON.stringify(h.state.rows.asset_audits)).toBe(beforeAudits);
      expect(JSON.stringify(h.state.rows.asset_audit_items)).toBe(beforeItems);
      expect(JSON.stringify(h.state.rows.assets)).toBe(beforeAssets);
    });

    it('cancels when every item in the audit is readable and updatable without touching assets', async () => {
      const beforeAssets = JSON.stringify(h.state.rows.assets);

      const cancelled = await service.cancel('audit-readable-updatable', makeContext());

      expect(cancelled.status).toBe('cancelled');
      expect(h.state.rows.asset_history).toHaveLength(0);
      expect(JSON.stringify(h.state.rows.assets)).toBe(beforeAssets);
    });
  });

  describe('8. unrestricted caller', () => {
    it('lists, gets, previews, starts, marks, unmarks, completes, and cancels unchanged when no narrowing rules apply', async () => {
      h.state.restricted = false;

      const listed = await service.list({}, makeContext());
      expect(listed.total).toBe(7);

      const fetched = await service.get('audit-out-of-scope', makeContext());
      expect(fetched.audit_id).toBe('audit-out-of-scope');

      const previewed = await service.previewScope(
        { client_id: CLIENT_IN_SCOPE, location_id: LOC_MIXED, statuses: ['active'] },
        makeContext(),
      );
      expect(previewed).toBe(2);

      const started = await service.start(
        { client_id: CLIENT_IN_SCOPE, location_id: LOC_MIXED, statuses: ['active'] },
        makeContext(),
      );
      expect(started.expected_count).toBe(2);

      const marked = await service.markItem(
        started.audit_id,
        { asset_id: 'asset-readonly-1', method: 'manual' },
        makeContext(),
      );
      expect(marked.present_count).toBe(1);

      const unmarked = await service.unmarkItem(started.audit_id, 'asset-readonly-1', makeContext());
      expect(unmarked.present_count).toBe(0);

      const completed = await service.complete(started.audit_id, makeContext());
      expect(completed.status).toBe('completed');

      const cancelled = await service.cancel('audit-out-of-scope', makeContext());
      expect(cancelled.status).toBe('cancelled');
    });
  });

  describe('9. missing/unknown user fails closed', () => {
    it('throws permission_denied when userId is missing', async () => {
      await expectAuditError(
        service.list({}, makeContext({ userId: '', user: undefined })),
        'permission_denied',
      );
      await expectAuditError(
        service.get('audit-readable-updatable', makeContext({ userId: undefined, user: undefined })),
        'permission_denied',
      );
    });

    it('throws permission_denied when context.user is absent and users lookup finds no row', async () => {
      await expectAuditError(
        service.list({}, makeContext({ userId: 'user-does-not-exist', user: undefined })),
        'permission_denied',
      );
      await expectAuditError(
        service.previewScope(
          { client_id: CLIENT_IN_SCOPE, location_id: LOC_UPDATABLE_ONLY },
          makeContext({ userId: 'user-does-not-exist', user: undefined }),
        ),
        'permission_denied',
      );
    });

    it('resolves user via tenant-scoped users lookup when context.user is omitted', async () => {
      const listed = await service.list({}, makeContext({ user: undefined }));
      expect(listed.total).toBe(3);
      expect(listed.data.map((a) => a.audit_id)).toEqual([
        'audit-readable-updatable',
        'audit-readable-readonly',
        'audit-empty-in-scope',
      ]);
    });
  });
});
