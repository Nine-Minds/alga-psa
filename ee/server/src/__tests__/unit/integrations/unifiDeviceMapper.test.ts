import { describe, expect, it } from 'vitest';
import {
  classifyUniFiState,
  deriveDeviceKind,
  mapDeviceKindToNetworkType,
  mapUniFiDeviceToSnapshot,
  normalizeMac,
  observeUniFiDeviceState,
  resolveExternalDeviceId,
  severityForKind,
} from '../../../lib/integrations/unifi/mappers/deviceMapper';
import type { UniFiDevice } from '../../../lib/integrations/unifi/unifiApiClient';

function device(overrides: Partial<UniFiDevice> = {}): UniFiDevice {
  return {
    id: 'dev-1',
    macAddress: 'AA-BB-CC-DD-EE-FF',
    ipAddress: '10.0.0.2',
    name: 'Core Switch',
    model: 'USW-24-PoE',
    serialNumber: null,
    state: 'ONLINE',
    firmwareVersion: '7.0.1',
    firmwareUpdatable: false,
    features: ['switching'],
    uplinkDeviceId: 'gw-1',
    stateChangedAt: null,
    raw: {},
    ...overrides,
  } as UniFiDevice;
}

const requestedAt = new Date('2026-12-20T12:00:00Z');

describe('unifi device mapper', () => {
  it('normalizes MACs to lowercase colon-separated, rejecting malformed input', () => {
    expect(normalizeMac('AA-BB-CC-DD-EE-FF')).toBe('aa:bb:cc:dd:ee:ff');
    expect(normalizeMac('aabb.ccdd.eeff')).toBe('aa:bb:cc:dd:ee:ff');
    expect(normalizeMac('nope')).toBeNull();
    expect(normalizeMac(null)).toBeNull();
  });

  it('classifies states', () => {
    expect(classifyUniFiState('ONLINE')).toBe('online');
    expect(classifyUniFiState('offline')).toBe('offline');
    expect(classifyUniFiState('UPDATING')).toBe('transitional');
    expect(classifyUniFiState('PENDING_ADOPTION')).toBe('not_adopted');
    expect(classifyUniFiState('SOMETHING_NEW')).toBe('unknown');
    expect(classifyUniFiState(undefined)).toBe('unknown');
  });

  it('derives kind, network type and severity', () => {
    expect(deriveDeviceKind({ model: 'UDM-Pro', features: [] })).toBe('gateway');
    expect(deriveDeviceKind({ model: 'USW-Lite-8', features: ['switching'] })).toBe('switch');
    expect(deriveDeviceKind({ model: 'U6-Pro', features: ['accessPoint'] })).toBe('access_point');
    expect(deriveDeviceKind({ model: 'UP-Sense', features: [] })).toBeNull();
    expect(mapDeviceKindToNetworkType('gateway', 'UDM-Pro')).toBe('firewall');
    expect(mapDeviceKindToNetworkType('switch', 'USW-24')).toBe('switch');
    expect(severityForKind('gateway')).toBe('critical');
    expect(severityForKind('switch')).toBe('major');
    expect(severityForKind('access_point')).toBe('moderate');
  });

  it('falls back to the normalized MAC when the device has no id', () => {
    expect(resolveExternalDeviceId({ id: null, macAddress: 'AA-BB-CC-DD-EE-FF' })).toBe('aa:bb:cc:dd:ee:ff');
    expect(resolveExternalDeviceId({ id: 'x', macAddress: null })).toBe('x');
  });

  it('maps an online switch into a network_device snapshot', () => {
    const snap = mapUniFiDeviceToSnapshot({ integrationId: 'int-1', device: device(), scopeKey: 'h:s', requestedAt, siteName: 'HQ' })!;
    expect(snap.assetType).toBe('network_device');
    expect(snap.externalDeviceId).toBe('dev-1');
    expect(snap.externalScopeId).toBe('h:s');
    expect(snap.lifecycleState).toBe('active');
    expect(snap.extension?.networkDevice).toMatchObject({ deviceType: 'switch', managementIp: '10.0.0.2', firmwareVersion: '7.0.1' });
    expect(snap.assetTag).toBe('unifi:dev-1');
  });

  it('marks offline devices offline and skips pending-adoption and unsupported hardware', () => {
    const off = mapUniFiDeviceToSnapshot({ integrationId: 'i', device: device({ state: 'OFFLINE' }), scopeKey: 'h:s', requestedAt })!;
    expect(off.lifecycleState).toBe('offline');
    expect(off.agentStatus).toBe('offline');
    expect(mapUniFiDeviceToSnapshot({ integrationId: 'i', device: device({ state: 'PENDING_ADOPTION' }), scopeKey: 'h:s', requestedAt })).toBeNull();
    expect(mapUniFiDeviceToSnapshot({ integrationId: 'i', device: device({ model: 'UP-Sense', features: [] }), scopeKey: 'h:s', requestedAt })).toBeNull();
    expect(mapUniFiDeviceToSnapshot({ integrationId: 'i', device: device({ id: null, macAddress: null }), scopeKey: 'h:s', requestedAt })).toBeNull();
  });

  describe('last-seen evidence', () => {
    const now = requestedAt.toISOString();
    const changed = '2026-12-19T08:00:00.000Z';
    const seen = '2026-12-20T09:30:00.000Z';
    const observe = (fields: Partial<UniFiDevice>) => observeUniFiDeviceState(device(fields), requestedAt);
    // Unzoned, impossible and post-request times are all untrustworthy.
    const invalidTimes = ['2026-12-20T09:30:00', '2026-02-30T00:00:00Z', '2026-12-20T12:00:01Z', ''];

    it('takes the provider time for an OFFLINE reading', () => {
      expect(observe({ state: 'OFFLINE', lastSeenAt: '2026-12-20T10:30:00+01:00', stateChangedAt: changed }))
        .toMatchObject({ agentStatus: 'offline', lastSeenAt: seen, connectivityObservedAt: changed });
    });

    it('still reports an OFFLINE sighting when the state-change time is invalid', () => {
      expect(observe({ state: 'OFFLINE', lastSeenAt: seen, stateChangedAt: 'nonsense' }))
        .toMatchObject({ lastSeenAt: seen, connectivityObservedAt: null });
    });

    it('never substitutes poll or state-change time for an OFFLINE reading', () => {
      for (const lastSeenAt of [null, undefined, ...invalidTimes]) {
        expect(observe({ state: 'OFFLINE', lastSeenAt }).lastSeenAt).toBeNull();
        expect(observe({ state: 'OFFLINE', lastSeenAt, stateChangedAt: changed }).lastSeenAt).toBeNull();
      }
    });

    it('takes the provider time for an ONLINE reading and lets it raise the evidence clock', () => {
      expect(observe({ lastSeenAt: seen, stateChangedAt: changed }))
        .toMatchObject({ lastSeenAt: seen, connectivityObservedAt: seen });
      expect(observe({ lastSeenAt: seen })).toMatchObject({ lastSeenAt: seen, connectivityObservedAt: now });
    });

    it('uses request start for an ONLINE reading without a last-seen time', () => {
      expect(observe({})).toMatchObject({ lastSeenAt: now, connectivityObservedAt: now });
      expect(observe({ stateChangedAt: changed }))
        .toMatchObject({ lastSeenAt: now, connectivityObservedAt: changed });
      expect(observe({ stateChangedAt: 'nonsense' }))
        .toMatchObject({ lastSeenAt: now, connectivityObservedAt: null });
    });

    it('gives no sighting for an ONLINE reading whose last-seen time is invalid', () => {
      for (const lastSeenAt of invalidTimes) {
        expect(observe({ lastSeenAt }).lastSeenAt).toBeNull();
        expect(observe({ lastSeenAt, stateChangedAt: changed }))
          .toMatchObject({ lastSeenAt: null, connectivityObservedAt: changed });
      }
    });

    it('gives no sighting for a transitional or unknown state', () => {
      for (const state of ['UPDATING', 'SOMETHING_NEW']) {
        expect(observe({ state, lastSeenAt: seen, stateChangedAt: changed }))
          .toMatchObject({ agentStatus: null, lastSeenAt: null, connectivityObservedAt: null });
      }
    });
  });
});
