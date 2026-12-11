import { evaluateFeatureFlag } from '@alga-psa/core/features';
import { resolveCapabilityBootstrap, type CapabilityBootstrap } from '@/lib/capability/bootstrap';

export const ASSET_CHECKOUT_FEATURE_FLAG = 'asset-checkout' as const;

/**
 * Combines the capability bootstrap with server-evaluated rollout flags passed to
 * `PostHogProvider initialFeatureFlags` in the root layout.
 *
 * Kept separate from `resolveCapabilityBootstrap` so capability bootstrap's exact
 * key set stays unchanged while `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT` and server
 * PostHog tenant targeting take effect on first paint without rebuilding the client bundle.
 */
export async function resolveRootFeatureFlagBootstrap(
  tenantId: string | null,
): Promise<CapabilityBootstrap> {
  if (!tenantId) {
    return resolveCapabilityBootstrap(null);
  }

  const [capabilityFlags, assetCheckout] = await Promise.all([
    resolveCapabilityBootstrap(tenantId),
    evaluateFeatureFlag(ASSET_CHECKOUT_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${ASSET_CHECKOUT_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
  ]);

  if (assetCheckout.status === 'evaluated') {
    return {
      ...capabilityFlags,
      [ASSET_CHECKOUT_FEATURE_FLAG]: assetCheckout.enabled,
    };
  }

  return capabilityFlags;
}
