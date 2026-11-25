'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { RmmOrganizationClientChangeDialog } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog';
import { xcitiumDeviceSelectionSchema } from '../../../lib/integrations/xcitium/deviceIdentity';
import { getXcitiumSettings, saveXcitiumConfiguration, testXcitiumConnection, syncXcitiumCompanies,
  syncXcitiumDevices, updateXcitiumMapping, disconnectXcitium } from '../../../lib/actions/integrations/xcitiumActions';

type SettingsResult = Awaited<ReturnType<typeof getXcitiumSettings>>;
type Settings = Extract<SettingsResult, { success: true }>['data'];
type Mapping = Settings['mappings'][number];

export default function XcitiumIntegrationSettings() {
  const { t } = useTranslation('msp/integrations');
  const [settings, setSettings] = useState<Settings | null>(null);
  const [host, setHost] = useState('');
  const [token, setToken] = useState('');
  const [testDeviceId, setTestDeviceId] = useState('');
  const [testDeviceUuid, setTestDeviceUuid] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [move, setMove] = useState<{ mapping: Mapping; clientId: string } | null>(null);
  const load = useCallback(async () => {
    const result = await getXcitiumSettings();
    if (result.success === false) throw new Error(result.error);
    setSettings(result.data);
    setHost(result.data.instanceUrl);
  }, []);
  useEffect(() => { void load().catch(() => setError(t('integrations.rmm.xcitium.loadError', { defaultValue: 'Unable to load Xcitium settings.' }))); }, [load, t]);

  async function perform<R>(work: () => Promise<{ success: true; data: R } | { success: false; error: string }>, success: (data: R) => string) {
    setBusy(true); setError(null); setMessage(null);
    try {
      const result = await work();
      if (result.success === false) { setError(result.error); return; }
      setMessage(success(result.data));
      await load();
    } catch { setError(t('integrations.rmm.xcitium.operationError', { defaultValue: 'The operation failed. Please try again.' })); }
    finally { setBusy(false); }
  }
  function saveMapping(mapping: Mapping, clientId: string | null, assignByOwner = mapping.contact_assignment_mode === 'auto') {
    return perform(() => updateXcitiumMapping({ mappingId: mapping.mapping_id, clientId, assignByOwner }),
      () => t('integrations.rmm.xcitium.mappingSaved', { defaultValue: 'Company mapping saved.' }));
  }
  const canReadApi = Boolean(settings?.previewEnabled && settings.hasToken && !busy && host === settings.instanceUrl && !token);
  const selectedDevice = xcitiumDeviceSelectionSchema.safeParse({ id: Number(testDeviceId), uuid: testDeviceUuid });
  return <div className="space-y-6">
    <Card><CardHeader><CardTitle>{t('integrations.rmm.xcitium.title', { defaultValue: 'Xcitium preview' })}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.preview', { defaultValue: 'Save your connection details to prepare the integration. API access requires preview access to be enabled by your administrator. Scheduled sync is unavailable.' })}</p>
        <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.pending', { defaultValue: 'RMM, EDR, and ITDR alert tickets, automatic closure, and remote control are pending API verification.' })}</p>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        {message && <p role="status" className="text-sm">{message}</p>}
        <div><Label htmlFor="xcitium-host">{t('integrations.rmm.xcitium.host', { defaultValue: 'Endpoint Manager host' })}</Label>
          <Input id="xcitium-host" value={host} onChange={event => setHost(event.target.value)} disabled={busy || !settings} placeholder="https://example-msp.itsm-us1.comodo.com" /></div>
        <div><Label htmlFor="xcitium-token">{t('integrations.rmm.xcitium.token', { defaultValue: 'API token' })}</Label>
          <Input id="xcitium-token" type="password" autoComplete="new-password" value={token} onChange={event => setToken(event.target.value)} disabled={busy || !settings} />
          {settings?.hasToken && <p className="text-xs text-muted-foreground">{t('integrations.rmm.xcitium.keepToken', { defaultValue: 'A token is saved. Leave blank to keep it.' })}</p>}</div>
        <div className="flex flex-wrap gap-2">
          <Button id="xcitium-save" disabled={busy || !settings || !host.trim()} onClick={() => void perform(
            () => saveXcitiumConfiguration({ instanceUrl: host, token: token || undefined }),
            () => { setToken(''); return t('integrations.rmm.xcitium.saved', { defaultValue: 'Configuration saved. No connection was made.' }); },
          )}>{t('integrations.rmm.xcitium.save', { defaultValue: 'Save configuration' })}</Button>
          <Button id="xcitium-test" variant="outline" disabled={!canReadApi} onClick={() => void perform(testXcitiumConnection,
            data => t('integrations.rmm.xcitium.tested', { defaultValue: 'Company API readable: {{count}} companies.', count: data.companies }))}>{t('integrations.rmm.xcitium.test', { defaultValue: 'Test connection' })}</Button>
          <Button id="xcitium-disconnect" variant="outline" disabled={busy || !settings?.hasToken} onClick={() => void perform(disconnectXcitium,
            () => { setToken(''); return t('integrations.rmm.xcitium.disconnected', { defaultValue: 'Saved token removed. Imported assets are retained.' }); })}>{t('integrations.rmm.xcitium.disconnect', { defaultValue: 'Remove saved token' })}</Button>
        </div>
      </CardContent>
    </Card>
    <Card><CardHeader><CardTitle>{t('integrations.rmm.xcitium.companies', { defaultValue: 'Company mapping' })}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <Button id="xcitium-discover" variant="outline" disabled={!canReadApi} onClick={() => void perform(syncXcitiumCompanies,
          data => t('integrations.rmm.xcitium.discovered', { defaultValue: '{{count}} companies discovered. Map a client before importing devices.', count: data.companies }))}>{t('integrations.rmm.xcitium.discover', { defaultValue: 'Discover companies' })}</Button>
        <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.ownerHelp', { defaultValue: 'Owner matching uses the enrollment owner’s email, not the signed-in user. Enable it only when enrollment owners represent device users. Manual assignments are preserved.' })}</p>
        <p className="text-sm text-muted-foreground">{t('integrations.rmm.xcitium.testDeviceHelp', { defaultValue: 'This preview imports only the device matching both identifiers below. The API request still reads company inventory; other devices are not imported.' })}</p>
        <div><Label htmlFor="xcitium-test-device-id">{t('integrations.rmm.xcitium.testDeviceId', { defaultValue: 'Test device ID' })}</Label>
          <Input id="xcitium-test-device-id" type="number" min={1} step={1} value={testDeviceId} disabled={busy}
            onChange={event => setTestDeviceId(event.target.value)} /></div>
        <div><Label htmlFor="xcitium-test-device-uuid">{t('integrations.rmm.xcitium.testDeviceUuid', { defaultValue: 'Test device UUID' })}</Label>
          <Input id="xcitium-test-device-uuid" value={testDeviceUuid} disabled={busy}
            onChange={event => setTestDeviceUuid(event.target.value)} /></div>
        {settings?.mappings.map(mapping => <div key={mapping.mapping_id} className="space-y-3 rounded border p-4">
          <p className="font-medium">{mapping.external_organization_name || mapping.external_organization_id}</p>
          <ClientPicker id={`xcitium-client-${mapping.mapping_id}`} searchClients={searchClientsForPicker}
            selectedClientId={mapping.client_id} disabled={busy} onSelect={clientId => {
              if (clientId && mapping.client_id && clientId !== mapping.client_id) setMove({ mapping, clientId });
              else void saveMapping(mapping, clientId);
            }} />
          <Switch id={`xcitium-owner-${mapping.mapping_id}`} checked={mapping.contact_assignment_mode === 'auto'} disabled={busy || !mapping.client_id}
            onCheckedChange={checked => void saveMapping(mapping, mapping.client_id, checked)}
            label={t('integrations.rmm.xcitium.ownerMatching', { defaultValue: 'Assign devices using the Xcitium owner' })} />
          <Button id={`xcitium-sync-${mapping.mapping_id}`} variant="outline" disabled={!canReadApi || !mapping.client_id || !selectedDevice.success}
            onClick={() => { if (selectedDevice.success) void perform(() => syncXcitiumDevices(mapping.mapping_id, selectedDevice.data),
              data => t('integrations.rmm.xcitium.synced', { defaultValue: '{{count}} devices imported; {{assigned}} contacts assigned.', count: data.imported, assigned: data.assigned })); }}>
            {t('integrations.rmm.xcitium.sync', { defaultValue: 'Import selected test device' })}
          </Button>
        </div>)}
      </CardContent>
    </Card>
    <RmmOrganizationClientChangeDialog mappingId={move?.mapping.mapping_id ?? null} pendingClientName={move?.clientId ?? null}
      isOpen={Boolean(move)} onCancel={() => setMove(null)} isConfirming={busy}
      onConfirm={() => { if (move) void saveMapping(move.mapping, move.clientId).then(() => setMove(null)); }} />
  </div>;
}
