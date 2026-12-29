'use client';

import React from 'react';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/marketplaceFlag';
import PriceBooksTab from '@/components/settings/billing/PriceBooksTab';
import BillingSettings from '@alga-psa/billing/components/settings/billing/BillingSettings';

export default function BillingSettingsBody(): React.JSX.Element {
  const marketplaceFlag = useFeatureFlag(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { defaultValue: false });
  const marketplaceSubscriptionsEnabled =
    typeof marketplaceFlag === 'boolean'
      ? marketplaceFlag
      : !marketplaceFlag?.loading && !marketplaceFlag?.error && Boolean(marketplaceFlag?.enabled);
  return <BillingSettings priceBooksTab={<PriceBooksTab marketplaceSubscriptionsEnabled={marketplaceSubscriptionsEnabled} />} />;
}
