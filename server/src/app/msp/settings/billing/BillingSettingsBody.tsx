'use client';

import React from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/marketplaceFlag';
import PriceBooksTab from '@/components/settings/billing/PriceBooksTab';
import BillingSettings from '@alga-psa/billing/components/settings/billing/BillingSettings';

export default function BillingSettingsBody(): React.JSX.Element {
  const { t } = useTranslation('msp/settings');
  const marketplaceFlag = useFeatureFlag(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { defaultValue: false });
  const marketplaceSubscriptionsEnabled =
    typeof marketplaceFlag === 'boolean'
      ? marketplaceFlag
      : !marketplaceFlag?.loading && !marketplaceFlag?.error && Boolean(marketplaceFlag?.enabled);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('billing.title')}</CardTitle>
        <CardDescription>{t('billing.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        <BillingSettings priceBooksTab={<PriceBooksTab marketplaceSubscriptionsEnabled={marketplaceSubscriptionsEnabled} />} />
      </CardContent>
    </Card>
  );
}
