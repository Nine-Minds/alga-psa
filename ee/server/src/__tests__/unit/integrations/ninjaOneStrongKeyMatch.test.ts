import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NinjaOneDevice, NinjaOneDeviceDetail } from '../../../interfaces/ninjaone.interfaces';

const h = vi.hoisted(() => ({
  knex: null as any,
  ninjaClient: {
    getDevicesByOrganization: vi.fn(),
    getDevice: vi.fn(),
  },
  warnSpy: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  applySignedInUser: vi.fn(async () => undefined),
  nextAssetSeq: 0,
  nextMappingSeq: 0,
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: h.knex })),
}));

vi.mock('@alga-psa/db', () => ({
  withTransaction: vi.fn(async (conn: any, cb: (trx: any) => Promise<any>) => cb(conn)),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    unscoped: (table: string) => conn(table),
    tenantJoin: (q: any, joinedTable: string, _left: string, _right: string, opts?: any) => {
      q.addJoin(joinedTable, opts);
      return q;
    },
  }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: vi.fn(),
    warn: (...args: unknown[]) => h.warnSpy(...args),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../ninjaOneClient', () => ({}));
vi.mock('@ee/lib/integrations/ninjaone/ninjaOneClient', () => ({
  createNinjaOneClient: vi.fn(async () => h.ninjaClient),
}));

vi.mock('@alga-psa/shared/services/assetNumbering', async () => {
  const actual: any = await vi.importActual('@alga-psa/shared/services/assetNumbering');
  return {
    ...actual,
    prepareAssetIdentity: vi.fn(async () => {
      const n = ++h.nextAssetSeq;
      const tag = String(n).padStart(5, '0');
      return {
        asset_id: `ninja_created_${n}`,
        asset_tag: tag,
        asset_tag_normalized: tag,
        asset_tag_legacy_exempt: false,
        asset_tag_managed: false,
      };
    }),
  };
});

vi.mock('@alga-psa/workflow-streams', () => ({
  getRedisStreamClient: () => ({ publishEvent: h.publishEvent }),
  buildIntegrationSyncStartedPayload: (p: unknown) => p,
  buildIntegrationSyncCompletedPayload: (p: unknown) => p,
  buildIntegrationSyncFailedPayload: (p: unknown) => p,
}));

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: (...args: unknown[]) => h.publishWorkflowEvent(...args),
}));

vi.mock('@alga-psa/shared/rmm/autoAssignFromSignedInUser', () => ({
  applyRmmSignedInUserAssignment: (...args: unknown[]) => h.applySignedInUser(...args),
}));

import { NinjaOneSyncEngine } from '@ee/lib/integrations/ninjaone/sync/syncEngine';

type DbState = {
  users: Array<any>;
  rmm_integrations: Array<any>;
  rmm_organization_mappings: Array<any>;
  assets: Array<any>;
  asset_statuses: Array<any>;
  asset_custody: Array<any>;
  asset_custody_events: Array<any>;
  asset_history: Array<any>;
  workstation_assets: Array<any>;
  server_assets: Array<any>;
  network_device_assets: Array<any>;
  tenant_external_entity_mappings: Array<any>;
};

function stripAlias(col: string): string {
  return col.includes('.') ? col.split('.').pop()! : col;
}

function tableName(expr: string): string {
  return expr.split(/\s+as\s+/i)[0]!.trim();
}

function tableAlias(expr: string): string {
  const parts = expr.split(/\s+as\s+/i);
  return (parts[1] ?? parts[0]!).trim();
}

function createFakeKnex(state: DbState) {
  function rowsFor(expr: string): any[] {
    const key = tableName(expr) as keyof DbState;
    if (!(state as any)[key]) (state as any)[key] = [];
    return (state as any)[key];
  }

  class SubQB {
    fromTable = '';
    eqs: Array<[string, unknown]> = [];
    nullCols: string[] = [];
    raws: Array<{ sql: string; bindings: unknown[] }> = [];

    select() { return this; }
    from(table: string) {
      this.fromTable = tableName(table);
      return this;
    }
    where(col: string | Record<string, unknown>, val?: unknown) {
      if (typeof col === 'string') this.eqs.push([stripAlias(col), val]);
      else for (const [k, v] of Object.entries(col)) this.eqs.push([stripAlias(k), v]);
      return this;
    }
    andWhere(col: string, val: unknown) { return this.where(col, val); }
    whereNull(col: string) { this.nullCols.push(stripAlias(col)); return this; }
    whereRaw(sql: string, bindings: unknown[] = []) { this.raws.push({ sql, bindings }); return this; }
    andWhereRaw(sql: string, bindings: unknown[] = []) { return this.whereRaw(sql, bindings); }

    matchesOuter(outerRow: any): boolean {
      const rows = rowsFor(this.fromTable);
      return rows.some((subRow) => {
        for (const [col, val] of this.eqs) {
          if (subRow[col] !== val) return false;
        }
        for (const col of this.nullCols) {
          if (subRow[col] !== null && typeof subRow[col] !== 'undefined') return false;
        }
        for (const { sql, bindings } of this.raws) {
          if (/s\.tenant\s*=\s*a\.tenant/i.test(sql) || /m\.tenant\s*=\s*a\.tenant/i.test(sql)) {
            if (subRow.tenant !== outerRow.tenant) return false;
          } else if (/s\.slug\s*=\s*a\.status/i.test(sql)) {
            if (subRow.slug !== outerRow.status) return false;
          } else if (/m\.alga_entity_id\s*=\s*a\.asset_id::text/i.test(sql)) {
            if (String(subRow.alga_entity_id) !== String(outerRow.asset_id)) return false;
          } else if (/m\.integration_type\s*=\s*\?/i.test(sql)) {
            const incoming = String(bindings[0] ?? '');
            const providers = (bindings[1] as string[]) ?? [];
            const t = String(subRow.integration_type ?? '');
            if (!(t === incoming || providers.includes(t) || t.startsWith('asset:'))) return false;
          }
        }
        return true;
      });
    }
  }

  class QB {
    private readonly baseTable: string;
    private readonly baseAlias: string;
    private joinedAssetsAlias: string | null = null;
    private wheres: Array<{ alias?: string; col: string; val: unknown }> = [];
    private whereIns: Array<{ col: string; vals: unknown[] }> = [];
    private notNulls: Array<{ alias?: string; col: string }> = [];
    private isNulls: Array<{ alias?: string; col: string }> = [];
    private rawChecks: Array<(row: any) => boolean> = [];
    private notExists: SubQB[] = [];
    private selectCols: string[] = [];
    private orderByCol?: string;
    private limitVal?: number;

    constructor(tableExpr: string) {
      this.baseTable = tableName(tableExpr);
      this.baseAlias = tableAlias(tableExpr);
    }

    addJoin(joinedExpr: string) {
      if (tableName(joinedExpr) === 'assets') {
        this.joinedAssetsAlias = tableAlias(joinedExpr);
      }
      return this;
    }

    where(arg: string | Record<string, unknown>, val?: unknown) {
      if (typeof arg === 'string') {
        const [alias, col] = arg.includes('.') ? arg.split('.') : [undefined, arg];
        this.wheres.push({ alias, col: col!, val });
      } else {
        for (const [k, v] of Object.entries(arg)) {
          const [alias, col] = k.includes('.') ? k.split('.') : [undefined, k];
          this.wheres.push({ alias, col: col!, val: v });
        }
      }
      return this;
    }

    andWhere(col: string, val: unknown) { return this.where(col, val); }
    whereIn(col: string, vals: unknown[]) { this.whereIns.push({ col: stripAlias(col), vals }); return this; }
    whereNotNull(col: string) {
      const [alias, c] = col.includes('.') ? col.split('.') : [undefined, col];
      this.notNulls.push({ alias, col: c! });
      return this;
    }
    whereNull(col: string) {
      const [alias, c] = col.includes('.') ? col.split('.') : [undefined, col];
      this.isNulls.push({ alias, col: c! });
      return this;
    }
    forUpdate() { return this; }
    orderBy(col: string) { this.orderByCol = stripAlias(col); return this; }
    limit(n: number) { this.limitVal = n; return this; }
    select(...cols: Array<string | string[]>) {
      this.selectCols = cols.flat();
      return this;
    }
    whereNotExists(cb: (this: SubQB) => void) {
      const sub = new SubQB();
      cb.call(sub);
      this.notExists.push(sub);
      return this;
    }
    whereRaw(sql: string, bindings: unknown[] = []) {
      if (/LOWER\(COALESCE\(a\.status,\s*''\)\)\s*<>\s*'retired'/i.test(sql)) {
        this.rawChecks.push((r) => String(r.status ?? '').toLowerCase() !== 'retired');
      } else if (/LOWER\(BTRIM\(a\.serial_number/i.test(sql)) {
        const target = String(bindings[0] ?? '');
        this.rawChecks.push(
          (r) =>
            typeof r.serial_number === 'string' &&
            r.serial_number.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').toLowerCase() === target,
        );
      } else if (/COALESCE\(external_realm_id,\s*''\)\s*=\s*\?/i.test(sql)) {
        const target = String(bindings[0] ?? '');
        this.rawChecks.push((r) => String(r.external_realm_id ?? '') === target);
      } else if (/asset_tag_managed/i.test(sql)) {
        const target = String(bindings[0] ?? '');
        this.rawChecks.push((r) => {
          const normalized = r.asset_tag_managed
            ? r.asset_tag_normalized
            : String(r.asset_tag ?? '').replace(/^ +| +$/g, '').replace(/[a-z]/g, (c) => c.toUpperCase());
          return normalized === target;
        });
      }
      return this;
    }

    private filteredRows(): Array<{ base: any; joinedAsset?: any }> {
      let pairs: Array<{ base: any; joinedAsset?: any }> = rowsFor(this.baseTable).map((base) => ({ base }));

      if (this.baseTable === 'tenant_external_entity_mappings' && this.joinedAssetsAlias) {
        pairs = pairs
          .map(({ base }) => {
            const joinedAsset = state.assets.find(
              (a) => a.tenant === base.tenant && String(a.asset_id) === String(base.alga_entity_id),
            );
            return { base, joinedAsset };
          })
          .filter((p) => Boolean(p.joinedAsset));
      }

      const pickTarget = (pair: { base: any; joinedAsset?: any }, alias?: string) => {
        if (alias && this.joinedAssetsAlias && alias === this.joinedAssetsAlias) {
          return pair.joinedAsset;
        }
        return pair.base;
      };

      for (const w of this.wheres) {
        pairs = pairs.filter((p) => pickTarget(p, w.alias)?.[w.col] === w.val);
      }
      for (const wi of this.whereIns) {
        pairs = pairs.filter((p) => wi.vals.includes(p.base[wi.col]));
      }
      for (const nn of this.notNulls) {
        pairs = pairs.filter((p) => {
          const v = pickTarget(p, nn.alias)?.[nn.col];
          return v !== null && typeof v !== 'undefined';
        });
      }
      for (const nl of this.isNulls) {
        pairs = pairs.filter((p) => {
          const v = pickTarget(p, nl.alias)?.[nl.col];
          return v === null || typeof v === 'undefined';
        });
      }
      for (const check of this.rawChecks) {
        pairs = pairs.filter((p) => check(p.base));
      }
      for (const sub of this.notExists) {
        pairs = pairs.filter((p) => !sub.matchesOuter(p.base));
      }
      if (this.orderByCol) {
        const col = this.orderByCol;
        pairs.sort((a, b) => String(a.base[col] ?? '').localeCompare(String(b.base[col] ?? '')));
      }
      if (typeof this.limitVal === 'number') {
        pairs = pairs.slice(0, this.limitVal);
      }
      return pairs;
    }

    private project(pair: { base: any; joinedAsset?: any }, cols: string[]) {
      if (!cols.length) return { ...pair.base };
      const out: Record<string, unknown> = {};
      for (const colExpr of cols) {
        const m = colExpr.match(/^(.+)\s+as\s+(.+)$/i);
        const src = (m ? m[1]! : colExpr).trim();
        const dst = (m ? m[2]! : stripAlias(colExpr)).trim();
        const [alias, col] = src.includes('.') ? src.split('.') : [undefined, src];
        const target = alias && this.joinedAssetsAlias && alias === this.joinedAssetsAlias ? pair.joinedAsset : pair.base;
        out[dst] = target?.[col!];
      }
      return out;
    }

    async first(...cols: string[]) {
      const pair = this.filteredRows()[0];
      if (!pair) return undefined;
      return this.project(pair, cols.length ? cols : this.selectCols);
    }

    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      return Promise.resolve(this.filteredRows().map((p) => this.project(p, this.selectCols))).then(resolve, reject);
    }

    insert(data: any) {
      const rows = rowsFor(this.baseTable);
      const row = { ...data };
      if (this.baseTable === 'tenant_external_entity_mappings') {
        row.id = typeof row.id === 'string' ? row.id : `ninja_map_${++h.nextMappingSeq}`;
        // Enforce active unique index idx_unique_external_mapping to catch 23505 collisions!
        const dup = rows.find(
          (r) =>
            r.tenant === row.tenant &&
            r.integration_type === row.integration_type &&
            r.alga_entity_type === row.alga_entity_type &&
            r.external_entity_id === row.external_entity_id &&
            (r.deleted_at === null || typeof r.deleted_at === 'undefined'),
        );
        if (dup) {
          const err: any = new Error('duplicate key value violates unique constraint "idx_unique_external_mapping"');
          err.code = '23505';
          throw err;
        }
        // Enforce total unique index idx_unique_alga_mapping (includes tombstones)
        const dupAlga = rows.find(
          (r) =>
            r.tenant === row.tenant &&
            r.integration_type === row.integration_type &&
            r.alga_entity_type === row.alga_entity_type &&
            String(r.alga_entity_id) === String(row.alga_entity_id) &&
            String(r.external_realm_id ?? '') === String(row.external_realm_id ?? ''),
        );
        if (dupAlga) {
          const err: any = new Error('duplicate key value violates unique constraint "idx_unique_alga_mapping"');
          err.code = '23505';
          throw err;
        }
      }
      rows.push(row);
      return {
        returning: async () => [{ ...row }],
      };
    }

    update(patch: Record<string, unknown>) {
      const pairs = this.filteredRows();
      const updated = pairs.map((p) => {
        Object.assign(p.base, patch);
        return { ...p.base };
      });
      const result: any = Promise.resolve(updated.length);
      result.returning = async () => updated;
      return result;
    }
  }

  const knex: any = (table: string) => new QB(table);
  knex.raw = (sql: string, bindings: unknown[] = []) => ({ sql, bindings });
  knex.fn = { now: () => new Date('2026-06-01T12:00:00.000Z') };
  return knex;
}

function buildDeviceDetail(overrides: Partial<NinjaOneDeviceDetail> = {}): NinjaOneDeviceDetail {
  return {
    id: 1001,
    organizationId: 50,
    nodeClass: 'WINDOWS_WORKSTATION',
    displayName: 'DESKTOP-NINJA-01',
    systemName: 'DESKTOP-NINJA-01',
    dnsName: 'desktop-ninja-01.corp.local',
    offline: false,
    approvalStatus: 'APPROVED',
    lastContact: Math.floor(Date.parse('2026-06-01T11:55:00.000Z') / 1000),
    system: {
      manufacturer: 'Dell Inc.',
      model: 'OptiPlex 7090',
      serialNumber: 'SN-NINJA-001',
    },
    os: { name: 'Microsoft Windows 11 Pro', version: '23H2' },
    references: { location: { id: 1, name: 'Remote Branch' } },
    ...overrides,
  } as NinjaOneDeviceDetail;
}

describe('NinjaOneSyncEngine — strong-key auto-matching', () => {
  const TENANT = 'tenant_ninja_1';
  const INTEGRATION_ID = 'int_ninja_1';
  const CLIENT_ID = 'client_1';

  let state: DbState;

  beforeEach(() => {
    vi.clearAllMocks();
    h.nextAssetSeq = 0;
    h.nextMappingSeq = 0;

    state = {
      users: [{ tenant: TENANT, user_id: 'audit_user_1' }],
      rmm_integrations: [{ tenant: TENANT, integration_id: INTEGRATION_ID, provider: 'ninjaone', is_active: true }],
      rmm_organization_mappings: [
        {
          tenant: TENANT,
          mapping_id: 'org_map_1',
          integration_id: INTEGRATION_ID,
          external_organization_id: '50',
          external_organization_name: 'Acme Org',
          client_id: CLIENT_ID,
          auto_sync_assets: true,
        },
      ],
      assets: [],
      asset_statuses: [{ tenant: TENANT, slug: 'disposed', kind: 'archived' }],
      asset_custody: [],
      asset_custody_events: [],
      asset_history: [],
      workstation_assets: [],
      server_assets: [],
      network_device_assets: [],
      tenant_external_entity_mappings: [],
    };
    h.knex = createFakeKnex(state);
  });

  it('C1: matches manual asset by serialNumber & biosSerialNumber across runFullSync, runIncrementalSync, and syncDevice; preserves held_by_msp & custody; second sync resolves via findAssetByDeviceId without 23505', async () => {
    const custody = { custody_id: 'cust_1', tenant: TENANT, asset_id: 'manual_1', state: 'in_office' };
    const custodyEvent = { event_id: 'ev_1', tenant: TENANT, custody_id: 'cust_1', asset_id: 'manual_1', event_type: 'received' };
    state.asset_custody.push(custody);
    state.asset_custody_events.push(custodyEvent);

    state.assets.push(
      {
        tenant: TENANT,
        asset_id: 'manual_1',
        asset_type: 'workstation',
        client_id: CLIENT_ID,
        status: 'held_by_msp',
        name: 'Bench Laptop (Held)',
        location: 'Intake Bay 3',
        serial_number: '  SN-NINJA-001\t',
        manufacturer: 'HP',
        model: 'EliteBook 840',
        asset_tag: 'ACME-1001',
        ownership: 'client',
        rmm_provider: null,
        rmm_device_id: null,
      },
      {
        tenant: TENANT,
        asset_id: 'manual_bios',
        asset_type: 'workstation',
        client_id: CLIENT_ID,
        status: 'inactive',
        name: 'BIOS Matched PC',
        location: 'Storage',
        serial_number: 'BIOS-SN-2002',
        asset_tag: 'ACME-1002',
        rmm_provider: null,
        rmm_device_id: null,
      },
      {
        tenant: TENANT,
        asset_id: 'manual_single',
        asset_type: 'unknown',
        client_id: CLIENT_ID,
        status: 'maintenance',
        name: 'Single Sync PC',
        location: 'Bench 2',
        serial_number: 'SINGLE-SN-3003',
        asset_tag: 'ACME-1003',
        rmm_provider: null,
        rmm_device_id: null,
      },
    );

    const dev1 = buildDeviceDetail({
      id: 1001,
      displayName: 'RMM-OVERWRITE-NAME',
      system: { serialNumber: 'sn-ninja-001', manufacturer: 'Dell', model: 'XPS' },
    });
    const dev2 = buildDeviceDetail({
      id: 1002,
      displayName: 'RMM-BIOS-NAME',
      lastContact: '2026-06-02T12:00:00.000Z' as any,
      system: { serialNumber: undefined, biosSerialNumber: '  bios-sn-2002 ' },
    });
    const dev3 = buildDeviceDetail({
      id: 1003,
      displayName: 'RMM-SINGLE-NAME',
      system: { serialNumber: 'single-sn-3003' },
    });

    h.ninjaClient.getDevicesByOrganization.mockResolvedValue([dev1] as NinjaOneDevice[]);
    h.ninjaClient.getDevice.mockImplementation(async (id: number) => {
      if (id === 1001) return dev1;
      if (id === 1002) return dev2;
      if (id === 1003) return dev3;
      throw new Error(`Unexpected device ${id}`);
    });

    const engine = new NinjaOneSyncEngine(TENANT, INTEGRATION_ID);

    // 1. runFullSync auto-matches manual_1
    const fullResult = await engine.runFullSync();
    expect(fullResult).toMatchObject({ success: true, items_processed: 1, items_created: 0, items_updated: 1, items_failed: 0 });
    expect(state.assets).toHaveLength(3);
    expect(state.assets.find((a) => a.asset_id === 'manual_1')).toMatchObject({
      name: 'Bench Laptop (Held)',
      location: 'Intake Bay 3',
      status: 'held_by_msp',
      asset_tag: 'ACME-1001',
      manufacturer: 'HP',
      model: 'EliteBook 840',
      rmm_provider: 'ninjaone',
      rmm_device_id: '1001',
      rmm_organization_id: '50',
    });
    expect(state.asset_custody).toEqual([custody]);
    expect(state.asset_custody_events).toEqual([custodyEvent]);
    expect(state.asset_history).toContainEqual(
      expect.objectContaining({
        asset_id: 'manual_1',
        change_type: 'updated',
        changes: expect.objectContaining({
          source: 'ninjaone_sync',
          action: 'auto_matched',
          match_key: 'serial',
          device_id: 1001,
        }),
      }),
    );

    // 2. Second sync on held_by_msp asset resolves via findAssetByDeviceId without colliding on 23505 or wiping serial
    const dev1Second = buildDeviceDetail({
      id: 1001,
      displayName: 'RMM-UPDATED-2',
      offline: true,
      system: { serialNumber: undefined, biosSerialNumber: undefined },
    });
    h.ninjaClient.getDevice.mockImplementation(async (id: number) => {
      if (id === 1001) return dev1Second;
      if (id === 1002) return dev2;
      if (id === 1003) return dev3;
      throw new Error(`Unexpected device ${id}`);
    });
    const secondFull = await engine.runFullSync();
    expect(secondFull).toMatchObject({ success: true, items_processed: 1, items_created: 0, items_updated: 1, items_failed: 0 });
    expect(state.assets).toHaveLength(3);
    expect(state.tenant_external_entity_mappings.filter((m) => m.external_entity_id === '1001')).toHaveLength(1);
    // Serial was NOT wiped to '' when incoming serial was omitted
    expect(state.assets.find((a) => a.asset_id === 'manual_1')?.serial_number).toBe('  SN-NINJA-001\t');
    // Status remained held_by_msp
    expect(state.assets.find((a) => a.asset_id === 'manual_1')?.status).toBe('held_by_msp');

    // 3. runIncrementalSync auto-matches manual_bios via biosSerialNumber
    h.ninjaClient.getDevicesByOrganization.mockResolvedValue([dev2] as NinjaOneDevice[]);
    const incResult = await engine.runIncrementalSync(new Date('2026-06-01T00:00:00.000Z'));
    expect(incResult).toMatchObject({ success: true, items_processed: 1, items_created: 0, items_updated: 1, items_failed: 0 });
    expect(state.assets.find((a) => a.asset_id === 'manual_bios')).toMatchObject({
      rmm_provider: 'ninjaone',
      rmm_device_id: '1002',
      status: 'inactive',
      name: 'BIOS Matched PC',
    });

    // 4. syncDevice (webhook / single-device path) auto-matches manual_single and upgrades unknown asset_type
    const singleAsset = await engine.syncDevice(1003);
    expect(singleAsset.asset_id).toBe('manual_single');
    expect(state.assets.find((a) => a.asset_id === 'manual_single')).toMatchObject({
      asset_type: 'workstation',
      name: 'Single Sync PC',
      status: 'maintenance',
      rmm_provider: 'ninjaone',
      rmm_device_id: '1003',
    });
  });

  it('C2: synthetic generateAssetTag (NINJA-...) is never used to match asset_tag', async () => {
    state.assets.push({
      tenant: TENANT,
      asset_id: 'manual_synth_tag',
      asset_type: 'workstation',
      client_id: CLIENT_ID,
      status: 'active',
      name: 'Synthetic Tag Asset',
      serial_number: '',
      asset_tag: 'NINJA-2001',
      asset_tag_normalized: 'NINJA-2001',
      asset_tag_managed: true,
      rmm_provider: null,
      rmm_device_id: null,
    });

    const dev = buildDeviceDetail({
      id: 2001,
      system: { serialNumber: undefined, biosSerialNumber: undefined },
    });
    h.ninjaClient.getDevice.mockResolvedValue(dev);

    const engine = new NinjaOneSyncEngine(TENANT, INTEGRATION_ID);
    const created = await engine.syncDevice(2001);

    expect(created.asset_id).not.toBe('manual_synth_tag');
    expect(state.assets).toHaveLength(2);
    expect(state.assets.find((a) => a.asset_id === 'manual_synth_tag')?.rmm_device_id).toBeNull();
  });

  it('C3: placeholder serials (Default string, To Be Filled By O.E.M., None, 00000000) create new assets', async () => {
    const placeholders = ['Default string', 'To Be Filled By O.E.M.', 'None', '00000000'];
    placeholders.forEach((sn, idx) => {
      state.assets.push({
        tenant: TENANT,
        asset_id: `manual_ph_${idx}`,
        asset_type: 'workstation',
        client_id: CLIENT_ID,
        status: 'active',
        name: `Manual PH ${idx}`,
        serial_number: sn,
        rmm_provider: null,
        rmm_device_id: null,
      });
    });

    const engine = new NinjaOneSyncEngine(TENANT, INTEGRATION_ID);
    for (let idx = 0; idx < placeholders.length; idx++) {
      const dev = buildDeviceDetail({ id: 3000 + idx, system: { serialNumber: placeholders[idx] } });
      h.ninjaClient.getDevice.mockResolvedValueOnce(dev);
      const asset = await engine.syncDevice(3000 + idx);
      expect(asset.asset_id).not.toBe(`manual_ph_${idx}`);
    }
    expect(state.assets).toHaveLength(placeholders.length * 2);
  });

  it('C4: ambiguous 2+ serial match logs warning and creates a new asset', async () => {
    state.assets.push(
      { tenant: TENANT, asset_id: 'dup_1', asset_type: 'workstation', client_id: CLIENT_ID, status: 'active', name: 'Dup 1', serial_number: 'SN-AMBIG', rmm_provider: null, rmm_device_id: null },
      { tenant: TENANT, asset_id: 'dup_2', asset_type: 'workstation', client_id: CLIENT_ID, status: 'in_stock', name: 'Dup 2', serial_number: 'sn-ambig', rmm_provider: null, rmm_device_id: null },
    );

    const dev = buildDeviceDetail({ id: 4001, system: { serialNumber: 'SN-AMBIG' } });
    h.ninjaClient.getDevice.mockResolvedValue(dev);

    const engine = new NinjaOneSyncEngine(TENANT, INTEGRATION_ID);
    const asset = await engine.syncDevice(4001);

    expect(asset.asset_id).not.toBe('dup_1');
    expect(asset.asset_id).not.toBe('dup_2');
    expect(state.assets).toHaveLength(3);
    expect(h.warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('strong-key auto-match'),
      expect.objectContaining({
        deviceId: 4001,
        matchKey: 'serial',
        candidateAssetIds: ['dup_1', 'dup_2'],
      }),
    );
  });

  it('C5: retired, custom archived, cross-client, and already-mapped assets are never matched or overwritten', async () => {
    state.assets.push(
      { tenant: TENANT, asset_id: 'a_ret', asset_type: 'workstation', client_id: CLIENT_ID, status: 'retired', name: 'Retired', serial_number: 'SN-RET', rmm_provider: null, rmm_device_id: null },
      { tenant: TENANT, asset_id: 'a_arch', asset_type: 'workstation', client_id: CLIENT_ID, status: 'disposed', name: 'Archived', serial_number: 'SN-ARCH', rmm_provider: null, rmm_device_id: null },
      { tenant: TENANT, asset_id: 'a_client2', asset_type: 'workstation', client_id: 'other_client', status: 'active', name: 'Other Client', serial_number: 'SN-C2', rmm_provider: null, rmm_device_id: null },
      { tenant: TENANT, asset_id: 'a_datto', asset_type: 'workstation', client_id: CLIENT_ID, status: 'active', name: 'Datto Asset', serial_number: 'SN-DATTO', rmm_provider: 'datto', rmm_device_id: 'd-1' },
      { tenant: TENANT, asset_id: 'a_same_map', asset_type: 'workstation', client_id: CLIENT_ID, status: 'active', name: 'Same Mapped', serial_number: 'SN-MAPPED', rmm_provider: null, rmm_device_id: null },
    );
    state.tenant_external_entity_mappings.push({
      id: 'map_existing_ninja',
      tenant: TENANT,
      integration_type: 'ninjaone',
      alga_entity_type: 'asset',
      alga_entity_id: 'a_same_map',
      external_entity_id: '9999',
      deleted_at: null,
    });

    const engine = new NinjaOneSyncEngine(TENANT, INTEGRATION_ID);
    const cases: Array<[number, string, string]> = [
      [5001, 'SN-RET', 'a_ret'],
      [5002, 'SN-ARCH', 'a_arch'],
      [5003, 'SN-C2', 'a_client2'],
      [5004, 'SN-DATTO', 'a_datto'],
      [5005, 'SN-MAPPED', 'a_same_map'],
    ];

    for (const [deviceId, serial, forbiddenId] of cases) {
      h.ninjaClient.getDevice.mockResolvedValueOnce(buildDeviceDetail({ id: deviceId, system: { serialNumber: serial } }));
      const asset = await engine.syncDevice(deviceId);
      expect(asset.asset_id).not.toBe(forbiddenId);
    }

    expect(state.assets).toHaveLength(10);
    expect(state.assets.find((a) => a.asset_id === 'a_datto')?.rmm_provider).toBe('datto');
  });

  it('C6: matching displayName, systemName, dnsName, or MAC address alone creates a new asset', async () => {
    state.assets.push({
      tenant: TENANT,
      asset_id: 'a_host_mac',
      asset_type: 'workstation',
      client_id: CLIENT_ID,
      status: 'active',
      name: 'DESKTOP-NINJA-01',
      serial_number: 'OTHER-SERIAL',
      attributes: { mac_address: 'AA:BB:CC:DD:EE:FF' },
      rmm_provider: null,
      rmm_device_id: null,
    });

    const dev = buildDeviceDetail({
      id: 6001,
      displayName: 'DESKTOP-NINJA-01',
      systemName: 'DESKTOP-NINJA-01',
      dnsName: 'DESKTOP-NINJA-01',
      system: { serialNumber: undefined, biosSerialNumber: undefined },
      networkInterfaces: [{ name: 'eth0', macAddress: 'AA:BB:CC:DD:EE:FF', ipAddresses: ['10.0.0.10'] }] as any,
    });
    h.ninjaClient.getDevice.mockResolvedValue(dev);

    const engine = new NinjaOneSyncEngine(TENANT, INTEGRATION_ID);
    const asset = await engine.syncDevice(6001);

    expect(asset.asset_id).not.toBe('a_host_mac');
    expect(state.assets).toHaveLength(2);
    expect(state.assets.find((a) => a.asset_id === 'a_host_mac')?.rmm_device_id).toBeNull();
  });

  it('C7: revives a tombstoned mapping in the same org realm without colliding on idx_unique_alga_mapping', async () => {
    state.assets.push({
      tenant: TENANT,
      asset_id: 'manual_tomb_ninja',
      asset_type: 'workstation',
      client_id: CLIENT_ID,
      status: 'held_by_msp',
      name: 'Previously Unlinked Laptop',
      location: 'Depot',
      serial_number: 'SN-REVIVE-NINJA',
      rmm_provider: null,
      rmm_device_id: null,
    });
    state.tenant_external_entity_mappings.push({
      id: 'map_ninja_tomb',
      tenant: TENANT,
      integration_type: 'ninjaone',
      alga_entity_type: 'asset',
      alga_entity_id: 'manual_tomb_ninja',
      external_entity_id: '7000',
      external_realm_id: '50',
      sync_status: 'unlinked',
      deleted_at: '2026-05-01T00:00:00.000Z',
    });

    const dev = buildDeviceDetail({ id: 7001, organizationId: 50, system: { serialNumber: 'sn-revive-ninja' } });
    h.ninjaClient.getDevice.mockResolvedValue(dev);

    const engine = new NinjaOneSyncEngine(TENANT, INTEGRATION_ID);
    const asset = await engine.syncDevice(7001);

    expect(asset.asset_id).toBe('manual_tomb_ninja');
    expect(state.tenant_external_entity_mappings).toHaveLength(1);
    expect(state.tenant_external_entity_mappings[0]).toMatchObject({
      id: 'map_ninja_tomb',
      external_entity_id: '7001',
      sync_status: 'synced',
      deleted_at: null,
    });
  });
});
