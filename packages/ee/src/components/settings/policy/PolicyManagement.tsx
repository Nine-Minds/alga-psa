'use client';

import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function PolicyManagement() {
  const { t } = useTranslation('msp/settings');

  return (
    <SettingsSection
      title={t('policyManagement.bundleLibrary.title')}
      description={t('policyManagement.bundleLibrary.description')}
    >
      <p className="text-sm text-muted-foreground">
        {t('policyManagement.bundleLibrary.upgradeDescription')}
      </p>
      <p className="text-sm text-muted-foreground">
        {t('policyManagement.bundleLibrary.protectionsDescription')}
      </p>
    </SettingsSection>
  );
}
