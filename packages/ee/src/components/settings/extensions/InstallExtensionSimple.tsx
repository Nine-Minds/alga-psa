/**
 * Empty Install Extension Component for Community Edition
 * 
 * This component is used when the EE Extensions system is not available
 */
'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import React from 'react';
import BackNav from '@alga-psa/ui/components/BackNav';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

export default function InstallExtension() {
  const { t } = useTranslation('msp/extensions');

  return (
    <div className="p-card">
      <PageHeader
        className="mb-block"
        back={<BackNav href="/msp/settings/extensions" backTo="extensions" />}
        title={t('installer.title')}
      />
      
      <div className="text-center py-empty">
        <h3 className="text-lg font-medium text-gray-900 mb-head">{t('installer.unavailable.title')}</h3>
        <p className="text-gray-600">
          {t('installer.unavailable.description')}
        </p>
      </div>
    </div>
  );
}
