// @vitest-environment jsdom

/** What the Finalized tab does with the answer to a bulk PDF download. */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom';

const mocks = vi.hoisted(() => ({
  scheduleInvoiceZipAction: vi.fn(),
  fetchInvoicesPaginated: vi.fn(),
  translate: vi.fn(),
  getInvoiceAutopayContexts: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  fetchInvoicesPaginated: mocks.fetchInvoicesPaginated,
}));
vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({ getInvoiceTemplates: vi.fn().mockResolvedValue([]) }));
vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({ unfinalizeInvoice: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({ downloadInvoicePDF: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceJobActions', () => ({ scheduleInvoiceZipAction: mocks.scheduleInvoiceZipAction }));
vi.mock('@alga-psa/billing/actions/paymentActions', () => ({ getInvoiceAutopayContexts: mocks.getInvoiceAutopayContexts }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: mocks.translate }),
  useFormatters: () => ({ locale: 'en-US', formatCurrency: (value: number) => `$${value}`, formatDate: () => 'today' }),
}));
vi.mock('../src/components/invoices/useInvoiceSyncStatuses', () => ({ useInvoiceSyncStatuses: () => ({ statuses: {}, hidden: true }) }));
vi.mock('../src/components/invoices/InvoiceSyncBadge', () => ({ InvoiceSyncBadge: () => null }));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({ default: () => <div>Loading</div> }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/BulkActionBar', () => ({
  BulkActionBar: ({ count, actions = [] }: { count: number; actions?: Array<{ id: string; label: string; onClick: () => void }> }) => (
    count === 0 ? null : (
      <div>
        <span data-testid="selected-count">{count}</span>
        {actions.map((action) => <button key={action.id} id={action.id} onClick={action.onClick}>{action.id}</button>)}
      </div>
    )
  ),
}));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onClick }: { id: string; checked?: boolean; onClick?: React.MouseEventHandler<HTMLInputElement> }) => (
    <input type="checkbox" data-testid={id} checked={Boolean(checked)} onClick={onClick} onChange={() => {}} />
  ),
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children, variant }: React.PropsWithChildren<{ variant?: string }>) => (
    <span data-variant={variant}>{children}</span>
  ),
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  AlertDescription: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DropdownMenuItem: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  DropdownMenuTrigger: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('react-resizable-panels', () => ({
  Panel: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PanelGroup: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PanelResizeHandle: () => null,
}));
vi.mock('../src/components/billing-dashboard/invoicing/InvoicePreviewPanel', () => ({ default: () => null }));
vi.mock('../src/components/billing-dashboard/invoicing/SendInvoiceEmailDialog', () => ({ SendInvoiceEmailDialog: () => null }));
vi.mock('../src/components/billing-dashboard/invoicing/RecordPaymentDialog', () => ({
  RecordPaymentDialog: ({ isOpen, invoiceNumber }: { isOpen: boolean; invoiceNumber?: string }) => (
    isOpen ? <div role="dialog">Record payment for {invoiceNumber}</div> : null
  ),
}));

// Render each row's cells so the column render functions actually run.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns = [] }: { data: any[]; columns?: any[] }) => (
    <table>
      <tbody>
        {data.map((row: any) => (
          <tr key={row.invoice_id} data-testid={`row-${row.invoice_id}`}>
            {columns.map((column: any, index: number) => {
              const dataIndex = column.dataIndex;
              const value = typeof dataIndex === 'string' ? row[dataIndex] : undefined;
              return (
                <td key={`${row.invoice_id}-${index}`}>
                  {column.render ? column.render(value, row, 0) : String(value ?? '')}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import FinalizedTab from '../src/components/billing-dashboard/invoicing/FinalizedTab';

const invoice = (invoiceId: string) => ({
  invoice_id: invoiceId,
  invoice_number: invoiceId.toUpperCase(),
  client: { name: 'JRM360' },
  total_amount: 100,
  credit_applied: 0,
  currencyCode: 'USD',
  finalized_at: '2026-11-10T00:00:00.000Z',
  status: 'sent',
});

async function selectBothAndDownload() {
  mocks.fetchInvoicesPaginated.mockResolvedValue({ invoices: [invoice('inv-1'), invoice('inv-2')], total: 2 });
  render(<FinalizedTab onRefreshNeeded={vi.fn()} refreshTrigger={0} />);
  fireEvent.click(await screen.findByTestId('invoice-inv-1'));
  fireEvent.click(screen.getByTestId('invoice-inv-2'));
  expect(screen.getByTestId('selected-count')).toHaveTextContent('2');
  fireEvent.click(screen.getByRole('button', { name: 'download' }));
  await waitFor(() => expect(mocks.scheduleInvoiceZipAction).toHaveBeenCalledWith(['inv-1', 'inv-2']));
}

describe('FinalizedTab bulk download', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    mocks.translate.mockImplementation((key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows the error and keeps the selection when the download is refused', async () => {
    mocks.scheduleInvoiceZipAction.mockResolvedValue({ permissionError: 'Permission denied: invoice access denied' });
    await selectBothAndDownload();

    expect(await screen.findByText('Permission denied: invoice access denied')).toBeInTheDocument();
    expect(screen.getByTestId('selected-count')).toHaveTextContent('2');
    expect(screen.getByTestId('invoice-inv-1')).toBeChecked();
    expect(screen.getByTestId('invoice-inv-2')).toBeChecked();
  });

  it('clears the selection when the download is queued', async () => {
    mocks.scheduleInvoiceZipAction.mockResolvedValue({ jobId: 'job-1' });
    await selectBothAndDownload();

    await waitFor(() => expect(screen.queryByTestId('selected-count')).not.toBeInTheDocument());
  });
});
