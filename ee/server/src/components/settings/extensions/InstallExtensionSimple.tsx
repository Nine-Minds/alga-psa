'use client';

import React from 'react';
import BackNav from '@alga-psa/ui/components/BackNav';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * EE Install Extension Component
 *
 * Simple extension installation UI for Enterprise Edition.
 */
export default function InstallExtensionSimple(props: any) {
  const { t } = useTranslation('msp/extensions');
  return (
    <div className="p-6">
      <PageHeader
        className="mb-6"
        back={<BackNav href="/msp/settings/extensions" backTo="extensions" />}
        title={t('installSimple.title')}
      />

      <div className="text-center py-8">
        <h3 className="text-lg font-medium text-gray-900 mb-2">{t('installSimple.heading')}</h3>
        <p className="text-gray-600">
          {t('installSimple.description')}
        </p>
      </div>
    </div>
  );
}
