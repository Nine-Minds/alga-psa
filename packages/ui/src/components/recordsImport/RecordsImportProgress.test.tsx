/**
 * @vitest-environment jsdom
 *
 * The hook and the view with a record type no production file mentions: nothing in them knows clients or contacts.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecordsImportStatus } from '@alga-psa/types';
import { RecordsImportClientProvider, type RecordsImportClient } from '../../context/RecordsImportContext';
import { PreviousRecordsImportButton, RecordsImportFooter, RecordsImportProgress } from './RecordsImportProgress';
import { useRecordsImport, type RecordsImportRun } from './useRecordsImport';

vi.mock('../../lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, any>) =>
    String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, name) => String(options?.[name]));
  return { useTranslation: () => ({ t }) };
});
vi.mock('../DataTable', () => ({
  DataTable: ({ data, columns, onPageChange }: any) => (
    <div>
      {data.map((row: any) => <p key={row.rowNumber}>{columns.map((column: any) => (
        <span key={column.title}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</span>
      ))}</p>)}
      <button type="button" onClick={() => onPageChange(2)}>next</button>
    </div>
  ),
}));

const status = (overrides: Partial<RecordsImportStatus> = {}): RecordsImportStatus => ({
  migrationJobId: 'job-1', recordType: 'widgets', fileName: 'widgets.csv', state: 'running', existing: 'skip', total: 10, processed: 4,
  created: 4, updated: 0, skipped: 0, failed: 0, notProcessed: 0, cancelRequested: false, dismissed: false, resultsAvailable: false,
  failureCode: null, createdAt: '', finishedAt: null, ...overrides,
});
const ended = (overrides: Partial<RecordsImportStatus> = {}) => status({ state: 'completed', processed: 10, created: 10, resultsAvailable: true, ...overrides });

const client = {
  upload: vi.fn(), start: vi.fn(), status: vi.fn(), latest: vi.fn(), results: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
};
const onFinished = vi.fn();
let run: RecordsImportRun;

function Dialog({ isOpen = true, skippedHint }: { isOpen?: boolean; skippedHint?: string }) {
  run = useRecordsImport('widgets', { isOpen, onFinished });
  return (
    <>
      {run.error && <p>{run.error}</p>}
      {run.shown && (
        <RecordsImportProgress
          idPrefix="widgets" run={run} name={{ label: 'Widget', field: 'sku' }} detail={{ label: 'Size', field: 'size' }} skippedHint={skippedHint}
        />
      )}
      <PreviousRecordsImportButton idPrefix="widgets" run={run} />
      <RecordsImportFooter idPrefix="widgets" run={run} onClose={() => undefined} />
    </>
  );
}
const tree = (isOpen = true, skippedHint?: string) => (
  <RecordsImportClientProvider client={client as RecordsImportClient}><Dialog isOpen={isOpen} skippedHint={skippedHint} /></RecordsImportClientProvider>
);
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(2_100); });

describe('a records import of any type', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onFinished.mockReset();
    for (const mock of Object.values(client)) mock.mockReset();
    client.latest.mockResolvedValue(null);
    client.upload.mockResolvedValue({ fileId: 'file-1' });
    client.start.mockResolvedValue({ migrationJobId: 'job-1' });
    client.status.mockResolvedValue(status());
    client.results.mockResolvedValue({ rows: [], total: 0 });
    client.dismiss.mockResolvedValue(undefined);
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('uploads, starts with the options, and blocks closing only while the file is sent', async () => {
    let sent!: (value: { fileId: string }) => void;
    client.upload.mockImplementation((_file, _type, progress) => {
      progress(3, 12);
      return new Promise((resolve) => { sent = resolve; });
    });
    render(tree());
    let started!: Promise<boolean>;
    await act(async () => { started = run.start('"sku"\r\n"a"\r\n', 'widgets.xlsx', 'update', { board: 'b' }); });
    expect(screen.getByText('Uploading the file...')).toBeInTheDocument();
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(document.getElementById('widgets-import-close-btn')).toBeDisabled();
    await act(async () => { sent({ fileId: 'file-1' }); await started; });
    expect((client.upload.mock.calls[0][0] as File).name).toBe('widgets.xlsx.csv');
    expect(client.start).toHaveBeenCalledWith({
      recordType: 'widgets', fileId: 'file-1', fileName: 'widgets.xlsx.csv', existing: 'update', options: { board: 'b' },
    });
    expect(screen.getByText('Reading the file...')).toBeInTheDocument();
    expect(document.getElementById('widgets-import-close-btn')).toBeEnabled();
  });

  it('asks for progress only while the dialog is open, and reports the end once', async () => {
    client.latest.mockResolvedValue(status());
    const { rerender } = render(tree());
    await screen.findByText('Importing: 4 of 10 rows');
    rerender(tree(false));
    await poll();
    expect(client.status).not.toHaveBeenCalled();
    client.latest.mockResolvedValue(ended());
    rerender(tree());
    await screen.findByText('Import complete');
    await poll();
    expect(client.status).not.toHaveBeenCalled();
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('offers a dismissed import as the previous one', async () => {
    client.latest.mockResolvedValue(ended({ dismissed: true }));
    render(tree());
    await waitFor(() => expect(document.getElementById('widgets-import-previous-btn')).toBeInTheDocument());
    expect(screen.queryByText('Import complete')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(document.getElementById('widgets-import-previous-btn')!); });
    expect(screen.getByText('Import complete')).toBeInTheDocument();
  });

  it('lists the rows page by page, falling back to the file for what was not saved', async () => {
    client.latest.mockResolvedValue(ended({ created: 9, failed: 1 }));
    client.results.mockResolvedValue({
      total: 30,
      rows: [{ rowNumber: 7, outcome: 'failed', message: 'No such size', warnings: [], recordId: null, name: null, detail: null, values: { sku: 'W-7', size: 'XXL' } }],
    });
    render(tree());
    for (const text of ['7', 'W-7', 'XXL', 'No such size']) expect(await screen.findByText(text)).toBeInTheDocument();
    expect(client.results).toHaveBeenCalledWith('job-1', { page: 1, pageSize: 10, onlyProblems: true });
    await act(async () => { fireEvent.click(screen.getByText('next')); });
    expect(client.results).toHaveBeenLastCalledWith('job-1', { page: 2, pageSize: 10, onlyProblems: true });
  });

  it('says how to change skipped rows, in the words of the record type if it has its own', async () => {
    client.latest.mockResolvedValue(ended({ created: 9, skipped: 1 }));
    const { rerender } = render(tree());
    expect(await screen.findByText(/"update existing" turned on/)).toBeInTheDocument();
    rerender(tree(true, 'Use another label.'));
    expect(screen.getByText('Use another label.')).toBeInTheDocument();
    expect(screen.queryByText(/update existing/)).not.toBeInTheDocument();
  });

  it('collects every problem row over several pages', async () => {
    client.latest.mockResolvedValue(ended({ failed: 600 }));
    const row = (rowNumber: number, values: object | null) => ({ rowNumber, outcome: 'failed', message: 'x', warnings: [], recordId: null, name: null, detail: null, values });
    client.results.mockImplementation(async (_id, { page }) => ({ total: 600, rows: [row(page, { page }), row(0, null)] }));
    render(tree());
    await screen.findByText('Import completed with errors');
    expect((await run.loadProblemRows()).map(({ values }) => values)).toEqual([{ page: 1 }, { page: 2 }]);
  });

  it.each([
    [{ state: 'failed', failureCode: 'too_many_rows', total: null }, 'A file can hold at most 100,000 rows.'],
    [{ state: 'failed', failureCode: 'file_unreadable', total: null }, 'The file could not be read.'],
    [{ state: 'cancelled', notProcessed: 6 }, 'Rows not processed: 6'],
    [{ state: 'completed', resultsAvailable: false }, 'The row details of this import are no longer stored.'],
  ] as Array<[Partial<RecordsImportStatus>, string]>)('explains an end like %o', async (overrides, text) => {
    client.latest.mockResolvedValue(ended({ resultsAvailable: false, ...overrides }));
    render(tree());
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('says when stopping did not work', async () => {
    client.latest.mockResolvedValue(status());
    client.cancel.mockRejectedValue(new Error('offline'));
    render(tree());
    await screen.findByText('Importing: 4 of 10 rows');
    await act(async () => { await run.cancel(); });
    expect(screen.getByText('The import could not be stopped. Please try again.')).toBeInTheDocument();
  });
});
