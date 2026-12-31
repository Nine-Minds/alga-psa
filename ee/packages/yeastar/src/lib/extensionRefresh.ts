import logger from '@alga-psa/core/logger';
import { getYeastarSharedStore, yeastarKeyPrefix, type YeastarTokenStore } from './pbx/token';
import { YEASTAR_EXTENSION_REFRESH_INTERVAL_MS } from './providerState';

/**
 * The daily extension refresh is triggered by a webhook delivery, so the
 * trigger has to be claimed before the job is queued.
 *
 * `extensionsSyncedAt` only moves when a sync SUCCEEDS, and a monitored trunk
 * pushes four events for one call: were the stale map the only condition, a
 * PBX that has stopped answering — API application rotated or deleted, a
 * firewall change, credentials refused — would be asked for its extension list
 * on every delivery for as long as it keeps pushing, each one a `jobs` row and
 * a workflow that fails against the PBX. The claim is NOT handed back when the
 * job fails, so a broken PBX costs one failed refresh a day instead of
 * thousands of failed token attempts (which Yeastar answers by blocking the
 * caller's IP, taking recordings and click-to-call down with it).
 *
 * It also makes the healthy path single-flight: the deliveries that arrive
 * while the first refresh is still running do not each ask for their own sync.
 *
 * The underlying primitive is Redis `SET NX PX`, so one claim covers every app
 * replica and the worker; with no Redis it degrades to one claim per process,
 * which is still bounded.
 */
export function yeastarExtensionRefreshClaimKey(tenantId: string): string {
  return `${yeastarKeyPrefix()}yeastar:extension-refresh:${tenantId}`;
}

/** True when this caller now owns the refresh for the interval. */
export async function claimYeastarExtensionRefresh(
  tenantId: string,
  store?: YeastarTokenStore,
): Promise<boolean> {
  if (!tenantId) return false;
  try {
    const target = store ?? (await getYeastarSharedStore());
    return await target.acquireLock(
      yeastarExtensionRefreshClaimKey(tenantId),
      YEASTAR_EXTENSION_REFRESH_INTERVAL_MS,
    );
  } catch (error) {
    // Refuse rather than queue blind: a skipped opportunistic refresh costs a
    // day of staleness (and Test / Sync from PBX still refresh on demand),
    // while queueing per delivery is the hazard this guards.
    logger.warn('[Yeastar] Could not claim the extension refresh; skipping it for this delivery', {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Hands the claim back when the enqueue itself never reached the job runner. */
export async function releaseYeastarExtensionRefresh(
  tenantId: string,
  store?: YeastarTokenStore,
): Promise<void> {
  try {
    const target = store ?? (await getYeastarSharedStore());
    await target.releaseLock(yeastarExtensionRefreshClaimKey(tenantId));
  } catch (error) {
    // The claim expires on its own; losing the race only delays one refresh.
    logger.warn('[Yeastar] Could not release the extension refresh claim', {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
