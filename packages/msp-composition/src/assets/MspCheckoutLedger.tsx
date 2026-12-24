'use client';

import FeatureFlagPageWrapper from '@alga-psa/ui/components/feature-flags/FeatureFlagPageWrapper';
import { CheckoutLedger } from '@alga-psa/assets/components/checkouts/CheckoutLedger';
import { MspAssetCrossFeatureProvider } from './MspAssetCrossFeatureProvider';

/**
 * Assets → Checkouts: the checkout ledger with filters and CSV export (F068 / F069, S38).
 *
 * Behind the `asset-checkout` flag (off by default). With the flag off the placeholder renders and the ledger is
 * never mounted, so no ledger action is called and no ledger data reaches the page. The flag is read through
 * `useFeatureFlag`, the same source as the sidebar entry, so `NEXT_PUBLIC_FORCE_FEATURE_FLAGS` and tenant
 * targeting apply to both alike.
 */
export function MspCheckoutLedger() {
  return (
    <FeatureFlagPageWrapper featureFlag="asset-checkout">
      <MspAssetCrossFeatureProvider><CheckoutLedger /></MspAssetCrossFeatureProvider>
    </FeatureFlagPageWrapper>
  );
}
