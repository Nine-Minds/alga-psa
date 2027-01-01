'use client';

/**
 * NinjaOne Integration Settings Component
 *
 * Provides UI for connecting, configuring, and managing the NinjaOne RMM integration.
 * Displays connection status, organization mappings, and sync controls.
 */

import React, { useCallback, useEffect, useState, useTransition } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { CheckCircle, Link, Unlink, RefreshCw, Monitor, ExternalLink, Eye, EyeOff, Save } from 'lucide-react';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  SettingsField,
  SettingsPart,
  SettingsRow,
  SettingsSection,
  SettingsSections,
} from '@alga-psa/ui/components/SettingsSection';
import { Code } from '@alga-psa/ui/components/Code';
import NinjaOneComplianceDashboard from './NinjaOneComplianceDashboard';
import OrganizationMappingManager from './ninjaone/OrganizationMappingManager';
import {
  getNinjaOneConnectionStatus,
  disconnectNinjaOneIntegration,
  syncNinjaOneOrganizations,
  triggerNinjaOneFullSync,
  getNinjaOneConnectUrl,
  saveNinjaOneCredentials,
  getNinjaOneCredentialsStatus,
} from '../../../lib/actions/integrations/ninjaoneActions';
import { getRmmIntegrationIdByProvider } from '@alga-psa/integrations/actions';
import { RmmAlertAutomationSettings } from '@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings';
import { RmmDeviceSyncSettings } from '@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings';
import { RmmConnectionStatus } from '../../../interfaces/rmm.interfaces';
import {
  NinjaOneRegion,
  NinjaOneWebhookFailureReason,
  NINJAONE_REGIONS,
  NINJAONE_WEBHOOK_ERROR_PARAM,
} from '../../../interfaces/ninjaone.interfaces';

const NinjaOneIntegrationSettings: React.FC<{ onConnectionChange?: () => void }> = ({ onConnectionChange }) => {
  const { t } = useTranslation('msp/integrations');
  const [status, setStatus] = useState<RmmConnectionStatus | null>(null);
  const [selectedRegion, setSelectedRegion] = useState<NinjaOneRegion>('US');
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  // Both separate from `error`, which a successful status refresh clears.
  const [authorizationFailure, setAuthorizationFailure] = useState<string | null>(null);
  const [webhookFailure, setWebhookFailure] = useState<NinjaOneWebhookFailureReason | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, startRefresh] = useTransition();
  const [isDisconnecting, startDisconnectTransition] = useTransition();
  const [isSyncing, startSyncTransition] = useTransition();
  const [isSyncingDevices, startDeviceSyncTransition] = useTransition();
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [orgMappingsRefreshKey, setOrgMappingsRefreshKey] = useState(0);
  const [fleetComplianceRefreshKey, setFleetComplianceRefreshKey] = useState(0);
  const [ninjaIntegrationId, setNinjaIntegrationId] = useState<string | null>(null);

  // Credential management state
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [credentialsStatus, setCredentialsStatus] = useState<{
    hasCredentials: boolean;
    clientId?: string;
    clientSecretMasked?: string;
  }>({ hasCredentials: false });
  const [isSavingCredentials, startSaveCredentials] = useTransition();
  const [isLoadingCredentials, setIsLoadingCredentials] = useState(true);

  const refreshStatus = useCallback(() => {
    startRefresh(async () => {
      setIsLoading(true);
      try {
        const [result, idResult] = await Promise.all([
          getNinjaOneConnectionStatus(),
          getRmmIntegrationIdByProvider({ provider: 'ninjaone' }),
        ]);
        setStatus(result);
        if (idResult.success && idResult.data?.integrationId) {
          setNinjaIntegrationId(idResult.data.integrationId);
        }
        setError(null);
      } catch (err) {
        console.error('Failed to load NinjaOne connection status:', err);
        setStatus(null);
        setError(t('integrations.rmm.ninjaOne.errors.loadStatus', { defaultValue: 'Failed to load NinjaOne connection status.' }));
      } finally {
        setIsLoading(false);
        onConnectionChange?.();
      }
    });
  }, [t, onConnectionChange]);

  // Load credentials status
  const loadCredentialsStatus = useCallback(async () => {
    setIsLoadingCredentials(true);
    try {
      const result = await getNinjaOneCredentialsStatus();
      setCredentialsStatus(result);
      // If credentials exist, populate the Client ID field for display
      if (result.hasCredentials && result.clientId) {
        setClientId(result.clientId);
      }
    } catch (err) {
      console.error('Failed to load NinjaOne credentials status:', err);
    } finally {
      setIsLoadingCredentials(false);
    }
  }, []);

  // Handle saving credentials
  const handleSaveCredentials = () => {
    startSaveCredentials(async () => {
      setError(null);
      setSuccessMessage(null);
      try {
        const result = await saveNinjaOneCredentials(clientId.trim(), clientSecret.trim());
        if (result.success) {
          setSuccessMessage(t('integrations.rmm.ninjaOne.toasts.credentialsSaved', { defaultValue: 'NinjaOne API credentials saved successfully.' }));
          setClientSecret(''); // Clear the secret from the form after saving
          await loadCredentialsStatus(); // Refresh to show masked status
        } else {
          console.error('NinjaOne save credentials failed:', result.error);
          setError(result.error ?? t('integrations.rmm.ninjaOne.errors.saveCredentials', { defaultValue: 'Failed to save credentials.' }));
        }
      } catch (err) {
        console.error('NinjaOne save credentials error:', err);
        setError(t('integrations.rmm.ninjaOne.errors.saveCredentials', { defaultValue: 'Failed to save credentials.' }));
      }
    });
  };

  // Check for OAuth callback status in URL params
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const ninjaStatus = params.get('ninjaone_status');
      const ninjaError = params.get('error');
      const ninjaMessage = params.get('message');
      const webhookError = params.get(NINJAONE_WEBHOOK_ERROR_PARAM);

      if (ninjaStatus === 'success' && webhookError) {
        setWebhookFailure(webhookError === 'not_system_administrator' ? webhookError : 'registration_failed');
        setError(null);
      } else if (ninjaStatus === 'success') {
        setSuccessMessage(t('integrations.rmm.ninjaOne.toasts.connectSuccess', { defaultValue: 'Successfully connected to NinjaOne.' }));
        setError(null);
      } else if (ninjaStatus === 'failure' || ninjaError) {
        const detail = ninjaMessage ?? ninjaError ?? '';
        setAuthorizationFailure(
          detail
            ? t('integrations.rmm.ninjaOne.toasts.connectFailedWithDetail', { defaultValue: 'NinjaOne connection failed: {{detail}}', detail })
            : t('integrations.rmm.ninjaOne.toasts.connectFailed', { defaultValue: 'NinjaOne connection failed.' })
        );
        setSuccessMessage(null);
      }

      // Clean up only NinjaOne callback params, preserve tab/category
      if (ninjaStatus || ninjaError || ninjaMessage) {
        params.delete('ninjaone_status');
        params.delete('error');
        params.delete('message');
        params.delete(NINJAONE_WEBHOOK_ERROR_PARAM);
        const remaining = params.toString();
        const cleanUrl =
          window.location.pathname +
          (remaining ? `?${remaining}` : '') +
          window.location.hash;
        window.history.replaceState({}, document.title, cleanUrl);
      }
    }

    refreshStatus();
  }, [refreshStatus]);

  // Load credentials status on mount
  useEffect(() => {
    loadCredentialsStatus();
  }, [loadCredentialsStatus]);

  const startAuthorization = async (region: NinjaOneRegion) => {
    setSuccessMessage(null);
    setAuthorizationFailure(null);
    setError(null);
    try {
      const connectUrl = await getNinjaOneConnectUrl(region);
      if (!connectUrl.success || !connectUrl.url) {
        setError(connectUrl.error ?? t('integrations.rmm.ninjaOne.errors.connect', { defaultValue: 'Failed to initiate NinjaOne connection.' }));
        return;
      }

      if (typeof window !== 'undefined') {
        window.location.href = connectUrl.url;
      }
    } catch (err) {
      console.error('NinjaOne connect error:', err);
      setError(t('integrations.rmm.ninjaOne.errors.connect', { defaultValue: 'Failed to initiate NinjaOne connection.' }));
    }
  };

  const handleConnect = () => startAuthorization(selectedRegion);

  // Re-runs OAuth, which registers the webhook again, without disconnecting.
  // The region comes from the integration's own instance URL: the selector is
  // hidden while connected, and `settings.region` can outlive a region change.
  const handleReconnect = () => {
    const region = (Object.keys(NINJAONE_REGIONS) as NinjaOneRegion[])
      .find((key) => NINJAONE_REGIONS[key] === status?.instance_url);
    if (!region) {
      setSuccessMessage(null);
      setError(t('integrations.rmm.ninjaOne.errors.reconnectUnknownRegion', { defaultValue: 'The saved NinjaOne instance URL does not match a known region, so reconnecting cannot start. Disconnect, then connect again.' }));
      return;
    }
    return startAuthorization(region);
  };

  const handleDisconnect = () => {
    setShowDisconnectConfirm(false);
    startDisconnectTransition(async () => {
      setError(null);
      setSuccessMessage(null);
      try {
        const result = await disconnectNinjaOneIntegration();
        if (result.success) {
          setWebhookFailure(null);
          setAuthorizationFailure(null);
          setSuccessMessage(t('integrations.rmm.ninjaOne.toasts.disconnectSuccess', { defaultValue: 'NinjaOne connection successfully disconnected.' }));
        } else {
          console.error('NinjaOne disconnect failed:', result.error);
          setError(result.error ?? t('integrations.rmm.ninjaOne.errors.disconnect', { defaultValue: 'Failed to disconnect NinjaOne.' }));
        }
      } catch (err) {
        console.error('NinjaOne disconnect error:', err);
        setError(t('integrations.rmm.ninjaOne.errors.disconnectUnexpected', { defaultValue: 'An unexpected error occurred while disconnecting.' }));
      } finally {
        refreshStatus();
        loadCredentialsStatus(); // Reload credential status since disconnect clears them
      }
    });
  };

  const handleSyncOrganizations = () => {
    startSyncTransition(async () => {
      setError(null);
      setSuccessMessage(null);
      try {
        const result = await syncNinjaOneOrganizations();
        if (result.success) {
          setSuccessMessage(t('integrations.rmm.ninjaOne.toasts.orgSyncSuccess', {
            defaultValue: 'Organization sync completed. Processed: {{processed}}, created: {{created}}, updated: {{updated}}',
            processed: result.items_processed,
            created: result.items_created,
            updated: result.items_updated,
          }));
          // Ensure mapping list reflects newly-synced orgs.
          setOrgMappingsRefreshKey((prev) => prev + 1);
        } else {
          console.error('NinjaOne org sync failed:', result.errors);
          setError(result.errors?.join('; ') || t('integrations.rmm.ninjaOne.errors.orgSyncFailed', { defaultValue: 'Organization sync failed.' }));
        }
      } catch (err) {
        console.error('NinjaOne org sync error:', err);
        setError(t('integrations.rmm.ninjaOne.errors.orgSyncFailed', { defaultValue: 'Organization sync failed.' }));
      } finally {
        refreshStatus();
      }
    });
  };

  const handleSyncDevices = () => {
    startDeviceSyncTransition(async () => {
      setError(null);
      setSuccessMessage(null);
      try {
        const result = await triggerNinjaOneFullSync();
        if (result.success) {
          setSuccessMessage(t('integrations.rmm.ninjaOne.toasts.deviceSyncSuccess', {
            defaultValue: 'Device sync completed. Processed: {{processed}}, created: {{created}}, updated: {{updated}}',
            processed: result.items_processed,
            created: result.items_created,
            updated: result.items_updated,
          }));
          // Refresh fleet compliance to reflect newly-synced devices.
          setFleetComplianceRefreshKey((prev) => prev + 1);
        } else {
          console.error('NinjaOne device sync failed:', result.errors);
          setError(result.errors?.join('; ') || t('integrations.rmm.ninjaOne.errors.deviceSyncFailed', { defaultValue: 'Device sync failed.' }));
        }
      } catch (err) {
        console.error('NinjaOne device sync error:', err);
        setError(t('integrations.rmm.ninjaOne.errors.deviceSyncFailed', { defaultValue: 'Device sync failed.' }));
      } finally {
        refreshStatus();
      }
    });
  };

  const isConnected = status?.is_connected;
  const isActive = status?.is_active;
  const reconnectRequired = status?.reconnect_required;
  const webhookSetupRequired = isConnected && status?.webhook_setup_required;
  // A failed re-registration keeps the earlier one, so the setup flag alone can miss it.
  const reconnectEmphasized = Boolean(reconnectRequired || webhookSetupRequired || webhookFailure);

  // The line above the settings says whether NinjaOne is connected. This says what follows from it.
  const renderStatusPanel = () => {
    if (!isConnected) {
      return (
        <p className="text-sm text-muted-foreground">
          {t('integrations.rmm.ninjaOne.status.notConnected.description', { defaultValue: 'Connect your NinjaOne account to sync devices, receive alerts, and enable remote access.' })}
        </p>
      );
    }

    const hasError = status?.sync_status === 'error';

    return (
      <>
        {reconnectRequired ? (
          <Alert variant="destructive">
            <AlertDescription>
              {t('integrations.rmm.ninjaOne.status.reconnectRequiredDescription', { defaultValue: 'The NinjaOne authorization can no longer be refreshed (token expired or revoked). Reconnect to restore device sync, alerts, and remote access.' })}
            </AlertDescription>
          </Alert>
        ) : hasError ? (
          <Alert variant="warning">
            <AlertDescription>
              {t('integrations.rmm.ninjaOne.status.connectedWithErrors', { defaultValue: 'NinjaOne connected with sync errors' })}
              {status?.sync_error && <p>{status.sync_error}</p>}
            </AlertDescription>
          </Alert>
        ) : null}
        {webhookSetupRequired && (
          <Alert variant="warning" id="ninjaone-webhook-setup-alert">
            <AlertDescription>
              {t('integrations.rmm.ninjaOne.status.webhookSetupRequired', { defaultValue: 'Webhook setup is incomplete, so real-time updates from NinjaOne are not being received. Reconnect to repair it. Your saved API credentials and organization mappings are kept.' })}
            </AlertDescription>
          </Alert>
        )}
        <div className="space-y-fact text-sm text-muted-foreground">
          {status?.instance_url && (
            <p>
              {t('integrations.rmm.ninjaOne.status.instanceLabel', { defaultValue: 'Instance:' })}{' '}
              <span className="font-semibold">{status.instance_url}</span>
            </p>
          )}
          {status?.organization_count !== undefined && (
            <p>{t('integrations.rmm.ninjaOne.status.organizations', { defaultValue: '{{count}} organizations', count: status.organization_count })}</p>
          )}
          {status?.device_count !== undefined && (
            <p>{t('integrations.rmm.ninjaOne.status.devices', { defaultValue: '{{count}} devices', count: status.device_count })}</p>
          )}
          {status?.active_alert_count !== undefined && status.active_alert_count > 0 && (
            <p>{t('integrations.rmm.ninjaOne.status.activeAlerts', { defaultValue: '{{count}} active alerts', count: status.active_alert_count })}</p>
          )}
          {status?.last_sync_at && (
            <p>{t('integrations.rmm.ninjaOne.status.lastSynced', { defaultValue: 'Last synced: {{time}}', time: new Date(status.last_sync_at).toLocaleString() })}</p>
          )}
        </div>
      </>
    );
  };

  return (
    <>
      <SettingsSections>
        {(isLoading || isLoadingCredentials) && (
          <SettingsSection
            title={t('integrations.setup.connection', { defaultValue: 'Connection' })}
            description={t('integrations.rmm.ninjaOne.card.description', { defaultValue: 'Connect your NinjaOne account to synchronize devices, receive alerts, and enable remote access capabilities.' })}
          >
            <LoadingIndicator
              spinnerProps={{ size: 'sm' }}
              text={t('integrations.rmm.ninjaOne.status.checking', { defaultValue: 'Checking NinjaOne connection...' })}
            />
          </SettingsSection>
        )}
        {!(isLoading || isLoadingCredentials) && (
          <SettingsSection
            id="ninjaone-integration-settings-card"
            title={t('integrations.setup.connection', { defaultValue: 'Connection' })}
            description={t('integrations.rmm.ninjaOne.card.description', { defaultValue: 'Connect your NinjaOne account to synchronize devices, receive alerts, and enable remote access capabilities.' })}
          >
            {successMessage && (
              <Alert variant="success" id="ninjaone-success-alert">
                <AlertDescription>{successMessage}</AlertDescription>
              </Alert>
            )}

            {(error ?? authorizationFailure) && (
              <Alert variant="destructive" id="ninjaone-error-alert">
                <AlertDescription>{error ?? authorizationFailure}</AlertDescription>
              </Alert>
            )}

            {webhookFailure && (
              <Alert variant="destructive" id="ninjaone-webhook-failure-alert">
                <AlertDescription>
                  {webhookFailure === 'not_system_administrator'
                    ? t('integrations.rmm.ninjaOne.errors.webhookNotSystemAdministrator', { defaultValue: 'NinjaOne is connected, but webhook setup failed because only a NinjaOne system administrator can configure webhooks. A NinjaOne system administrator must reconnect.' })
                    : t('integrations.rmm.ninjaOne.errors.webhookRegistration', { defaultValue: 'NinjaOne is connected, but webhook setup failed. Reconnect to try again.' })}
                </AlertDescription>
              </Alert>
            )}

            {renderStatusPanel()}

            {!isConnected && (
              <>
                <SettingsPart title={t('integrations.rmm.ninjaOne.setup.title', { defaultValue: 'Setup instructions' })}>
                  <ol className="list-decimal list-inside space-y-1 text-sm text-muted-foreground">
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.login', { defaultValue: 'Log into your NinjaOne dashboard' })}</li>
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.navigate', { defaultValue: 'Navigate to Administration → Apps → API' })}</li>
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.addClient', { defaultValue: 'Click "+ Add client app" to create a new API application' })}</li>
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.platform', { defaultValue: 'Set Application Platform to "Web (PHP, Java, .Net Core, etc.)"' })}</li>
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.name', { defaultValue: 'Enter a Name (e.g., "AlgaPSA")' })}</li>
                    <li>
                      {t('integrations.rmm.ninjaOne.setup.steps.redirectUri', { defaultValue: 'Add the redirect URI:' })}{' '}
                      <Code boxed className="text-xs break-all">
                        {typeof window !== 'undefined'
                          ? `${window.location.origin}/api/integrations/ninjaone/callback`
                          : '/api/integrations/ninjaone/callback'}
                      </Code>
                    </li>
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.scopes', { defaultValue: 'Under "Scopes", check "Monitoring" and "Management"' })}</li>
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.grantTypes', { defaultValue: 'Under "Allowed grant types", check "Authorization code", "Client credentials", and "Refresh token"' })}</li>
                    <li>{t('integrations.rmm.ninjaOne.setup.steps.addAndCopy', { defaultValue: 'Click "Add" and copy the Client ID and Client Secret below' })}</li>
                  </ol>
                  <p className="text-sm text-muted-foreground">
                    {t('integrations.rmm.ninjaOne.setup.docsPrefix', { defaultValue: 'For detailed setup instructions, see' })}{' '}
                    <a
                      href="https://www.nineminds.com/documentation/setting-up-ninjaone-integration-in-alga-psa"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary underline"
                    >
                      {t('integrations.rmm.ninjaOne.setup.docsSection', { defaultValue: 'Section 10.15' })}
                    </a>{' '}
                    {t('integrations.rmm.ninjaOne.setup.docsSuffix', { defaultValue: 'in the documentation.' })}
                  </p>
                  <Button
                    id="ninjaone-open-api-settings"
                    variant="link"
                    size="sm"
                    className="h-auto p-0"
                    onClick={() => window.open('https://www.ninjaone.com/login/', '_blank')}
                  >
                    <ExternalLink className="mr-1 h-3 w-3" />
                    {t('integrations.rmm.ninjaOne.setup.openApiSettings', { defaultValue: 'Open NinjaOne API Settings' })}
                  </Button>
                </SettingsPart>

                <SettingsPart title={t('integrations.rmm.ninjaOne.credentials.title', { defaultValue: 'API credentials' })}>
                  {credentialsStatus.hasCredentials && (
                    <Alert variant="success" showIcon={false}>
                      <AlertDescription>
                        <div className="flex items-center gap-2">
                          <CheckCircle className="h-4 w-4" />
                          <span>{t('integrations.rmm.ninjaOne.credentials.saved', { defaultValue: 'Credentials saved' })}</span>
                        </div>
                        <p className="mt-1 text-xs">
                          {t('integrations.rmm.ninjaOne.credentials.clientIdLabel', { defaultValue: 'Client ID' })}: {credentialsStatus.clientId}
                          {credentialsStatus.clientSecretMasked && (
                            <> • {t('integrations.rmm.ninjaOne.credentials.secretMaskedLabel', { defaultValue: 'Secret' })}: ****{credentialsStatus.clientSecretMasked}</>
                          )}
                        </p>
                      </AlertDescription>
                    </Alert>
                  )}
                  <SettingsField
                    label={t('integrations.rmm.ninjaOne.credentials.clientIdLabel', { defaultValue: 'Client ID' })}
                    htmlFor="ninjaone-client-id"
                  >
                    <Input
                      id="ninjaone-client-id"
                      type="text"
                      placeholder={t('integrations.rmm.ninjaOne.credentials.clientIdPlaceholder', { defaultValue: 'Enter your NinjaOne client ID' })}
                      value={clientId}
                      onChange={(e) => setClientId(e.target.value)}
                    />
                  </SettingsField>
                  <SettingsField
                    label={t('integrations.rmm.ninjaOne.credentials.clientSecretLabel', { defaultValue: 'Client secret' })}
                    htmlFor="ninjaone-client-secret"
                  >
                    <div className="relative">
                      <Input
                        id="ninjaone-client-secret"
                        type={showSecret ? 'text' : 'password'}
                        placeholder={credentialsStatus.hasCredentials
                          ? t('integrations.rmm.ninjaOne.credentials.clientSecretUpdatePlaceholder', { defaultValue: 'Enter new secret to update' })
                          : t('integrations.rmm.ninjaOne.credentials.clientSecretPlaceholder', { defaultValue: 'Enter your NinjaOne client secret' })}
                        value={clientSecret}
                        onChange={(e) => setClientSecret(e.target.value)}
                        className="pr-10"
                      />
                      <Button
                        id="ninjaone-toggle-secret-visibility"
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 p-0"
                        onClick={() => setShowSecret(!showSecret)}
                      >
                        {showSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </Button>
                    </div>
                  </SettingsField>
                  <SettingsRow>
                    <Button
                      id="ninjaone-save-credentials"
                      variant="secondary"
                      onClick={handleSaveCredentials}
                      disabled={isSavingCredentials || !clientId.trim() || !clientSecret.trim()}
                    >
                      {isSavingCredentials ? (
                        <>
                          <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
                          {t('common:actions.saving')}
                        </>
                      ) : (
                        <>
                          <Save className="mr-2 h-4 w-4" />
                          {t('integrations.rmm.ninjaOne.credentials.save', { defaultValue: 'Save credentials' })}
                        </>
                      )}
                    </Button>
                  </SettingsRow>
                  <SettingsField
                    label={t('integrations.rmm.action1.region', { defaultValue: 'Region' })}
                    htmlFor="ninjaone-region-select"
                    help={t('integrations.rmm.ninjaOne.region.hint', { defaultValue: 'Select your NinjaOne region, then click ‘Connect to NinjaOne’ to authorize access.' })}
                  >
                    <CustomSelect
                      id="ninjaone-region-select"
                      value={selectedRegion}
                      onValueChange={(value) => setSelectedRegion(value as NinjaOneRegion)}
                      options={Object.entries(NINJAONE_REGIONS).map(([region, url]) => ({
                        value: region,
                        label: `${region} (${url.replace('https://', '')})`,
                      }))}
                    />
                  </SettingsField>
                </SettingsPart>
              </>
            )}

            <SettingsRow>
              {isConnected ? (
                <>
                  {/* Always offered while connected: saved credentials and mappings are kept. */}
                  <Button
                    id="ninjaone-reconnect-button"
                    variant={reconnectEmphasized ? 'default' : 'secondary'}
                    onClick={handleReconnect}
                  >
                    <Link className="mr-toolbar h-4 w-4" />
                    {t('integrations.rmm.ninjaOne.actions.reconnect', { defaultValue: 'Reconnect' })}
                  </Button>
                  <Button
                    id="ninjaone-refresh-status"
                    variant="outline"
                    onClick={refreshStatus}
                    disabled={isRefreshing}
                  >
                    {isRefreshing
                      ? t('integrations.rmm.ninjaOne.actions.refreshing', { defaultValue: 'Refreshing...' })
                      : t('integrations.rmm.ninjaOne.actions.refreshStatus', { defaultValue: 'Refresh status' })}
                  </Button>
                  <Button
                    id="ninjaone-sync-orgs"
                    variant="secondary"
                    onClick={handleSyncOrganizations}
                    disabled={isSyncing}
                  >
                    {isSyncing ? (
                      <>
                        <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
                        {t('integrations.rmm.ninjaOne.actions.syncing', { defaultValue: 'Syncing...' })}
                      </>
                    ) : (
                      <>
                        <RefreshCw className="mr-2 h-4 w-4" />
                        {t('integrations.rmm.ninjaOne.actions.syncOrganizations', { defaultValue: 'Sync organizations' })}
                      </>
                    )}
                  </Button>
                  <Button
                    id="ninjaone-sync-devices"
                    variant="secondary"
                    onClick={handleSyncDevices}
                    disabled={isSyncingDevices}
                  >
                    {isSyncingDevices ? (
                      <>
                        <Monitor className="mr-2 h-4 w-4 animate-spin" />
                        {t('integrations.rmm.ninjaOne.actions.syncingDevices', { defaultValue: 'Syncing devices...' })}
                      </>
                    ) : (
                      <>
                        <Monitor className="mr-2 h-4 w-4" />
                        {t('integrations.rmm.ninjaOne.actions.syncDevices', { defaultValue: 'Sync devices' })}
                      </>
                    )}
                  </Button>
                  <Button
                    id="ninjaone-disconnect-button"
                    variant="destructive"
                    onClick={() => setShowDisconnectConfirm(true)}
                    disabled={isDisconnecting}
                  >
                    {isDisconnecting ? (
                      <LoadingIndicator spinnerProps={{ size: 'sm' }} text={t('integrations.rmm.ninjaOne.actions.disconnecting', { defaultValue: 'Disconnecting...' })} />
                    ) : (
                      <>
                        <Unlink className="mr-2 h-4 w-4" /> {t('integrations.rmm.ninjaOne.actions.disconnect', { defaultValue: 'Disconnect' })}
                      </>
                    )}
                  </Button>
                </>
              ) : (
                <Button
                  id="ninjaone-connect-button"
                  onClick={handleConnect}
                  disabled={!credentialsStatus.hasCredentials || isLoadingCredentials}
                >
                  <Link className="mr-2 h-4 w-4" />
                  {t('integrations.rmm.ninjaOne.actions.connect', { defaultValue: 'Connect to NinjaOne' })}
                </Button>
              )}
            </SettingsRow>
          </SettingsSection>
        )}

        {/* Organization Mappings - shown when connected */}
        {isConnected && isActive && (
          <OrganizationMappingManager
            onMappingChanged={refreshStatus}
            refreshKey={orgMappingsRefreshKey}
          />
        )}

        {/* Compliance Dashboard - shown when connected */}
        {isConnected && isActive && (
          <NinjaOneComplianceDashboard refreshKey={fleetComplianceRefreshKey} />
        )}

        {/* Alert Automation - shown when connected and integration ID is known */}
        {isConnected && isActive && ninjaIntegrationId && (
          <RmmAlertAutomationSettings integrationId={ninjaIntegrationId} provider="ninjaone" />
        )}

        {/* Scheduled device sync - shown when connected */}
        {isConnected && isActive && (
          <RmmDeviceSyncSettings provider="ninjaone" onSaved={refreshStatus} />
        )}
      </SettingsSections>

      {/* Disconnect confirmation */}
      <Dialog
        id="ninjaone-disconnect"
        isOpen={showDisconnectConfirm}
        onClose={() => setShowDisconnectConfirm(false)}
        title={t('integrations.rmm.ninjaOne.disconnectModal.title', { defaultValue: 'Disconnect NinjaOne' })}
        className="max-w-md"
        footer={
          <>
            <Button id="ninjaone-disconnect-cancel-btn" variant="outline" onClick={() => setShowDisconnectConfirm(false)}>
              {t('integrations.rmm.ninjaOne.disconnectModal.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button id="ninjaone-disconnect-confirm-btn" variant="destructive" onClick={handleDisconnect}>
              {t('integrations.rmm.ninjaOne.disconnectModal.confirm', { defaultValue: 'Disconnect' })}
            </Button>
          </>
        }
      >
        <DialogDescription className="text-sm text-muted-foreground">
          {t('integrations.rmm.ninjaOne.disconnectModal.description', { defaultValue: 'Are you sure you want to disconnect NinjaOne? This will stop device synchronization and alert notifications, and remove your stored API credentials. Organization mappings will be preserved.' })}
        </DialogDescription>
      </Dialog>
    </>
  );
};

export default NinjaOneIntegrationSettings;
