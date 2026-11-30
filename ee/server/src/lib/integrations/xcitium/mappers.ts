import type { NormalizedRmmExternalDeviceSnapshot } from '@alga-psa/shared/rmm/contracts';
import type { RmmStorageInfo } from '@alga-psa/types';
import type { XcitiumDevice } from './contracts';

/** Current inventory separates the readable OS name from its numeric build version. */
export function getXcitiumOsName(device: XcitiumDevice): string | undefined {
  if (device.os_name?.trim()) return device.os_name.trim();
  const legacyName = device.os_version?.trim();
  return legacyName && /[a-z]/i.test(legacyName) ? legacyName : undefined;
}

export function mapXcitiumDevice(device: XcitiumDevice, integrationId: string): NormalizedRmmExternalDeviceSnapshot {
  const os = getXcitiumOsName(device) ?? '';
  const timestamp = device.was_active_at ?? device.last_logged_at;
  const lastSeen = timestamp === undefined ? null : new Date(timestamp * 1000);
  const diskUsage = device.disks?.flatMap((disk, index): RmmStorageInfo[] => {
    if (!disk.size || !Number.isFinite(disk.size) || disk.size < 0) return [];
    const entry: RmmStorageInfo = { name: disk.name ?? `Disk ${index + 1}`, total_gb: Math.round(disk.size / 1024 * 100) / 100 };
    if (disk.free !== undefined && Number.isFinite(disk.free) && disk.free >= 0) {
      const free = Math.min(disk.free, disk.size);
      entry.free_gb = Math.round(free / 1024 * 100) / 100;
      entry.utilization_percent = Math.round((disk.size - free) / disk.size * 1000) / 10;
    }
    return [entry];
  });
  return {
    provider: 'xcitium', integrationId, externalDeviceId: String(device.id), externalScopeId: String(device.company.id),
    displayName: device.name,
    serialNumber: device.hardware?.serial_number,
    lifecycleState: device.is_deleted ? 'deleted' : device.is_online === false ? 'offline' : 'active',
    assetType: /windows.*server/i.test(os) ? 'server'
      : /windows|mac\s?os/i.test(os) || (!os && (device.os_type === 3 || device.os_type === 4)) ? 'workstation' : 'unknown',
    agentStatus: device.is_online === true ? 'online' : device.is_online === false ? 'offline' : 'unknown',
    lastSeenAt: lastSeen && Number.isFinite(lastSeen.getTime()) ? lastSeen.toISOString() : undefined,
    extension: { model: device.hardware?.system_model ?? device.model, manufacturer: device.hardware?.system_manufacturer,
      cpuModel: device.hardware?.processor, ramGb: device.ram?.total ? Math.round(device.ram.total / 1024) : undefined,
      diskUsage, lanIp: device.net?.internal_ip_addresses?.[0], wanIp: device.net?.external_ip_addresses?.[0],
      currentUser: device.logged_in_user?.trim() || undefined,
      osType: os || undefined, osVersion: device.os_version, agentVersion: device.agent_version,
      pendingPatches: device.patches_available_count },
    // The owner is an enrollment identity, not the current signed-in user.
    // Preserve only selected fields, never raw payloads containing mdm_token.
    metadata: { owner: device.owner ?? null, uuid: device.uuid ?? null },
  };
}
