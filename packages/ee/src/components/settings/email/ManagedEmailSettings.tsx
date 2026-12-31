'use client';

import React from 'react';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function ManagedEmailSettings(): React.JSX.Element {
  const { t } = useTranslation('msp/email-providers');

  return <EmptyState title={t('managed.proFeature.title')} description={t('managed.proFeature.settingsDescription')} />;
}

export default ManagedEmailSettings;
