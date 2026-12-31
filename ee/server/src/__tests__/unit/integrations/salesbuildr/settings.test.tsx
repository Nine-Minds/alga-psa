// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const h = vi.hoisted(() => ({
  getSalesbuildrStatus: vi.fn(), saveSalesbuildrConnectionAction: vi.fn(), testSalesbuildrConnection: vi.fn(), disconnectSalesbuildr: vi.fn(),
  saveSalesbuildrSettingsAction: vi.fn(), listSalesbuildrCategories: vi.fn(), syncSalesbuildrNow: vi.fn(), finishSalesbuildrSetup: vi.fn(),
  listSalesbuildrStages: vi.fn(), retrySalesbuildrOpportunities: vi.fn(), getSalesbuildrWebhookSecret: vi.fn(), listSalesbuildrOrders: vi.fn(), retrySalesbuildrOrder: vi.fn(), ignoreSalesbuildrOrder: vi.fn(),
  getSalesbuildrOpportunityConflict: vi.fn(), resolveSalesbuildrOpportunityConflict: vi.fn(),
  listSalesbuildrRecords: vi.fn(), decideSalesbuildrRecord: vi.fn(), confirmSalesbuildrMatches: vi.fn(), searchSalesbuildrRecords: vi.fn(),
  formatDate: vi.fn((value: string, options: any) => `${value} ${options.timeZone}`),
}));
vi.mock('../../../../lib/actions/integrations/salesbuildrActions', () => h);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const translator = (namespace: string) => {
    const text = JSON.parse(readFileSync(resolve(process.cwd(), `../../server/public/locales/en/${namespace}.json`), 'utf8'));
    return (key: string, values: Record<string, unknown> = {}) => {
      const read = (path: string) => path.split('.').reduce((node: any, part) => node?.[part], text);
      const found = read(key) ?? read(`${key}_${values.count === 1 ? 'one' : 'other'}`);
      return typeof found === 'string' ? found.replace(/{{(\w+)}}/g, (_match, name) => String(values[name])) : key;
    };
  };
  const translators: Record<string, ReturnType<typeof translator>> = { 'msp/integrations': translator('msp/integrations'), 'msp/opportunities': translator('msp/opportunities'), common: translator('common') };
  const formatCurrency = (value: number, currency: string) => `${currency} ${value}`;
  return { useTranslation: (namespace: string) => ({ t: translators[namespace] }), useFormatters: () => ({ formatDate: h.formatDate, formatCurrency }) };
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
vi.mock('@alga-psa/ui/components/TextArea', () => ({ TextArea: ({ label, ...props }: any) => <label>{label}<textarea {...props} /></label> }));
vi.mock('@alga-psa/ui/components/RadioGroup', () => ({ RadioGroup: ({ options, value, onChange, id }: any) => <div>{options.map((option: any) => <label key={option.value}>
  <input type="radio" id={`${id}-${option.value}`} checked={value === option.value} disabled={option.disabled} onChange={() => onChange(option.value)} />{option.label}{option.description}</label>)}</div> }));
vi.mock('next/link', () => ({ default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ AlertTitle: ({ children }: any) => <div>{children}</div>, Alert: ({ children, id }: any) => <div role="alert" id={id}>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ options, value, onValueChange, id, disabled }: any) =>
  <select id={id} value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}><option value="" />{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({ CustomTabs: ({ tabs, value, onTabChange }: any) => <div>
  {tabs.map((tab: any) => <button key={tab.id} role="tab" onClick={() => onTabChange(tab.id)}>{tab.label}</button>)}{tabs.find((tab: any) => tab.id === value).content}</div> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ children, title, footer, id }: any) => <div role="dialog" id={id} aria-label={title}>{children}{footer}</div>, DialogContent: ({ children }: any) => <div>{children}</div> }));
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
const INTAKE = {
  enabled: false, userId: null, since: null, oneTimeProducts: 'sales_order', ticketBoardId: null, recurringLines: 'draft_contract', createMissingProducts: false, productServiceTypeId: null, winOpportunity: true,
};
const OPPORTUNITIES = { enabled: false, userId: null, since: null, createInAlgaPsa: true, stageMap: {} };
const withSettings = (patch: Record<string, unknown>, rest: Record<string, unknown> = {}) => { const base = status(); return status({ settings: { ...base.settings, ...patch }, ...rest }); };
const status = (patch: Record<string, unknown> = {}) => ({
  configured: true, host: 'https://acme.salesbuildr.com', hasApiKey: true, isActive: true, setupCompleted: true, running: false, syncStatus: 'completed',
  syncError: null, lastSyncAt: '2026-12-17T10:00:00.000Z', canSeeStock: true, timeZone: 'Europe/Berlin',
  results: { client: { at: '2026-12-17T10:00:00.000Z', outcome: 'ok', checked: 5, pushed: 2, created: 0, unchanged: 3, failed: 1, issues: 1, durationMs: 1 } },
  counts: { client: { ...none, linked: 4, review: 1 }, contact: none, service: none, opportunity: none },
  webhook: { enabled: true, url: 'https://psa.example.com/api/webhooks/salesbuildr?tenant=t1', header: 'x-alga-webhook-secret', events: ['quote.ordered'], lastReceivedAt: null, lastEvent: null, lastRefusedAt: null },
  orders: { waiting: 0, attention: 0, imported: 0, lastImported: null }, users: { intake: null, opportunities: null }, stuckOpportunities: { total: 0, names: [] }, canSeeOpportunities: true,
  settings: { intervalMinutes: 15, includeServices: false, defaultCategoryId: null, categoryMap: {}, stock: { enabled: true, mode: 'total', locationIds: null, locationMap: {} }, intake: INTAKE, opportunities: OPPORTUNITIES },
  choices: { boards: [{ id: 'b1', name: 'Projects' }], serviceTypes: [{ id: 's1', name: 'Hardware' }], stages: [], categories: [], locations: [{ id: LOCATION, name: 'Warehouse' }, { id: 'other', name: 'Van' }] }, ...patch,
});
const record = (patch: Record<string, unknown> = {}) => ({
  linkId: 'l1', conflict: null, algaId: 'a1', name: 'Wonderland', detail: null, outcome: null, status: 'synced', externalId: 'com_1', externalName: 'Wonderland Inc', matchSource: 'name', candidates: [],
  error: null, issue: null, stockIssue: null, lastSyncedAt: null, ...patch,
});
const ok = (data: unknown = {}) => ({ success: true, data });
const byId = (id: string) => document.getElementById(id) as HTMLElement;

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.clearAllMocks();
  h.getSalesbuildrStatus.mockResolvedValue(ok(status()));
  h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record()], total: 60 }));
  h.listSalesbuildrOrders.mockResolvedValue(ok({ rows: [], total: 0 }));
  for (const name of ['retrySalesbuildrOpportunities', 'retrySalesbuildrOrder', 'ignoreSalesbuildrOrder', 'resolveSalesbuildrOpportunityConflict', 'saveSalesbuildrConnectionAction', 'testSalesbuildrConnection', 'disconnectSalesbuildr', 'saveSalesbuildrSettingsAction', 'syncSalesbuildrNow', 'finishSalesbuildrSetup', 'decideSalesbuildrRecord'] as const) h[name].mockResolvedValue(ok());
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
    expect(within(byId('salesbuildr-phase-results')).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Companies', 'Completed', '5', '2', '2', '0', '2026-12-17T10:00:00.000Z Europe/Berlin']);
  });

  it('sends the key once, then forgets it', async () => {
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.change(byId('salesbuildr-api-key'), { target: { value: 'new-secret-key' } });
    fireEvent.click(byId('salesbuildr-save-connection'));
    await waitFor(() => expect(h.saveSalesbuildrConnectionAction).toHaveBeenCalledWith({ host: 'https://acme.salesbuildr.com', apiKey: 'new-secret-key' }));
    await waitFor(() => expect((byId('salesbuildr-api-key') as HTMLInputElement).value).toBe(''));
    expect(byId('salesbuildr-message').textContent).toBe('Connection saved. Test it to turn the integration on.');
  });

  it('says that orders and opportunities are off after moving to another account', async () => {
    h.saveSalesbuildrConnectionAction.mockResolvedValue(ok({ saved: true, turnedOff: true }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.click(byId('salesbuildr-save-connection'));
    expect(await screen.findByText(/Order import and the two-way sync of opportunities are off for this account/)).toBeTruthy();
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
    h.getSalesbuildrStatus.mockResolvedValue(ok(status({ setupCompleted: false, counts: { client: { ...none, pending: 3, review: 2 }, contact: none, service: { ...none, pending: 4 }, opportunity: none } })));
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
    fireEvent.change(byId('salesbuildr-client-filter-status'), { target: { value: 'review' } });
    await waitFor(() => expect(h.listSalesbuildrRecords).toHaveBeenLastCalledWith({ entity: 'client', filter: 'review', search: '', page: 1, pageSize: 25 }));
    fireEvent.click(screen.getByRole('tab', { name: 'Products' }));
    await waitFor(() => expect(h.listSalesbuildrRecords).toHaveBeenLastCalledWith(expect.objectContaining({ entity: 'service', filter: 'all' })));
  });

  it('keeps the rows when a load fails, and drops the message once a load works', async () => {
    render(<SalesbuildrIntegrationSettings />);
    fireEvent.click(await screen.findByText('next of 60'));
    await waitFor(() => expect(h.listSalesbuildrRecords).toHaveBeenCalledTimes(2));

    h.listSalesbuildrRecords.mockRejectedValueOnce(new Error('offline'));
    fireEvent.change(byId('salesbuildr-client-filter-status'), { target: { value: 'review' } });
    await waitFor(() => expect(byId('salesbuildr-records-error')).toBeTruthy());
    expect(within(byId('salesbuildr-records-client')).getByText('Wonderland')).toBeTruthy();

    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [], total: 0 }));
    fireEvent.change(byId('salesbuildr-client-filter-status'), { target: { value: 'pending' } });
    await waitFor(() => expect(byId('salesbuildr-records-client')).toBeNull());
    expect(byId('salesbuildr-records-error')).toBeNull();
  });

  it('opens the tab of the address with its filter', async () => {
    window.history.replaceState(null, '', '/?salesbuildr.view=service&salesbuildr.service.status=review');
    render(<SalesbuildrIntegrationSettings />);
    await waitFor(() => expect(h.listSalesbuildrRecords).toHaveBeenLastCalledWith({ entity: 'service', filter: 'review', search: '', page: 1, pageSize: 25 }));
  });

  it('offers every candidate and confirms the one chosen', async () => {
    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record({ status: 'proposed', externalId: null, candidates: [{ id: 'c1', name: 'First', detail: null }, { id: 'c2', name: 'Second', detail: null }] })], total: 1 }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Second');
    fireEvent.click(byId('salesbuildr-confirm-a1-c2'));
    await waitFor(() => expect(h.decideSalesbuildrRecord).toHaveBeenCalledWith({ entity: 'client', algaId: 'a1', decision: { type: 'link', externalId: 'c2', externalName: 'Second' } }));
  });

  it('shows why a record failed and retries it', async () => {
    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record({ status: 'error', error: { code: 'rejected', status: 400, detail: 'name too long', at: 'T' } })], total: 1 }));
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

describe('webhook card', () => {
  const webhook = (patch: Record<string, unknown>) => ok(status({ webhook: { ...status().webhook, ...patch } }));

  it('is set up in one click, then shows what to enter in Salesbuildr', async () => {
    h.getSalesbuildrStatus.mockResolvedValueOnce(webhook({ enabled: false }));
    h.getSalesbuildrWebhookSecret.mockResolvedValue(ok({ secret: 'abc123' }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    expect(byId('salesbuildr-webhook-url')).toBeNull();
    fireEvent.click(byId('salesbuildr-webhook-enable'));
    await waitFor(() => expect(byId('salesbuildr-webhook-secret')?.textContent).toBe('abc123'));
    expect(byId('salesbuildr-webhook-url').textContent).toBe('https://psa.example.com/api/webhooks/salesbuildr?tenant=t1');
    expect(byId('salesbuildr-webhook-header').textContent).toBe('x-alga-webhook-secret');
    expect(byId('salesbuildr-webhook-state').textContent).toBe('Waiting for the first delivery from Salesbuildr.');
  });

  it('says when a delivery last arrived, and when one was refused after that', async () => {
    h.getSalesbuildrStatus.mockResolvedValue(webhook({ lastReceivedAt: '2026-12-20', lastEvent: 'quote.ordered', lastRefusedAt: '2026-12-19' }));
    const { unmount } = render(<SalesbuildrIntegrationSettings />);
    expect(await screen.findByText('Last delivery 2026-12-20 Europe/Berlin: quote.ordered')).toBeTruthy();
    expect(byId('salesbuildr-webhook-refused')).toBeNull();
    unmount();
    h.getSalesbuildrStatus.mockResolvedValue(webhook({ lastReceivedAt: '2026-12-20', lastRefusedAt: '2026-12-21' }));
    render(<SalesbuildrIntegrationSettings />);
    expect(await screen.findByText(/wrong secret was refused at 2026-12-21/)).toBeTruthy();
  });

  it('replaces the secret only after confirmation', async () => {
    h.getSalesbuildrWebhookSecret.mockResolvedValue(ok({ secret: 'new' }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    fireEvent.click(byId('salesbuildr-webhook-replace-secret'));
    expect(h.getSalesbuildrWebhookSecret).not.toHaveBeenCalled();
    fireEvent.click(within(byId('salesbuildr-webhook-replace-dialog')).getByRole('button'));
    await waitFor(() => expect(h.getSalesbuildrWebhookSecret).toHaveBeenCalledWith({ replace: true }));
  });
});

describe('order import', () => {
  it('is off by default, asks for what an order needs once on, and saves the choices', async () => {
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    expect(byId('salesbuildr-intake-products')).toBeNull();
    expect(byId('salesbuildr-orders-card')).toBeNull();
    fireEvent.click(byId('salesbuildr-intake-enabled'));
    expect(byId('salesbuildr-intake-user').textContent).toBe('New records will be created under your name.');
    expect(byId('salesbuildr-intake-board')).toBeNull();
    // Without links there is no opportunity to win.
    expect(byId('salesbuildr-intake-win-help')).toBeTruthy();
    fireEvent.click(byId('salesbuildr-opportunities-enabled'));
    expect(byId('salesbuildr-intake-win-help')).toBeNull();
    fireEvent.change(byId('salesbuildr-intake-products'), { target: { value: 'ticket_materials' } });
    fireEvent.change(byId('salesbuildr-intake-board'), { target: { value: 'b1' } });
    fireEvent.click(byId('salesbuildr-intake-create-products'));
    fireEvent.change(byId('salesbuildr-intake-service-type'), { target: { value: 's1' } });
    fireEvent.click(byId('salesbuildr-save-settings'));
    await waitFor(() => expect(h.saveSalesbuildrSettingsAction.mock.calls[0][0].intake).toMatchObject({
      enabled: true, oneTimeProducts: 'ticket_materials', ticketBoardId: 'b1', recurringLines: 'draft_contract', createMissingProducts: true, productServiceTypeId: 's1', winOpportunity: true,
    }));
  });

  it('names the user it runs as, and says when somebody has to take over', async () => {
    h.getSalesbuildrStatus.mockResolvedValue(ok(withSettings({ intake: { ...INTAKE, enabled: true } }, { users: { intake: { name: 'Alice Liddell', usable: true }, opportunities: null } })));
    const { unmount } = render(<SalesbuildrIntegrationSettings />);
    expect(await screen.findByText(/under the name of Alice Liddell/)).toBeTruthy();
    unmount();
    h.getSalesbuildrStatus.mockResolvedValue(ok(withSettings({ intake: { ...INTAKE, enabled: true } }, { users: { intake: { name: 'Alice Liddell', usable: false }, opportunities: null } })));
    render(<SalesbuildrIntegrationSettings />);
    expect(await screen.findByText(/Alice Liddell can no longer create these records/)).toBeTruthy();
  });

  it('lists what became of each order, and retries or ignores one that failed', async () => {
    h.getSalesbuildrStatus.mockResolvedValue(ok(withSettings({ intake: { ...INTAKE, enabled: true } }, { orders: { waiting: 0, attention: 1, imported: 1, lastImported: { number: 'Q-1', title: 'Tea set', at: 'T1', quoteId: 'q1' } } })));
    const order = { number: 'Q-1', title: 'Tea set', company: 'Wonderland', link: 'https://acme.salesbuildr.com/q/1', receivedAt: 'T0', processedAt: 'T1', error: null, result: null };
    h.listSalesbuildrOrders.mockResolvedValue(ok({ total: 2, rows: [
      { ...order, externalId: 'quo_1', status: 'imported', result: {
        quote_id: 'q1', quote_number: 'Q-0100', so_id: 'so1', so_number: 'SO-7', open_lines: 2, warnings: ['total_mismatch'],
        not_done: [{ step: 'opportunity', code: 'close_gate_refused', refusal: { code: 'open_commitments', count: 2 } }, { step: 'contract', code: 'frequency_not_allowed', refusal: null }],
      } },
      { ...order, externalId: 'quo_5', number: 'Q-5', status: 'imported', result: { not_done: [{ step: 'opportunity', code: 'close_gate_refused', refusal: null }] } },
      { ...order, externalId: 'quo_2', number: 'Q-2', status: 'attention', error: { code: 'unknown_product', detail: 'Vorpal sword', at: 'T' } },
      { ...order, externalId: 'quo_3', number: 'Q-3', status: 'failed', triedAgain: true, error: { code: 'internal', detail: null, at: 'T' } },
      { ...order, externalId: 'quo_4', number: 'Q-4', status: 'failed', triedAgain: false, error: { code: 'internal', detail: null, at: 'T' } },
    ] }));
    render(<SalesbuildrIntegrationSettings />);
    expect((await screen.findByText('Quote Q-0100')).getAttribute('href')).toBe('/msp/billing?tab=quotes&quoteId=q1');
    expect(screen.getByText('Last imported: Q-1 · Tea set (T1 Europe/Berlin)')).toBeTruthy();
    for (const text of ['Sales order SO-7', 'Lines that are only on the quote: 2.', 'The opportunity was not marked as won. Resolve or decline 2 open commitments on the opportunity first.', 'The opportunity was not marked as won. A check for winning opportunities refused it.', 'The contract was not created. A recurring line has another billing frequency than the client.', 'The totals in Salesbuildr and AlgaPSA differ. Check the quote.']) expect(screen.getByText(text)).toBeTruthy();
    expect(byId('salesbuildr-order-problem-quo_2').textContent).toMatch(/A product is not linked\..*\(Vorpal sword\)/);
    // The last try promises no other.
    expect(byId('salesbuildr-order-problem-quo_3').textContent).toBe('Something went wrong. It is tried again on the next sync.');
    expect(byId('salesbuildr-order-problem-quo_4').textContent).toBe('Something went wrong.');
    expect(byId('salesbuildr-order-retry-quo_1')).toBeNull();
    fireEvent.click(byId('salesbuildr-order-retry-quo_2'));
    await waitFor(() => expect(h.retrySalesbuildrOrder).toHaveBeenCalledWith({ externalId: 'quo_2' }));
    await waitFor(() => expect((byId('salesbuildr-order-ignore-quo_2') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(byId('salesbuildr-order-ignore-quo_2'));
    await waitFor(() => expect(h.ignoreSalesbuildrOrder).toHaveBeenCalledWith({ externalId: 'quo_2' }));
  });
});

describe('two-way opportunities', () => {
  const on = (rest: Record<string, unknown> = {}) => ok(withSettings({ opportunities: { ...OPPORTUNITIES, enabled: true } }, { counts: { ...status().counts, opportunity: { ...none, review: 1 } }, ...rest }));
  const side = { status: 'open', stage: 'qualified', monthly: 10000, onetime: 50000, currency: 'USD' };
  const item = (name: string, patch: Record<string, unknown> = {}) => ({ item: name, needsChoice: true, block: null, refusals: { alga: null, salesbuildr: null }, seen: `seen-${name}`, ...patch });
  const view = (patch: Record<string, unknown> = {}) => ({
    linkId: 'l1', opportunityId: 'o1', opportunityNumber: 'OPP-1', title: 'Tea party', clientName: 'Wonderland', remoteFetchedAt: 'T9', changedAgain: false,
    alga: side, remote: { ...side, stage: 'Negotiation', onetime: 60000, lossNotes: null }, items: [item('progress'), item('value')], ...patch,
  });
  const openDialog = async (data: unknown) => {
    h.getSalesbuildrStatus.mockResolvedValue(on());
    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record({ algaId: 'o1', name: 'Tea party', status: 'conflict', conflict: { items: ['progress', 'value'], applying: false } })], total: 1 }));
    h.getSalesbuildrOpportunityConflict.mockResolvedValue(ok(data));
    render(<SalesbuildrIntegrationSettings />);
    fireEvent.click(await screen.findByRole('tab', { name: /Opportunities/ }));
    await waitFor(() => expect(byId('salesbuildr-opportunity-review-l1')).toBeTruthy());
    expect(byId('salesbuildr-conflict-state-l1').textContent).toBe('Stage and outcome, Amounts');
    fireEvent.click(byId('salesbuildr-opportunity-review-l1'));
    await screen.findByText('OPP-1 · Tea party');
  };
  const apply = () => byId('salesbuildr-conflict-apply') as HTMLButtonElement;
  const radio = (id: string) => byId(`salesbuildr-conflict-${id}`) as HTMLInputElement;

  it('marks a deal that is closed on one side, and offers to keep a closed one separate', async () => {
    const candidate = (id: string, outcome: string | null) => ({ id, name: `Croquet ${id}`, detail: null, outcome });
    h.getSalesbuildrStatus.mockResolvedValue(on());
    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [
      record({ algaId: 'o1', name: 'Tea party', status: 'proposed', outcome: 'won', externalId: null, candidates: [candidate('c1', null)] }),
      record({ algaId: 'o2', linkId: 'l2', name: 'Croquet', status: 'proposed', externalId: null, candidates: [candidate('c2', 'lost')] }),
    ], total: 2 }));
    render(<SalesbuildrIntegrationSettings />);
    fireEvent.click(await screen.findByRole('tab', { name: /Opportunities/ }));
    await waitFor(() => expect(byId('salesbuildr-create-o1')?.textContent).toBe('Keep separate'));
    expect(byId('salesbuildr-create-o2').textContent).toBe('Create in Salesbuildr');
    expect(screen.getByText('Tea party').textContent).toMatch(/won/i);
    expect(screen.getByText(/Croquet c2/).textContent).toMatch(/lost/i);
    expect(screen.getByText(/Croquet c1/).textContent).toBe('Croquet c1');
    fireEvent.click(byId('salesbuildr-create-o1'));
    await waitFor(() => expect(h.decideSalesbuildrRecord).toHaveBeenCalledWith({ entity: 'opportunity', algaId: 'o1', decision: { type: 'create' } }));
  });

  it('names the ones AlgaPSA gave up on and tries them again', async () => {
    h.getSalesbuildrStatus.mockResolvedValue(on({ stuckOpportunities: { total: 2, names: ['Tea party', 'Croquet'] } }));
    render(<SalesbuildrIntegrationSettings />);
    await waitFor(() => expect(byId('salesbuildr-stuck-opportunities').textContent).toMatch(/after several tries: 2\..*Tea party · Croquet/));
    fireEvent.click(byId('salesbuildr-retry-opportunities'));
    await waitFor(() => expect(h.retrySalesbuildrOpportunities).toHaveBeenCalledTimes(1));
  });

  it('maps stages that are loaded before the sync is turned on, and states the rule for conflicts', async () => {
    h.listSalesbuildrStages.mockResolvedValue(ok({ stages: [{ id: 'st_1', name: 'Negotiation' }] }));
    render(<SalesbuildrIntegrationSettings />);
    await screen.findByText('Connected');
    expect(byId('salesbuildr-opportunities-conflict-hint').textContent).toMatch(/both sides change the same thing, nothing is written/);
    expect(screen.queryByRole('tab', { name: /Opportunities/ })).toBeNull();
    fireEvent.click(byId('salesbuildr-opportunities-enabled'));
    fireEvent.click(byId('salesbuildr-load-stages'));
    await screen.findAllByText('Negotiation');
    fireEvent.change(byId('salesbuildr-stage-verbal'), { target: { value: 'st_1' } });
    fireEvent.click(byId('salesbuildr-save-settings'));
    await waitFor(() => expect(h.saveSalesbuildrSettingsAction.mock.calls[0][0].opportunities).toMatchObject({ enabled: true, createInAlgaPsa: true, stageMap: { verbal: 'st_1' } }));
  });

  it('shows both sides of two items and applies one choice for each', async () => {
    await openDialog(view());
    expect(byId('salesbuildr-review-notice').textContent).toMatch(/Opportunities to review: 1/);
    expect(byId('salesbuildr-conflict-as-of').textContent).toBe('Salesbuildr values as of T9 Europe/Berlin');
    expect(byId('salesbuildr-conflict-row-progress').textContent).toMatch(/AlgaPSAQualified.*SalesbuildrNegotiation/);
    expect(byId('salesbuildr-conflict-row-value').textContent).toMatch(/USD 100 per month, USD 500 one-time.*USD 100 per month, USD 600 one-time/);
    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());
    expect(document.querySelectorAll('[data-field-link]')).toHaveLength(2);
    expect(h.resolveSalesbuildrOpportunityConflict).toHaveBeenCalledTimes(0);
    fireEvent.click(radio('progress-salesbuildr'));
    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());
    expect(document.querySelectorAll('[data-field-link]')).toHaveLength(1);
    expect(h.resolveSalesbuildrOpportunityConflict).toHaveBeenCalledTimes(0);
    fireEvent.click(radio('value-alga'));
    fireEvent.click(apply());
    await waitFor(() => expect(h.resolveSalesbuildrOpportunityConflict).toHaveBeenCalledWith({
      linkId: 'l1', choices: { progress: 'salesbuildr', value: 'alga' }, seen: { progress: 'seen-progress', value: 'seen-value' },
    }));
    expect(await screen.findByText('Saved. Your choice is being applied.')).toBeTruthy();
    expect(byId('salesbuildr-conflict-dialog')).toBeNull();
  });

  it('disables what cannot be done and says why, and asks nothing about an item both agree on', async () => {
    await openDialog(view({ alga: { ...side, status: 'won' }, items: [item('progress', { refusals: { alga: null, salesbuildr: 'alga_closed' } }), item('value', { needsChoice: false })] }));
    expect(radio('progress-salesbuildr').disabled).toBe(true);
    expect(byId('salesbuildr-conflict-progress-salesbuildr-reason').textContent).toBe('AlgaPSA cannot reopen a closed opportunity.');
    expect(radio('value-alga')).toBeNull();
    fireEvent.click(radio('progress-leave'));
    expect(apply().disabled).toBe(false);
  });

  it('needs a loss reason before a loss is taken over, with Salesbuildr\'s reason in the notes', async () => {
    await openDialog(view({ remote: { ...side, status: 'lost', lossNotes: 'Too much tea' }, items: [item('progress'), item('value', { needsChoice: false })] }));
    fireEvent.click(radio('progress-salesbuildr'));
    expect((byId('salesbuildr-conflict-loss-notes') as HTMLTextAreaElement).value).toBe('Too much tea');
    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());
    expect(document.querySelectorAll('[data-field-link]')).toHaveLength(1);
    expect(h.resolveSalesbuildrOpportunityConflict).toHaveBeenCalledTimes(0);
    fireEvent.change(byId('salesbuildr-conflict-loss-reason'), { target: { value: 'timing' } });
    fireEvent.click(apply());
    await waitFor(() => expect(h.resolveSalesbuildrOpportunityConflict.mock.calls[0][0].loss).toEqual({ loss_reason: 'timing', loss_notes: 'Too much tea' }));
  });

  it('says what a close gate asks for and offers to try again', async () => {
    await openDialog(view({ remote: { ...side, status: 'won', lossNotes: null }, items: [
      item('progress', { block: { code: 'close_gate', refusal: { code: 'open_commitments', count: 1 } }, refusals: { alga: 'remote_closed', salesbuildr: null } }), item('value', { needsChoice: false }),
    ] }));
    expect(byId('salesbuildr-conflict-progress-block').textContent).toBe('AlgaPSA could not mark the opportunity as won. Resolve or decline 1 open commitment on the opportunity first.');
    expect(screen.getByText('Try again to use the Salesbuildr value')).toBeTruthy();
    expect(radio('progress-alga').disabled).toBe(true);
  });

  it('starts over when a side moved while the dialog was open', async () => {
    await openDialog(view({ items: [item('progress', { needsChoice: false }), item('value')] }));
    h.resolveSalesbuildrOpportunityConflict.mockResolvedValueOnce({ success: false, error: 'configuration_changed' });
    fireEvent.click(radio('value-alga'));
    fireEvent.click(apply());
    await waitFor(() => expect(byId('salesbuildr-conflict-changed-again')).toBeTruthy());
    expect(h.getSalesbuildrOpportunityConflict).toHaveBeenCalledTimes(2);
    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());
    expect(document.querySelectorAll('[data-field-link]')).toHaveLength(1);
    expect(h.resolveSalesbuildrOpportunityConflict).toHaveBeenCalledTimes(1);
  });

  it('shows a choice that is being applied, without offering it again', async () => {
    h.getSalesbuildrStatus.mockResolvedValue(on());
    h.listSalesbuildrRecords.mockResolvedValue(ok({ rows: [record({ status: 'conflict', conflict: { items: ['value'], applying: true } })], total: 1 }));
    render(<SalesbuildrIntegrationSettings />);
    fireEvent.click(await screen.findByRole('tab', { name: /Opportunities/ }));
    await waitFor(() => expect(byId('salesbuildr-conflict-state-l1')?.textContent).toBe('Applying your choice'));
    expect(byId('salesbuildr-opportunity-review-l1')).toBeNull();
  });
});

it('shows only a notice in Community Edition', () => {
  render(<SalesbuildrStub />);
  expect(screen.getByText('The Salesbuildr integration is available in Enterprise Edition.')).toBeTruthy();
  expect(h.getSalesbuildrStatus).not.toHaveBeenCalled();
});
