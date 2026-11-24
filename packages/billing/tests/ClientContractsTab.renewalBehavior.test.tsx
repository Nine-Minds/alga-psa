// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ list: vi.fn(), more: vi.fn(), create: vi.fn(), replace: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('@alga-psa/billing/actions/contractActions', () => ({ getContractsWithClients: async () => [], deleteContract: vi.fn() }));
vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({ getDraftContractForResume: vi.fn() }));
vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({ activateClientContractForBilling: vi.fn(), updateClientContractForBilling: vi.fn() }));
vi.mock('@alga-psa/billing/actions/renewalsQueueActions', () => ({
  listRenewalQueueRows: mocks.list, listLapsedAutoRenewAssignments: mocks.more,
  createRenewalDraftForQueueItem: mocks.create, replaceRenewalDraftForQueueItem: mocks.replace,
  markRenewalQueueItemRenewing: vi.fn(), markRenewalQueueItemNonRenewing: vi.fn(),
}));
vi.mock('../src/components/billing-dashboard/contracts/ContractWizard', () => ({ ContractWizard: () => null }));
vi.mock('../src/components/billing-dashboard/contracts/ContractDialog', () => ({ ContractDialog: () => null }));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({ useFormatBillingFrequency: () => (v: string) => v }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, args: any = {}) => (args.defaultValue ?? key)
    .replace(/{{(\w+)}}/g, (_: string, k: string) => String(args[k])) }),
  useFormatters: () => ({ formatDate: (d: Date) => d.toISOString().slice(0, 10) }),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  isActionMessageError: () => false, isActionPermissionError: () => false,
  getErrorMessage: (e: any) => String(e), handleError: vi.fn(),
}));
vi.mock('@radix-ui/themes', () => ({ Card: ({ children }: any) => <div>{children}</div>, Box: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Tabs', () => ({
  Tabs: ({ children }: any) => <div>{children}</div>, TabsContent: ({ children }: any) => <div>{children}</div>,
  TabsList: ({ children }: any) => <div>{children}</div>, TabsTrigger: ({ children }: any) => <button>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>, DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick, disabled, 'data-testid': id }: any) => <button data-testid={id} disabled={disabled} onClick={onClick}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick, disabled, id, 'data-testid': testId }: any) => <button data-testid={testId} id={id} onClick={onClick} disabled={disabled}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children, 'data-testid': id }: any) => <span data-testid={id}>{children}</span> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: () => <input /> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => <select /> }));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({ default: () => <span>Loading</span> }));
vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({ default: ({ clientName }: any) => <span>{clientName}</span> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns, id }: any) => <table data-testid={id}><thead><tr>{columns.map((c: any, i: number) => <th key={i}>{c.title}</th>)}</tr></thead>
    <tbody>{data.map((row: any) => <tr key={row.client_contract_id}>{columns.map((c: any, i: number) => <td key={i}>{c.render ? c.render(row[c.dataIndex], row) : row[c.dataIndex]}</td>)}</tr>)}</tbody></table>,
}));
import ClientContractsTab from '../src/components/billing-dashboard/contracts/ClientContractsTab';
const row = (id: string, extra: any = {}) => ({
  client_contract_id: id, contract_id: `contract-${id}`, contract_name: id, client_id: 'client', client_name: 'Acme',
  status: 'pending', contract_type: 'fixed-term', days_until_due: -2, decision_due_date: '2026-12-20',
  effective_renewal_mode: 'auto', renewal_term_months: 12, auto_renews_on: '2027-01-01',
  end_date: '2026-12-31', available_actions: ['create_renewal_draft'], ...extra,
});
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockResolvedValue({ rows: [row('open'), row('linked', {
    created_draft_contract_id: 'draft', created_draft_contract_name: 'Negotiated successor',
    created_draft_client_contract_id: 'draft-assignment', created_draft_start_date: '2027-01-10',
    created_draft_end_date: '2027-12-31', available_actions: ['replace_renewal_draft'],
  })], lapsed_auto_renewals: [row('lapsed')], lapsed_auto_renewals_lookback_days: 365, lapsed_auto_renewals_truncated: true });
  mocks.create.mockResolvedValue({ created_draft_contract_id: 'new-draft', draft_client_contract_id: 'new-assignment' });
  mocks.more.mockResolvedValue({ rows: [row('older-lapse')], truncated: false });
});
it('renders overdue auto-renewals, opens a created draft, and retains a re-dated linked draft', async () => {
  render(<ClientContractsTab />);
  const table = await screen.findByTestId('client-contract-renewals-table');
  expect(within(table).getByText('Renewal')).toBeTruthy();
  expect(within(table).getAllByText(/Auto-renews/)).toHaveLength(2);
  expect(within(table).getAllByText('2 days overdue')).toHaveLength(2);
  expect(within(table).getAllByTestId('upcoming-renewals-action-create-renewal-draft')).toHaveLength(1);
  expect(within(table).getByText(/2027-01-10/)).toBeTruthy();
  fireEvent.click(within(table).getByTestId('upcoming-renewals-linked-draft-link'));
  expect(mocks.push).toHaveBeenCalledWith(expect.stringContaining('contractId=draft&clientContractId=draft-assignment'));
  fireEvent.click(within(table).getByTestId('upcoming-renewals-action-create-renewal-draft'));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith('open'));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith(expect.stringContaining('contractId=new-draft')));
});
it('loads the remaining eligible lapsed rows and exposes their draft action', async () => {
  render(<ClientContractsTab />);
  fireEvent.click(await screen.findByText('common:actions.next'));
  await waitFor(() => expect(mocks.more).toHaveBeenCalledWith(1));
  const table = screen.getByTestId('client-contract-lapsed-auto-renewals-table');
  expect(within(table).getByText('older-lapse')).toBeTruthy();
  const buttons = within(table).getAllByTestId('lapsed-auto-renew-action-create-renewal-draft');
  fireEvent.click(buttons[1]);
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith('older-lapse'));
});
