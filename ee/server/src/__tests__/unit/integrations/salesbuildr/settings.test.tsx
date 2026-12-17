// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const h = vi.hoisted(() => ({
  getSalesbuildrStatus: vi.fn(), saveSalesbuildrConnectionAction: vi.fn(), testSalesbuildrConnection: vi.fn(), disconnectSalesbuildr: vi.fn(),
  saveSalesbuildrSettingsAction: vi.fn(), listSalesbuildrCategories: vi.fn(), syncSalesbuildrNow: vi.fn(), finishSalesbuildrSetup: vi.fn(),
  listSalesbuildrRecords: vi.fn(), decideSalesbuildrRecord: vi.fn(), confirmSalesbuildrMatches: vi.fn(), searchSalesbuildrRecords: vi.fn(),
  formatDate: vi.fn((value: string, options: any) => `${value} ${options.timeZone}`),
}));
vi.mock('../../../../lib/actions/integrations/salesbuildrActions', () => h);
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const text = JSON.parse(readFileSync(resolve(process.cwd(), '../../server/public/locales/en/msp/integrations.json'), 'utf8'));
  const t = (key: string, values: Record<string, unknown> = {}) => {
    const found = key.split('.').reduce((node: any, part) => node?.[part], text);
    return typeof found === 'string' ? found.replace(/{{(\w+)}}/g, (_match, name) => String(values[name])) : key;
  };
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatDate: h.formatDate }) };
});
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children, id }: any) => <section id={id}>{children}</section>,
  CardContent: ({ children }: any) => <div>{children}</div>, CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <h2>{children}</h2>, CardDescription: ({ children, id }: any) => <p id={id}>{children}</p> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant: _variant, size: _size, children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children, id }: any) => <span id={id}>{children}</span> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/SearchInput', () => ({ SearchInput: ({ debounceMs: _debounceMs, ...props }: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: ({ label, ...props }: any) => <label>{label}<input type="checkbox" {...props} /></label> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: ({ checked, onCheckedChange, id }: any) =>
  <input type="checkbox" role="switch" id={id} checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} /> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children, id }: any) => <div role="alert" id={id}>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ options, value, onValueChange, id }: any) =>
  <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}><option value="" />{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({ CustomTabs: ({ tabs, value, onTabChange }: any) => <div>
  {tabs.map((tab: any) => <button key={tab.id} role="tab" onClick={() => onTabChange(tab.id)}>{tab.label}</button>)}{tabs.find((tab: any) => tab.id === value).content}</div> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ children, title, footer }: any) => <div role="dialog" aria-label={title}>{children}{footer}</div>, DialogContent: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: ({ isOpen, message, onConfirm, confirmLabel, id }: any) =>
  (isOpen ? <div role="dialog" id={id}><p>{message}</p><button onClick={() => void onConfirm()}>{confirmLabel}</button></div> : null) }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ id, data, columns, totalItems, onPageChange }: any) => <div>
  <table id={id}><tbody>{data.map((row: any, index: number) => <tr key={row.algaId ?? index}>{columns.map((column: any) =>
    <td key={column.dataIndex}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</td>)}</tr>)}</tbody></table>
  {onPageChange && <button onClick={() => onPageChange(2)}>next of {totalItems}</button>}</div> }));

import SalesbuildrIntegrationSettings from '../../../../components/settings/integrations/SalesbuildrIntegrationSettings';
import SalesbuildrStub from '../../../../../../../packages/ee/src/components/settings/integrations/SalesbuildrIntegrationSettings';

const none = { linked: 0, pending: 0, review: 0, failed: 0, excluded: 0 };
const LOCATION = '22222222-2222-4222-8222-222222222222';
const status = (patch: Record<string, unknown> = {}) => ({
  configured: true, host: 'https://acme.salesbuildr.com', hasApiKey: true, isActive: true, setupCompleted: true, running: false, syncStatus: 'completed',
  syncError: null, lastSyncAt: '2026-12-17T10:00:00.000Z', canSeeStock: true, timeZone: 'Europe/Berlin',
  results: { client: { at: '2026-12-17T10:00:00.000Z', outcome: 'ok', checked: 5, pushed: 2, created: 0, unchanged: 3, failed: 1, issues: 1, durationMs: 1 } },
  counts: { client: { ...none, linked: 4, review: 1 }, contact: none, service: none },
  settings: { intervalMinutes: 15, includeServices: false, defaultCategoryId: null, categoryMap: {}, stock: { enabled: true, mode: 'total', locationIds: null, locationMap: {} } },
  choices: { categories: [], locations: [{ id: LOCATION, name: 'Warehouse' }, { id: 'other', name: 'Van' }] }, ...patch,
});
const record = (patch: Record<string, unknown> = {}) => ({
  algaId: 'a1', name: 'Wonderland', detail: null, status: 'synced', externalId: 'com_1', externalName: 'Wonderland Inc', matchSource: 'name', candidates: [],
  error: null, issue: null, stockIssue: null, lastSyncedAt: null, ...patch,
});
const ok = (data: unknown = {}) => ({ success: true, data });
const byId = (id: string) => document.getElementById(id) as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  h.getSalesbuildrStatus.mockResolvedValue(ok(status()));
  h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record()], total: 60 }));
  for (const name of ['saveSalesbuildrConnectionAction', 'testSalesbuildrConnection', 'disconnectSalesbuildr', 'saveSalesbuildrSettingsAction', 'syncSalesbuildrNow', 'finishSalesbuildrSetup', 'decideSalesbuildrRecord'] as const) h[name].mockResolvedValue(ok());
});

describe('settings card', () => {
  it('shows only the connection until a test has passed', async () => {
    h.getSalesbuildrStatus.mockResolvedValue(ok(status({ isActive: false, setupCompleted: false, lastSyncAt: null, results: {} })));
    render(<SalesbuildrIntegrationSettings />);
    expect(await screen.findByText('Not connected')).toBeTruthy();
    expect(byId('salesbuildr-settings-card')).toBeNull();
    expect(byId('salesbuildr-mapping-card')).toBeNull();
    expect(h.listSalesbuildrRecords).not.toHaveBeenCalled();
  });

  it('shows the last run in the zone the server resolved', async () => {
    render(<SalesbuildrIntegrationSettings />);
    expect(await screen.findByText('Last run 2026-12-17T10:00:00.000Z Europe/Berlin: completed')).toBeTruthy();
    expect(within(byId('salesbuildr-phase-results')).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Companies', 'Completed', '5', '2', '2', '2026-12-17T10:00:00.000Z Europe/Berlin']);
  });

  it('sends the key once, then forgets it', async () => {
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.change(byId('salesbuildr-api-key'), { target: { value: 'new-secret-key' } });
    fireEvent.click(byId('salesbuildr-save-connection'));
    await waitFor(() => expect(h.saveSalesbuildrConnectionAction).toHaveBeenCalledWith({ host: 'https://acme.salesbuildr.com', apiKey: 'new-secret-key' }));
    await waitFor(() => expect((byId('salesbuildr-api-key') as HTMLInputElement).value).toBe(''));
  });

  it('translates a failure and adds Salesbuildr\'s own reason', async () => {
    h.testSalesbuildrConnection.mockResolvedValue({ success: false, error: 'unauthorized', detail: 'Unauthorized' });
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.click(byId('salesbuildr-test-connection'));
    expect(await screen.findByText('Salesbuildr refused the API key. (Unauthorized)')).toBeTruthy();
  });

  it('holds setup until matching has finished, and says what finishing does', async () => {
    h.getSalesbuildrStatus.mockResolvedValue(ok(status({ setupCompleted: false, results: {} })));
    const { unmount } = render(<SalesbuildrIntegrationSettings />);
    await screen.findByText(/Nothing is created or changed in Salesbuildr until/);
    expect((byId('salesbuildr-finish-setup') as HTMLButtonElement).disabled).toBe(true);
    unmount();
    h.getSalesbuildrStatus.mockResolvedValue(ok(status({ setupCompleted: false, counts: { client: { ...none, pending: 3, review: 2 }, contact: none, service: { ...none, pending: 4 } } })));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.click(byId('salesbuildr-finish-setup'));
    const dialog = byId('salesbuildr-finish-dialog');
    expect(dialog.textContent).toMatch(/new records in Salesbuildr \(7\).*waiting for review \(2\)/);
    expect(h.finishSalesbuildrSetup).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button'));
    await waitFor(() => expect(h.finishSalesbuildrSetup).toHaveBeenCalled());
  });

  it('disconnects only after confirmation', async () => {
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.click(byId('salesbuildr-disconnect'));
    expect(h.disconnectSalesbuildr).not.toHaveBeenCalled();
    fireEvent.click(within(byId('salesbuildr-disconnect-dialog')).getByRole('button'));
    await waitFor(() => expect(h.disconnectSalesbuildr).toHaveBeenCalled());
  });

  it('saves a narrower location list, and hides stock from a user who may not see it', async () => {
    const { unmount } = render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.click(byId('salesbuildr-location-other'));
    fireEvent.click(byId('salesbuildr-save-settings'));
    await waitFor(() => expect(h.saveSalesbuildrSettingsAction.mock.calls[0][0].stock.locationIds).toEqual([LOCATION]));
    unmount();
    h.getSalesbuildrStatus.mockResolvedValue(ok(status({ canSeeStock: false })));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    expect(byId('salesbuildr-stock-enabled')).toBeNull();
  });
});

describe('mapping manager', () => {
  it('asks the server for pages and filters', async () => {
    render(<SalesbuildrIntegrationSettings />);
    fireEvent.click(await screen.findByText('next of 60'));
    await waitFor(() => expect(h.listSalesbuildrRecords).toHaveBeenLastCalledWith({ entity: 'client', filter: 'all', search: '', page: 2, pageSize: 25 }));
    fireEvent.change(byId('salesbuildr-filter-client'), { target: { value: 'review' } });
    await waitFor(() => expect(h.listSalesbuildrRecords).toHaveBeenLastCalledWith({ entity: 'client', filter: 'review', search: '', page: 1, pageSize: 25 }));
    fireEvent.click(screen.getByRole('tab', { name: 'Products' }));
    await waitFor(() => expect(h.listSalesbuildrRecords).toHaveBeenLastCalledWith(expect.objectContaining({ entity: 'service', filter: 'all' })));
  });

  it('offers every candidate and confirms the one chosen', async () => {
    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record({ status: 'proposed', externalId: null, candidates: [{ id: 'c1', name: 'First', detail: null }, { id: 'c2', name: 'Second', detail: null }] })], total: 1 }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Second');
    fireEvent.click(byId('salesbuildr-confirm-a1-c2'));
    await waitFor(() => expect(h.decideSalesbuildrRecord).toHaveBeenCalledWith({ entity: 'client', algaId: 'a1', decision: { type: 'link', externalId: 'c2', externalName: 'Second' } }));
  });

  it('shows why a record failed and retries it', async () => {
    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record({ status: 'error', error: { code: 'rejected', status: 400, message: 'name too long', at: 'T' } })], total: 1 }));
    render(<SalesbuildrIntegrationSettings />);
    expect((await screen.findByText(/name too long/)).textContent).toBe('Salesbuildr refused the record. name too long (T Europe/Berlin)');
    fireEvent.click(byId('salesbuildr-retry-a1'));
    await waitFor(() => expect(h.decideSalesbuildrRecord).toHaveBeenCalledWith({ entity: 'client', algaId: 'a1', decision: { type: 'retry' } }));
  });

  it('points a record at one found by search', async () => {
    h.searchSalesbuildrRecords.mockResolvedValue(ok({ results: [{ id: 'com_9', name: 'Wonderland Holdings', detail: null }] }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Wonderland Inc');
    fireEvent.click(byId('salesbuildr-relink-a1'));
    fireEvent.click(byId('salesbuildr-relink-search'));
    await screen.findByText('Wonderland Holdings');
    fireEvent.click(byId('salesbuildr-relink-select-com_9'));
    await waitFor(() => expect(h.decideSalesbuildrRecord).toHaveBeenCalledWith({ entity: 'client', algaId: 'a1', decision: { type: 'link', externalId: 'com_9', externalName: 'Wonderland Holdings' } }));
  });

  it('repeats bulk confirmation while the server has more', async () => {
    h.confirmSalesbuildrMatches.mockResolvedValueOnce(ok({ confirmed: 500, remaining: true })).mockResolvedValueOnce(ok({ confirmed: 20, remaining: false }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Wonderland Inc');
    fireEvent.click(byId('salesbuildr-confirm-all-client'));
    expect(await screen.findByText('Matches confirmed: 520.')).toBeTruthy();
  });
});

it('shows only a notice in Community Edition', () => {
  render(<SalesbuildrStub />);
  expect(screen.getByText('The Salesbuildr integration is available in Enterprise Edition.')).toBeTruthy();
  expect(h.getSalesbuildrStatus).not.toHaveBeenCalled();
});
