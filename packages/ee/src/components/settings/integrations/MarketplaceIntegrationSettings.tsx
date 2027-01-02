'use client';

/**
 * Marketplace Integration Settings - Community Edition Stub
 *
 * Inert placeholder for Community Edition builds. Marketplace & subscription
 * sync health is an Enterprise Edition (Pro) capability.
 */

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const MarketplaceIntegrationSettings: React.FC = () => {
  const { t } = useTranslation('msp/settings');

  return (
    <div className="py-empty text-center text-muted-foreground" id="marketplace-ce-placeholder">
      <p className="text-lg font-medium">
        {t('integrations.marketplace.proFeature.title', {
          defaultValue: 'Enterprise Edition feature',
        })}
      </p>
      <p className="mt-head text-sm">
        {t('integrations.marketplace.proFeature.description', {
          defaultValue:
            'Marketplace source sync health and subscription feeds require Alga PSA Pro.',
        })}
      </p>
    </div>
  );
};

export default MarketplaceIntegrationSettings;
