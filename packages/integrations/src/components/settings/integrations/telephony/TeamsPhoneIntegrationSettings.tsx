'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { SettingsRow, SettingsSection, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TelephonyProviderCard } from '../../../../actions/integrations/telephonyActions';
import { AutoTicketCallKinds } from './AutoTicketCallKinds';

interface TeamsPhoneIntegrationSettingsProps {
  provider: TelephonyProviderCard;
  canManage: boolean;
  busy: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onToggleAutoTicket: (autoCreateTickets: boolean) => void;
  /** Which kinds of call the automatic ticket is for; Teams journals history, so all three apply. */
  onSetAutoTicketKinds: (directions: string[]) => void;
}

/**
 * The Teams Phone settings page. Teams Phone has no configuration of its own —
 * it reuses the Microsoft profile of the Teams integration — so the panel is
 * the subscription state, the auto-ticket policy and the on/off switch.
 */
export function TeamsPhoneIntegrationSettings({
  provider,
  canManage,
  busy,
  onToggleEnabled,
  onToggleAutoTicket,
  onSetAutoTicketKinds,
}: TeamsPhoneIntegrationSettingsProps) {
  const { t } = useTranslation('msp/integrations');
  // 'error' is an active provider that has no subscription yet: still switched on.
  const isActive = provider.status === 'active' || provider.status === 'error';

  return (
    <div id="teams-phone-integration-settings">
      <SettingsSection
        id="teams-phone-overview-card"
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.telephony.providers.teamsPhone.description', {
          defaultValue:
            'Journal Teams Phone calls as interactions once each call ends. Call history, not live screen pop.',
        })}
      >
        {!provider.prerequisiteMet && (
          <p id="telephony-provider-prerequisite-teams-phone" className="text-sm text-muted-foreground">
            {t('integrations.telephony.providers.teamsPhone.prerequisite', {
              defaultValue:
                'Configure the Microsoft Teams integration first — Teams Phone reuses its Microsoft profile.',
            })}
          </p>
        )}
        {provider.subscriptionExpiresAt && (
          <p className="text-sm text-muted-foreground">
            {t('integrations.telephony.subscriptionExpires', { defaultValue: 'Subscription renews before' })}{' '}
            {new Date(provider.subscriptionExpiresAt).toLocaleString()}
          </p>
        )}
        {provider.lastNotificationAt && (
          <p id="telephony-provider-last-notification-teams-phone" className="text-sm text-muted-foreground">
            {t('integrations.telephony.lastNotification', { defaultValue: 'Last call notification' })}{' '}
            {new Date(provider.lastNotificationAt).toLocaleString()}
          </p>
        )}
        {provider.lastError && (
          <p className="text-sm text-[rgb(var(--color-accent-600))]" id="telephony-provider-error-teams-phone">
            {provider.lastError}
          </p>
        )}
        <SettingsSwitchField
          id="telephony-auto-ticket-toggle-teams-phone"
          checked={provider.autoCreateTickets}
          disabled={!canManage || busy || !isActive}
          onCheckedChange={(checked) => onToggleAutoTicket(checked)}
          label={t('integrations.telephony.autoTicket', { defaultValue: 'Create a ticket automatically for matched calls' })}
        />
        {provider.autoCreateTickets && (
          <AutoTicketCallKinds
            idPrefix="telephony-teams-phone"
            directions={provider.autoTicketDirections ?? null}
            disabled={!canManage || busy || !isActive}
            onChange={onSetAutoTicketKinds}
          />
        )}

        <SettingsRow>
          <Button
            id="telephony-provider-toggle-teams-phone"
            variant={isActive ? 'outline' : 'default'}
            disabled={!canManage || busy || (!provider.prerequisiteMet && !isActive)}
            onClick={() => onToggleEnabled(!isActive)}
          >
            {isActive
              ? t('integrations.telephony.actions.disable', { defaultValue: 'Disable' })
              : t('integrations.telephony.actions.enable', { defaultValue: 'Enable' })}
          </Button>
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}

export default TeamsPhoneIntegrationSettings;
