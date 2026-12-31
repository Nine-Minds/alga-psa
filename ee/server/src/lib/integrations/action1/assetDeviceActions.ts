import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import type { RmmAssetDeviceActions, RmmAssetDeviceRef, RmmRemoteConnectionType } from '@alga-psa/integrations/lib/rmm/assetDeviceActions';
import { Action1Error, action1BaseUrlOverride } from './contracts';
import { buildAction1Client, refreshAction1Endpoint, ACTION1_PROVIDER } from './service';

/** Action1 remote desktop is browser-based and Windows-only; the shared
 * Remote Desktop slot is the same one Datto and Xcitium use. */
const REMOTE_DESKTOP: RmmRemoteConnectionType = 'splashtop';
const SESSION_TIMEOUT_MS = 30_000;
const SESSION_POLL_MS = 2_000;

/**
 * Resolves the stored, tenant-scoped identity from local state only: opening
 * the Remote Access menu must not start a session or spend the API budget.
 */
async function resolveAction1Target(ref: RmmAssetDeviceRef) {
  const { knex, integration, settings, client } = await buildAction1Client(ref.tenant);
  if (!integration.is_active) throw new Action1Error('Test the Action1 connection before using device actions.');
  const db = tenantDb(knex, ref.tenant);
  const asset = await db.table('assets')
    .where({ asset_id: ref.assetId, rmm_provider: ACTION1_PROVIDER, rmm_device_id: ref.deviceId })
    .first('client_id', 'asset_type', 'name');
  const identity = await db.table('tenant_external_entity_mappings').where({
    integration_type: ACTION1_PROVIDER, alga_entity_type: 'asset',
    alga_entity_id: ref.assetId, external_entity_id: ref.deviceId,
  }).first('external_realm_id', 'metadata');
  if (!asset || !identity?.external_realm_id) {
    throw new Action1Error('Re-sync this endpoint to record its Action1 organization before using device actions.');
  }
  const mapping = await db.table('rmm_organization_mappings').where({
    integration_id: integration.integration_id, external_organization_id: identity.external_realm_id,
  }).first('mapping_id', 'client_id');
  if (!mapping?.client_id || mapping.client_id !== asset.client_id) {
    throw new Action1Error('The Action1 organization mapping no longer matches this asset’s client.');
  }
  const extensionTable = asset.asset_type === 'server' ? 'server_assets' : asset.asset_type === 'workstation' ? 'workstation_assets' : null;
  const extension = extensionTable
    ? await db.table(extensionTable).where({ asset_id: ref.assetId }).first('os_type', 'os_version')
    : null;
  const metadata = (identity.metadata && typeof identity.metadata === 'object' ? identity.metadata : {}) as Record<string, unknown>;
  return {
    client, settings, regionOrigin: client.regionOrigin,
    mappingId: mapping.mapping_id as string, clientId: mapping.client_id as string,
    organizationId: String(identity.external_realm_id),
    // The name Action1 last reported, which a local rename does not change.
    deviceName: typeof metadata.deviceName === 'string' && metadata.deviceName ? metadata.deviceName : null,
    // Windows-only, decided from what the last sync stored, never from a call.
    isWindows: /windows/i.test(`${extension?.os_type ?? ''} ${extension?.os_version ?? ''}`),
  };
}

/**
 * Opened in the technician's browser, so only an https Action1 URL is passed
 * on. The URL itself is never stored or logged. A deployment that sets
 * ACTION1_API_BASE_URL (the emulator override, server environment only) also
 * accepts that origin; with the variable unset nothing but https action1.com
 * is ever opened.
 */
export function validateAction1RemoteUrl(value: string | null | undefined): string {
  const override = action1BaseUrlOverride();
  try {
    const url = new URL(String(value ?? '').trim());
    const action1Host = url.protocol === 'https:'
      && (url.hostname === 'action1.com' || url.hostname.endsWith('.action1.com'));
    if (url.username || url.password || !(action1Host || (override !== null && url.origin === override))) {
      throw new Error('invalid');
    }
    return url.toString();
  } catch {
    throw new Action1Error('Action1 returned a remote session link Alga will not open.');
  }
}

/** The link format Action1's own connectors generate: the endpoint list of one
 * organization, filtered to this endpoint. */
export function action1ConsoleDeepLink(regionOrigin: string, organizationId: string, endpointName: string): string {
  const query = new URLSearchParams({ limit: '20', from: '0', org: organizationId, filter: endpointName });
  return `${regionOrigin}/console/endpoints?${query.toString()}`;
}

export const action1AssetDeviceActions: RmmAssetDeviceActions = {
  async refresh(ref) {
    const target = await resolveAction1Target(ref);
    await refreshAction1Endpoint(ref.tenant, {
      mappingId: target.mappingId, organizationId: target.organizationId,
      endpointId: ref.deviceId, assetId: ref.assetId, clientId: target.clientId,
    });
  },

  async remoteControlTypes(ref) {
    try {
      const target = await resolveAction1Target(ref);
      // Action1 states Mac and Linux endpoints are not supported.
      return target.isWindows ? [REMOTE_DESKTOP] : [];
    } catch {
      return [];
    }
  },

  async remoteControlUrl(ref, connectionType) {
    if (connectionType !== REMOTE_DESKTOP) return null;
    const target = await resolveAction1Target(ref);
    if (!target.isWindows) throw new Action1Error('Action1 remote desktop supports Windows endpoints only.');
    // Action1's audit trail records the API credential, not the technician, so
    // the launch is attributed here. The session URL is deliberately absent.
    logger.info('[Action1] remote desktop requested', {
      tenant: ref.tenant, assetId: ref.assetId, endpointId: ref.deviceId,
      organizationId: target.organizationId, actorUserId: ref.actorUserId ?? null,
    });
    const deepLink = () => action1ConsoleDeepLink(target.regionOrigin, target.organizationId, target.deviceName ?? ref.assetName);
    if (target.settings.consoleDeepLinkFallback) return deepLink();
    try {
      const started = await target.client.startRemoteSession(target.organizationId, ref.deviceId);
      let session = started;
      const deadline = Date.now() + SESSION_TIMEOUT_MS;
      // "use GET …/remote-sessions/{sessionId} again until connected = yes".
      while (!session.connected && Date.now() < deadline) {
        if (!started.id) break;
        await new Promise<void>(resolve => { setTimeout(resolve, SESSION_POLL_MS); });
        session = await target.client.getRemoteSession(target.organizationId, ref.deviceId, started.id);
      }
      if (!session.connected || !session.remote_session) {
        // The agent may simply never answer — asleep, offline since the last
        // sync, or held back by ETP. A technician who has waited out the poll
        // budget is sent to the endpoint in the console rather than to a
        // generic failure: the same landing place as a refusal.
        logger.warn('[Action1] remote session did not connect; returning the console link', {
          tenant: ref.tenant, assetId: ref.assetId, endpointId: ref.deviceId,
          organizationId: target.organizationId, sessionStarted: Boolean(started.id),
        });
        return deepLink();
      }
      return validateAction1RemoteUrl(session.remote_session);
    } catch (error) {
      // Endpoint Takeover Prevention lists remote-session initiation as
      // protected, and the credential's role may not hold remote_connect. Both
      // surface as a refusal, where the console link still gets the technician
      // to the endpoint.
      if (error instanceof Action1Error && (error.status === 401 || error.status === 403)) return deepLink();
      throw error;
    }
  },

  async reboot() {
    // The v3 automation call exists, but ETP requires it to be signed with a
    // human admin's key, which Alga does not hold. See the PRD's phase 4.
    throw new Action1Error('Reboot is not supported by the Action1 integration.');
  },
};
