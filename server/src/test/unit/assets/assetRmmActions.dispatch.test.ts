import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
let tables: Record<string, Row[]> = {};
let permissionGranted = true;
let readPermissionGranted = true;
let executeCommandGranted = true;
const adapterCalls: Array<{ op: string; ref: any }> = [];
let remoteUrl = 'https://remote.example/x';

vi.mock('@alga-psa/auth', () => ({
  getApiKeyUserOverride: () => undefined,
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u1' }, { tenant: 'tenant_1' }, ...args),
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) =>
    resource === 'rmm' ? executeCommandGranted : permissionGranted && (action !== 'read' || readPermissionGranted)),
}));

vi.mock('@alga-psa/db', () => {
  class QB {
    private filters: Row[] = [];
    constructor(private readonly table: string) {}
    where(w: Row) { this.filters.push(w); return this; }
    whereIn(column: string, values: unknown[]) { this.filters.push({ [column]: values[0] }); return this; }
    orderBy() { return this; }
    async select() { return (tables[this.table] || []).filter((r) => this.filters.every((w) => Object.entries(w).every(([k, v]) => r[k] === v))); }
    async first(cols?: any[]) {
      const rows = (tables[this.table] || []).filter((r) => this.filters.every((w) => Object.entries(w).every(([k, v]) => r[k] === v)));
      const row = rows[0];
      if (!row) return undefined;
      if (!cols) return row;
      const picked: Row = {};
      for (const c of cols) {
        if (typeof c === 'string') picked[c] = row[c];
        else if (c?.__raw) {
          const m = String(c.__raw).match(/^(\w+)(?: as (\w+))?$/);
          if (m) picked[m[2] ?? m[1]] = row[m[1]];
        }
      }
      return picked;
    }
  }
  const knex: any = {};
  knex.raw = (sql: string) => ({ __raw: sql });
  return {
    createTenantKnex: vi.fn(async () => ({ knex, tenant: 'tenant_1' })),
    withTransaction: async (conn: unknown, callback: (trx: unknown) => unknown) => callback(conn),
    tenantDb: (_conn: any, _tenant: string) => ({ table: (t: string) => new QB(t) }),
  };
});

// The record decision runs for real; these two stand in for the stored subject facts and bundle rows.
vi.mock('@alga-psa/authorization/subject/resolver', async () => ({
  resolveAuthorizationSubject: (await import('../../../../test-utils/authorizationSubjectFixture')).resolveFixtureAuthorizationSubject,
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => []) }));

vi.mock('@alga-psa/integrations/lib/rmm/assetDeviceActions', () => ({
  resolveRmmAssetDeviceActions: vi.fn(async (provider: string) =>
    provider === 'ninjaone' || provider === 'tacticalrmm' || provider === 'datto' || provider === 'xcitium' || provider === 'action1'
      ? {
          runScript: async (ref: any, scriptId: string) => {
            adapterCalls.push({ op: `runScript:${scriptId}`, ref });
            return { jobId: 'job-1' };
          },
          refresh: async (ref: any) => { adapterCalls.push({ op: 'refresh', ref }); },
          remoteControlTypes: async (ref: any) => { adapterCalls.push({ op: 'remoteControlTypes', ref }); return ['splashtop']; },
          remoteControlUrl: async (ref: any, type: string) => { adapterCalls.push({ op: `remoteControlUrl:${type}`, ref }); return remoteUrl; },
          reboot: async (ref: any) => {
            adapterCalls.push({ op: 'reboot', ref });
            if (ref.deviceId === 'OFFLINE') throw new Error('Unable to contact the agent');
          },
        }
      : null
  ),
}));

import { resolveRmmAssetDeviceActions } from '@alga-psa/integrations/lib/rmm/assetDeviceActions';

const workstation = {
  asset_id: 'asset_1', asset_type: 'workstation', client_id: 'client_1', name: 'pc-1',
  rmm_provider: 'tacticalrmm', rmm_device_id: 'AGENT-1', agent_status: 'online',
  last_seen_at: new Date('2026-09-09T11:58:00Z'), last_rmm_sync_at: new Date('2026-09-09T12:00:00Z'),
};

describe('asset RMM actions (provider dispatch)', () => {
  beforeEach(() => {
    permissionGranted = true;
    readPermissionGranted = true;
    executeCommandGranted = true;
    adapterCalls.length = 0;
    remoteUrl = 'https://remote.example/x';
    tables = {
      assets: [
        workstation,
        { ...workstation, asset_id: 'asset_ninja', rmm_provider: 'ninjaone' },
        { asset_id: 'asset_lvl', asset_type: 'workstation', client_id: 'client_1', name: 'lvl-1', rmm_provider: 'levelio', rmm_device_id: 'dev-9', agent_status: 'online', last_seen_at: null, last_rmm_sync_at: null },
        { asset_id: 'asset_manual', asset_type: 'workstation', client_id: 'client_1', name: 'manual', rmm_provider: null, rmm_device_id: null, agent_status: null, last_seen_at: null, last_rmm_sync_at: null },
        { asset_id: 'asset_xcitium', asset_type: 'server', client_id: 'client_1', name: 'xc-1', rmm_provider: 'xcitium', rmm_device_id: '969', agent_status: 'online', last_seen_at: null, last_rmm_sync_at: null },
        { asset_id: 'asset_action1', asset_type: 'workstation', client_id: 'client_1', name: 'a1-1', rmm_provider: 'action1', rmm_device_id: 'endpoint-1', agent_status: 'online', last_seen_at: null, last_rmm_sync_at: null },
        { asset_id: 'asset_datto', asset_type: 'workstation', client_id: 'client_1', name: 'dt-1', rmm_provider: 'datto', rmm_device_id: 'DEV-UID-1', agent_status: 'online', last_seen_at: null, last_rmm_sync_at: null },
        { asset_id: 'asset_offline', asset_type: 'server', client_id: 'client_1', name: 'srv-1', rmm_provider: 'tacticalrmm', rmm_device_id: 'OFFLINE', agent_status: 'offline', last_seen_at: null, last_rmm_sync_at: null },
      ],
      workstation_assets: [
        { asset_id: 'asset_1', current_user: 'robin', uptime_seconds: 3600, lan_ip: '192.168.1.42', wan_ip: '203.0.113.9', cpu_utilization_percent: null, memory_usage_percent: null, memory_used_gb: null, ram_gb: 16, disk_usage: [{ name: 'C:', total_gb: 476.9, free_gb: 266.6, utilization_percent: 44 }] },
      ],
      server_assets: [],
      asset_associations: [],
    };
  });

  it('getAssetRmmData reads cached vitals from the extension table for any provider', async () => {
    const { getAssetRmmData } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    const data = await getAssetRmmData('asset_1');
    expect(data).toMatchObject({
      provider: 'tacticalrmm',
      agent_status: 'online',
      last_check_in: '2026-09-09T11:58:00.000Z',
      current_user: 'robin',
      uptime_seconds: 3600,
      lan_ip: '192.168.1.42',
      memory_total_gb: 16,
    });
    expect(data?.storage).toEqual([{ name: 'C:', total_gb: 476.9, free_gb: 266.6, utilization_percent: 44 }]);
    expect(await getAssetRmmData('asset_manual')).toBeNull();
  });

  it('triggerRmmReboot dispatches to the provider adapter and reports its outcome', async () => {
    const { triggerRmmReboot } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    expect(await triggerRmmReboot('asset_1')).toEqual({ success: true, message: 'Reboot command sent to pc-1' });
    expect(adapterCalls).toEqual([{ op: 'reboot', ref: { tenant: 'tenant_1', assetId: 'asset_1', deviceId: 'AGENT-1', assetName: 'pc-1' } }]);

    expect(await triggerRmmReboot('asset_offline')).toEqual({ success: false, message: 'Unable to contact the agent' });
  });

  it('refreshAssetRmmData refreshes through the adapter then re-reads cached data', async () => {
    const { refreshAssetRmmData } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    const data = await refreshAssetRmmData('asset_1');
    expect(adapterCalls).toEqual([{ op: 'refresh', ref: expect.objectContaining({ deviceId: 'AGENT-1' }) }]);
    expect(data?.current_user).toBe('robin');
  });

  it('explains providers without device actions, unmanaged assets, and missing permission', async () => {
    const { refreshAssetRmmData, triggerRmmReboot } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    await expect(refreshAssetRmmData('asset_lvl')).rejects.toThrow('Device actions are not available for Level assets');
    await expect(triggerRmmReboot('asset_manual')).rejects.toThrow('Asset is not managed by an RMM');
    await expect(triggerRmmReboot('missing')).rejects.toThrow('Asset not found');

    permissionGranted = false;
    await expect(triggerRmmReboot('asset_1')).rejects.toThrow('Permission denied');
    expect(adapterCalls).toEqual([]);
  });

  it('refuses refresh and commands before adapter resolution when the coarse read permission is absent', async () => {
    const { refreshAssetRmmData, triggerRmmReboot } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    readPermissionGranted = false;
    vi.mocked(resolveRmmAssetDeviceActions).mockClear();
    await expect(refreshAssetRmmData('asset_1')).rejects.toThrow('Cannot read assets');
    await expect(triggerRmmReboot('asset_1')).rejects.toThrow('Cannot read assets');
    expect(resolveRmmAssetDeviceActions).not.toHaveBeenCalled();
  });

  it('dispatches datto assets to the adapter and gates reboot/script on rmm execute_command', async () => {
    const { triggerRmmReboot, triggerRmmScript } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    expect(await triggerRmmReboot('asset_datto')).toEqual({ success: true, message: 'Reboot command sent to dt-1' });
    expect(await triggerRmmScript('asset_datto', 'comp-1')).toEqual({ success: true, jobId: 'job-1', message: 'Script queued for execution on dt-1' });
    expect(adapterCalls.map((c) => c.op)).toEqual(['reboot', 'runScript:comp-1']);
    expect(adapterCalls[0].ref).toEqual({ tenant: 'tenant_1', assetId: 'asset_datto', deviceId: 'DEV-UID-1', assetName: 'dt-1' });

    adapterCalls.length = 0;
    executeCommandGranted = false;
    vi.mocked(resolveRmmAssetDeviceActions).mockClear();
    expect(await triggerRmmReboot('asset_datto')).toEqual({ success: false, message: 'Permission denied: Cannot execute RMM commands' });
    expect(await triggerRmmScript('asset_datto', 'comp-1')).toMatchObject({ success: false, message: 'Permission denied: Cannot execute RMM commands' });
    expect(adapterCalls).toEqual([]);

    for (const id of ['asset_1', 'asset_ninja', 'asset_action1', 'asset_xcitium']) {
      expect(await triggerRmmReboot(id)).toMatchObject({ success: false });
      expect(await triggerRmmScript(id, 'script')).toMatchObject({ success: false });
    }
    expect(adapterCalls).toEqual([]);
    expect(resolveRmmAssetDeviceActions).not.toHaveBeenCalled();
    const { refreshAssetRmmData } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    await expect(refreshAssetRmmData('asset_1')).resolves.toMatchObject({ current_user: 'robin' });
  });

  it.each(['asset_datto', 'asset_xcitium', 'asset_action1', 'asset_1', 'asset_ninja'])('gates remote access to %s on rmm execute_command', async assetId => {
    const { getAssetRemoteControlTypes, getAssetRemoteControlUrl } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    expect(await getAssetRemoteControlTypes(assetId)).toEqual(['splashtop']);
    expect(await getAssetRemoteControlUrl(assetId, 'splashtop')).toBe('https://remote.example/x');

    adapterCalls.length = 0;
    executeCommandGranted = false;
    vi.mocked(resolveRmmAssetDeviceActions).mockClear();
    expect(await getAssetRemoteControlTypes(assetId)).toEqual([]);
    await expect(getAssetRemoteControlUrl(assetId, 'splashtop')).rejects.toThrow('Permission denied: Cannot execute RMM commands');
    expect(adapterCalls).toEqual([]);
    expect(resolveRmmAssetDeviceActions).not.toHaveBeenCalled();


  });

  it('uses the command and refresh gates for asset-page availability without resolving a provider', async () => {
    const { canUseAssetRmmOperation } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    vi.mocked(resolveRmmAssetDeviceActions).mockClear();
    expect(await canUseAssetRmmOperation('asset_1', 'rmm_command')).toBe(true);
    executeCommandGranted = false;
    expect(await canUseAssetRmmOperation('asset_1', 'rmm_command')).toBe(false);
    expect(await canUseAssetRmmOperation('asset_1', 'rmm_refresh')).toBe(true);
    expect(await canUseAssetRmmOperation('missing', 'rmm_command')).toBe(false);
    expect(await canUseAssetRmmOperation('missing', 'rmm_refresh')).toBe(false);
    expect(resolveRmmAssetDeviceActions).not.toHaveBeenCalled();
  });

  it('hands an unknown provider type to the adapter and returns its https or app-launch URL', async () => {
    const { getAssetRemoteControlUrl } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    expect(await getAssetRemoteControlUrl('asset_1', 'Fancy Remote')).toBe('https://remote.example/x');
    expect(adapterCalls.map((c) => c.op)).toEqual(['remoteControlUrl:fancy_remote']);
    remoteUrl = 'ninjarmm://session/42';
    expect(await getAssetRemoteControlUrl('asset_1', 'ninjaone_remote')).toBe('ninjarmm://session/42');
  });

  it.each(['javascript:alert(1)', ' data:text/html,x', 'file:///etc/passwd'])(
    'refuses a provider URL with an unsafe scheme (%j)', async (url) => {
      const { getAssetRemoteControlUrl } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
      remoteUrl = url;
      expect(await getAssetRemoteControlUrl('asset_1', 'splashtop')).toBeNull();
    });

  it('rejects a malformed type before any adapter call', async () => {
    const { getAssetRemoteControlUrl } = await import('@alga-psa/integrations/actions/integrations/assetRmmActions');
    await expect(getAssetRemoteControlUrl('asset_1', '../x')).rejects.toThrow('Invalid remote control type');
    expect(adapterCalls).toEqual([]);
  });
});
