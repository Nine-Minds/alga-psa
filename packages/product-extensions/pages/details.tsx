import React from 'react';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

// Stub page for extension details - implement in EE
export default async function ExtensionDetailsPage() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <div className="p-6">
      <PageHeader
        title={t('detailsPage.title', { defaultValue: 'Extension details' })}
        subtitle={t('detailsPage.description', {
          defaultValue: 'Extension details are available in Pro.'
        })}
      />
    </div>
  );
}

export const metadata = {
  title: 'Extension Details',
  description: 'View extension details',
};
