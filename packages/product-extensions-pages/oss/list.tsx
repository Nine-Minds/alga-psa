import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';

export async function generateMetadata() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return { title: t('page.unavailable.metadataTitle') };
}

export default async function Page() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <ListPage>
      <ListPageHeading title={t('page.unavailable.title')} subtitle={t('page.unavailable.description')} />
    </ListPage>
  );
}
