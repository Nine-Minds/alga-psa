'use server';

/**
 * Asset-page RMM actions: cached vitals plus single-device refresh, reboot,
 * script and remote-control commands. Lives here rather than in the assets
 * package because feature packages may not import each other; the asset page
 * receives these through AssetCrossFeatureContext from the composition layer.
 * Per-provider work is resolved via assetDeviceActions (Tactical in CE, the
 * NinjaOne and Datto seams in EE).
 */

import { withAuth, hasPermission } from '@alga-psa/auth';
import type { RmmRemoteConnectionType } from '../../lib/rmm/assetDeviceActions';
import { isSafeRemoteSessionUrl, parseRmmConnectionType } from '../../lib/rmm/connectionTypes';
import {
  isOperationClosed,
  loadAssetRmmData,
  OPERATION_CLOSED_MESSAGE,
  providerLabel,
  requireAssetPermission,
  resolveDevice,
} from '../../lib/rmm/assetRmmApi';
import type { RmmCachedData } from '@alga-psa/types';

export interface RmmCommandResult {
  success: boolean;
  message: string;
  jobId?: string;
}

/**
 * Datto commands and Xcitium/Datto/Action1 remote sessions allow remote
 * execution, so they need the dedicated RMM permission on top of asset update.
 * Other providers keep their existing asset-update gate.
 */
const EXECUTE_COMMAND_DENIED_MESSAGE = 'Permission denied: Cannot execute RMM commands';

/**
 * Datto adapters throw DattoActionError for messages written for the operator;
 * anything else (knex, secret provider, axios) can carry internals, so it is
 * replaced by the generic text instead of being returned. Matched by name to
 * keep the Datto module out of this file's static imports.
 */
function dattoSafeMessage(error: unknown): string | null {
  const e = error as { name?: string; message?: string } | null;
  return e?.name === 'DattoActionError' && e.message ? e.message : null;
}

async function canExecuteCommands(user: unknown, provider: string | null | undefined): Promise<boolean> {
  if (provider !== 'datto' && provider !== 'xcitium' && provider !== 'action1') return true;
  return hasPermission(user as any, 'rmm', 'execute_command');
}

export const getAssetRmmData = withAuth(async (user, { tenant }, assetId: string): Promise<RmmCachedData | null> => {
  await requireAssetPermission(user, 'read');
  return (await loadAssetRmmData(user, tenant, assetId))?.data ?? null;
});

/** Pulls the device from its provider, then returns the refreshed cached data. */
export const refreshAssetRmmData = withAuth(async (user, { tenant }, assetId: string): Promise<RmmCachedData | null> => {
  await requireAssetPermission(user, 'update');
  if (await isOperationClosed(user, tenant, 'rmm_refresh')) throw new Error(OPERATION_CLOSED_MESSAGE);
  const { ref, actions } = await resolveDevice(user, tenant, assetId);
  await actions.refresh(ref);
  return getAssetRmmData(assetId);
});

export const triggerRmmReboot = withAuth(async (user, { tenant }, assetId: string): Promise<RmmCommandResult> => {
  await requireAssetPermission(user, 'update');
  if (await isOperationClosed(user, tenant, 'rmm_command')) return { success: false, message: OPERATION_CLOSED_MESSAGE };
  const { asset, ref, actions } = await resolveDevice(user, tenant, assetId);
  if (!(await canExecuteCommands(user, asset.rmm_provider))) {
    return { success: false, message: EXECUTE_COMMAND_DENIED_MESSAGE };
  }
  try {
    await actions.reboot(ref);
    return { success: true, message: `Reboot command sent to ${asset.name}` };
  } catch (error) {
    console.warn('RMM reboot command failed:', error);
    return {
      success: false,
      message: (asset.rmm_provider === 'datto'
        ? dattoSafeMessage(error)
        : error instanceof Error && error.message ? error.message : null)
        ?? 'Unable to send reboot command. Confirm the device is online and remote actions are enabled.',
    };
  }
});

export const triggerRmmScript = withAuth(async (user, { tenant }, assetId: string, scriptId: string): Promise<RmmCommandResult> => {
  await requireAssetPermission(user, 'update');
  if (await isOperationClosed(user, tenant, 'rmm_command')) return { success: false, message: OPERATION_CLOSED_MESSAGE };
  const { asset, ref, actions } = await resolveDevice(user, tenant, assetId);
  if (!(await canExecuteCommands(user, asset.rmm_provider))) {
    return { success: false, message: EXECUTE_COMMAND_DENIED_MESSAGE };
  }
  if (!actions.runScript) {
    return { success: false, message: `Scripts are not supported for ${providerLabel(asset.rmm_provider)} assets` };
  }
  try {
    const result = await actions.runScript(ref, scriptId);
    return { success: true, jobId: result.jobId, message: `Script queued for execution on ${asset.name}` };
  } catch (error) {
    console.warn('RMM script execution failed:', error);
    return {
      success: false,
      message: (asset.rmm_provider === 'datto' ? dattoSafeMessage(error) : null)
        ?? 'Unable to run script. Confirm the device is online and the script is available.',
    };
  }
});

export const getAssetRemoteControlTypes = withAuth(async (
  user,
  { tenant },
  assetId: string
): Promise<RmmRemoteConnectionType[]> => {
  await requireAssetPermission(user, 'read');
  if (await isOperationClosed(user, tenant, 'remote_access')) return [];
  if (!await hasPermission(user as any, 'asset', 'update')) return [];
  try {
    const { asset, ref, actions } = await resolveDevice(user, tenant, assetId);
    // Listing is gated like opening, so the UI never offers a button that will be refused.
    if (!(await canExecuteCommands(user, asset.rmm_provider))) return [];
    if (!actions.remoteControlTypes) return [];
    return await actions.remoteControlTypes(ref);
  } catch (error) {
    console.warn('Remote control types not available:', error);
    return [];
  }
});

export const getAssetRemoteControlUrl = withAuth(async (
  user,
  { tenant },
  assetId: string,
  connectionType: RmmRemoteConnectionType = 'splashtop'
): Promise<string | null> => {
  await requireAssetPermission(user, 'update');
  if (await isOperationClosed(user, tenant, 'remote_access')) throw new Error(OPERATION_CLOSED_MESSAGE);
  // Server actions are a client boundary too: accept any provider id, but only a well-formed one.
  const type = parseRmmConnectionType(connectionType);
  if (!type) throw new Error('Invalid remote control type');
  const { asset, ref, actions } = await resolveDevice(user, tenant, assetId);
  // A Web Remote session is at least as powerful as a reboot.
  if (!(await canExecuteCommands(user, asset.rmm_provider))) throw new Error(EXECUTE_COMMAND_DENIED_MESSAGE);
  if (!actions.remoteControlUrl) return null;
  let url: string | null;
  try {
    // The provider adapter may record who launched the session.
    url = await actions.remoteControlUrl({ ...ref, actorUserId: user.user_id }, type);
  } catch (error) {
    console.warn('Remote control link not available:', error);
    return null;
  }
  if (url === null || isSafeRemoteSessionUrl(url)) return url;
  // Provider URLs are opened in the user's browser; a script/data scheme there would run in our origin's tab.
  console.warn(`Refused unsafe ${asset.rmm_provider} remote control URL for type "${type}" on asset ${assetId}`);
  return null;
});
