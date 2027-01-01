'use client';

import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function ConnectSsoWrapper() {
  const { t } = useTranslation('msp/profile');

  return (
    <SettingsSection title={t('profile.tabs.sso')} description={t('connectSso.verify.description')}>
      <p className="text-sm text-muted-foreground">{t('connectSso.proFeature.description')}</p>
    </SettingsSection>
  );
}
