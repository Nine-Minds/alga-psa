import type { NormalizedRmmExternalDeviceSnapshot } from '@alga-psa/shared/rmm/contracts';
import type { RmmStorageInfo } from '@alga-psa/types';
import type { XcitiumDevice } from './contracts';

/** Current inventory separates the readable OS name from its numeric build version. */
export function getXcitiumOsName(device: XcitiumDevice): string | undefined {
  if (device.os_name?.trim()) return device.os_name.trim();
  const legacyName = device.os_version?.trim();
  return legacyName && /[a-z]/i.test(legacyName) ? legacyName : undefined;
}

/** Vendor counters are integers; 0 reads as "not reported", like ramGb. */
const positiveInt = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;

const nonNegativeNumber = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;

const isoFromUnixSeconds = (seconds: number | undefined): string | undefined => {
  if (seconds === undefined) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

export function mapXcitiumDevice(device: XcitiumDevice, integrationId: string): NormalizedRmmExternalDeviceSnapshot {
  const os = getXcitiumOsName(device) ?? '';
  const timestamp = device.was_active_at ?? device.last_logged_at;
  const memoryUsedMb = nonNegativeNumber(device.ram?.usage_mb);
  // patchSummary() totals the split counts, so the headline count is their sum.
  const pendingOsPatches = device.patches_available_count;
  const pendingSoftwarePatches = device.third_party_upgradable_count;
  const pendingPatches = pendingOsPatches === undefined && pendingSoftwarePatches === undefined
    ? undefined : (pendingOsPatches ?? 0) + (pendingSoftwarePatches ?? 0);
  // Undocumented codes and extra inventory stay in non-displayed system info.
  const systemInfo: Record<string, unknown> = {};
  const retain = (key: string, value: unknown) => { if (value !== undefined) systemInfo[key] = value; };
  retain('patchesStatusRaw', device.patches_status);
  retain('thirdPartyPatchStatusRaw', device.third_party_patch_status);
  retain('securityClientStatusRaw', device.securityClientStatus);
  retain('activeComponentsRaw', device.active_components);
  retain('ccsVersion', device.ccs_version);
  // cpu.total is CPU usage percent, not a core count: a live device reported 0
  // while the v2 summary showed totalUsage 0 with maxClockSpeed 2600. No
  // snapshot field holds CPU usage, so only the frequency is kept.
  retain('cpuFrequencyMhz', positiveInt(device.cpu?.frequency));
  retain('formFactorRaw', device.formfactor);
  retain('enrolledAt', isoFromUnixSeconds(device.added_at));
  retain('edrInstalled', device.is_edr_installed);
  retain('edrAvailable', device.is_edr_available);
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
    lastSeenAt: isoFromUnixSeconds(timestamp),
    extension: { model: device.hardware?.system_model ?? device.model, manufacturer: device.hardware?.system_manufacturer,
      cpuModel: device.hardware?.processor,
      ramGb: device.ram?.total ? Math.round(device.ram.total / 1024) : undefined,
      memoryUsagePercent: nonNegativeNumber(device.ram?.usage_percent),
      memoryUsedGb: memoryUsedMb === undefined ? undefined : Math.round(memoryUsedMb / 1024 * 100) / 100,
      diskUsage, lanIp: device.net?.internal_ip_addresses?.[0], wanIp: device.net?.external_ip_addresses?.[0],
      currentUser: device.logged_in_user?.trim() || undefined,
      osType: os || undefined, osVersion: device.os_version, agentVersion: device.agent_version,
      pendingPatches, pendingOsPatches, pendingSoftwarePatches,
      // The security client is documented, its status codes are not: name the
      // product only and leave antivirusStatus unset rather than guess health.
      antivirusProduct: device.is_ces_installed === true ? 'Xcitium Client Security' : undefined,
      systemInfo: Object.keys(systemInfo).length > 0 ? systemInfo : undefined },
    // The owner is an enrollment identity, not the current signed-in user.
    // Preserve only selected fields, never raw payloads containing mdm_token.
    metadata: { owner: device.owner ?? null, uuid: device.uuid ?? null },
  };
}
