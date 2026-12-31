import React from 'react';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';

// Stub page for extension details - implement in EE
export default async function ExtensionDetailsPage() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <ListPage>
      <ListPageHeading
        title={t('detailsPage.title', { defaultValue: 'Extension details' })}
        subtitle={t('detailsPage.description', {
          defaultValue: 'Extension details are available in Pro.'
        })}
      />
    </ListPage>
  );
}

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return {
    title: t('detailsPage.metadata.title', { defaultValue: 'Extension details' }),
    description: t('detailsPage.metadata.description', { defaultValue: 'View extension details' }),
  };
}
