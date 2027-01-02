'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function XcitiumIntegrationSettings() {
  const { t } = useTranslation('msp/integrations');
  return <p className="py-empty text-center text-muted-foreground">{t('integrations.proFeature.title')}</p>;
}
