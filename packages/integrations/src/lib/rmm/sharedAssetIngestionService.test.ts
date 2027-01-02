import { describe, expect, it, vi } from 'vitest';
import logger from '@alga-psa/core/logger';
import { ingestNormalizedRmmDeviceSnapshot } from './sharedAssetIngestionService';
import type { NormalizedRmmExternalDeviceSnapshot } from './contracts';

// The shared service uses the real tenantDb, whose scoped-query machinery emits
// an alias-qualified two-arg `.where('table.tenant', value)` the fake knex below
// does not understand. Mock tenantDb to delegate with object-form tenant scoping.
vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    unscoped: (table: string) => conn(table),
  }),
  registerAfterCommit: vi.fn(),
  withTransaction: async (conn: any, cb: (trx: any) => Promise<any>) =>
    typeof conn?.transaction === 'function' ? conn.transaction(cb) : cb(conn),
}));

type DbState = {
  tenants?: Array<any>;
  rmm_integrations?: Array<any>;
  asset_statuses?: Array<any>;
  asset_custody?: Array<any>;
  asset_custody_events?: Array<any>;
  assets: Array<any>;
  workstation_assets: Array<any>;
  server_assets: Array<any>;
  network_device_assets?: Array<any>;
  tenant_external_entity_mappings: Array<any>;
  rmm_organization_mappings: Array<any>;
  asset_tag_claims?: Array<any>;
  next_number?: Array<any>;
};

let assetCounter = 0;
let mappingCounter = 0;

function stripAlias(col: string): string {
  return col.includes('.') ? col.split('.').pop()! : col;
}

function createFakeKnex(state: DbState) {
  state.tenants ??= [{ tenant: 'tenant_1', asset_tag_claims_required: false }];
  function rowsFor(table: string): any[] {
    // Tables the assignment helper and the group lookup touch are created on
    // demand so each test only has to seed what it cares about.
    const key = table.split(/\s+as\s+/i)[0]!;
    if (!(state as any)[key]) (state as any)[key] = [];
    return (state as any)[key];
  }

  function matches(row: any, where: Record<string, any>) {
    return Object.entries(where).every(([k, v]) => row[stripAlias(k)] === v);
  }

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
    andWhere(col: string, val: unknown) { return this.where(col, val); }
    whereNull(col: string) {
      this.nullCols.push(stripAlias(col));
      return this;
    }
    whereRaw(sql: string, bindings: unknown[] = []) {
      this.raws.push({ sql, bindings });
      return this;
    }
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
            const type = String(subRow.integration_type ?? '');
            if (!(type === incoming || providers.includes(type) || type.startsWith('asset:'))) {
              return false;
            }
          }
        }
        return true;
      });
    }
  }

  // LEVERAGE: pattern asset-action-query-fake — Asset scenarios duplicate an in-memory SQL adapter.
  class QueryBuilder {
    private wheres: Array<Record<string, any>> = [];
    private orderCol?: string;
    private limitValue?: number;

    constructor(table: string) {
      this.table = table.split(/\s+as\s+/i)[0]!;
    }

    private readonly table: string;

    where(where: Record<string, any> | string, value?: unknown) {
      this.wheres.push(typeof where === 'string' ? { [stripAlias(where)]: value } : where);
      return this;
    }

    whereNot(col: string, value: unknown) {
      this.wheres.push({ __not: { col: stripAlias(col), value } });
      return this;
    }

    forUpdate() {
      return this;
    }

    modify(callback: (query: QueryBuilder) => void) {
      callback(this);
      return this;
    }

    forKeyShare() { return this; }

    whereRaw(sql: string, values: unknown[] = []) {
      if (/LOWER\(COALESCE\(a\.status,\s*''\)\)\s*<>\s*'retired'/i.test(sql)) {
        this.wheres.push({ __not_retired: true });
      } else if (/LOWER\(BTRIM\(a\.serial_number/i.test(sql)) {
        this.wheres.push({ __serial_eq: values[0] });
      } else if (/COALESCE\(external_realm_id,\s*''\)\s*=\s*\?/i.test(sql)) {
        this.wheres.push({ __realm_eq: String(values[0] ?? '') });
      } else {
        this.wheres.push({ __physical_tag: values[0] });
      }
      return this;
    }

    whereNotExists(cb: (this: SubqueryBuilder) => void) {
      const sub = new SubqueryBuilder();
      cb.call(sub);
      this.wheres.push({ __not_exists: sub });
      return this;
    }

    whereNotNull(col: string) {
      this.wheres.push({ __not_null: stripAlias(col) } as any);
      return this;
    }

    // setAssetAssignee closes the open assignment row (unassigned_at IS NULL)
    // and the group lookup joins asset_groups; both reach this builder now.
    whereNull(col: string) {
      this.wheres.push({ __is_null: stripAlias(col) } as any);
      return this;
    }

    whereIn(col: string, values: any[]) {
      this.wheres.push({ __in: { col: stripAlias(col), values } } as any);
      return this;
    }

    join(_table: string, _on: unknown) {
      return this;
    }

    select(..._cols: string[]) {
      return this;
    }

    orderBy(col: string, _dir?: string) {
      this.orderCol = stripAlias(col);
      return this;
    }

    limit(n: number) {
      this.limitValue = n;
      return this;
    }

    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      return Promise.resolve(this.filtered().map((row) => ({ ...row }))).then(resolve, reject);
    }

    andWhere(col: string, value: any) {
      this.wheres.push({ [stripAlias(col)]: value });
      return this;
    }

    private filtered() {
      let rows = [...rowsFor(this.table)];
      for (const where of this.wheres) {
        if ('__not_retired' in where) {
          rows = rows.filter((row) => String(row.status ?? '').toLowerCase() !== 'retired');
          continue;
        }
        if ('__serial_eq' in where) {
          rows = rows.filter(
            (row) =>
              typeof row.serial_number === 'string' &&
              row.serial_number.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').toLowerCase() === where.__serial_eq,
          );
          continue;
        }
        if ('__realm_eq' in where) {
          rows = rows.filter((row) => String(row.external_realm_id ?? '') === where.__realm_eq);
          continue;
        }
        if ('__not_exists' in where) {
          const sub = where.__not_exists as SubqueryBuilder;
          rows = rows.filter((row) => !sub.matchesOuter(row));
          continue;
        }
        if ('__physical_tag' in where) {
          rows = rows.filter((row) => (row.asset_tag_managed ? row.asset_tag_normalized
            : String(row.asset_tag ?? '').replace(/^ +| +$/g, '').replace(/[a-z]/g, (letter) => letter.toUpperCase())) === where.__physical_tag);
          continue;
        }
        if ('__not' in where) {
          const { col, value } = where.__not;
          rows = rows.filter(row => row[col] !== value);
          continue;
        }
        if ('__not_null' in where) {
          const col = (where as any).__not_null;
          rows = rows.filter((row) => row[col] !== null && typeof row[col] !== 'undefined');
          continue;
        }
        if ('__is_null' in where) {
          const col = (where as any).__is_null;
          rows = rows.filter((row) => row[col] === null || typeof row[col] === 'undefined');
          continue;
        }
        if ('__in' in where) {
          const { col, values } = (where as any).__in;
          rows = rows.filter((row) => values.includes(row[col]));
          continue;
        }
        rows = rows.filter((row) => matches(row, where));
      }
      if (this.orderCol) {
        const col = this.orderCol;
        rows.sort((a, b) => String(a[col] ?? '').localeCompare(String(b[col] ?? '')));
      }
      if (typeof this.limitValue === 'number') {
        rows = rows.slice(0, this.limitValue);
      }
      return rows;
    }

    async first(...cols: string[]) {
      const row = this.filtered()[0];
      if (!row) return undefined;
      if (!cols.length) return row;
      const result: Record<string, unknown> = {};
      for (const col of cols) result[stripAlias(col)] = row[stripAlias(col)];
      return result;
    }

    async update(patch: Record<string, unknown>) {
      const rows = this.filtered();
      rows.forEach((row) => Object.assign(row, patch));
      return rows.length;
    }

    insert(data: any) {
      const rows = rowsFor(this.table);
      const row = { ...data };

      if (this.table === 'assets') {
        row.asset_id = row.asset_id || `asset_${++assetCounter}`;
      }

      if (this.table === 'tenant_external_entity_mappings') {
        row.id = row.id || `map_${++mappingCounter}`;
        // Enforce total unique index idx_unique_alga_mapping across live and tombstoned rows
        const dupAlga = rows.find(
          (candidate) =>
            candidate.tenant === row.tenant &&
            candidate.integration_type === row.integration_type &&
            candidate.alga_entity_type === row.alga_entity_type &&
            String(candidate.alga_entity_id) === String(row.alga_entity_id) &&
            String(candidate.external_realm_id ?? '') === String(row.external_realm_id ?? ''),
        );
        if (dupAlga) {
          const err: any = new Error('duplicate key value violates unique constraint "idx_unique_alga_mapping"');
          err.code = '23505';
          throw err;
        }
      }

      if (row.asset_id && typeof row.asset_id === 'object' && 'bindings' in row.asset_id) {
        row.asset_id = String((row.asset_id as any).bindings?.[0] ?? '');
      }

      rows.push(row);

      const response = {
        returning: async (_cols: string[]) => [row],
        onConflict: (cols: string[]) => ({
          ignore: async () => {
            if (rows.some(candidate => candidate !== row && cols.every(col => candidate[col] === row[col]))) {
              rows.splice(rows.indexOf(row), 1);
            }
          },
          merge: async (patch: Record<string, unknown>) => {
            const existing = rows.find(
              (candidate) =>
                candidate !== row && cols.every(col => candidate[col] === row[col])
            );
            if (existing) {
              Object.assign(existing, patch);
              rows.splice(rows.indexOf(row), 1);
            }
          },
        }),
      };

      return response;
    }
  }

  const knex: any = (table: string) => new QueryBuilder(table);
  knex.fn = { now: () => new Date('2026-04-06T12:00:00.000Z') };
  knex.raw = (sql: string, bindings: any) => {
    if (sql.includes('generate_next_number')) {
      const counter = rowsFor('next_number').find(row => row.tenant === bindings.tenant && row.entity_type === bindings.type);
      counter.last_number += 1;
      return { rows: [{ number: `${counter.prefix}${String(counter.last_number).padStart(counter.padding_length, '0')}` }] };
    }
    return { bindings };
  };
  knex.transaction = async (cb: (trx: any) => Promise<any>) => cb(knex);
  return knex;
}

function buildSnapshot(overrides: Partial<NormalizedRmmExternalDeviceSnapshot> = {}): NormalizedRmmExternalDeviceSnapshot {
  return {
    provider: 'tanium',
    integrationId: 'integration_1',
    externalDeviceId: 'device_1',
    externalScopeId: 'scope_1',
    lifecycleState: 'active',
    assetType: 'workstation',
    displayName: 'Endpoint One',
    serialNumber: 'SN-1',
    status: 'active',
    location: 'HQ',
    assetTag: 'tanium:device_1',
    agentStatus: 'online',
    lastSeenAt: '2026-04-06T11:00:00.000Z',
    extension: {
      osType: 'Windows',
      osVersion: '11',
      currentUser: 'alice',
      lanIp: '10.0.0.5',
    },
    metadata: { source: 'test' },
    ...overrides,
  };
}

describe('sharedAssetIngestionService', () => {
  it('T002/T139: creates asset + extension + external mapping from the mapping\u2019s client', async () => {
    const state: DbState = {
      assets: [],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [],
      rmm_organization_mappings: [
        {
          tenant: 'tenant_1',
          integration_id: 'integration_1',
          external_organization_id: 'scope_1',
          client_id: 'client_1',
        },
      ],
    };
    const knex = createFakeKnex(state);

    const result = await ingestNormalizedRmmDeviceSnapshot({
      tenant: 'tenant_1',
      snapshot: buildSnapshot(),
      knex,
    });

    expect(result.action).toBe('created');
    expect(state.assets).toHaveLength(1);
    const created = state.assets[0];
    expect(created.asset_tag).toBe('00001');
    expect(created.asset_tag).not.toBe(buildSnapshot().assetTag);
    expect(created.asset_tag_normalized).toBe('00001');
    expect(state.asset_tag_claims).toEqual([expect.objectContaining({
      tenant: 'tenant_1', normalized_tag: '00001', owner_kind: 'asset', owner_id: created.asset_id,
    })]);
    expect(state.workstation_assets).toHaveLength(1);
    expect(state.tenant_external_entity_mappings).toHaveLength(1);
    expect(state.tenant_external_entity_mappings[0]).toMatchObject({
      integration_type: 'tanium',
      external_entity_id: 'device_1',
      external_realm_id: 'scope_1',
      sync_status: 'synced',
    });
  });

  it('T003: re-ingesting mapped snapshot updates existing asset and does not duplicate assets', async () => {
    const state: DbState = {
      assets: [
        {
          tenant: 'tenant_1',
          asset_id: 'asset_existing',
          asset_type: 'workstation',
          name: 'Old Name',
          serial_number: 'OLD',
          status: 'active',
          location: 'Old',
          rmm_provider: 'tanium',
          rmm_device_id: 'device_1',
        },
      ],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [
        {
          id: 'map_existing',
          tenant: 'tenant_1',
          integration_type: 'tanium',
          alga_entity_type: 'asset',
          alga_entity_id: 'asset_existing',
          external_entity_id: 'device_1',
          external_realm_id: 'scope_1',
          sync_status: 'pending',
        },
      ],
      rmm_organization_mappings: [],
    };
    const knex = createFakeKnex(state);

    const result = await ingestNormalizedRmmDeviceSnapshot({
      tenant: 'tenant_1',
      snapshot: buildSnapshot({
        displayName: 'Updated Endpoint',
        serialNumber: 'SN-UPDATED',
      }),
      knex,
    });

    expect(result.action).toBe('updated');
    expect(state.assets).toHaveLength(1);
    expect(state.assets[0]).toMatchObject({
      name: 'Updated Endpoint',
      serial_number: 'SN-UPDATED',
      rmm_device_id: 'device_1',
      rmm_provider: 'tanium',
    });
    expect(state.tenant_external_entity_mappings).toHaveLength(1);
    expect(state.tenant_external_entity_mappings[0].sync_status).toBe('synced');
  });

  // FR-G5 (alga-2026-0002672): sync used to re-stamp `client_id` on update,
  // which reverted a manual client move on every run and fought the RMM
  // organization move. The update path now leaves ownership alone; re-pointing
  // an organization moves its devices through moveRmmOrganizationAssets.
  it('T138: leaves asset ownership and the assignee alone when a device appears under a new mapped scope', async () => {
    const state: DbState = {
      assets: [
        {
          tenant: 'tenant_1',
          asset_id: 'asset_existing',
          asset_type: 'workstation',
          client_id: 'client_old',
          contact_name_id: 'contact_of_client_old',
          name: 'Old Name',
          serial_number: 'OLD',
          status: 'active',
          location: 'Old',
          rmm_provider: 'tanium',
          rmm_device_id: 'device_1',
        },
      ],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [
        {
          id: 'map_existing',
          tenant: 'tenant_1',
          integration_type: 'tanium',
          alga_entity_type: 'asset',
          alga_entity_id: 'asset_existing',
          external_entity_id: 'device_1',
          external_realm_id: 'scope_old',
          sync_status: 'pending',
        },
      ],
      rmm_organization_mappings: [
        {
          tenant: 'tenant_1',
          integration_id: 'integration_1',
          external_organization_id: 'scope_new',
          client_id: 'client_new',
        },
      ],
    };
    const knex = createFakeKnex(state);

    const result = await ingestNormalizedRmmDeviceSnapshot({
      tenant: 'tenant_1',
      snapshot: buildSnapshot({
        externalScopeId: 'scope_new',
        displayName: 'Moved Endpoint',
      }),
      knex,
    });

    expect(result.action).toBe('updated');
    expect(state.assets).toHaveLength(1);
    expect(state.assets[0]).toMatchObject({
      // Ownership is the operator's to change, not sync's.
      client_id: 'client_old',
      contact_name_id: 'contact_of_client_old',
      name: 'Moved Endpoint',
      rmm_organization_id: 'scope_new',
    });
    expect(state.tenant_external_entity_mappings).toHaveLength(1);
    expect(state.tenant_external_entity_mappings[0]).toMatchObject({
      id: 'map_existing',
      external_entity_id: 'device_1',
      external_realm_id: 'scope_new',
      sync_status: 'synced',
    });
  });

  it('keeps the assigned contact when a re-sync leaves the device on the same client', async () => {
    const state: DbState = {
      assets: [
        {
          tenant: 'tenant_1',
          asset_id: 'asset_existing',
          asset_type: 'workstation',
          client_id: 'client_1',
          contact_name_id: 'contact_1',
          name: 'Old Name',
          serial_number: 'OLD',
          status: 'active',
          location: 'Old',
          rmm_provider: 'tanium',
          rmm_device_id: 'device_1',
        },
      ],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [
        {
          id: 'map_existing',
          tenant: 'tenant_1',
          integration_type: 'tanium',
          alga_entity_type: 'asset',
          alga_entity_id: 'asset_existing',
          external_entity_id: 'device_1',
          external_realm_id: 'scope_1',
          sync_status: 'pending',
        },
      ],
      rmm_organization_mappings: [
        {
          tenant: 'tenant_1',
          integration_id: 'integration_1',
          external_organization_id: 'scope_1',
          client_id: 'client_1',
        },
      ],
    };
    const knex = createFakeKnex(state);

    const result = await ingestNormalizedRmmDeviceSnapshot({
      tenant: 'tenant_1',
      snapshot: buildSnapshot({ displayName: 'Same Client Endpoint' }),
      knex,
    });

    expect(result.action).toBe('updated');
    expect(state.assets[0]).toMatchObject({
      client_id: 'client_1',
      contact_name_id: 'contact_1',
      name: 'Same Client Endpoint',
    });
  });

  it('reclassifies an existing asset type when the normalized snapshot type changes', async () => {
    const state: DbState = {
      assets: [
        {
          tenant: 'tenant_1',
          asset_id: 'asset_existing',
          asset_type: 'mobile_device',
          client_id: 'client_1',
          name: 'Old Name',
          serial_number: 'OLD',
          status: 'active',
          location: 'Old',
          rmm_provider: 'tanium',
          rmm_device_id: 'device_1',
        },
      ],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [
        {
          id: 'map_existing',
          tenant: 'tenant_1',
          integration_type: 'tanium',
          alga_entity_type: 'asset',
          alga_entity_id: 'asset_existing',
          external_entity_id: 'device_1',
          external_realm_id: 'scope_1',
          sync_status: 'pending',
        },
      ],
      rmm_organization_mappings: [],
    };
    const knex = createFakeKnex(state);

    const result = await ingestNormalizedRmmDeviceSnapshot({
      tenant: 'tenant_1',
      snapshot: buildSnapshot({
        assetType: 'workstation',
        extension: {
          osType: 'macOS',
          osVersion: 'macOS 26.3',
          currentUser: 'roberisaacs',
          lanIp: '192.168.254.190',
          wanIp: '10.0.156.6',
          lastRebootAt: '2026-04-15T10:00:00Z',
          cpuModel: 'Apple M4 Max 2.4GHz',
          cpuCores: 16,
          ramGb: 48,
          diskUsage: [{ name: '/', total_gb: 995, free_gb: 20, utilization_percent: 39 }],
          installedSoftware: [{ name: 'Docker Desktop', version: '4.40.0' }],
          systemInfo: { manufacturer: 'Apple', model: 'Mac16,5' },
        },
      }),
      knex,
    });

    expect(result.action).toBe('updated');
    expect(state.assets[0]).toMatchObject({
      asset_type: 'workstation',
    });
    expect(state.workstation_assets).toHaveLength(1);
    expect(state.workstation_assets[0]).toMatchObject({
      asset_id: 'asset_existing',
      os_type: 'macOS',
      os_version: 'macOS 26.3',
      current_user: 'roberisaacs',
      lan_ip: '192.168.254.190',
      wan_ip: '10.0.156.6',
      cpu_model: 'Apple M4 Max 2.4GHz',
      cpu_cores: 16,
      ram_gb: 48,
      disk_usage: JSON.stringify([{ name: '/', total_gb: 995, free_gb: 20, utilization_percent: 39 }]),
      installed_software: JSON.stringify([{ name: 'Docker Desktop', version: '4.40.0' }]),
      system_info: JSON.stringify({ manufacturer: 'Apple', model: 'Mac16,5' }),
    });
  });

  describe('network_device extension', () => {
    function networkState(): DbState {
      return {
        assets: [],
        workstation_assets: [],
        server_assets: [],
        network_device_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [
          { tenant: 'tenant_1', integration_id: 'integration_1', external_organization_id: 'scope_1', client_id: 'client_1' },
        ],
      };
    }

    it('upserts network_device_assets for a network_device snapshot', async () => {
      const state = networkState();
      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex: createFakeKnex(state),
        snapshot: buildSnapshot({
          provider: 'unifi',
          assetType: 'network_device',
          extension: {
            networkDevice: {
              deviceType: 'access_point',
              managementIp: '10.0.0.9',
              firmwareVersion: '7.0.1',
              portCount: 2,
              supportsPoe: false,
            },
          },
        }),
      });

      expect(result.action).toBe('created');
      expect(state.network_device_assets).toHaveLength(1);
      expect(state.network_device_assets![0]).toMatchObject({
        tenant: 'tenant_1',
        device_type: 'access_point',
        management_ip: '10.0.0.9',
        firmware_version: '7.0.1',
        port_count: 2,
        supports_poe: false,
      });
      // Workstation/server tables are untouched.
      expect(state.workstation_assets).toHaveLength(0);
      expect(state.server_assets).toHaveLength(0);
    });

    it('does not clobber optional columns the snapshot leaves undefined on re-sync', async () => {
      const state = networkState();
      const knex = createFakeKnex(state);
      const base = { provider: 'unifi' as const, assetType: 'network_device' as const };
      await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({
          ...base,
          extension: { networkDevice: { deviceType: 'switch', managementIp: '10.0.0.2', portCount: 24 } },
        }),
      });
      const second = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({
          ...base,
          extension: { networkDevice: { deviceType: 'switch', firmwareVersion: '9.9' } },
        }),
      });

      expect(second.action).toBe('updated');
      expect(state.network_device_assets![0]).toMatchObject({
        device_type: 'switch',
        management_ip: '10.0.0.2',
        port_count: 24,
        firmware_version: '9.9',
      });
    });

    it('throws when a networkDevice block has no deviceType instead of defaulting', async () => {
      const state = networkState();
      await expect(
        ingestNormalizedRmmDeviceSnapshot({
          tenant: 'tenant_1',
          knex: createFakeKnex(state),
          snapshot: buildSnapshot({
            provider: 'unifi',
            assetType: 'network_device',
            extension: { networkDevice: { managementIp: '10.0.0.2' } as any },
          }),
        })
      ).rejects.toThrow(/missing a valid deviceType/);
      expect(state.network_device_assets).toHaveLength(0);
    });

    it('keeps writing no extension row for network_device snapshots without a networkDevice block', async () => {
      const state = networkState();
      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex: createFakeKnex(state),
        snapshot: buildSnapshot({ provider: 'ninjaone', assetType: 'network_device', extension: { lanIp: '10.0.0.1' } }),
      });
      expect(result.action).toBe('created');
      expect(state.network_device_assets).toHaveLength(0);
    });
  });

  // FR-B6: `snapshot.status` is a loose `string` on the contract. Every mapper
  // sends `active` or `inactive` today, but a provider word must never become
  // the new asset's status, because no asset_statuses row would define it.
  it('ignores a provider status that is not one of the two slugs ingestion owns', async () => {
    for (const [providerStatus, lifecycleState, expected] of [
      ['Decommissioned', 'active', 'active'],
      ['Decommissioned', 'offline', 'inactive'],
      ['inactive', 'active', 'inactive'],
      ['active', 'offline', 'active'],
    ] as Array<[string, 'active' | 'offline', string]>) {
      const state: DbState = {
        assets: [],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [
          {
            tenant: 'tenant_1',
            integration_id: 'integration_1',
            external_organization_id: 'scope_1',
            client_id: 'client_1',
          },
        ],
      };

      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        snapshot: buildSnapshot({ status: providerStatus, lifecycleState }),
        knex: createFakeKnex(state),
      });

      expect(result.action).toBe('created');
      expect(state.assets[0].status).toBe(expected);
    }
  });

  // alga-2026-0003109: Datto reports a warranty date the asset never showed,
  // because ingestion only ever stashed it in the extension's system_info.
  describe('warranty_end_date', () => {
    const mappedScope = {
      tenant: 'tenant_1',
      integration_id: 'integration_1',
      external_organization_id: 'scope_1',
      client_id: 'client_1',
    };

    const existingAssetState = (warrantyEndDate: string | null): DbState => ({
      assets: [
        {
          tenant: 'tenant_1',
          asset_id: 'asset_existing',
          asset_type: 'workstation',
          client_id: 'client_1',
          name: 'Old Name',
          serial_number: 'OLD',
          status: 'active',
          location: 'Old',
          rmm_provider: 'tanium',
          rmm_device_id: 'device_1',
          warranty_end_date: warrantyEndDate,
        },
      ],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [
        {
          id: 'map_existing',
          tenant: 'tenant_1',
          integration_type: 'tanium',
          alga_entity_type: 'asset',
          alga_entity_id: 'asset_existing',
          external_entity_id: 'device_1',
          external_realm_id: 'scope_1',
          sync_status: 'pending',
        },
      ],
      rmm_organization_mappings: [mappedScope],
    });

    it('writes the warranty date the snapshot reports on create', async () => {
      const state: DbState = {
        assets: [],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [mappedScope],
      };

      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        snapshot: buildSnapshot({ warrantyEndDate: '2028-01-01' }),
        knex: createFakeKnex(state),
      });

      expect(result.action).toBe('created');
      expect(state.assets[0].warranty_end_date).toEqual(new Date('2028-01-01T00:00:00.000Z'));
    });

    it('overwrites a stale warranty date on update when the provider reports one', async () => {
      const state = existingAssetState('2026-05-05T00:00:00.000Z');

      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        snapshot: buildSnapshot({ warrantyEndDate: '2028-01-01' }),
        knex: createFakeKnex(state),
      });

      expect(result.action).toBe('updated');
      expect(state.assets[0].warranty_end_date).toEqual(new Date('2028-01-01T00:00:00.000Z'));
    });

    it('leaves a manually entered warranty date alone when the snapshot has none', async () => {
      for (const warrantyEndDate of [undefined, null, '']) {
        const state = existingAssetState('2027-03-09T00:00:00.000Z');

        const result = await ingestNormalizedRmmDeviceSnapshot({
          tenant: 'tenant_1',
          snapshot: buildSnapshot({ warrantyEndDate }),
          knex: createFakeKnex(state),
        });

        expect(result.action).toBe('updated');
        expect(state.assets[0].warranty_end_date).toBe('2027-03-09T00:00:00.000Z');
      }
    });

    it('leaves the column unset on create when the snapshot has no warranty date', async () => {
      const state: DbState = {
        assets: [],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [mappedScope],
      };

      await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        snapshot: buildSnapshot(),
        knex: createFakeKnex(state),
      });

      expect('warranty_end_date' in state.assets[0]).toBe(false);
    });
  });

  // Xcitium reports live memory usage in its device list. Providers that do not
  // must never have a stored reading blanked by their next sync.
  describe('memory usage columns', () => {
    const freshState = (): DbState => ({
      assets: [],
      workstation_assets: [],
      server_assets: [],
      tenant_external_entity_mappings: [],
      rmm_organization_mappings: [
        { tenant: 'tenant_1', integration_id: 'integration_1', external_organization_id: 'scope_1', client_id: 'client_1' },
      ],
    });

    it('writes memory usage the snapshot reports', async () => {
      const state = freshState();
      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex: createFakeKnex(state),
        snapshot: buildSnapshot({
          provider: 'xcitium',
          extension: { ramGb: 8, memoryUsagePercent: 31.4, memoryUsedGb: 2.51 },
        }),
      });

      expect(result.action).toBe('created');
      expect(state.workstation_assets[0]).toMatchObject({ ram_gb: 8, memory_usage_percent: 31.4, memory_used_gb: 2.51 });
    });

    it('leaves stored readings untouched when a later snapshot omits them', async () => {
      const state = freshState();
      const knex = createFakeKnex(state);
      await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({ provider: 'xcitium', extension: { memoryUsagePercent: 72, memoryUsedGb: 5.5 } }),
      });
      const second = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({ provider: 'xcitium', extension: { currentUser: 'bob' } }),
      });

      expect(second.action).toBe('updated');
      expect(state.workstation_assets[0]).toMatchObject({
        current_user: 'bob',
        memory_usage_percent: 72,
        memory_used_gb: 5.5,
      });
    });

    it('clears readings a provider explicitly reports as unavailable', async () => {
      const state = freshState();
      const knex = createFakeKnex(state);
      await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({ provider: 'xcitium', extension: { memoryUsagePercent: 72, memoryUsedGb: 5.5 } }),
      });
      await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({ provider: 'xcitium', extension: { memoryUsagePercent: null, memoryUsedGb: null } }),
      });

      expect(state.workstation_assets[0]).toMatchObject({ memory_usage_percent: null, memory_used_gb: null });
    });
  });

  describe('strong-key auto-matching for unmapped manual assets', () => {
    const mappedScope = {
      tenant: 'tenant_1',
      integration_id: 'integration_1',
      external_organization_id: 'scope_1',
      client_id: 'client_1',
    };

    it('B1: links unmapped manual asset by normalized serial, preserves manual fields & custody, and resolves via mapping on second sync', async () => {
      const custodyRow = { custody_id: 'cust_1', tenant: 'tenant_1', asset_id: 'manual_1', state: 'in_office' };
      const custodyEvent = { event_id: 'evt_1', tenant: 'tenant_1', custody_id: 'cust_1', asset_id: 'manual_1', event_type: 'received' };
      const state: DbState = {
        rmm_integrations: [{ tenant: 'tenant_1', integration_id: 'integration_1', provider: 'datto' }],
        assets: [
          {
            tenant: 'tenant_1',
            asset_id: 'manual_1',
            asset_type: 'workstation',
            client_id: 'client_1',
            status: 'held_by_msp',
            name: 'Bench Laptop 14',
            location: 'Repair Bench A',
            serial_number: '  SN-MANUAL-77  ',
            manufacturer: 'Lenovo',
            model: 'ThinkPad T14',
            asset_tag: 'ACME-0014',
            asset_tag_normalized: 'ACME-0014',
            asset_tag_managed: true,
            ownership: 'client',
            rmm_provider: null,
            rmm_device_id: null,
          },
        ],
        asset_custody: [custodyRow],
        asset_custody_events: [custodyEvent],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [mappedScope],
      };
      const knex = createFakeKnex(state);

      const first = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({
          provider: 'datto',
          externalDeviceId: 'datto_dev_1',
          displayName: 'DESKTOP-RMM99',
          serialNumber: 'sn-manual-77',
          location: 'Remote Site',
          assetTag: 'datto:datto_dev_1',
          extension: {
            osType: 'Windows',
            osVersion: '11 Pro',
            manufacturer: 'Other Corp',
            model: 'Other Model',
          },
        }),
      });

      expect(first).toEqual({
        externalDeviceId: 'datto_dev_1',
        assetId: 'manual_1',
        action: 'updated',
      });
      expect(state.assets).toHaveLength(1);
      expect(state.assets[0]).toMatchObject({
        asset_id: 'manual_1',
        client_id: 'client_1',
        status: 'held_by_msp',
        name: 'Bench Laptop 14',
        location: 'Repair Bench A',
        serial_number: '  SN-MANUAL-77  ',
        manufacturer: 'Lenovo',
        model: 'ThinkPad T14',
        asset_tag: 'ACME-0014',
        ownership: 'client',
        rmm_provider: 'datto',
        rmm_device_id: 'datto_dev_1',
        rmm_organization_id: 'scope_1',
        agent_status: 'online',
      });
      expect(state.asset_custody).toEqual([custodyRow]);
      expect(state.asset_custody_events).toEqual([custodyEvent]);
      expect(state.workstation_assets).toHaveLength(1);
      expect(state.tenant_external_entity_mappings).toHaveLength(1);
      expect(state.tenant_external_entity_mappings[0]).toMatchObject({
        integration_type: 'datto',
        alga_entity_id: 'manual_1',
        external_entity_id: 'datto_dev_1',
        sync_status: 'synced',
      });

      // Second sync resolves via exactAssetMapping and does not wipe non-empty serial when omitted
      const second = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({
          provider: 'datto',
          externalDeviceId: 'datto_dev_1',
          displayName: 'DESKTOP-RMM99',
          serialNumber: null,
          agentStatus: 'offline',
        }),
      });
      expect(second).toEqual({
        externalDeviceId: 'datto_dev_1',
        assetId: 'manual_1',
        action: 'updated',
      });
      expect(state.assets).toHaveLength(1);
      expect(state.assets[0].serial_number).toBe('  SN-MANUAL-77  ');
      expect(state.tenant_external_entity_mappings).toHaveLength(1);
    });

    it('B2: falls back to physical asset_tag when serial is missing/blocklisted and ignores synthetic provider tags', async () => {
      const state: DbState = {
        assets: [
          {
            tenant: 'tenant_1',
            asset_id: 'manual_tag',
            asset_type: 'unknown',
            client_id: 'client_1',
            status: 'in_stock',
            name: 'Tagged Workstation',
            location: '',
            serial_number: '',
            asset_tag: 'PHYS-9001',
            asset_tag_normalized: 'PHYS-9001',
            asset_tag_managed: true,
            rmm_provider: null,
            rmm_device_id: null,
          },
          {
            tenant: 'tenant_1',
            asset_id: 'manual_synth',
            asset_type: 'workstation',
            client_id: 'client_1',
            status: 'active',
            name: 'Should Not Match Synthetic',
            serial_number: '',
            asset_tag: 'TANIUM:DEVICE_1',
            asset_tag_normalized: 'TANIUM:DEVICE_1',
            asset_tag_managed: true,
            rmm_provider: null,
            rmm_device_id: null,
          },
        ],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [mappedScope],
      };
      const knex = createFakeKnex(state);

      // Synthetic tag ignored -> creates new asset
      const synthResult = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({
          provider: 'tanium',
          externalDeviceId: 'device_1',
          serialNumber: 'To Be Filled By O.E.M.',
          assetTag: 'tanium:device_1',
        }),
      });
      expect(synthResult.action).toBe('created');
      expect(synthResult.assetId).not.toBe('manual_synth');

      // Real physical tag matches when serial is blocklisted; unknown asset_type upgrades to workstation
      const tagResult = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({
          provider: 'tanium',
          externalDeviceId: 'device_2',
          serialNumber: '00000000',
          assetTag: ' phys-9001 ',
          assetType: 'workstation',
        }),
      });
      expect(tagResult).toEqual({
        externalDeviceId: 'device_2',
        assetId: 'manual_tag',
        action: 'updated',
      });
      expect(state.assets.find((a) => a.asset_id === 'manual_tag')).toMatchObject({
        asset_type: 'workstation',
        name: 'Tagged Workstation',
        rmm_provider: 'tanium',
        rmm_device_id: 'device_2',
        serial_number: '', // Placeholder serial is not backfilled
      });
    });

    it('B3: creates new asset when incoming serial is blocklisted even if manual asset holds the same placeholder', async () => {
      const state: DbState = {
        assets: [
          {
            tenant: 'tenant_1',
            asset_id: 'manual_oem',
            asset_type: 'workstation',
            client_id: 'client_1',
            status: 'active',
            name: 'OEM Manual',
            serial_number: 'To Be Filled By O.E.M.',
            rmm_provider: null,
            rmm_device_id: null,
          },
          {
            tenant: 'tenant_1',
            asset_id: 'manual_zeros',
            asset_type: 'workstation',
            client_id: 'client_1',
            status: 'active',
            name: 'Zeros Manual',
            serial_number: '00000000',
            rmm_provider: null,
            rmm_device_id: null,
          },
        ],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [mappedScope],
      };
      const knex = createFakeKnex(state);

      const res1 = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({ externalDeviceId: 'dev_oem', serialNumber: 'To Be Filled By O.E.M.' }),
      });
      const res2 = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({ externalDeviceId: 'dev_zeros', serialNumber: '00000000' }),
      });

      expect(res1.action).toBe('created');
      expect(res2.action).toBe('created');
      expect(state.assets).toHaveLength(4);
      expect(state.assets.find((a) => a.asset_id === 'manual_oem')?.rmm_device_id).toBeNull();
      expect(state.assets.find((a) => a.asset_id === 'manual_zeros')?.rmm_device_id).toBeNull();
    });

    it('B4: logs warning and creates new asset when 2 manual assets share the same normalized serial', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      try {
        const state: DbState = {
          assets: [
            { tenant: 'tenant_1', asset_id: 'dup_1', asset_type: 'workstation', client_id: 'client_1', status: 'active', name: 'Dup 1', serial_number: 'DUP-SN-1', rmm_provider: null, rmm_device_id: null },
            { tenant: 'tenant_1', asset_id: 'dup_2', asset_type: 'workstation', client_id: 'client_1', status: 'in_stock', name: 'Dup 2', serial_number: 'dup-sn-1', rmm_provider: null, rmm_device_id: null },
          ],
          workstation_assets: [],
          server_assets: [],
          tenant_external_entity_mappings: [],
          rmm_organization_mappings: [mappedScope],
        };
        const knex = createFakeKnex(state);

        const result = await ingestNormalizedRmmDeviceSnapshot({
          tenant: 'tenant_1',
          knex,
          snapshot: buildSnapshot({ externalDeviceId: 'dev_dup', serialNumber: 'DUP-SN-1' }),
        });

        expect(result.action).toBe('created');
        expect(state.assets).toHaveLength(3);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('strong-key auto-match'),
          expect.objectContaining({
            matchKey: 'serial',
            candidateAssetIds: ['dup_1', 'dup_2'],
          }),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('B5: never links retired, cross-client, or already-RMM-mapped assets', async () => {
      const state: DbState = {
        assets: [
          { tenant: 'tenant_1', asset_id: 'retired_1', asset_type: 'workstation', client_id: 'client_1', status: 'retired', name: 'Retired', serial_number: 'SN-RET-1', rmm_provider: null, rmm_device_id: null },
          { tenant: 'tenant_1', asset_id: 'other_client_1', asset_type: 'workstation', client_id: 'client_2', status: 'active', name: 'Other Client', serial_number: 'SN-CLIENT-2', rmm_provider: null, rmm_device_id: null },
          { tenant: 'tenant_1', asset_id: 'other_rmm_1', asset_type: 'workstation', client_id: 'client_1', status: 'active', name: 'Ninja Managed', serial_number: 'SN-NINJA-1', rmm_provider: 'ninjaone', rmm_device_id: '999' },
        ],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [mappedScope],
      };
      const knex = createFakeKnex(state);

      for (const [devId, sn] of [
        ['dev_ret', 'SN-RET-1'],
        ['dev_client', 'SN-CLIENT-2'],
        ['dev_other_rmm', 'SN-NINJA-1'],
      ]) {
        const res = await ingestNormalizedRmmDeviceSnapshot({
          tenant: 'tenant_1',
          knex,
          snapshot: buildSnapshot({ externalDeviceId: devId, serialNumber: sn }),
        });
        expect(res.action).toBe('created');
      }

      expect(state.assets).toHaveLength(6);
      expect(state.assets.find((a) => a.asset_id === 'other_rmm_1')?.rmm_provider).toBe('ninjaone');
    });

    it('B6: never matches by identical displayName/hostname or MAC address alone', async () => {
      const state: DbState = {
        assets: [
          {
            tenant: 'tenant_1',
            asset_id: 'manual_host_only',
            asset_type: 'workstation',
            client_id: 'client_1',
            status: 'active',
            name: 'Endpoint One',
            serial_number: 'DIFFERENT-SN',
            attributes: { mac_address: 'AA:BB:CC:DD:EE:FF' },
            rmm_provider: null,
            rmm_device_id: null,
          },
        ],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [],
        rmm_organization_mappings: [mappedScope],
      };

      const res = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex: createFakeKnex(state),
        snapshot: buildSnapshot({
          externalDeviceId: 'dev_host',
          displayName: 'Endpoint One',
          serialNumber: null,
          assetTag: 'tanium:dev_host',
          extension: { systemInfo: { macAddress: 'AA:BB:CC:DD:EE:FF' } },
        }),
      });

      expect(res.action).toBe('created');
      expect(state.assets).toHaveLength(2);
    });

    it('B7: deleted and tombstoned unmapped snapshots return skipped without touching manual assets', async () => {
      for (const lifecycleState of ['deleted', 'tombstoned'] as const) {
        const state: DbState = {
          assets: [
            {
              tenant: 'tenant_1',
              asset_id: 'manual_keep',
              asset_type: 'workstation',
              client_id: 'client_1',
              status: 'held_by_msp',
              name: 'Manual Kept',
              serial_number: 'SN-KEEP-1',
              rmm_provider: null,
              rmm_device_id: null,
            },
          ],
          workstation_assets: [],
          server_assets: [],
          tenant_external_entity_mappings: [],
          rmm_organization_mappings: [mappedScope],
        };

        const res = await ingestNormalizedRmmDeviceSnapshot({
          tenant: 'tenant_1',
          knex: createFakeKnex(state),
          snapshot: buildSnapshot({
            externalDeviceId: 'dev_deleted',
            lifecycleState,
            serialNumber: 'SN-KEEP-1',
          }),
        });

        expect(res).toEqual({
          externalDeviceId: 'dev_deleted',
          action: 'skipped',
          error: 'No existing mapping to mark as deleted',
        });
        expect(state.assets[0]).toMatchObject({
          status: 'held_by_msp',
          rmm_provider: null,
          rmm_device_id: null,
        });
        expect(state.tenant_external_entity_mappings).toHaveLength(0);
      }
    });

    it('B8: revives a tombstoned mapping in the same realm without colliding on idx_unique_alga_mapping (both same and new externalDeviceId)', async () => {
      const state: DbState = {
        rmm_integrations: [{ tenant: 'tenant_1', integration_id: 'integration_1', provider: 'datto' }],
        assets: [
          {
            tenant: 'tenant_1',
            asset_id: 'manual_revive',
            asset_type: 'workstation',
            client_id: 'client_1',
            status: 'held_by_msp',
            name: 'Unlinked Manual Asset',
            location: 'Depot',
            serial_number: 'SN-REVIVE-01',
            rmm_provider: null,
            rmm_device_id: null,
          },
        ],
        workstation_assets: [],
        server_assets: [],
        tenant_external_entity_mappings: [
          {
            id: 'map_tombstoned',
            tenant: 'tenant_1',
            integration_type: 'datto',
            alga_entity_type: 'asset',
            alga_entity_id: 'manual_revive',
            external_entity_id: 'datto_same_dev',
            external_realm_id: 'scope_1',
            sync_status: 'unlinked',
            deleted_at: '2026-04-01T00:00:00.000Z',
          },
        ],
        rmm_organization_mappings: [mappedScope],
      };
      const knex = createFakeKnex(state);

      // Even with the same externalDeviceId as the tombstone, active lookups ignore deleted_at IS NOT NULL,
      // strong-key matches the unmapped manual asset, and the tombstone is revived with deleted_at = null.
      const res = await ingestNormalizedRmmDeviceSnapshot({
        tenant: 'tenant_1',
        knex,
        snapshot: buildSnapshot({
          provider: 'datto',
          externalDeviceId: 'datto_same_dev',
          externalScopeId: 'scope_1',
          serialNumber: 'sn-revive-01',
        }),
      });

      expect(res).toEqual({
        externalDeviceId: 'datto_same_dev',
        assetId: 'manual_revive',
        action: 'updated',
      });
      expect(state.tenant_external_entity_mappings).toHaveLength(1);
      expect(state.tenant_external_entity_mappings[0]).toMatchObject({
        id: 'map_tombstoned',
        alga_entity_id: 'manual_revive',
        external_entity_id: 'datto_same_dev',
        sync_status: 'synced',
        deleted_at: null,
      });
    });
  });
});
