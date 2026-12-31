/**
 * Xcitium monitor alerts for the shared reconciliation cycle.
 *
 * Xcitium has no alert feed and no webhooks. Its v2 API reports, per device,
 * every assigned monitor with a current state of ON or OFF, so each cycle reads
 * the imported devices and returns the ON monitors as active alerts. The shared
 * stale pass resolves an alert once a later read shows its monitor OFF or gone.
 *
 * Nothing resolves on missing evidence: alerts of a device that could not be
 * read this cycle, or whose company is no longer mapped, are held open.
 */
import type {
  NormalizedRmmAlertEvent,
  RmmActiveAlertFetcher,
  RmmActiveAlertSnapshot,
} from '@alga-psa/shared/rmm/alerts';
import { tenantDb } from '@alga-psa/db';
import { XcitiumError } from '../contracts';
import { buildXcitiumClient } from '../service';
import type { XcitiumApiClient, XcitiumMonitorState } from '../xcitiumApiClient';

export const XCITIUM_PROVIDER = 'xcitium';
const READ_CONCURRENCY = 4;

export interface XcitiumMonitoredDevice {
  deviceId: number;
  companyId: string;
  name: string | null;
  /** False when the device's company has no Alga client: kept, never polled. */
  mapped: boolean;
}

export interface XcitiumDeviceMonitorRead {
  device: XcitiumMonitoredDevice;
  /** Null when the device could not be read this cycle. */
  monitors: XcitiumMonitorState[] | null;
  /** Vendor trigger descriptions by monitor id, where one was fetched. */
  details?: Map<number, string>;
}

export function xcitiumMonitorAlertId(deviceId: number, monitorId: number): string {
  return `monitor:${deviceId}:${monitorId}`;
}

const isoFromUnixSeconds = (seconds: number | null, fallback: Date): string => {
  const date = seconds ? new Date(seconds * 1000) : fallback;
  return Number.isFinite(date.getTime()) ? date.toISOString() : fallback.toISOString();
};

/**
 * Pure mapping from one cycle's reads to the snapshot. `localActive` is the
 * integration's currently open alerts, needed to hold the ones this cycle has
 * no evidence about.
 */
export function buildXcitiumMonitorSnapshot(input: {
  tenantId: string;
  integrationId: string;
  reads: XcitiumDeviceMonitorRead[];
  localActive: Array<{ externalAlertId: string; externalDeviceId: string | null }>;
  now: Date;
}): RmmActiveAlertSnapshot {
  const events: NormalizedRmmAlertEvent[] = [];
  const held = new Set<string>();
  const unread = new Set<string>();
  for (const { device, monitors, details } of input.reads) {
    if (!device.mapped || monitors === null) {
      unread.add(String(device.deviceId));
      continue;
    }
    for (const monitor of monitors) {
      const externalAlertId = xcitiumMonitorAlertId(device.deviceId, monitor.monitorId);
      if (monitor.status === 'OFF') continue;
      // An unrecognised state is neither a trigger nor a recovery.
      if (monitor.status !== 'ON') { held.add(externalAlertId); continue; }
      const monitorName = (monitor.name?.trim() || `Monitor ${monitor.monitorId}`).slice(0, 200);
      const detail = details?.get(monitor.monitorId) ?? null;
      events.push({
        tenantId: input.tenantId, integrationId: input.integrationId, provider: XCITIUM_PROVIDER, kind: 'triggered',
        externalAlertId, externalDeviceId: String(device.deviceId), externalOrganizationId: device.companyId,
        // The monitor name is the alert class: it heads the default ticket
        // title and lets a rule target one monitor.
        conditionIdentity: `monitor:${monitor.monitorId}`, alertClass: monitorName, activityType: 'monitor', sourceType: 'rmm',
        // The monitor log carries no severity; alert rules set the ticket priority.
        severity: 'moderate',
        message: detail ?? `${monitorName} triggered`,
        details: detail,
        deviceName: device.name?.trim() || null,
        occurredAt: isoFromUnixSeconds(monitor.lastHitAt ?? monitor.lastUpdatedAt, input.now),
        raw: { monitorId: monitor.monitorId, monitorName, status: monitor.status,
          lastHitTime: monitor.lastHitAt, lastUpdateTime: monitor.lastUpdatedAt },
      });
    }
  }
  for (const alert of input.localActive) {
    if (alert.externalDeviceId && unread.has(alert.externalDeviceId)) held.add(alert.externalAlertId);
  }
  return { events, heldExternalAlertIds: [...held] };
}

async function readDevices(
  client: Pick<XcitiumApiClient, 'listMonitorStates' | 'getMonitorTriggerDetail'>,
  devices: XcitiumMonitoredDevice[], knownAlertIds: Set<string>,
): Promise<XcitiumDeviceMonitorRead[]> {
  const reads: XcitiumDeviceMonitorRead[] = devices.map(device => ({ device, monitors: null }));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, devices.length) }, async () => {
    while (next < reads.length) {
      const read = reads[next++];
      if (!read.device.mapped) continue;
      try {
        read.monitors = await client.listMonitorStates(read.device.deviceId);
      } catch {
        continue;
      }
      // The description is ticket text: fetch it once, when the alert is new.
      for (const monitor of read.monitors) {
        if (monitor.status !== 'ON' || knownAlertIds.has(xcitiumMonitorAlertId(read.device.deviceId, monitor.monitorId))) continue;
        const detail = await client.getMonitorTriggerDetail(read.device.deviceId, monitor.monitorId).catch(() => null);
        if (detail) (read.details ??= new Map()).set(monitor.monitorId, detail);
      }
    }
  }));
  return reads;
}

async function fetchXcitiumMonitorSnapshot(
  { tenantId, integrationId }: { tenantId: string; integrationId: string },
): Promise<RmmActiveAlertSnapshot> {
  const { knex, integration, client } = await buildXcitiumClient(tenantId);
  if (integration.integration_id !== integrationId) throw new XcitiumError('Xcitium integration changed.');
  const db = tenantDb(knex, tenantId);
  const mappings: Array<{ external_organization_id: string; client_id: string | null }> = await db
    .table('rmm_organization_mappings').where({ integration_id: integrationId })
    .select('external_organization_id', 'client_id');
  const mappedCompanies = new Set(mappings.filter(row => row.client_id).map(row => String(row.external_organization_id)));
  const identities: Array<{ external_entity_id: string; external_realm_id: string | null; alga_entity_id: string }> = await db
    .table('tenant_external_entity_mappings').where({ integration_type: XCITIUM_PROVIDER, alga_entity_type: 'asset' })
    .select('external_entity_id', 'external_realm_id', 'alga_entity_id');
  const assetIds = identities.map(row => row.alga_entity_id);
  const assets: Array<{ asset_id: string; name: string | null }> = assetIds.length
    ? await db.table('assets').whereIn('asset_id', assetIds).select('asset_id', 'name') : [];
  const assetNames = new Map(assets.map(asset => [asset.asset_id, asset.name]));
  const devices: XcitiumMonitoredDevice[] = [];
  for (const identity of identities) {
    const deviceId = Number(identity.external_entity_id);
    if (!Number.isSafeInteger(deviceId) || deviceId <= 0) continue;
    const companyId = String(identity.external_realm_id ?? '');
    devices.push({ deviceId, companyId, name: assetNames.get(identity.alga_entity_id) ?? null,
      mapped: mappedCompanies.has(companyId) });
  }
  const localRows: Array<{ external_alert_id: string; external_device_id: string | null }> = await db.table('rmm_alerts')
    .where({ integration_id: integrationId }).whereIn('status', ['active', 'acknowledged', 'suppressed'])
    .select('external_alert_id', 'external_device_id');
  const localActive = localRows.map(row => ({ externalAlertId: row.external_alert_id, externalDeviceId: row.external_device_id }));

  const reads = await readDevices(client, devices, new Set(localActive.map(alert => alert.externalAlertId)));
  const attempted = reads.filter(read => read.device.mapped);
  // Every read failing is an outage or a dead token, not a quiet estate.
  if (attempted.length > 0 && attempted.every(read => read.monitors === null)) {
    throw new XcitiumError('Unable to read Xcitium monitor data for any imported device.');
  }
  return buildXcitiumMonitorSnapshot({ tenantId, integrationId, reads, localActive, now: new Date() });
}

export const xcitiumAlertFetcher: RmmActiveAlertFetcher = {
  async fetchActiveAlerts(args) {
    return (await fetchXcitiumMonitorSnapshot(args)).events;
  },
  fetchActiveAlertSnapshot: fetchXcitiumMonitorSnapshot,
};
