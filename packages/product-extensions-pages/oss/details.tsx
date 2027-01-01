import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';

export async function generateMetadata() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return { title: t('detailsPage.unavailable.metadataTitle') };
}

export default async function Page() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <SettingsPageFrame title={t('detailsPage.unavailable.title')} subtitle={t('detailsPage.unavailable.description')}>
      {null}
    </SettingsPageFrame>
  );
}
