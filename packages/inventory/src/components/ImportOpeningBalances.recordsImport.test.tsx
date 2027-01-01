/**
 * @vitest-environment jsdom
 *
 * The opening balances dialog around a background import: the file and choices it sends, what it does with bad rows, and
 * coming back to an import. The shared progress view has its own tests in packages/ui.
 */
import '@testing-library/jest-dom/vitest';
import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpeningBalancePreview } from '../lib/openingBalanceCsv';

const actions = vi.hoisted(() => ({ validateOpeningBalanceImport: vi.fn() }));
const client = vi.hoisted(() => ({
  upload: vi.fn(), start: vi.fn(), status: vi.fn(), latest: vi.fn(), results: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
}));
const translation = vi.hoisted(() => ({
  t: (key: string, fallback?: any, values?: Record<string, any>) => {
    const options = typeof fallback === 'string' ? { ...values, defaultValue: fallback } : fallback;
    return String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, name) => String(options?.[name]));
  },
}));
vi.mock('../actions', () => actions);
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: (cents: number) => `$${cents / 100}` }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => translation, useFormatters: () => ({ formatNumber: String }) }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, onClose, children, footer }: any) => (isOpen ? <div role="dialog">{children}{footer}<button type="button" id="dialog-x" onClick={onClose} /></div> : null),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, variant: _v, size: _s, ...props }: any) => <button type="button" {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: (props: any) => <input type="checkbox" {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: ({ label: _l, ...props }: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data }: any) => <pre>{data.map((row: any) => row.message).join('\n')}</pre> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: ({ id, checked, onCheckedChange }: any) => <input id={id} type="checkbox" role="switch" checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} /> }));
vi.mock('@alga-psa/ui/components/Progress', () => ({ Progress: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));

import { RecordsImportClientProvider } from '@alga-psa/ui/context/RecordsImportContext';
import { ImportOpeningBalances } from './ImportOpeningBalances';

const HEADER = 'sku,product,location,quantity,serial_number,mac_address,unit_cost';
const CSV = `${HEADER}\nA-1,,Main,5,,,1.50\nNOPE,,Main,1,,,\n,Radio,Van,,SN-1,,\n`;
const none = { count: 0, first: [] };
const previewOf = (overrides: Partial<OpeningBalancePreview> = {}): OpeningBalancePreview => ({
  file_errors: [], data_rows: 3, error_rows: [], errors: none, skipped: none, warnings: none, rows: [],
  summary: { rows: 3, products: 2, locations: 2, serialized_units: 1, bulk_quantity: 6, total_value_cents: 750, settings_to_create: 0 },
  ...overrides,
});
const withError = () => previewOf({ error_rows: [3], errors: { count: 1, first: [{ row: 3, message: { text: 'Product not found', key: 'k' } }] } });
const importOf = (overrides: object = {}) => ({
  migrationJobId: 'old', recordType: 'opening_stock_balances', fileName: 'stock.csv', state: 'completed', existing: 'skip', total: 2, processed: 2,
  created: 0, updated: 0, skipped: 2, failed: 0, notProcessed: 0, cancelRequested: false, dismissed: false, resultsAvailable: false, failureCode: null,
  createdAt: '', finishedAt: '', ...overrides,
});
const readFile = (file: File) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsText(file);
});
const bytesOf = (csv: string | Uint8Array) => (typeof csv === 'string' ? new TextEncoder().encode(csv) : csv);
/** The text as Excel saves it in Western Europe. */
const windows1252 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const byId = (id: string) => document.getElementById(id) as HTMLButtonElement;
const click = (id: string) => act(async () => { fireEvent.click(byId(id)); });

describe('ImportOpeningBalances with a background import', () => {
  const onApplied = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    actions.validateOpeningBalanceImport.mockResolvedValue(previewOf());
    client.latest.mockResolvedValue(null);
    client.upload.mockResolvedValue({ fileId: 'file-1' });
    client.start.mockResolvedValue({ migrationJobId: 'run-1' });
    client.dismiss.mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  function OpenedFromThePage() {
    const [isOpen, setIsOpen] = useState(false);
    return (
      <>
        <button id="import-opening-button" type="button" onClick={() => setIsOpen(true)} />
        <ImportOpeningBalances isOpen={isOpen} onClose={() => setIsOpen(false)} onApplied={onApplied} />
      </>
    );
  }
  const open = async () => {
    render(<RecordsImportClientProvider client={client}><OpenedFromThePage /></RecordsImportClientProvider>);
    await click('import-opening-button');
  };
  const choose = async (csv: string | Uint8Array = CSV) => {
    await waitFor(() => expect(byId('import-file-input')).toBeEnabled());
    fireEvent.change(byId('import-file-input'), { target: { files: [{ name: 'stock.csv', arrayBuffer: async () => bytesOf(csv).buffer }] } });
    await waitFor(() => expect(byId('import-validate')).toBeEnabled());
  };
  const uploaded = async () => (await readFile(client.upload.mock.calls[0][0] as File)).split('\r\n').slice(0, -1);

  it('sends the rows with the choices, shows the progress at once and can be closed', async () => {
    await open();
    await choose();
    expect(byId('import-apply')).toBeDisabled();
    fireEvent.change(byId('import-batch-label'), { target: { value: 'Van 2' } });
    await click('import-create-settings');
    await click('import-validate');
    expect(actions.validateOpeningBalanceImport).toHaveBeenCalledWith(`${HEADER},__row\nA-1,,Main,5,,,1.50,2\nNOPE,,Main,1,,,,3\n,Radio,Van,,SN-1,,,4`, { batchLabel: 'Van 2', createMissingSettings: false });
    expect(byId('import-apply')).toHaveTextContent('Import 3 rows');
    await click('import-apply');

    expect(client.upload).toHaveBeenCalledWith(expect.any(File), 'opening_stock_balances', expect.any(Function));
    expect(await uploaded()).toEqual([
      '"item","sku","product","location","quantity","serial_number","mac_address","unit_cost","__row"',
      '"A-1","A-1","","Main","5","","","1.50","2"',
      '"Radio","","Radio","Van","","SN-1","","","4"',
      '"NOPE","NOPE","","Main","1","","","","3"', // a quantity without a cost goes last
    ]);
    expect(client.start).toHaveBeenCalledWith({
      recordType: 'opening_stock_balances', fileId: 'file-1', fileName: 'stock.csv', existing: 'skip',
      options: { batchLabel: 'Van 2', createMissingSettings: false },
    });
    expect(byId('opening-balances-import-progress')).toBeInTheDocument();
    expect(onApplied).not.toHaveBeenCalled();
    await click('opening-balances-import-close-btn');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lists bad rows, and imports the others only once the user says so', async () => {
    actions.validateOpeningBalanceImport.mockResolvedValue(withError());
    await open();
    await choose();
    await click('import-validate');
    expect(byId('import-errors')).toHaveTextContent('Rows that cannot be imported: 1');
    expect(byId('import-errors')).toHaveTextContent('Row 3: Product not found');
    expect(byId('import-apply')).toBeDisabled();
    await click('import-skip-invalid');
    expect(byId('import-apply')).toHaveTextContent('Import 2 rows');
    await click('import-apply');
    expect((await uploaded()).slice(1).map((line) => line.split(',').at(-1))).toEqual(['"2"', '"4"']);
  });

  it('reads a semicolon file with decimal commas, and governs its bad rows with the same switch', async () => {
    await open();
    await choose(windows1252(`${HEADER.replaceAll(',', ';')}\nKÖ-1;;Main;5;;;1.234,50\nA-2;;Main\nA-3;;Main;1;;;1.234\n`));
    expect(byId('opening-balances-csv-uneven-rows')).toHaveTextContent('Row 3 has the wrong number of columns: 3 instead of 7.');
    actions.validateOpeningBalanceImport.mockResolvedValue(previewOf({
      data_rows: 2, error_rows: [4], errors: { count: 1, first: [{ row: 4, message: { text: 'Unit cost must be zero', key: 'x.costInvalid' } }] },
    }));
    await click('import-validate');
    // The unreadable number still reaches the check, so that a second row of the same product is refused with it.
    expect(actions.validateOpeningBalanceImport.mock.calls[0][0]).toBe(`${HEADER},__row\nKÖ-1,,Main,5,,,1234.50,2\nA-3,,Main,1,,,1.234 ?,4`);
    expect(byId('import-errors')).toHaveTextContent('Rows that cannot be imported: 2');
    expect(byId('import-errors')).toHaveTextContent('Row 4: Unit cost: "1.234" can mean a decimal number or thousands');
    expect(byId('import-errors')).toHaveTextContent('Row 3 has the wrong number of columns: 3 instead of 7.');
    expect(byId('import-apply')).toBeDisabled();
    await click('import-skip-invalid');
    expect(byId('import-apply')).toHaveTextContent('Import 1 rows');
    await click('import-apply');
    expect((await uploaded()).slice(1)).toEqual(['"KÖ-1","KÖ-1","","Main","5","","","1234.50","2"']);
  });

  it('does not check a file that cannot be read, or that has no usable row', async () => {
    await open();
    await waitFor(() => expect(byId('import-file-input')).toBeEnabled());
    const pick = (csv: string) => act(async () => {
      fireEvent.change(byId('import-file-input'), { target: { files: [{ name: 'stock.csv', arrayBuffer: async () => bytesOf(csv).buffer }] } });
    });
    await pick(`${HEADER}\n`);
    expect(byId('import-validate')).toBeEnabled();
    await click('import-validate');
    expect(screen.getByText(/This file is empty/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'CSV file' })).toHaveAttribute('data-field-link');
    await pick(`${HEADER}\nA-1,,Main\n`);
    expect(screen.queryByText(/This file is empty/)).toBeNull();
    expect(byId('opening-balances-csv-uneven-rows')).toHaveTextContent('No row has as many columns');
    expect(byId('import-validate')).toBeEnabled();
    await click('import-validate');
    expect(screen.getByText('Choose a CSV file first.')).toBeVisible();
    expect(actions.validateOpeningBalanceImport).not.toHaveBeenCalled();
  });

  it('has nothing to import when every row is bad, or the file cannot be read', async () => {
    actions.validateOpeningBalanceImport.mockResolvedValue({ ...withError(), data_rows: 1, error_rows: [2] });
    await open();
    await choose();
    await click('import-validate');
    await click('import-skip-invalid');
    expect(byId('import-apply')).toBeDisabled();

    actions.validateOpeningBalanceImport.mockResolvedValue(previewOf({ data_rows: 0, file_errors: [{ text: 'Missing column: sku' }] }));
    await click('import-validate');
    expect(byId('import-file-errors')).toHaveTextContent('Missing column: sku');
    expect(byId('import-apply')).toBeDisabled();
  });

  it('forgets the preview and the consent when the file or a choice changes', async () => {
    actions.validateOpeningBalanceImport.mockResolvedValue(withError());
    await open();
    await choose();
    await click('import-validate');
    await click('import-skip-invalid');
    fireEvent.change(byId('import-batch-label'), { target: { value: 'other' } });
    expect(byId('import-preview')).toBeNull();
    await click('import-validate');
    expect(byId('import-skip-invalid')).not.toBeChecked();
    await choose(`${HEADER}\nB-1,,Main,1,,,\n`);
    expect(byId('import-preview')).toBeNull();
    expect(byId('import-apply')).toBeDisabled();
  });

  it('says which rows are already in, and sends them too so that the results list them', async () => {
    actions.validateOpeningBalanceImport.mockResolvedValue(previewOf({ skipped: { count: 1, first: [{ row: 1, message: { text: 'Already in' } }] } }));
    await open();
    await choose();
    await click('import-validate');
    expect(byId('import-already-in')).toHaveTextContent('Row 1: Already in');
    await click('import-apply');
    expect(await uploaded()).toHaveLength(4);
  });

  it('stays on the preview when the start is refused, and says why', async () => {
    client.start.mockResolvedValue({ actionError: 'Another import is still running.' });
    await open();
    await choose();
    await click('import-validate');
    await click('import-apply');
    expect(screen.getByText('Another import is still running.')).toBeVisible();
    expect(byId('import-apply')).toBeEnabled();
  });

  it('comes back to an ended import, explains skipped stock, and starts over on request', async () => {
    client.latest.mockResolvedValue(importOf());
    await open();
    await waitFor(() => expect(byId('opening-balances-import-summary')).toBeInTheDocument());
    expect(byId('opening-balances-import-skipped-hint')).toHaveTextContent('different batch label');
    expect(byId('opening-balances-import-summary')).not.toHaveTextContent('update existing');
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(byId('import-file-input')).toBeNull();
    await click('opening-balances-import-another-btn');
    expect(client.dismiss).toHaveBeenCalledWith('old');
    expect(byId('import-file-input')).toBeEnabled();
    expect(byId('opening-balances-import-previous-btn')).toBeInTheDocument();
  });
});
