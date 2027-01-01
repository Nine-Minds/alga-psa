// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
const h = vi.hoisted(() => ({ list: vi.fn(), import: vi.fn(), imported: vi.fn() }));
vi.mock('../../../../lib/actions/integrations/xcitiumActions', () => ({ listXcitiumDevices: h.list, importXcitiumDevices: h.import }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, options: any = {}) => String(options.count === 1 ? options.defaultValue_one ?? options.defaultValue : options.defaultValue)
    .replace(/\{\{(\w+)\}\}/g, (_match, key) => String(options[key] ?? ''));
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatDate: String }) };
});
vi.mock('@alga-psa/ui/hooks/useClientNames', () => ({ useClientNames: () => ({ clients: { 'client-a': { client_name: 'Alga client' } } }) }));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('next/link', () => ({ default: (props: any) => <a {...props} /> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant: _v, size: _s, ...props }: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: ({ containerClassName: _c, ...props }: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: (props: any) => <input type="checkbox" {...props} /> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children, variant: _v, ...props }: any) => <div {...props}>{children}</div>, AlertDescription: ({ children }: any) => <p>{children}</p> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ children, title }: any) => <div role="dialog" aria-label={title}>{children}</div>, DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data, columns }: any) => <table><tbody>{data.map((row: any) =>
  <tr key={row.id}>{columns.map((column: any) => <td key={column.dataIndex}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</td>)}</tr>
)}</tbody></table> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ options, value, onValueChange, placeholder }: any) =>
  <select aria-label={placeholder} value={value} onChange={event => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
import XcitiumDeviceBrowser from '../../../../components/settings/integrations/XcitiumDeviceBrowser';
const mapping = { mapping_id: 'mapping', client_id: 'client-a', external_organization_name: 'Synthetic company' };
const device = { id: 10, uuid: '11111111-1111-4111-8111-111111111111', name: 'WORKSTATION', os: 'Windows', online: true, ownerEmail: '', deleted: false, assetId: null, differentClient: false };
const inventory = { clientId: 'client-a', devices: [device, { ...device, id: 11, name: 'SERVER', online: false }] };
const open = (props = {}) => render(<XcitiumDeviceBrowser mapping={mapping} onClose={vi.fn()} onImported={h.imported} {...props} />);
beforeEach(() => {
  vi.clearAllMocks(); h.list.mockResolvedValue({ success: true, data: inventory });
  h.import.mockResolvedValue({ success: true, data: { imported: 1, assigned: 0, softwareFailed: 0 } }); h.imported.mockResolvedValue(undefined);
});
describe('Xcitium device browser', () => {
  it('appends a software failure note to a successful device import', async () => {
    h.import.mockResolvedValue({ success: true, data: { imported: 1, assigned: 0, softwareFailed: 1 } });
    open(); await screen.findByText('WORKSTATION');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select WORKSTATION' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import selected (1)' }));
    await screen.findByText('1 device imported; 0 contacts assigned. Software inventory could not be refreshed for 1 device; existing software was kept.');
    await waitFor(() => expect(h.imported).toHaveBeenCalled());
  });
  it('lists the company inventory without importing until devices are selected', async () => {
    open();
    await screen.findByText('WORKSTATION');
    expect(screen.getByText('SERVER')).toBeInTheDocument();
    expect(screen.getByText('Online')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import selected (0)' })).toBeDisabled();
    expect(h.import).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select SERVER' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import selected (1)' }));
    await waitFor(() => expect(h.import).toHaveBeenCalledWith({ mappingId: 'mapping', clientId: 'client-a', devices: [{ id: 11, uuid: device.uuid }] }));
    await waitFor(() => expect(h.imported).toHaveBeenCalled());
    expect(screen.getByText('1 device imported; 0 contacts assigned.')).toBeInTheDocument();
  });
  it('selects only the visible search results, with no implicit import of other devices', async () => {
    open(); await screen.findByText('WORKSTATION');
    fireEvent.change(screen.getByRole('textbox', { name: 'Search devices' }), { target: { value: 'SERVER' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select filtered devices (up to 200)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import selected (1)' }));
    await waitFor(() => expect(h.import.mock.calls[0][0].devices.map((d: any) => d.id)).toEqual([11]));
  });
  it('excludes deleted, missing-identity, and differently mapped devices from bulk selection', async () => {
    h.list.mockResolvedValue({ success: true, data: { clientId: 'client-a', devices: [device,
      { ...device, id: 11, name: 'DELETED', deleted: true }, { ...device, id: 12, name: 'MISSING', uuid: null },
      { ...device, id: 13, name: 'OTHER CLIENT', assetId: 'asset-13', differentClient: true },
    ] } });
    open(); await screen.findByText('WORKSTATION');
    expect(screen.getByRole('checkbox', { name: 'Select DELETED' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Select MISSING' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Select OTHER CLIENT' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Select filtered devices (up to 200)' }));
    expect(screen.getByRole('button', { name: 'Import selected (1)' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'View asset' })).toHaveAttribute('href', '/msp/assets/asset-13');
  });
  it('allows browsing an unmapped company while keeping imports disabled', async () => {
    h.list.mockResolvedValue({ success: true, data: { ...inventory, clientId: null } });
    open({ mapping: { ...mapping, client_id: null } });
    await screen.findByText('WORKSTATION');
    expect(screen.getByRole('checkbox', { name: 'Select WORKSTATION' })).toBeDisabled();
    expect(h.import).not.toHaveBeenCalled();
  });
  it('requires reopening the list when its client mapping has changed', async () => {
    h.list.mockResolvedValue({ success: true, data: { ...inventory, clientId: 'other-client' } });
    open(); await screen.findByText(/The company mapping changed/);
    expect(screen.getByRole('checkbox', { name: 'Select WORKSTATION' })).toBeDisabled();
  });
  it('keeps the selection and displays an import failure without reporting success', async () => {
    h.import.mockResolvedValue({ success: false, error: 'Selected device changed.' });
    open(); await screen.findByText('WORKSTATION');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select WORKSTATION' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import selected (1)' }));
    await screen.findByText('Selected device changed.');
    expect(screen.getByRole('checkbox', { name: 'Select WORKSTATION' })).toBeChecked();
    expect(h.imported).not.toHaveBeenCalled();
  });
});
