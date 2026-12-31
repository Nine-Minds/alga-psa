'use client';

import React from 'react';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function ManagedDomainList(): React.JSX.Element {
  const { t } = useTranslation('msp/email-providers');

  return <EmptyState title={t('managed.proFeature.title')} description={t('managed.proFeature.domainsDescription')} />;
}
