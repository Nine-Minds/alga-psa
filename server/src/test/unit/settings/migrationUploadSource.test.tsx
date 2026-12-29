// @vitest-environment jsdom
/**
 * The upload dialog, after the bytes stopped travelling in the request (C06).
 *
 * What it must do now: send each selected file through the chunked
 * upload-session client as a migration source, show progress while it does,
 * create the job from the returned file ids, and close onto that job without
 * waiting for a conversion. The size limit it enforces is the storage policy's,
 * not a constant of its own, and a refusal from the job endpoint is still shown
 * in the operator's language.
 */
import { spreadsheetMappingTargets } from '@alga-psa/migration-connectors/spreadsheetMapping';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const uploads = vi.hoisted(() => ({
  upload: vi.fn(),
  capabilities: vi.fn(async () => ({ sources: [], outboundAddresses: [], allowPrivateAddresses: false })),
  limit: vi.fn(async () => ({ maxFileSize: 500 * 1024 * 1024 })),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const en = (await import('../../../../public/locales/en/msp/settings.json')).default;
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { settings: en } } });
  return { useTranslation: () => ({ t: i18n.getFixedT('en', 'settings'), i18n: { language: 'en' } }) };
});
vi.mock('@/lib/migrations/migrationActions', () => ({
  listMigrationJobs: async () => [],
  getMigrationUploadLimit: uploads.limit,
  // The dialog asks which sources can be connected to when it opens. None
  // here: these cases are about the upload half.
  getMigrationPullCapabilities: uploads.capabilities,
  listMigrationSourceConnections: async () => [],
}));
vi.mock('@alga-psa/documents/lib/uploadSessionClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/documents/lib/uploadSessionClient')>()),
  uploadFileInSession: uploads.upload,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, options, value, onValueChange, disabled }: any) => <select id={id} value={value} disabled={disabled} onChange={event => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ isOpen, children, footer }: any) => isOpen ? <div role="dialog">{children}{footer}</div> : null, DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant, ...props }: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <span>Loading</span> }));
import MigrationJobsHome from '@/components/settings/migrations/MigrationJobsHome';

const CONNECTWISE = ['companies', 'sites', 'contacts', 'service_tickets', 'ticket_notes', 'configurations'];

const selectSource = (value: string) => fireEvent.change(document.getElementById('amp-import-source')!, { target: { value } });
const chooseFiles = (files: File[]) => fireEvent.change(document.getElementById('amp-package-file-input')!, { target: { files } });
const connectWiseFiles = () => CONNECTWISE.map((name) => new File(['header\nvalue'], `${name}.csv`, { type: 'text/csv' }));

/** The session client, reporting progress and returning a stored file id. */
function storingFiles(): void {
  let index = 0;
  uploads.upload.mockImplementation(async ({ file, onProgress }: any) => {
    onProgress?.({ committed: Math.floor(file.size / 2), total: file.size });
    onProgress?.({ committed: file.size, total: file.size });
    index += 1;
    return { file_id: `file-${index}`, file_name: file.name, mime_type: file.type, file_size: file.size };
  });
}

/** Answers the request that reads the columns, and passes every other one on. */
const readingColumns = (jobs: any) => vi.fn(async (url: string, request: any) => url === '/api/migrations/spreadsheet/inspect'
  ? { ok: true, json: async () => ({ headers: ['Name', 'Email'], sampleRows: [], ...spreadsheetMappingTargets('contacts'), inferredMapping: { Name: 'full_name', Email: 'email' }, proposedMapping: { Name: 'full_name', Email: 'email' } }) }
  : jobs(url, request));
/** A spreadsheet goes through the step that matches its columns. */
const uploadContacts = async () => {
  fireEvent.change(document.getElementById('amp-spreadsheet-entity')!, { target: { value: 'contacts' } });
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Import' }));
};

beforeEach(() => {
  uploads.upload.mockReset();
  uploads.limit.mockClear();
  uploads.limit.mockResolvedValue({ maxFileSize: 500 * 1024 * 1024 });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('uploads each source file through the session client, then creates the job and closes to it', async () => {
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-cw', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('connectwise-psa-csv');
  fireEvent.change(document.getElementById('amp-source-account')!, { target: { value: 'cw-primary' } });
  const files = connectWiseFiles();
  chooseFiles(files);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-cw'));
  // Every file went through the chunked session API as a migration source.
  expect(uploads.upload).toHaveBeenCalledTimes(files.length);
  for (const [index, call] of uploads.upload.mock.calls.entries()) {
    expect(call[0].purpose).toBe('migration-source');
    expect(call[0].file.name).toBe(files[index].name);
    expect(call[0].signal).toBeInstanceOf(AbortSignal);
  }
  // The request that creates the job carries ids, not bytes.
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe('/api/migrations/jobs');
  expect(JSON.parse(request.body)).toEqual({
    fileIds: ['file-1', 'file-2', 'file-3', 'file-4', 'file-5', 'file-6'],
    sourceType: 'connectwise-psa-csv',
    sourceAccountKey: 'cw-primary',
  });
});

it.each(['connectwise-psa-csv', 'mspmanager-odata', 'halopsa-rest'])('keeps %s upload selection when pull discovery fails', async sourceType => {
  uploads.capabilities.mockRejectedValueOnce(new Error('Pull runner unavailable'));
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'upload', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource(sourceType);
  fireEvent.click(await screen.findByText('Tickets and time entries only'));
  const connectWise = sourceType === 'connectwise-psa-csv';
  const halo = sourceType === 'halopsa-rest';
  chooseFiles(connectWise ? connectWiseFiles().slice(0, -1) : halo ? [new File(['id'], 'Clients.csv')] : [new File(['data'], 'export.xlsx')]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const body = JSON.parse(fetch.mock.calls[0][1].body);
  expect(body.sourceType).toBe(sourceType);
  expect(body.excludeRecordTypes.sort()).toEqual(connectWise || halo
    ? ['assets', 'attachments', 'contracts', 'products'] : ['assets', 'attachments', 'contracts']);
});

it('shows per-file and overall progress while it uploads', async () => {
  let release: (() => void) | undefined;
  uploads.upload.mockImplementation(async ({ file, onProgress }: any) => {
    onProgress?.({ committed: Math.floor(file.size / 2), total: file.size });
    await new Promise<void>((resolve) => { release = resolve; });
    return { file_id: 'file-1', file_name: file.name, mime_type: file.type, file_size: file.size };
  });
  vi.stubGlobal('fetch', readingColumns(vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job', state: 'uploaded' }) })));
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  chooseFiles([new File(['contents-of-some-length'], 'package.amp')]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  const progress = await screen.findByTestId('amp-upload-progress');
  expect(progress).toHaveTextContent('package.amp');
  expect(progress).toHaveTextContent('%');
  // Cancel is available for the whole upload, and aborts the session.
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(uploads.upload.mock.calls[0][0].signal.aborted).toBe(true);
  release?.();
});

it('refuses a file over the storage limit before uploading anything', async () => {
  uploads.limit.mockResolvedValue({ maxFileSize: 1024 });
  storingFiles();
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  // The hint states the policy's limit, not a constant of the dialog's own.
  await waitFor(() => expect(screen.getByText(/up to 0 MB per file/)).toBeInTheDocument());
  const file = new File(['x'.repeat(2048)], 'contacts.csv', { type: 'text/csv' });
  chooseFiles([file]);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));

  expect(await screen.findByText(/must be 0 MB or smaller/)).toBeInTheDocument();
  expect(uploads.upload).not.toHaveBeenCalled();
});

it('says that a CSV without any bytes is empty, and names it when there are several', async () => {
  storingFiles();
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  const empty = 'This file is empty or has no rows below its header row.';
  chooseFiles([new File([], 'clients.csv', { type: 'text/csv' })]);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect((await screen.findByRole('alert')).textContent).toBe(empty);

  selectSource('connectwise-psa-csv');
  const files = connectWiseFiles();
  files[2] = new File([], 'contacts.csv', { type: 'text/csv' });
  chooseFiles(files);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`contacts.csv: ${empty}`));
  expect(uploads.upload).not.toHaveBeenCalled();
});

it('uploads a streamed export beyond the old conversion ceiling', async () => {
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-large', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  // The dialog advertises the storage policy without the old conversion cap.
  await waitFor(() => expect(screen.getByText(/up to 500 MB per file/)).toBeInTheDocument());
  expect(screen.queryByText(/must total 64 MB or less/)).not.toBeInTheDocument();

  selectSource('connectwise-psa-csv');
  const oversized = CONNECTWISE.map((name) => {
    const file = new File(['header\nvalue'], `${name}.csv`, { type: 'text/csv' });
    Object.defineProperty(file, 'size', { value: Math.ceil((64 * 1024 * 1024) / 4) });
    return file;
  });
  chooseFiles(oversized);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(uploads.upload).toHaveBeenCalledTimes(6);
});

it('lets a prebuilt package past the conversion ceiling', async () => {
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-amp', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  const file = new File(['PK'], 'export.amp', { type: 'application/octet-stream' });
  // Nothing converts a package, so only the storage limit applies to it.
  Object.defineProperty(file, 'size', { value: (64 * 1024 * 1024) * 2 });
  chooseFiles([file]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-amp'));
  expect(uploads.upload).toHaveBeenCalledTimes(1);
});

it('uploads the files of a HaloPSA pull under their source account', async () => {
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-halo', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  expect(screen.getByRole('option', { name: 'HaloPSA' })).toBeInTheDocument();
  selectSource('halopsa-rest');
  expect(screen.getByText(/CSV files of one HaloPSA pull/)).toBeInTheDocument();
  expect(screen.getByText(/Opportunities, quotes, orders, stock levels/)).toBeInTheDocument();
  expect(screen.getByText(/every import from the same HaloPSA account/)).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/MSP Manager feed/);
  // Stated once: by the selection, no longer by the omissions as well.
  expect(screen.getAllByText(/inactive drafts\./)).toHaveLength(1);
  expect(document.body.textContent!.match(/Contracts arrive as inactive drafts/g)).toHaveLength(1);
  const type = (name: string) => document.getElementById(`amp-record-type-${name}`) as HTMLInputElement;
  // An action is the comment and its time: comments go only after time does.
  expect(type('ticket_comments')).toBeDisabled();
  fireEvent.click(type('time_entries'));
  expect(type('ticket_comments')).toBeEnabled();
  fireEvent.click(type('ticket_comments'));
  fireEvent.click(type('contracts'));
  expect(document.body.textContent).not.toMatch(/Contracts arrive as inactive drafts|Map technicians to import/);
  expect(screen.getByText(/omit files for excluded types/)).toBeInTheDocument();
  expect(document.getElementById('amp-package-file-input')).toHaveAttribute('accept', '.csv');

  fireEvent.change(document.getElementById('amp-source-account')!, { target: { value: 'halo-main' } });
  chooseFiles(['Clients', 'Tickets'].map((name) => new File(['id'], `${name}.csv`, { type: 'text/csv' })));
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-halo'));
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    fileIds: ['file-1', 'file-2'], sourceType: 'halopsa-rest', sourceAccountKey: 'halo-main',
    excludeRecordTypes: ['time_entries', 'ticket_comments', 'contracts'],
  });
});

it('shows a localized refusal from the job endpoint without opening a job', async () => {
  storingFiles();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: false, json: async () => ({ error: 'AMP_CW_FEED_MISSING', files: ['ticket_notes.csv'] }),
  }));
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('connectwise-psa-csv');
  chooseFiles([new File(['header'], 'companies.csv', { type: 'text/csv' })]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  expect(await screen.findByText(/Missing feeds: ticket_notes.csv/)).toBeInTheDocument();
  expect(onSelectJob).not.toHaveBeenCalled();
});

it('explains an interrupted session in the operator language', async () => {
  const { UploadSessionClientError } = await import('@alga-psa/documents/lib/uploadSessionClient');
  uploads.upload.mockRejectedValue(new UploadSessionClientError('network', 'connection reset'));
  vi.stubGlobal('fetch', readingColumns(vi.fn()));
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  chooseFiles([new File(['PK'], 'package.amp')]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  expect(await screen.findByText(/interrupted before it finished/)).toBeInTheDocument();
  expect(screen.queryByText(/connection reset/)).toBeNull();
});

it('creates an amp job for a prebuilt package, not a spreadsheet one', async () => {
  // The first selector option offers a package and a spreadsheet together, so
  // the file decides: a .amp upload asked to be a `generic` source would be
  // refused by the endpoint as an unreadable spreadsheet, after its bytes had
  // already been committed to storage.
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-amp', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  chooseFiles([new File(['PK'], 'Customer.amp')]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-amp'));
  // No entity type and no source account: a package converts nothing.
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    fileIds: ['file-1'], sourceType: 'amp',
  });
  // The entity selector is not offered for a package.
  expect(document.getElementById('amp-spreadsheet-entity')).toBeNull();
});

it('keeps the entity selector for a generic spreadsheet and sends the chosen type', async () => {
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-sheet', state: 'uploaded' }) });
  vi.stubGlobal('fetch', readingColumns(fetch));
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  chooseFiles([new File(['Name,Email'], 'people.csv', { type: 'text/csv' })]);
  await uploadContacts();

  await waitFor(() => expect(fetch).toHaveBeenCalled());
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe('/api/migrations/spreadsheet');
  expect(request.body).toBeInstanceOf(File);
  expect(request.headers['x-amp-entity-type']).toBe('contacts');
  expect(JSON.parse(decodeURIComponent(request.headers['x-amp-column-mapping'])))
    .toEqual({ Name: 'full_name', Email: 'email' });
});

it('connects to Snipe-IT in api mode and submits baseUrl, apiToken, and sourceAccountKey to /api/migrations/jobs/snipeit', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-snipeit-api', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('snipeit');

  const submitButton = document.getElementById('amp-upload-submit-button') as HTMLButtonElement;
  expect(submitButton.disabled).toBe(true);
  expect(document.getElementById('amp-package-file-input')).toBeNull();

  fireEvent.change(document.getElementById('amp-snipeit-base-url')!, { target: { value: 'https://snipe.customer.test' } });
  fireEvent.change(document.getElementById('amp-snipeit-api-token')!, { target: { value: 'tok-abc-123' } });
  fireEvent.change(document.getElementById('amp-source-account')!, { target: { value: 'snipe-hq' } });
  expect(submitButton.disabled).toBe(false);

  fireEvent.click(submitButton);

  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-snipeit-api'));
  expect(uploads.upload).not.toHaveBeenCalled();
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe('/api/migrations/jobs/snipeit');
  expect(JSON.parse(request.body)).toEqual({
    baseUrl: 'https://snipe.customer.test',
    apiToken: 'tok-abc-123',
    sourceAccountKey: 'snipe-hq',
  });
});

it('uploads Snipe-IT JSON files through the session client in files mode and creates a snipeit job', async () => {
  storingFiles();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-snipeit-files', state: 'uploaded' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('snipeit');
  fireEvent.change(document.getElementById('amp-snipeit-mode')!, { target: { value: 'files' } });
  fireEvent.change(document.getElementById('amp-source-account')!, { target: { value: 'snipe-dump' } });

  const files = [
    new File(['{"rows":[]}'], 'hardware.json', { type: 'application/json' }),
    new File(['{"rows":[]}'], 'activity.json', { type: 'application/json' }),
  ];
  chooseFiles(files);
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));

  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-snipeit-files'));
  expect(uploads.upload).toHaveBeenCalledTimes(2);
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe('/api/migrations/jobs');
  expect(JSON.parse(request.body)).toEqual({
    fileIds: ['file-1', 'file-2'],
    sourceType: 'snipeit',
    sourceAccountKey: 'snipe-dump',
  });
});
