'use client';

import React from 'react';
import { FeatureUpgradeNotice } from '@alga-psa/ui/components/tier-gating/FeatureUpgradeNotice';
import BackNav from '@alga-psa/ui/components/BackNav';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { EntraIntegrationPage } from '@alga-psa/integrations/entra/components/entry';
import { FEATURE_MINIMUM_TIER, TIER_FEATURES } from '@alga-psa/types';
import { useTierFeature } from '@/context/TierContext';

/**
 * Tier gate for the Entra route. Access is edition + tier + RBAC and nothing
 * else — there is no UI feature flag on this surface, and no "disabled" 404:
 * a tenant below Pro sees the upgrade notice here and gets a 403 from
 * assertTierAccess on the API routes behind it.
 */
export default function EntraIntegrationRouteBody(): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const canUseEntraSync = useTierFeature(TIER_FEATURES.ENTRA_SYNC);
  const canUseCipp = useTierFeature(TIER_FEATURES.CIPP);

  const back = (
    <BackNav
      id="entra-back-to-integrations"
      href="/msp/settings/integrations?category=identity"
      backTo="integrations"
    />
  );

  if (canUseEntraSync) return <EntraIntegrationPage canUseCipp={canUseCipp} back={back} />;

  return (
    <SettingsPageFrame back={back} title={t('integrations.entra.summary.title')}>
      <FeatureUpgradeNotice
        featureName={t('integrations.entra.summary.title')}
        requiredTier={FEATURE_MINIMUM_TIER[TIER_FEATURES.ENTRA_SYNC]}
      />
    </SettingsPageFrame>
  );
}
