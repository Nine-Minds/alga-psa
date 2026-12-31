import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

export async function generateMetadata() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return { title: t('page.unavailable.metadataTitle') };
}

export default async function Page() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <div className="p-6">
      <PageHeader title={t('page.unavailable.title')} subtitle={t('page.unavailable.description')} />
    </div>
  );
}
