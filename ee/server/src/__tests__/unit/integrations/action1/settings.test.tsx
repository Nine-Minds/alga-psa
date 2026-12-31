// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  get: vi.fn(), save: vi.fn(), test: vi.fn(), discover: vi.fn(), sync: vi.fn(), update: vi.fn(), disconnect: vi.fn(),
  saveAlerts: vi.fn(), checkAlerts: vi.fn(),
  /** False stands for a tree without WorkspaceProviders, like the settings routes. */
  quickAddProvider: { present: true },
  dialog: (props: any) => props.open ? React.createElement('div', { role: 'dialog', 'aria-label': 'New client' },
    React.createElement('span', null, props.initialClientName),
    React.createElement('button', { onClick: () => props.onClientAdded({ client_id: 'new-client' }) }, 'Create client')) : null,
}));
vi.mock('../../../../lib/actions/integrations/action1Actions', () => ({
  getAction1Settings: h.get, saveAction1Configuration: h.save, testAction1Connection: h.test,
  syncAction1Organizations: h.discover, syncAction1Devices: h.sync, updateAction1Mapping: h.update,
  disconnectAction1: h.disconnect, updateAction1AlertSettings: h.saveAlerts,
  runAction1AlertCheck: h.checkAlerts,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>, CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <h2>{children}</h2>, CardDescription: ({ children }: any) => <p>{children}</p> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant: _variant, children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data, columns }: any) => <table><tbody>{data.map((row: any) =>
  <tr key={row.mapping_id}>{columns.map((column: any) => <td key={column.dataIndex}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</td>)}</tr>
)}</tbody></table> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ options, value, onValueChange, placeholder, disabled, id }: any) =>
  <select id={id} aria-label={placeholder} value={value} disabled={disabled} onChange={event => onValueChange(event.target.value)}>
    {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: ({ checked, onCheckedChange, disabled, id, ...props }: any) =>
  <input type="checkbox" role="switch" id={id} checked={Boolean(checked)} disabled={disabled}
    aria-label={props['aria-label']} onChange={event => onCheckedChange?.(event.target.checked)} /> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div role="alert">{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: ({ onAddNew }: any) => onAddNew ? <button onClick={onAddNew}>Add new client</button> : null }));
vi.mock('@alga-psa/ui/hooks/useClientNames', () => ({ useClientNames: () => ({ clients: {} }) }));
vi.mock('@alga-psa/ui/context', () => ({ useQuickAddClient: () => ({
  // The real context default is a no-op that renders nothing.
  renderQuickAddClient: (props: any) => h.quickAddProvider.present ? h.dialog(props) : null,
}) }));
vi.mock('@alga-psa/clients/components', () => ({ QuickAddClient: (props: any) => h.dialog(props) }));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog', () => ({ RmmOrganizationClientChangeDialog: () => null }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings', () => ({ RmmDeviceSyncSettings: () => <div>Device sync settings</div> }));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings', () => ({ RmmAlertAutomationSettings: () => <div>Alert automation settings</div> }));

import Action1IntegrationSettings from '../../../../components/settings/integrations/Action1IntegrationSettings';

const alerts = {
  ENDPOINT_OFFLINE: { enabled: false, graceMinutes: 1440 },
  REBOOT_REQUIRED: { enabled: false, graceMinutes: 4320 },
  MISSING_CRITICAL_UPDATES: { enabled: false, graceMinutes: 0 },
  CRITICAL_VULNERABILITIES: { enabled: false, graceMinutes: 0 },
};
const data = {
  region: 'eu', isActive: true, hasClientId: true, hasClientSecret: true, mappings: [] as any[],
  integrationId: 'integration-a', alerts,
};
const mapping = (overrides: Record<string, unknown> = {}) => ({
  mapping_id: 'mapping-1', client_id: null, external_organization_name: 'Synthetic organization',
  external_organization_id: 'org-1', contact_assignment_mode: 'off', last_synced_at: null, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.quickAddProvider.present = true;
  h.get.mockResolvedValue({ success: true, data });
  h.save.mockResolvedValue({ success: true, data: { saved: true } });
  h.update.mockResolvedValue({ success: true, data: { saved: true } });
  h.saveAlerts.mockResolvedValue({ success: true, data: { saved: true } });
  h.checkAlerts.mockResolvedValue({ success: true, data: { opened: 2, recorded: 0, resolved: 1, warnings: 0 } });
});

describe('Action1 settings', () => {
  it('loads local settings without testing, discovering or syncing', async () => {
    render(<Action1IntegrationSettings />);
    await screen.findByText('A client secret is saved. Leave blank to keep it.');
    expect(h.test).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Region')).toHaveValue('eu');
  });
  it('names the saved region with its label, not its code', async () => {
    render(<Action1IntegrationSettings />);
    await screen.findByText('A client secret is saved. Leave blank to keep it.');
    expect(screen.getByLabelText('Region')).toHaveDisplayValue('Europe');
  });
  it('saves the region and both credentials, then clears them from the form', async () => {
    render(<Action1IntegrationSettings />);
    await screen.findByText('A client secret is saved. Leave blank to keep it.');
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'synthetic-id' } });
    fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: 'synthetic-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
    await waitFor(() => expect(h.save).toHaveBeenCalledWith({ region: 'eu', clientId: 'synthetic-id', clientSecret: 'synthetic-secret' }));
    await waitFor(() => expect(screen.getByLabelText('Client secret')).toHaveValue(''));
    expect(h.test).not.toHaveBeenCalled();
  });
  it('requires saving an edited credential before a connection test', async () => {
    render(<Action1IntegrationSettings />);
    await screen.findByText('A client secret is saved. Leave blank to keep it.');
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: 'unsaved-secret' } });
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
  });
  it.each([
    { hasClientId: true, hasClientSecret: true, enabled: true },
    { hasClientId: true, hasClientSecret: false, enabled: false },
    { hasClientId: false, hasClientSecret: true, enabled: false },
  ])('enables Test connection only when both credentials are saved: %s', async ({ hasClientId, hasClientSecret, enabled }) => {
    h.get.mockResolvedValue({ success: true, data: { ...data, hasClientId, hasClientSecret } });
    render(<Action1IntegrationSettings />);
    await waitFor(() => expect(screen.getByLabelText('Region')).toHaveValue('eu'));
    if (enabled) expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled();
    else expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
  });
  it.each([
    { isActive: true, hasClientSecret: true, visible: true },
    { isActive: false, hasClientSecret: true, visible: false },
    { isActive: true, hasClientSecret: false, visible: false },
  ])('shows the shared schedule control only for an active, configured integration: %s', async ({ isActive, hasClientSecret, visible }) => {
    h.get.mockResolvedValue({ success: true, data: { ...data, isActive, hasClientSecret } });
    render(<Action1IntegrationSettings />);
    await waitFor(() => expect(screen.getByLabelText('Region')).toHaveValue('eu'));
    expect(Boolean(screen.queryByText('Device sync settings'))).toBe(visible);
  });
  it('locks the region once an organization is mapped', async () => {
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [mapping()] } });
    render(<Action1IntegrationSettings />);
    await waitFor(() => expect(screen.getByLabelText('Region')).toBeDisabled());
    expect(screen.getByText('The region cannot change once organizations are mapped.')).toBeInTheDocument();
  });
  it('uses the standard client form and maps the created client back to the organization', async () => {
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [mapping()] } });
    render(<Action1IntegrationSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add new client' }));
    expect(screen.getByRole('dialog', { name: 'New client' })).toHaveTextContent('Synthetic organization');
    fireEvent.click(screen.getByRole('button', { name: 'Create client' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith({
      mappingId: 'mapping-1', clientId: 'new-client', assignByUser: false, expectedClientId: null,
    }));
  });
  it('still opens the client form where no quick-add provider is mounted', async () => {
    // The settings routes sit outside WorkspaceProviders, so the shared render
    // callback is the context default there and returns nothing.
    h.quickAddProvider.present = false;
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [mapping()] } });
    render(<Action1IntegrationSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add new client' }));
    expect(screen.getByRole('dialog', { name: 'New client' })).toHaveTextContent('Synthetic organization');
    fireEvent.click(screen.getByRole('button', { name: 'Create client' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith({
      mappingId: 'mapping-1', clientId: 'new-client', assignByUser: false, expectedClientId: null,
    }));
  });
  it('offers a manual endpoint sync only once an organization is mapped to a client', async () => {
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [mapping()] } });
    const { rerender } = render(<Action1IntegrationSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sync endpoints now' })).toBeDisabled());
    h.get.mockResolvedValue({ success: true, data: { ...data, mappings: [mapping({ client_id: 'client-a' })] } });
    rerender(<Action1IntegrationSettings key="mapped" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sync endpoints now' })).toBeEnabled());
  });
  it('offers the four condition signals, off by default, with their grace periods', async () => {
    render(<Action1IntegrationSettings />);
    await screen.findByText('Condition alerts');
    for (const label of ['Endpoint offline', 'Reboot required', 'Missing critical updates', 'Critical vulnerabilities']) {
      expect(screen.getByRole('switch', { name: label })).not.toBeChecked();
    }
    // A disabled signal's grace period is not editable, so nothing is saved by accident.
    expect(screen.getAllByLabelText('Grace (minutes)')[0]).toBeDisabled();
    await waitFor(() => expect(screen.getAllByLabelText('Grace (minutes)')[0]).toHaveValue('1440'));
  });
  it('saves the signals a user turned on, with the grace period they typed', async () => {
    render(<Action1IntegrationSettings />);
    await screen.findByText('Condition alerts');
    fireEvent.click(screen.getByRole('switch', { name: 'Endpoint offline' }));
    fireEvent.change(screen.getAllByLabelText('Grace (minutes)')[0], { target: { value: '30' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Critical vulnerabilities' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save alert signals' }));
    await waitFor(() => expect(h.saveAlerts).toHaveBeenCalledWith({
      signals: {
        ...alerts,
        ENDPOINT_OFFLINE: { enabled: true, graceMinutes: 30 },
        CRITICAL_VULNERABILITIES: { enabled: true, graceMinutes: 0 },
      },
    }));
  });
  it('runs a condition check on demand and reports what the cycle did', async () => {
    render(<Action1IntegrationSettings />);
    await screen.findByText('Condition alerts');
    fireEvent.click(screen.getByRole('button', { name: 'Check conditions now' }));
    await waitFor(() => expect(h.checkAlerts).toHaveBeenCalled());
    expect(await screen.findByText('Condition check complete: 2 ticket(s) opened, 1 resolved.')).toBeInTheDocument();
  });
  it('names the missing alert rule when a condition is recorded without a ticket', async () => {
    h.checkAlerts.mockResolvedValue({ success: true, data: { opened: 0, recorded: 13, resolved: 0, warnings: 0 } });
    render(<Action1IntegrationSettings />);
    await screen.findByText('Condition alerts');
    fireEvent.click(screen.getByRole('button', { name: 'Check conditions now' }));
    expect(await screen.findByText(/13 condition\(s\) were recorded without a ticket because no alert rule matched them\./))
      .toBeInTheDocument();
  });
  it('mounts the shared alert rules panel only for an active, configured integration', async () => {
    render(<Action1IntegrationSettings />);
    expect(await screen.findByText('Alert automation settings')).toBeInTheDocument();
    h.get.mockResolvedValue({ success: true, data: { ...data, isActive: false } });
    render(<Action1IntegrationSettings key="inactive" />);
    await waitFor(() => expect(screen.getAllByText('Alert automation settings')).toHaveLength(1));
  });
  it('surfaces a failed load without rendering a credential', async () => {
    h.get.mockResolvedValue({ success: false, error: 'Forbidden' });
    render(<Action1IntegrationSettings />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load Action1 settings.');
  });
});
