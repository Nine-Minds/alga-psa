// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const en = (await import('../../../../public/locales/en/msp/settings.json')).default;
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { settings: en } } });
  return { useTranslation: () => ({ t: i18n.getFixedT('en', 'settings') }) };
});
vi.mock('@/lib/migrations/migrationActions', () => ({ listMigrationJobs: async () => [] }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, options, value, onValueChange, disabled }: any) => <select id={id} value={value} disabled={disabled} onChange={event => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ isOpen, children }: any) => isOpen ? <div role="dialog">{children}</div> : null, DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant, ...props }: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <span>Loading</span> }));
import MigrationJobsHome from '@/components/settings/migrations/MigrationJobsHome';

const feeds = ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users'];
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const selectSource = (value: string) => fireEvent.change(document.getElementById('amp-import-source')!, { target: { value } });
const chooseFiles = (files: File[]) => fireEvent.change(document.getElementById('amp-package-file-input')!, { target: { files } });

it('uploads the complete native set in one request and opens the staged job', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-native', state: 'needs_configuration' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('mspmanager-odata');
  fireEvent.change(document.getElementById('amp-source-account')!, { target: { value: 'primary-account' } });
  expect(document.getElementById('amp-package-file-input')).toHaveAttribute('multiple');
  expect(document.getElementById('amp-spreadsheet-entity')).toBeNull();
  const files = feeds.map(feed => new File(['Header\nValue'], `${feed}.csv`, { type: 'text/csv' }));
  chooseFiles(files);
  fireEvent.click(screen.getByRole('button', { name: 'Upload', exact: true }));
  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-native'));
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe('/api/migrations/spreadsheet');
  expect(request.headers['x-amp-source']).toBe('mspmanager-odata');
  expect(request.headers['x-amp-source-account']).toBe('primary-account');
  expect(JSON.parse(request.headers['x-amp-feed-files'])).toEqual(files.map(({ name, size }) => ({ name, size })));
  expect(request.body.size).toBe(files.reduce((sum, file) => sum + file.size, 0));
});

it('shows actionable localized missing-feed feedback and resets files when changing sources', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'AMP_MSP_FEED_MISSING', files: ['Users', 'Contacts'] }) }));
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('mspmanager-odata');
  chooseFiles([new File(['CustomerId'], 'Customers.csv')]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload', exact: true }));
  expect(await screen.findByText(/Missing feeds: Users, Contacts/)).toBeInTheDocument();
  selectSource('generic');
  expect(screen.getByRole('button', { name: 'Upload', exact: true })).toBeDisabled();
  expect(document.getElementById('amp-package-file-input')).not.toHaveAttribute('multiple');
});

it.each([['contacts.csv', '/api/migrations/spreadsheet'], ['export.amp', '/api/migrations/upload']])('keeps the existing %s upload path', async (name, path) => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job', state: 'needs_configuration' }) });
  vi.stubGlobal('fetch', fetch);
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  const file = new File(['content'], name);
  chooseFiles([file]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload', exact: true }));
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(fetch.mock.calls[0][0]).toBe(path);
  expect(fetch.mock.calls[0][1].body).toBe(file);
  expect(fetch.mock.calls[0][1].headers['x-amp-source']).toBeUndefined();
});

it('renders conversion diagnostics from codes and parameters instead of connector English prose', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job', state: 'needs_configuration', conversionDiagnostics: [
    { code: 'MSPM_RICH_TEXT_FLATTENED', message: 'DO NOT DISPLAY RAW ENGLISH', params: { feed: 'TicketsNotes.csv' } },
    { code: 'CSV_MISSING_REQUIRED', message: 'DO NOT DISPLAY RAW ENGLISH', sourceRow: 4, params: { feed: 'TicketsView.csv', columns: 'title' } },
  ] }) }));
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('mspmanager-odata');
  chooseFiles(feeds.map(feed => new File(['Header'], `${feed}.csv`)));
  fireEvent.click(screen.getByRole('button', { name: 'Upload', exact: true }));
  expect(await screen.findByText(/TicketsNotes.csv: Rich-text bodies were converted/)).toBeInTheDocument();
  expect(screen.getByText(/TicketsView.csv · Row 4: Required fields are missing: title/)).toBeInTheDocument();
  expect(screen.queryByText(/DO NOT DISPLAY/)).toBeNull();
});


it('uploads ConnectWise exports together and resets them when switching to N-able', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ migrationJobId: 'job-cw', state: 'needs_configuration' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('connectwise-psa-csv');
  expect(screen.getByText(/Select all six ConnectWise CSV exports/)).toBeInTheDocument();
  expect(document.getElementById('amp-package-file-input')).toHaveAttribute('accept', '.csv');
  expect(document.getElementById('amp-package-file-input')).toHaveAttribute('multiple');
  expect(document.getElementById('amp-spreadsheet-entity')).toBeNull();
  const files = ['companies', 'sites', 'contacts', 'service_tickets', 'ticket_notes', 'configurations'].map(name => new File(['header\nvalue'], `${name}.csv`));
  chooseFiles(files);
  selectSource('mspmanager-odata');
  expect(screen.getByRole('button', { name: 'Upload', exact: true })).toBeDisabled();
  selectSource('connectwise-psa-csv');
  chooseFiles(files);
  fireEvent.change(document.getElementById('amp-source-account')!, { target: { value: 'cw-primary' } });
  fireEvent.click(screen.getByRole('button', { name: 'Upload', exact: true }));
  await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-cw'));
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe('/api/migrations/spreadsheet');
  expect(request.headers['x-amp-source']).toBe('connectwise-psa-csv');
  expect(request.headers['x-amp-source-account']).toBe('cw-primary');
  expect(JSON.parse(request.headers['x-amp-feed-files'])).toEqual(files.map(({name, size}) => ({name, size})));
  expect(request.body.size).toBe(files.reduce((sum, file) => sum + file.size, 0));
});

it('shows the missing ConnectWise filenames without navigating to a job', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'AMP_CW_FEED_MISSING', files: ['ticket_notes.csv'] }) }));
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  selectSource('connectwise-psa-csv');
  chooseFiles([new File(['header'], 'companies.csv')]);
  fireEvent.click(screen.getByRole('button', { name: 'Upload', exact: true }));
  expect(await screen.findByText(/Missing feeds: ticket_notes.csv/)).toBeInTheDocument();
  expect(onSelectJob).not.toHaveBeenCalled();
});
