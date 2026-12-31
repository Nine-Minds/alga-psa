import type { NormalizedRmmExternalDeviceSnapshot } from '@alga-psa/shared/rmm/contracts';
import type { RmmStorageInfo } from '@alga-psa/types';
import type { XcitiumDevice, XcitiumDeviceSummary, XcitiumSecurityStatus } from './contracts';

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

/** Derived like the Level mapper: only an online device has a running uptime. */
const uptimeSince = (lastRebootAt: string | undefined, online: boolean, now: number): number | undefined => {
  const since = lastRebootAt ? Date.parse(lastRebootAt) : NaN;
  return online && Number.isFinite(since) ? Math.max(0, Math.floor((now - since) / 1000)) : undefined;
};

/** In the vocabulary the asset screens read: 'active' is healthy, 'at_risk' is
 * flagged. Not installed, sandbox and conflicting reports stay 'unknown'.
 */
export function xcitiumAntivirusStatus(security: XcitiumSecurityStatus | undefined): string | undefined {
  if (!security) return undefined;
  if (security.antivirusInstalled === false) return 'unknown';
  if (security.antivirus === 'active') return 'active';
  if (security.antivirus === 'error' || security.antivirus === 'not_active') return 'at_risk';
  return 'unknown';
}

const REBOOT_INFO_KEYS = ['rebootRequired', 'lastRebootReason'] as const;
const SECURITY_INFO_KEYS = ['antivirusState', 'firewallStatus', 'containmentStatus', 'malwareStatus',
  'virusDbState', 'lastScanState', 'lastScanAt'] as const;

export interface XcitiumDeviceHealth { summary?: XcitiumDeviceSummary; security?: XcitiumSecurityStatus }

export function mapXcitiumDevice(device: XcitiumDevice, integrationId: string, health: XcitiumDeviceHealth = {}, now = Date.now()): NormalizedRmmExternalDeviceSnapshot {
  const { summary, security } = health;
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
  retain('rebootRequired', summary?.rebootRequired);
  retain('lastRebootReason', summary?.lastRebootReason);
  if (security) {
    retain('antivirusState', security.antivirus);
    retain('firewallStatus', security.firewall);
    retain('containmentStatus', security.containment);
    retain('malwareStatus', security.malware);
    retain('virusDbState', security.virusDb);
    retain('lastScanState', security.lastScanState);
    retain('lastScanAt', security.lastScanAt);
  }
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
      lastRebootAt: summary?.lastRebootAt,
      uptimeSeconds: uptimeSince(summary?.lastRebootAt, device.is_online === true, now),
      // Health comes from the v2 code tables only; the v1 securityClientStatus
      // and active_components codes stay undocumented and uninterpreted.
      antivirusStatus: xcitiumAntivirusStatus(security),
      antivirusProduct: device.is_ces_installed === true ? 'Xcitium Client Security' : undefined,
      systemInfo: Object.keys(systemInfo).length > 0 ? systemInfo : undefined },
    // The owner is an enrollment identity, not the current signed-in user.
    // Preserve only selected fields, never raw payloads containing mdm_token.
    metadata: { owner: device.owner ?? null, uuid: device.uuid ?? null },
  };
}

export interface XcitiumStoredHealth {
  last_reboot_at?: Date | string | null;
  antivirus_status?: string | null;
  system_info?: unknown;
}

/** Shared ingestion writes these columns unconditionally, so a failed v2 read
 * carries the stored values forward instead of clearing them.
 */
export function carryForwardXcitiumHealth(snapshot: NormalizedRmmExternalDeviceSnapshot, stored: XcitiumStoredHealth,
  failed: { summary: boolean; security: boolean }, online: boolean, now = Date.now()): void {
  const extension = snapshot.extension ??= {};
  let info: unknown = stored.system_info;
  if (typeof info === 'string') { try { info = JSON.parse(info); } catch { info = undefined; } }
  const storedInfo = info && typeof info === 'object' && !Array.isArray(info) ? info as Record<string, unknown> : {};
  const systemInfo: Record<string, unknown> = { ...extension.systemInfo };
  const keep = (keys: readonly string[]) => keys.forEach(key => {
    if (storedInfo[key] !== undefined) systemInfo[key] = storedInfo[key];
  });
  if (failed.summary) {
    const lastReboot = stored.last_reboot_at ? new Date(stored.last_reboot_at) : undefined;
    extension.lastRebootAt = lastReboot && Number.isFinite(lastReboot.getTime()) ? lastReboot.toISOString() : undefined;
    extension.uptimeSeconds = uptimeSince(extension.lastRebootAt ?? undefined, online, now);
    keep(REBOOT_INFO_KEYS);
  }
  if (failed.security) {
    extension.antivirusStatus = stored.antivirus_status ?? undefined;
    keep(SECURITY_INFO_KEYS);
  }
  extension.systemInfo = Object.keys(systemInfo).length > 0 ? systemInfo : undefined;
}
