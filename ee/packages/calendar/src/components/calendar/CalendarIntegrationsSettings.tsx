/**
 * Calendar Integrations Settings Page
 * Main interface for managing calendar provider configurations
 */

'use client';

import React, { useEffect, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Settings, Trash2, CheckCircle, Clock, XCircle, RefreshCw, AlertTriangle } from 'lucide-react';
import { GoogleCalendarProviderForm } from './GoogleCalendarProviderForm';
import { MicrosoftCalendarProviderForm, type GetMicrosoftAdminConsentUrl } from './MicrosoftCalendarProviderForm';
import { getCalendarProviders, deleteCalendarProvider, syncCalendarProvider } from '../../actions';
import { CalendarProviderConfig } from '@alga-psa/types';
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import {
  SettingsFact,
  SettingsFacts,
  SettingsRow,
  SettingsSection,
} from '@alga-psa/ui/components/SettingsSection';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';

type SyncFeedbackMap = Record<string, { variant: 'success' | 'error'; message: string }>;

type ProviderType = 'google' | 'microsoft';

export interface CalendarIntegrationsSettingsProps {
  /** Host-supplied admin-consent link action; the link is hidden when omitted. */
  getMicrosoftAdminConsentUrl?: GetMicrosoftAdminConsentUrl;
}

export function CalendarIntegrationsSettings({ getMicrosoftAdminConsentUrl }: CalendarIntegrationsSettingsProps = {}) {
  const tenant = useTenant();
  const { toast } = useToast();
  const { t } = useTranslation('msp/calendar');
  const [providers, setProviders] = useState<CalendarProviderConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<CalendarProviderConfig | null>(null);
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [showEditDialog, setShowEditDialog] = useState(false);
  const [providerType, setProviderType] = useState<ProviderType | null>(null);
  const [syncingProviderId, setSyncingProviderId] = useState<string | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<SyncFeedbackMap>({});
  const [providerPendingDeletion, setProviderPendingDeletion] = useState<CalendarProviderConfig | null>(null);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isDeletingProvider, setIsDeletingProvider] = useState(false);

  useEffect(() => {
    loadProviders();
  }, []);

  const loadProviders = async () => {
    try {
      setLoading(true);
      const result = await getCalendarProviders();
      if (result.success && result.providers) {
        setProviders(result.providers);
        setError(null);
      } else {
        const message = result.error || t('calendar.integrations.loadError', { defaultValue: 'Failed to load calendar providers' });
        setError(message);
      }
    } catch (err: any) {
      const message = err?.message || t('calendar.integrations.loadError', { defaultValue: 'Failed to load calendar providers' });
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  const handleAddProvider = (type: ProviderType) => {
    setProviderType(type);
    setSelectedProvider(null);
    setShowAddDialog(true);
  };

  const handleEditProvider = (provider: CalendarProviderConfig) => {
    setSelectedProvider(provider);
    setProviderType(provider.provider_type);
    setShowEditDialog(true);
  };

  const closeAddDialog = () => {
    setShowAddDialog(false);
    setProviderType(null);
  };

  const closeEditDialog = () => {
    setShowEditDialog(false);
    setSelectedProvider(null);
    setProviderType(null);
  };

  const openDeleteDialog = (provider: CalendarProviderConfig) => {
    setProviderPendingDeletion(provider);
    setIsDeleteDialogOpen(true);
  };

  const handleConfirmDelete = async () => {
    if (!providerPendingDeletion) {
      return;
    }

    try {
      setIsDeletingProvider(true);
      const result = await deleteCalendarProvider(providerPendingDeletion.id);
      if (result.success) {
        toast({
          title: t('calendar.integrations.toasts.deleted.title', { defaultValue: 'Calendar provider deleted' }),
          description: t('calendar.integrations.toasts.deleted.description', { defaultValue: '{{name}} was removed successfully.', name: providerPendingDeletion.name }),
        });
        setIsDeleteDialogOpen(false);
        setProviderPendingDeletion(null);
        await loadProviders();
      } else {
        const message = result.error || t('calendar.integrations.toasts.deleteFailed.fallback', { defaultValue: 'Failed to delete calendar provider' });
        setError(message);
        toast({
          title: t('calendar.integrations.toasts.deleteFailed.title', { defaultValue: 'Unable to delete calendar provider' }),
          description: message,
          variant: 'destructive',
        });
      }
    } catch (err: any) {
      const message = err?.message || t('calendar.integrations.toasts.deleteFailed.fallback', { defaultValue: 'Failed to delete calendar provider' });
      setError(message);
      toast({
        title: t('calendar.integrations.toasts.deleteFailed.title', { defaultValue: 'Unable to delete calendar provider' }),
        description: message,
        variant: 'destructive',
      });
    } finally {
      setIsDeletingProvider(false);
    }
  };

  const handleSyncProvider = async (providerId: string) => {
    const providerName = providers.find((p) => p.id === providerId)?.name;
    try {
      setSyncingProviderId(providerId);
      setSyncFeedback((prev) => {
        const next = { ...prev };
        delete next[providerId];
        return next;
      });

      const result = await syncCalendarProvider(providerId);
      if (result.success) {
        toast({
          title: t('calendar.integrations.toasts.syncStarted.title', { defaultValue: 'Sync started' }),
          description: providerName
            ? t('calendar.integrations.toasts.syncStarted.descriptionWithName', { defaultValue: '{{name}} sync is running in the background.', name: providerName })
            : t('calendar.integrations.toasts.syncStarted.descriptionGeneric', { defaultValue: 'Calendar sync is running in the background.' }),
        });
        setSyncFeedback((prev) => ({
          ...prev,
          [providerId]: {
            variant: 'success',
            message: t('calendar.integrations.toasts.syncStartedFeedback', { defaultValue: 'Sync started. Check back shortly for results.' }),
          },
        }));
        // Refresh providers after a short delay to pick up status changes
        setTimeout(() => loadProviders(), 3000);
      } else {
        const message =
          (result as { errorCode?: string }).errorCode === 'not_authorized'
            ? t('calendar.integrations.errors.notAuthorized', {
                defaultValue:
                  'This calendar provider has not completed OAuth authorization yet. Open its settings and click Authorize, then sync again.',
              })
            : result.error || t('calendar.integrations.toasts.syncFailed.fallback', { defaultValue: 'Failed to start sync.' });
        toast({
          title: t('calendar.integrations.toasts.syncFailed.title', { defaultValue: 'Failed to start sync' }),
          description: message,
          variant: 'destructive',
        });
        setSyncFeedback((prev) => ({
          ...prev,
          [providerId]: {
            variant: 'error',
            message,
          },
        }));
      }
    } catch (err: any) {
      const message = err?.message || t('calendar.integrations.toasts.syncException.fallback', { defaultValue: 'Failed to sync calendar provider' });
      setError(message);
      toast({
        title: t('calendar.integrations.toasts.syncException.title', { defaultValue: 'Manual sync failed' }),
        description: message,
        variant: 'destructive',
      });
      setSyncFeedback((prev) => ({
        ...prev,
        [providerId]: {
          variant: 'error',
          message,
        },
      }));
    } finally {
      setSyncingProviderId(null);
    }
  };

  const getProviderLabel = (type: ProviderType | null) => {
    if (type === 'google') return t('calendar.integrations.providerLabels.google', { defaultValue: 'Google' });
    if (type === 'microsoft') return t('calendar.integrations.providerLabels.microsoft', { defaultValue: 'Microsoft' });
    return t('calendar.integrations.providerLabels.calendar', { defaultValue: 'Calendar' });
  };

  const handleFormSuccess = () => {
    closeAddDialog();
    closeEditDialog();
    loadProviders();
  };

  const renderConnectionBadge = (provider: CalendarProviderConfig, index: number) => {
    switch (provider.connection_status) {
      case 'connected':
        return (
          <Badge variant="success" className="flex items-center gap-1" id={`calendar-provider-${index}-connection-status-badge`}>
            <CheckCircle className="h-3 w-3" />
            {t('calendar.integrations.connectionStatus.connected', { defaultValue: 'Connected' })}
          </Badge>
        );
      case 'error':
        return (
          <Badge variant="error" className="flex items-center gap-1" id={`calendar-provider-${index}-connection-status-badge`}>
            <XCircle className="h-3 w-3" />
            {t('calendar.integrations.connectionStatus.error', { defaultValue: 'Error' })}
          </Badge>
        );
      case 'disconnected':
        return (
          <Badge variant="secondary" className="flex items-center gap-1" id={`calendar-provider-${index}-connection-status-badge`}>
            <AlertTriangle className="h-3 w-3" />
            {t('calendar.integrations.connectionStatus.disconnected', { defaultValue: 'Disconnected' })}
          </Badge>
        );
      default:
        return (
          <Badge variant="secondary" className="flex items-center gap-1" id={`calendar-provider-${index}-connection-status-badge`}>
            <Clock className="h-3 w-3" />
            {t('calendar.integrations.connectionStatus.configuring', { defaultValue: 'Configuring' })}
          </Badge>
        );
    }
  };

  if (loading) {
    return (
      <SettingsSection
        title={t('calendar.integrations.header.title', { defaultValue: 'Calendar integrations' })}
        description={t('calendar.integrations.header.description', { defaultValue: "Connect your personal Google or Microsoft calendar to sync your assigned schedule entries. Events you create in Alga will appear on your external calendar when you're assigned to them." })}
      >
        <Skeleton className="h-24 w-full rounded-md" />
      </SettingsSection>
    );
  }

  return (
    <>
      <SettingsSection
        title={t('calendar.integrations.header.title', { defaultValue: 'Calendar integrations' })}
        description={t('calendar.integrations.header.description', { defaultValue: "Connect your personal Google or Microsoft calendar to sync your assigned schedule entries. Events you create in Alga will appear on your external calendar when you're assigned to them." })}
      >
        {error && (
          <Alert variant="destructive" id="calendar-provider-error-alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="text-sm text-muted-foreground">
          <span className="block font-semibold">{t('calendar.integrations.proTip.label', { defaultValue: 'Pro tip' })}</span>
          {t('calendar.integrations.proTip.body', { defaultValue: 'To import an event from your external calendar into Alga, simply add' })} <Code boxed className="text-xs font-medium">@alga</Code> {t('calendar.integrations.proTipSuffix', { defaultValue: 'to its title or description.' })}
        </div>

        {providers.length === 0 && (
          <div className="space-y-title text-sm">
            <p className="font-medium">{t('calendar.integrations.empty.title', { defaultValue: 'No calendars connected' })}</p>
            <p className="text-muted-foreground">
              {t('calendar.integrations.empty.description', { defaultValue: 'Connect a calendar to automatically sync your schedule and never miss an assignment.' })}
            </p>
          </div>
        )}

        <SettingsRow>
          <CreateButton
            id="add-google-calendar-button"
            variant="outline"
            onClick={() => handleAddProvider('google')}
            label={t('calendar.integrations.buttons.addGoogleCalendar', { defaultValue: 'Add Google Calendar' })}
          />
          <CreateButton
            id="add-outlook-calendar-button"
            variant="outline"
            onClick={() => handleAddProvider('microsoft')}
            label={t('calendar.integrations.buttons.addOutlookCalendar', { defaultValue: 'Add Outlook Calendar' })}
          />
        </SettingsRow>
      </SettingsSection>

      {providers.map((provider, index) => {
        const syncNotice = syncFeedback[provider.id];
        const needsAttention = provider.connection_status !== 'connected';

        return (
          <SettingsSection
            key={provider.id}
            id={`calendar-provider-${index}`}
            title={<span id={`calendar-provider-${index}-name`}>{provider.name}</span>}
            badges={(
              <>
                {renderConnectionBadge(provider, index)}
                <Badge
                  variant={needsAttention ? 'error' : 'success'}
                  className="flex items-center gap-1"
                  id={`calendar-provider-${index}-oauth-status-badge`}
                >
                  {needsAttention ? (
                    <AlertTriangle className="h-3 w-3" />
                  ) : (
                    <CheckCircle className="h-3 w-3" />
                  )}
                  {needsAttention
                    ? t('calendar.integrations.oauthStatus.actionRequired', { defaultValue: 'Action required' })
                    : t('calendar.integrations.oauthStatus.complete', { defaultValue: 'OAuth complete' })}
                </Badge>
                <Badge
                  variant={provider.active ? 'primary' : 'secondary'}
                  id={`calendar-provider-${index}-active-badge`}
                >
                  {provider.active
                    ? t('calendar.integrations.active.active', { defaultValue: 'Active' })
                    : t('calendar.integrations.active.inactive', { defaultValue: 'Inactive' })}
                </Badge>
              </>
            )}
            description={t('calendar.integrations.connection.description', { defaultValue: 'How this calendar is connected, in which direction it syncs and when it last synced.' })}
          >
            <SettingsFacts>
              <SettingsFact label={t('calendar.integrations.fields.type', { defaultValue: 'Type:' })}>
                {provider.provider_type === 'google'
                  ? t('calendar.integrations.providerType.google', { defaultValue: 'Google Calendar' })
                  : t('calendar.integrations.providerType.microsoft', { defaultValue: 'Microsoft Outlook Calendar' })}
              </SettingsFact>
              <SettingsFact label={t('calendar.integrations.fields.calendarId', { defaultValue: 'Calendar ID:' })}>
                {provider.calendar_id || t('calendar.integrations.values.notSet', { defaultValue: 'Not set' })}
              </SettingsFact>
              <SettingsFact label={t('calendar.integrations.fields.syncDirection', { defaultValue: 'Sync direction:' })}>
                {provider.sync_direction === 'bidirectional'
                  ? t('calendar.integrations.syncDirection.bidirectional', { defaultValue: 'Bidirectional' })
                  : provider.sync_direction === 'to_external'
                    ? t('calendar.integrations.syncDirection.toExternal', { defaultValue: 'Alga → External' })
                    : t('calendar.integrations.syncDirection.fromExternal', { defaultValue: 'External → Alga' })}
              </SettingsFact>
              <SettingsFact label={t('calendar.integrations.fields.lastSync', { defaultValue: 'Last sync:' })}>
                {provider.last_sync_at
                  ? new Date(provider.last_sync_at).toLocaleString()
                  : t('calendar.integrations.values.notYetRun', { defaultValue: 'Not yet run' })}
              </SettingsFact>
            </SettingsFacts>

            {syncingProviderId === provider.id && (
              <Badge
                variant="secondary"
                className="flex items-center gap-1 w-fit"
                id={`calendar-provider-${index}-syncing-indicator`}
              >
                <RefreshCw className="h-3 w-3 animate-spin" />
                {t('calendar.integrations.syncing.inProgress', { defaultValue: 'Sync in progress...' })}
              </Badge>
            )}

            {provider.error_message && (
              <Alert
                variant="destructive"
                id={`calendar-provider-${index}-status-error`}
              >
                <AlertDescription className="whitespace-pre-line">
                  {provider.error_message}
                </AlertDescription>
              </Alert>
            )}

            {syncNotice && (
              <Alert
                variant={syncNotice.variant === 'success' ? 'success' : 'destructive'}
                id={`calendar-provider-${index}-sync-feedback`}
              >
                <AlertDescription>{syncNotice.message}</AlertDescription>
              </Alert>
            )}

            <SettingsRow>
              <Button
                id={`calendar-provider-${index}-sync-button`}
                variant="outline"
                size="sm"
                onClick={() => handleSyncProvider(provider.id)}
                disabled={syncingProviderId === provider.id}
              >
                <RefreshCw
                  className={`mr-toolbar h-4 w-4 ${syncingProviderId === provider.id ? 'animate-spin' : ''}`}
                />
                {syncingProviderId === provider.id
                  ? t('calendar.integrations.actions.syncing', { defaultValue: 'Syncing…' })
                  : t('calendar.integrations.actions.syncNow', { defaultValue: 'Sync now' })}
              </Button>
              <Button
                id={`calendar-provider-${index}-edit-button`}
                variant="outline"
                size="sm"
                onClick={() => handleEditProvider(provider)}
              >
                <Settings className="mr-toolbar h-4 w-4" />
                {t('calendar.integrations.actions.edit', { defaultValue: 'Edit' })}
              </Button>
              <Button
                id={`calendar-provider-${index}-delete-button`}
                variant="outline"
                size="sm"
                onClick={() => openDeleteDialog(provider)}
              >
                <Trash2 className="mr-toolbar h-4 w-4" />
                {t('calendar.integrations.actions.delete', { defaultValue: 'Delete' })}
              </Button>
            </SettingsRow>
          </SettingsSection>
        );
      })}

      <Dialog
        isOpen={showAddDialog}
        onClose={closeAddDialog}
        id="add-calendar-provider-dialog"
        title={t('calendar.integrations.dialogs.addTitle', { defaultValue: 'Add {{provider}} calendar provider', provider: getProviderLabel(providerType) })}
        className="max-w-2xl"
      >
        <DialogContent className="max-h-[70vh] overflow-y-auto">
          <DialogDescription>{t('calendar.integrations.dialogs.addDescription', { defaultValue: "Connect your personal calendar to sync schedule entries you're assigned to." })}</DialogDescription>
          {providerType === 'google' && (
            <GoogleCalendarProviderForm
              tenant={tenant}
              onSuccess={handleFormSuccess}
              onCancel={closeAddDialog}
            />
          )}
          {providerType === 'microsoft' && (
            <MicrosoftCalendarProviderForm
              tenant={tenant}
              getAdminConsentUrl={getMicrosoftAdminConsentUrl}
              onSuccess={handleFormSuccess}
              onCancel={closeAddDialog}
            />
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        isOpen={showEditDialog}
        onClose={closeEditDialog}
        id="edit-calendar-provider-dialog"
        title={t('calendar.integrations.dialogs.editTitle', { defaultValue: 'Edit {{provider}} calendar provider', provider: getProviderLabel(providerType) })}
        className="max-w-2xl"
      >
        <DialogContent className="max-h-[70vh] overflow-y-auto">
          <DialogDescription>{t('calendar.integrations.dialogs.editDescription', { defaultValue: 'Update your personal calendar connection settings.' })}</DialogDescription>
          {selectedProvider && providerType === 'google' && (
            <GoogleCalendarProviderForm
              tenant={tenant}
              provider={selectedProvider}
              onSuccess={handleFormSuccess}
              onCancel={closeEditDialog}
            />
          )}
          {selectedProvider && providerType === 'microsoft' && (
            <MicrosoftCalendarProviderForm
              tenant={tenant}
              getAdminConsentUrl={getMicrosoftAdminConsentUrl}
              provider={selectedProvider}
              onSuccess={handleFormSuccess}
              onCancel={closeEditDialog}
            />
          )}
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        isOpen={isDeleteDialogOpen}
        onClose={() => {
          setIsDeleteDialogOpen(false);
          setProviderPendingDeletion(null);
        }}
        onConfirm={handleConfirmDelete}
        title={t('calendar.integrations.dialogs.delete.title', { defaultValue: 'Delete calendar provider' })}
        message={
          providerPendingDeletion
            ? t('calendar.integrations.dialogs.delete.messageWithName', { defaultValue: 'Deleting {{name}} will stop future synchronisation and remove associated webhooks. This action cannot be undone.', name: providerPendingDeletion.name })
            : t('calendar.integrations.dialogs.delete.messageGeneric', { defaultValue: 'Are you sure you want to delete this calendar provider?' })
        }
        confirmLabel={t('calendar.integrations.dialogs.delete.confirmLabel', { defaultValue: 'Delete provider' })}
        cancelLabel={t('calendar.integrations.dialogs.delete.cancelLabel', { defaultValue: 'Keep provider' })}
        id="delete-calendar-provider-dialog"
        isConfirming={isDeletingProvider}
      />
    </>
  );
}
