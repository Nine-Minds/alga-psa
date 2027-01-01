'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ProviderHeader, ProviderList, ProviderListRow, ProviderMark, ProviderState } from '@alga-psa/ui/components/ProviderList';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { FeatureUpgradeNotice } from '@alga-psa/ui/components/tier-gating/FeatureUpgradeNotice';
import { getQboConnectionStatus } from '../../../actions/qboActions';
import { getXeroConnectionStatus } from '../../../actions/integrations/xeroActions';
import CSVIntegrationSettings from './CSVIntegrationSettings';
import QboIntegrationSettings from './QboIntegrationSettings';
import XeroIntegrationSettings from './XeroIntegrationSettings';
import XeroCsvIntegrationSettings from './XeroCsvIntegrationSettings';
import QuickBooksDesktopIntegrationSettings from './QuickBooksDesktopIntegrationSettings';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useAccountingCapabilities } from './useAccountingCapabilities';

type AccountingIntegrationId = 'quickbooks_online' | 'xero' | 'quickbooks_csv' | 'xero_csv' | 'quickbooks_desktop';

type AccountingIntegrationOption = {
  id: AccountingIntegrationId;
  title: string;
  description: string;
  requiresPro?: boolean;
};

const INTEGRATION_MARKS: Record<AccountingIntegrationId, { className: string; label: string }> = {
  quickbooks_online: { className: 'bg-green-500 text-base', label: 'Q' },
  xero: { className: 'bg-sky-500 text-base', label: 'X' },
  quickbooks_csv: { className: 'bg-slate-800 text-[9px] tracking-wider', label: 'CSV' },
  xero_csv: { className: 'bg-sky-500 text-[9px]', label: 'X·CSV' },
  quickbooks_desktop: { className: 'bg-green-700 text-[9px] tracking-wider', label: 'IIF' }
};

function IntegrationMark({ id }: { id: AccountingIntegrationId }) {
  const { className, label } = INTEGRATION_MARKS[id];
  return <ProviderMark className={className}>{label}</ProviderMark>;
}

type LiveIntegrationId = 'quickbooks_online' | 'xero';
type ConnectionState = 'connected' | 'notConnected' | 'reconnectRequired' | 'needsAttention';

type LiveConnectionStatus = {
  redirectUri: string;
  defaultConnection?: { status?: string };
};

/** What the provider's own screen says about its default connection. Null when the status could not be read. */
function connectionStateOf(status: LiveConnectionStatus): ConnectionState | null {
  // A status without a redirect URI is the error form of the action: no permission, or a failed read.
  if (!status.redirectUri) return null;
  if (!status.defaultConnection) return 'notConnected';
  if (status.defaultConnection.status === 'expired') return 'reconnectRequired';
  return status.defaultConnection.status === 'error' ? 'needsAttention' : 'connected';
}

interface AccountingIntegrationsSetupProps {
  canUseLiveIntegrations?: boolean;
  qboSyncHealthSlot?: React.ReactNode;
  xeroSyncHealthSlot?: React.ReactNode;
  qboOnboardingSlot?: React.ReactNode;
}

export default function AccountingIntegrationsSetup({ canUseLiveIntegrations = true, qboSyncHealthSlot, xeroSyncHealthSlot, qboOnboardingSlot }: AccountingIntegrationsSetupProps = {}) {
  const { t } = useTranslation('msp/integrations');
  const { t: tSettings } = useTranslation('msp/settings');
  const caps = useAccountingCapabilities();
  const searchParams = useSearchParams();
  const isEEAvailable = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

  const options = useMemo<AccountingIntegrationOption[]>(
    () => [
      ...(isEEAvailable ? [
        {
          id: 'quickbooks_online' as const,
          title: 'QuickBooks Online',
          description: t('integrations.accounting.setup.options.qbo.description', { defaultValue: 'Keep invoices, payments, and customers in sync.' }),
          requiresPro: true
        },
        {
          id: 'xero' as const,
          title: 'Xero',
          description: t('integrations.accounting.setup.options.xero.description', { defaultValue: 'Keep invoices, payments, and contacts in sync.' }),
          requiresPro: true
        }
      ] : []),
      {
        id: 'quickbooks_csv',
        title: 'QuickBooks CSV',
        description: t('integrations.accounting.setup.options.qboCsv.description', { defaultValue: 'Export invoices for manual import into QuickBooks.' })
      },
      {
        id: 'xero_csv',
        title: 'Xero CSV',
        description: t('integrations.accounting.setup.options.xeroCsv.description', { defaultValue: 'Export invoices and import Xero tax reports.' })
      },
      {
        id: 'quickbooks_desktop',
        title: 'QuickBooks Desktop (IIF)',
        description: t('integrations.accounting.setup.options.qbd.description', { defaultValue: 'Export invoices as an IIF file for import into QuickBooks Desktop.' })
      }
    ],
    [isEEAvailable, t]
  );

  const requestedIntegration = searchParams?.get('accounting_integration');
  const xeroOauthStatus = searchParams?.get('xero_status');
  const qboOauthStatus = searchParams?.get('qbo_status');

  // An explicit accounting_integration request wins over OAuth status params so
  // the Xero and QBO callbacks cannot clobber each other's selection.
  const resolveRequestedSelection = (): AccountingIntegrationId | null => {
    if (requestedIntegration === 'quickbooks_online' || requestedIntegration === 'qbo') {
      return isEEAvailable ? 'quickbooks_online' : null;
    }
    if (requestedIntegration === 'xero') {
      return isEEAvailable ? 'xero' : null;
    }
    if (requestedIntegration === 'xero_csv') {
      return 'xero_csv';
    }
    if (requestedIntegration === 'quickbooks_csv') {
      return 'quickbooks_csv';
    }
    if (requestedIntegration === 'quickbooks_desktop' || requestedIntegration === 'qbd') {
      return 'quickbooks_desktop';
    }
    if (qboOauthStatus && isEEAvailable) {
      return 'quickbooks_online';
    }
    if (xeroOauthStatus && isEEAvailable) {
      return 'xero';
    }
    return null;
  };

  // Null is the list of integrations; an id opens that integration's settings.
  const [selected, setSelected] = useState<AccountingIntegrationId | null>(resolveRequestedSelection);
  // A missing key is still being read; null means that the status could not be read.
  const [connectionStates, setConnectionStates] = useState<Partial<Record<LiveIntegrationId, ConnectionState | null>>>({});

  const showConnectionState = useCallback((id: LiveIntegrationId, status: LiveConnectionStatus | null) => {
    setConnectionStates((current) => ({ ...current, [id]: status ? connectionStateOf(status) : null }));
  }, []);
  const onQboStatus = useCallback((status: LiveConnectionStatus | null) => showConnectionState('quickbooks_online', status), [showConnectionState]);
  const onXeroStatus = useCallback((status: LiveConnectionStatus | null) => showConnectionState('xero', status), [showConnectionState]);

  const canReadConnections = isEEAvailable && canUseLiveIntegrations && caps.loaded && caps.hasAny;
  const listOpen = selected === null;
  useEffect(() => {
    if (!listOpen || !canReadConnections) return;
    let cancelled = false;
    const read = async (id: LiveIntegrationId, load: () => Promise<LiveConnectionStatus>) => {
      const status = await load().catch(() => null);
      if (!cancelled) showConnectionState(id, status);
    };
    void read('quickbooks_online', getQboConnectionStatus);
    void read('xero', getXeroConnectionStatus);
    return () => {
      cancelled = true;
    };
  }, [canReadConnections, listOpen, showConnectionState]);

  // Sync health can find an expired Xero grant that the connection status does not show yet.
  const [xeroReconnectRequired, setXeroReconnectRequired] = useState(false);
  useEffect(() => {
    const handleXeroStatus = (event: Event) => {
      const detail = (event as CustomEvent<{ reconnectRequired?: boolean }>).detail;
      setXeroReconnectRequired(Boolean(detail?.reconnectRequired));
    };
    window.addEventListener('xero-connection-status-changed', handleXeroStatus);
    return () => window.removeEventListener('xero-connection-status-changed', handleXeroStatus);
  }, []);

  useEffect(() => {
    const requested = resolveRequestedSelection();
    if (requested) setSelected(requested);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEEAvailable, qboOauthStatus, xeroOauthStatus, requestedIntegration]);

  const selectedOption = options.find((option) => option.id === selected);

  const selectIntegration = (nextSelection: AccountingIntegrationId | null) => {
    setSelected(nextSelection);
    const currentSearchParams = new URLSearchParams(window.location.search);
    currentSearchParams.delete('tab');
    currentSearchParams.set('category', 'accounting');
    if (nextSelection) {
      currentSearchParams.set('accounting_integration', nextSelection);
    } else {
      currentSearchParams.delete('accounting_integration');
      // The outcome of a finished sign-in opens its integration again as long as it is in the address.
      for (const param of ['qbo_status', 'qbo_error', 'xero_status', 'xero_error']) currentSearchParams.delete(param);
    }
    window.history.pushState({}, '', `${window.location.pathname}?${currentSearchParams.toString()}`);
  };

  const proBadge = (option: AccountingIntegrationOption) =>
    option.requiresPro ? (
      <Badge variant="secondary">{t('integrations.accounting.setup.badges.enterprise', { defaultValue: 'Pro' })}</Badge>
    ) : undefined;

  // The file exports have nothing to connect, so they show no state.
  const connectionState = (id: AccountingIntegrationId) => {
    if ((id !== 'quickbooks_online' && id !== 'xero') || !canReadConnections) return undefined;
    const state = id === 'xero' && xeroReconnectRequired ? 'reconnectRequired' : connectionStates[id];
    switch (state) {
      case undefined:
        return <ProviderState tone="loading" label={t('integrations.providersWorkbench.badges.loading', { defaultValue: 'Loading' })} />;
      case 'connected':
        return <ProviderState tone="ok" label={t('integrations.rmm.setup.status.connected', { defaultValue: 'Connected' })} />;
      case 'notConnected':
        return <ProviderState tone="off" label={t('integrations.rmm.setup.status.notConnected', { defaultValue: 'Not connected' })} />;
      case 'reconnectRequired':
        return <ProviderState tone="error" label={t('integrations.accounting.setup.reconnectRequired', { defaultValue: 'Reconnect required' })} />;
      case 'needsAttention':
        return <ProviderState tone="error" label={t('integrations.qbo.settings.badges.connectionExpired', { defaultValue: 'Connection needs attention' })} />;
      default:
        return undefined;
    }
  };

  // Permission-aware navigation: the accounting integration screens are an
  // Admin/Finance surface. Until the capability check resolves, keep showing
  // the list (no flicker); once resolved, a user with none of the five
  // accounting capabilities sees a notice instead of an actionable configure
  // surface. Users holding at least one capability keep every row — the
  // per-panel controls are gated individually inside each settings panel.
  if (caps.loaded && !caps.hasAny) {
    return (
      <div id="accounting-integrations-setup">
        <SettingsSection
          id="accounting-integrations-no-permission-card"
          title={t('integrations.accounting.setup.title', { defaultValue: 'Accounting integrations' })}
          description={tSettings('integrations.items.accountingSetup.description', { defaultValue: 'Configure accounting synchronization and exports' })}
        >
          <p className="text-sm text-muted-foreground">
            {t('integrations.accounting.setup.noPermission.description', { defaultValue: 'You do not have permission to view or configure accounting integrations. Ask an administrator for access.' })}
          </p>
        </SettingsSection>
      </div>
    );
  }

  if (!selectedOption) {
    return (
      <div id="accounting-integrations-setup">
        <ProviderList aria-label={t('integrations.accounting.setup.title', { defaultValue: 'Accounting integrations' })}>
          {options.map((option) => (
            <ProviderListRow
              key={option.id}
              id={`accounting-integration-card-${option.id}`}
              mark={<IntegrationMark id={option.id} />}
              name={option.title}
              description={option.description}
              badges={proBadge(option)}
              state={connectionState(option.id)}
              action={{
                id: `accounting-integration-configure-${option.id}`,
                label: t('integrations.setup.configure', { defaultValue: 'Configure' }),
                onClick: () => selectIntegration(option.id)
              }}
            />
          ))}
        </ProviderList>
      </div>
    );
  }

  return (
    <div className="space-y-head" id="accounting-integrations-setup">
      <ProviderHeader
        id="accounting-integration-current-provider"
        back={{
          id: 'accounting-integration-change-provider',
          onBack: () => selectIntegration(null),
          backTo: 'accountingIntegrations'
        }}
        mark={<IntegrationMark id={selectedOption.id} />}
        name={selectedOption.title}
        badges={proBadge(selectedOption)}
        state={connectionState(selectedOption.id)}
      />

      <div id="accounting-integrations-active-config">
        {!canUseLiveIntegrations && selectedOption.requiresPro ? (
          <FeatureUpgradeNotice featureName={selectedOption.title} requiredTier="pro" />
        ) : selected === 'quickbooks_csv' ? (
          <CSVIntegrationSettings />
        ) : selected === 'quickbooks_online' ? (
          <QboIntegrationSettings syncHealthSlot={qboSyncHealthSlot} onboardingSlot={qboOnboardingSlot} onStatusChange={onQboStatus} />
        ) : selected === 'xero' ? (
          <XeroIntegrationSettings syncHealthSlot={xeroSyncHealthSlot} onStatusChange={onXeroStatus} />
        ) : selected === 'xero_csv' ? (
          <XeroCsvIntegrationSettings />
        ) : (
          <QuickBooksDesktopIntegrationSettings />
        )}
      </div>
    </div>
  );
}
