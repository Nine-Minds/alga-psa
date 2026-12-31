'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Phone } from 'lucide-react';
import { ProviderHeader, ProviderList, ProviderListRow, ProviderMark } from '@alga-psa/ui/components/ProviderList';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getTelephonyOverview,
  setTelephonyAutoTicketDirections,
  setTelephonyAutoTicketPolicy,
  setTelephonyProviderEnabled,
} from '../../../../actions/integrations/telephonyActions';
import type { TelephonyOverview, TelephonyProviderCard } from '../../../../actions/integrations/telephonyActions';
import { getTelephonyProviderRegistryEntry } from '../../../../lib/telephony/providerRegistry';
import { TelephonyProviderState } from './TelephonyProviderState';
import { TelephonyUnavailableCard } from './TelephonyUnavailableCard';
import { TeamsPhoneIntegrationSettings } from './TeamsPhoneIntegrationSettings';
import { ZoomPhoneIntegrationSettings } from './ZoomPhoneIntegrationSettings';
import { ThreecxIntegrationSettings } from './ThreecxIntegrationSettings';
import { YeastarIntegrationSettings } from './YeastarIntegrationSettings';
import { SoftphoneLinkCard } from './SoftphoneLinkCard';

const PROVIDER_LABEL_DEFAULTS: Record<string, string> = {
  'teams-phone': 'Teams Phone',
  '3cx': '3CX',
  yeastar: 'Yeastar',
  'zoom-phone': 'Zoom Phone',
};

const PROVIDER_DESCRIPTION_DEFAULTS: Record<string, string> = {
  'teams-phone':
    'Journal Teams Phone calls as interactions once each call ends. Call history, not live screen pop.',
  '3cx':
    'Journal 3CX calls as interactions and recognise callers in the 3CX client through the CRM template.',
  yeastar:
    'Journal Yeastar P-Series calls as interactions, show the caller to the technician whose extension rings, and dial from AlgaPSA.',
};

const PHONE_MARK = (
  <ProviderMark className="bg-[rgb(var(--color-primary-500))]">
    <Phone className="h-5 w-5" />
  </ProviderMark>
);

export function TelephonyIntegrationSettings() {
  const { t } = useTranslation('msp/integrations');
  const { t: tSettings } = useTranslation('msp/settings');
  const searchParams = useSearchParams();
  const [overview, setOverview] = useState<TelephonyOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getTelephonyOverview();
      setOverview(next);
      setError(null);
    } catch {
      setError('requestFailed');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const requestedProvider = searchParams?.get('telephony_provider') ?? null;
  // The contact-queue deep link lands on ?threecxPending=<id>; open 3CX straight
  // away so the dialog it carries is not hidden behind the chooser.
  const threecxPending = searchParams?.get('threecxPending') ?? null;

  const resolveRequestedSelection = (): string | null => {
    if (requestedProvider && getTelephonyProviderRegistryEntry(requestedProvider)) {
      return requestedProvider;
    }
    if (threecxPending) {
      return '3cx';
    }
    return null;
  };

  // Null is the list of providers; an id opens that provider's settings.
  const [selected, setSelected] = useState<string | null>(resolveRequestedSelection);

  useEffect(() => {
    const requested = resolveRequestedSelection();
    if (requested) setSelected(requested);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedProvider, threecxPending]);

  const providers = overview?.providers ?? [];
  const canManage = Boolean(overview?.canManage);

  // The tier-gated surfaces are self-gating on the server (edition + Pro
  // tier); the list honours that so an unentitled tenant is never offered a
  // row that leads to an empty page.
  const visibleProviders = useMemo(
    () =>
      providers.filter((provider) => {
        const entry = getTelephonyProviderRegistryEntry(provider.provider);
        if (!entry?.requiresTierFeature) return true;
        return provider.providerAvailability?.enabled !== false;
      }),
    [providers],
  );

  const providerLabel = (provider: string) => {
    const entry = getTelephonyProviderRegistryEntry(provider);
    return entry
      ? t(entry.labelKey, { defaultValue: PROVIDER_LABEL_DEFAULTS[provider] ?? provider })
      : provider;
  };

  const providerDescription = (provider: string) => {
    const entry = getTelephonyProviderRegistryEntry(provider);
    return entry ? t(entry.descriptionKey, { defaultValue: PROVIDER_DESCRIPTION_DEFAULTS[provider] ?? '' }) : '';
  };

  const toggleProvider = async (provider: string, enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const result = await setTelephonyProviderEnabled({ provider, enabled });
      if (!result.success) {
        setError(result.error || 'requestFailed');
        return;
      }
      await load();
    } catch {
      setError('requestFailed');
    } finally {
      setBusy(false);
    }
  };

  const toggleAutoTicket = async (provider: string, autoCreateTickets: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const result = await setTelephonyAutoTicketPolicy({ provider, autoCreateTickets });
      if (!result.success) {
        setError(result.error || 'requestFailed');
        return;
      }
      await load();
    } catch {
      setError('requestFailed');
    } finally {
      setBusy(false);
    }
  };

  const setAutoTicketKinds = async (provider: string, directions: string[]) => {
    setBusy(true);
    try {
      await setTelephonyAutoTicketDirections({ provider, directions });
      await load();
    } finally {
      setBusy(false);
    }
  };

  const selectProvider = (nextSelection: string | null) => {
    setSelected(nextSelection);
    const currentSearchParams = new URLSearchParams(window.location.search);
    currentSearchParams.delete('tab');
    currentSearchParams.set('category', 'communication');
    if (nextSelection) {
      currentSearchParams.set('telephony_provider', nextSelection);
    } else {
      currentSearchParams.delete('telephony_provider');
      currentSearchParams.delete('threecxPending');
    }
    const newUrl = `${window.location.pathname}?${currentSearchParams.toString()}`;
    window.history.pushState({}, '', newUrl);
  };

  // An authorization refusal carries no entitlement reason. Telling someone who
  // may not see the call log to go buy an add-on would be the wrong answer.
  if (overview && !overview.success) {
    return (
      <SettingsSection
        id="telephony-forbidden-card"
        title={t('integrations.telephony.paywall.title', { defaultValue: 'Telephony' })}
        description={tSettings('integrations.items.telephony.description', { defaultValue: 'Journal calls as interactions, recognise callers, and turn a call into a ticket' })}
      >
        <p id="telephony-forbidden-message" className="text-sm text-muted-foreground">
          {t('integrations.telephony.forbidden', {
            defaultValue: 'You do not have permission to view telephony settings for this tenant.',
          })}
        </p>
      </SettingsSection>
    );
  }

  if (overview && !overview.available) {
    return <TelephonyUnavailableCard reason={overview.reason} message={overview.error} />;
  }

  const selectedProvider: TelephonyProviderCard | undefined = selected
    ? providers.find((provider) => provider.provider === selected)
    : undefined;

  return (
    <div className="space-y-block" id="telephony-integrations-setup">
      {selected === null ? (
        <ProviderList aria-label={t('integrations.telephony.setup.title', { defaultValue: 'Telephony providers' })}>
          {visibleProviders.map((provider) => (
            <ProviderListRow
              key={provider.provider}
              id={`telephony-provider-card-${provider.provider}`}
              mark={PHONE_MARK}
              name={providerLabel(provider.provider)}
              description={providerDescription(provider.provider)}
              state={<TelephonyProviderState status={provider.status} />}
              note={provider.prerequisiteMet ? undefined : (
                <p id={`telephony-provider-prerequisite-${provider.provider}`}>
                  {t('integrations.telephony.providers.teamsPhone.prerequisite', {
                    defaultValue:
                      'Configure the Microsoft Teams integration first — Teams Phone reuses its Microsoft profile.',
                  })}
                </p>
              )}
              action={{
                id: `telephony-provider-configure-${provider.provider}`,
                label: t('integrations.setup.configure', { defaultValue: 'Configure' }),
                onClick: () => selectProvider(provider.provider),
              }}
            />
          ))}
        </ProviderList>
      ) : (
        <div className="space-y-head">
          <ProviderHeader
            id="telephony-integration-current-provider"
            back={{
              id: 'telephony-integration-change-provider',
              onBack: () => selectProvider(null),
              backTo: 'telephonyProviders',
            }}
            mark={PHONE_MARK}
            name={providerLabel(selected)}
            state={selectedProvider ? <TelephonyProviderState status={selectedProvider.status} /> : undefined}
          />

          <div id="telephony-integrations-active-config">
            {selected === '3cx' ? (
              <ThreecxIntegrationSettings onChange={load} />
            ) : selected === 'yeastar' ? (
              <YeastarIntegrationSettings onChange={load} />
            ) : selectedProvider?.provider === 'zoom-phone' && selectedProvider.providerAvailability?.enabled ? (
              <ZoomPhoneIntegrationSettings canManage={canManage} onChange={load} />
            ) : selectedProvider?.provider === 'teams-phone' ? (
              <TeamsPhoneIntegrationSettings
                provider={selectedProvider}
                canManage={canManage}
                busy={busy}
                onToggleEnabled={(enabled) => void toggleProvider(selectedProvider.provider, enabled)}
                onToggleAutoTicket={(autoCreateTickets) =>
                  void toggleAutoTicket(selectedProvider.provider, autoCreateTickets)
                }
                onSetAutoTicketKinds={(directions) =>
                  void setAutoTicketKinds(selectedProvider.provider, directions)
                }
              />
            ) : null}
          </div>
        </div>
      )}

      {/* Needs no provider: any softphone that can open a URL can use it. */}
      <SoftphoneLinkCard />

      {error && (
        <p className="text-sm text-[rgb(var(--color-accent-600))]" id="telephony-error-message">
          {error === 'requestFailed'
            ? t('integrations.telephony.callsPanel.errors.failed', { defaultValue: 'The request failed. Try again.' })
            : error === 'Forbidden' || error.startsWith('Permission denied')
              ? t('integrations.telephony.callsPanel.errors.actionDenied', { defaultValue: 'You do not have permission to perform this action.' })
              : error}
        </p>
      )}
    </div>
  );
}

export default TelephonyIntegrationSettings;
