/**
 * @vitest-environment jsdom
 *
 * The Clients import dialog around a background import: what it uploads, the progress and results it shows,
 * and finding a running or finished import again after the dialog or the browser was closed.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  checkExistingClients: vi.fn(),
  getLatestCsvImport: vi.fn(),
  createCsvImport: vi.fn(),
  uploadCsvImportRows: vi.fn(),
  startCsvImport: vi.fn(),
  getCsvImportStatus: vi.fn(),
  getCsvImportResults: vi.fn(),
  cancelCsvImport: vi.fn(),
  acknowledgeCsvImport: vi.fn(),
  generateClientCSVTemplate: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions', () => actions);
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, options?: Record<string, any>) =>
    String(options?.defaultValue ?? _key).replace(/{{(\w+)}}/g, (_match, name) => String(options?.[name]));
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, variant: _v, ...props }: any) => <button type="button" {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input data-testid="csv-file" {...props} /> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}><tbody>{data.map((row: any, index: number) => (
      <tr key={index}>{columns.map((column: any) => <td key={column.title}>{column.render ? column.render(row[column.dataIndex], row) : String(row[column.dataIndex])}</td>)}</tr>
    ))}</tbody></table>
  ),
}));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/Progress', () => ({ Progress: ({ value, max }: any) => <progress value={value} max={max} /> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));

import ClientsImportDialog from './ClientsImportDialog';

const status = (overrides: object = {}) => ({
  importRunId: 'run-1', entityType: 'clients', state: 'running', updateExisting: false, total: 200, processed: 50, created: 50, updated: 0,
  skipped: 0, failed: 0, notProcessed: 0, cancelRequested: false, acknowledged: false, resultsAvailable: true,
  failureCode: null, startedAt: null, finishedAt: null, ...overrides,
});
const click = async (id: string) => act(async () => { fireEvent.click(document.getElementById(id)!); });

describe('ClientsImportDialog with a background import', () => {
  const onImportComplete = vi.fn();
  const open = (isOpen = true) => <ClientsImportDialog isOpen={isOpen} onClose={vi.fn()} onImportComplete={onImportComplete} />;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onImportComplete.mockReset();
    for (const action of Object.values(actions)) action.mockReset();
    actions.checkExistingClients.mockResolvedValue([]);
    actions.getLatestCsvImport.mockResolvedValue(null);
    actions.createCsvImport.mockResolvedValue({ importRunId: 'run-1' });
    actions.uploadCsvImportRows.mockResolvedValue({ stored: true });
    actions.startCsvImport.mockResolvedValue(status({ state: 'queued', processed: 0 }));
    actions.getCsvImportStatus.mockResolvedValue(status());
    actions.getCsvImportResults.mockResolvedValue({ rows: [], total: 0 });
    actions.acknowledgeCsvImport.mockResolvedValue(undefined);
  });
  afterEach(() => { vi.useRealTimers(); });

  async function importCsv(csv: string) {
    render(open());
    await act(async () => { fireEvent.change(screen.getByTestId('csv-file'), { target: { files: [{ text: async () => csv }] } }); });
    await waitFor(() => expect(document.getElementById('mapping-preview-btn')).toBeInTheDocument());
    await click('mapping-preview-btn');
    await waitFor(() => expect(document.getElementById('preview-import-btn')).toBeInTheDocument());
    await click('preview-import-btn');
  }

  it('uploads in chunks, leaves unmapped columns out, and follows the import to its end', async () => {
    await importCsv(`client_name,notes\n${Array.from({ length: 1200 }, (_, index) => `Client ${index},n`).join('\n')}\n`);
    expect(actions.createCsvImport).toHaveBeenCalledWith({ entityType: 'clients', totalRows: 1200, updateExisting: false });
    expect(actions.uploadCsvImportRows.mock.calls.map(([, start, rows]) => [start, rows.length])).toEqual([[0, 500], [500, 500], [1000, 200]]);
    // Sent as false, these used to clear the tax exemption and reactivate the client on every update.
    for (const column of ['is_inactive', 'is_tax_exempt', 'auto_invoice']) {
      expect(actions.uploadCsvImportRows.mock.calls[0][2][0]).not.toHaveProperty(column);
    }
    expect(screen.getByText('Waiting to start: 200 rows')).toBeInTheDocument();
    expect(onImportComplete).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.getByText('Importing: 50 of 200 rows')).toBeInTheDocument();

    actions.getCsvImportStatus.mockResolvedValue(status({ state: 'completed', processed: 200, created: 198, failed: 2 }));
    actions.getCsvImportResults.mockResolvedValue({
      total: 1, rows: [{ rowIndex: 3, outcome: 'failed', name: 'Bad', email: null, message: 'Client name is required', warnings: ['Careful'], originalData: {} }],
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.getByText('Import completed with errors')).toBeInTheDocument();
    expect(screen.getByText(/198 created, 0 updated, 0 already existed, 2 failed/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Client name is required')).toBeInTheDocument());
    expect(screen.getByText('Careful')).toBeInTheDocument();
    expect(actions.getCsvImportResults).toHaveBeenCalledWith('run-1', expect.objectContaining({ onlyProblems: true }));
    expect(onImportComplete).toHaveBeenCalledTimes(1);
  });

  it('shows a running import again after the page was reloaded', async () => {
    actions.getLatestCsvImport.mockResolvedValue(status({ processed: 120 }));
    render(open());
    expect(await screen.findByText('Importing: 120 of 200 rows')).toBeInTheDocument();
    expect(screen.queryByTestId('csv-file')).not.toBeInTheDocument();
    actions.cancelCsvImport.mockResolvedValue(status({ processed: 120, cancelRequested: true }));
    await click('clients-import-stop-btn');
    expect(screen.getByText('Stopping...')).toBeInTheDocument();
  });

  it('shows why an import ended early, then offers a new file and the old results', async () => {
    actions.getLatestCsvImport.mockResolvedValue(status({ state: 'failed', failureCode: 'permission_denied', notProcessed: 150 }));
    render(open());
    expect(await screen.findByText(/no longer has permission to import/)).toBeInTheDocument();
    expect(screen.getByText(/Rows not processed: 150/)).toBeInTheDocument();
    await click('clients-import-another-btn');
    expect(actions.acknowledgeCsvImport).toHaveBeenCalledWith('run-1');
    expect(screen.getByTestId('csv-file')).toBeInTheDocument();
    await click('clients-import-previous-btn');
    expect(screen.getByText(/Rows not processed: 150/)).toBeInTheDocument();
  });

  it('keeps asking when the progress cannot be loaded, and says so', async () => {
    actions.getLatestCsvImport.mockResolvedValue(status());
    actions.getCsvImportStatus.mockRejectedValueOnce(new Error('offline'));
    render(open());
    await screen.findByText('Importing: 50 of 200 rows');
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.getByText(/The import itself is not affected/)).toBeInTheDocument();
    actions.getCsvImportStatus.mockResolvedValue(status({ processed: 180 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_100); });
    expect(screen.getByText('Importing: 180 of 200 rows')).toBeInTheDocument();
    expect(screen.queryByText(/The import itself is not affected/)).not.toBeInTheDocument();
  });

  it('reports a refused start and stays on the preview', async () => {
    actions.startCsvImport.mockResolvedValue({ actionError: 'Another import of this kind is still running.' });
    await importCsv('client_name\nAcme\n');
    expect(screen.getByText('Another import of this kind is still running.')).toBeInTheDocument();
    expect(document.getElementById('preview-import-btn')).toBeInTheDocument();
  });
});
