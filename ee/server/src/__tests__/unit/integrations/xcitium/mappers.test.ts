import { describe, expect, it } from 'vitest';
import { mapXcitiumDevice, getXcitiumOsName } from '../../../../lib/integrations/xcitium/mappers';
import { mapXcitiumAlertBatch, mapXcitiumAlertObservation } from '../../../../lib/integrations/xcitium/alertAdapter';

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
