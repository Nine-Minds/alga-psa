/**
 * Email Provider Selector Component
 * The list of email services to choose from: Gmail, Microsoft 365 or IMAP
 */

'use client';

import React from 'react';
import { ProviderList, ProviderListRow, ProviderMark } from '@alga-psa/ui/components/ProviderList';
import { Search, Building2, Mail } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface EmailProviderSelectorProps {
  onProviderSelected: (providerType: 'google' | 'microsoft' | 'imap') => void;
}

export function EmailProviderSelector({ onProviderSelected }: EmailProviderSelectorProps) {
  const { t } = useTranslation('msp/email-providers');
  const setUp = t('selector.actions.setUp', { defaultValue: 'Set up' });

  return (
    <ProviderList
      id="email-provider-selector"
      aria-label={t('selector.header.title', { defaultValue: 'Choose your email provider' })}
      lead={t('selector.help', {
        defaultValue: 'Choose the provider your organization already uses. If you use Google Workspace, pick Gmail; if you use Microsoft 365, pick Microsoft 365. You can change this later by removing and reconfiguring your email provider.',
      })}
    >
      <ProviderListRow
        id="google-provider-selector-card"
        mark={<ProviderMark className="bg-green-600"><Search className="h-5 w-5" /></ProviderMark>}
        name={t('selector.cards.google.title', { defaultValue: 'Gmail' })}
        description={t('selector.cards.google.description', { defaultValue: 'Google Workspace / Gmail integration' })}
        action={{ id: 'setup-google-provider-button', label: setUp, onClick: () => onProviderSelected('google') }}
      />
      <ProviderListRow
        id="microsoft-provider-selector-card"
        mark={<ProviderMark className="bg-blue-600"><Building2 className="h-5 w-5" /></ProviderMark>}
        name={t('selector.cards.microsoft.title', { defaultValue: 'Microsoft 365' })}
        description={t('selector.cards.microsoft.description', { defaultValue: 'Microsoft 365 / Outlook integration' })}
        action={{ id: 'setup-microsoft-provider-button', label: setUp, onClick: () => onProviderSelected('microsoft') }}
      />
      <ProviderListRow
        id="imap-provider-selector-card"
        mark={<ProviderMark className="bg-indigo-600"><Mail className="h-5 w-5" /></ProviderMark>}
        name={t('selector.cards.imap.title', { defaultValue: 'IMAP' })}
        description={t('selector.cards.imap.description', { defaultValue: 'Custom IMAP server integration' })}
        action={{ id: 'setup-imap-provider-button', label: setUp, onClick: () => onProviderSelected('imap') }}
      />
    </ProviderList>
  );
}
