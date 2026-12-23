import React from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import {
  Settings,
  Trash2,
  TestTube,
  RefreshCw,
  MoreVertical,
  Mail,
  CheckCircle,
  XCircle,
  AlertCircle,
  Clock,
  PauseCircle,
  PlayCircle,
  Repeat,
  Stethoscope,
} from 'lucide-react';
import type { InboundAuthTrustPolicy } from '@alga-psa/shared/lib/email/authResultsChain';
import type { PublicEmailProvider } from './types';
import { TrustedGatewaySettings } from './TrustedGatewaySettings';
import { INBOUND_DEFAULTS_WARNING, providerNeedsInboundDefaults } from './emailProviderDefaults';

interface EmailProviderCardProps {
  provider: PublicEmailProvider;
  reconnecting?: boolean;
  defaultsOptions: { value: string; label: string }[];
  updatingProviderId: string | null;
  busy?: boolean;
  busyAction?: 'test' | 'resync' | 'pause' | 'resume' | null;
  onEdit: (provider: PublicEmailProvider) => void;
  onDelete: (providerId: string) => void;
  onTestConnection: (provider: PublicEmailProvider) => void | Promise<void>;
  onRefreshWatchSubscription: (provider: PublicEmailProvider) => void;
  onRetryRenewal: (provider: PublicEmailProvider) => void;
  onReconnectOAuth?: (provider: PublicEmailProvider) => void;
  onResyncProvider?: (provider: PublicEmailProvider) => void | Promise<void>;
  onRunDiagnostics: (provider: PublicEmailProvider) => void;
  onChangeDefaults: (provider: PublicEmailProvider, defaultsId?: string) => void | Promise<void>;
  onTogglePause: (provider: PublicEmailProvider) => void | Promise<void>;
  /** When provided, the card shows the "Trusted inbound gateway" settings section. */
  onSaveInboundAuthTrust?: (
    provider: PublicEmailProvider,
    policy: InboundAuthTrustPolicy
  ) => Promise<{ success: boolean; error?: string; policy?: InboundAuthTrustPolicy }>;
  /**
   * Provider-specific reconnect dispatch for providers auto-paused on
   * repeated auth failures. Threaded from EmailProviderConfiguration so the
   * card never owns OAuth logic.
   */
  onReconnect: (provider: PublicEmailProvider) => void;
}

const getProviderIcon = (providerType: string) => {
  switch (providerType) {
    case 'microsoft':
      return '🟦';
    case 'google':
      return '🟩';
    case 'imap':
      return '🟪';
    default:
      return '📧';
  }
};

export function EmailProviderCard({
  provider,
  reconnecting = false,
  defaultsOptions,
  updatingProviderId,
  busy = false,
  busyAction = null,
  onEdit,
  onDelete,
  onTestConnection,
  onRefreshWatchSubscription,
  onRetryRenewal,
  onReconnectOAuth,
  onResyncProvider,
  onRunDiagnostics,
  onChangeDefaults,
  onTogglePause,
  onSaveInboundAuthTrust,
  onReconnect,
}: EmailProviderCardProps) {
  const { t } = useTranslation('msp/email-providers');
  const authFailurePaused = Boolean(provider.inboundPausedAt) && provider.inboundPauseReason === 'auth_failure';

  // Gmail watches last seven days. Renewal is scheduled by the Enterprise
  // Edition workflow engine, so on Community Edition a lapsed watch is the
  // point where inbound mail stops without anything else changing — the card
  // has to say so rather than keep showing "Active".
  const watchExpiresAt =
    provider.providerType === 'microsoft'
      ? provider.microsoftConfig?.webhook_expires_at
      : provider.providerType === 'google'
      ? provider.googleConfig?.watch_expiration
      : undefined;

  const hoursUntilExpiry = watchExpiresAt
    ? (new Date(watchExpiresAt).getTime() - Date.now()) / (1000 * 60 * 60)
    : null;

  const getExpirationStatus = () => {
    if (hoursUntilExpiry === null || Number.isNaN(hoursUntilExpiry)) {
      return null;
    }

    if (hoursUntilExpiry < 0) {
      return { label: t('providerCard.subscription.expired', { defaultValue: 'Expired' }), color: 'text-red-500' };
    }
    if (hoursUntilExpiry < 24) {
      return {
        label: t('providerCard.subscription.expiresInHours', { defaultValue: 'Expires in {{count}}h', count: Math.ceil(hoursUntilExpiry) }),
        color: 'text-yellow-600'
      };
    }
    return {
      label: t('providerCard.subscription.expiresInDays', { defaultValue: 'Expires in {{count}}d', count: Math.ceil(hoursUntilExpiry / 24) }),
      color: 'text-muted-foreground'
    };
  };

  const getStatusIcon = (status: PublicEmailProvider['status']) => {
    if (reconnecting) {
      return <Clock className="h-4 w-4 text-[rgb(var(--badge-warning-text))]" />;
    }

    switch (status) {
      case 'connected':
        return <CheckCircle className="h-4 w-4 text-green-500" />;
      case 'disconnected':
        return <XCircle className="h-4 w-4 text-red-500" />;
      case 'error':
        return <AlertCircle className="h-4 w-4 text-red-500" />;
      case 'configuring':
        return <Clock className="h-4 w-4 text-yellow-500" />;
      default:
        return <Clock className="h-4 w-4 text-gray-500" />;
    }
  };

  const getStatusBadge = (
    status: PublicEmailProvider['status'],
    isActive: boolean,
    isPaused: boolean
  ) => {
    if (reconnecting) {
      return (
        <Badge id={`provider-reconnecting-badge-${provider.id}`} variant="warning" role="status">
          {t('providerCard.badges.reconnecting', { defaultValue: 'Reconnecting' })}
        </Badge>
      );
    }

    if (isPaused) {
      return (
        <Badge id={`provider-paused-badge-${provider.id}`} variant="secondary">
          {t('providerCard.badges.paused')}
        </Badge>
      );
    }
    if (!isActive) {
      return <Badge variant="secondary">{t('providerCard.badges.disabled', { defaultValue: 'Disabled' })}</Badge>;
    }

    switch (status) {
      case 'connected':
        return <Badge variant="success">{t('providerCard.badges.connected', { defaultValue: 'Connected' })}</Badge>;
      case 'disconnected':
        return <Badge variant="secondary">{t('providerCard.badges.disconnected', { defaultValue: 'Disconnected' })}</Badge>;
      case 'error':
        return <Badge variant="error">{t('providerCard.badges.error', { defaultValue: 'Error' })}</Badge>;
      case 'configuring':
        return <Badge variant="secondary">{t('providerCard.badges.configuring', { defaultValue: 'Configuring' })}</Badge>;
      default:
        return <Badge variant="secondary">{t('providerCard.badges.unknown', { defaultValue: 'Unknown' })}</Badge>;
    }
  };

  const formatLastSync = (lastSyncAt?: string) => {
    if (!lastSyncAt) return t('providerCard.lastSync.never', { defaultValue: 'Never' });

    const date = new Date(lastSyncAt);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / (1000 * 60));

    if (diffMins < 1) return t('providerCard.lastSync.justNow', { defaultValue: 'Just now' });
    if (diffMins < 60) return t('providerCard.lastSync.minutesAgo', { defaultValue: '{{count}}m ago', count: diffMins });
    if (diffMins < 1440) return t('providerCard.lastSync.hoursAgo', { defaultValue: '{{count}}h ago', count: Math.floor(diffMins / 60) });
    return t('providerCard.lastSync.daysAgo', { defaultValue: '{{count}}d ago', count: Math.floor(diffMins / 1440) });
  };

  const expirationStatus = getExpirationStatus();
  const interactionBusy = busy || reconnecting;

  const gmailWatchLapsed =
    provider.providerType === 'google' && hoursUntilExpiry !== null && !Number.isNaN(hoursUntilExpiry) && hoursUntilExpiry < 0;
  const gmailWatchExpiringSoon =
    provider.providerType === 'google' &&
    hoursUntilExpiry !== null &&
    !Number.isNaN(hoursUntilExpiry) &&
    hoursUntilExpiry >= 0 &&
    hoursUntilExpiry < 24;
  const gmailWatchMissing =
    provider.providerType === 'google' && provider.isActive && Boolean(provider.googleConfig) && !watchExpiresAt;

  return (
    <Card className={`transition-all ${!provider.isActive ? 'opacity-60' : ''}`}>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="text-2xl">{getProviderIcon(provider.providerType)}</div>
            <div>
              <CardTitle className="text-base">{provider.providerName}</CardTitle>
              <CardDescription className="flex items-center space-x-2">
                <span>{provider.mailbox}</span>
                <span>•</span>
                <span>{t(`providerCard.types.${provider.providerType}`, { defaultValue: provider.providerType })}</span>
              </CardDescription>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            {getStatusBadge(provider.status, provider.isActive, Boolean(provider.inboundPausedAt))}

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button id={`provider-menu-${provider.id}`} variant="ghost" size="sm" disabled={interactionBusy}>
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => onEdit(provider)} disabled={interactionBusy}>
                  <Settings className="h-4 w-4 mr-2" />
                  {t('providerCard.actions.edit', { defaultValue: 'Edit configuration' })}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onTestConnection(provider)} disabled={interactionBusy}>
                  <TestTube className="h-4 w-4 mr-2" />
                  {busy && busyAction === 'test'
                    ? t('providerCard.actions.testing', { defaultValue: 'Testing…' })
                    : t('providerCard.actions.testConnection', { defaultValue: 'Test connection' })}
                </DropdownMenuItem>
                {provider.providerType === 'google' && (
                  <>
                    <DropdownMenuItem onClick={() => onRefreshWatchSubscription(provider)} disabled={interactionBusy}>
                      <Repeat className="h-4 w-4 mr-2" />
                      {t('providerCard.actions.refreshWatch', { defaultValue: 'Refresh Pub/Sub & watch' })}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      id={`run-gmail-diagnostics-${provider.id}`}
                      onClick={() => onRunDiagnostics(provider)}
                      disabled={interactionBusy}
                    >
                      <Stethoscope className="h-4 w-4 mr-2" />
                      {t('providerCard.actions.runGmailDiagnostics', { defaultValue: 'Run Gmail delivery diagnostics' })}
                    </DropdownMenuItem>
                  </>
                )}
                {provider.providerType === 'microsoft' && (
                  <>
                    <DropdownMenuItem onClick={() => onRetryRenewal(provider)} disabled={interactionBusy}>
                      <RefreshCw className="h-4 w-4 mr-2" />
                      {t('providerCard.actions.retryRenewal', { defaultValue: 'Retry renewal' })}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => onRunDiagnostics(provider)} disabled={interactionBusy}>
                      <Stethoscope className="h-4 w-4 mr-2" />
                      {t('providerCard.actions.runDiagnostics', { defaultValue: 'Run Microsoft 365 diagnostics' })}
                    </DropdownMenuItem>
                  </>
                )}
                {provider.providerType === 'imap' && provider.imapConfig?.auth_type === 'oauth2' && onReconnectOAuth && (
                  <DropdownMenuItem onClick={() => onReconnectOAuth(provider)} disabled={interactionBusy}>
                    <RefreshCw className="h-4 w-4 mr-2" />
                    {t('providerCard.actions.reconnectOauth', { defaultValue: 'Reconnect OAuth' })}
                  </DropdownMenuItem>
                )}
                {provider.providerType === 'imap' && onResyncProvider && (
                  <DropdownMenuItem onClick={() => onResyncProvider(provider)} disabled={interactionBusy}>
                    <Repeat className="h-4 w-4 mr-2" />
                    {busy && busyAction === 'resync'
                      ? t('providerCard.actions.resyncing', { defaultValue: 'Resyncing…' })
                      : t('providerCard.actions.resyncMailbox', { defaultValue: 'Resync mailbox' })}
                  </DropdownMenuItem>
                )}
                {/* A bare Resume must not be offered for an auth_failure
                    pause: resuming dead credentials would recreate the
                    alert loop. Reconnect is the only path back. */}
                {!authFailurePaused && (
                  <DropdownMenuItem
                    id={`${provider.inboundPausedAt ? 'resume' : 'pause'}-provider-${provider.id}`}
                    onClick={() => onTogglePause(provider)}
                    disabled={interactionBusy}
                  >
                    {provider.inboundPausedAt
                      ? <PlayCircle className="h-4 w-4 mr-2" />
                      : <PauseCircle className="h-4 w-4 mr-2" />}
                    {provider.inboundPausedAt
                      ? t('providerCard.actions.resume')
                      : t('providerCard.actions.pause')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => onDelete(provider.id)}
                  className="text-red-600"
                  disabled={interactionBusy}
                >
                  <Trash2 className="h-4 w-4 mr-2" />
                  {t('providerCard.actions.delete', { defaultValue: 'Delete provider' })}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-0">
        <div className="grid grid-cols-2 gap-4 text-sm lg:grid-cols-4">
          <div>
            <div className="flex items-center space-x-1 text-muted-foreground mb-1">
              {getStatusIcon(provider.status)}
              <span>{t('providerCard.fields.status', { defaultValue: 'Status' })}</span>
            </div>
            <div className="font-medium">
              {reconnecting
                ? t('providerCard.values.reconnecting', { defaultValue: 'Reconnecting' })
                : provider.status === 'connected' && provider.isActive
                ? t('providerCard.values.active', { defaultValue: 'Active' })
                : provider.status === 'error'
                ? t('providerCard.values.error', { defaultValue: 'Error' })
                : !provider.isActive
                ? t('providerCard.values.disabled', { defaultValue: 'Disabled' })
                : t('providerCard.values.inactive', { defaultValue: 'Inactive' })}
            </div>
          </div>

          <div>
            <div className="text-muted-foreground mb-1">
              {provider.providerType === 'microsoft'
                ? t('providerCard.fields.lastIngested', { defaultValue: 'Last ingested' })
                : t('providerCard.fields.lastSync', { defaultValue: 'Last sync' })}
            </div>
            <div className="font-medium">{formatLastSync(provider.lastSyncAt)}</div>
          </div>

          {provider.providerType === 'microsoft' && provider.microsoftConfig && (
            <div>
              <div className="text-muted-foreground mb-1">
                {t('providerCard.fields.delivery', { defaultValue: 'Delivery' })}
              </div>
              <div className="font-medium">
                {provider.microsoftConfig.delivery_mode === 'polling'
                  ? t('providerCard.delivery.polling', { defaultValue: 'Polling every 3 minutes' })
                  : t('providerCard.delivery.webhook', { defaultValue: 'Real-time delivery: active' })}
              </div>
            </div>
          )}

          <div>
            <div className="text-muted-foreground mb-1">{t('providerCard.fields.created', { defaultValue: 'Created' })}</div>
            <div className="font-medium">
              {new Date(provider.createdAt).toLocaleDateString()}
            </div>
          </div>

          {expirationStatus && (
            <div>
              <div className="text-muted-foreground mb-1">{t('providerCard.fields.subscription', { defaultValue: 'Subscription' })}</div>
              <div className={`font-medium ${expirationStatus.color}`}>
                {expirationStatus.label}
              </div>
            </div>
          )}
        </div>

        {/* The auth-failure banner already carries the actionable error
            context; stacking the generic status-error alert on top of it is
            redundant noise. */}
        {provider.status === 'error' && provider.errorMessage && !authFailurePaused && (
          <Alert variant="destructive" className="mt-3">
            <AlertDescription>
              <strong>{t('providerCard.fields.error', { defaultValue: 'Error:' })}</strong> {provider.errorMessage}
            </AlertDescription>
          </Alert>
        )}

        {authFailurePaused ? (
          <Alert
            id={`provider-auth-failure-banner-${provider.id}`}
            variant="destructive"
            className="mt-3"
            role="alert"
          >
            <AlertDescription>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <strong id={`provider-auth-failure-title-${provider.id}`}>
                    {t('providerCard.authFailure.title')}
                  </strong>
                  <p className="mt-1">
                    {t('providerCard.authFailure.description', {
                      defaultValue: 'Inbound email for {{mailbox}} is paused because its credentials no longer work. Messages are not lost — they remain in the source mailbox and will be imported after you reconnect.',
                      mailbox: provider.mailbox,
                    })}
                  </p>
                </div>
                <Button
                  id={`reconnect-provider-${provider.id}`}
                  variant="destructive"
                  size="sm"
                  onClick={() => onReconnect(provider)}
                  disabled={interactionBusy}
                  className="shrink-0"
                >
                  <RefreshCw className="h-4 w-4 mr-2" />
                  {t('providerCard.authFailure.action')}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : provider.inboundPausedAt && (
          <Alert id={`provider-paused-help-${provider.id}`} className="mt-3">
            <AlertDescription>{t('providerCard.pausedHelp')}</AlertDescription>
          </Alert>
        )}

        {(gmailWatchLapsed || gmailWatchExpiringSoon || gmailWatchMissing) && !provider.inboundPausedAt && (
          <Alert
            id={`provider-gmail-watch-warning-${provider.id}`}
            variant={gmailWatchExpiringSoon ? 'warning' : 'destructive'}
            className="mt-3"
            role="alert"
          >
            <AlertDescription>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <strong>
                    {gmailWatchLapsed
                      ? t('providerCard.gmailWatch.expiredTitle', { defaultValue: 'Gmail is no longer sending new mail here' })
                      : gmailWatchMissing
                      ? t('providerCard.gmailWatch.missingTitle', { defaultValue: 'Gmail push delivery is not registered' })
                      : t('providerCard.gmailWatch.expiringTitle', { defaultValue: 'Gmail push delivery expires within a day' })}
                  </strong>
                  <p className="mt-1">
                    {gmailWatchLapsed
                      ? t('providerCard.gmailWatch.expiredDescription', {
                          defaultValue:
                            'The Gmail watch for {{mailbox}} expired, so Google has stopped publishing notifications. Messages are not lost — they remain in the mailbox. Refresh Pub/Sub & watch to resume delivery.',
                          mailbox: provider.mailbox,
                        })
                      : gmailWatchMissing
                      ? t('providerCard.gmailWatch.missingDescription', {
                          defaultValue:
                            'No Gmail watch is registered for {{mailbox}}, so no inbound mail will arrive. Refresh Pub/Sub & watch to register one.',
                          mailbox: provider.mailbox,
                        })
                      : t('providerCard.gmailWatch.expiringDescription', {
                          defaultValue:
                            'Gmail watches last seven days. Refresh Pub/Sub & watch before this one lapses, or inbound mail will stop without further notice.',
                        })}
                  </p>
                </div>
                <Button
                  id={`refresh-gmail-watch-${provider.id}`}
                  variant={gmailWatchExpiringSoon ? 'outline' : 'destructive'}
                  size="sm"
                  onClick={() => onRefreshWatchSubscription(provider)}
                  disabled={interactionBusy}
                  className="shrink-0"
                >
                  <Repeat className="h-4 w-4 mr-2" />
                  {t('providerCard.actions.refreshWatch', { defaultValue: 'Refresh Pub/Sub & watch' })}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {providerNeedsInboundDefaults(provider) && (
          <Alert variant="destructive" className="mt-3">
            <AlertDescription>{t('providerCard.warnings.inboundDefaults', {
              defaultValue: INBOUND_DEFAULTS_WARNING,
            })}</AlertDescription>
          </Alert>
        )}

        <div className="mt-3 pt-3 border-t">
          <div className="text-xs text-muted-foreground space-x-4">
            {provider.providerType === 'microsoft' && provider.microsoftConfig && (
              <>
                {provider.microsoftConfig.folder_filters && provider.microsoftConfig.folder_filters.length > 0 && (
                  <span>{t('providerCard.filters.folders', {
                    defaultValue: 'Folders: {{filters}}',
                    filters: provider.microsoftConfig.folder_filters.join(', '),
                  })}</span>
                )}
              </>
            )}
            {provider.providerType === 'google' && provider.googleConfig && (
              <>
                {provider.googleConfig.label_filters && provider.googleConfig.label_filters.length > 0 && (
                  <span>{t('providerCard.filters.labels', {
                    defaultValue: 'Labels: {{filters}}',
                    filters: provider.googleConfig.label_filters.join(', '),
                  })}</span>
                )}
              </>
            )}
            {provider.providerType === 'imap' && provider.imapConfig && (
              <>
                {provider.imapConfig.folder_filters && provider.imapConfig.folder_filters.length > 0 && (
                  <span>{t('providerCard.filters.folders', {
                    defaultValue: 'Folders: {{filters}}',
                    filters: provider.imapConfig.folder_filters.join(', '),
                  })}</span>
                )}
              </>
            )}
          </div>
        </div>

        <div className="mt-4">
          <CustomSelect
            id={`provider-defaults-select-${provider.id}`}
            label={t('providerCard.fields.defaults', { defaultValue: 'Ticket defaults' })}
            value={provider.inboundTicketDefaultsId || ''}
            onValueChange={(v) => onChangeDefaults(provider, v || undefined)}
            options={defaultsOptions}
            placeholder={defaultsOptions.length
              ? t('providerCard.defaults.placeholder', { defaultValue: 'Select defaults...' })
              : t('providerCard.defaults.empty', { defaultValue: 'No defaults available' })}
            allowClear
            disabled={updatingProviderId === provider.id}
          />
        </div>

        {onSaveInboundAuthTrust && (
          <TrustedGatewaySettings
            provider={provider}
            onSave={(policy) => onSaveInboundAuthTrust(provider, policy)}
          />
        )}
      </CardContent>
    </Card>
  );
}

export function EmptyProviderPlaceholder({ onAddClick }: { onAddClick?: () => void }) {
  const { t } = useTranslation('msp/email-providers');

  return (
    <Card>
      <CardContent className="flex flex-col items-center justify-center py-12">
        <Mail className="h-12 w-12 text-muted-foreground mb-4" />
        <h3 className="text-lg font-medium mb-2">{t('providerCard.empty.title', { defaultValue: 'No email providers configured' })}</h3>
        <p className="text-muted-foreground text-center mb-4">
          {t('providerCard.empty.description', { defaultValue: 'Add an email provider to start receiving and processing inbound emails as tickets.' })}
        </p>
        {onAddClick && (
          <Button id="empty-add-provider-btn" onClick={onAddClick}>
            {t('providerCard.empty.action', { defaultValue: 'Add email provider' })}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
