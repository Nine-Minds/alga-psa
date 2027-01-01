/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, expect, it, vi } from 'vitest';
import de from '../../../public/locales/de/msp/billing-settings.json';
import deCommon from '../../../public/locales/de/common.json';
import deSettings from '../../../public/locales/de/msp/settings.json';
import en from '../../../public/locales/en/msp/billing-settings.json';
import enCommon from '../../../public/locales/en/common.json';
import enSettings from '../../../public/locales/en/msp/settings.json';
import es from '../../../public/locales/es/msp/billing-settings.json';
import fr from '../../../public/locales/fr/msp/billing-settings.json';
import itLocale from '../../../public/locales/it/msp/billing-settings.json';
import nl from '../../../public/locales/nl/msp/billing-settings.json';
import pl from '../../../public/locales/pl/msp/billing-settings.json';
import pt from '../../../public/locales/pt/msp/billing-settings.json';
import sv from '../../../public/locales/sv/msp/billing-settings.json';
import xx from '../../../public/locales/xx/msp/billing-settings.json';
import yy from '../../../public/locales/yy/msp/billing-settings.json';

const mocks = vi.hoisted(() => ({
  getReport: vi.fn(),
  getTenantCurrency: vi.fn(async () => 'CAD'),
  apply: vi.fn(),
  resume: vi.fn(),
  preview: vi.fn(),
  locale: 'en',
  translations: {} as Record<string, any>,
  onApplied: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({ DialogFooter: ({ children }: any) => <div>{children}</div>, Dialog: ({ isOpen, children }: any) => isOpen ? <div>{children}</div> : null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant: _variant, ...props }: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children, ...props }: any) => <div {...props}>{children}</div>, AlertDescription: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data = [], columns = [] }: any) => (
    <table id={id}>
      <tbody>
        {data.map((row: any, rowIndex: number) => (
          <tr key={row.packageRecordId ?? rowIndex}>
            {columns.map((column: any, colIndex: number) => (
              <td key={column.id ?? column.dataIndex ?? colIndex}>
                {column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ __esModule: true, default: ({ id, value, onValueChange }: any) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}><option value="CAD">CAD</option></select> }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/SpreadsheetColumnMappingStep', () => ({ SpreadsheetColumnMappingStep: ({ mapping }: any) => <output data-testid="mapping">{JSON.stringify(mapping)}</output> }));
vi.mock('@alga-psa/ui/components/csvFile/CsvFileFormatControls', () => ({
  CsvFileFormatControls: ({ format, detected, onChange, showDecimalMark }: any) => {
    const [failure, setFailure] = React.useState<string | null>(null);
    return (
      <>
        <button data-testid="csv-format" onClick={async () => setFailure(await onChange({ delimiter: '\t' }))}>{JSON.stringify({ format, detected, showDecimalMark })}</button>
        <p data-testid="csv-format-error">{failure}</p>
      </>
    );
  },
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: (namespace: string) => ({ t: (key: string, options?: any) => {
  const texts = namespace === 'msp/settings' ? settings : namespace === 'common' ? common : mocks.translations;
  const value = key.split('.').reduce((current: any, part) => current?.[part], texts[mocks.locale]);
  return typeof value === 'string' ? value.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? '')) : options?.defaultValue ?? key;
} }) }));
vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({ useCurrencyFormat: () => ({ money: (amount: number) => String(amount), moneySigned: (amount: number) => String(amount) }) }));
vi.mock('@/lib/migrations/migrationActions', () => ({ getMigrationConfigurationOptions: vi.fn(async () => ({ serviceTypes: [] })) }));
vi.mock('@alga-psa/billing/actions/billingCurrencyActions', () => ({ getTenantDefaultCurrencyCode: mocks.getTenantCurrency }));
vi.mock('@/lib/migrations/priceBookImportActions', () => ({
  applyPriceBookImport: mocks.apply,
  getPriceBookImportReport: mocks.getReport,
  getPriceBookImportReportCsv: vi.fn(),
  previewPriceBookImport: mocks.preview,
  resumePriceBookImport: mocks.resume,
  updatePriceBookJobConfiguration: vi.fn(),
}));

import PriceBookImportDialog from '../../components/settings/billing/PriceBookImportDialog';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mocks.locale = 'en';
});

mocks.translations = { de, en, es, fr, it: itLocale, nl, pl, pt, sv, xx, yy };
const settings: Record<string, any> = { de: deSettings, en: enSettings };
const common: Record<string, any> = { de: deCommon, en: enCommon };

it('keeps the reopened job report when an earlier report arrives late', async () => {
  let finishEarlier!: (report: unknown) => void;
  const earlier = new Promise(resolve => { finishEarlier = resolve; });
  const result = { rows: [], counts: {}, jobState: 'completed', bookStatus: 'scheduled' };
  mocks.getReport.mockReturnValueOnce(earlier).mockResolvedValueOnce({ ...result, publicationMessage: 'New job report' });
  const props = { onClose: vi.fn(), onApplied: mocks.onApplied };
  const view = render(<PriceBookImportDialog {...props} isOpen savedJobId="old-job" />);
  view.rerender(<PriceBookImportDialog {...props} isOpen={false} />);
  view.rerender(<PriceBookImportDialog {...props} isOpen savedJobId="new-job" />);
  expect(await screen.findByText('New job report')).toBeInTheDocument();
  await act(async () => { finishEarlier({ ...result, publicationMessage: 'Old job report' }); });
  expect(screen.queryByText('Old job report')).toBeNull();
  expect(screen.getByText('New job report')).toBeInTheDocument();
  expect(mocks.onApplied).toHaveBeenCalledTimes(1);
});

it.each([
  ['TENANT_IMPORT_ACTIVE', 'tenantImportActive'],
  ['AMP_LIMIT_EXCEEDED', 'tooLarge'],
])('says in the reader\'s language why an upload was refused with %s', async (code, key) => {
  for (const locale of ['en', 'de']) {
    mocks.locale = locale;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/inspect')
      ? { ok: true, json: async () => ({ headers: ['SKU', 'Name', 'Price'], sampleRows: [], mapping: { SKU: 'sku', Name: 'name', Price: 'price' } }) }
      : { ok: false, json: async () => ({ error: code }) }));
    render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} />);
    fireEvent.change(document.getElementById('price-book-import-file')!, { target: { files: [new File(['SKU,Name,Price\nR-1,Router,12.50\n'], 'prices.csv', { type: 'text/csv' })] } });
    fireEvent.change(document.getElementById('price-book-import-name')!, { target: { value: 'June rates' } });
    fireEvent.click(document.getElementById('price-book-import-inspect')!);
    await waitFor(() => expect(document.getElementById('price-book-import-upload')).not.toBeNull());
    fireEvent.click(document.getElementById('price-book-import-upload')!);
    const sentence = settings[locale].importExport.migration.errors[key].replace('{{megabytes}}', '64');
    await waitFor(() => expect(document.getElementById('price-book-import-error')).toHaveTextContent(sentence));
    cleanup();
  }
});

it('shows how a CSV file is read, reads it again as the user says, and uploads it the same way', async () => {
  const detected = { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' };
  const mapping = { SKU: 'sku', Name: 'name', Preis: 'price' };
  const inspected = { headers: Object.keys(mapping), sampleRows: [], mapping, format: detected };
  const replies = [
    { ok: true, json: async () => inspected },
    { ok: false, json: async () => ({ error: 'AMP_CSV_COLUMN_COUNT', row: 7, found: 3, expected: 5 }) },
    { ok: true, json: async () => ({ ...inspected, headers: ['SKU', 'Name', 'Price'], mapping: { SKU: 'item_ref', Price: 'price' }, format: { ...detected, delimiter: '\t' } }) },
    { ok: false, json: async () => ({ error: 'AMP_CSV_UNCLOSED_QUOTE', row: 9 }) },
  ];
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => replies.shift()!);
  vi.stubGlobal('fetch', fetchMock);
  const sentFormat = (call: number) => {
    const raw = (fetchMock.mock.calls[call][1].headers as Record<string, string>)['x-amp-csv-format'];
    return raw && JSON.parse(decodeURIComponent(raw));
  };
  const errors = enSettings.importExport.migration.errors;

  render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} />);
  fireEvent.change(document.getElementById('price-book-import-file')!, { target: { files: [new File(['x'], 'preise.csv', { type: 'text/csv' })] } });
  fireEvent.change(document.getElementById('price-book-import-name')!, { target: { value: 'Preise' } });
  fireEvent.click(document.getElementById('price-book-import-inspect')!);
  const controls = await screen.findByTestId('csv-format');
  expect(JSON.parse(controls.textContent!)).toEqual({ format: detected, detected, showDecimalMark: true });
  expect(sentFormat(0)).toBeUndefined();

  // A reading that fails leaves the previous one in place.
  fireEvent.click(controls);
  await waitFor(() => expect(screen.getByTestId('csv-format-error'))
    .toHaveTextContent(errors.csvColumnCount.replace('{{row}}', '7').replace('{{found}}', '3').replace('{{expected}}', '5')));
  expect(document.getElementById('price-book-import-error')).toBeNull();
  expect(JSON.parse(screen.getByTestId('csv-format').textContent!).format).toEqual(detected);

  fireEvent.click(screen.getByTestId('csv-format'));
  await waitFor(() => expect(JSON.parse(screen.getByTestId('csv-format').textContent!)).toEqual({
    format: { ...detected, delimiter: '\t' }, detected, showDecimalMark: true,
  }));
  expect(sentFormat(2)).toEqual({ delimiter: '\t' });
  // Known columns keep their mapping; a new one gets what was inferred.
  expect(JSON.parse(screen.getByTestId('mapping').textContent!)).toEqual({ SKU: 'sku', Name: 'name', Price: 'price' });

  fireEvent.click(document.getElementById('price-book-import-upload')!);
  await waitFor(() => expect(document.getElementById('price-book-import-error'))
    .toHaveTextContent(errors.csvUnclosedQuote.replace('{{row}}', '9')));
  expect(sentFormat(3)).toEqual({ delimiter: '\t' });
});

it('says in the reader\'s language that an apply waits for a full import, and stays on the preview', async () => {
  mocks.locale = 'de';
  mocks.getReport.mockResolvedValue({ rows: [], counts: {}, jobState: 'ready', bookStatus: 'draft', publicationMessage: null });
  mocks.preview.mockResolvedValue({
    state: 'ready', issues: [], priceBookName: 'June rates', effectiveDate: '2027-06-01',
    counts: { create: 0, update: 1, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 0 },
    rows: [], impact: { willChange: [], custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: {} },
    createsItems: false, blockedRowCount: 0, previewFingerprint: 'reviewed-fingerprint',
  });
  mocks.apply.mockResolvedValue({ error: 'TENANT_IMPORT_ACTIVE' });
  render(<PriceBookImportDialog isOpen savedJobId="held-job" onClose={vi.fn()} onApplied={mocks.onApplied} />);
  await waitFor(() => expect(document.getElementById('price-book-apply')).not.toBeNull());
  fireEvent.click(document.getElementById('price-book-apply')!);
  await waitFor(() => expect(document.getElementById('price-book-import-error')).toHaveTextContent(deSettings.importExport.migration.errors.tenantImportActive));
  expect(document.getElementById('price-book-apply')).not.toBeNull();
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
  fireEvent.change(document.getElementById('price-book-import-file')!, { target: { files: [file] } });
  fireEvent.change(document.getElementById('price-book-import-name')!, { target: { value: 'June rates' } });
  fireEvent.click(document.getElementById('price-book-import-inspect')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(document.getElementById('price-book-import-upload')!);

  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(mocks.getReport).toHaveBeenNthCalledWith(1, 'queued-job-7');
  expect(mocks.getReport).toHaveBeenNthCalledWith(2, 'queued-job-7');
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

  expect(mocks.getReport).toHaveBeenNthCalledWith(3, 'queued-job-7');
  expect(document.getElementById('price-book-result-counts')).toHaveTextContent('1');
  expect(mocks.onApplied).toHaveBeenCalled();
});

it('keeps polling a fresh in-flight queued job without calling resumePriceBookImport', async () => {
  const freshQueued = {
    rows: [], counts: {}, jobState: 'queued', bookStatus: 'draft', publicationMessage: null,
    runnerJobId: null, queuedWithoutRunner: false,
  };
  const completed = {
    rows: [{ result: 'updated' }], counts: { updated: 1 }, jobState: 'completed',
    bookStatus: 'scheduled', publicationMessage: null, runnerJobId: 'runner-fresh', queuedWithoutRunner: false,
  };
  mocks.getReport.mockResolvedValueOnce(freshQueued).mockResolvedValueOnce(freshQueued).mockResolvedValueOnce(completed);
  vi.useFakeTimers();

  render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} savedJobId="fresh-queued-job" />);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(mocks.resume).not.toHaveBeenCalled();

  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(mocks.resume).not.toHaveBeenCalled();
  expect(mocks.getReport).toHaveBeenCalledTimes(3);
  expect(document.getElementById('price-book-result-counts')).toHaveTextContent('1');
  expect(mocks.onApplied).toHaveBeenCalled();
});

it('re-dispatches an orphaned queued job that has no runner id, then polls it to completion', async () => {
  const orphaned = {
    rows: [], counts: {}, jobState: 'queued', bookStatus: 'draft', publicationMessage: null,
    runnerJobId: null, queuedWithoutRunner: true,
  };
  const completed = {
    rows: [{ result: 'updated' }], counts: { updated: 1 }, jobState: 'completed',
    bookStatus: 'scheduled', publicationMessage: null, runnerJobId: 'runner-1', queuedWithoutRunner: false,
  };
  mocks.getReport.mockResolvedValueOnce(orphaned).mockResolvedValueOnce(orphaned).mockResolvedValueOnce(completed);
  mocks.resume.mockResolvedValue({ jobId: 'runner-1' });
  vi.useFakeTimers();

  render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} savedJobId="orphaned-job" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

  expect(mocks.resume).toHaveBeenCalledWith('orphaned-job');
  expect(mocks.getReport).toHaveBeenLastCalledWith('orphaned-job');
  expect(document.getElementById('price-book-result-counts')).toHaveTextContent('1');
  expect(mocks.onApplied).toHaveBeenCalled();
});

it('resumes a failed saved price book from the Resume button through a fresh preview and publication', async () => {
  const failed = { rows: [{ result: 'failed' }], counts: { failed: 1 }, jobState: 'failed', bookStatus: 'draft', publicationMessage: 'retry' };
  const completed = { rows: [{ result: 'updated' }], counts: { updated: 1 }, jobState: 'completed', bookStatus: 'scheduled', publicationMessage: null };
  mocks.getReport.mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(completed);
  mocks.preview.mockResolvedValue({
    state: 'ready', issues: [], priceBookName: 'June rates', effectiveDate: '2027-06-01',
    counts: { create: 0, update: 1, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 0 },
    rows: [], impact: { willChange: [], custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: {} },
    createsItems: false, blockedRowCount: 0, previewFingerprint: 'reviewed-retry-fingerprint',
  });
  mocks.apply.mockResolvedValue({ jobId: 'retry-run-1' });
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/inspect')) return { ok: true, json: async () => ({ headers: ['SKU', 'Name', 'Price'], sampleRows: [], mapping: { SKU: 'sku', Name: 'name', Price: 'price' } }) };
    return { ok: true, json: async () => ({ migrationJobId: 'saved-pricebook-job' }) };
  }));

  render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} />);
  const file = new File(['SKU,Name,Price\nR-1,Router,12.50\n'], 'prices.csv', { type: 'text/csv' });
  fireEvent.change(document.getElementById('price-book-import-file')!, { target: { files: [file] } });
  fireEvent.change(document.getElementById('price-book-import-name')!, { target: { value: 'June rates' } });
  fireEvent.click(document.getElementById('price-book-import-inspect')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(document.getElementById('price-book-import-upload')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(screen.getByText('retry')).toBeInTheDocument();

  fireEvent.click(document.getElementById('price-book-resume-import')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(mocks.preview).toHaveBeenCalledWith('saved-pricebook-job');
  expect(document.getElementById('price-book-apply')).toBeInTheDocument();
  fireEvent.click(document.getElementById('price-book-apply')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });

  expect(mocks.apply).toHaveBeenCalledWith('saved-pricebook-job', 'reviewed-retry-fingerprint');
  expect(document.getElementById('price-book-result-counts')).toHaveTextContent('1');
  expect(mocks.onApplied).toHaveBeenCalled();
});

it.each(['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'])(
  'shows an uncertain outcome and reopens the persisted job after a lost apply response (%s)', async (locale) => {
    mocks.locale = locale;
    mocks.getReport.mockResolvedValueOnce({ rows: [], counts: {}, jobState: 'draft', bookStatus: 'draft', publicationMessage: null })
      .mockResolvedValueOnce({ rows: [{ result: 'updated' }], counts: { updated: 1 }, jobState: 'completed', bookStatus: 'scheduled', publicationMessage: null });
    mocks.preview.mockResolvedValue({
      state: 'ready', issues: [], priceBookName: 'June rates', effectiveDate: '2027-06-01',
      counts: { create: 0, update: 1, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 0 },
      rows: [], impact: { willChange: [], custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: {} },
      createsItems: false, blockedRowCount: 0,
    });
    mocks.apply.mockRejectedValueOnce(new Error('response lost after the server committed'));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/inspect')) return { ok: true, json: async () => ({ headers: ['SKU', 'Name', 'Price'], sampleRows: [], mapping: { SKU: 'sku', Name: 'name', Price: 'price' } }) };
      return { ok: true, json: async () => ({ migrationJobId: 'persisted-pricebook-job' }) };
    }));

    render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} />);
    const file = new File(['SKU,Name,Price\nR-1,Router,12.50\n'], 'prices.csv', { type: 'text/csv' });
    fireEvent.change(document.getElementById('price-book-import-file')!, { target: { files: [file] } });
    fireEvent.change(document.getElementById('price-book-import-name')!, { target: { value: 'June rates' } });
    fireEvent.click(document.getElementById('price-book-import-inspect')!);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(document.getElementById('price-book-import-upload')!);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(document.getElementById('price-book-apply')!);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const errors = mocks.translations[locale].priceBooks.import.errors;
    expect(screen.getByText(errors.applyFailed)).toBeInTheDocument();
    expect(errors.applyFailed).not.toMatch(/nothing was saved|no changes were made|nichts gespeichert|rien n'a été|nada foi salvo|nic nie zostało/i);
    fireEvent.click(document.getElementById('price-book-check-saved-status')!);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(mocks.getReport).toHaveBeenLastCalledWith('persisted-pricebook-job');
    expect(document.getElementById('price-book-result-counts')).toHaveTextContent('1');
    expect(mocks.onApplied).toHaveBeenCalledTimes(1);
  },
);

it('renders candidate details in the preview table for blank-price ambiguous and conflict rows', async () => {
  mocks.getReport.mockResolvedValueOnce({ rows: [], counts: {}, jobState: 'draft', bookStatus: 'draft', publicationMessage: null });
  mocks.preview.mockResolvedValueOnce({
    state: 'ready',
    issues: [],
    priceBookName: 'Blank-price review',
    effectiveDate: '2027-06-01',
    counts: { create: 0, update: 0, unchanged: 0, unmatched: 0, ambiguous: 1, conflict: 1, invalid: 0 },
    rows: [
      {
        packageRecordId: 'pkg-ambiguous',
        sourceRow: 1,
        outcome: 'ambiguous',
        code: 'CATALOG_ITEM_AMBIGUOUS',
        message: '2 items match; add an Item ref to the file to pick one.',
        itemName: 'Shared Support',
        itemKind: 'service',
        currency: null,
        currentRateMinor: null,
        newRateMinor: null,
        candidates: [
          'Shared Support · Managed · fixed · Current CAD price: C$30.00',
          'Shared Support · Consulting · fixed · Current CAD price: C$35.00',
        ],
        warnings: [],
        matchedItemId: null,
        alreadyApplied: false,
      },
      {
        packageRecordId: 'pkg-conflict',
        sourceRow: 2,
        outcome: 'conflict',
        code: 'CATALOG_ITEM_CONFLICT',
        message: 'Item ref points at Conflict Product A, but SKU CONF-B identifies Conflict Product B.',
        itemName: 'Conflict Product B',
        itemKind: 'product',
        currency: null,
        currentRateMinor: null,
        newRateMinor: null,
        candidates: [
          'Conflict Product A · SKU CONF-A · Hardware · usage · Current CAD price: C$12.00',
          'Conflict Product B · SKU CONF-B · Hardware · usage · Current CAD price: C$18.00',
        ],
        warnings: [],
        matchedItemId: null,
        alreadyApplied: false,
      },
    ],
    impact: { willChange: [], custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: {} },
    createsItems: false,
    blockedRowCount: 2,
    previewFingerprint: 'blank-price-candidates-fp',
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/inspect')) {
      return { ok: true, json: async () => ({ headers: ['Item ref', 'SKU', 'Name', 'Price'], sampleRows: [], mapping: { 'Item ref': 'item_ref', SKU: 'sku', Name: 'name', Price: 'price' } }) };
    }
    return { ok: true, json: async () => ({ migrationJobId: 'blank-price-preview-job' }) };
  }));

  render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} />);
  const file = new File(['Item ref,SKU,Name,Price\n,,Shared Support,\n'], 'blank-prices.csv', { type: 'text/csv' });
  fireEvent.change(document.getElementById('price-book-import-file')!, { target: { files: [file] } });
  fireEvent.change(document.getElementById('price-book-import-name')!, { target: { value: 'Blank-price review' } });
  fireEvent.click(document.getElementById('price-book-import-inspect')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(document.getElementById('price-book-import-upload')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

  const previewGrid = document.getElementById('price-book-preview-grid');
  expect(previewGrid).toBeInTheDocument();
  expect(screen.getByText('2 items match; add an Item ref to the file to pick one.')).toBeInTheDocument();
  expect(screen.getByText('Item ref points at Conflict Product A, but SKU CONF-B identifies Conflict Product B.')).toBeInTheDocument();
  expect(screen.getByText('Shared Support · Managed · fixed · Current CAD price: C$30.00')).toBeInTheDocument();
  expect(screen.getByText('Shared Support · Consulting · fixed · Current CAD price: C$35.00')).toBeInTheDocument();
  expect(screen.getByText('Conflict Product A · SKU CONF-A · Hardware · usage · Current CAD price: C$12.00')).toBeInTheDocument();
  expect(screen.getByText('Conflict Product B · SKU CONF-B · Hardware · usage · Current CAD price: C$18.00')).toBeInTheDocument();
});

it('words a price with two meanings in the language of the user', async () => {
  mocks.locale = 'de';
  mocks.getReport.mockResolvedValueOnce({ rows: [], counts: {}, jobState: 'draft', bookStatus: 'draft', publicationMessage: null });
  mocks.preview.mockResolvedValueOnce({
    state: 'ready', issues: [], priceBookName: 'Preise', effectiveDate: '2027-06-01',
    counts: { create: 0, update: 0, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 1 },
    rows: [{
      packageRecordId: 'pkg', sourceRow: 4, outcome: 'invalid', code: 'CATALOG_PRICE_INVALID',
      message: 'The price can mean a decimal number or thousands. (1.234)', ambiguousPrice: '1.234',
      itemName: 'Router', itemKind: 'product', currency: 'EUR', currentRateMinor: null, newRateMinor: null,
      candidates: [], warnings: [], alreadyApplied: false,
    }],
    impact: { willChange: [], custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: {} },
    createsItems: false, blockedRowCount: 1, previewFingerprint: 'ambiguous-fp',
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => ({
    ok: true,
    json: async () => (String(input).endsWith('/inspect')
      ? { headers: ['SKU', 'Preis'], sampleRows: [], mapping: { SKU: 'sku', Preis: 'price' } }
      : { migrationJobId: 'ambiguous-job' }),
  })));
  render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={mocks.onApplied} />);
  fireEvent.change(document.getElementById('price-book-import-file')!, { target: { files: [new File(['x'], 'preise.csv')] } });
  fireEvent.change(document.getElementById('price-book-import-name')!, { target: { value: 'Preise' } });
  fireEvent.click(document.getElementById('price-book-import-inspect')!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(document.getElementById('price-book-import-upload')!);
  expect(await screen.findByText(/^Preis: „1\.234“ kann eine Dezimalzahl oder Tausender bedeuten/)).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('can mean a decimal number');
});

it('lists the costs and suggested retail prices that are left out, and says so on the row', async () => {
  mocks.locale = 'de';
  mocks.getReport.mockResolvedValueOnce({ rows: [], counts: {}, jobState: 'draft', bookStatus: 'draft', publicationMessage: null });
  const row = {
    outcome: 'create', code: null, message: 'Creates a new item.', itemKind: 'product', currency: 'EUR',
    currentRateMinor: null, newRateMinor: 150000, candidates: [], warnings: [], alreadyApplied: false,
  };
  mocks.preview.mockResolvedValueOnce({
    state: 'ready', issues: [], priceBookName: 'Preise', effectiveDate: '2027-06-01',
    counts: { create: 3, update: 0, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 0 },
    rows: [
      { ...row, packageRecordId: 'a', sourceRow: 2, itemName: 'Router', refusedCost: { text: '1.234', reason: 'ambiguous' } },
      { ...row, packageRecordId: 'b', sourceRow: 3, itemName: 'Kabel' },
      { ...row, packageRecordId: 'c', sourceRow: 5, itemName: 'Seil', refusedCost: { text: '12 €', reason: 'invalid' } },
    ],
    marketplacePreview: { rows: [{ sourceRow: 3, refusedSuggestedRetail: { text: '9.999', reason: 'ambiguous' } }] },
    impact: { willChange: [], custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: {} },
    createsItems: true, blockedRowCount: 0, previewFingerprint: 'refused-fp',
  });
  render(<PriceBookImportDialog isOpen savedJobId="refused-job" onClose={vi.fn()} onApplied={mocks.onApplied} />);
  await waitFor(() => expect(document.getElementById('price-book-refused-amounts')).not.toBeNull());
  const retail = de.priceBooks.import.marketplace.columns.msrp;
  expect([...document.querySelectorAll('#price-book-refused-amounts li')].map((item) => item.textContent)).toEqual([
    expect.stringMatching(/^Zeile 2: Kosten: „1\.234“ kann eine Dezimalzahl oder Tausender bedeuten/),
    expect.stringContaining(`Zeile 3: ${retail}: „9.999“ kann eine Dezimalzahl`),
    expect.stringMatching(/^Zeile 5: Kosten: „12 €“ ist kein verwendbarer Betrag/),
  ]);
  const cells = [...document.querySelectorAll('#price-book-preview-grid tr')].map((line) => line.textContent);
  expect(cells[0]).toContain('Kosten: „1.234“');
  expect(cells[1]).not.toContain('Kosten');
  expect(cells[2]).toContain('Kosten: „12 €“');
});
