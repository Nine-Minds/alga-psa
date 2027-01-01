'use client';

import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function SsoBulkAssignment() {
  const { t } = useTranslation('msp/settings');

  return (
    <SettingsSection title={t('ssoBulk.proFeature.title')} description={t('ssoBulk.proFeature.sectionDescription')}>
      <p className="text-sm text-muted-foreground">{t('ssoBulk.proFeature.description')}</p>
    </SettingsSection>
  );
}
