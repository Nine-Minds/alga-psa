'use client';

import React from 'react';
import { ProviderState } from '@alga-psa/ui/components/ProviderList';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** The state of a telephony provider, the same in the list and above its opened settings. */
export function TelephonyProviderState({ status }: { status: string }) {
  const { t } = useTranslation('msp/integrations');

  if (status === 'active') {
    return <ProviderState tone="ok" label={t('integrations.telephony.status.active', { defaultValue: 'Active' })} />;
  }
  if (status === 'error') {
    return <ProviderState tone="error" label={t('integrations.telephony.status.error', { defaultValue: 'Error' })} />;
  }
  if (status === 'disabled') {
    return <ProviderState tone="off" label={t('integrations.telephony.status.disabled', { defaultValue: 'Disabled' })} />;
  }
  return <ProviderState tone="off" label={t('integrations.telephony.status.notConfigured', { defaultValue: 'Not configured' })} />;
}

export default TelephonyProviderState;
