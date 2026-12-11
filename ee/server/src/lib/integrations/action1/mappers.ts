import type { NormalizedRmmExternalDeviceSnapshot, NormalizedRmmDeviceType } from '@alga-psa/shared/rmm/contracts';
import type { RmmAgentStatus } from '@alga-psa/types';
import type { Action1Endpoint } from './contracts';

/**
 * Action1 reports hardware as human summary strings ("16Gb", "954Gb SSD") and
 * has no model field, so assets are thinner than NinjaOne or Datto assets. The
 * summaries that cannot be parsed are kept verbatim in systemInfo instead of
 * being guessed into typed columns.
 */

/** Documented format is `YYYY-MM-DD_HH-mm-ss`. The timezone is not stated;
 * UTC is the assumption recorded in docs/integrations/action1.md. */
export function parseAction1Timestamp(value: string | null | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})[_ T](\d{2})[-:](\d{2})[-:](\d{2})/.exec(raw);
  const iso = match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z` : raw;
  const parsed = new Date(iso);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
}

/** "16Gb", "15.8 GB", "8192 Mb", "1Tb" → gigabytes. Unparseable strings leave
 * ramGb unset rather than writing a wrong number. */
export function parseAction1RamGb(value: string | null | undefined): number | undefined {
  const match = /(\d+(?:[.,]\d+)?)\s*(t|g|m|k)?i?b?\b/i.exec(value?.trim() ?? '');
  if (!match) return undefined;
  const amount = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const scale = { t: 1024, g: 1, m: 1 / 1024, k: 1 / (1024 * 1024) }[match[2]?.toLowerCase() ?? 'g'] ?? 1;
  const gb = Math.round(amount * scale * 100) / 100;
  return gb > 0 && gb < 1024 * 1024 ? gb : undefined;
}

export function action1AssetType(endpoint: Action1Endpoint): NormalizedRmmDeviceType {
  const os = `${endpoint.OS ?? ''} ${endpoint.platform ?? ''}`.trim();
  if (/server/i.test(os)) return 'server';
  if (/windows|mac\s?os|macos|darwin|os\s?x/i.test(os)) return 'workstation';
  // Linux endpoints are only reported as a platform string, which does not say
  // whether the machine is a server or a workstation.
  return 'unknown';
}

export function isAction1WindowsEndpoint(endpoint: Pick<Action1Endpoint, 'OS' | 'platform'>): boolean {
  return /windows/i.test(`${endpoint.OS ?? ''} ${endpoint.platform ?? ''}`);
}

function action1Status(status: string | undefined): { agentStatus: RmmAgentStatus; lifecycleState: 'active' | 'offline' } {
  const normalized = status?.trim().toLowerCase();
  if (normalized === 'connected') return { agentStatus: 'online', lifecycleState: 'active' };
  // Disconnected and Pending Uninstall are both "not reachable". Absence from a
  // listing is never a deletion, so no snapshot is ever marked deleted here.
  if (normalized === 'disconnected' || normalized === 'pending uninstall') return { agentStatus: 'offline', lifecycleState: 'offline' };
  return { agentStatus: 'unknown', lifecycleState: 'active' };
}

export function mapAction1Endpoint(
  endpoint: Action1Endpoint,
  integrationId: string,
  options: { organizationId?: string; includePatchCounts?: boolean } = {},
): NormalizedRmmExternalDeviceSnapshot {
  const { agentStatus, lifecycleState } = action1Status(endpoint.status);
  const patchCounts = options.includePatchCounts && endpoint.missing_updates
    ? (endpoint.missing_updates.critical ?? 0) + (endpoint.missing_updates.other ?? 0)
    : undefined;
  // Only the fields the PRD lists; never the raw payload.
  const systemInfo: Record<string, unknown> = {};
  if (endpoint.MAC) systemInfo.mac = endpoint.MAC;
  if (endpoint.architecture) systemInfo.architecture = endpoint.architecture;
  if (endpoint.disk) systemInfo.disk = endpoint.disk;
  if (endpoint.reboot_required !== undefined) systemInfo.rebootRequired = endpoint.reboot_required;
  if (options.includePatchCounts && endpoint.vulnerabilities) systemInfo.vulnerabilities = endpoint.vulnerabilities;
  if (endpoint.custom?.length) systemInfo.custom = endpoint.custom;
  return {
    provider: 'action1',
    integrationId,
    externalDeviceId: endpoint.id,
    externalScopeId: options.organizationId ?? endpoint.organization_id ?? '',
    displayName: endpoint.name ?? endpoint.device_name ?? endpoint.id,
    serialNumber: endpoint.serial,
    assetType: action1AssetType(endpoint),
    agentStatus,
    lifecycleState,
    lastSeenAt: parseAction1Timestamp(endpoint.last_seen),
    extension: {
      manufacturer: endpoint.manufacturer,
      // `platform` is the family ("Windows"), `OS` the full build string, so
      // the two extension columns do not end up holding the same text.
      osType: endpoint.platform ?? endpoint.OS,
      osVersion: endpoint.OS ?? endpoint.platform,
      lanIp: endpoint.address,
      currentUser: endpoint.user,
      lastRebootAt: parseAction1Timestamp(endpoint.last_boot_time),
      agentVersion: endpoint.agent_version,
      cpuModel: endpoint.CPU_name,
      ramGb: parseAction1RamGb(endpoint.RAM),
      pendingPatches: patchCounts,
      systemInfo: Object.keys(systemInfo).length ? systemInfo : undefined,
    },
  };
}
