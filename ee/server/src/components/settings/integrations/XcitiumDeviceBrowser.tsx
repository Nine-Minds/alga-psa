'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Download, RefreshCw } from 'lucide-react';
import type { ColumnDefinition } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { importXcitiumDevices, listXcitiumDevices } from '../../../lib/actions/integrations/xcitiumActions';
import { XCITIUM_IMPORT_BATCH_LIMIT } from '../../../lib/integrations/xcitium/deviceIdentity';

type Inventory = Extract<Awaited<ReturnType<typeof listXcitiumDevices>>, { success: true }>['data'];
type Device = Inventory['devices'][number];

export default function XcitiumDeviceBrowser({ mapping, onClose, onImported }: {
  mapping: { mapping_id: string; external_organization_name: string; client_id: string | null };
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const { t } = useTranslation('msp/integrations');
  const label = (key: string, defaultValue: string, values: Record<string, unknown> = {}) => t(`integrations.rmm.xcitium.devices.${key}`, { defaultValue, ...values });
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const requestId = useRef(0);
  const { clients } = useClientNames(mapping.client_id ? [mapping.client_id] : [], searchClientsForPicker);
  const load = useCallback(async () => {
    const request = ++requestId.current;
    setLoading(true); setError(null); setInventory(null); setSelected(new Set());
    try {
      const result = await listXcitiumDevices(mapping.mapping_id);
      if (request !== requestId.current) return;
      if (result.success === false) { setError(result.error); return; }
      setInventory(result.data);
    } catch {
      if (request === requestId.current) setError(t('integrations.rmm.xcitium.devices.loadFailed', { defaultValue: 'Unable to load devices. Try refreshing the list.' }));
    } finally { if (request === requestId.current) setLoading(false); }
  }, [mapping.mapping_id, t]);
  useEffect(() => {
    void load();
    const requests = requestId;
    return () => { requests.current++; };
  }, [load]);

  const mappingChanged = Boolean(inventory && inventory.clientId !== mapping.client_id);
  const canImport = Boolean(mapping.client_id && inventory && !mappingChanged && !loading && !importing);
  const selectable = (device: Device) => Boolean(device.uuid && !device.deleted && !device.differentClient);
  const filtered = (inventory?.devices ?? []).filter(device => {
    const matches = `${device.name} ${device.os} ${device.ownerEmail}`.toLowerCase().includes(query.trim().toLowerCase());
    return matches && (filter === 'all' || (filter === 'imported' ? Boolean(device.assetId) : !device.assetId));
  });
  const columns: ColumnDefinition<Device>[] = [
    { id: 'selection', title: '', dataIndex: 'id', width: '48px', sortable: false, render: (_value, device) => <Checkbox id={`xcitium-select-device-${device.id}`}
      aria-label={label('select', 'Select {{name}}', { name: device.name })} checked={selected.has(device.id)}
      disabled={!canImport || !selectable(device) || (!selected.has(device.id) && selected.size >= XCITIUM_IMPORT_BATCH_LIMIT)}
      onChange={event => setSelected(previous => {
        const next = new Set(previous);
        if (event.target.checked) next.add(device.id); else next.delete(device.id);
        return next;
      })} /> },
    { title: label('name', 'Device'), dataIndex: 'name', render: (_value, device) => <div>
      <span className="font-medium">{device.name}</span>
      {!device.uuid && <div className="text-xs text-muted-foreground">{label('identityMissing', 'Device identity unavailable')}</div>}
    </div> },
    { title: label('os', 'Operating system'), dataIndex: 'os', keep: 3, render: value => value || label('unknown', 'Unknown') },
    { title: label('status', 'Status'), dataIndex: 'online', keep: 1, render: (_value, device) => device.deleted ? label('deleted', 'Deleted')
      : device.online === null ? label('unknown', 'Unknown') : device.online ? label('online', 'Online') : label('offline', 'Offline') },
    { title: label('owner', 'Enrollment owner'), dataIndex: 'ownerEmail', keep: 4 },
    { title: label('asset', 'Alga asset'), dataIndex: 'assetId', keep: 2, render: (_value, device) => device.assetId
      ? <div><Link href={`/msp/assets/${device.assetId}`} className="text-primary underline" target="_blank" rel="noopener noreferrer">{label('viewAsset', 'View asset')}</Link>
        {device.differentClient && <div className="text-xs text-muted-foreground">{label('differentClient', 'Mapped to another client')}</div>}</div>
      : label('notImported', 'Not imported') },
  ];
  return <Dialog id="xcitium-device-browser" isOpen onClose={() => { if (!importing) onClose(); }} className="max-w-6xl"
    title={label('title', 'Devices — {{company}}', { company: mapping.external_organization_name })}>
    <DialogContent>
      <div className="space-y-4">
        {mapping.client_id ? <p className="text-sm">{label('destination', 'Selected devices will be imported into {{client}}.', {
          client: clients[mapping.client_id]?.client_name ?? label('mappedClient', 'the mapped Alga client'),
        })}</p> : <Alert><AlertDescription>{label('mapFirst', 'Map this company to an Alga client before importing devices.')}</AlertDescription></Alert>}
        {mappingChanged && <Alert variant="destructive"><AlertDescription>{label('mappingChanged', 'The company mapping changed. Close this list and reopen it before importing.')}</AlertDescription></Alert>}
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {message && <Alert variant="success" role="status"><AlertDescription>{message}</AlertDescription></Alert>}
        <div className="flex flex-wrap items-center gap-3">
          <Input id="xcitium-device-search" aria-label={label('search', 'Search devices')} placeholder={label('search', 'Search devices')}
            value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} containerClassName="w-full sm:max-w-sm" />
          <CustomSelect id="xcitium-device-filter" value={filter} className="w-[180px]" placeholder={label('filter', 'Import status')}
            onValueChange={value => { setFilter(value); setPage(1); }} options={[
              { value: 'all', label: label('all', 'All devices') }, { value: 'new', label: label('notImported', 'Not imported') },
              { value: 'imported', label: label('imported', 'Imported') },
            ]} />
          <Button id="xcitium-refresh-devices" variant="outline" disabled={loading || importing} onClick={() => void load()}>
            <RefreshCw className="h-4 w-4 mr-2" />{label('refresh', 'Refresh list')}</Button>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Button id="xcitium-select-filtered" size="sm" variant="outline" disabled={!canImport || !filtered.some(selectable)} onClick={() => {
            setSelected(new Set(filtered.filter(selectable).slice(0, XCITIUM_IMPORT_BATCH_LIMIT).map(device => device.id)));
          }}>{label('selectFiltered', 'Select filtered devices (up to {{limit}})', { limit: XCITIUM_IMPORT_BATCH_LIMIT })}</Button>
          <Button id="xcitium-clear-device-selection" size="sm" variant="ghost" disabled={importing || selected.size === 0} onClick={() => setSelected(new Set())}>{label('clear', 'Clear selection')}</Button>
          <span>{label('selectedCount', '{{selected}} selected · {{devices}}', { selected: selected.size, devices: t('integrations.rmm.xcitium.devices.total', { count: inventory?.devices.length ?? 0, defaultValue: '{{count}} devices', defaultValue_one: '{{count}} device' }) })}</span>
        </div>
        {loading ? <p role="status">{label('loading', 'Loading devices…')}</p>
          : inventory && filtered.length === 0 ? <p>{label('empty', 'No devices match this view.')}</p>
          : inventory && <DataTable id="xcitium-devices-table" data={filtered} columns={columns} pagination pageSize={10} currentPage={page} onPageChange={setPage} />}
        <p className="text-xs text-muted-foreground">{label('help', 'Importing an existing device refreshes its asset. Contact assignments follow the company’s owner-matching setting; you can manage assignments from View asset.')}</p>
        <DialogFooter>
          <Button id="xcitium-close-devices" variant="outline" disabled={importing} onClick={onClose}>{label('close', 'Close')}</Button>
          <Button id="xcitium-import-selected" disabled={!canImport || !selected.size} onClick={async () => {
            if (!inventory || !mapping.client_id || !canImport) return;
            setImporting(true); setError(null); setMessage(null);
            try {
              const devices = inventory.devices.filter(device => selected.has(device.id) && selectable(device))
                .flatMap(device => device.uuid ? [{ id: device.id, uuid: device.uuid }] : []);
              const result = await importXcitiumDevices({ mappingId: mapping.mapping_id, clientId: mapping.client_id, devices });
              if (result.success === false) { setError(result.error); return; }
              setSelected(new Set());
              setMessage(t('integrations.rmm.xcitium.synced', { defaultValue: '{{devices}}; {{contacts}}.',
                devices: t('integrations.rmm.xcitium.devicesImported', { count: result.data.imported, defaultValue: '{{count}} devices imported', defaultValue_one: '{{count}} device imported' }),
                contacts: t('integrations.rmm.xcitium.contactsAssigned', { count: result.data.assigned, defaultValue: '{{count}} contacts assigned', defaultValue_one: '{{count}} contact assigned' }),
              }) + (result.data.softwareFailed > 0 ? ` ${label('softwareFailed',
                'Software inventory could not be refreshed for {{count}} devices; existing software was kept.',
                { count: result.data.softwareFailed, defaultValue_one: 'Software inventory could not be refreshed for {{count}} device; existing software was kept.' })}` : ''));
              await load();
              await onImported();
            } catch { setError(label('importFailed', 'Could not complete the import or refresh the result. Refresh the list before retrying.')); }
            finally { setImporting(false); }
          }}><Download className="h-4 w-4 mr-2" />{importing ? label('importing', 'Importing…') : label('importSelected', 'Import selected ({{count}})', { count: selected.size })}</Button>
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
