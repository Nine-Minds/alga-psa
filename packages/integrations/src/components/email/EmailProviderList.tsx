/**
 * Email Provider List Component
 * Displays a list of configured email providers with management actions
 */

'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  getInboundTicketDefaults,
  pauseEmailProvider,
  resumeEmailProvider,
  updateEmailProvider,
  updateInboundAuthTrust,
} from '@alga-psa/integrations/actions';
import type { InboundAuthTrustPolicy } from '@alga-psa/shared/lib/email/authResultsChain';
import type { PublicEmailProvider } from './types';
import { EmailProviderCard, EmptyProviderPlaceholder } from './EmailProviderCard';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  isActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';

interface EmailProviderListProps {
  providers: PublicEmailProvider[];
  reconnectingProviderIds?: ReadonlySet<string>;
  onEdit: (provider: PublicEmailProvider) => void;
  onDelete: (providerId: string) => void;
  onTestConnection: (provider: PublicEmailProvider) => Promise<void>;
  onRefresh: () => void;
  onRefreshWatchSubscription: (provider: PublicEmailProvider) => void;
  onRetryRenewal: (provider: PublicEmailProvider) => void;
  onReconnectOAuth?: (provider: PublicEmailProvider) => void;
  onResyncProvider?: (provider: PublicEmailProvider) => Promise<void>;
  onRunDiagnostics: (provider: PublicEmailProvider) => void;
  onAddClick?: () => void;
  /** Provider-specific reconnect dispatch for auth_failure auto-pauses. */
  onReconnect: (provider: PublicEmailProvider) => void;
}

export function EmailProviderList({
  providers,
  reconnectingProviderIds,
  onEdit,
  onDelete,
  onTestConnection,
  onRefresh,
  onRefreshWatchSubscription,
  onRetryRenewal,
  onReconnectOAuth,
  onResyncProvider,
  onRunDiagnostics,
  onAddClick,
  onReconnect
}: EmailProviderListProps) {
  const { t } = useTranslation('msp/email-providers');
  const [defaultsOptions, setDefaultsOptions] = React.useState<{ value: string; label: string }[]>([]);
  const [updatingProviderId, setUpdatingProviderId] = React.useState<string | null>(null);
  const [busyProviderId, setBusyProviderId] = React.useState<string | null>(null);
  const [busyAction, setBusyAction] = React.useState<'test' | 'resync' | 'pause' | 'resume' | null>(null);
  const [searchTerm, setSearchTerm] = React.useState('');
  const [providerFilter, setProviderFilter] = React.useState<'all' | 'google' | 'microsoft' | 'imap'>('all');

  React.useEffect(() => {
    const loadDefaults = async () => {
      try {
        const res = await getInboundTicketDefaults();
        const options = (res.defaults || []).map((d) => ({ value: d.id, label: d.display_name || d.short_name }));
        setDefaultsOptions(options);
      } catch (e) {
        // Non-fatal; keep options empty
        console.error('Failed to load inbound defaults', e);
      }
    };
    loadDefaults();
  }, []);

  const handleChangeDefaults = async (provider: PublicEmailProvider, newDefaultsId?: string) => {
    try {
      setUpdatingProviderId(provider.id);
      const result = await updateEmailProvider(provider.id, {
        tenant: provider.tenant,
        providerType: provider.providerType,
        providerName: provider.providerName,
        mailbox: provider.mailbox,
        isActive: provider.isActive,
        inboundTicketDefaultsId: newDefaultsId || undefined,
      } as any);
      if (isActionMessageError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      onRefresh();
    } catch (e) {
      console.error('Failed to update provider defaults', e);
      toast.error(getErrorMessage(e));
    } finally {
      setUpdatingProviderId(null);
    }
  };

  const handleSaveInboundAuthTrust = async (provider: PublicEmailProvider, policy: InboundAuthTrustPolicy) => {
    const result = await updateInboundAuthTrust(provider.id, policy);
    if (result.success) onRefresh();
    return result;
  };

  const handleTestConnectionInternal = async (provider: PublicEmailProvider) => {
    try {
      setBusyProviderId(provider.id);
      setBusyAction('test');
      await onTestConnection(provider);
    } finally {
      setBusyProviderId(null);
      setBusyAction(null);
    }
  };

  const handleResyncProviderInternal = async (provider: PublicEmailProvider) => {
    if (!onResyncProvider) return;
    try {
      setBusyProviderId(provider.id);
      setBusyAction('resync');
      await onResyncProvider(provider);
    } finally {
      setBusyProviderId(null);
      setBusyAction(null);
    }
  };

  const handleTogglePause = async (provider: PublicEmailProvider) => {
    const isPaused = Boolean(provider.inboundPausedAt);
    try {
      setBusyProviderId(provider.id);
      setBusyAction(isPaused ? 'resume' : 'pause');
      const result = isPaused
        ? await resumeEmailProvider(provider.id)
        : await pauseEmailProvider(provider.id);
      if (!result.success) {
        if (result.resumed) {
          onRefresh();
        }
        toast.error(result.error || t('providerCard.feedback.pauseError'));
        return;
      }
      toast.success(t(isPaused
        ? 'providerCard.feedback.resumed'
        : 'providerCard.feedback.paused'));
      onRefresh();
    } catch (error) {
      console.error('Failed to change inbound pause state', error);
      toast.error(t('providerCard.feedback.pauseError'));
    } finally {
      setBusyProviderId(null);
      setBusyAction(null);
    }
  };

  const filteredProviders = providers.filter((provider) => {
    const matchesFilter = providerFilter === 'all' || provider.providerType === providerFilter;
    const matchesSearch = !searchTerm
      || provider.providerName.toLowerCase().includes(searchTerm.toLowerCase())
      || provider.mailbox.toLowerCase().includes(searchTerm.toLowerCase());
    return matchesFilter && matchesSearch;
  });

  if (filteredProviders.length === 0) {
    return <EmptyProviderPlaceholder onAddClick={onAddClick} />;
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <h3 className="text-lg font-medium">{t('list.header.title', {
          defaultValue: 'Email Providers ({{count}})',
          count: filteredProviders.length,
        })}</h3>
        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          <SearchInput
            id="provider-search"
            placeholder={t('list.filters.searchPlaceholder', {
              defaultValue: 'Search providers...',
            })}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onClear={() => setSearchTerm('')}
            className="w-full h-9 text-sm"
          />
          <CustomSelect
            id="provider-filter"
            value={providerFilter}
            onValueChange={(v) => setProviderFilter(v as any)}
            options={[
              { value: 'all', label: t('list.filters.allProviders', { defaultValue: 'All Providers' }) },
              { value: 'google', label: t('providerCard.types.google', { defaultValue: 'Gmail' }) },
              { value: 'microsoft', label: t('providerCard.types.microsoft', { defaultValue: 'Microsoft 365' }) },
              { value: 'imap', label: t('providerCard.types.imap', { defaultValue: 'IMAP' }) },
            ]}
          />
          <Button id="refresh-providers" variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="h-4 w-4 mr-2" />
            {t('list.actions.refresh', { defaultValue: 'Refresh' })}
          </Button>
        </div>
      </div>

      {/* Provider Cards */}
      <div className="grid gap-4">
        {filteredProviders.map((provider) => (
          <EmailProviderCard
            key={provider.id}
            provider={provider}
            reconnecting={reconnectingProviderIds?.has(provider.id) ?? false}
            defaultsOptions={defaultsOptions}
            updatingProviderId={updatingProviderId}
            busy={busyProviderId === provider.id || reconnectingProviderIds?.has(provider.id)}
            busyAction={busyProviderId === provider.id
              ? busyAction
              : reconnectingProviderIds?.has(provider.id)
                ? 'resync'
                : null}
            onEdit={onEdit}
            onDelete={onDelete}
            onTestConnection={handleTestConnectionInternal}
            onRefreshWatchSubscription={onRefreshWatchSubscription}
            onRetryRenewal={onRetryRenewal}
            onReconnectOAuth={onReconnectOAuth}
            onResyncProvider={onResyncProvider ? handleResyncProviderInternal : undefined}
            onRunDiagnostics={onRunDiagnostics}
            onChangeDefaults={handleChangeDefaults}
            onTogglePause={handleTogglePause}
            onSaveInboundAuthTrust={handleSaveInboundAuthTrust}
            onReconnect={onReconnect}
          />
        ))}
      </div>
    </div>
  );
}
