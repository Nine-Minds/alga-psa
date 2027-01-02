'use client';

import React from 'react';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface EntraIntegrationPageProps {
  canUseCipp?: boolean;
  back?: React.ReactNode;
}

const EntraIntegrationPage: React.FC<EntraIntegrationPageProps> = ({ back }) => {
  const { t } = useTranslation('msp/integrations');

  return (
    <SettingsPageFrame back={back} title={t('integrations.entra.summary.title')}>
      <div className="text-center py-empty text-muted-foreground">
        <p className="text-lg font-medium">{t('integrations.proFeature.title', { defaultValue: 'Pro feature' })}</p>
        <p className="mt-head text-sm">
          {t('integrations.entra.proFeature.description', { defaultValue: 'Microsoft Entra integration is available in AlgaPSA Pro.' })}
        </p>
      </div>
    </SettingsPageFrame>
  );
};

export default EntraIntegrationPage;
