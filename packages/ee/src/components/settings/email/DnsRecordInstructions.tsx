'use client';

import React from 'react';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function DnsRecordInstructions(): React.JSX.Element {
  const { t } = useTranslation('msp/email-providers');

  return <EmptyState title={t('managed.dnsRecordInstructions.proFeature.title')} description={t('managed.dnsRecordInstructions.proFeature.description')} />;
}
