'use client';

import React from 'react';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function TelephonyUnavailableCard({ reason, message }: { reason?: string; message?: string | null }) {
  const { t } = useTranslation('msp/integrations');
  const { t: tSettings } = useTranslation('msp/settings');

  return (
    <SettingsSection
      id={reason === 'ce_unavailable' ? 'telephony-ce-card' : 'telephony-unavailable-card'}
      title={t('integrations.telephony.paywall.title', { defaultValue: 'Telephony' })}
      description={tSettings('integrations.items.telephony.description', { defaultValue: 'Journal calls as interactions, recognise callers, and turn a call into a ticket' })}
    >
      <p className="text-sm text-muted-foreground">
        {message ?? t('integrations.telephony.paywall.unavailable', {
          defaultValue: 'Telephony integrations are not available for this tenant.',
        })}
      </p>
    </SettingsSection>
  );
}
