// @vitest-environment jsdom
/** The step of the upload dialog that matches the columns of a spreadsheet to fields. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MAX_SPREADSHEET_INSPECT_BYTES } from '@/lib/migrations/spreadsheetInspection';

const uploads = vi.hoisted(() => ({ upload: vi.fn() }));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const i18n = createInstance();
  await i18n.init({ lng: 'en', interpolation: { escapeValue: false }, resources: { en: {
    'msp/settings': (await import('../../../../public/locales/en/msp/settings.json')).default,
    common: (await import('../../../../public/locales/en/common.json')).default,
  } } });
  return { useTranslation: (namespace: string) => ({ t: i18n.getFixedT('en', namespace), i18n: { language: 'en' } }) };
});
vi.mock('@/lib/migrations/migrationActions', () => ({
  listMigrationJobs: async () => [],
  getMigrationUploadLimit: async () => ({ maxFileSize: 500 * 1024 * 1024 }),
  getMigrationPullCapabilities: async () => ({ sources: [], outboundAddresses: [], allowPrivateAddresses: false }),
  listMigrationSourceConnections: async () => [],
}));
vi.mock('@alga-psa/documents/lib/uploadSessionClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/documents/lib/uploadSessionClient')>()),
  uploadFileInSession: uploads.upload,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, options, value, onValueChange, disabled }: any) => <select id={id} value={value} disabled={disabled} onChange={event => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ id, data, columns }: any) => (
  <table id={id}><tbody>{data.map((row: any) => <tr key={row.index}>{columns.map((column: any, index: number) => (
    <td key={index}>{column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}</td>
  ))}</tr>)}</tbody></table>
) }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ isOpen, title, children, footer }: any) => isOpen ? <div role="dialog" aria-label={title}>{children}{footer}</div> : null, DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant, ...props }: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <span>Loading</span> }));
import MigrationJobsHome from '@/components/settings/migrations/MigrationJobsHome';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const select = (id: string, value: string) => fireEvent.change(el(id), { target: { value } });
const requests = (path: string) => vi.mocked(fetch).mock.calls.filter(([url]) => url === path);
const jobBody = () => JSON.parse(String(requests('/api/migrations/jobs')[0][1]?.body));

/** Answers the inspect request with `columns`, or refuses it, and accepts the job. */
function server(columns: unknown, ok = true) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/inspect')
    ? { ok, json: async () => columns }
    : { ok: true, json: async () => ({ migrationJobId: 'job-1', state: 'uploaded' }) }));
}

async function choose(entityType: string, name = 'liste.csv', size?: number) {
  const onSelectJob = vi.fn();
  render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Upload package' }));
  const file = new File(['a;b\n1;2\n'], name);
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  fireEvent.change(el('amp-package-file-input'), { target: { files: [file] } });
  select('amp-spreadsheet-entity', entityType);
  return onSelectJob;
}
async function openStep(entityType: string) {
  const onSelectJob = await choose(entityType);
  fireEvent.click(el('amp-upload-next-button'));
  await waitFor(() => expect(el('amp-spreadsheet-mapping')).not.toBeNull());
  return onSelectJob;
}

const CONTACTS = {
  headers: ['Spalte 1', 'Spalte 2', 'Lieblingsfarbe'],
  sourceHeaders: ['Spalte 1', '', 'Spalte 2', 'Lieblingsfarbe'],
  sampleRows: [{ 'Spalte 1': 'Jörg Müller', 'Spalte 2': 'joerg@example.com', Lieblingsfarbe: 'blau' }],
  mapping: {},
  format: { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' },
};

beforeEach(() => {
  uploads.upload.mockReset();
  uploads.upload.mockImplementation(async ({ file }: any) => ({ file_id: 'file-1', file_name: file.name, mime_type: file.type, file_size: file.size }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('matching the columns of a spreadsheet', () => {
  it('lets the user map a file with no known column, and starts only when the required fields have one', async () => {
    server(CONTACTS);
    const onSelectJob = await openStep('contacts');
    const [, request] = requests('/api/migrations/jobs/inspect')[0];
    expect(request?.headers).toEqual({ 'x-amp-file-name': 'liste.csv', 'x-amp-entity-type': 'contacts' });
    expect(screen.getByText('Jörg Müller')).toBeInTheDocument();
    expect(el('amp-spreadsheet-format').textContent).toMatch(/Windows/);
    expect(el('amp-spreadsheet-mapping-required').textContent)
      .toContain('Still missing: Email; one of these: Full name, First name, Last name.');
    expect(el('amp-upload-submit-button')).toBeDisabled();

    select('amp-spreadsheet-mapping-select-0', 'full_name');
    expect(el('amp-spreadsheet-mapping-required').textContent).toContain('Still missing: Email.');
    select('amp-spreadsheet-mapping-select-1', 'email');
    expect(el('amp-spreadsheet-mapping-required')).toBeNull();
    fireEvent.click(el('amp-upload-submit-button'));

    await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-1'));
    // The column without a field is not in the mapping; the converter keeps it as an extra field.
    expect(jobBody()).toEqual({
      fileIds: ['file-1'], sourceType: 'generic', entityType: 'contacts',
      columnMapping: { 'Spalte 1': 'full_name', 'Spalte 2': 'email' },
      spreadsheetHeaders: CONTACTS.headers,
      spreadsheetSourceHeaders: CONTACTS.sourceHeaders,
    });
  });

  it('labels a saved proposal and restores the inferred mapping without inspecting again', async () => {
    server({
      headers: ['Name', 'Email', '__proto__'], sampleRows: [],
      proposalSource: 'saved', mapping: { Name: 'first_name', Email: 'email' },
      inferredMapping: { Name: 'full_name', Email: 'email' },
    });
    const onSelectJob = await openStep('contacts');
    expect(screen.getByText('Saved mapping')).toBeInTheDocument();
    expect(el<HTMLSelectElement>('amp-spreadsheet-mapping-select-0').value).toBe('first_name');
    fireEvent.click(screen.getByRole('button', { name: 'Reset to automatic' }));
    expect(screen.queryByText('Saved mapping')).toBeNull();
    expect(el<HTMLSelectElement>('amp-spreadsheet-mapping-select-0').value).toBe('full_name');
    expect(el<HTMLSelectElement>('amp-spreadsheet-mapping-select-2').value).toBe('__ignore__');

    fireEvent.click(el('amp-spreadsheet-mapping-back'));
    fireEvent.click(el('amp-upload-next-button'));
    expect(screen.queryByText('Saved mapping')).toBeNull();
    expect(requests('/api/migrations/jobs/inspect')).toHaveLength(1);

    select('amp-spreadsheet-mapping-select-2', 'phone');
    fireEvent.click(el('amp-upload-submit-button'));
    await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-1'));
    expect(jobBody().columnMapping).toEqual({ Name: 'full_name', Email: 'email', ['__proto__']: 'phone' });
  });

  it('keeps the choices on the way back and forth, and reads again for another record type', async () => {
    server(CONTACTS);
    await openStep('contacts');
    select('amp-spreadsheet-mapping-select-1', 'email');
    fireEvent.click(el('amp-spreadsheet-mapping-back'));
    expect(el('amp-spreadsheet-mapping')).toBeNull();
    fireEvent.click(el('amp-upload-next-button'));
    expect(el<HTMLSelectElement>('amp-spreadsheet-mapping-select-1').value).toBe('email');
    expect(requests('/api/migrations/jobs/inspect')).toHaveLength(1);

    fireEvent.click(el('amp-spreadsheet-mapping-back'));
    select('amp-spreadsheet-entity', 'organizations');
    fireEvent.click(el('amp-upload-next-button'));
    await waitFor(() => expect(requests('/api/migrations/jobs/inspect')).toHaveLength(2));
    await waitFor(() => expect(el<HTMLSelectElement>('amp-spreadsheet-mapping-select-1')?.value).toBe('__ignore__'));
    expect(uploads.upload).not.toHaveBeenCalled();
  });

  it('shows how amounts will be read, following the currency column', async () => {
    server({
      headers: ['Ware', 'Preis', 'Whg'], defaultCurrency: 'EUR',
      sampleRows: [{ Ware: 'Router', Preis: '12,50', Whg: 'USD' }, { Ware: 'Kabel', Preis: '1.250', Whg: 'USD' }],
      mapping: { Ware: 'name', Preis: 'price_minor' },
      format: { encoding: 'utf-8', delimiter: ';', decimalMark: 'comma' },
    });
    await openStep('products');
    expect(el('amp-spreadsheet-mapping-amounts').textContent).toContain('Preis: 12,50 → €12.50');
    expect(el('amp-spreadsheet-mapping-amounts').textContent)
      .toContain('Preis: 1.250 → not imported, because it can mean a decimal number or thousands');
    expect(el('amp-spreadsheet-mapping-price-zero').textContent)
      .toBe('A new product whose price cannot be read is saved with a price of 0.');
    select('amp-spreadsheet-mapping-select-1', 'cost_minor');
    expect(el('amp-spreadsheet-mapping-amounts').textContent).toContain('Preis: 1.250 → not imported');
    expect(el('amp-spreadsheet-mapping-price-zero')).toBeNull();
    select('amp-spreadsheet-mapping-select-1', 'price_minor');
    select('amp-spreadsheet-mapping-select-2', 'price_currency');
    expect(el('amp-spreadsheet-mapping-amounts').textContent).toContain('12,50 → $12.50');
    select('amp-spreadsheet-mapping-select-1', '__ignore__');
    expect(el('amp-spreadsheet-mapping-amounts')).toBeNull();
  });

  it('does not speak of a price of 0 when every price can be read, or when the import refuses the product', async () => {
    const products = {
      headers: ['Ware', 'Preis'], sampleRows: [{ Ware: 'Router', Preis: '12,50' }],
      mapping: { Ware: 'name', Preis: 'price_minor' },
      format: { encoding: 'utf-8', delimiter: ';', decimalMark: 'comma' },
    };
    server({ ...products, defaultCurrency: 'EUR' });
    await openStep('products');
    expect(el('amp-spreadsheet-mapping-amounts').textContent).toContain('€12.50');
    expect(el('amp-spreadsheet-mapping-price-zero')).toBeNull();
    cleanup();

    server(products);
    await openStep('products');
    expect(el('amp-spreadsheet-mapping-amounts').textContent).toContain('its currency is missing or unknown');
    expect(el('amp-spreadsheet-mapping-price-zero')).toBeNull();
  });

  it.each(['en', 'de', 'fr', 'es', 'it', 'nl', 'pl', 'pt', 'sv', 'af'])('names the yes/no words the import reads in %s', (locale) => {
    const settings = JSON.parse(readFileSync(resolve(__dirname, `../../../../public/locales/${locale}/msp/settings.json`), 'utf8'));
    const { fields } = settings.importExport.migration.spreadsheet;
    for (const field of ['is_internal', 'is_active', 'is_preferred']) expect(fields[field]).toContain('(yes/no)');
  });

  it('says that two columns share a field and that a link cannot be found', async () => {
    server({ headers: ['A', 'B', 'C'], sampleRows: [], mapping: { A: 'name', B: 'name' } });
    await openStep('locations');
    expect(el('amp-spreadsheet-mapping-shared').textContent).toContain('same field: Name.');
    expect(el('amp-spreadsheet-mapping-links').textContent).toContain('Client (source ID)');
    expect(el('amp-upload-submit-button')).toBeDisabled();
  });

  it('does not start with a field the server would refuse', async () => {
    server({ headers: ['package_record_id', 'Name'], sampleRows: [], mapping: { package_record_id: 'package_record_id', Name: 'name' } });
    await openStep('organizations');
    expect(el('amp-upload-submit-button')).toBeDisabled();
    select('amp-spreadsheet-mapping-select-0', '__ignore__');
    expect(el('amp-upload-submit-button')).toBeEnabled();
  });

  it('shows why a file cannot be read and stays on the form', async () => {
    server({ error: 'AMP_CSV_EMPTY' }, false);
    await choose('contacts');
    fireEvent.click(el('amp-upload-next-button'));
    expect(await screen.findByText('This file is empty or has no rows below its header row.')).toBeInTheDocument();
    expect(el('amp-spreadsheet-mapping')).toBeNull();
    expect(el('amp-upload-next-button')).toBeEnabled();
  });

  it('starts a file too large for the step at once, and says that names decide', async () => {
    server(CONTACTS);
    const nextStepHint = /In the next step you check which field each column goes to/;
    await choose('contacts');
    expect(screen.getByText(nextStepHint)).toBeInTheDocument();
    cleanup();

    const onSelectJob = await choose('contacts', 'liste.csv', MAX_SPREADSHEET_INSPECT_BYTES + 1);
    expect(el('amp-spreadsheet-too-large-to-map').textContent).toContain('over 64 MB');
    expect(screen.queryByText(nextStepHint)).toBeNull();
    expect(el('amp-upload-next-button')).toBeNull();
    fireEvent.click(el('amp-upload-submit-button'));
    await waitFor(() => expect(onSelectJob).toHaveBeenCalledWith('job-1'));
    expect(requests('/api/migrations/jobs/inspect')).toHaveLength(0);
    expect(jobBody()).not.toHaveProperty('columnMapping');
    expect(jobBody()).not.toHaveProperty('spreadsheetHeaders');
    expect(jobBody()).not.toHaveProperty('spreadsheetSourceHeaders');
  });
});
