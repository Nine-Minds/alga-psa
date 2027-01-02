import { describe, expect, it, vi } from 'vitest';
import {
  KNOWN_RMM_PROVIDERS,
  findStrongKeyAssetMatch,
  isPlaceholderAssetSerial,
  normalizeAssetSerial,
  normalizeStrongAssetSerial,
  normalizeStrongAssetTag,
  strongAssetTagFromSnapshot,
  upsertRmmAssetExternalMapping,
} from '../strongKeyAssetMatcher';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    unscoped: (table: string) => conn(table),
  }),
}));

type AssetRow = {
  tenant: string;
  asset_id: string;
  client_id: string | null;
  status?: string | null;
  serial_number?: string | null;
  asset_tag?: string | null;
  asset_tag_normalized?: string | null;
  asset_tag_managed?: boolean;
  rmm_provider?: string | null;
  rmm_device_id?: string | null;
  name?: string | null;
  hostname?: string | null;
  mac_address?: string | null;
};

type AssetStatusRow = {
  tenant: string;
  slug: string;
  kind: string;
};

type ExternalMappingRow = {
  tenant: string;
  integration_type: string;
  alga_entity_type: string;
  alga_entity_id: string;
  external_entity_id: string;
  deleted_at?: string | null;
};

type FakeState = {
  assets: AssetRow[];
  asset_statuses?: AssetStatusRow[];
  tenant_external_entity_mappings?: ExternalMappingRow[];
};

function stripAlias(col: string): string {
  return col.includes('.') ? col.split('.').pop()! : col;
}

function normalizeTag(row: AssetRow): string | null {
  if (row.asset_tag_managed) {
    return row.asset_tag_normalized ?? null;
  }
  const trimmed = String(row.asset_tag ?? '').replace(/^ +| +$/g, '');
  if (!trimmed) return null;
  return trimmed.replace(/[a-z]/g, (c) => c.toUpperCase());
}

function createFakeKnex(state: FakeState) {
  const queryLog: Array<{
    table: string;
    forUpdateCalled: boolean;
    limitValue?: number;
    orderByArgs?: [string, string?];
  }> = [];

  class SubqueryBuilder {
    fromTable = '';
    eqs: Array<[string, unknown]> = [];
    nullCols: string[] = [];
    raws: Array<{ sql: string; bindings: unknown[] }> = [];

    select() { return this; }
    from(table: string) {
      this.fromTable = table.split(/\s+as\s+/i)[0]!;
      return this;
    }
    where(col: string | Record<string, unknown>, val?: unknown) {
      if (typeof col === 'string') {
        this.eqs.push([stripAlias(col), val]);
      } else {
        for (const [k, v] of Object.entries(col)) this.eqs.push([stripAlias(k), v]);
      }
      return this;
    }
    andWhere(col: string, val: unknown) {
      return this.where(col, val);
    }
    whereNull(col: string) {
      this.nullCols.push(stripAlias(col));
      return this;
    }
    whereRaw(sql: string, bindings: unknown[] = []) {
      this.raws.push({ sql, bindings });
      return this;
    }
    andWhereRaw(sql: string, bindings: unknown[] = []) {
      return this.whereRaw(sql, bindings);
    }

    matchesOuter(outerRow: AssetRow): boolean {
      const rows: any[] =
        this.fromTable === 'asset_statuses'
          ? state.asset_statuses ?? []
          : this.fromTable === 'tenant_external_entity_mappings'
            ? state.tenant_external_entity_mappings ?? []
            : [];

      return rows.some((subRow) => {
        for (const [col, val] of this.eqs) {
          if (subRow[col] !== val) return false;
        }
        for (const col of this.nullCols) {
          if (subRow[col] !== null && subRow[col] !== undefined) return false;
        }
        for (const { sql, bindings } of this.raws) {
          if (/s\.tenant\s*=\s*a\.tenant/i.test(sql) || /m\.tenant\s*=\s*a\.tenant/i.test(sql)) {
            if (subRow.tenant !== outerRow.tenant) return false;
          } else if (/s\.slug\s*=\s*a\.status/i.test(sql)) {
            if (subRow.slug !== outerRow.status) return false;
          } else if (/m\.alga_entity_id\s*=\s*a\.asset_id::text/i.test(sql)) {
            if (String(subRow.alga_entity_id) !== String(outerRow.asset_id)) return false;
          } else if (/m\.integration_type\s*=\s*\?/i.test(sql)) {
            const incoming = bindings[0] as string;
            const providers = bindings[1] as string[];
            const t = String(subRow.integration_type ?? '');
            const matchesType =
              t === incoming ||
              providers.includes(t) ||
              t.startsWith('asset:');
            if (!matchesType) return false;
          } else {
            throw new Error(`Unsupported subquery raw SQL: ${sql}`);
          }
        }
        return true;
      });
    }
  }

  class QueryBuilder {
    private readonly table: string;
    private eqs: Array<[string, unknown]> = [];
    private nullCols: string[] = [];
    private notNullCols: string[] = [];
    private raws: Array<{ sql: string; bindings: unknown[] }> = [];
    private notExistsBuilders: SubqueryBuilder[] = [];
    private forUpdateCalled = false;
    private limitValue?: number;
    private orderByArgs?: [string, string?];

    constructor(tableExpr: string) {
      this.table = tableExpr.split(/\s+as\s+/i)[0]!;
    }

    where(col: string | Record<string, unknown>, val?: unknown) {
      if (typeof col === 'string') {
        this.eqs.push([stripAlias(col), val]);
      } else {
        for (const [k, v] of Object.entries(col)) this.eqs.push([stripAlias(k), v]);
      }
      return this;
    }

    whereNull(col: string) {
      this.nullCols.push(stripAlias(col));
      return this;
    }

    whereNotNull(col: string) {
      this.notNullCols.push(stripAlias(col));
      return this;
    }

    whereRaw(sql: string, bindings: unknown[] = []) {
      this.raws.push({ sql, bindings });
      return this;
    }

    whereNotExists(cb: (this: SubqueryBuilder) => void) {
      const sub = new SubqueryBuilder();
      cb.call(sub);
      this.notExistsBuilders.push(sub);
      return this;
    }

    select() { return this; }

    orderBy(col: string, dir?: string) {
      this.orderByArgs = [col, dir];
      return this;
    }

    limit(n: number) {
      this.limitValue = n;
      return this;
    }

    forUpdate() {
      this.forUpdateCalled = true;
      return this;
    }

    private execute() {
      queryLog.push({
        table: this.table,
        forUpdateCalled: this.forUpdateCalled,
        limitValue: this.limitValue,
        orderByArgs: this.orderByArgs,
      });

      let rows =
        this.table === 'tenant_external_entity_mappings'
          ? ([...(state.tenant_external_entity_mappings ?? [])] as any[])
          : ([...state.assets] as any[]);
      for (const [col, val] of this.eqs) {
        rows = rows.filter((r) => (r as any)[col] === val);
      }
      for (const col of this.nullCols) {
        rows = rows.filter((r) => (r as any)[col] === null || (r as any)[col] === undefined);
      }
      for (const col of this.notNullCols) {
        rows = rows.filter((r) => (r as any)[col] !== null && (r as any)[col] !== undefined);
      }
      for (const { sql, bindings } of this.raws) {
        if (/LOWER\(COALESCE\(a\.status,\s*''\)\)\s*<>\s*'retired'/i.test(sql)) {
          rows = rows.filter((r) => String(r.status ?? '').toLowerCase() !== 'retired');
        } else if (/LOWER\(BTRIM\(a\.serial_number/i.test(sql)) {
          const target = String(bindings[0] ?? '');
          rows = rows.filter((r) => {
            if (typeof r.serial_number !== 'string') return false;
            return r.serial_number.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').toLowerCase() === target;
          });
        } else if (/asset_tag_managed/i.test(sql)) {
          const target = String(bindings[0] ?? '');
          rows = rows.filter((r) => normalizeTag(r) === target);
        } else if (/COALESCE\(external_realm_id,\s*''\)\s*=\s*\?/i.test(sql)) {
          const target = String(bindings[0] ?? '');
          rows = rows.filter((r) => String(r.external_realm_id ?? '') === target);
        } else {
          throw new Error(`Unsupported raw SQL: ${sql}`);
        }
      }
      for (const sub of this.notExistsBuilders) {
        rows = rows.filter((r) => !sub.matchesOuter(r));
      }

      if (this.orderByArgs) {
        const col = stripAlias(this.orderByArgs[0]);
        rows.sort((a, b) => String((a as any)[col]).localeCompare(String((b as any)[col])));
      }
      if (typeof this.limitValue === 'number') {
        rows = rows.slice(0, this.limitValue);
      }

      return rows;
    }

    async first(...cols: string[]) {
      const row = this.execute()[0];
      if (!row) return undefined;
      if (!cols.length) return { ...row };
      const out: Record<string, unknown> = {};
      for (const c of cols) out[stripAlias(c)] = row[stripAlias(c)];
      return out;
    }

    async update(patch: Record<string, unknown>) {
      const matched = this.execute();
      for (const row of matched) Object.assign(row, patch);
      return matched.length;
    }

    async insert(row: Record<string, unknown>) {
      state.tenant_external_entity_mappings ??= [];
      state.tenant_external_entity_mappings.push(row as any);
      return [row];
    }

    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      return Promise.resolve(this.execute().map((r) => ({ asset_id: r.asset_id }))).then(resolve, reject);
    }
  }

  const knex: any = (table: string) => new QueryBuilder(table);
  knex.raw = (sql: string, bindings: unknown[] = []) => ({ sql, bindings });
  knex.fn = { now: () => new Date('2026-12-01T00:00:00.000Z') };
  return { knex, queryLog };
}

describe('strongKeyAssetMatcher normalizers and blocklist', () => {
  it('1. normalizes serial numbers by trimming whitespace/tabs/newlines and lowercasing', () => {
    expect(normalizeAssetSerial('  \tABC-123\r\n ')).toBe('abc-123');
    expect(normalizeAssetSerial('SN-1')).toBe('sn-1');
    expect(normalizeAssetSerial('')).toBeNull();
    expect(normalizeAssetSerial('   \t\n  ')).toBeNull();
    expect(normalizeAssetSerial(null)).toBeNull();
    expect(normalizeAssetSerial(undefined)).toBeNull();
    expect(normalizeAssetSerial(12345 as unknown)).toBeNull();
  });

  it('4. rejects OEM/BIOS/DMI/generic/sequential/repeated placeholder serials before any DB query', () => {
    const placeholders = [
      '',
      '   ',
      null,
      undefined,
      'To Be Filled By O.E.M.',
      'to be filled by oem',
      'To Be Filled By   O.E.M',
      'Filled By O.E.M.',
      'Default string',
      'None',
      'N/A',
      'NA',
      'null',
      'nil',
      'Unknown',
      'Unavailable',
      'Not Specified',
      'Not Available',
      'Not Applicable',
      'Empty',
      'Invalid',
      'TBD',
      'Pending',
      'Test',
      'Serial',
      'SerialNumber',
      'Serial Number',
      'OEM',
      'Default',
      'System Serial Number',
      'Chassis Serial Number',
      'Board Serial Number',
      'Base Board Serial Number',
      'MB-1234567890',
      'Asset-1234567890',
      '00000000',
      '00000000-0000-0000-0000-000000000000',
      'FFFFFFFF',
      'XXXXXXXX',
      '11111111',
      '99999999',
      '********',
      '----',
      '-',
      '0',
      'x',
      '0123456789',
      '1234567890',
      '123456789',
      '123456',
      '12345',
    ];

    for (const value of placeholders) {
      expect(isPlaceholderAssetSerial(value), `expected placeholder: ${String(value)}`).toBe(true);
      expect(normalizeStrongAssetSerial(value), `expected null strong serial: ${String(value)}`).toBeNull();
    }

    // Real serial numbers pass
    expect(isPlaceholderAssetSerial('SN-1')).toBe(false);
    expect(normalizeStrongAssetSerial('  C02YX123MD6R\n')).toBe('c02yx123md6r');
    expect(normalizeStrongAssetSerial('5CG1234ABC')).toBe('5cg1234abc');
  });

  it('2. normalizes physical asset tags and rejects synthetic provider-prefixed snapshot tags', () => {
    expect(normalizeStrongAssetTag('  tag-0042 \t')).toBe('TAG-0042');
    expect(normalizeStrongAssetTag('   ')).toBeNull();
    expect(normalizeStrongAssetTag(null)).toBeNull();

    expect(strongAssetTagFromSnapshot({ provider: 'tanium', assetTag: 'TAG-0042' })).toBe('TAG-0042');
    expect(strongAssetTagFromSnapshot({ provider: 'tanium', assetTag: '  tag-0042 ' })).toBe('TAG-0042');
    expect(strongAssetTagFromSnapshot({ provider: 'custom_rmm', assetTag: 'custom_rmm:dev-1' })).toBeNull();

    for (const provider of KNOWN_RMM_PROVIDERS) {
      expect(
        strongAssetTagFromSnapshot({ provider: 'tanium', assetTag: `${provider}:device-123` }),
        `expected synthetic tag rejected for ${provider}`,
      ).toBeNull();
    }
  });
});

describe('findStrongKeyAssetMatch', () => {
  it('1. matches single unmapped manual asset by case/whitespace-normalized serial and applies locking/ordering', async () => {
    const { knex, queryLog } = createFakeKnex({
      assets: [
        {
          tenant: 't1',
          asset_id: 'a-1',
          client_id: 'c1',
          status: 'held_by_msp',
          serial_number: '  SN-ABC-99\t\n',
        },
      ],
    });

    const result = await findStrongKeyAssetMatch(knex, {
      tenant: 't1',
      clientId: 'c1',
      integrationType: 'ninjaone',
      serialNumber: ' sn-abc-99 ',
      forUpdate: true,
    });

    expect(result).toEqual({
      outcome: 'matched',
      matchKey: 'serial',
      assetId: 'a-1',
      normalizedKey: 'sn-abc-99',
    });
    expect(queryLog).toHaveLength(1);
    expect(queryLog[0]).toMatchObject({
      table: 'assets',
      forUpdateCalled: true,
      limitValue: 10,
      orderByArgs: ['a.asset_id', 'asc'],
    });
  });

  it('2. falls back to asset_tag when serial is missing, blocklisted, or yields zero matches', async () => {
    const { knex, queryLog } = createFakeKnex({
      assets: [
        {
          tenant: 't1',
          asset_id: 'a-tag-unmanaged',
          client_id: 'c1',
          status: 'active',
          serial_number: '',
          asset_tag: '  acme-007 ',
          asset_tag_managed: false,
        },
        {
          tenant: 't1',
          asset_id: 'a-tag-managed',
          client_id: 'c1',
          status: 'in_stock',
          serial_number: null,
          asset_tag: 'acme-008',
          asset_tag_normalized: 'ACME-008',
          asset_tag_managed: true,
        },
      ],
    });

    // Blocklisted serial does NOT query serial, goes straight to asset_tag
    const res1 = await findStrongKeyAssetMatch(knex, {
      tenant: 't1',
      clientId: 'c1',
      integrationType: 'datto',
      serialNumber: 'To Be Filled By O.E.M.',
      assetTag: 'ACME-007',
    });
    expect(res1).toEqual({
      outcome: 'matched',
      matchKey: 'asset_tag',
      assetId: 'a-tag-unmanaged',
      normalizedKey: 'ACME-007',
    });
    expect(queryLog).toHaveLength(1);

    // Non-matching real serial queries serial (0 matches) then falls back to managed asset_tag
    const res2 = await findStrongKeyAssetMatch(knex, {
      tenant: 't1',
      clientId: 'c1',
      integrationType: 'datto',
      serialNumber: 'SN-UNMATCHED-999',
      assetTag: ' acme-008 ',
    });
    expect(res2).toEqual({
      outcome: 'matched',
      matchKey: 'asset_tag',
      assetId: 'a-tag-managed',
      normalizedKey: 'ACME-008',
    });
    expect(queryLog).toHaveLength(3);
  });

  it('3. prefers serial over asset_tag when serial matches Asset A and asset_tag matches Asset B', async () => {
    const { knex, queryLog } = createFakeKnex({
      assets: [
        { tenant: 't1', asset_id: 'asset-a', client_id: 'c1', status: 'active', serial_number: 'SER-100', asset_tag: 'TAG-A' },
        { tenant: 't1', asset_id: 'asset-b', client_id: 'c1', status: 'active', serial_number: 'SER-200', asset_tag: 'TAG-B' },
      ],
    });

    const result = await findStrongKeyAssetMatch(knex, {
      tenant: 't1',
      clientId: 'c1',
      integrationType: 'tanium',
      serialNumber: 'ser-100',
      assetTag: 'TAG-B',
    });

    expect(result).toEqual({
      outcome: 'matched',
      matchKey: 'serial',
      assetId: 'asset-a',
      normalizedKey: 'ser-100',
    });
    expect(queryLog).toHaveLength(1);
  });

  it('4. never queries the database when serial is a placeholder and no asset tag is supplied', async () => {
    const { knex, queryLog } = createFakeKnex({
      assets: [
        { tenant: 't1', asset_id: 'a-oem', client_id: 'c1', status: 'active', serial_number: 'To Be Filled By O.E.M.' },
        { tenant: 't1', asset_id: 'a-zero', client_id: 'c1', status: 'active', serial_number: '00000000' },
      ],
    });

    expect(
      await findStrongKeyAssetMatch(knex, {
        tenant: 't1',
        clientId: 'c1',
        integrationType: 'ninjaone',
        serialNumber: 'To Be Filled By O.E.M.',
        assetTag: null,
      }),
    ).toEqual({ outcome: 'none' });

    expect(
      await findStrongKeyAssetMatch(knex, {
        tenant: 't1',
        clientId: 'c1',
        integrationType: 'ninjaone',
        serialNumber: '00000000',
        assetTag: null,
      }),
    ).toEqual({ outcome: 'none' });

    expect(queryLog).toHaveLength(0);
  });

  it('5. returns ambiguous on 2+ serial matches without falling back to asset_tag, and returns ambiguous on 2+ tag matches', async () => {
    const { knex, queryLog } = createFakeKnex({
      assets: [
        { tenant: 't1', asset_id: 'a-1', client_id: 'c1', status: 'active', serial_number: 'DUP-SN', asset_tag: 'UNIQUE-TAG' },
        { tenant: 't1', asset_id: 'a-2', client_id: 'c1', status: 'in_stock', serial_number: 'dup-sn', asset_tag: 'OTHER-TAG' },
        { tenant: 't1', asset_id: 'a-3', client_id: 'c1', status: 'active', serial_number: null, asset_tag: 'DUP-TAG' },
        { tenant: 't1', asset_id: 'a-4', client_id: 'c1', status: 'held_by_msp', serial_number: null, asset_tag: 'dup-tag' },
      ],
    });

    const serialAmbiguous = await findStrongKeyAssetMatch(knex, {
      tenant: 't1',
      clientId: 'c1',
      integrationType: 'datto',
      serialNumber: 'DUP-SN',
      assetTag: 'UNIQUE-TAG',
    });

    expect(serialAmbiguous).toEqual({
      outcome: 'ambiguous',
      matchKey: 'serial',
      normalizedKey: 'dup-sn',
      candidateAssetIds: ['a-1', 'a-2'],
    });
    // Stopped immediately; did not query asset_tag
    expect(queryLog).toHaveLength(1);

    const tagAmbiguous = await findStrongKeyAssetMatch(knex, {
      tenant: 't1',
      clientId: 'c1',
      integrationType: 'datto',
      serialNumber: null,
      assetTag: 'DUP-TAG',
    });

    expect(tagAmbiguous).toEqual({
      outcome: 'ambiguous',
      matchKey: 'asset_tag',
      normalizedKey: 'DUP-TAG',
      candidateAssetIds: ['a-3', 'a-4'],
    });
  });

  it('6. excludes retired and custom archived statuses while allowing active, inactive, held_by_msp, in_stock, and maintenance', async () => {
    const { knex } = createFakeKnex({
      assets: [
        { tenant: 't1', asset_id: 'a-retired', client_id: 'c1', status: 'Retired', serial_number: 'SN-RET' },
        { tenant: 't1', asset_id: 'a-custom-arch', client_id: 'c1', status: 'decommissioned', serial_number: 'SN-ARCH' },
        { tenant: 't1', asset_id: 'a-active', client_id: 'c1', status: 'active', serial_number: 'SN-ACTIVE' },
        { tenant: 't1', asset_id: 'a-inactive', client_id: 'c1', status: 'inactive', serial_number: 'SN-INACTIVE' },
        { tenant: 't1', asset_id: 'a-held', client_id: 'c1', status: 'held_by_msp', serial_number: 'SN-HELD' },
        { tenant: 't1', asset_id: 'a-stock', client_id: 'c1', status: 'in_stock', serial_number: 'SN-STOCK' },
        { tenant: 't1', asset_id: 'a-maint', client_id: 'c1', status: 'maintenance', serial_number: 'SN-MAINT' },
      ],
      asset_statuses: [
        { tenant: 't1', slug: 'decommissioned', kind: 'archived' },
        { tenant: 't1', slug: 'held_by_msp', kind: 'pending' },
        { tenant: 't1', slug: 'inactive', kind: 'undeployable' },
      ],
    });

    expect(
      await findStrongKeyAssetMatch(knex, { tenant: 't1', clientId: 'c1', integrationType: 'ninjaone', serialNumber: 'SN-RET' }),
    ).toEqual({ outcome: 'none' });
    expect(
      await findStrongKeyAssetMatch(knex, { tenant: 't1', clientId: 'c1', integrationType: 'ninjaone', serialNumber: 'SN-ARCH' }),
    ).toEqual({ outcome: 'none' });

    for (const [serial, expectedId] of [
      ['SN-ACTIVE', 'a-active'],
      ['SN-INACTIVE', 'a-inactive'],
      ['SN-HELD', 'a-held'],
      ['SN-STOCK', 'a-stock'],
      ['SN-MAINT', 'a-maint'],
    ] as const) {
      const res = await findStrongKeyAssetMatch(knex, {
        tenant: 't1',
        clientId: 'c1',
        integrationType: 'ninjaone',
        serialNumber: serial,
      });
      expect(res).toMatchObject({ outcome: 'matched', assetId: expectedId });
    }
  });

  it('7. enforces client and tenant isolation and ignores empty clientId without querying DB', async () => {
    const { knex, queryLog } = createFakeKnex({
      assets: [
        { tenant: 't1', asset_id: 'a-other-client', client_id: 'c2', status: 'active', serial_number: 'SN-ISO' },
        { tenant: 't1', asset_id: 'a-null-client', client_id: null, status: 'active', serial_number: 'SN-ISO' },
        { tenant: 't2', asset_id: 'a-other-tenant', client_id: 'c1', status: 'active', serial_number: 'SN-ISO' },
      ],
    });

    expect(
      await findStrongKeyAssetMatch(knex, { tenant: 't1', clientId: '   ', integrationType: 'datto', serialNumber: 'SN-ISO' }),
    ).toEqual({ outcome: 'none' });
    expect(queryLog).toHaveLength(0);

    expect(
      await findStrongKeyAssetMatch(knex, { tenant: 't1', clientId: 'c1', integrationType: 'datto', serialNumber: 'SN-ISO' }),
    ).toEqual({ outcome: 'none' });
  });

  it('8. protects RMM-mapped assets across providers while allowing non-RMM (hudu) and tombstoned mappings', async () => {
    const { knex } = createFakeKnex({
      assets: [
        { tenant: 't1', asset_id: 'a-rmm-col', client_id: 'c1', status: 'active', serial_number: 'SN-COL', rmm_provider: 'datto', rmm_device_id: null },
        { tenant: 't1', asset_id: 'a-rmm-dev', client_id: 'c1', status: 'active', serial_number: 'SN-DEV', rmm_provider: null, rmm_device_id: 'dev-1' },
        { tenant: 't1', asset_id: 'a-same-map', client_id: 'c1', status: 'active', serial_number: 'SN-SAME' },
        { tenant: 't1', asset_id: 'a-other-rmm', client_id: 'c1', status: 'active', serial_number: 'SN-OTHER' },
        { tenant: 't1', asset_id: 'a-inbound-map', client_id: 'c1', status: 'active', serial_number: 'SN-INBOUND' },
        { tenant: 't1', asset_id: 'a-hudu-only', client_id: 'c1', status: 'active', serial_number: 'SN-HUDU' },
        { tenant: 't1', asset_id: 'a-tombstoned', client_id: 'c1', status: 'active', serial_number: 'SN-TOMB' },
      ],
      tenant_external_entity_mappings: [
        { tenant: 't1', integration_type: 'ninjaone', alga_entity_type: 'asset', alga_entity_id: 'a-same-map', external_entity_id: '1', deleted_at: null },
        { tenant: 't1', integration_type: 'tacticalrmm', alga_entity_type: 'asset', alga_entity_id: 'a-other-rmm', external_entity_id: '2', deleted_at: null },
        { tenant: 't1', integration_type: 'asset:custom-feed', alga_entity_type: 'asset', alga_entity_id: 'a-inbound-map', external_entity_id: '3', deleted_at: null },
        { tenant: 't1', integration_type: 'hudu', alga_entity_type: 'asset', alga_entity_id: 'a-hudu-only', external_entity_id: '4', deleted_at: null },
        { tenant: 't1', integration_type: 'ninjaone', alga_entity_type: 'asset', alga_entity_id: 'a-tombstoned', external_entity_id: '5', deleted_at: '2026-11-01T00:00:00Z' },
      ],
    });

    for (const blockedSerial of ['SN-COL', 'SN-DEV', 'SN-SAME', 'SN-OTHER', 'SN-INBOUND']) {
      expect(
        await findStrongKeyAssetMatch(knex, { tenant: 't1', clientId: 'c1', integrationType: 'ninjaone', serialNumber: blockedSerial }),
        `expected ${blockedSerial} to be blocked`,
      ).toEqual({ outcome: 'none' });
    }

    expect(
      await findStrongKeyAssetMatch(knex, { tenant: 't1', clientId: 'c1', integrationType: 'ninjaone', serialNumber: 'SN-HUDU' }),
    ).toMatchObject({ outcome: 'matched', assetId: 'a-hudu-only' });

    expect(
      await findStrongKeyAssetMatch(knex, { tenant: 't1', clientId: 'c1', integrationType: 'ninjaone', serialNumber: 'SN-TOMB' }),
    ).toMatchObject({ outcome: 'matched', assetId: 'a-tombstoned' });
  });

  it('9. never matches on hostname, name, or MAC address alone', async () => {
    const { knex } = createFakeKnex({
      assets: [
        {
          tenant: 't1',
          asset_id: 'a-host-mac',
          client_id: 'c1',
          status: 'active',
          name: 'DESKTOP-ALICE',
          hostname: 'DESKTOP-ALICE',
          mac_address: 'AA:BB:CC:DD:EE:FF',
          serial_number: null,
          asset_tag: 'TAG-OTHER',
        },
      ],
    });

    const result = await findStrongKeyAssetMatch(knex, {
      tenant: 't1',
      clientId: 'c1',
      integrationType: 'datto',
      serialNumber: null,
      assetTag: null,
    });

    expect(result).toEqual({ outcome: 'none' });
  });
});

describe('upsertRmmAssetExternalMapping', () => {
  it('revives a tombstoned mapping in the same realm in place instead of inserting a duplicate row', async () => {
    const state: FakeState = {
      assets: [],
      tenant_external_entity_mappings: [
        {
          id: 'tomb_1',
          tenant: 't1',
          integration_type: 'datto',
          alga_entity_type: 'asset',
          alga_entity_id: 'asset_1',
          external_entity_id: 'old_dev',
          external_realm_id: 'site_1',
          sync_status: 'unlinked',
          deleted_at: '2026-11-01T00:00:00.000Z',
        } as any,
      ],
    };
    const { knex } = createFakeKnex(state);

    await upsertRmmAssetExternalMapping(knex, {
      tenant: 't1',
      integrationType: 'datto',
      assetId: 'asset_1',
      externalDeviceId: 'new_dev',
      externalRealmId: 'site_1',
      metadata: { source: 'revived' },
    });

    expect(state.tenant_external_entity_mappings).toHaveLength(1);
    expect(state.tenant_external_entity_mappings![0]).toMatchObject({
      id: 'tomb_1',
      external_entity_id: 'new_dev',
      external_realm_id: 'site_1',
      sync_status: 'synced',
      deleted_at: null,
      metadata: { source: 'revived' },
    });
  });

  it('inserts a new mapping when no existing row matches the unique realm key', async () => {
    const state: FakeState = {
      assets: [],
      tenant_external_entity_mappings: [],
    };
    const { knex } = createFakeKnex(state);

    await upsertRmmAssetExternalMapping(knex, {
      tenant: 't1',
      integrationType: 'ninjaone',
      assetId: 'asset_2',
      externalDeviceId: 'dev_2',
      externalRealmId: 'org_2',
      metadata: { nodeClass: 'WINDOWS_WORKSTATION' },
    });

    expect(state.tenant_external_entity_mappings).toHaveLength(1);
    expect(state.tenant_external_entity_mappings![0]).toMatchObject({
      tenant: 't1',
      integration_type: 'ninjaone',
      alga_entity_type: 'asset',
      alga_entity_id: 'asset_2',
      external_entity_id: 'dev_2',
      external_realm_id: 'org_2',
      sync_status: 'synced',
    });
  });
});
