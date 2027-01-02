'use client';

/**
 * Salesbuildr Integration Settings - Community Edition Stub
 *
 * Placeholder for Community Edition builds. The Salesbuildr integration is
 * only available in Enterprise Edition.
 */

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const SalesbuildrIntegrationSettings: React.FC = () => {
  const { t } = useTranslation('msp/integrations');

  return (
    <div className="text-center py-empty text-muted-foreground" id="salesbuildr-enterprise-only">
      <p className="text-lg font-medium">{t('integrations.proFeature.title')}</p>
      <p className="mt-head text-sm">{t('integrations.salesbuildr.proFeature.description')}</p>
    </div>
  );
};

export default SalesbuildrIntegrationSettings;
