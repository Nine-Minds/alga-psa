// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
const h = vi.hoisted(() => ({
  get: vi.fn(), save: vi.fn(), test: vi.fn(), discover: vi.fn(), sync: vi.fn(), update: vi.fn(), disconnect: vi.fn(),
}));
vi.mock('../../../../lib/actions/integrations/xcitiumActions', () => ({
  getXcitiumSettings: h.get, saveXcitiumConfiguration: h.save, testXcitiumConnection: h.test,
  syncXcitiumCompanies: h.discover, syncXcitiumDevices: h.sync, updateXcitiumMapping: h.update, disconnectXcitium: h.disconnect,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>, CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <h2>{children}</h2>, CardDescription: ({ children }: any) => <p>{children}</p> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant: _variant, children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, title }: any) => isOpen ? <div role="dialog" aria-label={title}>{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data, columns }: any) => <table><tbody>{data.map((row: any) =>
  <tr key={row.mapping_id}>{columns.map((column: any) => <td key={column.dataIndex}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</td>)}</tr>
)}</tbody></table> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ options, value, onValueChange, placeholder }: any) =>
  <select aria-label={placeholder} value={value} onChange={event => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: ({ onAddNew }: any) => onAddNew ? <button onClick={onAddNew}>Add new client</button> : null }));
vi.mock('@alga-psa/ui/context', () => ({ useQuickAddClient: () => ({
  renderQuickAddClient: (props: any) => props.open ? <div role="dialog" aria-label="New client">
    <span>{props.initialClientName}</span><button onClick={() => props.onClientAdded({ client_id: 'new-client' })}>Create client</button>
  </div> : null,
}) }));
vi.mock('../../../../components/settings/integrations/XcitiumDeviceBrowser', () => ({ default: ({ mapping }: any) => <div role="dialog" aria-label="Devices">{mapping.external_organization_name}</div> }));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog', () => ({ RmmOrganizationClientChangeDialog: () => null }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings', () => ({ RmmDeviceSyncSettings: () => <div>Device sync settings</div> }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings', () => ({
  RmmAlertAutomationSettings: ({ integrationId, provider }: any) => <div>Alert automation {provider} {integrationId}</div> }));
import XcitiumIntegrationSettings from '../../../../components/settings/integrations/XcitiumIntegrationSettings';
const data = { instanceUrl: 'https://example-msp.itsm-us1.comodo.com', hasToken: true, isActive: false, mappings: [] };
beforeEach(() => { vi.clearAllMocks(); h.get.mockResolvedValue({ success: true, data }); h.save.mockResolvedValue({ success: true, data: { saved: true } }); });
describe('Xcitium settings', () => {
  it('opens the company device browser instead of asking for IDs', async () => {
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [{
      mapping_id: 'mapping', client_id: 'client-a', external_organization_name: 'Synthetic company', external_organization_id: '1',
    }] } });
    render(<XcitiumIntegrationSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'View devices' }));
    expect(screen.getByRole('dialog', { name: 'Devices' })).toHaveTextContent('Synthetic company');
    expect(screen.queryByLabelText('Device ID')).toBeNull();
    expect(h.sync).not.toHaveBeenCalled();
  });
  it('uses the standard client form and maps the created client back to the company', async () => {
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [{
      mapping_id: 'mapping', client_id: null, external_organization_name: 'New company', external_organization_id: '1',
    }] } });
    h.update.mockResolvedValue({ success: true, data: { saved: true } });
    render(<XcitiumIntegrationSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add new client' }));
    expect(screen.getByRole('dialog', { name: 'New client' })).toHaveTextContent('New company');
    fireEvent.click(screen.getByRole('button', { name: 'Create client' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith({ mappingId: 'mapping', clientId: 'new-client', assignByOwner: false, expectedClientId: null }));
  });
  it('offers alert automation only once the integration is connected', async () => {
    const { unmount } = render(<XcitiumIntegrationSettings />);
    await screen.findByDisplayValue(data.instanceUrl);
    expect(screen.queryByText(/Alert automation/)).toBeNull();
    unmount();
    h.get.mockResolvedValue({ success: true, data: { ...data, isActive: true, integrationId: 'integration-1' } });
    render(<XcitiumIntegrationSettings />);
    expect(await screen.findByText('Alert automation xcitium integration-1')).toBeTruthy();
    expect(screen.getByText(/Antivirus and EDR detections are not included/)).toBeTruthy();
  });
  it('loads local settings without automatically testing, discovering, or syncing', async () => {
    render(<XcitiumIntegrationSettings />);
    await screen.findByText('A token is saved. Leave blank to keep it.');
    expect(h.test).not.toHaveBeenCalled(); expect(h.discover).not.toHaveBeenCalled(); expect(h.sync).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Sync Companies' })).toBeEnabled();
  });
  it.each([
    { hasToken: true, isActive: true, visible: true },
    { hasToken: true, isActive: false, visible: false },
    { hasToken: false, isActive: true, visible: false },
  ])('shows scheduling controls only for an active connection with a saved token: %s', async ({ hasToken, isActive, visible }) => {
    h.get.mockResolvedValue({ success: true, data: { ...data, hasToken, isActive } });
    render(<XcitiumIntegrationSettings />);
    await waitFor(() => expect(screen.getByLabelText('Endpoint Manager host')).toHaveValue(data.instanceUrl));
    expect(Boolean(screen.queryByText('Device sync settings'))).toBe(visible);
    if (!hasToken) {
      expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Sync Companies' })).toBeDisabled();
    }
  });
  it('saves only the edited configuration and clears the token from the form', async () => {
    render(<XcitiumIntegrationSettings />);
    await screen.findByText('A token is saved. Leave blank to keep it.');
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'synthetic-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
    await waitFor(() => expect(h.save).toHaveBeenCalledWith({ instanceUrl: data.instanceUrl, token: 'synthetic-token' }));
    await waitFor(() => expect(screen.getByLabelText('API token')).toHaveValue(''));
    expect(h.test).not.toHaveBeenCalled(); expect(h.sync).not.toHaveBeenCalled();
  });
  it('requires saving edited credentials before explicitly testing a connection', async () => {
    render(<XcitiumIntegrationSettings />);
    await screen.findByText('A token is saved. Leave blank to keep it.');
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'unsaved-token' } });
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
  });
});
