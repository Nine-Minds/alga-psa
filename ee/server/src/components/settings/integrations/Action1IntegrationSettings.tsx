'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Eye, EyeOff, RefreshCw, Save, Unlink } from 'lucide-react';
import type { ColumnDefinition, IClient } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import { QuickAddClient } from '@alga-psa/clients/components';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { RmmOrganizationClientChangeDialog } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog';
import { RmmDeviceSyncSettings } from '@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings';
import { RmmAlertAutomationSettings } from '@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings';
import { getAction1Settings, saveAction1Configuration, testAction1Connection, syncAction1Organizations,
  updateAction1Mapping, syncAction1Devices, disconnectAction1, runAction1AlertCheck,
  updateAction1AlertSettings } from '../../../lib/actions/integrations/action1Actions';

type SettingsResult = Awaited<ReturnType<typeof getAction1Settings>>;
type Settings = Extract<SettingsResult, { success: true }>['data'];
type Mapping = Settings['mappings'][number];
type AlertSignalId = keyof Settings['alerts'];

const REGION_LABELS: Array<{ value: string; defaultLabel: string }> = [
  { value: 'na', defaultLabel: 'North America' },
  { value: 'na-2', defaultLabel: 'North America 2' },
  { value: 'eu', defaultLabel: 'Europe' },
  { value: 'uk', defaultLabel: 'United Kingdom' },
  { value: 'au', defaultLabel: 'Australia' },
];

/** The four condition signals, in the order the PRD lists them. Action1 has no
 * alerts API, so each one is derived from the endpoint listing. */
const ALERT_SIGNALS: Array<{ id: AlertSignalId; defaultLabel: string; defaultHelp: string }> = [
  {
    id: 'ENDPOINT_OFFLINE',
    defaultLabel: 'Endpoint offline',
    defaultHelp: 'The endpoint has been disconnected from Action1 for longer than the grace period.',
  },
  {
    id: 'REBOOT_REQUIRED',
    defaultLabel: 'Reboot required',
    defaultHelp: 'Action1 has reported a pending reboot for longer than the grace period.',
  },
  {
    id: 'MISSING_CRITICAL_UPDATES',
    defaultLabel: 'Missing critical updates',
    defaultHelp: 'The endpoint is missing at least one critical update. Needs update counts to be collected.',
  },
  {
    id: 'CRITICAL_VULNERABILITIES',
    defaultLabel: 'Critical vulnerabilities',
    defaultHelp: 'Action1 has reported at least one critical vulnerability. Needs vulnerability counts to be collected.',
  },
];

export default function Action1IntegrationSettings(): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [settings, setSettings] = useState<Settings | null>(null);
  const [region, setRegion] = useState('na');
  const [clientIdValue, setClientIdValue] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const { renderQuickAddClient } = useQuickAddClient();
  const [createClientFor, setCreateClientFor] = useState<Mapping | null>(null);
  const [query, setQuery] = useState('');
  const [mappingFilter, setMappingFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [move, setMove] = useState<{ mapping: Mapping; clientId: string } | null>(null);
  const [alertDraft, setAlertDraft] = useState<Settings['alerts'] | null>(null);
  const { clients: pendingClients } = useClientNames(move ? [move.clientId] : [], searchClientsForPicker);

  const regionLabel = useCallback((value: string) => t(`integrations.rmm.action1.regions.${value}`, {
    defaultValue: REGION_LABELS.find(option => option.value === value)?.defaultLabel ?? value,
  }), [t]);

  const load = useCallback(async () => {
    const result = await getAction1Settings();
    if (result.success === false) throw new Error(result.error);
    setSettings(result.data);
    if (result.data.region) setRegion(result.data.region);
    setAlertDraft(result.data.alerts);
  }, []);
  useEffect(() => { void load().catch(() => setError(t('integrations.rmm.action1.loadError', { defaultValue: 'Unable to load Action1 settings.' }))); }, [load, t]);

  async function perform<R>(work: () => Promise<{ success: true; data: R } | { success: false; error: string }>, success: (data: R) => string): Promise<boolean> {
    setBusy(true); setError(null); setMessage(null);
    try {
      const result = await work();
      if (result.success === false) { setError(result.error); return false; }
      setMessage(success(result.data));
      await load();
      return true;
    } catch { setError(t('integrations.rmm.action1.operationError', { defaultValue: 'The operation failed. Please try again.' })); return false; }
    finally { setBusy(false); }
  }
  function saveMapping(mapping: Mapping, clientId: string | null, assignByUser = mapping.contact_assignment_mode === 'auto'): Promise<boolean> {
    return perform(() => updateAction1Mapping({ mappingId: mapping.mapping_id, clientId, assignByUser, expectedClientId: mapping.client_id }),
      () => t('integrations.rmm.action1.mappingSaved', { defaultValue: 'Organization mapping saved.' }));
  }

  const credentialsSaved = Boolean(settings?.hasClientId && settings.hasClientSecret);
  const regionLocked = Boolean(settings?.mappings.length);
  const canReadApi = Boolean(credentialsSaved && !busy && region === settings?.region && !clientIdValue && !clientSecret);
  const mappings = settings?.mappings ?? [];
  const filteredMappings = mappings.filter(mapping => {
    const matchesQuery = `${mapping.external_organization_name} ${mapping.external_organization_id}`.toLowerCase().includes(query.trim().toLowerCase());
    return matchesQuery && (mappingFilter === 'all' || (mappingFilter === 'mapped' ? Boolean(mapping.client_id) : !mapping.client_id));
  });
  const columns: ColumnDefinition<Mapping>[] = [
    {
      title: t('integrations.rmm.action1.organizationColumn', { defaultValue: 'Action1 organization' }),
      dataIndex: 'external_organization_name',
      render: (_value, mapping) => <div className="min-w-0">
        <div className="text-sm font-medium">{mapping.external_organization_name || mapping.external_organization_id}</div>
        <div className="text-xs text-muted-foreground">{t('integrations.rmm.action1.organizationId', { defaultValue: 'Action1 ID: {{id}}', id: mapping.external_organization_id })}</div>
      </div>,
    },
    {
      title: t('integrations.rmm.action1.clientColumn', { defaultValue: 'Alga client' }),
      dataIndex: 'client_id', keep: 1, sortable: false,
      render: (_value, mapping) => <ClientPicker id={`action1-client-${mapping.mapping_id}`} searchClients={searchClientsForPicker}
        selectedClientId={mapping.client_id} disabled={busy} fitContent triggerVariant="outline" triggerSize="sm" className="min-w-[220px]"
        placeholder={t('integrations.rmm.action1.selectClient', { defaultValue: 'Select client' })}
        onAddNew={!mapping.client_id ? () => setCreateClientFor(mapping) : undefined}
        onSelect={clientId => {
          if (clientId && mapping.client_id && clientId !== mapping.client_id) setMove({ mapping, clientId });
          else void saveMapping(mapping, clientId);
        }} />,
    },
    {
      title: t('integrations.rmm.action1.userColumn', { defaultValue: 'Match user to contact' }),
      dataIndex: 'contact_assignment_mode', keep: 2, sortable: false,
      render: (_value, mapping) => <Switch id={`action1-user-${mapping.mapping_id}`}
        checked={mapping.contact_assignment_mode === 'auto'} disabled={busy || !mapping.client_id}
        onCheckedChange={checked => void saveMapping(mapping, mapping.client_id, checked)}
        aria-label={t('integrations.rmm.action1.userForOrganization', { defaultValue: 'Match logged-on users to contacts for {{organization}}', organization: mapping.external_organization_name })} />,
    },
    {
      title: t('integrations.rmm.action1.lastSync', { defaultValue: 'Last sync' }),
      dataIndex: 'last_synced_at',
      keep: 3,
      render: value => value ? new Date(String(value)).toLocaleString() : t('integrations.rmm.action1.never', { defaultValue: 'Never' }),
    },
  ];

  const quickAddClientProps = {
    open: Boolean(createClientFor),
    initialClientName: createClientFor?.external_organization_name ?? '',
    onOpenChange: (open: boolean) => { if (!open) setCreateClientFor(null); },
    onClientAdded: (client: IClient) => {
      const mapping = createClientFor;
      setCreateClientFor(null);
      if (mapping) void saveMapping(mapping, client.client_id);
    },
    skipSuccessDialog: true,
  };

  return <>
    <Card id="action1-integration-settings-card">
      <CardHeader>
        <CardTitle>{t('integrations.rmm.action1.title', { defaultValue: 'Action1' })}</CardTitle>
        <CardDescription>{t('integrations.rmm.action1.description', { defaultValue: 'Connect Action1 and map its organizations to Alga clients to sync their endpoints.' })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {message && <Alert variant="success" role="status"><AlertDescription>{message}</AlertDescription></Alert>}
        <div className="rounded-md border bg-muted/30 p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="text-sm font-medium">{credentialsSaved
              ? t('integrations.rmm.action1.configured', { defaultValue: 'Credentials saved' })
              : t('integrations.rmm.action1.notConfigured', { defaultValue: 'Not configured' })}</div>
            <div className="text-xs text-muted-foreground">{settings?.region
              ? t('integrations.rmm.action1.regionSaved', { defaultValue: 'Region: {{region}}', region: regionLabel(settings.region) })
              : t('integrations.rmm.action1.regionNotSet', { defaultValue: 'Region not set' })}</div>
          </div>
          <div className="text-sm text-muted-foreground">{t('integrations.rmm.action1.mappingCount', {
            defaultValue: '{{mapped}} of {{total}} organizations mapped', mapped: mappings.filter(mapping => mapping.client_id).length, total: mappings.length,
          })}</div>
        </div>
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-2">
              <Label htmlFor="action1-region">{t('integrations.rmm.action1.region', { defaultValue: 'Region' })}</Label>
              <CustomSelect id="action1-region" value={region} disabled={busy || !settings || regionLocked}
                placeholder={t('integrations.rmm.action1.region', { defaultValue: 'Region' })}
                onValueChange={setRegion} options={REGION_LABELS.map(option => ({
                  value: option.value, label: regionLabel(option.value),
                }))} />
              {regionLocked && <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.regionLocked', { defaultValue: 'The region cannot change once organizations are mapped.' })}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor="action1-client-id">{t('integrations.rmm.action1.clientId', { defaultValue: 'Client ID' })}</Label>
              <Input id="action1-client-id" autoComplete="off" autoCapitalize="none" spellCheck={false} className="font-mono"
                value={clientIdValue} onChange={event => setClientIdValue(event.target.value)} disabled={busy || !settings} />
              {settings?.hasClientId && <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.keepClientId', { defaultValue: 'A client ID is saved. Leave blank to keep it.' })}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor="action1-client-secret">{t('integrations.rmm.action1.clientSecret', { defaultValue: 'Client secret' })}</Label>
              <div className="flex items-center gap-2">
                <Input id="action1-client-secret" type={showSecret ? 'text' : 'password'} autoComplete="off" autoCapitalize="none" spellCheck={false}
                  value={clientSecret} onChange={event => setClientSecret(event.target.value)} disabled={busy || !settings} className="font-mono" />
                <Button id="action1-toggle-secret-visibility" type="button" variant="outline" className="shrink-0"
                  aria-label={showSecret ? t('integrations.rmm.action1.hideSecret', { defaultValue: 'Hide client secret' }) : t('integrations.rmm.action1.showSecret', { defaultValue: 'Show client secret' })}
                  aria-controls="action1-client-secret" disabled={busy || !settings} onClick={() => setShowSecret(visible => !visible)}>
                  {showSecret ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
                </Button>
              </div>
              {settings?.hasClientSecret && <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.keepSecret', { defaultValue: 'A client secret is saved. Leave blank to keep it.' })}</p>}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button id="action1-save" disabled={busy || !settings} onClick={() => void perform(
              () => saveAction1Configuration({ region, clientId: clientIdValue || undefined, clientSecret: clientSecret || undefined }),
              () => { setClientIdValue(''); setClientSecret(''); setShowSecret(false); return t('integrations.rmm.action1.saved', { defaultValue: 'Configuration saved. No connection was made.' }); },
            )}><Save className="h-4 w-4 mr-2" aria-hidden="true" />{t('integrations.rmm.action1.save', { defaultValue: 'Save configuration' })}</Button>
            <Button id="action1-test" variant="outline" disabled={!canReadApi} onClick={() => void perform(testAction1Connection,
              () => t('integrations.rmm.action1.tested', { defaultValue: 'Action1 is reachable. The integration is active.' }))}>
              {t('integrations.rmm.action1.test', { defaultValue: 'Test connection' })}</Button>
            <Button id="action1-disconnect" variant="outline" disabled={busy || !credentialsSaved} onClick={() => void perform(disconnectAction1,
              () => { setClientIdValue(''); setClientSecret(''); setShowSecret(false); return t('integrations.rmm.action1.disconnected', { defaultValue: 'Saved credentials removed. Synced assets are retained.' }); })}>
              <Unlink className="h-4 w-4 mr-2" aria-hidden="true" />{t('integrations.rmm.action1.disconnect', { defaultValue: 'Remove saved credentials' })}</Button>
          </div>
        </div>
        <div className="rounded-md border bg-background p-4 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">{t('integrations.rmm.action1.organizations', { defaultValue: 'Organization mapping' })}</h3>
              <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.mappingDescription', { defaultValue: 'Map each Action1 organization to an existing or new Alga client. Every endpoint of a mapped organization is synced.' })}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button id="action1-discover" type="button" variant="outline" size="sm" disabled={!canReadApi || !settings?.isActive} onClick={() => void perform(syncAction1Organizations,
                data => t('integrations.rmm.action1.discovered', { defaultValue: '{{count}} organizations discovered. Map a client before syncing endpoints.', defaultValue_one: '{{count}} organization discovered. Map a client before syncing endpoints.', count: data.organizations }))}>
                <RefreshCw className="h-4 w-4 mr-2" aria-hidden="true" />
                {t('integrations.rmm.action1.discover', { defaultValue: 'Sync organizations' })}
              </Button>
              <Button id="action1-sync-devices" type="button" variant="outline" size="sm"
                disabled={!canReadApi || !settings?.isActive || !mappings.some(mapping => mapping.client_id)} onClick={() => void perform(syncAction1Devices,
                  // A manual sync pulls software for a few endpoints only, so
                  // the action answers inside the request budget; say so rather
                  // than let the inventory look half-read.
                  data => `${t('integrations.rmm.action1.synced', {
                    defaultValue: '{{created}} created, {{updated}} updated, {{failed}} failed.',
                    created: data.created, updated: data.updated, failed: data.failed,
                  })} ${t('integrations.rmm.action1.softwareRotation', {
                    defaultValue: 'Installed software is refreshed for a few endpoints per run; the rest follows on the endpoint sync schedule.',
                  })}`)}>
                {t('integrations.rmm.action1.syncDevices', { defaultValue: 'Sync endpoints now' })}
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Input id="action1-organization-search" value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} containerClassName="w-full sm:max-w-sm"
              aria-label={t('integrations.rmm.action1.searchOrganizations', { defaultValue: 'Search organizations' })}
              placeholder={t('integrations.rmm.action1.searchOrganizations', { defaultValue: 'Search organizations' })} />
            <CustomSelect id="action1-mapping-filter" value={mappingFilter} className="w-[180px]"
              placeholder={t('integrations.rmm.action1.mappingStatus', { defaultValue: 'Mapping status' })}
              onValueChange={value => { setMappingFilter(value); setPage(1); }} options={[
                { value: 'all', label: t('integrations.rmm.action1.allOrganizations', { defaultValue: 'All organizations' }) },
                { value: 'mapped', label: t('integrations.rmm.action1.mapped', { defaultValue: 'Mapped' }) },
                { value: 'unmapped', label: t('integrations.rmm.action1.unmapped', { defaultValue: 'Unmapped' }) },
              ]} />
          </div>
          {!settings ? <p className="text-sm text-muted-foreground">{t('integrations.rmm.action1.loading', { defaultValue: 'Loading organizations…' })}</p>
            : mappings.length === 0 ? <p className="text-sm text-muted-foreground">{t('integrations.rmm.action1.emptyOrganizations', { defaultValue: 'No organizations found. Click Sync organizations to load them from Action1.' })}</p>
            : filteredMappings.length === 0 ? <p className="text-sm text-muted-foreground">{t('integrations.rmm.action1.noMatches', { defaultValue: 'No organizations match your search or filter.' })}</p>
            : <DataTable id="action1-organization-mappings" data={filteredMappings} columns={columns} pagination pageSize={10} currentPage={page} onPageChange={setPage} />}
          <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.userHelp', { defaultValue: 'Match the endpoint’s logged-on user to an existing Alga contact. Manual assignments are preserved.' })}</p>
        </div>
        <div className="rounded-md border bg-background p-4 space-y-4">
          <div className="space-y-1">
            <h3 className="text-sm font-medium">{t('integrations.rmm.action1.alerts', { defaultValue: 'Condition alerts' })}</h3>
            <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.alertsDescription', { defaultValue: 'Action1 has no alerts API, so Alga derives these conditions from the endpoint listing on the alert polling schedule. Each one is off by default; a ticket opens through the alert rules once the condition has held for its grace period, and closes again when the endpoint recovers.' })}</p>
          </div>
          <div className="space-y-3">
            {ALERT_SIGNALS.map(signal => {
              const value = alertDraft?.[signal.id] ?? { enabled: false, graceMinutes: 0 };
              return <div key={signal.id} className="flex flex-wrap items-center justify-between gap-3 border-b pb-3 last:border-b-0 last:pb-0">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <Switch id={`action1-signal-${signal.id}`} checked={value.enabled} disabled={busy || !alertDraft}
                      onCheckedChange={checked => setAlertDraft(draft => draft && ({ ...draft, [signal.id]: { ...value, enabled: checked } }))}
                      aria-label={t(`integrations.rmm.action1.signals.${signal.id}.label`, { defaultValue: signal.defaultLabel })} />
                    <Label htmlFor={`action1-signal-${signal.id}`} className="text-sm font-medium">
                      {t(`integrations.rmm.action1.signals.${signal.id}.label`, { defaultValue: signal.defaultLabel })}
                    </Label>
                  </div>
                  <p className="text-xs text-muted-foreground">{t(`integrations.rmm.action1.signals.${signal.id}.help`, { defaultValue: signal.defaultHelp })}</p>
                </div>
                <div className="flex items-center gap-2">
                  <Label htmlFor={`action1-grace-${signal.id}`} className="text-xs text-muted-foreground whitespace-nowrap">
                    {t('integrations.rmm.action1.graceMinutes', { defaultValue: 'Grace (minutes)' })}
                  </Label>
                  <Input id={`action1-grace-${signal.id}`} type="number" min={0} max={10080} className="w-28"
                    value={String(value.graceMinutes)} disabled={busy || !alertDraft || !value.enabled}
                    onChange={event => {
                      const minutes = Math.max(0, Math.min(10080, Math.round(Number(event.target.value) || 0)));
                      setAlertDraft(draft => draft && ({ ...draft, [signal.id]: { ...value, graceMinutes: minutes } }));
                    }} />
                </div>
              </div>;
            })}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button id="action1-save-alerts" size="sm" disabled={busy || !alertDraft || !settings?.isActive}
              onClick={() => void perform(() => updateAction1AlertSettings({ signals: alertDraft ?? {} }),
                () => t('integrations.rmm.action1.alertsSaved', { defaultValue: 'Alert signals saved.' }))}>
              <Save className="h-4 w-4 mr-2" aria-hidden="true" />{t('integrations.rmm.action1.saveAlerts', { defaultValue: 'Save alert signals' })}
            </Button>
            {/* The schedule is fifteen minutes; this is how an admin sees a
                signal work the moment they save it. */}
            <Button id="action1-check-alerts" size="sm" variant="outline" disabled={busy || !settings?.isActive}
              onClick={() => void perform(runAction1AlertCheck,
                data => [
                  t('integrations.rmm.action1.alertsChecked', {
                    defaultValue: 'Condition check complete: {{opened}} ticket(s) opened, {{resolved}} resolved.',
                    opened: data.opened, resolved: data.resolved,
                  }),
                  // A condition with no matching rule opens nothing. Saying so
                  // is the difference between "nothing is wrong" and "no rule
                  // covers this yet"; running the check again after adding one
                  // re-offers these conditions.
                  data.recorded > 0 ? t('integrations.rmm.action1.alertsCheckedRecorded', {
                    defaultValue: '{{recorded}} condition(s) were recorded without a ticket because no alert rule matched them. Add an alert rule below, then run this check again.',
                    recorded: data.recorded,
                  }) : '',
                ].filter(Boolean).join(' '))}>
              <RefreshCw className="h-4 w-4 mr-2" aria-hidden="true" />{t('integrations.rmm.action1.checkAlerts', { defaultValue: 'Check conditions now' })}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.alertsHelp', { defaultValue: 'Update and vulnerability signals need Action1 to report their counts, which the endpoint listing only collects when patch counts are enabled.' })}</p>
        </div>
        <p className="text-xs text-muted-foreground">{t('integrations.rmm.action1.capabilitiesHelp', { defaultValue: 'Endpoints of mapped organizations are synced with their installed software, a batch of endpoints per run. Remote Desktop opens an Action1 browser session for Windows endpoints.' })}</p>
      </CardContent>
    </Card>
    {credentialsSaved && settings?.isActive && <RmmDeviceSyncSettings provider="action1" onSaved={() => void load()} />}
    {credentialsSaved && settings?.isActive && settings.integrationId
      && <RmmAlertAutomationSettings integrationId={settings.integrationId} provider="action1" />}
    {/* The settings routes are outside WorkspaceProviders, so the shared
        render callback is the context's no-op default there and returns
        nothing. Mount the dialog directly in that case, as the Entra
        reconciliation panel does for QuickAddContact. */}
    {renderQuickAddClient(quickAddClientProps) ?? <QuickAddClient {...quickAddClientProps} />}
    <RmmOrganizationClientChangeDialog mappingId={move?.mapping.mapping_id ?? null}
      pendingClientName={move ? pendingClients[move.clientId]?.client_name ?? t('integrations.rmm.action1.selectedClient', { defaultValue: 'the selected client' }) : null}
      isOpen={Boolean(move)} onCancel={() => { if (!busy) setMove(null); }} isConfirming={busy}
      onConfirm={() => { if (move) void saveMapping(move.mapping, move.clientId).then(saved => { if (saved) setMove(null); }); }} />
  </>;
}
