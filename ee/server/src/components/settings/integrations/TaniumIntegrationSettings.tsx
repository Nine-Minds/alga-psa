'use client';

import { rmmMappingErrorMessage } from '@alga-psa/integrations/components/settings/integrations/rmmMappingErrors';
import React, { useCallback, useEffect, useMemo, useState, useTransition } from 'react';
import { buildRmmPeopleModeOptions, RmmUserContactMappingPanel } from '@alga-psa/integrations/components/settings/integrations/RmmUserContactMappingPanel';
import { RmmOrganizationClientChangeDialog } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog';
import { RmmOrganizationBillingProfileSelect } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationBillingProfileSelect';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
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
import { lookupClientsByIds, useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import type { PickerClientOption } from '@alga-psa/ui/components/AsyncClientPicker';
import type { ColumnDefinition, IContact } from '@alga-psa/types';
import {
  disconnectTaniumIntegration,
  getTaniumOrganizationMappings,
  getTaniumSettings,
  saveTaniumConfiguration,
  syncTaniumScopes,
  testTaniumConnection,
  triggerTaniumFullSync,
  updateTaniumOrganizationMapping,
} from '../../../lib/actions/integrations/taniumActions';
import { RmmDeviceSyncSettings } from '@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings';

type MappingRow = {
  mapping_id: string;
  external_organization_id: string;
  external_organization_name?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  auto_sync_assets: boolean;
  default_contact_id?: string | null;
  contact_assignment_mode?: string | null;
};

export default function TaniumIntegrationSettings() {
  const { t } = useTranslation('msp/integrations');
  const { renderQuickAddContact } = useQuickAddClient();
  const [quickAddContactFor, setQuickAddContactFor] = useState<{ mappingId: string; clientId: string } | null>(null);
  const [gatewayUrl, setGatewayUrl] = useState('');
  const [assetApiUrl, setAssetApiUrl] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [useAssetFallback, setUseAssetFallback] = useState(false);

  const [isActive, setIsActive] = useState(false);
  const [connectedAt, setConnectedAt] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<string>('pending');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [hasApiToken, setHasApiToken] = useState(false);

  const [mappings, setMappings] = useState<MappingRow[]>([]);
  // The mapped clients, resolved by id in one batch; the row pickers search on the server.
  const [knownClients, setKnownClients] = useState<PickerClientOption[]>([]);
  const [contacts, setContacts] = useState<IContact[]>([]);

  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const [isSaving, startSaving] = useTransition();
  const [isTesting, startTesting] = useTransition();
  const [isDisconnecting, startDisconnecting] = useTransition();
  const [isScopeSyncing, startScopeSyncing] = useTransition();
  const [isDeviceSyncing, startDeviceSyncing] = useTransition();

  const refresh = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [settingsResult, mappingResult, contactsResult] = await Promise.all([
        getTaniumSettings(),
        getTaniumOrganizationMappings(),
        getAllContacts('active'),
      ]);

      setContacts((contactsResult || []) as IContact[]);

      if (!settingsResult.success) {
        setError(settingsResult.error || t('integrations.rmm.tanium.errors.loadSettings'));
      } else {
        const config = settingsResult.config;
        setGatewayUrl(config?.gatewayUrl || '');
        setAssetApiUrl(config?.assetApiUrl || '');
        setUseAssetFallback(Boolean(config?.useAssetApiFallback));
        setIsActive(Boolean(config?.isActive));
        setConnectedAt(config?.connectedAt || null);
        setSyncStatus(config?.syncStatus || 'pending');
        setSyncError(config?.syncError || null);
        setHasApiToken(Boolean(settingsResult.credentials?.hasApiToken));
      }

      if (!mappingResult.success) {
        setError((prev) => prev || mappingResult.error || t('integrations.rmm.tanium.errors.loadMappings'));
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
    } catch (err) {
      console.error('Failed to load Tanium integration state:', err);
      setError(t('integrations.rmm.tanium.errors.loadState'));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const statusBadge = useMemo(() => {
    if (isActive) return <Badge variant="default">{t('integrations.rmm.tanium.status.connected')}</Badge>;
    return <Badge variant="outline">{t('integrations.rmm.tanium.status.disconnected')}</Badge>;
  }, [isActive, t]);

  const handleSave = () => {
    startSaving(async () => {
      setError(null);
      setSuccess(null);
      const result = await saveTaniumConfiguration({
        gatewayUrl,
        apiToken: apiToken.trim() || undefined,
        assetApiUrl: assetApiUrl.trim() || undefined,
        useAssetApiFallback: useAssetFallback,
      });

      if (result.success) {
        setApiToken('');
        setSuccess(t('integrations.rmm.tanium.success.configurationSaved'));
        await refresh();
      } else {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.tanium.errors.saveConfiguration')));
      }
    });
  };

  const handleTest = () => {
    startTesting(async () => {
      setError(null);
      setSuccess(null);
      const result = await testTaniumConnection();
      if (result.success) {
        setSuccess(t('integrations.rmm.tanium.success.connectionTestSucceeded'));
      } else {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.tanium.errors.testConnectionFailed')));
      }
      await refresh();
    });
  };

  const handleDisconnect = () => {
    startDisconnecting(async () => {
      setError(null);
      setSuccess(null);
      const result = await disconnectTaniumIntegration();
      if (result.success) {
        setSuccess(t('integrations.rmm.tanium.success.disconnected'));
      } else {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.tanium.errors.disconnectFailed')));
      }
      await refresh();
    });
  };

  const handleScopeSync = () => {
    startScopeSyncing(async () => {
      setError(null);
      setSuccess(null);
      const result = await syncTaniumScopes();
      if (result.success) {
        setSuccess(
          t('integrations.rmm.tanium.success.scopeDiscoveryCompleted', {
            processed: result.items_processed,
            created: result.items_created,
            updated: result.items_updated,
          })
        );
      } else {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.tanium.errors.scopeDiscoveryFailed')));
      }
      await refresh();
    });
  };

  const handleDeviceSync = () => {
    startDeviceSyncing(async () => {
      setError(null);
      setSuccess(null);
      const result = await triggerTaniumFullSync();
      if (result.success && 'items_processed' in result) {
        setSuccess(
          t('integrations.rmm.tanium.success.inventorySyncCompleted', {
            processed: result.items_processed,
            created: result.items_created,
            updated: result.items_updated,
          })
        );
      } else {
        const message = (result as any).error || t('integrations.rmm.tanium.errors.inventorySyncFailed');
        setError(message);
      }
      await refresh();
    });
  };

  // FR-G4: re-pointing an organization moves its devices, so confirm first.
  const [pendingClientChange, setPendingClientChange] = useState<{ mappingId: string; clientId: string | null } | null>(null);

  const handleMappingClientChangeConfirmed = (mappingId: string, clientId: string | null) => {
    void (async () => {
      const result = await updateTaniumOrganizationMapping({
        mappingId,
        clientId: clientId || null,
        defaultContactId: null,
      });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.tanium.errors.updateMappingFailed')));
        return;
      }
      await refresh();
    })();
  };

  const handleDefaultContactChange = (mappingId: string, contactId: string) => {
    void (async () => {
      const result = await updateTaniumOrganizationMapping({
        mappingId,
        defaultContactId: contactId || null,
      });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.tanium.errors.updateMappingFailed')));
        return;
      }
      await refresh();
    })();
  };

  // F090: the profile this organization's alert tickets are attributed to.
  const handleBillingProfileChange = (mappingId: string, billingProfileId: string | null) => {
    void (async () => {
      const result = await updateTaniumOrganizationMapping({ mappingId, billingProfileId });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.billingProfile.updateFailed', { defaultValue: 'Failed to update the billing profile' })));
        return;
      }
      await refresh();
    })();
  };

  const handlePeopleModeChange = (mappingId: string, mode: string) => {
    void (async () => {
      const result = await updateTaniumOrganizationMapping({ mappingId, contactAssignmentMode: mode });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.tanium.errors.updateMappingFailed')));
        return;
      }
      await refresh();
    })();
  };

  const peopleModeOptions = buildRmmPeopleModeOptions(t);

  const handleMappingClientChange = (mappingId: string, clientId: string | null) => {
    const current = mappings.find((m) => m.mapping_id === mappingId);
    if (clientId && current?.client_id && current.client_id !== clientId) {
      setPendingClientChange({ mappingId, clientId });
      return;
    }
    handleMappingClientChangeConfirmed(mappingId, clientId);
  };

  const pendingClientId = pendingClientChange?.clientId ?? null;
  const { clients: pendingClients } = useClientNames(pendingClientId ? [pendingClientId] : [], searchClientsForPicker, knownClients);
  const pendingClientName = pendingClientId ? pendingClients[pendingClientId]?.client_name ?? null : null;

  const columns: ColumnDefinition<MappingRow>[] = [
    {
      title: t('integrations.rmm.tanium.mappings.externalScope'),
      dataIndex: 'external_organization_name',
      render: (_v, mapping) => (
        <>
          <div className="font-medium">{mapping.external_organization_name || mapping.external_organization_id}</div>
          <div className="text-xs text-muted-foreground">{t('integrations.rmm.tanium.mappings.scopeIdLabel', { id: mapping.external_organization_id })}</div>
        </>
      ),
    },
    {
      title: t('integrations.rmm.tanium.mappings.mappedClient'),
      dataIndex: 'client_id',
      keep: 1,
      sortable: false,
      render: (_v, mapping) => (
        <ClientPicker
          id={`tanium-client-picker-${mapping.mapping_id}`}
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
      title: t('integrations.rmm.tanium.mappings.defaultContact'),
      dataIndex: 'default_contact_id',
      keep: 4,
      sortable: false,
      render: (_v, mapping) => (
        <ContactPicker
          id={`tanium-default-contact-${mapping.mapping_id}`}
          contacts={contacts}
          value={mapping.default_contact_id ?? ''}
          onValueChange={(contactId) => handleDefaultContactChange(mapping.mapping_id, contactId)}
          clientId={mapping.client_id ?? undefined}
          disabled={!mapping.client_id}
          placeholder={t('integrations.rmm.tanium.mappings.selectContact')}
          onAddNew={mapping.client_id ? () => setQuickAddContactFor({ mappingId: mapping.mapping_id, clientId: mapping.client_id! }) : undefined}
        />
      ),
    },
    {
      // FR-D8: what sync does with the device's signed-in user.
      title: t('integrations.rmm.peopleMode.label', { defaultValue: 'People' }),
      dataIndex: 'contact_assignment_mode',
      keep: 3,
      sortable: false,
      render: (_v, mapping) => (
        <CustomSelect
          id={`rmm-org-people-mode-${mapping.mapping_id}`}
          value={mapping.contact_assignment_mode ?? 'suggest'}
          onValueChange={(mode) => handlePeopleModeChange(mapping.mapping_id, mode)}
          options={peopleModeOptions}
          className="min-w-[160px]"
        />
      ),
    },
    {
      // F090: which profile this organization's alert tickets bill to.
      title: t('integrations.rmm.billingProfile.label', { defaultValue: 'Billing profile' }),
      dataIndex: 'billing_profile_id',
      keep: 5,
      sortable: false,
      render: (_v, mapping) => (
        <RmmOrganizationBillingProfileSelect
          mappingId={mapping.mapping_id}
          clientId={mapping.client_id}
          value={(mapping as { billing_profile_id?: string | null }).billing_profile_id}
          onChange={(billingProfileId) => handleBillingProfileChange(mapping.mapping_id, billingProfileId)}
        />
      ),
    },
    {
      title: t('integrations.rmm.tanium.mappings.autoSync'),
      dataIndex: 'auto_sync_assets',
      keep: 2,
      sortable: false,
      render: (_v, mapping) => (
        mapping.auto_sync_assets
          ? <Badge variant="default">{t('integrations.rmm.tanium.mappings.autoSyncEnabled')}</Badge>
          : <Badge variant="outline">{t('integrations.rmm.tanium.mappings.autoSyncDisabled')}</Badge>
      ),
    },
  ];

  return (
    <div className="space-y-6" id="tanium-integration-settings">
      <RmmOrganizationClientChangeDialog
        mappingId={pendingClientChange?.mappingId ?? null}
        pendingClientName={pendingClientName}
        isOpen={Boolean(pendingClientChange)}
        onCancel={() => setPendingClientChange(null)}
        onConfirm={() => {
          const pending = pendingClientChange;
          setPendingClientChange(null);
          if (pending) handleMappingClientChangeConfirmed(pending.mappingId, pending.clientId);
        }}
      />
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

      <Card>
        <CardHeader>
          <CardTitle>{t('integrations.rmm.tanium.connection.title')}</CardTitle>
          <CardDescription>
            {t('integrations.rmm.tanium.connection.description')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-muted-foreground">
              {t('integrations.rmm.tanium.status.label')}{statusBadge}
            </div>
            <div className="text-sm text-muted-foreground">
              {syncError
                ? t('integrations.rmm.tanium.connection.syncLabelWithError', { status: syncStatus, error: syncError })
                : t('integrations.rmm.tanium.connection.syncLabel', { status: syncStatus })}
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('integrations.rmm.tanium.fields.gatewayUrl')}</label>
              <Input
                id="tanium-gateway-url"
                value={gatewayUrl}
                onChange={(e) => setGatewayUrl(e.target.value)}
                placeholder={t('integrations.rmm.tanium.fields.gatewayUrlPlaceholder')}
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('integrations.rmm.tanium.fields.assetApiUrl')}</label>
              <Input
                id="tanium-asset-api-url"
                value={assetApiUrl}
                onChange={(e) => setAssetApiUrl(e.target.value)}
                placeholder={t('integrations.rmm.tanium.fields.assetApiUrlPlaceholder')}
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">
              {t('integrations.rmm.tanium.fields.apiToken', {
                state: hasApiToken
                  ? t('integrations.rmm.tanium.fields.apiTokenStateSaved')
                  : t('integrations.rmm.tanium.fields.apiTokenStateRequired'),
              })}
            </label>
            <Input
              id="tanium-api-token"
              type="password"
              value={apiToken}
              onChange={(e) => setApiToken(e.target.value)}
              placeholder={hasApiToken
                ? t('integrations.rmm.tanium.fields.apiTokenPlaceholderExisting')
                : t('integrations.rmm.tanium.fields.apiTokenPlaceholderNew')}
            />
          </div>

          <label className="flex items-center gap-2 text-sm">
            <input
              id="tanium-asset-fallback-enabled"
              type="checkbox"
              checked={useAssetFallback}
              onChange={(e) => setUseAssetFallback(e.target.checked)}
            />
            {t('integrations.rmm.tanium.fields.assetFallbackLabel')}
          </label>

          <div className="flex flex-wrap gap-2">
            <Button id="tanium-save-config" onClick={handleSave} disabled={isSaving || isLoading}>
              {t('integrations.rmm.tanium.actions.saveConfiguration')}
            </Button>
            <Button id="tanium-test-connection" variant="outline" onClick={handleTest} disabled={isTesting || isLoading}>
              {t('integrations.rmm.tanium.actions.testConnection')}
            </Button>
            <Button id="tanium-disconnect" variant="outline" onClick={handleDisconnect} disabled={isDisconnecting || isLoading}>
              {t('integrations.rmm.tanium.actions.disconnect')}
            </Button>
          </div>

          <div className="text-xs text-muted-foreground">
            {t('integrations.rmm.tanium.connection.connectedAt', {
              time: connectedAt ? new Date(connectedAt).toLocaleString() : t('integrations.rmm.tanium.connection.never'),
            })}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('integrations.rmm.tanium.sync.title')}</CardTitle>
          <CardDescription>
            {t('integrations.rmm.tanium.sync.description')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button id="tanium-sync-scopes" onClick={handleScopeSync} disabled={isScopeSyncing || isLoading}>
              {t('integrations.rmm.tanium.actions.discoverScopes')}
            </Button>
            <Button id="tanium-sync-devices" onClick={handleDeviceSync} disabled={isDeviceSyncing || isLoading}>
              {t('integrations.rmm.tanium.actions.runInventorySync')}
            </Button>
          </div>

          <div className="overflow-x-auto rounded-md border">
            <>
              <DataTable
                id="tanium-org-mappings"
                data={mappings}
                columns={columns}
                pagination
              />
              {/* FR-D8: one Signed-in users panel per mapped organization. */}
              {mappings
                .filter((m) => m.client_id)
                .map((m) => (
                  <div key={`signed-in-${m.mapping_id}`} className="mt-4 border-t pt-4">
                    <div className="mb-2 text-sm font-medium">
                      {m.external_organization_name || m.external_organization_id}
                    </div>
                    <RmmUserContactMappingPanel
                      mappingId={m.mapping_id}
                      clientId={m.client_id ?? null}
                      contacts={contacts}
                      idPrefix={`tanium-signed-in-${m.mapping_id}`}
                    />
                  </div>
                ))}
            </>
          </div>
        </CardContent>
      </Card>

      {isActive && (
        <RmmDeviceSyncSettings provider="tanium" onSaved={() => void refresh()} />
      )}

      {renderQuickAddContact({
        isOpen: !!quickAddContactFor,
        onClose: () => setQuickAddContactFor(null),
        onContactAdded: (newContact) => {
          setContacts((prev) => {
            const i = prev.findIndex((c) => c.contact_name_id === newContact.contact_name_id);
            if (i >= 0) { const next = [...prev]; next[i] = newContact; return next; }
            return [...prev, newContact];
          });
          if (quickAddContactFor) handleDefaultContactChange(quickAddContactFor.mappingId, newContact.contact_name_id);
          setQuickAddContactFor(null);
        },
        selectedClientId: quickAddContactFor?.clientId ?? null,
      })}
    </div>
  );
}
