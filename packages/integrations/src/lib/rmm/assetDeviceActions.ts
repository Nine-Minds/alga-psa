/**
 * Per-provider device actions behind the asset detail page (refresh, reboot,
 * script, remote control). The Tactical implementation is Community Edition;
 * NinjaOne and Datto arrive through guarded @enterprise imports the same way the
 * device-sync and alert-polling jobs resolve their EE strategies.
 */

import type { RmmRemoteConnectionType } from './connectionTypes';

export type { RmmRemoteConnectionType, KnownRmmRemoteConnectionType } from './connectionTypes';

export interface RmmAssetDeviceRef {
  tenant: string;
  assetId: string;
  deviceId: string;
  assetName: string;
  /** Who asked, when a user did. Providers whose own audit trail records the
   * API credential rather than the technician (Action1) attribute the launch
   * with this; a scheduled run leaves it unset. */
  actorUserId?: string | null;
}

export interface RmmAssetDeviceActions {
  /** Pull the single device from the provider and refresh its asset rows. */
  refresh(ref: RmmAssetDeviceRef): Promise<void>;
  /** Send an immediate reboot. Throws with a user-readable message on failure. */
  reboot(ref: RmmAssetDeviceRef): Promise<void>;
  runScript?(ref: RmmAssetDeviceRef, scriptId: string): Promise<{ jobId?: string }>;
  remoteControlTypes?(ref: RmmAssetDeviceRef): Promise<RmmRemoteConnectionType[]>;
  remoteControlUrl?(ref: RmmAssetDeviceRef, connectionType: RmmRemoteConnectionType): Promise<string | null>;
}

export async function resolveRmmAssetDeviceActions(
  provider: string | null | undefined
): Promise<RmmAssetDeviceActions | null> {
  switch (provider) {
    case 'tacticalrmm': {
      const mod = await import('./tacticalrmm/assetDeviceActions');
      return mod.tacticalRmmAssetDeviceActions;
    }
    case 'ninjaone': {
      try {
        // Real adapter in EE builds; the CE stub exports undefined.
        const mod = await import('@enterprise/lib/integrations/ninjaone/assetDeviceActions');
        return (mod.ninjaOneAssetDeviceActions as RmmAssetDeviceActions | undefined) ?? null;
      } catch {
        return null;
      }
    }
    case 'datto': {
      try {
        // Real adapter in EE builds; the CE stub exports undefined.
        const mod = await import('@enterprise/lib/integrations/datto/assetDeviceActions');
        return (mod.dattoRmmAssetDeviceActions as RmmAssetDeviceActions | undefined) ?? null;
      } catch {
        return null;
      }
    }
    case 'xcitium': {
      try {
        const mod = await import('@enterprise/lib/integrations/xcitium/assetDeviceActions');
        return (mod.xcitiumAssetDeviceActions as RmmAssetDeviceActions | undefined) ?? null;
      } catch {
        return null;
      }
    }
    case 'action1': {
      try {
        const mod = await import('@enterprise/lib/integrations/action1/assetDeviceActions');
        return (mod.action1AssetDeviceActions as RmmAssetDeviceActions | undefined) ?? null;
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}
