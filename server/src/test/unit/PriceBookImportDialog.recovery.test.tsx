/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getReport: vi.fn(),
  getTenantCurrency: vi.fn(async () => 'CAD'),
  onApplied: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ isOpen, children }: any) => isOpen ? <div>{children}</div> : null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant: _variant, ...props }: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children, ...props }: any) => <div {...props}>{children}</div>, AlertDescription: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ __esModule: true, default: ({ id, value, onValueChange }: any) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}><option value="CAD">CAD</option></select> }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/SpreadsheetColumnMappingStep', () => ({ SpreadsheetColumnMappingStep: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options?: any) => options?.defaultValue ?? _key }) }));
vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({ useCurrencyFormat: () => ({ money: (amount: number) => String(amount), moneySigned: (amount: number) => String(amount) }) }));
vi.mock('@/lib/migrations/migrationActions', () => ({ getMigrationConfigurationOptions: vi.fn(async () => ({ serviceTypes: [] })) }));
vi.mock('@alga-psa/billing/actions/billingCurrencyActions', () => ({ getTenantDefaultCurrencyCode: mocks.getTenantCurrency }));
vi.mock('@/lib/migrations/priceBookImportActions', () => ({
  applyPriceBookImport: vi.fn(),
  getPriceBookImportReport: mocks.getReport,
  getPriceBookImportReportCsv: vi.fn(),
  previewPriceBookImport: vi.fn(),
  updatePriceBookJobConfiguration: vi.fn(),
}));

import PriceBookImportDialog from '../../components/settings/billing/PriceBookImportDialog';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('recovers the returned queued job id through completion when an upload resolves to an in-flight job', async () => {
  const queued = { rows: [], counts: {}, jobState: 'queued', bookStatus: 'draft', publicationMessage: null };
  const completed = {
    rows: [{ result: 'updated' }], counts: { updated: 1 }, jobState: 'completed',
    bookStatus: 'scheduled', publicationMessage: null,
  };
  mocks.getReport.mockResolvedValueOnce(queued).mockResolvedValueOnce(queued).mockResolvedValueOnce(completed);
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/inspect')) {
      return { ok: true, json: async () => ({ headers: ['SKU', 'Name', 'Price'], sampleRows: [], mapping: { SKU: 'sku', Name: 'name', Price: 'price' } }) };
    }
    return { ok: true, json: async () => ({ migrationJobId: 'queued-job-7' }) };
  }));

  render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} />);
  const file = new File(['SKU,Name,Price\nR-1,Router,12.50\n'], 'prices.csv', { type: 'text/csv' });
  fireEvent.change(screen.getByLabelText('CSV or XLSX file'), { target: { files: [file] } });
  fireEvent.change(screen.getByLabelText('Price book name'), { target: { value: 'June rates' } });
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));

  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(mocks.getReport).toHaveBeenNthCalledWith(1, 'queued-job-7');
  expect(mocks.getReport).toHaveBeenNthCalledWith(2, 'queued-job-7');
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

  expect(mocks.getReport).toHaveBeenNthCalledWith(3, 'queued-job-7');
  expect(screen.getByText('updated: 1')).toBeInTheDocument();
  expect(mocks.onApplied).toHaveBeenCalledTimes(1);
});
