'use client';

import React, { useCallback, useEffect, useState, useTransition } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { getAllContacts } from '@alga-psa/clients/actions';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { lookupClientsByIds } from '@alga-psa/ui/hooks/useClientNames';
import type { PickerClientOption } from '@alga-psa/ui/components/AsyncClientPicker';
import type { IContact, ColumnDefinition } from '@alga-psa/types';
import {
  disconnectUniFiIntegration,
  getUniFiConnectionSummary,
  getUniFiSettings,
  listUniFiSiteMappings,
  syncUniFiSites,
  triggerUniFiFullSync,
  saveUniFiAlertingSettings,
  runUniFiAlertCheckNow,
  testUniFiConnection,
  updateUniFiSiteMapping,
} from '../../../lib/actions/integrations/uniFiActions';
import UniFiCredentialsPanel, { type UniFiCredentialItem } from './UniFiCredentialsPanel';
import { RmmAlertAutomationSettings } from '@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings';
import { RmmDeviceSyncSettings } from '@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings';

type MappingRow = {
  mapping_id: string;
  external_organization_id: string;
  external_organization_name?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  default_contact_id?: string | null;
  auto_sync_assets: boolean;
  metadata?: { hostName?: string; siteId?: string } | null;
};

export default function UniFiIntegrationSettings() {
  const { t } = useTranslation('msp/integrations');

  // Keys are write-only and live in UniFiCredentialsPanel; here only labels/statuses are held.
  const [hasApiKey, setHasApiKey] = useState(false);
  const [credentialItems, setCredentialItems] = useState<UniFiCredentialItem[]>([]);
  const [unreachableConsoles, setUnreachableConsoles] = useState<Array<{ name: string }>>([]);
  const [reconnectRequired, setReconnectRequired] = useState(false);

  const [integrationId, setIntegrationId] = useState<string | null>(null);
  const [isActive, setIsActive] = useState(false);
  const [connectedAt, setConnectedAt] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<string>('pending');
  const [syncError, setSyncError] = useState<string | null>(null);

  const [mappings, setMappings] = useState<MappingRow[]>([]);
  // The mapped clients, resolved by id in one batch; the row pickers search on the server.
  const [knownClients, setKnownClients] = useState<PickerClientOption[]>([]);
  const [contacts, setContacts] = useState<IContact[]>([]);
  const { renderQuickAddContact } = useQuickAddClient();
  const [quickAddContactFor, setQuickAddContactFor] = useState<{ mappingId: string; clientId: string } | null>(null);
  const [summary, setSummary] = useState<{ mappedSites: number; devices: number; activeAlerts: number } | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const [isTesting, startTesting] = useTransition();
  const [isDisconnecting, startDisconnecting] = useTransition();
  const [isSiteSyncing, startSiteSyncing] = useTransition();
  const [isDeviceSyncing, startDeviceSyncing] = useTransition();
  const [isSavingAlerting, startSavingAlerting] = useTransition();
  const [isCheckingAlerts, startCheckingAlerts] = useTransition();
  const [graceMinutes, setGraceMinutes] = useState('5');

  const refresh = useCallback(async (background = false) => {
    if (!background) setIsLoading(true);
    if (!background) setError(null);
    try {
      const [settingsResult, mappingResult, summaryResult, contactsResult] = await Promise.all([
        getUniFiSettings(),
        listUniFiSiteMappings(),
        getUniFiConnectionSummary(),
        getAllContacts('active'),
      ]);

      setContacts(contactsResult ?? []);

      if (!settingsResult.success) {
        setError(settingsResult.error || t('integrations.rmm.unifi.errors.loadSettings', { defaultValue: 'Failed to load UniFi settings' }));
      } else {
        const config = settingsResult.config;
        setIntegrationId(config?.integrationId || null);
        setIsActive(Boolean(config?.isActive));
        setConnectedAt(config?.connectedAt || null);
        setSyncStatus(config?.syncStatus || 'pending');
        setSyncError(config?.syncError || null);
        setReconnectRequired(Boolean(config?.reconnectRequired));
        if (typeof config?.offlineGraceMinutes === 'number') setGraceMinutes(String(config.offlineGraceMinutes));
        setHasApiKey(Boolean(settingsResult.credentials?.hasApiKey));
        setCredentialItems((settingsResult.credentials?.items ?? []) as UniFiCredentialItem[]);
        setUnreachableConsoles(settingsResult.credentials?.unreachableConsoles ?? []);
      }

      if (!mappingResult.success) {
        setError((prev) => prev || mappingResult.error || t('integrations.rmm.unifi.errors.loadMappings', { defaultValue: 'Failed to load UniFi site mappings' }));
      } else {
        const mappingRows = (mappingResult.mappings || []) as MappingRow[];
        setKnownClients(
          await lookupClientsByIds(
            searchClientsForPicker,
            mappingRows.map((m) => m.client_id).filter((id): id is string => !!id),
          ),
        );
        setMappings(mappingRows);
      }

      if (!summaryResult.success) {
        setError((prev) => prev || summaryResult.error || t('integrations.rmm.unifi.errors.loadSummary', { defaultValue: 'Failed to load UniFi connection summary' }));
      } else {
        setSummary(summaryResult.summary ?? null);
      }
    } catch (err) {
      console.error('Failed to load UniFi integration state:', err);
      setError((prev) => prev || t('integrations.rmm.unifi.errors.loadState', { defaultValue: 'Failed to load UniFi integration state' }));
    } finally {
      if (!background) setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const statusBadge = reconnectRequired
    ? <Badge variant="error">{t('integrations.rmm.unifi.status.reconnectRequired', { defaultValue: 'Reconnect required' })}</Badge>
    : isActive
      ? <Badge variant="default">{t('integrations.rmm.unifi.status.connected', { defaultValue: 'Connected' })}</Badge>
      : <Badge variant="outline">{t('integrations.rmm.unifi.status.disconnected', { defaultValue: 'Not connected' })}</Badge>;
  const syncStatusLabel = syncStatus.charAt(0).toUpperCase() + syncStatus.slice(1);

  const handleTest = () => {
    startTesting(async () => {
      setError(null);
      setSuccess(null);
      const result = await testUniFiConnection();
      if (result.success) {
        setSuccess(t('integrations.rmm.unifi.success.connectionTestSucceeded', { defaultValue: 'Connection to UniFi succeeded' }));
      } else {
        setError(result.error || t('integrations.rmm.unifi.errors.testConnectionFailed', { defaultValue: 'Connection test failed' }));
      }
      await refresh(true);
    });
  };

  const handleDisconnect = () => {
    startDisconnecting(async () => {
      setError(null);
      setSuccess(null);
      const result = await disconnectUniFiIntegration();
      if (result.success) {
        setSuccess(t('integrations.rmm.unifi.success.disconnected', { defaultValue: 'UniFi integration disconnected' }));
      } else {
        setError(result.error || t('integrations.rmm.unifi.errors.disconnectFailed', { defaultValue: 'Failed to disconnect UniFi integration' }));
      }
      await refresh(true);
    });
  };

  const handleSiteSync = () => {
    startSiteSyncing(async () => {
      setError(null);
      setSuccess(null);
      const result = await syncUniFiSites();
      if (result.success && 'items_processed' in result) {
        setSuccess(
          t('integrations.rmm.unifi.success.siteSyncCompleted', {
            defaultValue: 'Site discovery completed: {{processed}} processed, {{created}} created, {{updated}} updated',
            processed: result.items_processed,
            created: result.items_created,
            updated: result.items_updated,
          })
        );
        if ('errors' in result && result.errors?.length) {
          setError(result.errors.join('; '));
        }
      } else {
        setError(('error' in result && result.error) || t('integrations.rmm.unifi.errors.siteSyncFailed', { defaultValue: 'Site discovery failed' }));
      }
      await refresh(true);
    });
  };

  const handleDeviceSync = () => {
    startDeviceSyncing(async () => {
      setError(null);
      setSuccess(null);
      const result = await triggerUniFiFullSync();
      if (result.success && 'items_processed' in result) {
        setSuccess(
          t('integrations.rmm.unifi.success.deviceSyncCompleted', {
            defaultValue: 'Device sync completed: {{processed}} processed, {{created}} created, {{updated}} updated',
            processed: result.items_processed,
            created: result.items_created,
            updated: result.items_updated,
          })
        );
        if ('errors' in result && result.errors?.length) {
          setError(result.errors.join('; '));
        }
      } else {
        setError(('error' in result && result.error) || t('integrations.rmm.unifi.errors.deviceSyncFailed', { defaultValue: 'Device sync failed' }));
      }
      await refresh(true);
    });
  };

  const handleSaveAlerting = () => {
    startSavingAlerting(async () => {
      setError(null);
      setSuccess(null);
      const trimmed = graceMinutes.trim();
      const minutes = Number(trimmed);
      if (!trimmed || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
        setError(t('integrations.rmm.unifi.errors.invalidGraceMinutes', { defaultValue: 'Enter a whole number of minutes between 0 and 1440.' }));
        return;
      }
      const result = await saveUniFiAlertingSettings({ offlineGraceMinutes: minutes });
      if (result.success) {
        setSuccess(t('integrations.rmm.unifi.success.alertingSaved', { defaultValue: 'Alerting settings saved' }));
      } else {
        setError(result.error || t('integrations.rmm.unifi.errors.saveAlertingFailed', { defaultValue: 'Failed to save alerting settings' }));
      }
      await refresh(true);
    });
  };

  const handleCheckAlerts = () => {
    startCheckingAlerts(async () => {
      setError(null);
      setSuccess(null);
      const result = await runUniFiAlertCheckNow();
      if (result.success) {
        setSuccess(t('integrations.rmm.unifi.success.alertCheckCompleted', { defaultValue: 'Offline check completed' }));
        if ('warnings' in result && result.warnings?.length) setError(result.warnings.join('; '));
      } else {
        setError(('error' in result && result.error) || t('integrations.rmm.unifi.errors.alertCheckFailed', { defaultValue: 'Offline check failed' }));
      }
      await refresh(true);
    });
  };

  const handleMappingClientChange = (mappingId: string, clientId: string | null) => {
    void (async () => {
      const result = await updateUniFiSiteMapping({ mappingId, clientId: clientId || null, defaultContactId: null });
      if (!result.success) {
        setError(result.error || t('integrations.rmm.unifi.errors.updateMappingFailed', { defaultValue: 'Failed to update mapping' }));
        return;
      }
      await refresh(true);
    })();
  };

  const handleDefaultContactChange = (mappingId: string, contactId: string) => {
    void (async () => {
      const result = await updateUniFiSiteMapping({ mappingId, defaultContactId: contactId || null });
      if (!result.success) {
        setError(result.error || t('integrations.rmm.unifi.errors.updateMappingFailed', { defaultValue: 'Failed to update mapping' }));
        return;
      }
      await refresh(true);
    })();
  };

  const columns: ColumnDefinition<MappingRow>[] = [
    {
      title: t('integrations.rmm.unifi.mappings.site', { defaultValue: 'UniFi site' }),
      dataIndex: 'external_organization_id',
      render: (_v, mapping) => (
        <>
          <div className="font-medium">{mapping.external_organization_name || mapping.external_organization_id}</div>
          {mapping.metadata?.hostName ? (
            <div className="text-xs text-muted-foreground">{mapping.metadata.hostName}</div>
          ) : null}
        </>
      ),
    },
    {
      title: t('integrations.rmm.unifi.mappings.reachedBy', { defaultValue: 'Reached by' }),
      dataIndex: 'metadata',
      keep: 3,
      sortable: false,
      render: (_v, mapping) => {
        const hostName = mapping.metadata?.hostName;
        const owner = hostName ? credentialItems.find((item) => item.consoles.includes(hostName)) : undefined;
        return owner ? owner.label : <span className="text-muted-foreground">—</span>;
      },
    },
    {
      title: t('integrations.rmm.unifi.mappings.mappedClient', { defaultValue: 'Mapped client' }),
      dataIndex: 'client_id',
      keep: 1,
      sortable: false,
      render: (_v, mapping) => (
        <ClientPicker
          id={`unifi-client-picker-${mapping.mapping_id}`}
          searchClients={searchClientsForPicker}
          knownClients={knownClients}
          selectedClientId={mapping.client_id ?? null}
          onSelect={(clientId) => handleMappingClientChange(mapping.mapping_id, clientId)}
          filterState="active"
          onFilterStateChange={() => {}}
          clientTypeFilter="all"
          onClientTypeFilterChange={() => {}}
        />
      ),
    },
    {
      title: t('integrations.rmm.unifi.mappings.defaultContact', { defaultValue: 'Default contact' }),
      dataIndex: 'default_contact_id',
      keep: 4,
      sortable: false,
      render: (_v, mapping) => (
        <ContactPicker
          id={`unifi-default-contact-${mapping.mapping_id}`}
          contacts={contacts}
          value={mapping.default_contact_id ?? ''}
          onValueChange={(contactId) => handleDefaultContactChange(mapping.mapping_id, contactId)}
          clientId={mapping.client_id ?? undefined}
          disabled={!mapping.client_id}
          placeholder={t('integrations.rmm.unifi.mappings.selectContact', { defaultValue: 'Select contact' })}
          onAddNew={mapping.client_id ? () => setQuickAddContactFor({ mappingId: mapping.mapping_id, clientId: mapping.client_id! }) : undefined}
        />
      ),
    },
    {
      title: t('integrations.rmm.unifi.mappings.autoSync', { defaultValue: 'Auto sync' }),
      dataIndex: 'auto_sync_assets',
      keep: 2,
      sortable: false,
      render: (_v, mapping) => (
        mapping.auto_sync_assets
          ? <Badge variant="default">{t('integrations.rmm.unifi.mappings.autoSyncEnabled', { defaultValue: 'Enabled' })}</Badge>
          : <Badge variant="outline">{t('integrations.rmm.unifi.mappings.autoSyncDisabled', { defaultValue: 'Disabled' })}</Badge>
      ),
    },
  ];

  return (
    <div className="space-y-6" id="unifi-integration-settings">
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {success ? (
        <Alert>
          <AlertDescription>{success}</AlertDescription>
        </Alert>
      ) : null}
      {reconnectRequired ? (
        <Alert variant="destructive" id="unifi-reconnect-alert">
          <AlertDescription>
            {t('integrations.rmm.unifi.errors.reconnectRequired', {
              defaultValue: 'UniFi rejected every saved API key. Replace a key below to resume syncing.',
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{t('integrations.rmm.unifi.connection.title', { defaultValue: 'UniFi connection' })}</CardTitle>
          <CardDescription>
            {t('integrations.rmm.unifi.connection.description', {
              defaultValue: 'Connect with one or more UniFi API keys. A Site Manager key created under Independent reaches your independent consoles; a key created under a fabric reaches only that fabric, so add one key per fabric. Local controller keys work for a controller you can reach directly. Adopted gateways, switches and access points are synced.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-muted-foreground">
              {t('integrations.rmm.unifi.status.label', { defaultValue: 'Status: ' })}{statusBadge}
            </div>
            <div className="text-sm text-muted-foreground">
              {syncError
                ? t('integrations.rmm.unifi.connection.syncLabelWithError', { defaultValue: 'Sync: {{status}} ({{error}})', status: syncStatusLabel, error: syncError })
                : t('integrations.rmm.unifi.connection.syncLabel', { defaultValue: 'Sync: {{status}}', status: syncStatusLabel })}
            </div>
          </div>

          <UniFiCredentialsPanel
            items={credentialItems}
            unreachableConsoles={unreachableConsoles}
            disabled={isLoading}
            onChanged={async (message) => {
              setError(null);
              setSuccess(message ?? null);
              await refresh(true);
            }}
            onError={(message) => {
              setSuccess(null);
              setError(message);
            }}
          />

          <div className="flex flex-wrap gap-2">
            <Button id="unifi-test-connection" variant="outline" onClick={handleTest} disabled={isTesting || isLoading || !hasApiKey}>
              {t('integrations.rmm.unifi.actions.testConnection', { defaultValue: 'Re-check all keys' })}
            </Button>
            <Button id="unifi-disconnect" variant="outline" onClick={handleDisconnect} disabled={isDisconnecting || isLoading || (!isActive && !hasApiKey)}>
              {t('integrations.rmm.unifi.actions.disconnect', { defaultValue: 'Disconnect' })}
            </Button>
          </div>

          <div className="text-xs text-muted-foreground">
            {t('integrations.rmm.unifi.connection.connectedAt', {
              defaultValue: 'Connected: {{time}}',
              time: connectedAt ? new Date(connectedAt).toLocaleString() : t('integrations.rmm.unifi.connection.never', { defaultValue: 'never' }),
            })}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('integrations.rmm.unifi.sync.title', { defaultValue: 'Sync & site mappings' })}</CardTitle>
          <CardDescription>
            {t('integrations.rmm.unifi.sync.description', {
              defaultValue: 'Discover UniFi sites and map each to a client. Devices in unmapped sites are skipped.',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button id="unifi-sync-sites" onClick={handleSiteSync} disabled={isSiteSyncing || isLoading || !isActive}>
              {t('integrations.rmm.unifi.actions.discoverSites', { defaultValue: 'Discover sites' })}
            </Button>
            <Button
              id="unifi-sync-devices"
              variant="outline"
              onClick={handleDeviceSync}
              disabled={isDeviceSyncing || isSiteSyncing || isLoading || !isActive}
            >
              {t('integrations.rmm.unifi.actions.runDeviceSync', { defaultValue: 'Run device sync' })}
            </Button>
          </div>

          {summary ? (
            <div className="text-xs text-muted-foreground">
              {t('integrations.rmm.unifi.sync.summary', {
                defaultValue: '{{mappedSites}} mapped sites · {{devices}} devices · {{activeAlerts}} active alerts',
                mappedSites: summary.mappedSites,
                devices: summary.devices,
                activeAlerts: summary.activeAlerts,
              })}
            </div>
          ) : null}

          <div className="overflow-x-auto rounded-md border">
            <DataTable id="unifi-site-mappings" data={mappings} columns={columns} pagination />
          </div>
        </CardContent>
      </Card>

      {isActive && (
        <Card>
          <CardHeader>
            <CardTitle>{t('integrations.rmm.unifi.alerting.title', { defaultValue: 'Offline alerting' })}</CardTitle>
            <CardDescription>
              {t('integrations.rmm.unifi.alerting.description', {
                defaultValue:
                  'A device that stays offline longer than the grace period opens an alert, and a ticket when your alert rules say so. The alert resolves when the device comes back online.',
              })}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="max-w-xs space-y-1">
              <label htmlFor="unifi-grace-minutes" className="text-sm font-medium">
                {t('integrations.rmm.unifi.alerting.graceMinutes', { defaultValue: 'Offline grace period (minutes)' })}
              </label>
              <Input
                id="unifi-grace-minutes"
                type="number"
                min={0}
                max={1440}
                value={graceMinutes}
                onChange={(e) => setGraceMinutes(e.target.value)}
                disabled={isSavingAlerting}
              />
              <p className="text-xs text-muted-foreground">
                {t('integrations.rmm.unifi.alerting.graceHelp', {
                  defaultValue: 'How long a device must be continuously offline before an alert is raised. Use 0 to alert immediately.',
                })}
              </p>
            </div>
            <p className="text-xs text-muted-foreground">
              {t('integrations.rmm.unifi.alerting.rulesNote', {
                defaultValue: 'Ticket creation, priorities and auto-resolve are configured in the alert rules below.',
              })}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button id="unifi-save-alerting" onClick={handleSaveAlerting} disabled={isSavingAlerting || isLoading}>
                {t('integrations.rmm.unifi.actions.saveAlerting', { defaultValue: 'Save alerting settings' })}
              </Button>
              <Button id="unifi-check-offline-now" variant="outline" onClick={handleCheckAlerts} disabled={isCheckingAlerts || isLoading}>
                {t('integrations.rmm.unifi.actions.checkOfflineNow', { defaultValue: 'Check offline devices now' })}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {isActive && (
        <RmmDeviceSyncSettings provider="unifi" onSaved={() => void refresh(true)} />
      )}
      {isActive && integrationId && <RmmAlertAutomationSettings integrationId={integrationId} provider="unifi" />}
      {renderQuickAddContact({
        isOpen: !!quickAddContactFor,
        onClose: () => setQuickAddContactFor(null),
        onContactAdded: (newContact) => {
          setContacts((prev) => {
            const i = prev.findIndex((c) => c.contact_name_id === newContact.contact_name_id);
            if (i >= 0) {
              const next = [...prev];
              next[i] = newContact;
              return next;
            }
            return [...prev, newContact];
          });
          if (quickAddContactFor) {
            handleDefaultContactChange(quickAddContactFor.mappingId, newContact.contact_name_id);
          }
          setQuickAddContactFor(null);
        },
        selectedClientId: quickAddContactFor?.clientId ?? null,
      })}
    </div>
  );
}
