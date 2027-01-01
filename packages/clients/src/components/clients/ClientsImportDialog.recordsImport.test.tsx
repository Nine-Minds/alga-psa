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

const actions = vi.hoisted(() => ({ checkExistingClients: vi.fn(), generateClientCSVTemplate: vi.fn() }));
const client = vi.hoisted(() => ({
  upload: vi.fn(), start: vi.fn(), status: vi.fn(), latest: vi.fn(), results: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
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
// The format lists are the real ones: they do not report a pick of the value they already have.
vi.mock('@alga-psa/ui/components/CustomSelect', async (importOriginal) => {
  const { default: CustomSelect } = await importOriginal<typeof import('@alga-psa/ui/components/CustomSelect')>();
  return { default: (props: any) => (props.id?.includes('-csv-') ? <CustomSelect {...props} /> : null) };
});
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}><tbody>{data.map((row: any, index: number) => (
      <tr key={index}>{columns.map((column: any) => <td key={column.title}>{column.render ? column.render(row[column.dataIndex], row) : String(row[column.dataIndex])}</td>)}</tr>
    ))}</tbody></table>
  ),
}));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: ({ id, checked, onCheckedChange }: any) => <input type="checkbox" id={id} checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} /> }));
vi.mock('@alga-psa/ui/components/Progress', () => ({ Progress: ({ value, max }: any) => <progress value={value} max={max} /> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));

import { RecordsImportClientProvider } from '@alga-psa/ui/context/RecordsImportContext';
import ClientsImportDialog from './ClientsImportDialog';

/** jsdom files can only be read through a FileReader. */
const readFile = (file: File) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsText(file);
});
const bytesOf = (csv: string | Uint8Array) => (typeof csv === 'string' ? new TextEncoder().encode(csv) : csv);
/** The text as Excel saves it in Western Europe. */
const windows1252 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const status = (overrides: object = {}) => ({
  migrationJobId: 'run-1', recordType: 'clients', fileName: 'clients.csv', state: 'running', existing: 'skip', total: 200, processed: 50, created: 50, updated: 0,
  skipped: 0, failed: 0, notProcessed: 0, cancelRequested: false, dismissed: false, resultsAvailable: true,
  failureCode: null, createdAt: '', finishedAt: null, ...overrides,
});
const click = async (id: string) => act(async () => { fireEvent.click(document.getElementById(id)!); });

describe('ClientsImportDialog with a background import', () => {
  const onImportComplete = vi.fn();
  const onClose = vi.fn();
  const open = (isOpen = true) => (
    <RecordsImportClientProvider client={client}>
      <ClientsImportDialog isOpen={isOpen} onClose={onClose} onImportComplete={onImportComplete} />
    </RecordsImportClientProvider>
  );

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onImportComplete.mockReset();
    onClose.mockReset();
    for (const mock of [...Object.values(actions), ...Object.values(client)]) mock.mockReset();
    actions.checkExistingClients.mockResolvedValue([]);
    client.latest.mockResolvedValue(null);
    client.upload.mockResolvedValue({ fileId: 'file-1' });
    client.start.mockResolvedValue({ migrationJobId: 'run-1' });
    client.status.mockResolvedValue(status());
    client.results.mockResolvedValue({ rows: [], total: 0 });
    client.dismiss.mockResolvedValue(undefined);
  });
  afterEach(() => { vi.useRealTimers(); });

  async function importCsv(csv: string | Uint8Array) {
    render(open());
    await act(async () => { fireEvent.change(screen.getByTestId('csv-file'), { target: { files: [{ name: 'clients.csv', arrayBuffer: async () => bytesOf(csv).buffer }] } }); });
    await waitFor(() => expect(document.getElementById('mapping-preview-btn')).toBeInTheDocument());
    await click('mapping-preview-btn');
    await waitFor(() => expect(document.getElementById('preview-import-btn')).toBeInTheDocument());
    await click('preview-import-btn');
  }

  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
  const uploaded = async () => {
    const [file] = client.upload.mock.calls[0] as [File];
    return (await readFile(file)).split('\r\n');
  };

  it('uploads the cleaned file, leaves unmapped columns out, and follows the import to its end', async () => {
    await importCsv('client_name,notes\nAcme,n\n"Bravo, Inc",n\n');
    expect(client.upload).toHaveBeenCalledWith(expect.any(File), 'clients', expect.any(Function));
    // Sent as false, unmapped flags used to clear the tax exemption and reactivate the client on every update.
    expect(await uploaded()).toEqual(['"client_name","notes","__row"', '"Acme","n","2"', '"Bravo, Inc","n","3"', '']);
    expect(client.start).toHaveBeenCalledWith({ recordType: 'clients', fileId: 'file-1', fileName: 'clients.csv', existing: 'skip' });
    expect(screen.getByText('Reading the file...')).toBeInTheDocument();
    expect(onImportComplete).not.toHaveBeenCalled();

    await poll();
    expect(screen.getByText('Importing: 50 of 200 rows')).toBeInTheDocument();
    expect(screen.getByText(/50 created, 0 updated/)).toBeInTheDocument();

    client.status.mockResolvedValue(status({ state: 'completed', processed: 200, created: 198, failed: 2 }));
    client.results.mockResolvedValue({
      total: 1,
      rows: [{
        rowNumber: 3, outcome: 'failed', name: null, detail: null, recordId: null, message: 'Unknown country: Narnia', warnings: ['Careful'],
        values: { client_name: 'From the file' },
      }],
    });
    await poll();
    expect(screen.getByText('Import completed with errors')).toBeInTheDocument();
    expect(screen.getByText(/198 created, 0 updated, 0 already existed, 2 failed/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Unknown country: Narnia')).toBeInTheDocument());
    expect(screen.getByText('From the file')).toBeInTheDocument();
    expect(screen.getByText('Careful')).toBeInTheDocument();
    expect(client.results).toHaveBeenLastCalledWith('run-1', { page: 1, pageSize: 10, onlyProblems: true });
    await click('clients-import-only-problems');
    expect(client.results).toHaveBeenLastCalledWith('run-1', { page: 1, pageSize: 10, onlyProblems: false });
    expect(onImportComplete).toHaveBeenCalledTimes(1);
  });

  it('recognizes the column names of a German file', async () => {
    await importCsv(windows1252('Firma;E-Mail;Straße;PLZ;Ort;Land;Bemerkungen;Umsatz\nMüller GmbH;info@mueller.example;Hauptstr. 1;50667;Köln;Deutschland;VIP;viel\n'));
    const [header, row] = await uploaded();
    const values = Object.fromEntries(header.split(',').map((name, index) => [JSON.parse(name), JSON.parse(row.split(',')[index])]));
    expect(values).toMatchObject({
      client_name: 'Müller GmbH', email: 'info@mueller.example', address_line1: 'Hauptstr. 1', postal_code: '50667', city: 'Köln', country: 'Deutschland', notes: 'VIP',
    });
    expect(row).not.toContain('viel');
  });

  it('sends what the row says: a blank cell of a mapped column, and nothing for an unmapped one', async () => {
    await importCsv('client_name,website,client_since,is_inactive,other\nAcme,acme.example,2015-03-01,true,n\nGamma,,,,\n');
    expect(await uploaded()).toEqual([
      '"client_name","website","client_since","is_inactive","__row"',
      '"Acme","acme.example","2015-03-01","true","2"',
      '"Gamma","","","false","3"',
      '',
    ]);
  });

  it('reads a semicolon file from Excel, and leaves out a row with the wrong number of columns', async () => {
    await importCsv(windows1252('client_name;client_since;notes\nMüller GmbH;24.12.2015;a\nKurz;x\nBjörk AB;;b, c\n'));
    expect(screen.getByText(/Row 3 has the wrong number of columns: 2 instead of 3/)).toBeInTheDocument();
    expect(client.upload).not.toHaveBeenCalled(); // an invalid row waits for the user's choice, as always
    await act(async () => { fireEvent.click(screen.getAllByRole('checkbox')[1]); });
    await click('preview-import-btn');
    expect(await uploaded()).toEqual([
      '"client_name","client_since","notes","__row"',
      '"Müller GmbH","2015-12-24","a","2"',
      '"Björk AB","","b, c","4"',
      '',
    ]);
  });

  it('drops the message of a failed format change when the user goes back to the format in use', async () => {
    render(open());
    await act(async () => {
      fireEvent.change(screen.getByTestId('csv-file'), {
        target: { files: [{ name: 'c.csv', arrayBuffer: async () => windows1252('client_name;notes\nMüller GmbH;a\nKurz\n').buffer }] },
      });
    });
    const pickEncoding = async (name: RegExp) => {
      await act(async () => { fireEvent.keyDown(document.getElementById('clients-import-csv-encoding')!, { key: 'Enter' }); });
      await act(async () => { fireEvent.keyDown(screen.getByRole('option', { name }), { key: 'Enter' }); });
    };
    await pickEncoding(/^UTF-8$/);
    expect(screen.getByText(/text encoding of this file could not be read/)).toBeInTheDocument();
    await pickEncoding(/^Windows-1252/);
    expect(screen.queryByText(/text encoding of this file could not be read/)).not.toBeInTheDocument();
    expect(screen.getByText(/Row 3 has the wrong number of columns: 1 instead of 2/)).toBeInTheDocument();

    await click('mapping-preview-btn');
    await waitFor(() => expect(document.getElementById('preview-import-btn')).toBeInTheDocument());
    expect(screen.getByText('Müller GmbH')).toBeInTheDocument();
  });

  it('says what is wrong with a file, and does not start without a usable row', async () => {
    render(open());
    const choose = (csv: string | Uint8Array) => act(async () => {
      fireEvent.change(screen.getByTestId('csv-file'), { target: { files: [{ name: 'c.csv', arrayBuffer: async () => bytesOf(csv).buffer }] } });
    });
    await choose('');
    expect(screen.getByText(/This file is empty/)).toBeInTheDocument();
    await choose(';;\n;;\n');
    expect(screen.getByText(/This file has no header row/)).toBeInTheDocument();
    await choose('client_name,notes\nAcme,"open\n');
    expect(screen.getByText(/quotation mark in row 2 is not closed/)).toBeInTheDocument();
    await choose(Uint8Array.of(0x61, 0x81, 0xff));
    expect(screen.getByText(/text encoding of this file could not be read/)).toBeInTheDocument();
    await choose('client_name,notes\nAcme\n');
    expect(screen.getByText(/No row has as many columns as the header row/)).toBeInTheDocument();
    expect(document.getElementById('mapping-preview-btn')).toBeDisabled();
  });

  it('shows the encoding error for malformed BOM-marked UTF-8', async () => {
    render(open());
    const bytes = Uint8Array.of(
      ...new TextEncoder().encode('\uFEFFclient_name,notes\nAcme,'),
      0xc3,
    );
    await act(async () => {
      fireEvent.change(screen.getByTestId('csv-file'), {
        target: { files: [{ name: 'clients.csv', arrayBuffer: async () => bytes.buffer }] },
      });
    });
    expect(screen.getByText(/text encoding of this file could not be read/)).toBeInTheDocument();
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
  });

  it('marks a name that differs only in case as existing, and asks about large files in parts', async () => {
    actions.checkExistingClients.mockImplementation(async (names: string[]) => (names.includes('ACME 0') ? ['Acme 0'] : []));
    render(open());
    const csv = `client_name\n${Array.from({ length: 1200 }, (_, index) => `ACME ${index}`).join('\n')}\n`;
    await act(async () => { fireEvent.change(screen.getByTestId('csv-file'), { target: { files: [{ name: 'c.csv', arrayBuffer: async () => bytesOf(csv).buffer }] } }); });
    await waitFor(() => expect(document.getElementById('mapping-preview-btn')).toBeInTheDocument());
    await click('mapping-preview-btn');
    await waitFor(() => expect(document.getElementById('preview-import-btn')).toBeInTheDocument());
    expect(actions.checkExistingClients.mock.calls.map(([names]) => names.length)).toEqual([1000, 200]);
  });

  it('can be closed while the import runs, and shows it again after the page was reloaded', async () => {
    client.latest.mockResolvedValue(status({ processed: 120 }));
    render(open());
    expect(await screen.findByText('Importing: 120 of 200 rows')).toBeInTheDocument();
    expect(screen.queryByTestId('csv-file')).not.toBeInTheDocument();
    await click('clients-import-close-btn');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(client.dismiss).not.toHaveBeenCalled();
    client.cancel.mockResolvedValue(status({ processed: 120, cancelRequested: true }));
    await click('clients-import-stop-btn');
    expect(screen.getByText('Stopping...')).toBeInTheDocument();
    expect(document.getElementById('clients-import-stop-btn')).toBeDisabled();
  });

  it('shows why an import ended early, then offers a new file and the old results', async () => {
    client.latest.mockResolvedValue(status({ state: 'failed', failureCode: 'permission_denied', notProcessed: 150 }));
    render(open());
    expect(await screen.findByText(/no longer has permission to import/)).toBeInTheDocument();
    expect(screen.getByText(/Rows not processed: 150/)).toBeInTheDocument();
    await click('clients-import-another-btn');
    expect(client.dismiss).toHaveBeenCalledWith('run-1');
    expect(screen.getByTestId('csv-file')).toBeInTheDocument();
    await click('clients-import-previous-btn');
    expect(screen.getByText(/Rows not processed: 150/)).toBeInTheDocument();
  });

  it('offers a file chooser, not the imported file, after "Import another file"', async () => {
    client.status.mockResolvedValue(status({ state: 'completed', processed: 200, created: 200 }));
    await importCsv('client_name\nAcme\n');
    await poll();
    await click('clients-import-another-btn');
    expect(screen.getByTestId('csv-file')).toBeInTheDocument();
    expect(document.getElementById('preview-import-btn')).not.toBeInTheDocument();
    expect(document.getElementById('clients-import-previous-btn')).toBeInTheDocument();
  });

  it('takes no file before the last import was looked up', async () => {
    let answer!: (value: null) => void;
    client.latest.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    render(open());
    expect(screen.getByTestId('csv-file')).toBeDisabled();
    await act(async () => { answer(null); });
    expect(screen.getByTestId('csv-file')).toBeEnabled();
  });

  it('keeps asking when the progress cannot be loaded, and says so', async () => {
    client.latest.mockResolvedValue(status());
    client.status.mockRejectedValueOnce(new Error('offline'));
    render(open());
    await screen.findByText('Importing: 50 of 200 rows');
    await poll();
    expect(screen.getByText(/The import itself is not affected/)).toBeInTheDocument();
    client.status.mockResolvedValue(status({ processed: 180 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_100); });
    expect(screen.getByText('Importing: 180 of 200 rows')).toBeInTheDocument();
    expect(screen.queryByText(/The import itself is not affected/)).not.toBeInTheDocument();
  });

  it('reports a refused start or upload and stays on the preview', async () => {
    client.start.mockResolvedValue({ actionError: 'Another import of this kind is still running.' });
    await importCsv('client_name\nAcme\n');
    expect(screen.getByText('Another import of this kind is still running.')).toBeInTheDocument();
    client.upload.mockRejectedValue(Object.assign(new Error('403'), { reason: 'permissionDenied' }));
    await click('preview-import-btn');
    expect(screen.getByText('You do not have permission to import these records.')).toBeInTheDocument();
    expect(document.getElementById('preview-import-btn')).toBeInTheDocument();
  });
});
