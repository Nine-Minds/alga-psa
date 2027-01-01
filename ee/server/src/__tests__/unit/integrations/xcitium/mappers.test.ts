import { describe, expect, it } from 'vitest';
import { mapXcitiumDevice, getXcitiumOsName, xcitiumAntivirusStatus, carryForwardXcitiumHealth } from '../../../../lib/integrations/xcitium/mappers';
import type { XcitiumSecurityStatus } from '../../../../lib/integrations/xcitium/contracts';
import { mapXcitiumAlertBatch, mapXcitiumAlertObservation } from '../../../../lib/integrations/xcitium/alertAdapter';
import { deviceSchema } from '../../../../lib/integrations/xcitium/contracts';

describe('Xcitium enriched inventory', () => {
  const base = { id: 1, name: 'SYNTHETIC-PC', company: { id: 2 } };
  const map = (fields: Record<string, unknown>) => mapXcitiumDevice(deviceSchema.parse({ ...base, ...fields }), 'integration');
  it('maps hardware, capacity, IP addresses, signed-in user and last login', () => {
    expect(map({
      hardware: { serial_number: ' ABC123 ', system_model: 'VMware7,1', system_manufacturer: 'VMware, Inc.', processor: 'Synthetic CPU' },
      model: 'Fallback model', cpu: { total: 0, frequency: 2600 },
      ram: { usage_percent: 31.4, usage_mb: 2572, total: 8191 },
      disks: [{ name: 'C:', size: 122263, free: 85616 }, { name: 'D:', size: 0, free: 0 }],
      net: { internal_ip_addresses: ['10.0.1.250', '10.0.1.251'], external_ip_addresses: ['203.0.113.5'] },
      logged_in_user: ' HOST\\Administrator ', last_logged_at: 1700000000,
      os_type: 3, os_version: '10.0.17763',
    })).toMatchObject({
      serialNumber: 'ABC123', assetType: 'workstation', lastSeenAt: '2023-11-14T22:13:20.000Z',
      extension: { model: 'VMware7,1', manufacturer: 'VMware, Inc.', cpuModel: 'Synthetic CPU', ramGb: 8,
        diskUsage: [{ name: 'C:', total_gb: 119.4, free_gb: 83.61, utilization_percent: 30 }],
        lanIp: '10.0.1.250', wanIp: '203.0.113.5', currentUser: 'HOST\\Administrator', osVersion: '10.0.17763' },
    });
  });
  it.each([undefined, null, 42, 'invalid', []])('drops unavailable or malformed optional fields: %s', value => {
    const fields = Object.fromEntries(['hardware', 'cpu', 'ram', 'disks', 'net', 'logged_in_user', 'last_logged_at',
      'os_type', 'os_name', 'os_version', 'model'].map(key => [key, value]));
    // Strings/numbers can be valid scalars; test object fields independently.
    const parsed = deviceSchema.parse({ ...base, ...fields });
    expect(parsed.hardware).toBeUndefined();
    expect(parsed.cpu).toBeUndefined();
    expect(parsed.ram).toBeUndefined();
    expect(parsed.net).toBeUndefined();
    expect(() => mapXcitiumDevice(parsed, 'integration')).not.toThrow();
  });
  it('maps null fields exactly like missing fields', () => {
    const snapshot = map({ hardware: null, cpu: null, ram: null, disks: null, net: null,
      logged_in_user: null, last_logged_at: null, was_active_at: null, os_type: null, os_name: null, os_version: null, model: null,
      added_at: null, patches_available_count: null, third_party_upgradable_count: null, patches_status: null,
      third_party_patch_status: null, securityClientStatus: null, formfactor: null, active_components: null,
      ccs_version: null, is_ces_installed: null, is_edr_installed: null, is_edr_available: null });
    expect(snapshot).toEqual(map({}));
  });
  it('drops bad nested fields and array entries while retaining valid siblings', () => {
    const snapshot = map({
      hardware: { serial_number: 123, system_model: null, system_manufacturer: 'Synthetic Maker', processor: [] },
      model: 'Fallback model', cpu: { total: -1, frequency: Infinity }, ram: { total: '8192', usage_percent: 101 },
      disks: [null, 'invalid', { size: -1 }, { size: 1024, free: 'bad' }, { size: 2048, free: 4096 }],
      net: { internal_ip_addresses: [null, 42, 'not an IP', ' 10.0.1.1 '], external_ip_addresses: '203.0.113.5' },
      logged_in_user: '  ', was_active_at: Infinity, last_logged_at: 9e15,
    });
    expect(snapshot.serialNumber).toBeUndefined();
    expect(snapshot.lastSeenAt).toBeUndefined();
    expect(snapshot.extension).toMatchObject({ model: 'Fallback model', manufacturer: 'Synthetic Maker',
      cpuModel: undefined, ramGb: undefined, currentUser: undefined,
      lanIp: '10.0.1.1', wanIp: undefined,
      diskUsage: [{ name: 'Disk 2', total_gb: 1 }, { name: 'Disk 3', total_gb: 2, free_gb: 2, utilization_percent: 0 }],
    });
  });
  it('prefers activity over login and falls back when activity is malformed', () => {
    expect(map({ was_active_at: 1700000000, last_logged_at: 1600000000 }).lastSeenAt).toBe('2023-11-14T22:13:20.000Z');
    expect(map({ was_active_at: 'bad', last_logged_at: 1700000000 }).lastSeenAt).toBe('2023-11-14T22:13:20.000Z');
    expect(map({ was_active_at: 0 }).lastSeenAt).toBe('1970-01-01T00:00:00.000Z');
  });
  it.each([
    { os_type: 3, expected: 'workstation' }, { os_type: 4, expected: 'workstation' },
    { os_type: 1, expected: 'unknown' }, { os_type: 2, expected: 'unknown' },
    { os_type: 3, os_name: 'Ubuntu Linux', expected: 'unknown' },
    { os_type: 4, os_name: 'Windows Server 2022', expected: 'server' },
    { os_type: 3, os_name: 'Windows 11 Pro', expected: 'workstation' },
  ])('uses the OS enum only as a fallback: %s', ({ expected, ...fields }) => {
    expect(map(fields).assetType).toBe(expected);
  });
});

describe('Xcitium device detail fields', () => {
  const base = { id: 1, name: 'SYNTHETIC-PC', company: { id: 2 } };
  const map = (fields: Record<string, unknown>) => mapXcitiumDevice(deviceSchema.parse({ ...base, ...fields }), 'integration');
  // cpu.total is CPU usage percent: the live Windows Server device reported 0,
  // matching the v2 summary's totalUsage 0 / maxClockSpeed 2600.
  it.each([8, 0, 45, 2.5, null])('never reads cpu.total %s as a core count', total => {
    expect(map({ cpu: { total, frequency: 2600 } }).extension?.cpuCores).toBeUndefined();
  });
  // patchSummary() and the bento layout read (os + third party) || total, so the
  // headline count must be exactly that sum and never add the two again.
  it.each([
    { fields: { patches_available_count: 4, third_party_upgradable_count: 3 }, os: 4, software: 3, pending: 7 },
    { fields: { patches_available_count: 4 }, os: 4, software: undefined, pending: 4 },
    { fields: { third_party_upgradable_count: 3 }, os: undefined, software: 3, pending: 3 },
    { fields: { patches_available_count: 0, third_party_upgradable_count: 0 }, os: 0, software: 0, pending: 0 },
    { fields: {}, os: undefined, software: undefined, pending: undefined },
    { fields: { patches_available_count: 'many', third_party_upgradable_count: -1 }, os: undefined, software: undefined, pending: undefined },
    { fields: { patches_available_count: 'many', third_party_upgradable_count: 2 }, os: undefined, software: 2, pending: 2 },
  ])('splits and totals pending patches: %s', ({ fields, os, software, pending }) => {
    expect(map(fields).extension).toMatchObject({ pendingOsPatches: os, pendingSoftwarePatches: software, pendingPatches: pending });
  });
  it.each([[true, 'Xcitium Client Security'], [false, undefined], [null, undefined], ['yes', undefined]])
    ('names the security client only when is_ces_installed is %s', (installed, expected) => {
      const extension = map({ is_ces_installed: installed }).extension;
      expect(extension?.antivirusProduct).toBe(expected);
      expect(extension?.antivirusStatus).toBeUndefined();
    });
  it('never derives antivirus health from the undocumented status codes', () => {
    const extension = map({ is_ces_installed: true, securityClientStatus: 2, active_components: { AV: 1 } }).extension;
    expect(extension?.antivirusStatus).toBeUndefined();
    expect(extension?.systemInfo).toMatchObject({ securityClientStatusRaw: 2, activeComponentsRaw: { AV: 1 } });
  });
  it('maps reported memory usage alongside total capacity', () => {
    expect(map({ ram: { total: 8192, usage_mb: 2572, usage_percent: 31.4 } }).extension)
      .toMatchObject({ ramGb: 8, memoryUsedGb: 2.51, memoryUsagePercent: 31.4 });
  });
  it.each(['bad', -1, Infinity, null, {}])('drops an invalid used-memory reading: %s', value => {
    const extension = map({ ram: { total: 8192, usage_mb: value, usage_percent: 50 } }).extension;
    expect(extension?.memoryUsedGb).toBeUndefined();
    expect(extension).toMatchObject({ ramGb: 8, memoryUsagePercent: 50 });
  });
  it.each(['bad', -1, 101, null, {}])('drops an invalid memory-usage percentage: %s', value => {
    const extension = map({ ram: { total: 8192, usage_mb: 1024, usage_percent: value } }).extension;
    expect(extension?.memoryUsagePercent).toBeUndefined();
    expect(extension).toMatchObject({ ramGb: 8, memoryUsedGb: 1 });
  });
  it('retains undocumented codes and extra inventory as raw system info', () => {
    expect(map({ patches_status: 2, third_party_patch_status: 1, securityClientStatus: 2, ccs_version: ' 12.6.0 ',
      cpu: { total: 8, frequency: 2600 }, formfactor: 1, added_at: 1700000000, is_edr_installed: true, is_edr_available: false,
      active_components: { AG: 1, AV: 2, FW: 0, CO: 3, EDR: 1, EXDR: 0, MDR: 0 } }).extension?.systemInfo).toEqual({
      patchesStatusRaw: 2, thirdPartyPatchStatusRaw: 1, securityClientStatusRaw: 2, ccsVersion: '12.6.0',
      cpuFrequencyMhz: 2600, formFactorRaw: 1, enrolledAt: '2023-11-14T22:13:20.000Z',
      edrInstalled: true, edrAvailable: false,
      activeComponentsRaw: { AG: 1, AV: 2, FW: 0, CO: 3, EDR: 1, EXDR: 0, MDR: 0 },
    });
  });
  it('omits system info entirely when the device reports none of those fields', () => {
    expect(map({}).extension?.systemInfo).toBeUndefined();
  });
  it('keeps only the keys the device actually reported and drops malformed codes', () => {
    expect(map({ patches_status: 'two', third_party_patch_status: 1, securityClientStatus: [], ccs_version: '  ',
      formfactor: null, added_at: Infinity, active_components: 'AG=1', cpu: { frequency: 0 } }).extension?.systemInfo)
      .toEqual({ thirdPartyPatchStatusRaw: 1 });
  });
  it('drops a malformed component value without losing its siblings', () => {
    expect(map({ active_components: { AG: 1, AV: 'bad' } }).extension?.systemInfo)
      .toEqual({ activeComponentsRaw: { AG: 1 } });
  });
  it('drops the whole component map when a key is not a plain component name', () => {
    expect(map({ active_components: { AG: 1, '<script>bad</script>': 2 } }).extension?.systemInfo).toBeUndefined();
  });
});

describe('Xcitium inventory normalization', () => {
  it('keeps owner identity separate from signed-in user and avoids inventing hardware', () => {
    const result = mapXcitiumDevice({ id: 1, name: 'TEST-PC', company: { id: 2 }, owner: { email: 'owner@example.test' } }, 'integration');
    expect(result.extension?.currentUser).toBeUndefined();
    expect(result.metadata?.owner).toEqual({ email: 'owner@example.test' });
    expect(result.assetType).toBe('unknown');
    expect(result.agentStatus).toBe('unknown');
    expect(result.serialNumber).toBeUndefined();
  });
  it('maps documented booleans and Unix timestamps', () => {
    const result = mapXcitiumDevice({ id: 1, name: 'TEST-SERVER', company: { id: 2 },
      is_online: false, was_active_at: 1700000000, os_version: 'Windows Server 2022' }, 'integration');
    expect(result).toMatchObject({ lifecycleState: 'offline', assetType: 'server', agentStatus: 'offline',
      externalDeviceId: '1', externalScopeId: '2', lastSeenAt: '2023-11-14T22:13:20.000Z' });
  });
  it('only maps explicit deletion to a deleted lifecycle', () => {
    expect(mapXcitiumDevice({ id: 1, name: 'Gone', company: { id: 2 }, is_deleted: true }, 'i').lifecycleState).toBe('deleted');
  });
});

const context = { tenantId: 'tenant', integrationId: 'integration' };
const observation = { id: 'same-id', companyId: '1', product: 'rmm', status: 'active', severity: 'major', occurredAt: '2026-11-24T15:00:00Z', message: 'Synthetic alert' };
describe('Xcitium internal alert adapter (no live transport)', () => {
  it.each(['rmm', 'edr', 'itdr'])('maps explicit %s resolutions and closures to the shared reset event', product => {
    for (const status of ['resolved', 'closed']) {
      const result = mapXcitiumAlertObservation({ ...observation, product, status }, context);
      expect(result).toMatchObject({ ...context, provider: 'xcitium', kind: 'reset', sourceType: product });
    }
  });
  it('keeps active, acknowledged and closed events on the same stable identity', () => {
    const events = ['active', 'acknowledged', 'closed'].map(status => mapXcitiumAlertObservation({ ...observation, status }, context));
    expect(events.map(e => e.kind)).toEqual(['triggered', 'acknowledged', 'reset']);
    expect(new Set(events.map(e => e.externalAlertId)).size).toBe(1);
  });
  it('separates product and company alert IDs, including delimiter characters', () => {
    const events = ['rmm', 'edr', 'itdr'].flatMap(product => ['1', '2', '1:2'].map(companyId => mapXcitiumAlertObservation({ ...observation, product, companyId }, context)));
    expect(new Set(events.map(e => e.externalAlertId)).size).toBe(9);
  });
  it('accepts ITDR identity alerts without inventing a device', () => {
    expect(mapXcitiumAlertObservation({ ...observation, product: 'itdr' }, context).externalDeviceId).toBeUndefined();
  });
  it.each(['expired', 'missing', 'unknown', 'false', ''])('does not interpret %s as resolution', status => {
    expect(() => mapXcitiumAlertObservation({ ...observation, status }, context)).toThrow();
  });
  it('rejects a partial batch before exposing any resets', () => {
    expect(() => mapXcitiumAlertBatch({ complete: false, observations: [{ ...observation, status: 'closed' }] }, context)).toThrow('Incomplete');
  });
  it('rejects a malformed event before returning the batch', () => {
    expect(() => mapXcitiumAlertBatch({ complete: true, observations: [{ ...observation, status: 'closed' }, { ...observation, occurredAt: 'invalid' }] }, context)).toThrow();
  });
  it('never synthesizes closure from an empty response', () => {
    expect(mapXcitiumAlertBatch({ complete: true, observations: [] }, context)).toEqual([]);
  });
});

describe('Xcitium OS labels', () => {
  const base = { id: 1, name: 'SYNTHETIC-PC', company: { id: 1 } };
  it('uses the readable name for display and server classification, keeping the build separately', () => {
    const device = { ...base, os_name: 'Microsoft Windows Server 2022 Standard (x64)', os_version: '10.0.20348' };
    expect(getXcitiumOsName(device)).toBe(device.os_name);
    const snapshot = mapXcitiumDevice(device, 'integration');
    expect(snapshot.assetType).toBe('server');
    expect(snapshot.extension).toMatchObject({ osType: device.os_name, osVersion: '10.0.20348' });
  });
  it('does not present a numeric build as an OS name', () => {
    expect(getXcitiumOsName({ ...base, os_version: '10.0.19045' })).toBeUndefined();
    expect(getXcitiumOsName({ ...base, os_version: 'Windows 10' })).toBe('Windows 10');
  });
});

describe('Xcitium reboot and security status mapping', () => {
  const device = deviceSchema.parse({ id: 1, name: 'SYNTHETIC-PC', company: { id: 2 }, is_online: true, is_ces_installed: true });
  const now = Date.parse('2026-12-08T00:00:00Z');
  const summary = { id: 1, uuid: 'abcdef12-abcd-4bcd-8bcd-abcdef123456', osType: 3, rebootRequired: true,
    lastRebootAt: '2026-12-07T00:00:00.000Z', lastRebootReason: 'Synthetic restart' };
  const security: XcitiumSecurityStatus = { antivirusInstalled: true, antivirus: 'active', firewall: 'not_installed', containment: 'active',
    malware: 'none_detected', virusDb: 'complete', lastScanState: 'complete', lastScanAt: '2026-12-06T00:00:00.000Z' };

  it('maps last reboot, derived uptime and every security field', () => {
    expect(mapXcitiumDevice(device, 'integration', { summary, security }, now).extension).toMatchObject({
      lastRebootAt: '2026-12-07T00:00:00.000Z', uptimeSeconds: 86400, antivirusStatus: 'active', antivirusProduct: 'Xcitium Client Security',
      systemInfo: { rebootRequired: true, lastRebootReason: 'Synthetic restart', antivirusState: 'active', firewallStatus: 'not_installed',
        containmentStatus: 'active', malwareStatus: 'none_detected', virusDbState: 'complete', lastScanState: 'complete',
        lastScanAt: '2026-12-06T00:00:00.000Z' },
    });
  });
  it('keeps the last reboot but reports no uptime for an offline or unknown device', () => {
    for (const is_online of [false, undefined]) {
      const extension = mapXcitiumDevice({ ...device, is_online }, 'integration', { summary }, now).extension;
      expect(extension).toMatchObject({ lastRebootAt: '2026-12-07T00:00:00.000Z' });
      expect(extension?.uptimeSeconds).toBeUndefined();
    }
  });
  it('never reports negative uptime for a reboot timestamp ahead of the clock', () => {
    expect(mapXcitiumDevice(device, 'integration', { summary: { ...summary, lastRebootAt: '2026-12-09T00:00:00.000Z' } }, now).extension?.uptimeSeconds).toBe(0);
  });
  it('leaves every health field unset when nothing was read', () => {
    const extension = mapXcitiumDevice(device, 'integration', {}, now).extension;
    expect(extension).toMatchObject({ lastRebootAt: undefined, uptimeSeconds: undefined, antivirusStatus: undefined });
    expect(extension?.systemInfo).toBeUndefined();
    expect(mapXcitiumDevice(device, 'integration', { summary: { id: 1, uuid: summary.uuid, osType: 3 } }, now).extension)
      .toMatchObject({ lastRebootAt: undefined, uptimeSeconds: undefined, systemInfo: undefined });
  });
  it.each([
    [{ antivirus: 'active' }, 'active'],
    [{ antivirus: 'error' }, 'at_risk'],
    [{ antivirus: 'not_active' }, 'at_risk'],
    [{ antivirus: 'not_installed' }, 'unknown'],
    [{ antivirus: 'sandbox_with_baseline' }, 'unknown'],
    [{ antivirus: 'unknown' }, 'unknown'],
    [{ antivirus: 'active', antivirusInstalled: false }, 'unknown'],
    [{ antivirus: 'not_active', antivirusInstalled: undefined }, 'at_risk'],
  ] as const)('maps antivirus %s to %s', (fields, expected) => {
    expect(xcitiumAntivirusStatus({ ...security, ...fields })).toBe(expected);
  });
  it('carries stored values forward only for the reads that failed', () => {
    const stored = { last_reboot_at: '2026-12-01T00:00:00Z', antivirus_status: 'at_risk',
      system_info: { rebootRequired: false, lastRebootReason: 'Old', malwareStatus: 'requires_attention', firewallStatus: 'error', unrelated: 1 } };
    const rebootFailed = mapXcitiumDevice(device, 'integration', { security }, now);
    carryForwardXcitiumHealth(rebootFailed, stored, { summary: true, security: false }, true, now);
    expect(rebootFailed.extension).toMatchObject({ lastRebootAt: '2026-12-01T00:00:00.000Z', uptimeSeconds: 7 * 86400, antivirusStatus: 'active',
      systemInfo: { rebootRequired: false, lastRebootReason: 'Old', malwareStatus: 'none_detected', firewallStatus: 'not_installed' } });
    const securityFailed = mapXcitiumDevice(device, 'integration', { summary }, now);
    carryForwardXcitiumHealth(securityFailed, stored, { summary: false, security: true }, true, now);
    expect(securityFailed.extension).toMatchObject({ lastRebootAt: '2026-12-07T00:00:00.000Z', antivirusStatus: 'at_risk',
      systemInfo: { rebootRequired: true, malwareStatus: 'requires_attention', firewallStatus: 'error' } });
    expect(securityFailed.extension?.systemInfo).not.toHaveProperty('unrelated');
  });
  it.each([{}, { last_reboot_at: null, antivirus_status: null, system_info: 'not json' }, { system_info: [1] }])
    ('carries an empty stored row forward as unset: %s', stored => {
      const snapshot = mapXcitiumDevice(device, 'integration', {}, now);
      carryForwardXcitiumHealth(snapshot, stored, { summary: true, security: true }, true, now);
      expect(snapshot.extension).toMatchObject({ lastRebootAt: undefined, uptimeSeconds: undefined, antivirusStatus: undefined, systemInfo: undefined });
    });
});
