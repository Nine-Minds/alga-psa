import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  integrationId: 'integration',
  listMonitorStates: vi.fn(), getMonitorTriggerDetail: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: (table: string) => {
    const query: any = { where: () => query, whereIn: () => query, select: async () => h.tables[table] ?? [] };
    return query;
  } }),
}));
vi.mock('../../../../lib/integrations/xcitium/service', () => ({
  buildXcitiumClient: async () => ({ knex: {}, integration: { integration_id: h.integrationId },
    client: { listMonitorStates: h.listMonitorStates, getMonitorTriggerDetail: h.getMonitorTriggerDetail } }),
}));

import {
  buildXcitiumMonitorSnapshot, xcitiumAlertFetcher, xcitiumMonitorAlertId, type XcitiumMonitoredDevice,
} from '../../../../lib/integrations/xcitium/alerts/reconciliationFetcher';

const scope = { tenantId: 'tenant', integrationId: 'integration' };
const now = new Date('2026-12-09T00:00:00Z');
const device = (deviceId: number, mapped = true): XcitiumMonitoredDevice => ({ deviceId, companyId: '3', name: `PC-${deviceId}`, mapped });
const monitor = (monitorId: number, status: string, lastHitAt: number | null = 1796770785) =>
  ({ monitorId, name: `Monitor ${monitorId} name`, status, lastHitAt, lastUpdatedAt: lastHitAt });

describe('Xcitium monitor snapshot', () => {
  it('turns an ON monitor into a triggered alert with a stable identity', () => {
    const { events, heldExternalAlertIds } = buildXcitiumMonitorSnapshot({ ...scope, now, localActive: [],
      reads: [{ device: device(969), monitors: [monitor(74, 'ON')], details: new Map([[74, 'RAM Monitor : usage is 24%']]) }] });
    expect(heldExternalAlertIds).toEqual([]);
    expect(events).toEqual([expect.objectContaining({
      provider: 'xcitium', kind: 'triggered', externalAlertId: 'monitor:969:74', externalDeviceId: '969',
      externalOrganizationId: '3', conditionIdentity: 'monitor:74', alertClass: 'Monitor 74 name', activityType: 'monitor',
      severity: 'moderate', message: 'RAM Monitor : usage is 24%', details: 'RAM Monitor : usage is 24%', deviceName: 'PC-969',
      occurredAt: '2026-12-08T22:59:45.000Z',
    })]);
  });

  it('reports nothing for OFF monitors, so the stale pass can resolve their alerts', () => {
    const snapshot = buildXcitiumMonitorSnapshot({ ...scope, now,
      reads: [{ device: device(969), monitors: [monitor(74, 'OFF')] }],
      localActive: [{ externalAlertId: 'monitor:969:74', externalDeviceId: '969' }] });
    expect(snapshot).toEqual({ events: [], heldExternalAlertIds: [] });
  });

  it('holds an unrecognised state as neither a trigger nor a recovery', () => {
    const snapshot = buildXcitiumMonitorSnapshot({ ...scope, now, localActive: [],
      reads: [{ device: device(969), monitors: [monitor(74, 'PAUSED')] }] });
    expect(snapshot).toEqual({ events: [], heldExternalAlertIds: ['monitor:969:74'] });
  });

  it('holds open alerts of devices that failed to read or whose company is unmapped', () => {
    const snapshot = buildXcitiumMonitorSnapshot({ ...scope, now,
      reads: [{ device: device(1), monitors: null }, { device: device(2, false), monitors: null },
        { device: device(3), monitors: [] }],
      localActive: [
        { externalAlertId: 'monitor:1:74', externalDeviceId: '1' },
        { externalAlertId: 'monitor:2:74', externalDeviceId: '2' },
        { externalAlertId: 'monitor:3:74', externalDeviceId: '3' },
        { externalAlertId: 'monitor:4:74', externalDeviceId: '4' },
      ] });
    // Device 3 was read and has no such monitor; device 4 is no longer imported.
    expect(snapshot.heldExternalAlertIds.sort()).toEqual(['monitor:1:74', 'monitor:2:74']);
  });

  it('falls back to the current time and generic names when the vendor omits them', () => {
    const [event] = buildXcitiumMonitorSnapshot({ ...scope, now, localActive: [],
      reads: [{ device: { ...device(5), name: null }, monitors: [{ monitorId: 9, name: ' ', status: 'ON', lastHitAt: null, lastUpdatedAt: null }] }] }).events;
    expect(event).toMatchObject({ alertClass: 'Monitor 9', message: 'Monitor 9 triggered', deviceName: null, details: null, occurredAt: now.toISOString() });
  });
});

describe('Xcitium alert fetcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.integrationId = 'integration';
    h.tables = {
      rmm_organization_mappings: [{ external_organization_id: '3', client_id: 'client' }, { external_organization_id: '8', client_id: null }],
      tenant_external_entity_mappings: [
        { external_entity_id: '969', external_realm_id: '3', alga_entity_id: 'asset-969' },
        { external_entity_id: '970', external_realm_id: '3', alga_entity_id: 'asset-970' },
        { external_entity_id: '800', external_realm_id: '8', alga_entity_id: 'asset-800' },
        { external_entity_id: 'not-a-number', external_realm_id: '3', alga_entity_id: 'asset-x' },
      ],
      assets: [{ asset_id: 'asset-969', name: 'MGMT' }, { asset_id: 'asset-970', name: 'LAPTOP' }],
      rmm_alerts: [],
    };
    h.getMonitorTriggerDetail.mockResolvedValue('RAM Monitor : usage is 24%');
  });

  it('reads only imported devices of mapped companies and describes new alerts once', async () => {
    h.listMonitorStates.mockImplementation(async (id: number) => id === 969 ? [monitor(74, 'ON'), monitor(75, 'OFF')] : []);
    const snapshot = await xcitiumAlertFetcher.fetchActiveAlertSnapshot!(scope);
    expect(h.listMonitorStates.mock.calls.map(call => call[0]).sort()).toEqual([969, 970]);
    expect(h.getMonitorTriggerDetail).toHaveBeenCalledTimes(1);
    expect(h.getMonitorTriggerDetail).toHaveBeenCalledWith(969, 74);
    expect(snapshot.events).toEqual([expect.objectContaining({
      externalAlertId: xcitiumMonitorAlertId(969, 74), deviceName: 'MGMT', details: 'RAM Monitor : usage is 24%' })]);
    expect(await xcitiumAlertFetcher.fetchActiveAlerts(scope)).toHaveLength(1);
  });

  it('does not re-read the description of an alert that is already open', async () => {
    h.tables.rmm_alerts = [{ external_alert_id: 'monitor:969:74', external_device_id: '969' }];
    h.listMonitorStates.mockImplementation(async (id: number) => id === 969 ? [monitor(74, 'ON')] : []);
    const snapshot = await xcitiumAlertFetcher.fetchActiveAlertSnapshot!(scope);
    expect(h.getMonitorTriggerDetail).not.toHaveBeenCalled();
    expect(snapshot.events).toHaveLength(1);
  });

  it('keeps a device’s open alerts when only that device fails', async () => {
    h.tables.rmm_alerts = [{ external_alert_id: 'monitor:970:74', external_device_id: '970' },
      { external_alert_id: 'monitor:800:74', external_device_id: '800' }];
    h.listMonitorStates.mockImplementation(async (id: number) => { if (id === 970) throw new Error('timeout'); return []; });
    const snapshot = await xcitiumAlertFetcher.fetchActiveAlertSnapshot!(scope);
    expect(snapshot.events).toEqual([]);
    expect(snapshot.heldExternalAlertIds.sort()).toEqual(['monitor:800:74', 'monitor:970:74']);
  });

  it('still raises the alert when its description cannot be read', async () => {
    h.listMonitorStates.mockImplementation(async (id: number) => id === 969 ? [monitor(74, 'ON')] : []);
    h.getMonitorTriggerDetail.mockRejectedValue(new Error('unavailable'));
    const snapshot = await xcitiumAlertFetcher.fetchActiveAlertSnapshot!(scope);
    expect(snapshot.events).toEqual([expect.objectContaining({ externalAlertId: 'monitor:969:74', details: null, message: 'Monitor 74 name triggered' })]);
  });

  it('fails the cycle instead of resolving anything when no device can be read', async () => {
    h.listMonitorStates.mockRejectedValue(new Error('401'));
    await expect(xcitiumAlertFetcher.fetchActiveAlertSnapshot!(scope)).rejects.toThrow('Unable to read Xcitium monitor data');
  });

  it('returns an empty snapshot when nothing is imported', async () => {
    h.tables.tenant_external_entity_mappings = [];
    expect(await xcitiumAlertFetcher.fetchActiveAlertSnapshot!(scope)).toEqual({ events: [], heldExternalAlertIds: [] });
    expect(h.listMonitorStates).not.toHaveBeenCalled();
  });

  it('refuses to run for a different integration than the configured one', async () => {
    h.integrationId = 'another';
    await expect(xcitiumAlertFetcher.fetchActiveAlertSnapshot!(scope)).rejects.toThrow('Xcitium integration changed');
  });
});
