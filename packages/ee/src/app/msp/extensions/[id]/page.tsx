import React from 'react';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

export async function generateMetadata() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');
  return { title: t('unavailable.metadataTitle') };
}

// Relax props typing to satisfy Next page constraints in build
export default async function Page({ params }: any) {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');
  const { id } = await params;
  return (
    <div>
      <PageHeader className="mb-page-head" title={t('unavailable.title')} subtitle={t('unavailable.description')} />
      <p className="text-xs text-gray-500">{t('unavailable.requestedId', { id })}</p>
    </div>
  );
}
