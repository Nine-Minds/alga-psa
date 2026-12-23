import React from 'react';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

// Stub page for extension settings - implement in EE
export default async function ExtensionSettingsPage() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <div className="p-6">
      <PageHeader
        title={t('settingsPage.title', { defaultValue: 'Extension Settings' })}
        subtitle={t('settingsPage.description', {
          defaultValue: 'Extension settings are available in Pro.'
        })}
      />
    </div>
  );
}

export const metadata = {
  title: 'Extension Settings',
  description: 'Configure extension settings',
};
