import { evaluateFeatureFlag } from '@alga-psa/core/features';
import { resolveCapabilityBootstrap, type CapabilityBootstrap } from '@/lib/capability/bootstrap';

export const ASSET_CHECKOUT_FEATURE_FLAG = 'asset-checkout' as const;
export const ALGA_PAY_FEATURE_FLAG = 'alga-pay' as const;
export const MARKETPLACE_CORE_FEATURE_FLAG = 'marketplace-core' as const;
export const MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG = 'marketplace-subscriptions' as const;

/**
 * Combines the capability bootstrap with server-evaluated rollout flags passed to
 * `PostHogProvider initialFeatureFlags` in the root layout.
 *
 * Kept separate from `resolveCapabilityBootstrap` so capability bootstrap's exact
 * key set stays unchanged while `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT`,
 * `FEATURE_FLAG_TENANTS__ALGA_PAY`, `FEATURE_FLAG_TENANTS__MARKETPLACE_CORE`,
 * `FEATURE_FLAG_TENANTS__MARKETPLACE_SUBSCRIPTIONS`,
 * and server PostHog tenant targeting take effect on first paint without
 * rebuilding the client bundle.
 */
export async function resolveRootFeatureFlagBootstrap(
  tenantId: string | null,
): Promise<CapabilityBootstrap> {
  if (!tenantId) {
    return resolveCapabilityBootstrap(null);
  }

  const [capabilityFlags, assetCheckout, algaPay, marketplaceCore, marketplaceSubscriptions] = await Promise.all([
    resolveCapabilityBootstrap(tenantId),
    evaluateFeatureFlag(ASSET_CHECKOUT_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${ASSET_CHECKOUT_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
    evaluateFeatureFlag(ALGA_PAY_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${ALGA_PAY_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
    evaluateFeatureFlag(MARKETPLACE_CORE_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${MARKETPLACE_CORE_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
    evaluateFeatureFlag(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { tenantId }).catch((error) => {
      console.error(`feature flag bootstrap: ${MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG} unavailable`, error);
      return { status: 'unavailable' as const, enabled: false };
    }),
  ]);

  const bootstrapped: CapabilityBootstrap = { ...capabilityFlags };
  if (assetCheckout.status === 'evaluated') {
    bootstrapped[ASSET_CHECKOUT_FEATURE_FLAG] = assetCheckout.enabled;
  }
  if (algaPay.status === 'evaluated') {
    bootstrapped[ALGA_PAY_FEATURE_FLAG] = algaPay.enabled;
  }
  if (marketplaceCore.status === 'evaluated') {
    bootstrapped[MARKETPLACE_CORE_FEATURE_FLAG] = marketplaceCore.enabled;
  }
  if (marketplaceSubscriptions.status === 'evaluated') {
    bootstrapped[MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG] = marketplaceSubscriptions.enabled;
  }

  return bootstrapped;
}
