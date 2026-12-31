import React from 'react';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';

// Stub page for extensions list - implement in EE
export default async function ExtensionsListPage() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <SettingsPageFrame
      title={t('page.title', { defaultValue: 'Extensions' })}
      subtitle={t('page.description', {
        defaultValue: 'Extensions management is available in Pro.'
      })}
    >
      {null}
    </SettingsPageFrame>
  );
}

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return {
    title: t('page.metadata.title', { defaultValue: 'Extensions' }),
    description: t('page.metadata.description', { defaultValue: 'Manage extensions' }),
  };
}
