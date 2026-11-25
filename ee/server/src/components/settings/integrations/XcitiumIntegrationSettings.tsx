'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Download, Eye, EyeOff, RefreshCw, Save, Unlink } from 'lucide-react';
import type { ColumnDefinition } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { RmmOrganizationClientChangeDialog } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog';
import { RmmDeviceSyncSettings } from '@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings';
import { xcitiumDeviceSelectionSchema } from '../../../lib/integrations/xcitium/deviceIdentity';
import { getXcitiumSettings, saveXcitiumConfiguration, testXcitiumConnection, syncXcitiumCompanies,
  syncXcitiumDevices, updateXcitiumMapping, disconnectXcitium, setXcitiumCompanyAutoSync } from '../../../lib/actions/integrations/xcitiumActions';

type SettingsResult = Awaited<ReturnType<typeof getXcitiumSettings>>;
type Settings = Extract<SettingsResult, { success: true }>['data'];
type Mapping = Settings['mappings'][number];

export default function XcitiumIntegrationSettings(): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [settings, setSettings] = useState<Settings | null>(null);
  const [host, setHost] = useState('');
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [testDeviceId, setTestDeviceId] = useState('');
  const [testDeviceUuid, setTestDeviceUuid] = useState('');
  const [importMapping, setImportMapping] = useState<Mapping | null>(null);
  const [query, setQuery] = useState('');
  const [mappingFilter, setMappingFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [move, setMove] = useState<{ mapping: Mapping; clientId: string } | null>(null);
  const { clients: pendingClients } = useClientNames(move ? [move.clientId] : [], searchClientsForPicker);
  const load = useCallback(async () => {
    const result = await getXcitiumSettings();
    if (result.success === false) throw new Error(result.error);
    setSettings(result.data);
    setHost(result.data.instanceUrl);
  }, []);
  useEffect(() => { void load().catch(() => setError(t('integrations.rmm.xcitium.loadError', { defaultValue: 'Unable to load Xcitium settings.' }))); }, [load, t]);

  async function perform<R>(work: () => Promise<{ success: true; data: R } | { success: false; error: string }>, success: (data: R) => string): Promise<boolean> {
    setBusy(true); setError(null); setMessage(null);
    try {
      const result = await work();
      if (result.success === false) { setError(result.error); return false; }
      setMessage(success(result.data));
      await load();
      return true;
    } catch { setError(t('integrations.rmm.xcitium.operationError', { defaultValue: 'The operation failed. Please try again.' })); return false; }
    finally { setBusy(false); }
  }
  function saveMapping(mapping: Mapping, clientId: string | null, assignByOwner = mapping.contact_assignment_mode === 'auto'): Promise<boolean> {
    return perform(() => updateXcitiumMapping({ mappingId: mapping.mapping_id, clientId, assignByOwner }),
      () => t('integrations.rmm.xcitium.mappingSaved', { defaultValue: 'Company mapping saved.' }));
  }
  const canReadApi = Boolean(settings?.previewEnabled && settings.hasToken && !busy && host === settings.instanceUrl && !token);
  const selectedDevice = xcitiumDeviceSelectionSchema.safeParse({ id: Number(testDeviceId), uuid: testDeviceUuid });
  const mappings = settings?.mappings ?? [];
  const filteredMappings = mappings.filter(mapping => {
    const matchesQuery = `${mapping.external_organization_name} ${mapping.external_organization_id}`.toLowerCase().includes(query.trim().toLowerCase());
    return matchesQuery && (mappingFilter === 'all' || (mappingFilter === 'mapped' ? Boolean(mapping.client_id) : !mapping.client_id));
  });
  const columns: ColumnDefinition<Mapping>[] = [
    {
      title: t('integrations.rmm.xcitium.companyColumn', { defaultValue: 'Xcitium Company' }),
      dataIndex: 'external_organization_name',
      render: (_value, mapping) => <div className="min-w-0">
        <div className="text-sm font-medium">{mapping.external_organization_name || mapping.external_organization_id}</div>
        <div className="text-xs text-muted-foreground">{t('integrations.rmm.xcitium.companyId', { defaultValue: 'Xcitium ID: {{id}}', id: mapping.external_organization_id })}</div>
      </div>,
    },
    {
      title: t('integrations.rmm.xcitium.clientColumn', { defaultValue: 'Alga Client' }),
      dataIndex: 'client_id', sortable: false,
      render: (_value, mapping) => <ClientPicker id={`xcitium-client-${mapping.mapping_id}`} searchClients={searchClientsForPicker}
        selectedClientId={mapping.client_id} disabled={busy} fitContent triggerVariant="outline" triggerSize="sm" className="min-w-[220px]"
        placeholder={t('integrations.rmm.xcitium.selectClient', { defaultValue: 'Select client' })}
        onSelect={clientId => {
          if (clientId && mapping.client_id && clientId !== mapping.client_id) setMove({ mapping, clientId });
          else void saveMapping(mapping, clientId);
        }} />,
    },
    {
      title: t('integrations.rmm.xcitium.ownerColumn', { defaultValue: 'Match Owner to Contact' }),
      dataIndex: 'contact_assignment_mode', sortable: false,
      render: (_value, mapping) => <Switch id={`xcitium-owner-${mapping.mapping_id}`}
        checked={mapping.contact_assignment_mode === 'auto'} disabled={busy || !mapping.client_id}
        onCheckedChange={checked => void saveMapping(mapping, mapping.client_id, checked)}
        aria-label={t('integrations.rmm.xcitium.ownerForCompany', { defaultValue: 'Match owners to contacts for {{company}}', company: mapping.external_organization_name })} />,
    },
    {
      title: t('integrations.rmm.xcitium.autoSync', { defaultValue: 'Scheduled refresh' }),
      dataIndex: 'auto_sync_assets', sortable: false,
      render: (_value, mapping) => <Switch id={`xcitium-auto-sync-${mapping.mapping_id}`}
        checked={Boolean(mapping.auto_sync_assets)} disabled={!canReadApi || !mapping.client_id}
        aria-label={t('integrations.rmm.xcitium.autoSyncCompany', { defaultValue: 'Refresh imported devices for {{company}}', company: mapping.external_organization_name })}
        onCheckedChange={enabled => void perform(() => setXcitiumCompanyAutoSync({ mappingId: mapping.mapping_id, enabled }),
          () => t('integrations.rmm.xcitium.syncSaved', { defaultValue: 'Scheduled refresh preference saved.' }))} />,
    },
    {
      title: t('integrations.rmm.xcitium.lastImport', { defaultValue: 'Last Import' }),
      dataIndex: 'last_synced_at',
      render: value => value ? new Date(String(value)).toLocaleString() : t('integrations.rmm.xcitium.never', { defaultValue: 'Never' }),
    },
    {
      title: t('integrations.rmm.xcitium.actionsColumn', { defaultValue: 'Actions' }),
      dataIndex: 'mapping_id', sortable: false,
      render: (_value, mapping) => <Button id={`xcitium-sync-${mapping.mapping_id}`} type="button" variant="outline" size="sm"
        disabled={!canReadApi || !mapping.client_id} onClick={() => {
          setTestDeviceId(''); setTestDeviceUuid(''); setError(null); setMessage(null); setImportMapping(mapping);
        }}>
        <Download className="h-4 w-4 mr-2" aria-hidden="true" />
        {t('integrations.rmm.xcitium.importDevice', { defaultValue: 'Import device' })}
      </Button>,
    },
  ];

  return <>
    <Card id="xcitium-integration-settings-card">
      <CardHeader>
        <CardTitle>{t('integrations.rmm.xcitium.title', { defaultValue: 'Xcitium' })}</CardTitle>
        <CardDescription>{t('integrations.rmm.xcitium.description', { defaultValue: 'Connect Xcitium and map its companies to Alga clients to import devices.' })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {error && !importMapping && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {message && <Alert variant="success" role="status"><AlertDescription>{message}</AlertDescription></Alert>}
        <div className="rounded-md border bg-muted/30 p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="text-sm font-medium">{settings?.hasToken
              ? t('integrations.rmm.xcitium.configured', { defaultValue: 'Credentials saved' })
              : t('integrations.rmm.xcitium.notConfigured', { defaultValue: 'Not configured' })}</div>
            <div className="text-xs text-muted-foreground">{settings?.instanceUrl || t('integrations.rmm.xcitium.hostNotSet', { defaultValue: 'Endpoint Manager host not set' })}</div>
          </div>
          <div className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.mappingCount', {
            defaultValue: '{{mapped}} of {{total}} companies mapped', mapped: mappings.filter(mapping => mapping.client_id).length, total: mappings.length,
          })}</div>
        </div>
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2"><Label htmlFor="xcitium-host">{t('integrations.rmm.xcitium.host', { defaultValue: 'Endpoint Manager host' })}</Label>
              <Input id="xcitium-host" value={host} onChange={event => setHost(event.target.value)} disabled={busy || !settings} placeholder="https://example-msp.itsm-us1.comodo.com" /></div>
            <div className="space-y-2"><Label htmlFor="xcitium-token">{t('integrations.rmm.xcitium.token', { defaultValue: 'API token' })}</Label>
              <div className="flex items-center gap-2">
                <Input id="xcitium-token" type={showToken ? 'text' : 'password'} autoComplete="off" autoCapitalize="none" spellCheck={false}
                  value={token} onChange={event => setToken(event.target.value)} disabled={busy || !settings} className="font-mono" />
                <Button id="xcitium-toggle-token-visibility" type="button" variant="outline" className="shrink-0"
                  aria-label={showToken ? t('integrations.rmm.xcitium.hideToken', { defaultValue: 'Hide token' }) : t('integrations.rmm.xcitium.showToken', { defaultValue: 'Show token' })}
                  aria-controls="xcitium-token" disabled={busy || !settings} onClick={() => setShowToken(visible => !visible)}>
                  {showToken ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
                </Button>
              </div>
              {settings?.hasToken && <p className="text-xs text-muted-foreground">{t('integrations.rmm.xcitium.keepToken', { defaultValue: 'A token is saved. Leave blank to keep it.' })}</p>}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button id="xcitium-save" disabled={busy || !settings || !host.trim()} onClick={() => void perform(
              () => saveXcitiumConfiguration({ instanceUrl: host, token: token || undefined }),
              () => { setToken(''); setShowToken(false); return t('integrations.rmm.xcitium.saved', { defaultValue: 'Configuration saved. No connection was made.' }); },
            )}><Save className="h-4 w-4 mr-2" aria-hidden="true" />{t('integrations.rmm.xcitium.save', { defaultValue: 'Save configuration' })}</Button>
            <Button id="xcitium-test" variant="outline" disabled={!canReadApi} onClick={() => void perform(testXcitiumConnection,
              data => t('integrations.rmm.xcitium.tested', { defaultValue: 'Company API readable: {{count}} companies.', defaultValue_one: 'Company API readable: {{count}} company.', count: data.companies }))}>
              {t('integrations.rmm.xcitium.test', { defaultValue: 'Test connection' })}</Button>
            <Button id="xcitium-disconnect" variant="outline" disabled={busy || !settings?.hasToken} onClick={() => void perform(disconnectXcitium,
              () => { setToken(''); setShowToken(false); return t('integrations.rmm.xcitium.disconnected', { defaultValue: 'Saved token removed. Imported assets are retained.' }); })}>
              <Unlink className="h-4 w-4 mr-2" aria-hidden="true" />{t('integrations.rmm.xcitium.disconnect', { defaultValue: 'Remove saved token' })}</Button>
          </div>
        </div>
        <div className="rounded-md border bg-background p-4 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">{t('integrations.rmm.xcitium.companies', { defaultValue: 'Company Mapping' })}</h3>
              <p className="text-xs text-muted-foreground">{t('integrations.rmm.xcitium.mappingDescription', { defaultValue: 'Map each Xcitium company to an Alga client, then import a test device.' })}</p>
            </div>
            <Button id="xcitium-discover" type="button" variant="outline" size="sm" disabled={!canReadApi} onClick={() => void perform(syncXcitiumCompanies,
              data => t('integrations.rmm.xcitium.discovered', { defaultValue: '{{count}} companies discovered. Map a client before importing devices.', defaultValue_one: '{{count}} company discovered. Map a client before importing devices.', count: data.companies }))}>
              <RefreshCw className="h-4 w-4 mr-2" aria-hidden="true" />
              {t('integrations.rmm.xcitium.discover', { defaultValue: 'Sync Companies' })}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Input id="xcitium-company-search" value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} containerClassName="w-full sm:max-w-sm"
              aria-label={t('integrations.rmm.xcitium.searchCompanies', { defaultValue: 'Search companies' })}
              placeholder={t('integrations.rmm.xcitium.searchCompanies', { defaultValue: 'Search companies' })} />
            <CustomSelect id="xcitium-mapping-filter" value={mappingFilter} className="w-[180px]"
              placeholder={t('integrations.rmm.xcitium.mappingStatus', { defaultValue: 'Mapping status' })}
              onValueChange={value => { setMappingFilter(value); setPage(1); }} options={[
                { value: 'all', label: t('integrations.rmm.xcitium.allCompanies', { defaultValue: 'All companies' }) },
                { value: 'mapped', label: t('integrations.rmm.xcitium.mapped', { defaultValue: 'Mapped' }) },
                { value: 'unmapped', label: t('integrations.rmm.xcitium.unmapped', { defaultValue: 'Unmapped' }) },
              ]} />
          </div>
          {!settings ? <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.loading', { defaultValue: 'Loading companies…' })}</p>
            : mappings.length === 0 ? <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.emptyCompanies', { defaultValue: 'No companies found. Click Sync Companies to load them from Xcitium.' })}</p>
            : filteredMappings.length === 0 ? <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.noMatches', { defaultValue: 'No companies match your search or filter.' })}</p>
            : <DataTable id="xcitium-company-mappings" data={filteredMappings} columns={columns} pagination pageSize={10} currentPage={page} onPageChange={setPage} />}
          <p className="text-xs text-muted-foreground">{t('integrations.rmm.xcitium.ownerHelp', { defaultValue: 'Match the Xcitium enrollment owner’s email to an existing Alga contact. This is not the Windows logged-in user. Leave off if owners are admin accounts; manual assignments are preserved.' })}</p>
        </div>
        <p className="text-xs text-muted-foreground">{t('integrations.rmm.xcitium.previewLimits', { defaultValue: 'Import devices individually, then opt their company into scheduled refresh. Only imported devices are refreshed. Remote Desktop opens the installed Xcitium client; re-import older devices once to record their UUID. Alert tickets and automatic closure are pending API verification.' })}</p>
        {settings && !settings.previewEnabled && <Alert><AlertDescription>{t('integrations.rmm.xcitium.apiDisabled', { defaultValue: 'API access is disabled. Ask your administrator to enable the Xcitium preview to test the connection and sync companies.' })}</AlertDescription></Alert>}
      </CardContent>
    </Card>
    {settings?.previewEnabled && settings.hasToken && settings.isActive && <RmmDeviceSyncSettings provider="xcitium" onSaved={() => void load()} />}
    <Dialog id="xcitium-import-device-dialog" isOpen={Boolean(importMapping)} onClose={() => { if (!busy) { setImportMapping(null); setError(null); } }}
      title={t('integrations.rmm.xcitium.importDevice', { defaultValue: 'Import device' })}>
      <DialogContent>
        <div className="space-y-4">
          <p className="text-sm font-medium">{importMapping?.external_organization_name || importMapping?.external_organization_id}</p>
          <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.testDeviceHelp', { defaultValue: 'Import one device by matching both its ID and UUID. Xcitium returns the company inventory; only the matching device is imported.' })}</p>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          <div className="space-y-2"><Label htmlFor="xcitium-test-device-id">{t('integrations.rmm.xcitium.testDeviceId', { defaultValue: 'Device ID' })}</Label>
            <Input id="xcitium-test-device-id" type="number" min={1} step={1} value={testDeviceId} disabled={busy} onChange={event => setTestDeviceId(event.target.value)} /></div>
          <div className="space-y-2"><Label htmlFor="xcitium-test-device-uuid">{t('integrations.rmm.xcitium.testDeviceUuid', { defaultValue: 'Device UUID' })}</Label>
            <Input id="xcitium-test-device-uuid" value={testDeviceUuid} disabled={busy} onChange={event => setTestDeviceUuid(event.target.value)} /></div>
          <DialogFooter>
            <Button id="xcitium-cancel-import" variant="outline" disabled={busy} onClick={() => { setImportMapping(null); setError(null); }}>
              {t('integrations.rmm.xcitium.cancel', { defaultValue: 'Cancel' })}</Button>
            <Button id="xcitium-confirm-import" disabled={!canReadApi || !importMapping?.client_id || !selectedDevice.success}
              onClick={async () => {
                if (!importMapping || !selectedDevice.success) return;
                const imported = await perform(() => syncXcitiumDevices(importMapping.mapping_id, selectedDevice.data),
                  data => t('integrations.rmm.xcitium.synced', {
                    defaultValue: '{{devices}}; {{contacts}}.',
                    devices: t('integrations.rmm.xcitium.devicesImported', { count: data.imported,
                      defaultValue: '{{count}} devices imported', defaultValue_one: '{{count}} device imported' }),
                    contacts: t('integrations.rmm.xcitium.contactsAssigned', { count: data.assigned,
                      defaultValue: '{{count}} contacts assigned', defaultValue_one: '{{count}} contact assigned' }),
                  }));
                if (imported) setImportMapping(null);
              }}>
              {busy ? t('integrations.rmm.xcitium.importing', { defaultValue: 'Importing…' }) : t('integrations.rmm.xcitium.importDevice', { defaultValue: 'Import device' })}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
    <RmmOrganizationClientChangeDialog mappingId={move?.mapping.mapping_id ?? null}
      pendingClientName={move ? pendingClients[move.clientId]?.client_name ?? t('integrations.rmm.xcitium.selectedClient', { defaultValue: 'the selected client' }) : null}
      isOpen={Boolean(move)} onCancel={() => { if (!busy) setMove(null); }} isConfirming={busy}
      onConfirm={() => { if (move) void saveMapping(move.mapping, move.clientId).then(saved => { if (saved) setMove(null); }); }} />
  </>;
}
