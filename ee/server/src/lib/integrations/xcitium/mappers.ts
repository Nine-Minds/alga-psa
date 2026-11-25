import type { NormalizedRmmExternalDeviceSnapshot } from '@alga-psa/shared/rmm/contracts';
import type { XcitiumDevice } from './contracts';

export function mapXcitiumDevice(device: XcitiumDevice, integrationId: string): NormalizedRmmExternalDeviceSnapshot {
  const os = device.os_version ?? '';
  const lastSeen = device.was_active_at ? new Date(device.was_active_at * 1000) : null;
  return {
    provider: 'xcitium', integrationId, externalDeviceId: String(device.id), externalScopeId: String(device.company.id),
    displayName: device.name,
    lifecycleState: device.is_deleted ? 'deleted' : device.is_online === false ? 'offline' : 'active',
    assetType: /windows.*server/i.test(os) ? 'server' : /windows|mac\s?os/i.test(os) ? 'workstation' : 'unknown',
    agentStatus: device.is_online === true ? 'online' : device.is_online === false ? 'offline' : 'unknown',
    lastSeenAt: lastSeen && Number.isFinite(lastSeen.getTime()) ? lastSeen.toISOString() : undefined,
    extension: { model: device.model, osVersion: device.os_version, agentVersion: device.agent_version,
      pendingPatches: device.patches_available_count },
    // The owner is an enrollment identity, not the current signed-in user.
    // Preserve only selected fields, never raw payloads containing mdm_token.
    metadata: { owner: device.owner ?? null, uuid: device.uuid ?? null },
  };
}
