'use client';

import React from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { ProviderHeader, ProviderList, ProviderListRow, ProviderState } from '@alga-psa/ui/components/ProviderList';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ExternalLink } from 'lucide-react';
import type { getGoogleIntegrationStatus } from '../../../actions/integrations/googleActions';
import type { getMicrosoftIntegrationStatus } from '../../../actions/integrations/microsoftActions';
import { GoogleIntegrationSettings } from './GoogleIntegrationSettings';
import { MicrosoftIntegrationSettings } from './MicrosoftIntegrationSettings';

type ProviderKey = 'google' | 'microsoft';
type GoogleIntegrationStatus = Awaited<ReturnType<typeof getGoogleIntegrationStatus>>;
type MicrosoftIntegrationStatus = Awaited<ReturnType<typeof getMicrosoftIntegrationStatus>>;
type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

interface ProviderCredentialsWorkbenchProps {
  canUseTeams?: boolean;
  isEnterpriseEdition?: boolean;
}

type ProviderStateProps = React.ComponentProps<typeof ProviderState>;

function getGoogleState(status: GoogleIntegrationStatus | null, t: TranslateFn): ProviderStateProps {
  if (!status) {
    return {
      label: t('integrations.providersWorkbench.badges.loading', { defaultValue: 'Loading' }),
      tone: 'loading',
    };
  }

  if (!status.success) {
    return {
      label: t('integrations.providersWorkbench.badges.needsAttention', { defaultValue: 'Needs attention' }),
      tone: 'error',
    };
  }

  const config = status.config;
  if (!config) {
    return {
      label: t('integrations.providersWorkbench.badges.notConfigured', { defaultValue: 'Not configured' }),
      tone: 'off',
    };
  }

  const ready = Boolean(
    config.projectId
      && config.gmailClientId
      && config.gmailClientSecretMasked
      && config.calendarClientId
      && config.calendarClientSecretMasked
      && config.hasServiceAccountKey
  );
  const partiallyConfigured = Boolean(
    config.projectId
      || config.gmailClientId
      || config.gmailClientSecretMasked
      || config.calendarClientId
      || config.calendarClientSecretMasked
      || config.hasServiceAccountKey
  );

  if (ready) {
    return {
      label: t('integrations.providersWorkbench.badges.ready', { defaultValue: 'Ready' }),
      tone: 'ok',
    };
  }

  if (partiallyConfigured) {
    return {
      label: t('integrations.providersWorkbench.badges.needsSetup', { defaultValue: 'Needs setup' }),
      tone: 'warning',
    };
  }

  return {
    label: t('integrations.providersWorkbench.badges.notConfigured', { defaultValue: 'Not configured' }),
    tone: 'off',
  };
}

function getMicrosoftState(status: MicrosoftIntegrationStatus | null, t: TranslateFn): ProviderStateProps {
  if (!status) {
    return {
      label: t('integrations.providersWorkbench.badges.loading', { defaultValue: 'Loading' }),
      tone: 'loading',
    };
  }

  if (!status.success) {
    return {
      label: t('integrations.providersWorkbench.badges.needsAttention', { defaultValue: 'Needs attention' }),
      tone: 'error',
    };
  }

  const profiles = status.profiles ?? [];
  const hasReadyProfile = profiles.some((profile) => !profile.isArchived && profile.readiness.ready);
  const hasAnyProfile = profiles.length > 0;

  if (hasReadyProfile) {
    return {
      label: t('integrations.providersWorkbench.badges.ready', { defaultValue: 'Ready' }),
      tone: 'ok',
    };
  }

  if (hasAnyProfile) {
    return {
      label: t('integrations.providersWorkbench.badges.needsSetup', { defaultValue: 'Needs setup' }),
      tone: 'warning',
    };
  }

  return {
    label: t('integrations.providersWorkbench.badges.notConfigured', { defaultValue: 'Not configured' }),
    tone: 'off',
  };
}

export function ProviderCredentialsWorkbench({
  canUseTeams = true,
  isEnterpriseEdition = true,
}: ProviderCredentialsWorkbenchProps) {
  const { t } = useTranslation('msp/integrations');
  const router = useRouter();
  const searchParams = useSearchParams();
  // Decided on the first render, before MicrosoftIntegrationSettings strips the outcome params.
  // `?provider=microsoft` deep-links straight to the Microsoft app registration
  // (e.g. from the Outlook Calendar connect form).
  // Null is the choice between the two; a key opens that provider's settings.
  const [selectedProvider, setSelectedProvider] = React.useState<ProviderKey | null>(() =>
    searchParams?.get('microsoft_email_setup') || searchParams?.get('provider') === 'microsoft' ? 'microsoft' : null,
  );
  const [googleStatus, setGoogleStatus] = React.useState<GoogleIntegrationStatus | null>(null);
  const [microsoftStatus, setMicrosoftStatus] = React.useState<MicrosoftIntegrationStatus | null>(null);

  const providerOptions = [
    {
      id: 'google' as const,
      label: t('integrations.providersWorkbench.google.label', { defaultValue: 'Google' }),
      description: t('integrations.providersWorkbench.google.description', { defaultValue: 'Staff sign-in with Google, Gmail inbound email, and Google Calendar.' }),
      state: getGoogleState(googleStatus, t),
    },
    {
      id: 'microsoft' as const,
      label: t('integrations.providersWorkbench.microsoft.label', { defaultValue: 'Microsoft' }),
      description: isEnterpriseEdition
        ? t('integrations.providersWorkbench.microsoft.descriptionEe', { defaultValue: 'Staff sign-in with Microsoft, Outlook email, Outlook calendar sync, and Teams.' })
        : t('integrations.providersWorkbench.microsoft.descriptionCe', { defaultValue: "Outlook inbound email for your company's Microsoft app registration." }),
      state: getMicrosoftState(microsoftStatus, t),
    },
  ];

  const selectedOption = providerOptions.find((option) => option.id === selectedProvider);

  return (
    <div className="space-y-head">
      {selectedOption ? (
        <ProviderHeader
          back={{ id: 'provider-credentials-back', onBack: () => setSelectedProvider(null), backTo: 'integrationProviders' }}
          name={selectedOption.label}
          state={<ProviderState {...selectedOption.state} />}
        />
      ) : (
        // There are only ever these two, so they stand side by side as cards.
        <ProviderList
          id="provider-credentials-selector"
          layout="cards"
          aria-label={t('integrations.providersWorkbench.selectorLabel', { defaultValue: 'Google or Microsoft setup options' })}
          lead={isEnterpriseEdition
            ? t('integrations.providersWorkbench.descriptionEe', {
                defaultValue: 'Most companies set up one: Google or Microsoft. Set up both only if your company uses both.',
              })
            : t('integrations.providersWorkbench.descriptionCe', {
                defaultValue: 'Most companies set up one: Google or Microsoft. Set up both only if your company uses both.',
              })}
          actions={
            <Button
              id="msp-sso-moved-link"
              variant="outline"
              onClick={() => router.push('/msp/security-settings?tab=single-sign-on')}
            >
              <ExternalLink className="mr-2 h-4 w-4" />
              {t('integrations.sso.msp.moved.cta', { defaultValue: 'Open Single sign-on' })}
            </Button>
          }
        >
          {providerOptions.map((option) => (
            <ProviderListRow
              key={option.id}
              id={`provider-credentials-${option.id}-tab`}
              name={option.label}
              description={option.description}
              state={<ProviderState {...option.state} />}
              action={{
                id: `provider-credentials-configure-${option.id}`,
                label: t('integrations.setup.configure', { defaultValue: 'Configure' }),
                onClick: () => setSelectedProvider(option.id),
              }}
            />
          ))}
        </ProviderList>
      )}

      {/* Both stay mounted: each reports the state that its card shows. */}
      <div id="provider-credentials-google-panel" hidden={selectedProvider !== 'google'}>
        <GoogleIntegrationSettings onStatusChange={setGoogleStatus} />
      </div>
      <div id="provider-credentials-microsoft-panel" hidden={selectedProvider !== 'microsoft'}>
        <MicrosoftIntegrationSettings canUseTeams={canUseTeams} onStatusChange={setMicrosoftStatus} />
      </div>
    </div>
  );
}
