import { describe, expect, it } from 'vitest';
import { mapXcitiumDevice, getXcitiumOsName } from '../../../../lib/integrations/xcitium/mappers';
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
      logged_in_user: null, last_logged_at: null, was_active_at: null, os_type: null, os_name: null, os_version: null, model: null });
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
    expect(snapshot.extension?.cpuCores).toBeUndefined();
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
