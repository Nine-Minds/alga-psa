import React from 'react';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';

// Stub page for extension settings - implement in EE
export default async function ExtensionSettingsPage() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <ListPage>
      <ListPageHeading
        title={t('settingsPage.title', { defaultValue: 'Extension settings' })}
        subtitle={t('settingsPage.description', {
          defaultValue: 'Extension settings are available in Pro.'
        })}
      />
    </ListPage>
  );
}

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return {
    title: t('settingsPage.metadata.title', { defaultValue: 'Extension settings' }),
    description: t('settingsPage.metadata.description', { defaultValue: 'Configure extension settings' }),
  };
}
