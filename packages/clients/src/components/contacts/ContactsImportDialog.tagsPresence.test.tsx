/**
 * @vitest-environment jsdom
 *
 * Tags presence through the contact CSV import dialog. A row carries `tags`
 * only when the Tags column is mapped AND the trimmed cell is non-empty. A
 * blank cell is "no opinion" and must be uploaded with no
 * `tags` key (existing tags are kept); an unmapped column never produces it.
 * The failed-records download must preserve that: it writes a Tags column only
 * when the import carried one, so re-importing it cannot turn an unmapped Tags
 * column into explicit blanks.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  upload: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  results: vi.fn(),
  checkExistingEmails: vi.fn(),
  unparseCSV: vi.fn(),
}));

// Real parser; unparseCSV is wrapped so the failed-records file can be read back.
vi.mock('@alga-psa/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core')>();
  hoisted.unparseCSV.mockImplementation(actual.unparseCSV);
  return { ...actual, unparseCSV: hoisted.unparseCSV };
});

vi.mock('@alga-psa/clients/actions', () => ({
  checkExistingEmails: hoisted.checkExistingEmails,
  generateContactCSVTemplate: vi.fn(async () => ''),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName: _c, ...props }: any) => <input data-testid="csv-file" {...props} />,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange }: any) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Progress', () => ({ Progress: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

import { RecordsImportClientProvider, type RecordsImportClient } from '@alga-psa/ui/context/RecordsImportContext';
import { readRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { CONTACT_IMPORT_FIELDS } from '../../lib/recordsImport/fields';
import ContactsImportDialog from './ContactsImportDialog';

const client: RecordsImportClient = {
  upload: hoisted.upload, start: hoisted.start, status: hoisted.status, results: hoisted.results,
  latest: async () => null, cancel: vi.fn(), dismiss: vi.fn(async () => undefined),
};

/** jsdom files can only be read through a FileReader. */
const readFile = (file: File) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsText(file);
});

const bytesOf = (csv: string | Uint8Array) => (typeof csv === 'string' ? new TextEncoder().encode(csv) : csv);
/** The text as Excel saves it in Western Europe. */
const windows1252 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

/** The rows as the worker will read them from the uploaded file. */
async function uploadedRows() {
  const [file] = hoisted.upload.mock.calls[0] as [File];
  const text = await readFile(file);
  async function* chunks() { yield text; }
  const rows: Array<Record<string, unknown>> = [];
  for await (const row of readRecordsImportFile(chunks(), CONTACT_IMPORT_FIELDS, { maxRows: 100, maxRowBytes: 10_000 })) rows.push(row.values);
  return rows;
}

const ended = (counts: object) => ({
  migrationJobId: 'run-1', recordType: 'contacts', fileName: 'contacts.csv', state: 'completed', existing: 'skip', total: 1, processed: 1, created: 0, updated: 0,
  skipped: 0, failed: 0, notProcessed: 0, cancelRequested: false, dismissed: false, resultsAvailable: true,
  failureCode: null, createdAt: '', finishedAt: null, ...counts,
});

async function importCsv(csv: string | Uint8Array, options: { unmapTags?: boolean; sample?: string } = {}) {
  const onImportComplete = vi.fn();
  render(
    <RecordsImportClientProvider client={client}>
      <ContactsImportDialog isOpen onClose={vi.fn()} onImportComplete={onImportComplete} />
    </RecordsImportClientProvider>,
  );

  await act(async () => {
    fireEvent.change(screen.getByTestId('csv-file'), {
      target: { files: [{ name: 'contacts.csv', arrayBuffer: async () => bytesOf(csv).buffer }] },
    });
  });
  await waitFor(() => expect(document.getElementById('preview-import')).toBeInTheDocument());

  if (options.sample) {
    expect(document.getElementById('contacts-import-csv-delimiter')).toHaveValue(';');
    expect(document.getElementById('contacts-import-csv-sample')).toHaveTextContent(options.sample);
  }

  if (options.unmapTags) {
    const tagsLabel = screen.getAllByText('Tags').find((node) => node.tagName === 'SPAN')!;
    const tagsSelect = tagsLabel.parentElement!.querySelector('select')!;
    expect(tagsSelect).toHaveValue('Tags');
    await act(async () => {
      fireEvent.change(tagsSelect, { target: { value: 'unassigned' } });
    });
    expect(tagsSelect).toHaveValue('unassigned');
  }

  await act(async () => {
    fireEvent.click(document.getElementById('preview-import')!);
  });
  await waitFor(() => expect(document.getElementById('import-contacts')).toBeInTheDocument());
  await act(async () => {
    fireEvent.click(document.getElementById('import-contacts')!);
  });
  await waitFor(() => expect(hoisted.start).toHaveBeenCalledWith({ recordType: 'contacts', fileId: 'file-1', fileName: 'contacts.csv', existing: 'skip' }));

  await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
  return { rows: await uploadedRows(), onImportComplete };
}

describe('ContactsImportDialog — Tags presence from the column mapping', () => {
  beforeEach(() => {
    hoisted.checkExistingEmails.mockReset().mockResolvedValue([]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hoisted.upload.mockReset().mockResolvedValue({ fileId: 'file-1' });
    hoisted.start.mockReset().mockResolvedValue({ migrationJobId: 'run-1' });
    hoisted.status.mockReset().mockResolvedValue(ended({ created: 1 }));
    hoisted.results.mockReset().mockResolvedValue({ rows: [], total: 0 });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('recognizes the column names of a German file', async () => {
    const { rows } = await importCsv(windows1252('Ansprechpartner;E-Mail;Telefon;Firmenname;Funktion\nJürgen Größe;j@example.com;+49221123;Müller & Bär;Einkauf\n'), {
      sample: 'Jürgen Größe · j@example.com · +49221123 · Müller & Bär · Einkauf',
    });
    expect(rows[0]).toMatchObject({ full_name: 'Jürgen Größe', email: 'j@example.com', phone_number: '+49221123', client: 'Müller & Bär', role: 'Einkauf' });
  });

  it.each([
    ['Name,Secondary Email,Email', 'Ada,old@x.com,ada@x.com'],
    ['Name,Email Opt In,Email', 'Ada,yes,ada@x.com'],
  ])('takes the address from the column "Email" of %s', async (header, row) => {
    const { rows } = await importCsv(`${header}\n${row}\n`);
    expect(rows).toEqual([expect.objectContaining({ full_name: 'Ada', email: 'ada@x.com' })]);
  });

  it('shows the encoding error for truncated UTF-16', async () => {
    render(
      <RecordsImportClientProvider client={client}>
        <ContactsImportDialog isOpen onClose={vi.fn()} onImportComplete={vi.fn()} />
      </RecordsImportClientProvider>,
    );
    const bytes = Uint8Array.from(Buffer.from('\uFEFFName;Email\nAda;ada@example.com', 'utf16le').subarray(0, -1));
    await act(async () => {
      fireEvent.change(screen.getByTestId('csv-file'), {
        target: { files: [{ name: 'contacts.csv', arrayBuffer: async () => bytes.buffer }] },
      });
    });
    expect(screen.getByText(/text encoding of this file could not be read/)).toBeInTheDocument();
    expect(document.getElementById('preview-import')).not.toBeInTheDocument();
  });

  it('does not take half a name for the name', async () => {
    render(
      <RecordsImportClientProvider client={client}>
        <ContactsImportDialog isOpen onClose={vi.fn()} onImportComplete={vi.fn()} />
      </RecordsImportClientProvider>,
    );
    await act(async () => {
      fireEvent.change(screen.getByTestId('csv-file'), {
        target: { files: [{ name: 'contacts.csv', arrayBuffer: async () => bytesOf('Vorname;Name;E-Mail\nAda;Lovelace;ada@example.com\n').buffer }] },
      });
    });
    await waitFor(() => expect(document.getElementById('preview-import')).toBeInTheDocument());
    const column = (label: string) => screen.getAllByText(label).find((node) => node.tagName === 'SPAN')!.parentElement!.querySelector('select')!.value;
    expect(column('Name *')).toBe('unassigned');
    expect(column('Email *')).toBe('E-Mail');
  });

  it('sends no tags key for a mapped Tags column whose cell is blank', async () => {
    const { rows } = await importCsv('Name,Email,Tags\nAda Lovelace,ada@example.com,\n');

    expect(rows).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(rows[0], 'tags')).toBe(false);
    expect(rows[0].full_name).toBe('Ada Lovelace');
  });

  it('sends no tags key when a mapped Tags cell is whitespace only', async () => {
    const whitespace = await importCsv('Name,Email,Tags\nAda Lovelace,ada@example.com,"   "\n');
    expect(Object.prototype.hasOwnProperty.call(whitespace.rows[0], 'tags')).toBe(false);
  });

  it('leaves out rows whose cells cannot be assigned to columns, and keeps blank cells of the others', async () => {
    const { rows } = await importCsv([
      'full_name,email,phone_number,additional_email_addresses,notes',
      'Ada Lovelace,ada@example.com,+12025550100,work:ada.work@example.com,n',
      'Bob,bob@example.com',
      'Cara,cara@example.com,,,',
    ].join('\n'));

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ phone_number: '+12025550100', notes: 'n', additional_email_addresses: [{ email_address: 'ada.work@example.com' }] });
    expect(rows[1]).toMatchObject({ full_name: 'Cara', phone_number: '', notes: '', additional_email_addresses: [] });
    expect((await readFile(hoisted.upload.mock.calls[0][0] as File)).split('\r\n')[2]).toMatch(/"4"$/);
  });

  it('reads a semicolon file saved by Excel', async () => {
    const { rows } = await importCsv(windows1252('Name;Email;Tags\nJürgen Größe;j@example.com;vip, Köln\n'));
    expect(rows).toEqual([expect.objectContaining({ full_name: 'Jürgen Größe', tags: 'vip, Köln' })]);
  });

  it('sends no tags key when the CSV has no Tags column', async () => {
    const { rows } = await importCsv('Name,Email\nAda Lovelace,ada@example.com\n');

    expect(Object.prototype.hasOwnProperty.call(rows[0], 'tags')).toBe(false);
  });

  it('sends no tags key when a Tags column exists but is unmapped', async () => {
    const { rows } = await importCsv('Name,Email,Tags\nAda Lovelace,ada@example.com,vip\n', {
      unmapTags: true,
    });

    expect(Object.prototype.hasOwnProperty.call(rows[0], 'tags')).toBe(false);
  });

  it('passes a mapped non-empty Tags cell through unchanged', async () => {
    const { rows } = await importCsv('Name,Email,Tags\nAda Lovelace,ada@example.com,"vip, board"\n');

    expect(rows[0]).toHaveProperty('tags', 'vip, board');
  });

  it('sends the client as written and tells the list once the import has ended', async () => {
    const { rows, onImportComplete } = await importCsv(
      'Name,Email,Client\nAda Lovelace,ada@example.com,Acme Corp\n',
    );
    expect(rows[0]).toHaveProperty('client', 'Acme Corp');
    await waitFor(() => expect(onImportComplete).toHaveBeenCalledTimes(1));
  });

  it('offers a file chooser, not the imported file, after "Import another file"', async () => {
    await importCsv('Name,Email\nAda Lovelace,ada@example.com\n');
    await act(async () => { fireEvent.click(document.getElementById('contacts-import-another-btn')!); });
    expect(screen.getByTestId('csv-file')).toBeInTheDocument();
    expect(document.getElementById('import-contacts')).not.toBeInTheDocument();
    expect(document.getElementById('contacts-import-previous-btn')).toBeInTheDocument();
  });

  it('stays on the preview when the start is refused', async () => {
    hoisted.start.mockResolvedValue({ actionError: 'Another import of this kind is still running.' });
    await importCsv('Name,Email\nAda Lovelace,ada@example.com\n');
    expect(screen.getByText('Another import of this kind is still running.')).toBeInTheDocument();
    expect(document.getElementById('import-contacts')).toBeInTheDocument();
  });

  describe('failed-records download', () => {
    beforeEach(() => {
      hoisted.unparseCSV.mockClear();
      hoisted.status.mockResolvedValue(ended({ failed: 1 }));
      hoisted.results.mockImplementation(async () => {
        const rows = await uploadedRows();
        return {
          total: rows.length,
          rows: rows.map((values, index) => ({
            rowNumber: index + 2, outcome: 'failed', message: 'boom', warnings: [], recordId: null, name: null, detail: null, values,
          })),
        };
      });
      Object.assign(window.URL, {
        createObjectURL: vi.fn(() => 'blob:failed'),
        revokeObjectURL: vi.fn(),
      });
      // jsdom cannot navigate to the blob URL the download anchor points at.
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    });

    async function downloadFailedRecords(csv: string, options: { unmapTags?: boolean; sample?: string } = {}) {
      await importCsv(csv, options);
      await waitFor(() => expect(document.getElementById('download-failed-records')).toBeInTheDocument());
      await act(async () => {
        fireEvent.click(document.getElementById('download-failed-records')!);
      });
      await waitFor(() => expect(hoisted.unparseCSV).toHaveBeenCalledTimes(1));
      const [rows, fields] = hoisted.unparseCSV.mock.calls[0];
      return { rows: rows as Array<Record<string, string>>, fields: fields as string[] };
    }

    it('writes no Tags column when no failed row carried tags', async () => {
      const { fields } = await downloadFailedRecords(
        'Name,Email,Tags\nAda Lovelace,ada@example.com,\n',
      );
      expect(fields).not.toContain('tags');
    });

    it('writes no Tags column when the Tags column was unmapped', async () => {
      const { fields } = await downloadFailedRecords(
        'Name,Email,Tags\nAda Lovelace,ada@example.com,vip\n',
        { unmapTags: true },
      );
      expect(fields).not.toContain('tags');
    });

    it('writes the Tags column, blank for rows without tags, when a failed row carried tags', async () => {
      const { fields, rows } = await downloadFailedRecords(
        'Name,Email,Tags\nAda Lovelace,ada@example.com,"vip, board"\nGrace Hopper,grace@example.com,\n',
      );
      expect(fields).toContain('tags');
      expect(rows.map((row) => row.tags)).toEqual(['vip, board', '']);
    });

    it('keeps the client name a row was imported against', async () => {
      const { rows } = await downloadFailedRecords(
        'Name,Email,Client\nAda Lovelace,ada@example.com,Acme Corp\nGrace Hopper,grace@example.com,\n',
      );
      expect(rows.map((row) => row.client)).toEqual(['Acme Corp', '']);
    });
  });
});
