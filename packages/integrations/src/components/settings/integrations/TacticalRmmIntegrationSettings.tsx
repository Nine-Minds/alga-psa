'use client';

import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { rmmMappingErrorMessage } from './rmmMappingErrors';
import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { buildRmmPeopleModeOptions, RmmUserContactMappingPanel } from './RmmUserContactMappingPanel';
import { RmmOrganizationClientChangeDialog } from './RmmOrganizationClientChangeDialog';
import { RmmOrganizationBillingProfileSelect } from './RmmOrganizationBillingProfileSelect';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Switch } from '@alga-psa/ui/components/Switch';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Eye, EyeOff, RefreshCw, Save, Unlink } from 'lucide-react';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { useQuickAddClient } from '@alga-psa/ui/context';
import {
  backfillTacticalRmmAlerts,
  disconnectTacticalRmmIntegration,
  getTacticalRmmConnectionSummary,
  getTacticalRmmSettings,
  getTacticalRmmWebhookInfo,
  rotateTacticalRmmWebhookSecret,
  ingestTacticalRmmSoftwareInventory,
  listTacticalRmmOrganizationMappings,
  saveTacticalRmmConfiguration,
  syncTacticalRmmOrganizations,
  syncTacticalRmmDevices,
  testTacticalRmmConnection,
  updateTacticalRmmOrganizationMapping,
} from '../../../actions/integrations/tacticalRmmActions';
import { getRmmIntegrationIdByProvider } from '../../../actions/integrations/rmmAlertRuleActions';
import type { TacticalRmmAuthMode } from '../../../lib/rmm/tacticalrmm/shared';
import { RmmAlertAutomationSettings } from './RmmAlertAutomationSettings';
import { RmmDeviceSyncSettings } from './RmmDeviceSyncSettings';
import type { IContact, ColumnDefinition } from '@alga-psa/types';
import { getIntegrationContacts } from '../../../actions/clientLookupActions';
import { useClientPickerSearch } from '@alga-psa/ui/context';
import { lookupClientsByIds, useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import type { PickerClientOption } from '@alga-psa/ui/components/AsyncClientPicker';
import {
  SettingsFact,
  SettingsFacts,
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsSections,
} from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

function getActionFailureMessage(result: { error?: string } | null | undefined, fallback: string): string {
  return result?.error || fallback;
}

export function TacticalRmmIntegrationSettings({ onConnectionChange }: {
  /** The connection may have changed; the line above the settings shows its state. */
  onConnectionChange?: () => void;
} = {}) {
  const { t } = useTranslation('msp/integrations');
  const { toast } = useToast();

  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [syncingOrgs, setSyncingOrgs] = React.useState(false);
  const [syncingDevices, setSyncingDevices] = React.useState(false);
  const [backfillingAlerts, setBackfillingAlerts] = React.useState(false);
  const [ingestingSoftware, setIngestingSoftware] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);

  const [instanceUrl, setInstanceUrl] = React.useState('');
  const [authMode, setAuthMode] = React.useState<TacticalRmmAuthMode>('api_key');

  const [apiKey, setApiKey] = React.useState('');
  const [username, setUsername] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [totpCode, setTotpCode] = React.useState('');

  const [showApiKey, setShowApiKey] = React.useState(false);
  const [showPassword, setShowPassword] = React.useState(false);

  const [credentialsStatus, setCredentialsStatus] = React.useState<{
    hasApiKey: boolean;
    apiKeyMasked?: string;
    hasKnoxCredentials: boolean;
    username?: string;
    hasKnoxToken: boolean;
    knoxTokenMasked?: string;
  } | null>(null);

  const [totpRequired, setTotpRequired] = React.useState(false);

  const [connectionSummary, setConnectionSummary] = React.useState<Awaited<ReturnType<typeof getTacticalRmmConnectionSummary>>['summary'] | null>(null);
  const [orgMappings, setOrgMappings] = React.useState<NonNullable<Awaited<ReturnType<typeof listTacticalRmmOrganizationMappings>>['mappings']>>([]);
  // The mapped clients, resolved by id in one batch; the row pickers search on the server through the shell's searcher.
  const { searchClients } = useClientPickerSearch();
  const [knownClients, setKnownClients] = React.useState<PickerClientOption[]>([]);
  const [contacts, setContacts] = React.useState<IContact[]>([]);
  const { renderQuickAddContact } = useQuickAddClient();
  const [quickAddContactFor, setQuickAddContactFor] = React.useState<{ mappingId: string; clientId: string } | null>(null);
  const [clientFilterState, setClientFilterState] = React.useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = React.useState<'all' | 'company' | 'individual'>('all');
  const [webhookInfo, setWebhookInfo] = React.useState<Awaited<ReturnType<typeof getTacticalRmmWebhookInfo>>['webhook'] | null>(null);
  // Null until the first answer, so nothing claims a denial that has not happened.
  const [webhookProblem, setWebhookProblem] = React.useState<Awaited<ReturnType<typeof getTacticalRmmWebhookInfo>>['code'] | null>(null);
  const [confirmWebhookRotation, setConfirmWebhookRotation] = React.useState(false);
  const [showWebhookSecret, setShowWebhookSecret] = React.useState(false);
  const [integrationId, setIntegrationId] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    setSuccess(null);
    try {
      const [res, summaryRes, idRes] = await Promise.all([
        getTacticalRmmSettings(),
        getTacticalRmmConnectionSummary(),
        getRmmIntegrationIdByProvider({ provider: 'tacticalrmm' }),
      ]);
      if (!res.success) {
        setError(getActionFailureMessage(res, t('integrations.rmm.tactical.errors.loadSettings', { defaultValue: 'Failed to load Tactical RMM settings' })));
        return;
      }

      setInstanceUrl(res.config?.instanceUrl || '');
      setAuthMode(res.config?.authMode || 'api_key');
      setCredentialsStatus(res.credentials || null);
      setConnectionSummary(summaryRes.success ? (summaryRes.summary || null) : null);
      if (idRes.success && idRes.data?.integrationId) setIntegrationId(idRes.data.integrationId);

      if (res.credentials?.username) setUsername(res.credentials.username);
    } finally {
      setLoading(false);
      onConnectionChange?.();
    }
  }, [t, onConnectionChange]);

  const loadOrgMappings = React.useCallback(async () => {
    const res = await listTacticalRmmOrganizationMappings();
    if (!res.success) {
      setError(getActionFailureMessage(res, t('integrations.rmm.tactical.errors.loadOrgMappings', { defaultValue: 'Failed to load organization mappings' })));
      return;
    }
    const mappings = res.mappings || [];
    if (searchClients) {
      setKnownClients(
        await lookupClientsByIds(
          searchClients,
          mappings.map((m) => m.client_id).filter((id): id is string => !!id),
        ),
      );
    }
    setOrgMappings(mappings);
  }, [t, searchClients]);

  React.useEffect(() => {
    load();
  }, [load]);

  React.useEffect(() => {
    void loadOrgMappings();
  }, [loadOrgMappings]);

  const showWebhookResult = React.useCallback((res?: Awaited<ReturnType<typeof getTacticalRmmWebhookInfo>>) => {
    setShowWebhookSecret(false);
    setWebhookInfo(res?.success ? res.webhook ?? null : null);
    setWebhookProblem(res?.success ? null : res?.code ?? 'unavailable');
  }, []);

  const loadWebhookInfo = React.useCallback(async () => {
    try {
      showWebhookResult(await getTacticalRmmWebhookInfo());
    } catch {
      showWebhookResult();
    }
  }, [showWebhookResult]);

  const rotateWebhook = async () => {
    try {
      const result = await rotateTacticalRmmWebhookSecret();
      showWebhookResult(result);
      setConfirmWebhookRotation(false);
      if (result.success) return;
    } catch {
      showWebhookResult();
      setConfirmWebhookRotation(false);
    }
    toast({
      title: t('integrations.rmm.tactical.webhook.rotateFailed', { defaultValue: 'Webhook rotation failed' }),
      variant: 'destructive',
    });
  };

  React.useEffect(() => {
    void loadWebhookInfo();
  }, [loadWebhookInfo]);

  React.useEffect(() => {
    const run = async () => {
      try {
        setContacts(((await getIntegrationContacts(false)) as any) ?? []);
      } catch (e) {
        setContacts([]);
      }
    };
    void run();
  }, []);

  const canSave = instanceUrl.trim() && (
    authMode === 'api_key'
      ? apiKey.trim().length > 0
      : username.trim().length > 0 && password.trim().length > 0
  );

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSuccess(null);
    setTotpRequired(false);
    try {
      const res = await saveTacticalRmmConfiguration({
        instanceUrl,
        authMode,
        apiKey: authMode === 'api_key' ? apiKey : undefined,
        username: authMode === 'knox' ? username : undefined,
        password: authMode === 'knox' ? password : undefined,
      });
      if (!res.success) {
        const message = getActionFailureMessage(res, t('integrations.rmm.tactical.errors.saveConfig', { defaultValue: 'Failed to save Tactical RMM configuration' }));
        setError(message);
        toast({ title: t('integrations.rmm.tactical.toasts.saveFailedTitle', { defaultValue: 'Save failed' }), description: message, variant: 'destructive' });
        return;
      }

      setSuccess(t('integrations.rmm.tactical.success.saved', { defaultValue: 'Tactical RMM configuration saved.' }));
      toast({ title: t('integrations.rmm.tactical.toasts.savedTitle', { defaultValue: 'Saved' }), description: t('integrations.rmm.tactical.toasts.savedDescription', { defaultValue: 'Tactical RMM configuration updated.' }) });

      // Clear sensitive fields after save; status will reflect what is stored.
      setApiKey('');
      setPassword('');
      await load();
      await loadWebhookInfo();
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await testTacticalRmmConnection(totpRequired ? { totpCode } : undefined);
      if (!res.success) {
        if (res.totpRequired) {
          setTotpRequired(true);
          setError(t('integrations.rmm.tactical.errors.totpRequired', { defaultValue: 'TOTP is required. Enter your current code and test again.' }));
          return;
        }
        const message = getActionFailureMessage(res, t('integrations.rmm.tactical.errors.connectionTest', { defaultValue: 'Connection test failed' }));
        setError(message);
        toast({ title: t('integrations.rmm.tactical.toasts.connectionFailedTitle', { defaultValue: 'Connection failed' }), description: message, variant: 'destructive' });
        return;
      }

      setTotpRequired(false);
      setTotpCode('');
      setSuccess(t('integrations.rmm.tactical.success.connection', { defaultValue: 'Connection successful.' }));
      toast({ title: t('integrations.rmm.tactical.toasts.connectedTitle', { defaultValue: 'Connected' }), description: t('integrations.rmm.tactical.toasts.connectedDescription', { defaultValue: 'Tactical RMM connection verified.' }) });
      await load();
      await loadWebhookInfo();
    } finally {
      setTesting(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    setError(null);
    setSuccess(null);
    setTotpRequired(false);
    try {
      const res = await disconnectTacticalRmmIntegration();
      if (!res.success) {
        const message = getActionFailureMessage(res, t('integrations.rmm.tactical.errors.disconnect', { defaultValue: 'Disconnect failed' }));
        setError(message);
        toast({ title: t('integrations.rmm.tactical.toasts.disconnectFailedTitle', { defaultValue: 'Disconnect failed' }), description: message, variant: 'destructive' });
        return;
      }
      setSuccess(t('integrations.rmm.tactical.success.disconnected', { defaultValue: 'Disconnected.' }));
      toast({ title: t('integrations.rmm.tactical.toasts.disconnectedTitle', { defaultValue: 'Disconnected' }), description: t('integrations.rmm.tactical.toasts.disconnectedDescription', { defaultValue: 'Tactical RMM credentials cleared.' }) });
      setApiKey('');
      setPassword('');
      setTotpCode('');
      await load();
    } finally {
      setDisconnecting(false);
    }
  };

  const handleSyncOrganizations = async () => {
    setSyncingOrgs(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await syncTacticalRmmOrganizations();
      if (!res.success) {
        const message = getActionFailureMessage(res, t('integrations.rmm.tactical.errors.syncOrgs', { defaultValue: 'Organization sync failed' }));
        setError(message);
        toast({ title: t('integrations.rmm.tactical.toasts.syncFailedTitle', { defaultValue: 'Sync failed' }), description: message, variant: 'destructive' });
        return;
      }
      setSuccess(
        t('integrations.rmm.tactical.success.orgSyncCompleted', { defaultValue: 'Organization sync completed. Processed: {{processed}}, created: {{created}}, updated: {{updated}}, failed: {{failed}}', processed: res.items_processed, created: res.items_created, updated: res.items_updated, failed: res.items_failed })
      );
      if (res.errors?.length) {
        setError(t('integrations.rmm.tactical.errors.someOrgsFailed', { defaultValue: 'Some organizations failed to sync: {{errors}}', errors: res.errors.slice(0, 3).join('; ') }));
      }
      toast({ title: t('integrations.rmm.tactical.toasts.orgsSyncedTitle', { defaultValue: 'Organizations synced' }), description: t('integrations.rmm.tactical.toasts.orgsSyncedDescription', { defaultValue: 'Tactical clients have been synced into org mappings.' }) });
      await load();
    } finally {
      setSyncingOrgs(false);
    }
  };

  const handleSyncDevices = async () => {
    setSyncingDevices(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await syncTacticalRmmDevices();
      if (!res.success) {
        const message = getActionFailureMessage(res, t('integrations.rmm.tactical.errors.syncDevices', { defaultValue: 'Device sync failed' }));
        setError(message);
        toast({ title: t('integrations.rmm.tactical.toasts.syncFailedTitle', { defaultValue: 'Sync failed' }), description: message, variant: 'destructive' });
        return;
      }
      setSuccess(
        t('integrations.rmm.tactical.success.deviceSyncCompleted', { defaultValue: 'Device sync completed. Processed: {{processed}}, created: {{created}}, updated: {{updated}}, deleted: {{deleted}}, failed: {{failed}}', processed: res.items_processed, created: res.items_created, updated: res.items_updated, deleted: res.items_deleted, failed: res.items_failed })
      );
      if (res.errors?.length) {
        setError(t('integrations.rmm.tactical.errors.someDevicesFailed', { defaultValue: 'Some devices failed to sync: {{errors}}', errors: res.errors.slice(0, 3).join('; ') }));
      }
      toast({ title: t('integrations.rmm.tactical.toasts.devicesSyncedTitle', { defaultValue: 'Devices synced' }), description: t('integrations.rmm.tactical.toasts.devicesSyncedDescription', { defaultValue: 'Tactical agents have been synced into assets.' }) });
      await load();
    } finally {
      setSyncingDevices(false);
    }
  };

  const handleUpdateMapping = async (mappingId: string, patch: { clientId?: string | null; defaultContactId?: string | null; autoSyncAssets?: boolean; contactAssignmentMode?: string; billingProfileId?: string | null }) => {
    setError(null);
    const res = await updateTacticalRmmOrganizationMapping({
      mappingId,
      clientId: patch.clientId,
      defaultContactId: patch.defaultContactId,
      autoSyncAssets: patch.autoSyncAssets,
      contactAssignmentMode: patch.contactAssignmentMode,
      billingProfileId: patch.billingProfileId,
    });
    if (!res.success) {
      const message = rmmMappingErrorMessage(
        t,
        res.error,
        t('integrations.rmm.tactical.errors.updateMapping', { defaultValue: 'Failed to update mapping' }),
      );
      setError(message);
      toast({ title: t('integrations.rmm.tactical.toasts.updateFailedTitle', { defaultValue: 'Update failed' }), description: message, variant: 'destructive' });
      return;
    }
    await loadOrgMappings();
  };

  const peopleModeOptions = buildRmmPeopleModeOptions(t);

  // FR-G4: re-pointing an organization moves its devices, so confirm first.
  const [pendingClientChange, setPendingClientChange] = React.useState<{ mappingId: string; clientId: string | null } | null>(null);
  const pendingClientId = pendingClientChange?.clientId ?? null;
  const { clients: pendingClients } = useClientNames(pendingClientId ? [pendingClientId] : [], searchClients, knownClients);
  const pendingClientName = pendingClientId ? pendingClients[pendingClientId]?.client_name ?? null : null;

  const handleClientChange = (mappingId: string, clientId: string | null) => {
    const current = orgMappings.find((m) => m.mapping_id === mappingId);
    if (clientId && current?.client_id && current.client_id !== clientId) {
      setPendingClientChange({ mappingId, clientId });
      return;
    }
    void handleUpdateMapping(mappingId, { clientId, defaultContactId: null });
  };

  const handleDefaultContactChange = (mappingId: string, contactId: string) =>
    handleUpdateMapping(mappingId, { defaultContactId: contactId || null });

  const handleBackfillAlerts = async () => {
    setBackfillingAlerts(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await backfillTacticalRmmAlerts();
      if (!res.success) {
        const message = getActionFailureMessage(res, t('integrations.rmm.tactical.errors.backfillAlerts', { defaultValue: 'Alert backfill failed' }));
        setError(message);
        toast({ title: t('integrations.rmm.tactical.toasts.backfillFailedTitle', { defaultValue: 'Backfill failed' }), description: message, variant: 'destructive' });
        return;
      }
      setSuccess(
        t('integrations.rmm.tactical.success.alertBackfillCompleted', { defaultValue: 'Alert backfill completed. Processed: {{processed}}, created: {{created}}, updated: {{updated}}, failed: {{failed}}', processed: res.items_processed, created: res.items_created, updated: res.items_updated, failed: res.items_failed })
      );
      if (res.errors?.length) {
        setError(t('integrations.rmm.tactical.errors.someAlertsFailed', { defaultValue: 'Some alerts failed to upsert: {{errors}}', errors: res.errors.slice(0, 3).join('; ') }));
      }
      toast({ title: t('integrations.rmm.tactical.toasts.alertsSyncedTitle', { defaultValue: 'Alerts synced' }), description: t('integrations.rmm.tactical.toasts.alertsSyncedDescription', { defaultValue: 'Tactical alerts have been backfilled.' }) });
      await load();
    } finally {
      setBackfillingAlerts(false);
    }
  };

  const handleIngestSoftware = async () => {
    setIngestingSoftware(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await ingestTacticalRmmSoftwareInventory();
      if (!res.success) {
        const message = getActionFailureMessage(res, t('integrations.rmm.tactical.errors.ingestSoftware', { defaultValue: 'Software ingestion failed' }));
        setError(message);
        toast({ title: t('integrations.rmm.tactical.toasts.ingestionFailedTitle', { defaultValue: 'Ingestion failed' }), description: message, variant: 'destructive' });
        return;
      }
      setSuccess(
        t('integrations.rmm.tactical.success.softwareIngestionCompleted', { defaultValue: 'Software ingestion completed. Processed: {{processed}}, installed/updated: {{created}}, assets updated: {{updated}}, failed: {{failed}}', processed: res.items_processed, created: res.items_created, updated: res.items_updated, failed: res.items_failed })
      );
      if (res.errors?.length) {
        setError(t('integrations.rmm.tactical.errors.someSoftwareFailed', { defaultValue: 'Some software rows failed to ingest: {{errors}}', errors: res.errors.slice(0, 3).join('; ') }));
      }
      toast({ title: t('integrations.rmm.tactical.toasts.softwareIngestedTitle', { defaultValue: 'Software ingested' }), description: t('integrations.rmm.tactical.toasts.softwareIngestedDescription', { defaultValue: 'Cached Tactical software inventory has been ingested.' }) });
      await load();
    } finally {
      setIngestingSoftware(false);
    }
  };

  const orgMappingColumns: ColumnDefinition<(typeof orgMappings)[number]>[] = [
    {
      title: t('integrations.rmm.tactical.mappings.org', { defaultValue: 'Tactical organization' }),
      dataIndex: 'external_organization_name',
      kind: 'name',
      render: (_v, m) => (
        <div className="min-w-0">
          <div className="text-sm font-medium truncate">
            {m.external_organization_name || m.external_organization_id}
          </div>
          <div className="text-xs text-muted-foreground truncate">
            {t('integrations.rmm.tactical.tacticalIdLabel', { defaultValue: 'Tactical ID: {{id}}', id: m.external_organization_id })}
          </div>
        </div>
      ),
    },
    {
      title: t('integrations.rmm.tactical.mappings.client', { defaultValue: 'Alga client' }),
      dataIndex: 'client_id',
      kind: 'control',
      keep: 1,
      sortable: false,
      render: (_v, m) => (
        <ClientPicker
          id={`tacticalrmm-org-client-picker-${m.mapping_id}`}
          knownClients={knownClients}
          selectedClientId={m.client_id || null}
          onSelect={(clientId) => handleClientChange(m.mapping_id, clientId)}
          filterState={clientFilterState}
          onFilterStateChange={setClientFilterState}
          clientTypeFilter={clientTypeFilter}
          onClientTypeFilterChange={setClientTypeFilter}
          placeholder={t('integrations.rmm.tactical.client.select', { defaultValue: 'Select client' })}
          fitContent
          triggerVariant="outline"
          triggerSize="sm"
          className="w-full"
        />
      ),
    },
    {
      title: t('integrations.rmm.tactical.mappings.defaultContact', { defaultValue: 'Default contact' }),
      dataIndex: 'default_contact_id',
      kind: 'control',
      keep: 4,
      sortable: false,
      render: (_v, m) => (
        <ContactPicker
          id={`tacticalrmm-default-contact-${m.mapping_id}`}
          contacts={contacts}
          value={m.default_contact_id ?? ''}
          onValueChange={(contactId) => handleDefaultContactChange(m.mapping_id, contactId)}
          clientId={m.client_id ?? undefined}
          disabled={!m.client_id}
          buttonWidth="fit"
          placeholder={t('integrations.rmm.tactical.contact.select', { defaultValue: 'Select contact' })}
          className="w-full"
          onAddNew={m.client_id ? () => setQuickAddContactFor({ mappingId: m.mapping_id, clientId: m.client_id! }) : undefined}
        />
      ),
    },
    {
      // FR-D8: what sync does with the device's signed-in user.
      title: t('integrations.rmm.peopleMode.label', { defaultValue: 'People' }),
      dataIndex: 'contact_assignment_mode',
      kind: 'control',
      keep: 3,
      sortable: false,
      render: (_v, m) => (
        <CustomSelect
          id={`rmm-org-people-mode-${m.mapping_id}`}
          value={m.contact_assignment_mode ?? 'suggest'}
          onValueChange={(mode) => handleUpdateMapping(m.mapping_id, { contactAssignmentMode: mode })}
          options={peopleModeOptions}
        />
      ),
    },
    {
      // F090: which profile this organization's alert tickets bill to.
      title: t('integrations.rmm.billingProfile.label', { defaultValue: 'Billing profile' }),
      dataIndex: 'billing_profile_id',
      kind: 'control',
      keep: 5,
      sortable: false,
      render: (_v, m) => (
        <RmmOrganizationBillingProfileSelect
          mappingId={m.mapping_id}
          clientId={m.client_id}
          value={m.billing_profile_id}
          onChange={(billingProfileId) => handleUpdateMapping(m.mapping_id, { billingProfileId })}
        />
      ),
    },
    {
      title: t('integrations.rmm.tactical.autoSync', { defaultValue: 'Auto-sync' }),
      dataIndex: 'auto_sync_assets',
      kind: 'selection',
      keep: 2,
      sortable: false,
      render: (_v, m) => (
        <Switch
          id={`tacticalrmm-org-autosync-${m.mapping_id}`}
          checked={Boolean(m.auto_sync_assets)}
          onCheckedChange={(checked) => handleUpdateMapping(m.mapping_id, { autoSyncAssets: checked })}
        />
      ),
    },
  ];

  return (
    <>
    <RmmOrganizationClientChangeDialog
      mappingId={pendingClientChange?.mappingId ?? null}
      pendingClientName={pendingClientName}
      isOpen={Boolean(pendingClientChange)}
      onCancel={() => setPendingClientChange(null)}
      onConfirm={() => {
        const pending = pendingClientChange;
        setPendingClientChange(null);
        if (pending) void handleUpdateMapping(pending.mappingId, { clientId: pending.clientId, defaultContactId: null });
      }}
    />
    <SettingsSections>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {success && (
        <Alert>
          <AlertDescription>{success}</AlertDescription>
        </Alert>
      )}

      <SettingsSection
        id="tacticalrmm-integration-settings-card"
        title={t('integrations.setup.connection', { defaultValue: 'Connection' })}
        description={t('integrations.rmm.tactical.description', { defaultValue: 'Connect Tactical RMM to sync assets and ingest alerts.' })}
        actions={(
          <Button
            id="tacticalrmm-refresh-status"
            type="button"
            variant="outline"
            size="sm"
            onClick={load}
            disabled={loading || saving || testing || disconnecting}
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
            {t('integrations.rmm.tactical.actions.refresh', { defaultValue: 'Refresh' })}
          </Button>
        )}
      >
        {connectionSummary && (
          <SettingsFacts>
            <SettingsFact label={t('integrations.rmm.tactical.fields.instanceUrl', { defaultValue: 'Instance URL' })}>
              {connectionSummary.instanceUrl || t('integrations.rmm.tactical.status.instanceUrlNotSet', { defaultValue: 'Instance URL not set' })}
            </SettingsFact>
            {connectionSummary.authMode && (
              <SettingsFact label={t('integrations.rmm.tactical.auth.mode', { defaultValue: 'Authentication' })}>
                {connectionSummary.authMode === 'api_key' ? t('integrations.rmm.tactical.auth.apiKey', { defaultValue: 'API key' }) : t('integrations.rmm.tactical.auth.knox', { defaultValue: 'Knox' })}
              </SettingsFact>
            )}
            <SettingsFact label={t('integrations.rmm.tactical.counts.mappedOrgs', { defaultValue: 'Mapped orgs' })}>{connectionSummary.counts.mappedOrganizations}</SettingsFact>
            <SettingsFact label={t('integrations.rmm.tactical.counts.syncedDevices', { defaultValue: 'Synced devices' })}>{connectionSummary.counts.syncedDevices}</SettingsFact>
            <SettingsFact label={t('integrations.rmm.tactical.counts.activeAlerts', { defaultValue: 'Active alerts' })}>{connectionSummary.counts.activeAlerts}</SettingsFact>
            <SettingsFact label={t('integrations.rmm.tactical.counts.lastSync', { defaultValue: 'Last sync' })}>
              {connectionSummary.lastSyncAt ? new Date(connectionSummary.lastSyncAt).toLocaleString() : t('integrations.rmm.tactical.counts.never', { defaultValue: 'Never' })}
            </SettingsFact>
          </SettingsFacts>
        )}

        {connectionSummary?.syncError && (
          <div className="text-sm text-destructive">
            {t('integrations.rmm.tactical.lastError', { defaultValue: 'Last error: {{error}}', error: connectionSummary.syncError })}
          </div>
        )}

        <SettingsField
          label={t('integrations.rmm.tactical.fields.instanceUrl', { defaultValue: 'Instance URL' })}
          htmlFor="tacticalrmm-instance-url"
          help={t('integrations.rmm.tactical.fields.instanceUrlHelp', { defaultValue: 'Use your Tactical API host — the api. subdomain, e.g. https://api.example.com. Not the dashboard (rmm.) URL, and no trailing /api.' })}
        >
          <Input
            id="tacticalrmm-instance-url"
            placeholder="https://api.example.com"
            value={instanceUrl}
            onChange={(e) => setInstanceUrl(e.target.value)}
            disabled={loading || saving || disconnecting}
          />
        </SettingsField>

        <Alert variant="info">
          <AlertDescription>
            {t('integrations.rmm.tactical.fields.betaApiNote', { defaultValue: "Requires Tactical's Beta API to be enabled on the server: set BETA_API_ENABLED = True in Tactical, then restart it. Without the Beta API, the connection test and sync will fail." })}
          </AlertDescription>
        </Alert>

        <SettingsField
          label={t('integrations.rmm.tactical.auth.mode', { defaultValue: 'Authentication' })}
          htmlFor="tacticalrmm-auth-mode"
        >
          <CustomSelect
            id="tacticalrmm-auth-mode"
            value={authMode}
            onValueChange={(v) => {
              setAuthMode(v as TacticalRmmAuthMode);
              setTotpRequired(false);
              setTotpCode('');
              setError(null);
              setSuccess(null);
            }}
            options={[
              { value: 'api_key', label: t('integrations.rmm.tactical.auth.apiKey', { defaultValue: 'API key' }) },
              { value: 'knox', label: t('integrations.rmm.tactical.auth.knoxOption', { defaultValue: 'Username/password (Knox token)' }) },
            ]}
          />
        </SettingsField>

        {authMode === 'api_key' ? (
          <SettingsField
            label={t('integrations.rmm.tactical.auth.apiKey', { defaultValue: 'API key' })}
            htmlFor="tacticalrmm-api-key"
          >
            <div className="flex items-center gap-2">
              <Input
                id="tacticalrmm-api-key"
                type={showApiKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={credentialsStatus?.apiKeyMasked ? credentialsStatus.apiKeyMasked : t('integrations.rmm.tactical.auth.enterApiKey', { defaultValue: 'Enter API key' })}
                disabled={loading || saving || disconnecting}
              />
              <Button
                id="tacticalrmm-toggle-api-key-visibility"
                type="button"
                variant="outline"
                onClick={() => setShowApiKey((s) => !s)}
                disabled={loading || saving || disconnecting}
              >
                {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
            </div>
            {credentialsStatus?.hasApiKey && (
              <div className="text-sm text-muted-foreground">
                {t('integrations.rmm.tactical.auth.saved', { defaultValue: 'Saved: {{value}}', value: credentialsStatus.apiKeyMasked })}
              </div>
            )}
          </SettingsField>
        ) : (
          <div className="space-y-field">
            <SettingsField
              label={t('integrations.rmm.tactical.auth.username', { defaultValue: 'Username' })}
              htmlFor="tacticalrmm-username"
            >
              <Input
                id="tacticalrmm-username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={t('integrations.rmm.tactical.auth.enterUsername', { defaultValue: 'Enter username' })}
                disabled={loading || saving || disconnecting}
              />
            </SettingsField>
            <SettingsField
              label={t('integrations.rmm.tactical.auth.password', { defaultValue: 'Password' })}
              htmlFor="tacticalrmm-password"
            >
              <div className="flex items-center gap-2">
                <Input
                  id="tacticalrmm-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={credentialsStatus?.hasKnoxCredentials
                    ? t('integrations.rmm.tactical.auth.savedEnterToUpdate', { defaultValue: 'Saved (enter to update)' })
                    : t('integrations.rmm.tactical.auth.enterPassword', { defaultValue: 'Enter password' })}
                  disabled={loading || saving || disconnecting}
                />
                <Button
                  id="tacticalrmm-toggle-password-visibility"
                  type="button"
                  variant="outline"
                  onClick={() => setShowPassword((s) => !s)}
                  disabled={loading || saving || disconnecting}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
              </div>
            </SettingsField>
            {totpRequired && (
              <SettingsField
                label={t('integrations.rmm.tactical.auth.totp', { defaultValue: 'TOTP code' })}
                htmlFor="tacticalrmm-totp"
              >
                <Input
                  id="tacticalrmm-totp"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="123456"
                  disabled={testing || disconnecting}
                />
              </SettingsField>
            )}

            {credentialsStatus?.hasKnoxToken && (
              <div className="text-sm text-muted-foreground">
                {t('integrations.rmm.tactical.auth.knoxTokenSaved', { defaultValue: 'Knox token saved: {{value}}', value: credentialsStatus.knoxTokenMasked })}
              </div>
            )}
          </div>
        )}

        <SettingsRow>
          <Button
            id="tacticalrmm-save-config"
            type="button"
            onClick={handleSave}
            disabled={!canSave || saving || loading || disconnecting}
          >
            <Save className="h-4 w-4 mr-2" />
            {saving
              ? t('common:actions.saving')
              : t('common:actions.saveChanges')}
          </Button>

          <Button
            id="tacticalrmm-test-connection"
            type="button"
            variant="secondary"
            onClick={handleTestConnection}
            disabled={testing || loading || disconnecting || (totpRequired && !totpCode.trim())}
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${testing ? 'animate-spin' : ''}`} />
            {testing
              ? t('integrations.rmm.tactical.actions.testing', { defaultValue: 'Testing...' })
              : t('integrations.rmm.tactical.actions.testConnection', { defaultValue: 'Test connection' })}
          </Button>

          <Button
            id="tacticalrmm-disconnect"
            type="button"
            variant="destructive"
            onClick={handleDisconnect}
            disabled={disconnecting || loading}
          >
            <Unlink className="h-4 w-4 mr-2" />
            {disconnecting
              ? t('integrations.rmm.tactical.actions.disconnecting', { defaultValue: 'Disconnecting...' })
              : t('integrations.rmm.tactical.actions.disconnect', { defaultValue: 'Disconnect' })}
          </Button>
        </SettingsRow>

        {!loading && credentialsStatus && (
          <div className="text-sm text-muted-foreground">
            {credentialsStatus.hasApiKey || credentialsStatus.hasKnoxCredentials
              ? t('integrations.rmm.tactical.statusLine.configured', { defaultValue: 'Status: Configured' })
              : t('integrations.rmm.tactical.statusLine.notConfigured', { defaultValue: 'Status: Not configured' })}
          </div>
        )}

        {loading && (
          <div className="text-sm text-muted-foreground flex items-center gap-2">
            <RefreshCw className="h-4 w-4 animate-spin" />
            {t('integrations.rmm.tactical.loadingSettings', { defaultValue: 'Loading Tactical RMM settings...' })}
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('integrations.rmm.tactical.sections.organizations', { defaultValue: 'Organizations' })}
        description={t('integrations.rmm.tactical.sections.organizationsDescription', { defaultValue: 'Sync Tactical clients into Alga org mappings, then map them to Alga clients.' })}
      >
        <SettingsRow>
          <Button
            id="tacticalrmm-sync-organizations"
            type="button"
            onClick={handleSyncOrganizations}
            disabled={syncingOrgs || loading || saving || testing || disconnecting}
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${syncingOrgs ? 'animate-spin' : ''}`} />
            {syncingOrgs
              ? t('integrations.rmm.tactical.actions.syncing', { defaultValue: 'Syncing...' })
              : t('integrations.rmm.tactical.actions.syncClients', { defaultValue: 'Sync clients' })}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        wide
        title={t('integrations.rmm.tactical.sections.orgMapping', { defaultValue: 'Organization mapping' })}
        description={t('integrations.rmm.tactical.sections.orgMappingDescription', { defaultValue: 'Assign each Tactical client to an Alga client and control auto-sync per org.' })}
        actions={(
          <Button
            id="tacticalrmm-refresh-mappings"
            type="button"
            variant="outline"
            size="sm"
            onClick={loadOrgMappings}
            disabled={loading || syncingOrgs || syncingDevices || saving || testing || disconnecting}
          >
            <RefreshCw className="h-4 w-4 mr-2" />
            {t('integrations.rmm.tactical.actions.refresh', { defaultValue: 'Refresh' })}
          </Button>
        )}
      >
        {orgMappings.length === 0 ? (
          <div className="text-sm text-muted-foreground">
            {t('integrations.rmm.tactical.sections.orgMappingEmpty', { defaultValue: 'No organizations found. Run "Sync clients" first.' })}
          </div>
        ) : (
          <DataTable
            id="tacticalrmm-org-mappings"
            data={orgMappings}
            columns={orgMappingColumns}
            pagination
          />
        )}

        {/* FR-D8: one Signed-in users panel per mapped organization. */}
        {orgMappings
          .filter((m) => m.client_id)
          .map((m) => (
            <RmmUserContactMappingPanel
              key={`signed-in-${m.mapping_id}`}
              organizationName={m.external_organization_name || m.external_organization_id}
              mappingId={m.mapping_id}
              clientId={m.client_id}
              contacts={contacts}
              idPrefix={`tacticalrmm-signed-in-${m.mapping_id}`}
            />
          ))}
      </SettingsSection>

      <SettingsSection
        title={t('integrations.rmm.tactical.sections.devices', { defaultValue: 'Devices' })}
        description={t('integrations.rmm.tactical.sections.devicesDescription', { defaultValue: 'Sync Tactical agents into Alga assets for mapped organizations.' })}
      >
        <SettingsRow>
          <Button
            id="tacticalrmm-sync-devices"
            type="button"
            onClick={handleSyncDevices}
            disabled={syncingDevices || loading || saving || testing || disconnecting || backfillingAlerts}
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${syncingDevices ? 'animate-spin' : ''}`} />
            {syncingDevices
              ? t('integrations.rmm.tactical.actions.syncing', { defaultValue: 'Syncing...' })
              : t('integrations.rmm.tactical.actions.syncDevices', { defaultValue: 'Sync devices' })}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title={t('integrations.rmm.tactical.sections.alerts', { defaultValue: 'Alerts' })}
        description={t('integrations.rmm.tactical.sections.alertsDescription', { defaultValue: 'Optional: backfill historical or active alerts from Tactical into Alga.' })}
      >
        <SettingsRow>
          <Button
            id="tacticalrmm-backfill-alerts"
            type="button"
            variant="secondary"
            onClick={handleBackfillAlerts}
            disabled={backfillingAlerts || loading || saving || testing || disconnecting || syncingOrgs || syncingDevices}
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${backfillingAlerts ? 'animate-spin' : ''}`} />
            {backfillingAlerts
              ? t('integrations.rmm.tactical.actions.syncing', { defaultValue: 'Syncing...' })
              : t('integrations.rmm.tactical.actions.syncAlerts', { defaultValue: 'Sync alerts' })}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title={t('integrations.rmm.tactical.sections.softwareInventory', { defaultValue: 'Software inventory' })}
        description={t('integrations.rmm.tactical.sections.softwareInventoryDescription', { defaultValue: 'Optional: ingest cached software inventory via Tactical /api/software/ (no per-agent refresh calls).' })}
      >
        <SettingsRow>
          <Button
            id="tacticalrmm-ingest-software"
            type="button"
            variant="secondary"
            onClick={handleIngestSoftware}
            disabled={ingestingSoftware || loading || saving || testing || disconnecting || syncingOrgs || syncingDevices || backfillingAlerts}
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${ingestingSoftware ? 'animate-spin' : ''}`} />
            {ingestingSoftware
              ? t('integrations.rmm.tactical.actions.ingesting', { defaultValue: 'Ingesting...' })
              : t('integrations.rmm.tactical.actions.ingestSoftware', { defaultValue: 'Ingest software' })}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        title={t('integrations.rmm.tactical.sections.webhooks', { defaultValue: 'Webhooks (alerts)' })}
        description={t('integrations.rmm.tactical.sections.webhooksDescription', { defaultValue: 'Configure a Tactical alert action webhook using the shared secret header below.' })}
        actions={(
          <>
            {webhookInfo && (
              <Button
                id="tacticalrmm-rotate-webhook-secret"
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setConfirmWebhookRotation(true)}
              >
                {t('integrations.rmm.tactical.webhook.rotate', { defaultValue: 'Rotate webhook secret' })}
              </Button>
            )}
            <Button
              id="tacticalrmm-refresh-webhook-info"
              type="button"
              variant="outline"
              size="sm"
              onClick={loadWebhookInfo}
              disabled={loading || saving || testing || disconnecting}
            >
              <RefreshCw className="h-4 w-4 mr-2" />
              {t('integrations.rmm.tactical.actions.refresh', { defaultValue: 'Refresh' })}
            </Button>
          </>
        )}
      >
        <ConfirmationDialog
          id="tacticalrmm-confirm-webhook-rotation"
          isOpen={confirmWebhookRotation}
          onClose={() => setConfirmWebhookRotation(false)}
          onConfirm={rotateWebhook}
          title={t('integrations.rmm.tactical.webhook.rotate', { defaultValue: 'Rotate webhook secret' })}
          message={t('integrations.rmm.tactical.webhook.rotateImpact', { defaultValue: 'Alerts will be rejected until you update the shared secret in Tactical.' })}
          confirmLabel={t('integrations.rmm.tactical.webhook.rotateConfirm', { defaultValue: 'Rotate secret' })}
        />
        {webhookInfo ? (
          <div className="space-y-field">
            <SettingsField
              label={t('integrations.rmm.tactical.webhook.url', { defaultValue: 'Webhook URL' })}
              htmlFor="tacticalrmm-webhook-url"
            >
              <div className="flex items-center gap-2">
                <Input id="tacticalrmm-webhook-url" value={webhookInfo.url} readOnly />
                <Button
                  id="tacticalrmm-copy-webhook-url"
                  type="button"
                  variant="outline"
                  onClick={async () => {
                    await navigator.clipboard.writeText(webhookInfo.url);
                    toast({ title: t('integrations.rmm.tactical.webhook.copiedTitle', { defaultValue: 'Copied' }), description: t('integrations.rmm.tactical.webhook.urlCopied', { defaultValue: 'Webhook URL copied to clipboard.' }) });
                  }}
                >
                  {t('integrations.rmm.tactical.webhook.copy', { defaultValue: 'Copy' })}
                </Button>
              </div>
            </SettingsField>

            <SettingsField
              label={t('integrations.rmm.tactical.webhook.headerName', { defaultValue: 'Header name' })}
              htmlFor="tacticalrmm-webhook-header-name"
            >
              <Input id="tacticalrmm-webhook-header-name" value={webhookInfo.headerName} readOnly />
            </SettingsField>

            <SettingsField
              label={t('integrations.rmm.tactical.webhook.secret', { defaultValue: 'Header secret' })}
              htmlFor="tacticalrmm-webhook-secret"
            >
              <div className="flex items-center gap-2">
                <Input
                  id="tacticalrmm-webhook-secret"
                  type={showWebhookSecret ? 'text' : 'password'}
                  value={webhookInfo.secret}
                  readOnly
                />
                <Button
                  id="tacticalrmm-toggle-webhook-secret"
                  type="button"
                  variant="outline"
                  onClick={() => setShowWebhookSecret((s) => !s)}
                >
                  {showWebhookSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
                <Button
                  id="tacticalrmm-copy-webhook-secret"
                  type="button"
                  variant="outline"
                  onClick={async () => {
                    await navigator.clipboard.writeText(webhookInfo.secret);
                    toast({ title: t('integrations.rmm.tactical.webhook.copiedTitle', { defaultValue: 'Copied' }), description: t('integrations.rmm.tactical.webhook.secretCopied', { defaultValue: 'Webhook secret copied to clipboard.' }) });
                  }}
                >
                  {t('integrations.rmm.tactical.webhook.copy', { defaultValue: 'Copy' })}
                </Button>
              </div>
            </SettingsField>

            <SettingsField
              label={t('integrations.rmm.tactical.webhook.payloadTemplate', { defaultValue: 'Payload template' })}
              htmlFor="tacticalrmm-webhook-payload-template"
            >
              <TextArea id="tacticalrmm-webhook-payload-template" value={webhookInfo.payloadTemplate} readOnly rows={10} />
            </SettingsField>
          </div>
        ) : webhookProblem && (
          <div className="text-sm text-muted-foreground">
            {webhookProblem === 'forbidden'
              ? t('integrations.rmm.tactical.webhook.unavailable', { defaultValue: 'Webhook information requires permission to manage the Tactical integration.' })
              : webhookProblem === 'not_configured'
                ? t('integrations.rmm.tactical.webhook.notConfigured', { defaultValue: 'Save your Tactical RMM configuration to get the webhook URL and secret.' })
                : t('integrations.rmm.tactical.webhook.loadFailed', { defaultValue: 'Webhook information could not be loaded. The secret storage may be unavailable. Try again in a moment.' })}
          </div>
        )}
      </SettingsSection>

      {connectionSummary?.isActive && integrationId && (
        <RmmAlertAutomationSettings integrationId={integrationId} provider="tacticalrmm" />
      )}

      {connectionSummary?.isActive && (
        <RmmDeviceSyncSettings provider="tacticalrmm" onSaved={() => void load()} />
      )}
    </SettingsSections>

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
    </>
  );
}

export default TacticalRmmIntegrationSettings;
