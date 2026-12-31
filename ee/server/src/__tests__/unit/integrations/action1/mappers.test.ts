import { describe, expect, it } from 'vitest';
import { action1EndpointSchema } from '../../../../lib/integrations/action1/contracts';
import {
  action1AssetType, isAction1WindowsEndpoint, mapAction1Endpoint, parseAction1RamGb, parseAction1Timestamp,
} from '../../../../lib/integrations/action1/mappers';

const parse = (raw: Record<string, unknown>) => action1EndpointSchema.parse({ id: 'endpoint-1', ...raw });

const full = parse({
  name: 'SYNTHETIC-PC', device_name: 'synthetic-pc.test', organization_id: 'org-1', serial: 'SYNTH-SERIAL',
  manufacturer: 'Synthetic Devices', OS: 'Windows 11 Pro', platform: 'Windows', architecture: 'x64',
  address: '10.0.1.20', MAC: '00:11:22:33:44:55', user: 'TEST\\robin', last_seen: '2026-12-01_09-30-00',
  last_boot_time: '2026-11-28_22-15-10', status: 'Connected', reboot_required: 'No', agent_version: '2.4.1',
  CPU_name: 'Synthetic CPU 3.2GHz', RAM: '16Gb', disk: '954Gb SSD',
  missing_updates: { critical: 2, other: 5 }, vulnerabilities: { critical: 1, other: 4 },
  custom: [{ name: 'Site', value: 'HQ' }],
});

describe('mapAction1Endpoint', () => {
  it('maps the documented endpoint fields onto the shared snapshot', () => {
    expect(mapAction1Endpoint(full, 'integration-1', { organizationId: 'org-1', includePatchCounts: true })).toMatchObject({
      provider: 'action1', integrationId: 'integration-1', externalDeviceId: 'endpoint-1', externalScopeId: 'org-1',
      displayName: 'SYNTHETIC-PC', serialNumber: 'SYNTH-SERIAL', assetType: 'workstation',
      agentStatus: 'online', lifecycleState: 'active', lastSeenAt: '2026-12-01T09:30:00.000Z',
      extension: {
        manufacturer: 'Synthetic Devices', osType: 'Windows', osVersion: 'Windows 11 Pro',
        lanIp: '10.0.1.20', currentUser: 'TEST\\robin',
        lastRebootAt: '2026-11-28T22:15:10.000Z', agentVersion: '2.4.1', cpuModel: 'Synthetic CPU 3.2GHz',
        ramGb: 16, pendingPatches: 7,
      },
    });
  });
  it('keeps the OS family and the OS build in separate columns', () => {
    const snapshot = mapAction1Endpoint(parse({ OS: 'Ubuntu 24.04 LTS', platform: 'Linux' }), 'integration-1');
    expect(snapshot.extension).toMatchObject({ osType: 'Linux', osVersion: 'Ubuntu 24.04 LTS' });
    const platformOnly = mapAction1Endpoint(parse({ OS: 'Windows 11 Pro' }), 'integration-1');
    expect(platformOnly.extension).toMatchObject({ osType: 'Windows 11 Pro', osVersion: 'Windows 11 Pro' });
  });
  it('falls back to device_name and then the id for a display name', () => {
    expect(mapAction1Endpoint(parse({ device_name: 'synthetic-pc.test' }), 'integration-1').displayName).toBe('synthetic-pc.test');
    expect(mapAction1Endpoint(parse({}), 'integration-1').displayName).toBe('endpoint-1');
  });
  it('stores only the documented systemInfo fields, never the raw payload', () => {
    const snapshot = mapAction1Endpoint(full, 'integration-1', { organizationId: 'org-1', includePatchCounts: true });
    expect(Object.keys(snapshot.extension!.systemInfo!).sort())
      .toEqual(['architecture', 'custom', 'disk', 'mac', 'rebootRequired', 'vulnerabilities']);
    expect(snapshot.extension!.diskUsage).toBeUndefined();
    expect(snapshot.extension!.model).toBeUndefined();
  });
  it('writes no patch or vulnerability counts when they were not requested', () => {
    const snapshot = mapAction1Endpoint(full, 'integration-1', { organizationId: 'org-1', includePatchCounts: false });
    expect(snapshot.extension!.pendingPatches).toBeUndefined();
    expect(snapshot.extension!.systemInfo!.vulnerabilities).toBeUndefined();
  });
  it('takes the organization from the endpoint when the caller does not supply one', () => {
    expect(mapAction1Endpoint(full, 'integration-1').externalScopeId).toBe('org-1');
  });
  it('never reports a device as deleted', () => {
    for (const status of ['Connected', 'Disconnected', 'Pending Uninstall', 'Something else']) {
      expect(mapAction1Endpoint(parse({ status }), 'integration-1').lifecycleState).not.toBe('deleted');
    }
  });
});

describe('Action1 asset type', () => {
  it.each([
    ['Windows Server 2022 Standard', 'server'],
    ['Windows 11 Pro', 'workstation'],
    ['macOS Sequoia 15.2', 'workstation'],
    ['Ubuntu 24.04 LTS', 'unknown'],
    ['', 'unknown'],
  ])('classifies %s as %s', (OS, expected) => {
    expect(action1AssetType(parse({ OS }))).toBe(expected);
  });
  it('uses the platform when the OS string is absent', () => {
    expect(action1AssetType(parse({ platform: 'Windows' }))).toBe('workstation');
    expect(action1AssetType(parse({ platform: 'Linux' }))).toBe('unknown');
  });
  it.each([['Windows 11 Pro', true], ['Windows Server 2022', true], ['macOS Sequoia', false], ['Ubuntu 24.04', false]])(
    'reports %s as a Windows endpoint: %s', (OS, expected) => {
      expect(isAction1WindowsEndpoint(parse({ OS }))).toBe(expected);
    });
});

describe('Action1 status mapping', () => {
  it.each([
    ['Connected', 'online', 'active'],
    ['Disconnected', 'offline', 'offline'],
    ['Pending Uninstall', 'offline', 'offline'],
    ['Unrecognized', 'unknown', 'active'],
  ])('maps %s to %s/%s', (status, agentStatus, lifecycleState) => {
    expect(mapAction1Endpoint(parse({ status }), 'integration-1')).toMatchObject({ agentStatus, lifecycleState });
  });
});

describe('Action1 summary strings', () => {
  it.each([['16Gb', 16], ['15.8 GB', 15.8], ['8192Mb', 8], ['1Tb', 1024], ['16 GiB', 16], ['16,5Gb', 16.5]])(
    'parses RAM %s to %s GB', (value, expected) => {
      expect(parseAction1RamGb(value)).toBe(expected);
    });
  it.each([undefined, null, '', 'unknown', 'plenty', '0Gb'])('leaves ramGb unset for %s', value => {
    expect(parseAction1RamGb(value as string | null | undefined)).toBeUndefined();
    expect(mapAction1Endpoint(parse({ RAM: value ?? undefined }), 'integration-1').extension!.ramGb).toBeUndefined();
  });
  it('keeps the disk summary verbatim rather than inventing storage rows', () => {
    const snapshot = mapAction1Endpoint(parse({ disk: '954Gb SSD' }), 'integration-1');
    expect(snapshot.extension!.systemInfo).toMatchObject({ disk: '954Gb SSD' });
    expect(snapshot.extension!.diskUsage).toBeUndefined();
  });
});

describe('Action1 timestamps', () => {
  it('reads the documented YYYY-MM-DD_HH-mm-ss format as UTC', () => {
    expect(parseAction1Timestamp('2026-12-01_09-30-00')).toBe('2026-12-01T09:30:00.000Z');
  });
  it.each([undefined, '', 'not a date', '0000-00-00_00-00-00'])('returns nothing for %s', value => {
    expect(parseAction1Timestamp(value)).toBeUndefined();
  });
  it('accepts an ISO timestamp if Action1 ever sends one', () => {
    expect(parseAction1Timestamp('2026-12-01T09:30:00Z')).toBe('2026-12-01T09:30:00.000Z');
  });
});
