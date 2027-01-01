'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

export default function TeamsTabPopupCompletePage(): React.ReactElement {
  const { t } = useTranslation('msp/integrations');

  return (
    <PublicPage width="document" align="top">
      <div className="space-y-title rounded-xl border border-gray-200 bg-[rgb(var(--color-card))] p-card card-elevated">
        <h1 className="text-lg font-semibold text-gray-900">{t('integrations.teams.unavailable.signInTitle')}</h1>
        <p className="text-sm text-gray-600">{t('integrations.teams.unavailable.description')}</p>
      </div>
    </PublicPage>
  );
}
