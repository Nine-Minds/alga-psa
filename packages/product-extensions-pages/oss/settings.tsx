import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';

export async function generateMetadata() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return { title: t('settingsPage.unavailable.metadataTitle') };
}

export default async function Page() {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return (
    <SettingsPageFrame title={t('settingsPage.unavailable.title')} subtitle={t('settingsPage.unavailable.description')}>
      {null}
    </SettingsPageFrame>
  );
}
