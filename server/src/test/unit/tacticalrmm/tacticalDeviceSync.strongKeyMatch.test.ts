import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '@alga-psa/core/logger';

let secretProvider: { getTenantSecret: (tenant: string, key: string) => Promise<string | null> };
let knexMock: any;
let tacticalSites: any[] = [];
let tacticalAgentsByClientId: Record<string, any[]> = {};
let nextAssetId = 0;
let nextMappingId = 0;

type DbState = {
  rmm_integrations: Array<any>;
  rmm_organization_mappings: Array<any>;
  assets: Array<any>;
  asset_statuses: Array<any>;
  asset_custody: Array<any>;
  asset_custody_events: Array<any>;
  workstation_assets: Array<any>;
  server_assets: Array<any>;
  tenant_external_entity_mappings: Array<any>;
};

function stripAlias(col: string): string {
  return col.includes('.') ? col.split('.').pop()! : col;
}

function createFakeKnex(state: DbState) {
  const now = new Date('2026-02-13T12:00:00.000Z');

  function tableRows(table: string): any[] {
    const key = table.replace(/\s+as\s+\w+$/i, '') as keyof DbState;
    if (!(state as any)[key]) (state as any)[key] = [];
    return (state as any)[key];
  }

  function applySelect(row: any, cols?: string[]) {
    if (!cols || cols.length === 0) return { ...row };
    const out: any = {};
    for (const c of cols) {
      const m = c.match(/(.+)\s+as\s+(.+)/i);
      if (m) {
        out[m[2]!.trim()] = (row as any)[stripAlias(m[1]!.trim())];
      } else {
        const key = stripAlias(c);
        out[key] = (row as any)[key];
      }
    }
    return out;
  }

  function matchesWhere(row: any, where: Record<string, any>) {
    return Object.entries(where).every(([k, v]) => row[stripAlias(k)] === v);
  }

  class SubQB {
    fromTable = '';
    eqs: Array<[string, unknown]> = [];
    nullCols: string[] = [];
    raws: Array<{ sql: string; bindings: unknown[] }> = [];

    select() { return this; }
    from(table: string) {
      this.fromTable = table.replace(/\s+as\s+\w+$/i, '');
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
      const rows = tableRows(this.fromTable);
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
            const type = String(subRow.integration_type ?? '');
            if (!(type === incoming || providers.includes(type) || type.startsWith('asset:'))) return false;
          }
        }
        return true;
      });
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
    private _selectCols?: string[];
    private _orderBy?: string;
    private _limit?: number;

    constructor(private readonly table: string) {}

    where(where: Record<string, any> | string, val?: unknown) {
      this._where.push(typeof where === 'string' ? { [stripAlias(where)]: val } : where);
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

    andWhere(col: string, val: any) {
      this._andWhere.push({ col: stripAlias(col), val });
      return this;
    }

    forUpdate() { return this; }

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
      return applySelect(row, colsArr as any);
    }

    insert(row: any) {
      const rows = tableRows(this.table);
      const toInsert = { ...row };
      if (toInsert.asset_id && typeof toInsert.asset_id === 'object' && 'bindings' in toInsert.asset_id) {
        toInsert.asset_id = String((toInsert.asset_id as any).bindings?.[0] ?? '');
      }
      if (this.table === 'tenant_external_entity_mappings') {
        toInsert.id = toInsert.id ?? `mapping_${++nextMappingId}`;
        const dupAlga = rows.find(
          (r) =>
            r.tenant === toInsert.tenant &&
            r.integration_type === toInsert.integration_type &&
            r.alga_entity_type === toInsert.alga_entity_type &&
            String(r.alga_entity_id) === String(toInsert.alga_entity_id) &&
            String(r.external_realm_id ?? '') === String(toInsert.external_realm_id ?? ''),
        );
        if (dupAlga) {
          const err: any = new Error('duplicate key value violates unique constraint "idx_unique_alga_mapping"');
          err.code = '23505';
          throw err;
        }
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
            if (match && match !== toInsert) {
              Object.assign(match, mergePatch);
              rows.splice(rows.indexOf(toInsert), 1);
            }
          },
        }),
        returning: async (cols?: string[] | string) => {
          const colsArr = typeof cols === 'string' ? [cols] : cols;
          return [applySelect(toInsert, colsArr as any)];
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
  knex.raw = (sql: string, bindings: any[] = []) => ({ __raw: sql, bindings });
  knex.transaction = async (callback: (trx: any) => Promise<unknown>) => callback(knex);
  return knex;
}

vi.mock('@alga-psa/shared/services/assetNumbering', async () => {
  const actual: any = await vi.importActual('@alga-psa/shared/services/assetNumbering');
  return {
    ...actual,
    prepareAssetIdentity: vi.fn(async () => {
      const number = ++nextAssetId;
      const tag = String(number).padStart(5, '0');
      return { asset_id: `asset_${number}`, asset_tag: tag, asset_tag_normalized: tag, asset_tag_legacy_exempt: false };
    }),
  };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => secretProvider),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: knexMock })),
  registerAfterCommit: vi.fn(),
  withTransaction: vi.fn(async (conn: any, cb: (tx: any) => Promise<any>) =>
    typeof conn?.transaction === 'function' ? conn.transaction(cb) : cb(conn),
  ),
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    unscoped: (t: string) => conn(t),
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
}));

vi.mock('@alga-psa/shared/rmm/autoAssignFromSignedInUser', () => ({
  applyRmmSignedInUserAssignment: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/integrations/lib/rmm/tacticalrmm/tacticalApiClient', async () => {
  const actual: any = await vi.importActual(
    '@alga-psa/integrations/lib/rmm/tacticalrmm/tacticalApiClient',
  );

  class TacticalRmmClientMock {
    async listAllBeta(args: { path: string; params?: any }) {
      if (args.path === '/beta/v1/site/') return tacticalSites;
      if (args.path === '/beta/v1/agent/') {
        const clientId = String(args.params?.client_id ?? '');
        return tacticalAgentsByClientId[clientId] ?? [];
      }
      throw new Error(`Unexpected listAllBeta path: ${args.path}`);
    }
  }

  return { ...actual, TacticalRmmClient: TacticalRmmClientMock };
});

import { runTacticalRmmDeviceSync } from '@alga-psa/integrations/lib/rmm/tacticalrmm/deviceSync';

describe('TacticalRMM device sync — strong-key auto-matching', () => {
  let state: DbState;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-13T12:00:00.000Z'));
    nextAssetId = 0;
    nextMappingId = 0;
    tacticalSites = [{ id: 's1', name: 'HQ' }];
    tacticalAgentsByClientId = { '100': [] };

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
      asset_statuses: [{ tenant: 'tenant_1', slug: 'decommissioned', kind: 'archived' }],
      asset_custody: [],
      asset_custody_events: [],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [],
    };

    knexMock = createFakeKnex(state);
    secretProvider = {
      getTenantSecret: vi.fn(async (_tenant: string, key: string) =>
        key === 'tacticalrmm_api_key' ? 'api_key_1' : null,
      ),
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('D1+D2: matches manual assets by direct serial, WMI BIOS serial, Linux WMI serial, and optional asset_tag; preserves manual fields & custody; second sync uses mapping', async () => {
    const custodyRow = { custody_id: 'c_1', tenant: 'tenant_1', asset_id: 'manual_direct', state: 'in_office' };
    const custodyEvent = { event_id: 'e_1', tenant: 'tenant_1', custody_id: 'c_1', asset_id: 'manual_direct', event_type: 'received' };
    state.asset_custody.push(custodyRow);
    state.asset_custody_events.push(custodyEvent);

    state.assets.push(
      {
        tenant: 'tenant_1',
        asset_id: 'manual_direct',
        asset_type: 'workstation',
        client_id: 'client_1',
        status: 'held_by_msp',
        name: 'Manual Bench PC',
        location: 'Intake Shelf',
        serial_number: '  SN-DIRECT-1 ',
        manufacturer: 'Dell',
        model: 'Latitude 5440',
        asset_tag: 'TAG-0100',
        asset_tag_normalized: 'TAG-0100',
        asset_tag_managed: true,
        ownership: 'client',
        rmm_provider: null,
        rmm_device_id: null,
      },
      {
        tenant: 'tenant_1',
        asset_id: 'manual_wmi_bios',
        asset_type: 'server',
        client_id: 'client_1',
        status: 'in_stock',
        name: 'Manual WMI Server',
        location: 'Rack 2',
        serial_number: 'wmi-bios-22',
        asset_tag: 'TAG-0200',
        asset_tag_normalized: 'TAG-0200',
        asset_tag_managed: true,
        rmm_provider: null,
        rmm_device_id: null,
      },
      {
        tenant: 'tenant_1',
        asset_id: 'manual_wmi_posix',
        asset_type: 'workstation',
        client_id: 'client_1',
        status: 'active',
        name: 'Manual Linux Box',
        location: 'Lab',
        serial_number: 'POSIX-SN-33',
        asset_tag: 'TAG-0300',
        asset_tag_normalized: 'TAG-0300',
        asset_tag_managed: true,
        rmm_provider: null,
        rmm_device_id: null,
      },
      {
        tenant: 'tenant_1',
        asset_id: 'manual_tag_only',
        asset_type: 'unknown',
        client_id: 'client_1',
        status: 'maintenance',
        name: 'Manual Tagged Asset',
        location: 'Depot',
        serial_number: '',
        asset_tag: 'TAG-0400',
        asset_tag_normalized: 'TAG-0400',
        asset_tag_managed: true,
        rmm_provider: null,
        rmm_device_id: null,
      },
    );

    tacticalAgentsByClientId['100'] = [
      {
        agent_id: 'ag_1',
        hostname: 'RMM-HOST-1',
        site_id: 's1',
        operating_system: 'Windows 11 Pro',
        serial_number: 'sn-direct-1',
        last_seen: '2026-02-13T11:59:00.000Z',
        offline_time: 5,
        overdue_time: 30,
      },
      {
        agent_id: 'ag_2',
        hostname: 'RMM-SRV-2',
        site_id: 's1',
        operating_system: 'Windows Server 2022',
        wmi_detail: { bios: [{ SerialNumber: 'WMI-BIOS-22' }] },
        last_seen: '2026-02-13T11:59:00.000Z',
        offline_time: 5,
        overdue_time: 30,
      },
      {
        agent_id: 'ag_3',
        hostname: 'RMM-LNX-3',
        site_id: 's1',
        plat: 'linux',
        operating_system: 'Ubuntu 24.04',
        wmi_detail: { serialnumber: 'posix-sn-33' },
        last_seen: '2026-02-13T11:59:00.000Z',
        offline_time: 5,
        overdue_time: 30,
      },
      {
        agent_id: 'ag_4',
        hostname: 'RMM-TAG-4',
        site_id: 's1',
        operating_system: 'Windows 11',
        serial_number: 'To Be Filled By O.E.M.',
        asset_tag: ' tag-0400 ',
        last_seen: '2026-02-13T11:59:00.000Z',
        offline_time: 5,
        overdue_time: 30,
      },
    ];

    const res = await runTacticalRmmDeviceSync({ tenant: 'tenant_1', actorUserId: 'u1' });

    expect(res).toMatchObject({
      success: true,
      items_processed: 4,
      items_created: 0,
      items_updated: 4,
      items_failed: 0,
    });
    expect(state.assets).toHaveLength(4);
    expect(state.tenant_external_entity_mappings).toHaveLength(4);

    expect(state.assets.find((a) => a.asset_id === 'manual_direct')).toMatchObject({
      name: 'Manual Bench PC',
      location: 'Intake Shelf',
      status: 'held_by_msp',
      asset_tag: 'TAG-0100',
      manufacturer: 'Dell',
      model: 'Latitude 5440',
      ownership: 'client',
      rmm_provider: 'tacticalrmm',
      rmm_device_id: 'ag_1',
      rmm_organization_id: '100',
    });
    expect(state.assets.find((a) => a.asset_id === 'manual_tag_only')).toMatchObject({
      asset_type: 'workstation',
      name: 'Manual Tagged Asset',
      status: 'maintenance',
      rmm_provider: 'tacticalrmm',
      rmm_device_id: 'ag_4',
    });
    expect(state.asset_custody).toEqual([custodyRow]);
    expect(state.asset_custody_events).toEqual([custodyEvent]);

    // Subsequent sync updates via mapping without duplicating assets or mappings
    const second = await runTacticalRmmDeviceSync({ tenant: 'tenant_1', actorUserId: 'u1' });
    expect(second).toMatchObject({
      success: true,
      items_processed: 4,
      items_created: 0,
      items_updated: 4,
      items_failed: 0,
    });
    expect(state.assets).toHaveLength(4);
    expect(state.tenant_external_entity_mappings).toHaveLength(4);
  });

  it('D3: falls back to creating new assets for blocklisted serials, ambiguous 2+ matches (logging warn), retired, cross-client, and already-mapped assets', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      state.assets.push(
        { tenant: 'tenant_1', asset_id: 'a_oem', asset_type: 'workstation', client_id: 'client_1', status: 'active', name: 'OEM', serial_number: 'To Be Filled By O.E.M.', rmm_provider: null, rmm_device_id: null },
        { tenant: 'tenant_1', asset_id: 'a_dup1', asset_type: 'workstation', client_id: 'client_1', status: 'active', name: 'Dup 1', serial_number: 'SN-DUP', rmm_provider: null, rmm_device_id: null },
        { tenant: 'tenant_1', asset_id: 'a_dup2', asset_type: 'workstation', client_id: 'client_1', status: 'in_stock', name: 'Dup 2', serial_number: 'sn-dup', rmm_provider: null, rmm_device_id: null },
        { tenant: 'tenant_1', asset_id: 'a_ret', asset_type: 'workstation', client_id: 'client_1', status: 'retired', name: 'Retired', serial_number: 'SN-RET', rmm_provider: null, rmm_device_id: null },
        { tenant: 'tenant_1', asset_id: 'a_other_client', asset_type: 'workstation', client_id: 'client_2', status: 'active', name: 'Other Client', serial_number: 'SN-C2', rmm_provider: null, rmm_device_id: null },
        { tenant: 'tenant_1', asset_id: 'a_mapped', asset_type: 'workstation', client_id: 'client_1', status: 'active', name: 'Mapped Ninja', serial_number: 'SN-MAPPED', rmm_provider: 'ninjaone', rmm_device_id: '555' },
      );

      tacticalAgentsByClientId['100'] = [
        { agent_id: 'ag_oem', hostname: 'h-oem', site_id: 's1', operating_system: 'Windows 11', serial_number: 'To Be Filled By O.E.M.' },
        { agent_id: 'ag_dup', hostname: 'h-dup', site_id: 's1', operating_system: 'Windows 11', serial_number: 'SN-DUP' },
        { agent_id: 'ag_ret', hostname: 'h-ret', site_id: 's1', operating_system: 'Windows 11', serial_number: 'SN-RET' },
        { agent_id: 'ag_c2', hostname: 'h-c2', site_id: 's1', operating_system: 'Windows 11', serial_number: 'SN-C2' },
        { agent_id: 'ag_mapped', hostname: 'h-mapped', site_id: 's1', operating_system: 'Windows 11', serial_number: 'SN-MAPPED' },
      ];

      const res = await runTacticalRmmDeviceSync({ tenant: 'tenant_1' });

      expect(res).toMatchObject({
        success: true,
        items_processed: 5,
        items_created: 5,
        items_updated: 0,
        items_failed: 0,
      });
      expect(state.assets).toHaveLength(11);
      expect(state.assets.find((a) => a.asset_id === 'a_mapped')?.rmm_provider).toBe('ninjaone');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('strong-key auto-match'),
        expect.objectContaining({
          agentId: 'ag_dup',
          matchKey: 'serial',
          candidateAssetIds: ['a_dup1', 'a_dup2'],
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('D4: never auto-matches on identical hostname/name or MAC address in wmi_detail', async () => {
    state.assets.push({
      tenant: 'tenant_1',
      asset_id: 'a_host_mac',
      asset_type: 'workstation',
      client_id: 'client_1',
      status: 'active',
      name: 'PC-IDENTICAL',
      serial_number: 'OTHER-SERIAL',
      attributes: { mac_address: 'AA:BB:CC:DD:EE:FF' },
      rmm_provider: null,
      rmm_device_id: null,
    });

    tacticalAgentsByClientId['100'] = [
      {
        agent_id: 'ag_host',
        hostname: 'PC-IDENTICAL',
        name: 'PC-IDENTICAL',
        site_id: 's1',
        operating_system: 'Windows 11',
        wmi_detail: { network_config: [{ MACAddress: 'AA:BB:CC:DD:EE:FF' }] },
      },
    ];

    const res = await runTacticalRmmDeviceSync({ tenant: 'tenant_1' });
    expect(res).toMatchObject({
      success: true,
      items_processed: 1,
      items_created: 1,
      items_updated: 0,
    });
    expect(state.assets).toHaveLength(2);
    expect(state.assets.find((a) => a.asset_id === 'a_host_mac')?.rmm_device_id).toBeNull();
  });

  it('D5: rejects synthetic provider-prefixed asset_tag values and revives tombstoned mappings in the same realm', async () => {
    state.assets.push(
      {
        tenant: 'tenant_1',
        asset_id: 'a_synth',
        asset_type: 'workstation',
        client_id: 'client_1',
        status: 'active',
        name: 'Synthetic Tag Asset',
        serial_number: '',
        asset_tag: 'TACTICALRMM:AG_SYNTH',
        asset_tag_normalized: 'TACTICALRMM:AG_SYNTH',
        asset_tag_managed: true,
        rmm_provider: null,
        rmm_device_id: null,
      },
      {
        tenant: 'tenant_1',
        asset_id: 'a_tomb_tactical',
        asset_type: 'workstation',
        client_id: 'client_1',
        status: 'held_by_msp',
        name: 'Revivable Asset',
        serial_number: 'SN-TAC-REVIVE',
        rmm_provider: null,
        rmm_device_id: null,
      },
    );
    state.tenant_external_entity_mappings.push({
      id: 'map_tactical_tomb',
      tenant: 'tenant_1',
      integration_type: 'tacticalrmm',
      alga_entity_type: 'asset',
      alga_entity_id: 'a_tomb_tactical',
      external_entity_id: 'ag_old',
      external_realm_id: '100',
      sync_status: 'unlinked',
      deleted_at: '2026-01-15T00:00:00.000Z',
    });

    tacticalAgentsByClientId['100'] = [
      {
        agent_id: 'ag_synth',
        hostname: 'h-synth',
        site_id: 's1',
        operating_system: 'Windows 11',
        serial_number: 'To Be Filled By O.E.M.',
        asset_tag: 'tacticalrmm:ag_synth',
      },
      {
        agent_id: 'ag_revived',
        hostname: 'h-revived',
        site_id: 's1',
        operating_system: 'Windows 11',
        serial_number: 'sn-tac-revive',
      },
    ];

    const res = await runTacticalRmmDeviceSync({ tenant: 'tenant_1' });
    expect(res).toMatchObject({
      success: true,
      items_processed: 2,
      items_created: 1,
      items_updated: 1,
      items_failed: 0,
    });
    expect(state.assets.find((a) => a.asset_id === 'a_synth')?.rmm_device_id).toBeNull();
    expect(state.assets.find((a) => a.asset_id === 'a_tomb_tactical')).toMatchObject({
      rmm_provider: 'tacticalrmm',
      rmm_device_id: 'ag_revived',
    });
    const revivedMappings = state.tenant_external_entity_mappings.filter(
      (m) => m.alga_entity_id === 'a_tomb_tactical',
    );
    expect(revivedMappings).toHaveLength(1);
    expect(revivedMappings[0]).toMatchObject({
      id: 'map_tactical_tomb',
      external_entity_id: 'ag_revived',
      sync_status: 'synced',
      deleted_at: null,
    });
  });
});
